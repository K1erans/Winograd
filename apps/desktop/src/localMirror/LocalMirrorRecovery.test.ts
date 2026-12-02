// @effect-diagnostics nodeBuiltinImport:off -- Tests LocalMirrorWorkspaceEngine & LocalMirrorSingleFileEngine recovery against real cache files on disk.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  AuthFilesystemWriteScope,
  EnvironmentId,
  LOCAL_MIRROR_ENVIRONMENT_ID_HEADER,
  LOCAL_MIRROR_EXECUTABLE_HEADER,
  LOCAL_MIRROR_FILE_ROUTE,
  LOCAL_MIRROR_MANIFEST_ROUTE,
  LOCAL_MIRROR_OPS_ROUTE,
  LOCAL_MIRROR_PACK_ROUTE,
  LOCAL_MIRROR_SHA256_HEADER,
  LOCAL_MIRROR_SIZE_HEADER,
  LOCAL_MIRROR_TICKET_HEADER,
  LOCAL_MIRROR_WRITABLE_HEADER,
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

import {
  createLocalMirrorSingleFileEngine,
  type LocalMirrorWebSocketEvent,
  type LocalMirrorWebSocketLike,
} from "./LocalMirrorSingleFileEngine.ts";
import { createLocalMirrorWorkspaceEngine } from "./LocalMirrorWorkspaceEngine.ts";

const decodeClientMessage = Schema.decodeUnknownSync(
  Schema.fromJsonString(LocalMirrorWatchClientMessageSchema),
);

const decodeOpsRequest = Schema.decodeUnknownSync(
  Schema.fromJsonString(LocalMirrorOpsRequestSchema),
);

