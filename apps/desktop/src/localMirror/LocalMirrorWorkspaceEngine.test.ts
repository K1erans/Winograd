// @effect-diagnostics nodeBuiltinImport:off -- Tests LocalMirrorWorkspaceEngine against real local mirror cache files on disk.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  EnvironmentId,
  LOCAL_MIRROR_EXECUTABLE_HEADER,
  LOCAL_MIRROR_FILE_ROUTE,
  LOCAL_MIRROR_MANIFEST_ROUTE,
  LOCAL_MIRROR_OPS_ROUTE,
  LOCAL_MIRROR_PACK_ROUTE,
  LOCAL_MIRROR_SHA256_HEADER,
  LOCAL_MIRROR_SIZE_HEADER,
  LocalMirrorOpsRequestSchema,
  LocalMirrorWatchClientMessageSchema,
  type DesktopLocalMirrorAccessCredentials,
  type LocalMirrorPackMeta,
  type LocalMirrorWatchServerMessage,
} from "@t3tools/contracts";
import {
  encodeDedupFileRecords,
  encodePackFrame,
  LOCAL_MIRROR_PACK_ENCODING,
  LOCAL_MIRROR_PACK_FRAME_KIND,
} from "@t3tools/shared/localMirrorPack";
import {
  createFsTreeScanner,
  type TreeScanner,
  type WorkspaceWatchEvent,
  type WorkspaceWatcher,
} from "@t3tools/shared/localMirrorWatcher";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type * as Types from "effect/Types";
import { describe, expect, it } from "vite-plus/test";

import type {
  LocalMirrorWebSocketEvent,
  LocalMirrorWebSocketLike,
} from "./LocalMirrorSingleFileEngine.ts";
import {
  createLocalMirrorDiagnostics,
  serializeLocalMirrorDiagnostics,
} from "./LocalMirrorDiagnostics.ts";
import { createLocalMirrorWorkspaceEngine } from "./LocalMirrorWorkspaceEngine.ts";

const decodeClientMessage = Schema.decodeUnknownSync(
  Schema.fromJsonString(LocalMirrorWatchClientMessageSchema),
);

const decodeOpsRequest = Schema.decodeUnknownSync(
  Schema.fromJsonString(LocalMirrorOpsRequestSchema),
);

const FIXED_EXPIRES_AT_MS = 1_800_000_000_000;

function sha256Hex(data: Uint8Array | string): string {
  return NodeCrypto.createHash("sha256").update(data).digest("hex");
}

function createManualWatcher() {
  const listeners = new Map<string, Set<(event: WorkspaceWatchEvent) => void>>();

  const watcher: WorkspaceWatcher = {
    watchDirectory(directoryPath, onEvent) {
      let set = listeners.get(directoryPath);

      if (!set) {
        set = new Set();
        listeners.set(directoryPath, set);
      }

      set.add(onEvent);

      return {
        close() {
          set?.delete(onEvent);
        },
      };
    },
  };

  const emit = (directoryPath: string, event: WorkspaceWatchEvent) => {
    const set = listeners.get(directoryPath);

    if (!set) return;

    for (const listener of set) listener(event);
  };

  return { watcher, emit, listeners };
}

class FakeWebSocket implements LocalMirrorWebSocketLike {
  readonly sent: string[] = [];
  private readonly listeners = new Map<string, Set<(event: LocalMirrorWebSocketEvent) => void>>();
  readyState = 1;

  constructor() {
    queueMicrotask(() => {
      this.dispatch("open", {});
    });
  }

  addEventListener(
    type: "open" | "message" | "close" | "error",
    listener: (event: LocalMirrorWebSocketEvent) => void,
  ) {
    let set = this.listeners.get(type);

    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }

    set.add(listener);
  }

  send(data: string) {
    this.sent.push(data);
    const parsed = decodeClientMessage(data);

    if (parsed.type === "subscribe") {
      queueMicrotask(() => {
        this.receiveServerMessage({ type: "subscribed", watchId: parsed.watchId });
      });
    }
  }

  close() {
    this.readyState = 3;
    this.dispatch("close", { code: 1000 });
  }

  closeFromServer(code: number) {
    this.readyState = 3;
    this.dispatch("close", { code });
  }

  receiveServerMessage(msg: LocalMirrorWatchServerMessage) {
    this.dispatch("message", { data: JSON.stringify(msg) });
  }

  private dispatch(type: string, event: LocalMirrorWebSocketEvent) {
    const set = this.listeners.get(type);

    if (!set) return;

    for (const listener of set) listener(event);
  }
}

interface RemoteFileRecord {
  bytes: Uint8Array;
  executable: boolean;
  mtimeMs: number;
}

