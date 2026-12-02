// @effect-diagnostics nodeBuiltinImport:off -- Tests LocalMirrorWorkspaceEngine conflict hold, out-of-tree diff/resolve, and mass-deletion circuit breakers against real cache files.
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
  type LocalMirrorWatchServerMessage,
} from "@t3tools/contracts";
import {
  encodeDedupFileRecords,
  encodePackFrame,
  LOCAL_MIRROR_PACK_ENCODING,
  LOCAL_MIRROR_PACK_FRAME_KIND,
} from "@t3tools/shared/localMirrorPack";
import type { WorkspaceWatchEvent, WorkspaceWatcher } from "@t3tools/shared/localMirrorWatcher";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import type {
  LocalMirrorWebSocketEvent,
  LocalMirrorWebSocketLike,
} from "./LocalMirrorSingleFileEngine.ts";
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

  return { watcher, emit };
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
  const recordedDeletes: string[] = [];

  const setFile = (rel: string, content: string | Uint8Array, executable = false) => {
    const bytes = Predicate.isString(content) ? new TextEncoder().encode(content) : content;
    files.set(rel, { bytes, executable, mtimeMs: 1000 });
    const parts = rel.split("/");

    for (let i = 1; i < parts.length; i++) {
      dirs.add(parts.slice(0, i).join("/"));
    }
  };

  const getText = (rel: string): string | null => {
    const rec = files.get(rel);

    return rec ? new TextDecoder().decode(rec.bytes) : null;
  };

  const fetchFn = async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(Predicate.isString(input) ? input : input.toString());
    const method = init?.method ?? "GET";

    if (url.pathname === LOCAL_MIRROR_PACK_ROUTE && method === "GET") {
      const metaFrame = encodePackFrame(
        LOCAL_MIRROR_PACK_FRAME_KIND.META,
        LOCAL_MIRROR_PACK_ENCODING.RAW,
        new TextEncoder().encode(
          JSON.stringify({
            workspaceRoot,
            dirs: [...dirs].sort(),
            skippedLargeFiles: [],
            totalFiles: files.size,
            totalBytes: [...files.values()].reduce((sum, f) => sum + f.bytes.byteLength, 0),
          }),
        ),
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
      const entries = [
        ...[...dirs].sort().map((relativePath) => ({
          kind: "dir" as const,
          relativePath,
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
        skippedLargeFiles: [],
        totalFiles: files.size,
        totalBytes: [...files.values()].reduce((sum, f) => sum + f.bytes.byteLength, 0),
      });
    }

    if (url.pathname === LOCAL_MIRROR_FILE_ROUTE) {
      const rel = url.searchParams.get("relativePath") ?? "";

      if (method === "GET") {
        const rec = files.get(rel);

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
        const ifMatch = headers.get("If-Match");
        const existing = files.get(rel);
        const existingSha = existing ? sha256Hex(existing.bytes) : "NONE";

        if (ifMatch !== existingSha) {
          return Response.json(
            {
              error: "conflict",
              expectedSha256: ifMatch,
              remote: existing
                ? {
                    relativePath: rel,
                    sha256: existingSha,
                    sizeBytes: existing.bytes.byteLength,
                    mtimeMs: existing.mtimeMs,
                    executable: existing.executable,
                  }
                : null,
            },
            { status: 409 },
          );
        }

        const bodyBytes =
          init?.body instanceof Uint8Array
            ? new Uint8Array(init.body)
            : new TextEncoder().encode(Predicate.isString(init?.body) ? init.body : "");

        const executable = headers.get(LOCAL_MIRROR_EXECUTABLE_HEADER) === "1";
        setFile(rel, bodyBytes, executable);

        return Response.json({
          relativePath: rel,
          sha256: sha256Hex(bodyBytes),
          sizeBytes: bodyBytes.byteLength,
          mtimeMs: 1000,
          executable,
        });
      }

      if (method === "DELETE") {
        const headers = new Headers(init?.headers);
        const ifMatch = headers.get("If-Match");
        const existing = files.get(rel);

        if (!existing) return Response.json({ error: "not_found" }, { status: 404 });

        const existingSha = sha256Hex(existing.bytes);

        if (ifMatch !== existingSha) {
          return Response.json(
            {
              error: "conflict",
              expectedSha256: ifMatch,
              remote: {
                relativePath: rel,
                sha256: existingSha,
                sizeBytes: existing.bytes.byteLength,
                mtimeMs: existing.mtimeMs,
                executable: existing.executable,
              },
            },
            { status: 409 },
          );
        }

        files.delete(rel);
        recordedDeletes.push(rel);

        return Response.json({ deleted: true, relativePath: rel });
      }
    }

    if (url.pathname === LOCAL_MIRROR_OPS_ROUTE && method === "POST") {
      const op = decodeOpsRequest(Predicate.isString(init?.body) ? init.body : "{}");

      if (op.op === "mkdir") {
        dirs.add(op.relativePath);

        return Response.json({ ok: true, op: "mkdir" });
      }

      if (op.op === "rmdir") {
        dirs.delete(op.relativePath);

        return Response.json({ ok: true, op: "rmdir" });
      }

      if (op.op === "rename") {
        const src = files.get(op.fromRelativePath);

        if (!src) return Response.json({ error: "not_found" }, { status: 404 });

        files.delete(op.fromRelativePath);
        setFile(op.toRelativePath, src.bytes, src.executable);

        return Response.json({ ok: true, op: "rename" });
      }
    }

    return Response.json({ error: "not_found" }, { status: 404 });
  };

  return { files, dirs, setFile, getText, fetchFn, recordedDeletes };
}

async function listAllWorkspaceFiles(rootDir: string): Promise<string[]> {
  const results: string[] = [];
  const stack = [""];

  while (stack.length > 0) {
    const rel = stack.pop()!;
    const abs = rel.length === 0 ? rootDir : NodePath.join(rootDir, rel);
    const entries = await NodeFSP.readdir(abs, { withFileTypes: true });

    for (const entry of entries) {
      const childRel = rel.length === 0 ? entry.name : `${rel}/${entry.name}`;

      if (entry.isDirectory()) {
        stack.push(childRel);
      } else {
        results.push(childRel);
      }
    }
  }

  return results.sort();
}

describe("LocalMirrorWorkspaceEngine Conflict Hold, diff/resolve, and circuit breakers", () => {
  it("holds divergent path out-of-tree with Ancestor O + remote blob while unaffected files keep syncing, and converges on Keep Local / Keep Remote", async () => {
    const cacheRoot = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-lm-safety-"));
    const envId = EnvironmentId.make("env-safety-1");
    const workspaceRoot = "/srv/repo-safety";
    const remote = createFakeRemoteServer(workspaceRoot);
    remote.setFile("src/shared.ts", "export const v = 0;\n");
    remote.setFile("src/other.ts", "export const other = 'init';\n");

    const manualWatcher = createManualWatcher();
    let activeSocket: FakeWebSocket | null = null;

    const engine = createLocalMirrorWorkspaceEngine({
      cacheRoot,
      watcher: manualWatcher.watcher,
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

      // Edit shared.ts locally AND remotely to divergent contents
      const sharedLocalPath = NodePath.join(opened.localPath, "src", "shared.ts");
      await NodeFSP.writeFile(sharedLocalPath, "export const v = 1; // local\n");
      remote.setFile("src/shared.ts", "export const v = 2; // remote\n");

      // Trigger local sync (hits 409 -> reconciles -> places ONLY src/shared.ts into Conflict Hold)
      manualWatcher.emit(NodePath.join(opened.localPath, "src"), {
        kind: "change",
        fileName: "shared.ts",
      });
      await engine.flushPending();

      // Verify both disks are untouched and zero .sync-conflict sibling files exist anywhere in workspace
      expect(await NodeFSP.readFile(sharedLocalPath, "utf8")).toBe(
        "export const v = 1; // local\n",
      );
      expect(remote.getText("src/shared.ts")).toBe("export const v = 2; // remote\n");
      const allWorkspaceFiles = await listAllWorkspaceFiles(opened.localPath);
      expect(allWorkspaceFiles.some((f) => f.includes("sync-conflict"))).toBe(false);

      // Verify out-of-tree conflict inspection & diff includes local, remote, and Ancestor O
      const conflicts = engine.listConflicts({ environmentId: envId, workspaceRoot });
      expect(conflicts).toHaveLength(1);
      expect(conflicts[0]?.relativePath).toBe("src/shared.ts");
      expect(conflicts[0]?.reason).toBe("divergent-edit");
      expect(
        conflicts[0]?.conflictDirPath.startsWith(NodePath.join(cacheRoot, ".meta", "conflicts")),
      ).toBe(true);

      const diff = await engine.getConflictDiff({
        environmentId: envId,
        workspaceRoot,
        relativePath: "src/shared.ts",
      });

      expect(diff.ok).toBe(true);

      if (diff.ok) {
        expect(diff.ancestorExists).toBe(true);
        expect(diff.ancestorContent).toBe("export const v = 0;\n");
        expect(diff.localContent).toBe("export const v = 1; // local\n");
        expect(diff.remoteContent).toBe("export const v = 2; // remote\n");
        expect(diff.unifiedDiff).toContain("-export const v = 2; // remote");
        expect(diff.unifiedDiff).toContain("+export const v = 1; // local");
      }

      // Unaffected file continues syncing in BOTH directions while src/shared.ts is held!
      const otherLocalPath = NodePath.join(opened.localPath, "src", "other.ts");
      await NodeFSP.writeFile(otherLocalPath, "export const other = 'local-ok';\n");
      manualWatcher.emit(NodePath.join(opened.localPath, "src"), {
        kind: "change",
        fileName: "other.ts",
      });
      await engine.flushPending();
      expect(remote.getText("src/other.ts")).toBe("export const other = 'local-ok';\n");

      // And src/shared.ts remained untouched during that sync!
      expect(remote.getText("src/shared.ts")).toBe("export const v = 2; // remote\n");

      // Resolve with Keep Local -> converges remote to local, clears hold, cleans .meta/conflicts/
      const conflictDir = conflicts[0]!.conflictDirPath;

      const resolved = await engine.resolveConflict({
        environmentId: envId,
        workspaceRoot,
        relativePath: "src/shared.ts",
        action: "keep-local",
      });

      expect(resolved).toEqual({
        ok: true,
        relativePath: "src/shared.ts",
        resolvedAction: "keep-local",
      });
      expect(remote.getText("src/shared.ts")).toBe("export const v = 1; // local\n");
      expect(await NodeFSP.readFile(sharedLocalPath, "utf8")).toBe(
        "export const v = 1; // local\n",
      );
      expect(engine.listConflicts({ environmentId: envId, workspaceRoot })).toHaveLength(0);
      expect(engine.getMirrorState({ environmentId: envId, workspaceRoot })?.state).toBe("synced");
      await expect(NodeFSP.stat(conflictDir)).rejects.toThrow();

      // Now trigger a second divergent conflict and resolve with Keep Remote
      await NodeFSP.writeFile(sharedLocalPath, "export const v = 3; // local2\n");
      remote.setFile("src/shared.ts", "export const v = 4; // remote2\n");

      const sub = decodeClientMessage(activeSocket!.sent[0]!);

      if (sub.type === "subscribe") {
        const bytes = new TextEncoder().encode("export const v = 4; // remote2\n");
        activeSocket!.receiveServerMessage({
          type: "delta",
          watchId: sub.watchId,
          relativePath: "src/shared.ts",
          sha256: sha256Hex(bytes),
          sizeBytes: bytes.byteLength,
          mtimeMs: 2000,
          executable: false,
          encoding: "raw",
          contentBase64: Buffer.from(bytes).toString("base64"),
        });
      }

      await engine.flushPending();
      expect(engine.listConflicts({ environmentId: envId, workspaceRoot })).toHaveLength(1);

      const resolvedRemote = await engine.resolveConflict({
        environmentId: envId,
        workspaceRoot,
        relativePath: "src/shared.ts",
        action: "keep-remote",
      });

      expect(resolvedRemote).toEqual({
        ok: true,
        relativePath: "src/shared.ts",
        resolvedAction: "keep-remote",
      });
      expect(await NodeFSP.readFile(sharedLocalPath, "utf8")).toBe(
        "export const v = 4; // remote2\n",
      );
      expect(remote.getText("src/shared.ts")).toBe("export const v = 4; // remote2\n");
      expect(engine.getMirrorState({ environmentId: envId, workspaceRoot })?.state).toBe("synced");
    } finally {
      await engine.dispose();
      await NodeFSP.rm(cacheRoot, { recursive: true, force: true });
    }
  });

  it("handles Modify-vs-Delete races in both directions with Keep Modified and Confirm Delete", async () => {
    const cacheRoot = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-lm-moddel-"));
    const envId = EnvironmentId.make("env-moddel");
    const workspaceRoot = "/srv/repo-moddel";
    const remote = createFakeRemoteServer(workspaceRoot);
    remote.setFile("a.txt", "orig-a\n");
    remote.setFile("b.txt", "orig-b\n");

    const manualWatcher = createManualWatcher();
    let activeSocket: FakeWebSocket | null = null;

    const engine = createLocalMirrorWorkspaceEngine({
      cacheRoot,
      watcher: manualWatcher.watcher,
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

      // Race 1 (modify-delete-local): local edits a.txt, remote deletes a.txt
      await NodeFSP.writeFile(NodePath.join(opened.localPath, "a.txt"), "local-edit-a\n");
      remote.files.delete("a.txt");

      // Race 2 (modify-delete-remote): local deletes b.txt, remote edits b.txt
      await NodeFSP.unlink(NodePath.join(opened.localPath, "b.txt"));
      remote.setFile("b.txt", "remote-edit-b\n");

      const sub = decodeClientMessage(activeSocket!.sent[0]!);

      if (sub.type === "subscribe") {
        activeSocket!.receiveServerMessage({
          type: "rescan_required",
          watchId: sub.watchId,
          reason: "watcher_overflow",
        });
      }

      await engine.flushPending();

      const conflicts = engine.listConflicts({ environmentId: envId, workspaceRoot });
      expect(conflicts.map((c) => [c.relativePath, c.reason]).sort()).toEqual([
        ["a.txt", "modify-delete-local"],
        ["b.txt", "modify-delete-remote"],
      ]);

      // Resolve a.txt with Keep Modified -> restores local-edit-a onto remote!
      const resA = await engine.resolveConflict({
        environmentId: envId,
        workspaceRoot,
        relativePath: "a.txt",
        action: "keep-modified",
      });

      expect(resA).toEqual({ ok: true, relativePath: "a.txt", resolvedAction: "keep-local" });
      expect(remote.getText("a.txt")).toBe("local-edit-a\n");
      expect(await NodeFSP.readFile(NodePath.join(opened.localPath, "a.txt"), "utf8")).toBe(
        "local-edit-a\n",
      );

      // Resolve b.txt with Confirm Delete -> deletes remote b.txt to match local delete!
      const resB = await engine.resolveConflict({
        environmentId: envId,
        workspaceRoot,
        relativePath: "b.txt",
        action: "confirm-delete",
      });

      expect(resB).toEqual({ ok: true, relativePath: "b.txt", resolvedAction: "keep-local" });
      expect(remote.getText("b.txt")).toBeNull();
      await expect(NodeFSP.stat(NodePath.join(opened.localPath, "b.txt"))).rejects.toThrow();
      expect(engine.getMirrorState({ environmentId: envId, workspaceRoot })?.state).toBe("synced");

      // Also verify the inverse actions: modify-delete-local + confirm-delete, modify-delete-remote + keep-modified
      remote.setFile("c.txt", "orig-c\n");
      remote.setFile("d.txt", "orig-d\n");

      if (sub.type === "subscribe") {
        activeSocket!.receiveServerMessage({
          type: "rescan_required",
          watchId: sub.watchId,
          reason: "watcher_overflow",
        });
      }

      await engine.flushPending();

      await NodeFSP.writeFile(NodePath.join(opened.localPath, "c.txt"), "local-edit-c\n");
      remote.files.delete("c.txt");
      await NodeFSP.unlink(NodePath.join(opened.localPath, "d.txt"));
      remote.setFile("d.txt", "remote-edit-d\n");

      if (sub.type === "subscribe") {
        activeSocket!.receiveServerMessage({
          type: "rescan_required",
          watchId: sub.watchId,
          reason: "watcher_overflow",
        });
      }

      await engine.flushPending();

      // c.txt (modify-delete-local) + confirm-delete -> deletes local c.txt
      const resC = await engine.resolveConflict({
        environmentId: envId,
        workspaceRoot,
        relativePath: "c.txt",
        action: "confirm-delete",
      });

      expect(resC).toEqual({ ok: true, relativePath: "c.txt", resolvedAction: "keep-remote" });
      await expect(NodeFSP.stat(NodePath.join(opened.localPath, "c.txt"))).rejects.toThrow();
      expect(remote.getText("c.txt")).toBeNull();

      // d.txt (modify-delete-remote) + keep-modified -> restores remote-edit-d locally
      const resD = await engine.resolveConflict({
        environmentId: envId,
        workspaceRoot,
        relativePath: "d.txt",
        action: "keep-modified",
      });

      expect(resD).toEqual({ ok: true, relativePath: "d.txt", resolvedAction: "keep-remote" });
      expect(await NodeFSP.readFile(NodePath.join(opened.localPath, "d.txt"), "utf8")).toBe(
        "remote-edit-d\n",
      );
      expect(engine.getMirrorState({ environmentId: envId, workspaceRoot })?.state).toBe("synced");
    } finally {
      await engine.dispose();
      await NodeFSP.rm(cacheRoot, { recursive: true, force: true });
    }
  });

  it("halts sync on root-emptied (O >= 2 -> 0) in both directions and restores on abort", async () => {
    const cacheRoot = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-lm-empty-"));
    const envId = EnvironmentId.make("env-empty");
    const workspaceRoot = "/srv/repo-empty";
    const remote = createFakeRemoteServer(workspaceRoot);
    remote.setFile("one.ts", "export const one = 1;\n");
    remote.setFile("two.ts", "export const two = 2;\n");

    const manualWatcher = createManualWatcher();
    let activeSocket: FakeWebSocket | null = null;

    const engine = createLocalMirrorWorkspaceEngine({
      cacheRoot,
      watcher: manualWatcher.watcher,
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

      // 1. Local root emptied -> halts before deleting remote files
      await NodeFSP.unlink(NodePath.join(opened.localPath, "one.ts"));
      await NodeFSP.unlink(NodePath.join(opened.localPath, "two.ts"));
      manualWatcher.emit(opened.localPath, { kind: "change", fileName: "two.ts" });
      await engine.flushPending();

      const haltedLocal = engine.getMirrorState({ environmentId: envId, workspaceRoot });
      expect(haltedLocal?.state).toBe("halted");
      expect(haltedLocal?.circuitBreaker?.kind).toBe("root-emptied");
      expect(haltedLocal?.circuitBreaker?.direction).toBe("local-to-remote");
      expect(remote.files.size).toBe(2);
      expect(remote.recordedDeletes).toHaveLength(0);

      // Abort restores missing files back from remote and resumes synced
      const aborted = await engine.abortMassDelete({ environmentId: envId, workspaceRoot });
      expect(aborted).toEqual({ ok: true });
      expect(await NodeFSP.readFile(NodePath.join(opened.localPath, "one.ts"), "utf8")).toBe(
        "export const one = 1;\n",
      );
      expect(await NodeFSP.readFile(NodePath.join(opened.localPath, "two.ts"), "utf8")).toBe(
        "export const two = 2;\n",
      );
      expect(engine.getMirrorState({ environmentId: envId, workspaceRoot })?.state).toBe("synced");

      // 2. Remote root emptied -> halts before deleting local files
      remote.files.clear();
      const sub = decodeClientMessage(activeSocket!.sent[0]!);

      if (sub.type === "subscribe") {
        activeSocket!.receiveServerMessage({
          type: "rescan_required",
          watchId: sub.watchId,
          reason: "watcher_overflow",
        });
      }

      await engine.flushPending();

      const haltedRemote = engine.getMirrorState({ environmentId: envId, workspaceRoot });
      expect(haltedRemote?.state).toBe("halted");
      expect(haltedRemote?.circuitBreaker?.kind).toBe("root-emptied");
      expect(haltedRemote?.circuitBreaker?.direction).toBe("remote-to-local");
      expect(await NodeFSP.readFile(NodePath.join(opened.localPath, "one.ts"), "utf8")).toBe(
        "export const one = 1;\n",
      );
      expect(await NodeFSP.readFile(NodePath.join(opened.localPath, "two.ts"), "utf8")).toBe(
        "export const two = 2;\n",
      );
    } finally {
      await engine.dispose();
      await NodeFSP.rm(cacheRoot, { recursive: true, force: true });
    }
  });

  it("pauses Local -> Remote mass deletes (>50% and >50 files) for confirmation or restore, while Remote -> Local branch switches flow freely", async () => {
    const cacheRoot = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-lm-massdel-"));
    const envId = EnvironmentId.make("env-massdel");
    const workspaceRoot = "/srv/repo-massdel";
    const remote = createFakeRemoteServer(workspaceRoot);

    for (let i = 0; i < 100; i++) {
      remote.setFile(`f-${String(i).padStart(3, "0")}.txt`, `content-${i}\n`);
    }

    const manualWatcher = createManualWatcher();
    let activeSocket: FakeWebSocket | null = null;

    const engine = createLocalMirrorWorkspaceEngine({
      cacheRoot,
      watcher: manualWatcher.watcher,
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

      // Delete 55 of 100 files locally (>50% and >50 files)
      for (let i = 0; i < 55; i++) {
        await NodeFSP.unlink(
          NodePath.join(opened.localPath, `f-${String(i).padStart(3, "0")}.txt`),
        );
      }

      manualWatcher.emit(opened.localPath, { kind: "change", fileName: "f-054.txt" });
      await engine.flushPending();

      const paused = engine.getMirrorState({ environmentId: envId, workspaceRoot });
      expect(paused?.state).toBe("halted");
      expect(paused?.circuitBreaker?.kind).toBe("local-mass-delete");
      expect(paused?.circuitBreaker?.deletedFileCount).toBe(55);
      expect(remote.files.size).toBe(100);
      expect(remote.recordedDeletes).toHaveLength(0);

      // Abort restores all 55 files locally without touching remote
      expect(await engine.abortMassDelete({ environmentId: envId, workspaceRoot })).toEqual({
        ok: true,
      });
      expect((await listAllWorkspaceFiles(opened.localPath)).length).toBe(100);
      expect(engine.getMirrorState({ environmentId: envId, workspaceRoot })?.state).toBe("synced");

      // Delete 55 files again and explicitly CONFIRM mass delete
      for (let i = 0; i < 55; i++) {
        await NodeFSP.unlink(
          NodePath.join(opened.localPath, `f-${String(i).padStart(3, "0")}.txt`),
        );
      }

      manualWatcher.emit(opened.localPath, { kind: "change", fileName: "f-054.txt" });
      await engine.flushPending();
      expect(engine.getMirrorState({ environmentId: envId, workspaceRoot })?.state).toBe("halted");

      expect(await engine.confirmMassDelete({ environmentId: envId, workspaceRoot })).toEqual({
        ok: true,
      });
      expect(remote.files.size).toBe(45);
      expect(remote.recordedDeletes).toHaveLength(55);
      expect(engine.getMirrorState({ environmentId: envId, workspaceRoot })?.state).toBe("synced");

      // Now simulate a Remote -> Local branch switch deleting >50% and >50 files (leaving root non-empty)
      for (let i = 100; i < 200; i++) {
        remote.setFile(`f-${String(i).padStart(3, "0")}.txt`, `branch-${i}\n`);
      }

      const sub = decodeClientMessage(activeSocket!.sent[0]!);

      if (sub.type === "subscribe") {
        activeSocket!.receiveServerMessage({
          type: "rescan_required",
          watchId: sub.watchId,
          reason: "watcher_overflow",
        });
      }

      await engine.flushPending();
      expect((await listAllWorkspaceFiles(opened.localPath)).length).toBe(145);

      // Switch branch remotely: delete 100 of 145 files (69% and >50 files), leaving 45 files
      for (let i = 100; i < 200; i++) {
        remote.files.delete(`f-${String(i).padStart(3, "0")}.txt`);
      }

      if (sub.type === "subscribe") {
        activeSocket!.receiveServerMessage({
          type: "rescan_required",
          watchId: sub.watchId,
          reason: "watcher_overflow",
        });
      }

      await engine.flushPending();

      const afterBranchSwitch = engine.getMirrorState({ environmentId: envId, workspaceRoot });
      expect(afterBranchSwitch?.state).toBe("synced");
      expect(afterBranchSwitch?.circuitBreaker).toBeNull();
      expect((await listAllWorkspaceFiles(opened.localPath)).length).toBe(45);
    } finally {
      await engine.dispose();
      await NodeFSP.rm(cacheRoot, { recursive: true, force: true });
    }
  });
});