const BASE_NOW_MS = 1_700_000_000_000;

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
  readonly url: string;
  readonly sent: string[] = [];
  private readonly listeners = new Map<string, Set<(event: LocalMirrorWebSocketEvent) => void>>();
  readyState = 1;

  constructor(url: string) {
    this.url = url;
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
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.dispatch("close", { code: 1000 });
  }

  drop(code = 1006) {
    if (this.readyState === 3) return;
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

function createFakeRemoteServer(options: {
  readonly workspaceRoot: string;
  readonly environmentId: EnvironmentId;
  readonly writable?: boolean;
}) {
  const files = new Map<string, RemoteFileRecord>();
  const dirs = new Set<string>();

  const recordedRequests: Array<{
    readonly method: string;
    readonly origin: string;
    readonly pathname: string;
    readonly ticket: string | null;
  }> = [];

  let writable = options.writable ?? true;
  let serverEnvironmentId: string = options.environmentId;
  let networkDown = false;
  let validTicket: string | null = null;

  const setFile = (rel: string, content: string | Uint8Array, executable = false) => {
    const bytes = Predicate.isString(content) ? new TextEncoder().encode(content) : content;
    files.set(rel, { bytes, executable, mtimeMs: 1000 });
    const parts = rel.split("/");

    for (let i = 1; i < parts.length; i++) {
      dirs.add(parts.slice(0, i).join("/"));
    }
  };

  const baseHeaders = () => ({
    [LOCAL_MIRROR_ENVIRONMENT_ID_HEADER]: serverEnvironmentId,
    [LOCAL_MIRROR_WRITABLE_HEADER]: writable ? "1" : "0",
  });

  const fetchFn = async (input: string | URL, init?: RequestInit): Promise<Response> => {
    if (networkDown) {
      throw new TypeError("fetch failed: network offline");
    }

    const url = new URL(Predicate.isString(input) ? input : input.toString());
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    const ticket = headers.get(LOCAL_MIRROR_TICKET_HEADER);
    const routePath = url.pathname.replace(/^\/env\/[^/]+/, "");

    recordedRequests.push({
      method,
      origin: url.origin,
      pathname: routePath,
      ticket,
    });

    if (validTicket !== null && ticket !== validTicket) {
      return Response.json(
        { error: "unauthorized", reason: "ticket_expired" },
        { status: 401, headers: baseHeaders() },
      );
    }

    if (routePath === LOCAL_MIRROR_PACK_ROUTE && method === "GET") {
      const metaFrame = encodePackFrame(
        LOCAL_MIRROR_PACK_FRAME_KIND.META,
        LOCAL_MIRROR_PACK_ENCODING.RAW,
        new TextEncoder().encode(
          JSON.stringify({
            workspaceRoot: options.workspaceRoot,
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
          ...baseHeaders(),
          "Content-Type": "application/octet-stream",
          "Content-Encoding": "identity",
        },
      });
    }

    if (routePath === LOCAL_MIRROR_MANIFEST_ROUTE && method === "POST") {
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

      return Response.json(
        {
          workspaceRoot: options.workspaceRoot,
          entries,
          skippedLargeFiles: [],
          totalFiles: files.size,
          totalBytes: [...files.values()].reduce((sum, f) => sum + f.bytes.byteLength, 0),
        },
        { status: 200, headers: baseHeaders() },
      );
    }

    if (routePath === LOCAL_MIRROR_FILE_ROUTE) {
      const rel = url.searchParams.get("relativePath") ?? "";

      if (method === "GET") {
        const rec = files.get(rel);

        if (!rec)
          return Response.json({ error: "not_found" }, { status: 404, headers: baseHeaders() });

        return new Response(Buffer.from(rec.bytes), {
          status: 200,
          headers: {
            ...baseHeaders(),
            [LOCAL_MIRROR_SHA256_HEADER]: sha256Hex(rec.bytes),
            [LOCAL_MIRROR_EXECUTABLE_HEADER]: rec.executable ? "1" : "0",
            [LOCAL_MIRROR_SIZE_HEADER]: String(rec.bytes.byteLength),
          },
        });
      }

      if (!writable) {
        return Response.json(
          { error: "forbidden", requiredPermission: AuthFilesystemWriteScope },
          { status: 403, headers: baseHeaders() },
        );
      }

      if (method === "PUT") {
        const ifMatch = headers.get("if-match") ?? "";
        const existing = files.get(rel);

        if (ifMatch === "NONE") {
          if (existing) {
            return Response.json(
              { error: "conflict", expectedSha256: "NONE", remote: null },
              { status: 409, headers: baseHeaders() },
            );
          }
        } else if (!existing || sha256Hex(existing.bytes) !== ifMatch) {
          return Response.json(
            { error: "conflict", expectedSha256: ifMatch, remote: null },
            { status: 409, headers: baseHeaders() },
          );
        }

        const rawBody = init?.body;

        const bytes =
          rawBody instanceof Uint8Array
            ? new Uint8Array(rawBody)
            : Predicate.isString(rawBody)
              ? new TextEncoder().encode(rawBody)
              : new Uint8Array(0);

        const executable = headers.get(LOCAL_MIRROR_EXECUTABLE_HEADER) === "1";
        setFile(rel, bytes, executable);

        return Response.json(
          {
            relativePath: rel,
            sha256: sha256Hex(bytes),
            sizeBytes: bytes.byteLength,
            mtimeMs: 2000,
            executable,
          },
          { status: 200, headers: baseHeaders() },
        );
      }

      if (method === "DELETE") {
        const ifMatch = headers.get("if-match") ?? "";
        const existing = files.get(rel);

        if (!existing) {
          return Response.json({ error: "not_found" }, { status: 404, headers: baseHeaders() });
        }

        if (sha256Hex(existing.bytes) !== ifMatch) {
          return Response.json(
            { error: "conflict", expectedSha256: ifMatch, remote: null },
            { status: 409, headers: baseHeaders() },
          );
        }

        files.delete(rel);

        return Response.json(
          { deleted: true, relativePath: rel },
          { status: 200, headers: baseHeaders() },
        );
      }
    }

    if (routePath === LOCAL_MIRROR_OPS_ROUTE && method === "POST") {
      if (!writable) {
        return Response.json(
          { error: "forbidden", requiredPermission: AuthFilesystemWriteScope },
          { status: 403, headers: baseHeaders() },
        );
      }

      const body = decodeOpsRequest(Predicate.isString(init?.body) ? init.body : "{}");

      if (body.op === "mkdir") {
        dirs.add(body.relativePath);
      } else if (body.op === "rmdir") {
        dirs.delete(body.relativePath);
      } else if (body.op === "rename") {
        const existing = files.get(body.fromRelativePath);

        if (existing) {
          files.delete(body.fromRelativePath);
          setFile(body.toRelativePath, existing.bytes, existing.executable);
        }
      }

      return Response.json({ ok: true, op: body.op }, { status: 200, headers: baseHeaders() });
    }

    return Response.json({ error: "not_found" }, { status: 404, headers: baseHeaders() });
  };

  return {
    files,
    dirs,
    recordedRequests,
    setFile,
    setWritable: (next: boolean) => {
      writable = next;
    },
    setServerEnvironmentId: (next: string) => {
      serverEnvironmentId = next;
    },
    setNetworkDown: (down: boolean) => {
      networkDown = down;
    },
    setValidTicket: (ticket: string | null) => {
      validTicket = ticket;
    },
    fetchFn,
  };
}

describe("Local Mirror read-only mode, offline catch-up, and route-switch recovery (#27)", () => {
  it("operates in read-only mirror mode: syncs Remote -> Local normally and never attempts remote mutations", async () => {
    const cacheRoot = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-lm-ro-"));

    try {
      const envId = EnvironmentId.make("env-readonly");
      const workspaceRoot = "/srv/ro-project";

      const remote = createFakeRemoteServer({
        workspaceRoot,
        environmentId: envId,
        writable: false,
      });

      remote.setFile("src/app.ts", "export const v = 1;\n");
      remote.setFile("README.md", "# Read-only repo\n");

      const manual = createManualWatcher();
      const sockets: FakeWebSocket[] = [];

      const engine = createLocalMirrorWorkspaceEngine({
        cacheRoot,
        watcher: manual.watcher,
        fetchFn: remote.fetchFn,
        createWebSocket: (url) => {
          const ws = new FakeWebSocket(url);
          sockets.push(ws);

          return ws;
        },
        requestAccess: async (): Promise<DesktopLocalMirrorAccessCredentials> => ({
          httpBaseUrl: "https://ro-host.tailnet.ts.net",
          ticket: "ro-ticket",
          expiresAtMillis: BASE_NOW_MS + 300_000,
          environmentId: envId,
          readOnly: true,
        }),
      });

      const opened = await engine.openWorkspace({ environmentId: envId, workspaceRoot });
      expect(opened.ok).toBe(true);

      if (!opened.ok) throw new Error("expected openWorkspace ok");

      expect(opened.readOnly).toBe(true);

      const initialState = engine.getMirrorState({ environmentId: envId, workspaceRoot });
      expect(initialState?.readOnly).toBe(true);
      expect(initialState?.state).toBe("synced");

      // Remote -> Local delta still syncs normally in read-only mode
      const updatedRemote = "export const v = 2;\n";
      remote.setFile("src/app.ts", updatedRemote);
      const ws = sockets[0]!;
      const subMsg = decodeClientMessage(ws.sent[0]!);

      if (subMsg.type !== "subscribe") throw new Error("expected subscribe");

      ws.receiveServerMessage({
        type: "delta",
        watchId: subMsg.watchId,
        relativePath: "src/app.ts",
        sha256: sha256Hex(updatedRemote),
        sizeBytes: Buffer.byteLength(updatedRemote),
        mtimeMs: 2000,
        executable: false,
        encoding: "raw",
        contentBase64: Buffer.from(updatedRemote).toString("base64"),
      });

      await engine.flushPending();

      expect(await NodeFSP.readFile(NodePath.join(opened.localPath, "src", "app.ts"), "utf8")).toBe(
        updatedRemote,
      );

      // Local edits + new file + delete must persist locally, report pendingLocalChanges, and issue ZERO remote mutations
      await NodeFSP.writeFile(
        NodePath.join(opened.localPath, "src", "app.ts"),
        "export const v = 999; // local edit\n",
      );
      await NodeFSP.writeFile(NodePath.join(opened.localPath, "notes.txt"), "local scratch\n");
      await NodeFSP.unlink(NodePath.join(opened.localPath, "README.md"));

      manual.emit(NodePath.join(opened.localPath, "src"), { kind: "change", fileName: "app.ts" });
      manual.emit(opened.localPath, { kind: "change", fileName: "notes.txt" });
      await engine.flushPending();

      const mutationRequests = remote.recordedRequests.filter(
        (req) =>
          req.method === "PUT" ||
          req.method === "DELETE" ||
          req.pathname === LOCAL_MIRROR_OPS_ROUTE,
      );

      expect(mutationRequests).toHaveLength(0);

      const afterEditState = engine.getMirrorState({ environmentId: envId, workspaceRoot });
      expect(afterEditState?.readOnly).toBe(true);
      expect(afterEditState?.pendingLocalChanges).toBe(3);
      expect(afterEditState?.state).toBe("synced");

      // Remote files remain untouched
      expect(new TextDecoder().decode(remote.files.get("src/app.ts")!.bytes)).toBe(updatedRemote);
      expect(remote.files.has("notes.txt")).toBe(false);
      expect(remote.files.has("README.md")).toBe(true);

      await engine.dispose();
    } finally {
      await NodeFSP.rm(cacheRoot, { recursive: true, force: true });
    }
  });

  it("degrades gracefully to read-only mode on 403 scope-required if permissions narrow mid-session", async () => {
    const cacheRoot = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-lm-narrow-"));

    try {
      const envId = EnvironmentId.make("env-narrow");
      const workspaceRoot = "/srv/narrow-project";

      const remote = createFakeRemoteServer({
        workspaceRoot,
        environmentId: envId,
        writable: true,
      });

      remote.setFile("a.txt", "v1");
      remote.setFile("b.txt", "v1");

      const manual = createManualWatcher();

      const engine = createLocalMirrorWorkspaceEngine({
        cacheRoot,
        watcher: manual.watcher,
        fetchFn: remote.fetchFn,
        createWebSocket: (url) => new FakeWebSocket(url),
        requestAccess: async (): Promise<DesktopLocalMirrorAccessCredentials> => ({
          httpBaseUrl: "https://host.tailnet.ts.net",
          ticket: "narrow-ticket",
          expiresAtMillis: BASE_NOW_MS + 300_000,
          environmentId: envId,
        }),
      });

      const opened = await engine.openWorkspace({ environmentId: envId, workspaceRoot });
      expect(opened.ok).toBe(true);

      if (!opened.ok) throw new Error("expected openWorkspace ok");

      expect(engine.getMirrorState({ environmentId: envId, workspaceRoot })?.readOnly).toBe(false);

      // Server narrows session permissions (drops filesystem:write)
      remote.setWritable(false);

      await NodeFSP.writeFile(NodePath.join(opened.localPath, "a.txt"), "local-edit-1");
      manual.emit(opened.localPath, { kind: "change", fileName: "a.txt" });
      await engine.flushPending();

      const afterNarrow = engine.getMirrorState({ environmentId: envId, workspaceRoot });
      expect(afterNarrow?.readOnly).toBe(true);
      expect(afterNarrow?.state).toBe("synced");
      expect(afterNarrow?.pendingLocalChanges).toBe(1);

      // Subsequent local edit must NOT even attempt a remote PUT
      const putsBefore = remote.recordedRequests.filter((r) => r.method === "PUT").length;
      await NodeFSP.writeFile(NodePath.join(opened.localPath, "b.txt"), "local-edit-2");
      manual.emit(opened.localPath, { kind: "change", fileName: "b.txt" });
      await engine.flushPending();

      const putsAfter = remote.recordedRequests.filter((r) => r.method === "PUT").length;
      expect(putsAfter).toBe(putsBefore);
      expect(
        engine.getMirrorState({ environmentId: envId, workspaceRoot })?.pendingLocalChanges,
      ).toBe(2);

      await engine.dispose();
    } finally {
      await NodeFSP.rm(cacheRoot, { recursive: true, force: true });
    }
  });

  it("keeps single-file On-Demand Local File read-only when session lacks filesystem:write", async () => {
    const cacheRoot = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-lm-ro-file-"));

    try {
      const envId = EnvironmentId.make("env-ro-single");
      const workspaceRoot = "/srv/single-ro";

      const remote = createFakeRemoteServer({
        workspaceRoot,
        environmentId: envId,
        writable: false,
      });

      remote.setFile("doc.md", "# v1\n");

      const manual = createManualWatcher();

      const engine = createLocalMirrorSingleFileEngine({
        cacheRoot,
        watcher: manual.watcher,
        fetchFn: remote.fetchFn,
        createWebSocket: (url) => new FakeWebSocket(url),
        requestAccess: async (): Promise<DesktopLocalMirrorAccessCredentials> => ({
          httpBaseUrl: "https://ro-host.tailnet.ts.net",
          ticket: "ro-single-ticket",
          expiresAtMillis: BASE_NOW_MS + 300_000,
          environmentId: envId,
          readOnly: true,
        }),
      });

      const mat = await engine.materializeFile({
        environmentId: envId,
        workspaceRoot,
        relativePath: "doc.md",
      });

      expect(mat.ok).toBe(true);

      if (!mat.ok) throw new Error("expected materialize ok");

      expect(mat.readOnly).toBe(true);

      await NodeFSP.writeFile(mat.localPath, "# local edit\n");
      manual.emit(NodePath.dirname(mat.localPath), { kind: "change", fileName: "doc.md" });
      await engine.flushPending();

      expect(remote.recordedRequests.filter((r) => r.method === "PUT")).toHaveLength(0);

      const statuses = engine.listStatus();
      expect(statuses[0]?.readOnly).toBe(true);
      expect(statuses[0]?.pendingLocalChanges).toBe(1);
      expect(statuses[0]?.state).toBe("synced");

      await engine.dispose();
    } finally {
      await NodeFSP.rm(cacheRoot, { recursive: true, force: true });
    }
  });

  it("persists local edits while disconnected/asleep and reconciles via 3-way manifest diff on wake (push clean + conflict hold)", async () => {
    const cacheRoot = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-lm-offline-"));

    try {
      const envId = EnvironmentId.make("env-offline");
      const workspaceRoot = "/srv/offline-project";

      const remote = createFakeRemoteServer({
        workspaceRoot,
        environmentId: envId,
        writable: true,
      });

      remote.setFile("src/clean.ts", "export const clean = 1;\n");
      remote.setFile("src/both.ts", "export const both = 1;\n");
      remote.setFile("src/remote-only.ts", "export const remoteOnly = 1;\n");

      const manual = createManualWatcher();
      const sockets: FakeWebSocket[] = [];

      const engine = createLocalMirrorWorkspaceEngine({
        cacheRoot,
        watcher: manual.watcher,
        fetchFn: remote.fetchFn,
        createWebSocket: (url) => {
          const ws = new FakeWebSocket(url);
          sockets.push(ws);

          return ws;
        },
        requestAccess: async (): Promise<DesktopLocalMirrorAccessCredentials> => ({
          httpBaseUrl: "https://laptop-target.tailnet.ts.net",
          ticket: "offline-ticket",
          expiresAtMillis: BASE_NOW_MS + 300_000,
          environmentId: envId,
        }),
      });

      const opened = await engine.openWorkspace({ environmentId: envId, workspaceRoot });
      expect(opened.ok).toBe(true);

      if (!opened.ok) throw new Error("expected openWorkspace ok");

      const packCallsAfterOpen = remote.recordedRequests.filter(
        (r) => r.pathname === LOCAL_MIRROR_PACK_ROUTE,
      ).length;

      expect(packCallsAfterOpen).toBe(1);
      expect(sockets).toHaveLength(1);

      // Laptop sleeps / network drops
      remote.setNetworkDown(true);
      sockets[0]!.drop();
      await engine.handleSystemSuspend();
      await engine.flushPending();

      expect(engine.getMirrorState({ environmentId: envId, workspaceRoot })?.state).toBe(
        "disconnected",
      );

      // Local edits saved offline stay readable and writable on disk
      const cleanLocalPath = NodePath.join(opened.localPath, "src", "clean.ts");
      const bothLocalPath = NodePath.join(opened.localPath, "src", "both.ts");
      const remoteOnlyLocalPath = NodePath.join(opened.localPath, "src", "remote-only.ts");

      await NodeFSP.writeFile(cleanLocalPath, "export const clean = 2; // offline local\n");
      await NodeFSP.writeFile(bothLocalPath, "export const both = 'local-offline';\n");

      manual.emit(NodePath.dirname(cleanLocalPath), { kind: "change", fileName: "clean.ts" });
      manual.emit(NodePath.dirname(bothLocalPath), { kind: "change", fileName: "both.ts" });
      await engine.flushPending();

      const offlineState = engine.getMirrorState({ environmentId: envId, workspaceRoot });
      expect(offlineState?.state).toBe("disconnected");
      expect(offlineState?.pendingLocalChanges).toBe(2);
      expect(await NodeFSP.readFile(cleanLocalPath, "utf8")).toBe(
        "export const clean = 2; // offline local\n",
      );

      // Remote independently changes `src/both.ts` and `src/remote-only.ts` while we were offline
      remote.setFile("src/both.ts", "export const both = 'remote-concurrent';\n");
      remote.setFile("src/remote-only.ts", "export const remoteOnly = 2;\n");

      // Laptop wakes up & network returns
      remote.setNetworkDown(false);
      await engine.handleSystemResume();
      await engine.flushPending();

      // Reconnected WS without re-downloading full pack
      expect(sockets.length).toBeGreaterThanOrEqual(2);
      expect(
        remote.recordedRequests.filter((r) => r.pathname === LOCAL_MIRROR_PACK_ROUTE),
      ).toHaveLength(1);
      expect(
        remote.recordedRequests.filter((r) => r.pathname === LOCAL_MIRROR_MANIFEST_ROUTE).length,
      ).toBeGreaterThanOrEqual(1);

      // 1. Non-conflicting local edit pushed cleanly to remote
      expect(new TextDecoder().decode(remote.files.get("src/clean.ts")!.bytes)).toBe(
        "export const clean = 2; // offline local\n",
      );

      // 2. Remote-only edit pulled cleanly to local disk
      expect(await NodeFSP.readFile(remoteOnlyLocalPath, "utf8")).toBe(
        "export const remoteOnly = 2;\n",
      );

      // 3. Concurrent edit entered Conflict Hold without clobbering local disk
      const recovered = engine.getMirrorState({ environmentId: envId, workspaceRoot });
      expect(recovered?.state).toBe("conflict");
      expect(recovered?.conflicts).toHaveLength(1);
      expect(recovered?.conflicts[0]?.relativePath).toBe("src/both.ts");
      expect(recovered?.conflicts[0]?.reason).toBe("divergent-edit");
      expect(await NodeFSP.readFile(bothLocalPath, "utf8")).toBe(
        "export const both = 'local-offline';\n",
      );
      expect(
        await NodeFSP.readFile(
          NodePath.join(recovered!.conflicts[0]!.conflictDirPath, "remote.blob"),
          "utf8",
        ),
      ).toBe("export const both = 'remote-concurrent';\n");

      await engine.dispose();
    } finally {
      await NodeFSP.rm(cacheRoot, { recursive: true, force: true });
    }
  });

  it("reconciles offline single-file edits on wake (pushes clean edit and holds concurrent conflict)", async () => {
    const cacheRoot = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-lm-file-off-"));

    try {
      const envId = EnvironmentId.make("env-single-offline");
      const workspaceRoot = "/srv/single-offline";

      const remote = createFakeRemoteServer({
        workspaceRoot,
        environmentId: envId,
        writable: true,
      });

      remote.setFile("clean.txt", "v1");
      remote.setFile("conflict.txt", "v1");

      const manual = createManualWatcher();
      const sockets: FakeWebSocket[] = [];

      const engine = createLocalMirrorSingleFileEngine({
        cacheRoot,
        watcher: manual.watcher,
        fetchFn: remote.fetchFn,
        createWebSocket: (url) => {
          const ws = new FakeWebSocket(url);
          sockets.push(ws);

          return ws;
        },
        requestAccess: async (): Promise<DesktopLocalMirrorAccessCredentials> => ({
          httpBaseUrl: "https://host.tailnet.ts.net",
          ticket: "single-offline-ticket",
          expiresAtMillis: BASE_NOW_MS + 300_000,
          environmentId: envId,
        }),
      });

      const cleanMat = await engine.materializeFile({
        environmentId: envId,
        workspaceRoot,
        relativePath: "clean.txt",
      });

      const conflictMat = await engine.materializeFile({
        environmentId: envId,
        workspaceRoot,
        relativePath: "conflict.txt",
      });

      expect(cleanMat.ok && conflictMat.ok).toBe(true);

      if (!cleanMat.ok || !conflictMat.ok) throw new Error("expected materialize ok");

      // Go offline
      remote.setNetworkDown(true);
      sockets[0]!.drop();
      await engine.handleSystemSuspend();
      await engine.flushPending();

      await NodeFSP.writeFile(cleanMat.localPath, "local-clean-v2");
      await NodeFSP.writeFile(conflictMat.localPath, "local-conflict-v2");
      manual.emit(NodePath.dirname(cleanMat.localPath), { kind: "change", fileName: "clean.txt" });
      manual.emit(NodePath.dirname(conflictMat.localPath), {
        kind: "change",
        fileName: "conflict.txt",
      });
      await engine.flushPending();

      const offlineStatuses = engine.listStatus();
      expect(offlineStatuses.every((s) => s.state === "disconnected")).toBe(true);
      expect(offlineStatuses.every((s) => s.pendingLocalChanges === 1)).toBe(true);

      // Remote edits conflict.txt while offline
      remote.setFile("conflict.txt", "remote-conflict-v2");

      // Wake / reconnect
      remote.setNetworkDown(false);
      await engine.handleSystemResume();
      await engine.flushPending();

      const afterStatuses = engine.listStatus();
      const cleanStatus = afterStatuses.find((s) => s.relativePath === "clean.txt");
      const conflictStatus = afterStatuses.find((s) => s.relativePath === "conflict.txt");

      expect(cleanStatus?.state).toBe("synced");
      expect(cleanStatus?.pendingLocalChanges).toBe(0);
      expect(new TextDecoder().decode(remote.files.get("clean.txt")!.bytes)).toBe("local-clean-v2");

      expect(conflictStatus?.state).toBe("conflict");
      expect(await NodeFSP.readFile(conflictMat.localPath, "utf8")).toBe("local-conflict-v2");

      await engine.dispose();
    } finally {
      await NodeFSP.rm(cacheRoot, { recursive: true, force: true });
    }
  });

  it("switches LAN -> Tailscale -> T3 Connect without changing disk path or re-downloading pack, refuses HTTPS->HTTP downgrade, and verifies environmentId", async () => {
    const cacheRoot = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-lm-route-"));

    try {
      const envId = EnvironmentId.make("env-route-switch");
      const wrongEnvId = EnvironmentId.make("env-impostor");
      const workspaceRoot = "/srv/route-project";

      const remote = createFakeRemoteServer({
        workspaceRoot,
        environmentId: envId,
        writable: true,
      });

      remote.setFile("index.ts", "export const stage = 'lan';\n");

      const manual = createManualWatcher();
      const sockets: FakeWebSocket[] = [];
      let currentBaseUrl = "http://192.168.1.50:3773";
      let ticketCounter = 0;

      const engine = createLocalMirrorWorkspaceEngine({
        cacheRoot,
        watcher: manual.watcher,
        fetchFn: remote.fetchFn,
        createWebSocket: (url) => {
          const ws = new FakeWebSocket(url);
          sockets.push(ws);

          return ws;
        },
        requestAccess: async (): Promise<DesktopLocalMirrorAccessCredentials> => {
          ticketCounter += 1;

          return {
            httpBaseUrl: currentBaseUrl,
            ticket: `route-ticket-${ticketCounter}`,
            expiresAtMillis: BASE_NOW_MS + 300_000,
            environmentId: envId,
          };
        },
      });

      // 1. Initial open on LAN
      const opened = await engine.openWorkspace({ environmentId: envId, workspaceRoot });
      expect(opened.ok).toBe(true);

      if (!opened.ok) throw new Error("expected openWorkspace ok");

      const initialLocalPath = opened.localPath;
      expect(sockets[0]?.url).toContain("ws://192.168.1.50:3773");

      // 2. Switch LAN -> Tailscale HTTPS while remote has a new file
      currentBaseUrl = "https://box.tailnet.ts.net";
      remote.setFile("tailscale.ts", "export const via = 'tailscale';\n");

      const tailscaleResult = await engine.handleRouteChange({
        environmentId: envId,
        httpBaseUrl: currentBaseUrl,
        verifiedEnvironmentId: envId,
      });

      await engine.flushPending();

      expect(tailscaleResult.ok).toBe(true);
      expect(engine.getMirrorState({ environmentId: envId, workspaceRoot })?.localPath).toBe(
        initialLocalPath,
      );
      expect(sockets.at(-1)?.url).toContain("wss://box.tailnet.ts.net");
      expect(await NodeFSP.readFile(NodePath.join(initialLocalPath, "tailscale.ts"), "utf8")).toBe(
        "export const via = 'tailscale';\n",
      );

      // 3. Switch Tailscale HTTPS -> T3 Connect HTTPS
      currentBaseUrl = "https://relay.t3.codes/env/abc";
      remote.setFile("relay.ts", "export const via = 'relay';\n");

      const relayResult = await engine.handleRouteChange({
        environmentId: envId,
        httpBaseUrl: currentBaseUrl,
        verifiedEnvironmentId: envId,
      });

      await engine.flushPending();

      expect(relayResult.ok).toBe(true);
      expect(engine.getMirrorState({ environmentId: envId, workspaceRoot })?.localPath).toBe(
        initialLocalPath,
      );
      expect(sockets.at(-1)?.url).toContain("wss://relay.t3.codes/env/abc");
      expect(await NodeFSP.readFile(NodePath.join(initialLocalPath, "relay.ts"), "utf8")).toBe(
        "export const via = 'relay';\n",
      );

      // Zero full pack re-downloads across all route switches!
      expect(
        remote.recordedRequests.filter((r) => r.pathname === LOCAL_MIRROR_PACK_ROUTE),
      ).toHaveLength(1);

      // 4. Strictly refuse HTTPS -> HTTP downgrade back to LAN
      const requestsBeforeDowngrade = remote.recordedRequests.length;
      const socketsBeforeDowngrade = sockets.length;

      const downgradeResult = await engine.handleRouteChange({
        environmentId: envId,
        httpBaseUrl: "http://192.168.1.50:3773",
        verifiedEnvironmentId: envId,
      });

      expect(downgradeResult.ok).toBe(false);

      if (!downgradeResult.ok) {
        expect(downgradeResult.reason).toBe("tls-downgrade");
      }

      expect(remote.recordedRequests.length).toBe(requestsBeforeDowngrade);
      expect(sockets.length).toBe(socketsBeforeDowngrade);

      // 5. Reject pre-flight mismatched environmentId
      const mismatchPreflight = await engine.handleRouteChange({
        environmentId: envId,
        httpBaseUrl: "https://impostor.tailnet.ts.net",
        verifiedEnvironmentId: wrongEnvId,
      });

      expect(mismatchPreflight.ok).toBe(false);

      if (!mismatchPreflight.ok) {
        expect(mismatchPreflight.reason).toBe("environment-id-mismatch");
      }

      // 6. Reject server-header mismatched environmentId on manifest check without mutating remote or local files
      currentBaseUrl = "https://hijacked.tailnet.ts.net";
      remote.setServerEnvironmentId(wrongEnvId);
      await NodeFSP.writeFile(NodePath.join(initialLocalPath, "index.ts"), "local-unsynced\n");

      const putsBeforeHijack = remote.recordedRequests.filter((r) => r.method === "PUT").length;

      await engine.handleRouteChange({
        environmentId: envId,
        httpBaseUrl: currentBaseUrl,
        verifiedEnvironmentId: envId,
      });

      await engine.flushPending();

      const afterHijack = engine.getMirrorState({ environmentId: envId, workspaceRoot });
      expect(afterHijack?.state).toBe("error");
      expect(afterHijack?.lastError).toContain(wrongEnvId);
      expect(remote.recordedRequests.filter((r) => r.method === "PUT").length).toBe(
        putsBeforeHijack,
      );
      expect(await NodeFSP.readFile(NodePath.join(initialLocalPath, "index.ts"), "utf8")).toBe(
        "local-unsynced\n",
      );

      await engine.dispose();
    } finally {
      await NodeFSP.rm(cacheRoot, { recursive: true, force: true });
    }
  });

  it("rotates expired 5-minute sync tickets seamlessly without changing disk path or re-downloading pack", async () => {
    const cacheRoot = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-lm-ticket-"));

    try {
      const envId = EnvironmentId.make("env-ticket-rotation");
      const workspaceRoot = "/srv/ticket-project";

      const remote = createFakeRemoteServer({
        workspaceRoot,
        environmentId: envId,
        writable: true,
      });

      remote.setFile("main.ts", "v1");
      remote.setValidTicket("ticket-1");

      const manual = createManualWatcher();
      let nowMs = BASE_NOW_MS;
      let issuedTicket = "ticket-1";
      let mintCount = 0;

      const engine = createLocalMirrorWorkspaceEngine({
        cacheRoot,
        watcher: manual.watcher,
        fetchFn: remote.fetchFn,
        createWebSocket: (url) => new FakeWebSocket(url),
        now: () => nowMs,
        requestAccess: async (req): Promise<DesktopLocalMirrorAccessCredentials> => {
          if (req.forceRefresh || mintCount === 0) {
            mintCount += 1;
            issuedTicket = `ticket-${mintCount}`;
            remote.setValidTicket(issuedTicket);
          }

          return {
            httpBaseUrl: "https://box.tailnet.ts.net",
            ticket: issuedTicket,
            expiresAtMillis: nowMs + 300_000,
            environmentId: envId,
          };
        },
      });

      const opened = await engine.openWorkspace({ environmentId: envId, workspaceRoot });
      expect(opened.ok).toBe(true);

      if (!opened.ok) throw new Error("expected openWorkspace ok");

      const initialLocalPath = opened.localPath;

      // Advance clock 4 minutes 45 seconds (past 30s refresh margin for 5-min ticket)
      nowMs += 285_000;
      await NodeFSP.writeFile(NodePath.join(initialLocalPath, "main.ts"), "v2-after-rotation");
      manual.emit(initialLocalPath, { kind: "change", fileName: "main.ts" });
      await engine.flushPending();

      expect(mintCount).toBeGreaterThanOrEqual(2);
      expect(new TextDecoder().decode(remote.files.get("main.ts")!.bytes)).toBe(
        "v2-after-rotation",
      );
      expect(engine.getMirrorState({ environmentId: envId, workspaceRoot })?.localPath).toBe(
        initialLocalPath,
      );
      expect(
        remote.recordedRequests.filter((r) => r.pathname === LOCAL_MIRROR_PACK_ROUTE),
      ).toHaveLength(1);

      await engine.dispose();
    } finally {
      await NodeFSP.rm(cacheRoot, { recursive: true, force: true });
    }
  });
});