function createFakeRemoteServer(workspaceRoot: string) {
  const files = new Map<string, RemoteFileRecord>();
  const dirs = new Set<string>();
  const symlinks = new Map<string, string>();
  const skippedLargeFiles = new Map<string, RemoteFileRecord>();
  const recordedOps: Array<{ method: string; path: string; op?: string }> = [];

  const setFile = (rel: string, content: string | Uint8Array, executable = false) => {
    const bytes = Predicate.isString(content) ? new TextEncoder().encode(content) : content;
    files.set(rel, { bytes, executable, mtimeMs: 1000 });
    const parts = rel.split("/");

    for (let i = 1; i < parts.length; i++) {
      dirs.add(parts.slice(0, i).join("/"));
    }
  };

  const setSymlink = (rel: string, target: string) => {
    symlinks.set(rel, target);
    const parts = rel.split("/");

    for (let i = 1; i < parts.length; i++) {
      dirs.add(parts.slice(0, i).join("/"));
    }
  };

  const fetchFn = async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(Predicate.isString(input) ? input : input.toString());
    const method = init?.method ?? "GET";

    if (url.pathname === LOCAL_MIRROR_PACK_ROUTE && method === "GET") {
      recordedOps.push({ method, path: url.pathname });

      const metaPayload: Types.Mutable<LocalMirrorPackMeta> = {
        workspaceRoot,
        dirs: [...dirs].sort(),
        skippedLargeFiles: [...skippedLargeFiles.entries()].map(([rel, rec]) => ({
          relativePath: rel,
          sizeBytes: rec.bytes.byteLength,
          mtimeMs: rec.mtimeMs,
        })),
        totalFiles: files.size,
        totalBytes: [...files.values()].reduce((sum, f) => sum + f.bytes.byteLength, 0),
      };

      if (symlinks.size > 0) {
        metaPayload.symlinks = [...symlinks.entries()].map(([relativePath, target]) => ({
          relativePath,
          target,
        }));
      }

      const metaFrame = encodePackFrame(
        LOCAL_MIRROR_PACK_FRAME_KIND.META,
        LOCAL_MIRROR_PACK_ENCODING.RAW,
        new TextEncoder().encode(JSON.stringify(metaPayload)),
      );

      const wave1Frame = encodePackFrame(
        LOCAL_MIRROR_PACK_FRAME_KIND.WAVE1,
        LOCAL_MIRROR_PACK_ENCODING.ZSTD,
        encodeDedupFileRecords(
          [...files.entries()].map(([rel, rec]) => ({
            relativePath: rel,
            sha256: sha256Hex(rec.bytes),
            executable: rec.executable,
            bytes: rec.bytes,
          })),
        ),
      );

      const doneFrame = encodePackFrame(
        LOCAL_MIRROR_PACK_FRAME_KIND.DONE,
        LOCAL_MIRROR_PACK_ENCODING.RAW,
        new Uint8Array(0),
      );

      return new Response(Buffer.concat([metaFrame, wave1Frame, doneFrame]), {
        status: 200,
        headers: {
          "Content-Type": "application/octet-stream",
          "Content-Encoding": "identity",
        },
      });
    }

    if (url.pathname === LOCAL_MIRROR_MANIFEST_ROUTE && method === "POST") {
      recordedOps.push({ method, path: url.pathname });

      const entries = [
        ...[...dirs].sort().map((relativePath) => ({
          kind: "dir" as const,
          relativePath,
          mtimeMs: 1000,
        })),
        ...[...symlinks.entries()].map(([relativePath, target]) => ({
          kind: "symlink" as const,
          relativePath,
          target,
          mtimeMs: 1000,
        })),
        ...[...files.entries()].map(([relativePath, rec]) => ({
          kind: "file" as const,
          relativePath,
          sha256: sha256Hex(rec.bytes),
          sizeBytes: rec.bytes.byteLength,
          mtimeMs: rec.mtimeMs,
          executable: rec.executable,
        })),
      ];

      return Response.json({
        workspaceRoot,
        entries,
        skippedLargeFiles: [...skippedLargeFiles.entries()].map(([rel, rec]) => ({
          relativePath: rel,
          sizeBytes: rec.bytes.byteLength,
          mtimeMs: rec.mtimeMs,
        })),
        totalFiles: files.size,
        totalBytes: [...files.values()].reduce((sum, f) => sum + f.bytes.byteLength, 0),
      });
    }

    if (url.pathname === LOCAL_MIRROR_FILE_ROUTE) {
      const rel = url.searchParams.get("relativePath") ?? "";
      recordedOps.push({ method, path: `${url.pathname}:${rel}` });

      if (method === "GET") {
        const rec = files.get(rel) ?? skippedLargeFiles.get(rel);

        if (!rec) return Response.json({ error: "not_found" }, { status: 404 });

        return new Response(Buffer.from(rec.bytes), {
          status: 200,
          headers: {
            [LOCAL_MIRROR_SHA256_HEADER]: sha256Hex(rec.bytes),
            [LOCAL_MIRROR_EXECUTABLE_HEADER]: rec.executable ? "1" : "0",
            [LOCAL_MIRROR_SIZE_HEADER]: String(rec.bytes.byteLength),
          },
        });
      }

      if (method === "PUT") {
        const headers = new Headers(init?.headers);
        const ifMatch = headers.get("if-match") ?? "";
        const executable = headers.get(LOCAL_MIRROR_EXECUTABLE_HEADER) === "1";
        const current = files.get(rel);

        if (!current && ifMatch !== "NONE") {
          return Response.json(
            { error: "conflict", expectedSha256: ifMatch, remote: null },
            { status: 409 },
          );
        }

        if (current && sha256Hex(current.bytes) !== ifMatch) {
          return Response.json(
            {
              error: "conflict",
              expectedSha256: ifMatch,
              remote: {
                relativePath: rel,
                sha256: sha256Hex(current.bytes),
                sizeBytes: current.bytes.byteLength,
                mtimeMs: current.mtimeMs,
                executable: current.executable,
              },
            },
            { status: 409 },
          );
        }

        const body =
          init?.body instanceof Uint8Array
            ? new Uint8Array(init.body)
            : new TextEncoder().encode(String(init?.body ?? ""));

        setFile(rel, body, executable);

        return Response.json({
          relativePath: rel,
          sha256: sha256Hex(body),
          sizeBytes: body.byteLength,
          mtimeMs: 2000,
          executable,
        });
      }

      if (method === "DELETE") {
        const headers = new Headers(init?.headers);
        const ifMatch = headers.get("if-match") ?? "";
        const current = files.get(rel);

        if (!current) return Response.json({ error: "not_found" }, { status: 404 });

        if (sha256Hex(current.bytes) !== ifMatch) {
          return Response.json(
            {
              error: "conflict",
              expectedSha256: ifMatch,
              remote: {
                relativePath: rel,
                sha256: sha256Hex(current.bytes),
                sizeBytes: current.bytes.byteLength,
                mtimeMs: current.mtimeMs,
                executable: current.executable,
              },
            },
            { status: 409 },
          );
        }

        files.delete(rel);

        return Response.json({ deleted: true, relativePath: rel });
      }
    }

    if (url.pathname === LOCAL_MIRROR_OPS_ROUTE && method === "POST") {
      const payload = decodeOpsRequest(String(init?.body ?? "{}"));
      recordedOps.push({ method, path: url.pathname, op: payload.op });

      if (payload.op === "mkdir") {
        dirs.add(payload.relativePath);

        return Response.json({ ok: true, op: "mkdir" });
      }

      if (payload.op === "rmdir") {
        dirs.delete(payload.relativePath);

        return Response.json({ ok: true, op: "rmdir" });
      }

      if (payload.op === "symlink") {
        setSymlink(payload.relativePath, payload.target);

        return Response.json({ ok: true, op: "symlink" });
      }

      if (payload.op === "rename") {
        const existing = files.get(payload.fromRelativePath);

        if (!existing) return Response.json({ error: "not_found" }, { status: 404 });

        if (
          payload.expectedFromSha256 !== undefined &&
          sha256Hex(existing.bytes) !== payload.expectedFromSha256
        ) {
          return Response.json(
            {
              error: "conflict",
              expectedSha256: payload.expectedFromSha256,
              remote: {
                relativePath: payload.fromRelativePath,
                sha256: sha256Hex(existing.bytes),
                sizeBytes: existing.bytes.byteLength,
                mtimeMs: existing.mtimeMs,
                executable: existing.executable,
              },
            },
            { status: 409 },
          );
        }

        files.delete(payload.fromRelativePath);
        setFile(payload.toRelativePath, existing.bytes, existing.executable);

        return Response.json({ ok: true, op: "rename" });
      }
    }

    return new Response("not found", { status: 404 });
  };

  return { files, dirs, symlinks, skippedLargeFiles, recordedOps, setFile, setSymlink, fetchFn };
}

describe("LocalMirrorWorkspaceEngine", () => {
  it("hydrates full workspace via Zstd pack, syncs creates/edits/deletes/renames/dirs bidirectionally, filters temp files, and reuses active mirror path for single-file opens", async () => {
    const cacheRoot = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-ws-engine-"));
    const envId = EnvironmentId.make("env-remote-1");
    const workspaceRoot = "/srv/repos/winograd";
    const remote = createFakeRemoteServer(workspaceRoot);
    remote.setFile(".env", "API=dev\n");
    remote.setFile("src/app.ts", "export const v = 1;\n");
    remote.setFile("src/old.ts", "export const moveMe = true;\n");
    remote.dirs.add("empty-folder");
    remote.skippedLargeFiles.set("assets/huge.bin", {
      bytes: new TextEncoder().encode("huge payload"),
      executable: false,
      mtimeMs: 1000,
    });

    const manual = createManualWatcher();
    let activeSocket: FakeWebSocket | null = null;

    const engine = createLocalMirrorWorkspaceEngine({
      cacheRoot,
      watcher: manual.watcher,
      fetchFn: remote.fetchFn,
      createWebSocket: () => {
        activeSocket = new FakeWebSocket();

        return activeSocket;
      },
      requestAccess: async (): Promise<DesktopLocalMirrorAccessCredentials> => ({
        httpBaseUrl: "https://remote.example",
        ticket: "scoped-ticket",
        expiresAtMillis: FIXED_EXPIRES_AT_MS,
      }),
    });

    try {
      const opened = await engine.openWorkspace({
        environmentId: envId,
        environmentLabel: "Prod Box",
        workspaceRoot,
      });

      expect(opened.ok).toBe(true);

      if (!opened.ok) return;

      expect(opened.localPath).toContain(`${NodePath.sep}m${NodePath.sep}`);
      expect(opened.syncedFiles).toBe(3);
      expect(opened.skippedLargeFiles).toBe(1);

      // Verify hydrated files + empty folder on local disk, and no .meta inside mirror root
      expect(await NodeFSP.readFile(NodePath.join(opened.localPath, ".env"), "utf8")).toBe(
        "API=dev\n",
      );
      expect(await NodeFSP.readFile(NodePath.join(opened.localPath, "src", "app.ts"), "utf8")).toBe(
        "export const v = 1;\n",
      );
      expect(
        (await NodeFSP.stat(NodePath.join(opened.localPath, "empty-folder"))).isDirectory(),
      ).toBe(true);
      await expect(NodeFSP.stat(NodePath.join(opened.localPath, ".meta"))).rejects.toThrow();

      // Single-file open inside active mirror reuses the mirror path directly!
      const reused = await engine.resolveFileInActiveMirror({
        environmentId: envId,
        workspaceRoot,
        relativePath: "src/app.ts",
      });

      expect(reused).not.toBeNull();
      expect(reused?.ok).toBe(true);

      if (reused?.ok) {
        expect(reused.localPath).toBe(NodePath.join(opened.localPath, "src", "app.ts"));
        expect(reused.reusedWorkspaceMirror).toBe(true);
      }

      // Single-file open for a skipped >10MB file fetches directly into the mirror path!
      const onDemandHuge = await engine.resolveFileInActiveMirror({
        environmentId: envId,
        workspaceRoot,
        relativePath: "assets/huge.bin",
      });

      expect(onDemandHuge?.ok).toBe(true);

      if (onDemandHuge?.ok) {
        expect(onDemandHuge.localPath).toBe(NodePath.join(opened.localPath, "assets", "huge.bin"));
        expect(await NodeFSP.readFile(onDemandHuge.localPath, "utf8")).toBe("huge payload");
      }

      // Local create, edit, dir create, rename, and temp files (0 temp files leaked!)
      await NodeFSP.mkdir(NodePath.join(opened.localPath, "docs"), { recursive: true });
      await NodeFSP.writeFile(NodePath.join(opened.localPath, "docs", "notes.md"), "local note\n");
      await NodeFSP.writeFile(
        NodePath.join(opened.localPath, "src", "app.ts"),
        "export const v = 2;\n",
      );
      await NodeFSP.rename(
        NodePath.join(opened.localPath, "src", "old.ts"),
        NodePath.join(opened.localPath, "src", "renamed.ts"),
      );
      await NodeFSP.writeFile(NodePath.join(opened.localPath, ".DS_Store"), "junk");
      await NodeFSP.writeFile(NodePath.join(opened.localPath, "src", ".#app.ts"), "emacs-lock");
      await NodeFSP.writeFile(NodePath.join(opened.localPath, "src", "app.ts.swp"), "vim-swap");

      manual.emit(opened.localPath, { kind: "change", fileName: "docs" });
      await engine.flushPending();

      expect(new TextDecoder().decode(remote.files.get("docs/notes.md")?.bytes)).toBe(
        "local note\n",
      );
      expect(new TextDecoder().decode(remote.files.get("src/app.ts")?.bytes)).toBe(
        "export const v = 2;\n",
      );
      expect(remote.files.has("src/old.ts")).toBe(false);
      expect(new TextDecoder().decode(remote.files.get("src/renamed.ts")?.bytes)).toBe(
        "export const moveMe = true;\n",
      );
      expect(remote.recordedOps.some((o) => o.op === "rename")).toBe(true);
      expect(remote.files.has(".DS_Store")).toBe(false);
      expect(remote.files.has("src/.#app.ts")).toBe(false);
      expect(remote.files.has("src/app.ts.swp")).toBe(false);

      // Local delete propagates via CAS DELETE
      await NodeFSP.unlink(NodePath.join(opened.localPath, "docs", "notes.md"));
      manual.emit(NodePath.join(opened.localPath, "docs"), {
        kind: "change",
        fileName: "notes.md",
      });
      await engine.flushPending();
      expect(remote.files.has("docs/notes.md")).toBe(false);

      // Remote -> Local inline delta applies cleanly and subsequent OS echo causes 0 uploads
      const opsBeforeDelta = remote.recordedOps.length;
      const remoteEdit = new TextEncoder().encode("export const v = 3;\n");
      remote.setFile("src/app.ts", remoteEdit);
      const subscribeSent = decodeClientMessage(activeSocket!.sent[0]!);
      expect(subscribeSent.type).toBe("subscribe");

      if (subscribeSent.type === "subscribe") {
        activeSocket!.receiveServerMessage({
          type: "delta",
          watchId: subscribeSent.watchId,
          relativePath: "src/app.ts",
          sha256: sha256Hex(remoteEdit),
          sizeBytes: remoteEdit.byteLength,
          mtimeMs: 3000,
          executable: false,
          encoding: "raw",
          contentBase64: Buffer.from(remoteEdit).toString("base64"),
        });
      }

      await engine.flushPending();
      expect(await NodeFSP.readFile(NodePath.join(opened.localPath, "src", "app.ts"), "utf8")).toBe(
        "export const v = 3;\n",
      );

      // Echo from OS watcher after incoming write -> 0 redundant uploads
      manual.emit(NodePath.join(opened.localPath, "src"), { kind: "change", fileName: "app.ts" });
      await engine.flushPending();
      expect(remote.recordedOps.length).toBe(opsBeforeDelta);
    } finally {
      await engine.dispose();
      await NodeFSP.rm(cacheRoot, { recursive: true, force: true });
    }
  });

  it("auto-converges identical concurrent edits and recovers cleanly from rescan_required overflow", async () => {
    const cacheRoot = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-ws-reconcile-"));
    const envId = EnvironmentId.make("env-remote-2");
    const workspaceRoot = "/srv/repos/converge";
    const remote = createFakeRemoteServer(workspaceRoot);
    remote.setFile("same.ts", "v0");
    remote.setFile("diverge.ts", "v0");
    remote.setFile("missed-delete.ts", "gone");

    const manual = createManualWatcher();
    let activeSocket: FakeWebSocket | null = null;

    const engine = createLocalMirrorWorkspaceEngine({
      cacheRoot,
      watcher: manual.watcher,
      fetchFn: remote.fetchFn,
      createWebSocket: () => {
        activeSocket = new FakeWebSocket();

        return activeSocket;
      },
      requestAccess: async (): Promise<DesktopLocalMirrorAccessCredentials> => ({
        httpBaseUrl: "https://remote.example",
        ticket: "scoped-ticket",
        expiresAtMillis: FIXED_EXPIRES_AT_MS,
      }),
    });

    try {
      const opened = await engine.openWorkspace({
        environmentId: envId,
        workspaceRoot,
      });

      expect(opened.ok).toBe(true);

      if (!opened.ok) return;

      // 1. Identical concurrent edit on same.ts (D_L === D_R !== O)
      await NodeFSP.writeFile(NodePath.join(opened.localPath, "same.ts"), "both-v1");
      remote.setFile("same.ts", "both-v1");

      // 2. Divergent concurrent edit on diverge.ts (D_L !== D_R)
      await NodeFSP.writeFile(NodePath.join(opened.localPath, "diverge.ts"), "local-v1");
      remote.setFile("diverge.ts", "remote-v1");

      // 3. Remote-only create & delete missed during overflow
      remote.setFile("new-from-remote.ts", "hello after overflow");
      remote.files.delete("missed-delete.ts");

      const subscribeSent = decodeClientMessage(activeSocket!.sent[0]!);

      if (subscribeSent.type === "subscribe") {
        activeSocket!.receiveServerMessage({
          type: "rescan_required",
          watchId: subscribeSent.watchId,
          reason: "watcher_overflow",
        });
      }

      await engine.flushPending();

      // Identical edit auto-converged with no conflict; overflow recovered remote create & delete
      expect(await NodeFSP.readFile(NodePath.join(opened.localPath, "same.ts"), "utf8")).toBe(
        "both-v1",
      );
      expect(
        await NodeFSP.readFile(NodePath.join(opened.localPath, "new-from-remote.ts"), "utf8"),
      ).toBe("hello after overflow");
      await expect(
        NodeFSP.stat(NodePath.join(opened.localPath, "missed-delete.ts")),
      ).rejects.toThrow();

      // Divergent edit held as path-scoped conflict: local disk preserved, no sibling .sync-conflict file
      expect(await NodeFSP.readFile(NodePath.join(opened.localPath, "diverge.ts"), "utf8")).toBe(
        "local-v1",
      );
      const entriesInRoot = await NodeFSP.readdir(opened.localPath);
      expect(entriesInRoot.some((name) => name.includes("conflict"))).toBe(false);

      const mirrorState = engine.getMirrorState({ environmentId: envId, workspaceRoot });
      expect(mirrorState?.state).toBe("conflict");
      expect(mirrorState?.conflicts).toHaveLength(1);
      expect(mirrorState?.conflicts[0]?.relativePath).toBe("diverge.ts");
      expect(mirrorState?.conflicts[0]?.reason).toBe("divergent-edit");
    } finally {
      await engine.dispose();
      await NodeFSP.rm(cacheRoot, { recursive: true, force: true });
    }
  });

  it("raises Case Conflict without clobbering on case-insensitive FS and executes two-step case-only renames", async () => {
    const cacheRoot = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-ws-case-"));
    const manual = createManualWatcher();
    const envId = EnvironmentId.make("env-remote-linux-case");
    const workspaceRoot = "/srv/repo-case";
    const remote = createFakeRemoteServer(workspaceRoot);
    remote.setFile("src/Foo.ts", "export const upper = 1;\n");
    remote.setFile("src/foo.ts", "export const lower = 2;\n");
    remote.setFile("src/App.ts", "export const app = true;\n");

    let activeSocket: FakeWebSocket | null = null;
    const renameSteps: Array<readonly [string, string]> = [];

    const engine = createLocalMirrorWorkspaceEngine({
      cacheRoot,
      platform: "darwin",
      fsCapabilities: {
        dev: 101,
        caseSensitive: false,
        supportsSymlinks: true,
        supportsExecBit: true,
        supportsClone: true,
      },
      renameOptions: {
        renameFn: async (from, to) => {
          renameSteps.push([NodePath.basename(from), NodePath.basename(to)]);
          await NodeFSP.rename(from, to);
        },
      },
      watcher: manual.watcher,
      fetchFn: remote.fetchFn,
      createWebSocket: () => {
        activeSocket = new FakeWebSocket();

        return activeSocket;
      },
      requestAccess: async (): Promise<DesktopLocalMirrorAccessCredentials> => ({
        httpBaseUrl: "https://remote.example",
        ticket: "scoped-ticket",
        expiresAtMillis: FIXED_EXPIRES_AT_MS,
      }),
    });

    try {
      const opened = await engine.openWorkspace({ environmentId: envId, workspaceRoot });
      expect(opened.ok).toBe(true);

      if (!opened.ok) return;

      // Neither colliding file was clobbered: Foo.ts stays intact on disk, foo.ts is held as case-conflict.
      expect(await NodeFSP.readFile(NodePath.join(opened.localPath, "src/Foo.ts"), "utf8")).toBe(
        "export const upper = 1;\n",
      );

      const state = engine.getMirrorState({ environmentId: envId, workspaceRoot });
      expect(state?.state).toBe("conflict");
      const caseConflict = state?.conflicts.find((c) => c.reason === "case-conflict");
      expect(caseConflict?.relativePath).toBe("src/foo.ts");
      expect(caseConflict?.collidingPaths).toEqual(["src/Foo.ts", "src/foo.ts"]);

      // Remote case-only rename src/App.ts -> src/app.ts executes via two-step .wino-case-* temp rename.
      renameSteps.length = 0;
      const appRec = remote.files.get("src/App.ts")!;
      remote.files.delete("src/App.ts");
      remote.files.set("src/app.ts", appRec);

      const subscribeSent = decodeClientMessage(activeSocket!.sent[0]!);

      if (subscribeSent.type === "subscribe") {
        activeSocket!.receiveServerMessage({
          type: "rescan_required",
          watchId: subscribeSent.watchId,
          reason: "watcher_overflow",
        });
      }

      await engine.flushPending();

      expect(await NodeFSP.readFile(NodePath.join(opened.localPath, "src/app.ts"), "utf8")).toBe(
        "export const app = true;\n",
      );
      expect(
        renameSteps.some(([from, to]) => from === "App.ts" && to.startsWith(".wino-case-")),
      ).toBe(true);
      expect(
        renameSteps.some(([from, to]) => from.startsWith(".wino-case-") && to === "app.ts"),
      ).toBe(true);
      // Remote src/foo.ts was never deleted by local sync.
      expect(remote.files.has("src/foo.ts")).toBe(true);
    } finally {
      await engine.dispose();
      await NodeFSP.rm(cacheRoot, { recursive: true, force: true });
    }
  });

  it("canonicalizes macOS NFD paths to UTF-8 NFC without echo loops and flags NFC collisions", async () => {
    const cacheRoot = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-ws-nfc-"));
    const manual = createManualWatcher();
    const envId = EnvironmentId.make("env-remote-nfc");
    const workspaceRoot = "/srv/repo-nfc";
    const remote = createFakeRemoteServer(workspaceRoot);
    remote.setFile("docs/caf\u00e9.md", "espresso\n");

    const engine = createLocalMirrorWorkspaceEngine({
      cacheRoot,
      watcher: manual.watcher,
      fetchFn: remote.fetchFn,
      createWebSocket: () => new FakeWebSocket(),
      requestAccess: async (): Promise<DesktopLocalMirrorAccessCredentials> => ({
        httpBaseUrl: "https://remote.example",
        ticket: "scoped-ticket",
        expiresAtMillis: FIXED_EXPIRES_AT_MS,
      }),
    });

    try {
      const opened = await engine.openWorkspace({ environmentId: envId, workspaceRoot });
      expect(opened.ok).toBe(true);

      if (!opened.ok) return;

      // Simulate macOS APFS storing the file in NFD form while Ancestor O holds NFC.
      await NodeFSP.rename(
        NodePath.join(opened.localPath, "docs/caf\u00e9.md"),
        NodePath.join(opened.localPath, "docs/cafe\u0301.md"),
      );

      remote.recordedOps.length = 0;
      manual.emit(NodePath.join(opened.localPath, "docs"), {
        kind: "change",
        fileName: "cafe\u0301.md",
      });
      await engine.flushPending();

      // Zero echo PUTs and zero deletes because NFD normalizes to matching NFC Ancestor O.
      expect(
        remote.recordedOps.filter((op) => op.method === "PUT" || op.method === "DELETE"),
      ).toEqual([]);

      // Adding a distinct NFC sibling creates a real NFC collision on disk -> flagged cleanly without duplicates.
      await NodeFSP.writeFile(NodePath.join(opened.localPath, "docs/caf\u00e9.md"), "nfc-copy\n");
      manual.emit(NodePath.join(opened.localPath, "docs"), {
        kind: "change",
        fileName: "caf\u00e9.md",
      });
      await engine.flushPending();

      const state = engine.getMirrorState({ environmentId: envId, workspaceRoot });
      expect(state?.conflicts.some((c) => c.reason === "nfc-collision")).toBe(true);
    } finally {
      await engine.dispose();
      await NodeFSP.rm(cacheRoot, { recursive: true, force: true });
    }
  });

  it("preserves +x bit and verbatim CRLF bytes on Windows edits and degrades symlinks gracefully without Developer Mode", async () => {
    const cacheRoot = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-ws-win-"));
    const manual = createManualWatcher();
    const envId = EnvironmentId.make("env-remote-linux-win");
    const workspaceRoot = "/srv/repo-win";
    const remote = createFakeRemoteServer(workspaceRoot);
    remote.setFile("scripts/deploy.sh", "#!/bin/sh\r\necho v1\r\n", true);
    remote.setFile("src/target.ts", "export const t = 1;\n", false);
    remote.setSymlink("src/portable-link.ts", "./target.ts");
    remote.setSymlink("src/escape-link.ts", "../../outside.txt");

    const engine = createLocalMirrorWorkspaceEngine({
      cacheRoot,
      platform: "win32",
      fsCapabilities: {
        dev: 202,
        caseSensitive: false,
        supportsSymlinks: false,
        supportsExecBit: false,
        supportsClone: false,
      },
      watcher: manual.watcher,
      fetchFn: remote.fetchFn,
      createWebSocket: () => new FakeWebSocket(),
      requestAccess: async (): Promise<DesktopLocalMirrorAccessCredentials> => ({
        httpBaseUrl: "https://remote.example",
        ticket: "scoped-ticket",
        expiresAtMillis: FIXED_EXPIRES_AT_MS,
      }),
    });

    try {
      const opened = await engine.openWorkspace({ environmentId: envId, workspaceRoot });
      expect(opened.ok).toBe(true);

      if (!opened.ok) return;

      const scriptPath = NodePath.join(opened.localPath, "scripts/deploy.sh");
      // Verbatim bytes preserved on download (CRLF untouched).
      expect(await NodeFSP.readFile(scriptPath, "utf8")).toBe("#!/bin/sh\r\necho v1\r\n");

      // Symlinks were skipped (neither written as plain text file nor escaping).
      await expect(
        NodeFSP.lstat(NodePath.join(opened.localPath, "src/portable-link.ts")),
      ).rejects.toThrow();
      await expect(
        NodeFSP.lstat(NodePath.join(opened.localPath, "src/escape-link.ts")),
      ).rejects.toThrow();

      const state = engine.getMirrorState({ environmentId: envId, workspaceRoot });
      expect(state?.skippedSymlinks).toEqual(
        expect.arrayContaining([
          { relativePath: "src/portable-link.ts", reason: "symlinks_unsupported" },
          { relativePath: "src/escape-link.ts", reason: "escapes_root" },
        ]),
      );
      expect(state?.notices?.some((n) => n.includes("Developer Mode"))).toBe(true);

      // Edit the executable script on Windows (non-executable disk mode 0o644) with CRLF bytes ->
      // remote Linux MUST preserve +x (executable: true) and exact CRLF bytes, and remote symlink must NOT be deleted!
      await NodeFSP.writeFile(scriptPath, "#!/bin/sh\r\necho v2\r\n");
      await NodeFSP.chmod(scriptPath, 0o644);
      manual.emit(NodePath.join(opened.localPath, "scripts"), {
        kind: "change",
        fileName: "deploy.sh",
      });
      await engine.flushPending();

      const remoteScript = remote.files.get("scripts/deploy.sh");
      expect(remoteScript?.executable).toBe(true);
      expect(new TextDecoder().decode(remoteScript?.bytes)).toBe("#!/bin/sh\r\necho v2\r\n");
      expect(remote.symlinks.get("src/portable-link.ts")).toBe("./target.ts");
    } finally {
      await engine.dispose();
      await NodeFSP.rm(cacheRoot, { recursive: true, force: true });
    }
  });

  it("round-trips portable relative symlinks on POSIX while rejecting escaping and absolute symlinks locally", async () => {
    const cacheRoot = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-ws-posix-link-"));
    const manual = createManualWatcher();
    const envId = EnvironmentId.make("env-remote-posix-link");
    const workspaceRoot = "/srv/repo-posix-link";
    const remote = createFakeRemoteServer(workspaceRoot);
    remote.setFile("src/target.ts", "export const ok = true;\n");
    remote.setSymlink("src/from-remote.ts", "./target.ts");
    remote.setSymlink("src/bad-abs.ts", "/etc/passwd");

    const engine = createLocalMirrorWorkspaceEngine({
      cacheRoot,
      platform: "linux",
      fsCapabilities: {
        dev: 404,
        caseSensitive: true,
        supportsSymlinks: true,
        supportsExecBit: true,
        supportsClone: false,
      },
      watcher: manual.watcher,
      fetchFn: remote.fetchFn,
      createWebSocket: () => new FakeWebSocket(),
      requestAccess: async (): Promise<DesktopLocalMirrorAccessCredentials> => ({
        httpBaseUrl: "https://remote.example",
        ticket: "scoped-ticket",
        expiresAtMillis: FIXED_EXPIRES_AT_MS,
      }),
    });

    try {
      const opened = await engine.openWorkspace({ environmentId: envId, workspaceRoot });
      expect(opened.ok).toBe(true);

      if (!opened.ok) return;

      // Portable remote symlink materialized as a real OS symlink.
      const remoteLinkPath = NodePath.join(opened.localPath, "src/from-remote.ts");
      expect((await NodeFSP.lstat(remoteLinkPath)).isSymbolicLink()).toBe(true);
      expect(await NodeFSP.readlink(remoteLinkPath)).toBe("./target.ts");

      // Absolute remote symlink was skipped and never created locally.
      await expect(
        NodeFSP.lstat(NodePath.join(opened.localPath, "src/bad-abs.ts")),
      ).rejects.toThrow();

      // Create one portable local symlink and one escaping local symlink -> only portable pushes to remote.
      await NodeFSP.symlink("./target.ts", NodePath.join(opened.localPath, "src/from-local.ts"));
      await NodeFSP.symlink(
        "../../escape.txt",
        NodePath.join(opened.localPath, "src/local-escape.ts"),
      );
      manual.emit(NodePath.join(opened.localPath, "src"), {
        kind: "change",
        fileName: "from-local.ts",
      });
      await engine.flushPending();

      expect(remote.symlinks.get("src/from-local.ts")).toBe("./target.ts");
      expect(remote.symlinks.has("src/local-escape.ts")).toBe(false);

      const state = engine.getMirrorState({ environmentId: envId, workspaceRoot });
      expect(state?.skippedSymlinks).toEqual(
        expect.arrayContaining([
          { relativePath: "src/bad-abs.ts", reason: "absolute_target" },
          { relativePath: "src/local-escape.ts", reason: "escapes_root" },
        ]),
      );
    } finally {
      await engine.dispose();
      await NodeFSP.rm(cacheRoot, { recursive: true, force: true });
    }
  });

  it("pauses and resumes sync while recording PII-safe diagnostics for waves, echoes, overflows, and skipped files", async () => {
    const cacheRoot = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-ws-pause-diag-"));
    const manual = createManualWatcher();
    const envId = EnvironmentId.make("env-remote-pause");
    const workspaceRoot = "/srv/private-repo-secret";
    const remote = createFakeRemoteServer(workspaceRoot);
    remote.setFile("src/secret-file.ts", "export const v = 1;\n");

    let activeSocket: FakeWebSocket | null = null;
    let clock = 10_000;

    const nowFn = () => {
      clock += 12;

      return clock;
    };

    const diagnostics = createLocalMirrorDiagnostics({ nowMs: nowFn });

    const engine = createLocalMirrorWorkspaceEngine({
      cacheRoot,
      watcher: manual.watcher,
      fetchFn: remote.fetchFn,
      createWebSocket: () => {
        activeSocket = new FakeWebSocket();

        return activeSocket;
      },
      diagnostics,
      now: nowFn,
      requestAccess: async (): Promise<DesktopLocalMirrorAccessCredentials> => ({
        httpBaseUrl: "https://remote.example",
        ticket: "scoped-ticket",
        expiresAtMillis: FIXED_EXPIRES_AT_MS,
      }),
    });

    try {
      const opened = await engine.openWorkspace({ environmentId: envId, workspaceRoot });
      expect(opened.ok).toBe(true);

      if (!opened.ok) return;

      // Echo from watcher with unchanged disk bytes -> absorbed and recorded
      manual.emit(NodePath.join(opened.localPath, "src"), {
        kind: "change",
        fileName: "secret-file.ts",
      });
      await engine.flushPending();

      // Pause sync: local edits must NOT push while paused
      const paused = await engine.pauseMirror({ environmentId: envId, workspaceRoot });
      expect(paused).toBe(true);
      expect(engine.getMirrorState({ environmentId: envId, workspaceRoot })?.state).toBe("paused");

      const opsWhilePaused = remote.recordedOps.length;
      await NodeFSP.writeFile(
        NodePath.join(opened.localPath, "src", "secret-file.ts"),
        "export const v = 2;\n",
      );
      manual.emit(NodePath.join(opened.localPath, "src"), {
        kind: "change",
        fileName: "secret-file.ts",
      });
      await engine.flushPending();
      expect(remote.recordedOps.length).toBe(opsWhilePaused);
      expect(new TextDecoder().decode(remote.files.get("src/secret-file.ts")?.bytes)).toBe(
        "export const v = 1;\n",
      );

      // Resume sync: pending local edit reconciles to remote and state returns to synced
      const resumed = await engine.resumeMirror({ environmentId: envId, workspaceRoot });
      expect(resumed).toBe(true);
      await engine.flushPending();
      expect(engine.getMirrorState({ environmentId: envId, workspaceRoot })?.state).toBe("synced");
      expect(new TextDecoder().decode(remote.files.get("src/secret-file.ts")?.bytes)).toBe(
        "export const v = 2;\n",
      );

      // Trigger watcher overflow rescan_required
      const subscribeSent = decodeClientMessage(activeSocket!.sent.at(-1)!);

      if (subscribeSent.type === "subscribe") {
        activeSocket!.receiveServerMessage({
          type: "rescan_required",
          watchId: subscribeSent.watchId,
          reason: "watcher_overflow",
        });
      }

      await engine.flushPending();

      const snapshot = diagnostics.snapshot({
        activeMirrorCount: engine.listMirrors().length,
        activeSingleFileCount: 0,
        activeConflictCount: 0,
        totalSkippedLargeFiles: 0,
      });

      expect(snapshot.echoesAbsorbed).toBeGreaterThanOrEqual(1);
      expect(snapshot.watcherOverflows).toBe(1);
      expect(snapshot.lastRttMs).not.toBeNull();
      expect(snapshot.lastWaveTimings).not.toBeNull();
      expect(snapshot.entries.some((entry) => entry.kind === "pause")).toBe(true);
      expect(snapshot.entries.some((entry) => entry.kind === "resume")).toBe(true);

      const serialized = serializeLocalMirrorDiagnostics(snapshot);
      expect(serialized).not.toContain("secret-file.ts");
      expect(serialized).not.toContain("private-repo-secret");
    } finally {
      await engine.dispose();
      await NodeFSP.rm(cacheRoot, { recursive: true, force: true });
    }
  });

  it("wires TreeScanner seam, 30 s idle safety-net scan scheduler, and WS 4401 session revocation callback", async () => {
    const cacheRoot = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-ws-wiring-"));
    const envId = EnvironmentId.make("env-wire");
    const workspaceRoot = "/srv/repo-wire";
    const remote = createFakeRemoteServer(workspaceRoot);
    remote.setFile("src/app.ts", "export const v = 1;\n");

    const manual = createManualWatcher();
    const fallbackScanner = createFsTreeScanner();
    let scanCalls = 0;

    const spyTreeScanner: TreeScanner = {
      async scanTree(rootPath, scanOptions) {
        scanCalls += 1;

        return fallbackScanner.scanTree(rootPath, scanOptions);
      },
    };

    const scheduledTimers: Array<{
      readonly delayMs: number;
      readonly callback: () => void;
      cleared: boolean;
    }> = [];

    const revokedEnvs: EnvironmentId[] = [];
    let activeSocket: FakeWebSocket | null = null;

    const engine = createLocalMirrorWorkspaceEngine({
      cacheRoot,
      platform: "linux",
      watcher: manual.watcher,
      treeScanner: spyTreeScanner,
      fetchFn: remote.fetchFn,
      createWebSocket: () => {
        activeSocket = new FakeWebSocket();

        return activeSocket;
      },
      scheduleSafetyScanTimer: (callback, delayMs) => {
        const entry = { delayMs, callback, cleared: false };
        scheduledTimers.push(entry);

        return () => {
          entry.cleared = true;
        };
      },
      onSessionRevoked: (environmentId) => {
        revokedEnvs.push(environmentId);
      },
      requestAccess: async () => ({
        httpBaseUrl: "https://remote.example",
        ticket: "ticket-wire",
        expiresAtMillis: FIXED_EXPIRES_AT_MS,
        environmentId: envId,
      }),
    });

    try {
      const opened = await engine.openWorkspace({
        environmentId: envId,
        workspaceRoot,
      });

      expect(opened.ok).toBe(true);

      if (!opened.ok) return;

      // Safety scan scheduler armed with the default 30 s idle interval
      const activeTimer = scheduledTimers.find((t) => !t.cleared);
      expect(activeTimer?.delayMs).toBe(30_000);

      // Remote file changes silently (without WS delta) -> 30 s idle safety-net scan reconciles it via TreeScanner!
      remote.setFile("src/app.ts", "export const v = 2;\n");
      activeTimer!.callback();
      await engine.flushPending();

      expect(scanCalls).toBeGreaterThanOrEqual(1);
      expect(await NodeFSP.readFile(NodePath.join(opened.localPath, "src", "app.ts"), "utf8")).toBe(
        "export const v = 2;\n",
      );

      // Local watcher overflow triggers immediate safety-net reconcile
      const scansBeforeOverflow = scanCalls;
      remote.setFile("src/app.ts", "export const v = 3;\n");
      manual.emit(opened.localPath, { kind: "overflow", reason: "watcher_overflow" });
      await engine.flushPending();

      expect(scanCalls).toBeGreaterThan(scansBeforeOverflow);
      expect(await NodeFSP.readFile(NodePath.join(opened.localPath, "src", "app.ts"), "utf8")).toBe(
        "export const v = 3;\n",
      );

      // Server closing WS with 4401 (session revoked) notifies onSessionRevoked immediately
      expect(activeSocket).not.toBeNull();
      activeSocket!.closeFromServer(4401);
      expect(revokedEnvs).toEqual([envId]);
    } finally {
      await engine.dispose();
      await NodeFSP.rm(cacheRoot, { recursive: true, force: true });
    }
  });
});
