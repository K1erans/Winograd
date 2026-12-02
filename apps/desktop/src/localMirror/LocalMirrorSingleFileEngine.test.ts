// @effect-diagnostics nodeBuiltinImport:off -- Tests LocalMirrorSingleFileEngine against real local cache files on disk.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  EnvironmentId,
  LOCAL_MIRROR_EXECUTABLE_HEADER,
  LOCAL_MIRROR_SHA256_HEADER,
  LOCAL_MIRROR_SIZE_HEADER,
  LocalMirrorWatchClientMessageSchema,
  type DesktopLocalMirrorAccessCredentials,
  type LocalMirrorWatchServerMessage,
} from "@t3tools/contracts";
import type { WorkspaceWatchEvent, WorkspaceWatcher } from "@t3tools/shared/localMirrorWatcher";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  createLocalMirrorSingleFileEngine,
  type LocalMirrorWebSocketEvent,
  type LocalMirrorWebSocketLike,
} from "./LocalMirrorSingleFileEngine.ts";

const decodeClientMessage = Schema.decodeUnknownSync(
  Schema.fromJsonString(LocalMirrorWatchClientMessageSchema),
);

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

describe("LocalMirrorSingleFileEngine", () => {
  it("materializes single files, syncs atomic temp+rename saves via CAS PUT, and absorbs remote echoes with zero redundant uploads", async () => {
    const cacheRoot = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-engine-test-"));
    const manual = createManualWatcher();
    const envId = EnvironmentId.make("env-remote-1");
    let remoteBytes = new TextEncoder().encode("initial remote\n");
    let remoteExec = false;
    let putCount = 0;
    const seenIfMatches: string[] = [];
    let activeSocket: FakeWebSocket | null = null;

    const fakeFetch = async (_input: string | URL, init?: RequestInit): Promise<Response> => {
      const method = init?.method ?? "GET";

      if (method === "GET") {
        return new Response(remoteBytes, {
          status: 200,
          headers: {
            [LOCAL_MIRROR_SHA256_HEADER]: sha256Hex(remoteBytes),
            [LOCAL_MIRROR_EXECUTABLE_HEADER]: remoteExec ? "1" : "0",
            [LOCAL_MIRROR_SIZE_HEADER]: String(remoteBytes.byteLength),
          },
        });
      }

      if (method === "PUT") {
        putCount += 1;
        const headers = new Headers(init?.headers);
        const ifMatch = headers.get("if-match") ?? "";
        seenIfMatches.push(ifMatch);

        if (ifMatch !== sha256Hex(remoteBytes)) {
          return Response.json(
            {
              error: "conflict",
              expectedSha256: ifMatch,
              remote: {
                relativePath: "src/app.ts",
                sha256: sha256Hex(remoteBytes),
                sizeBytes: remoteBytes.byteLength,
                mtimeMs: 1000,
                executable: remoteExec,
              },
            },
            { status: 409 },
          );
        }

        const bodyBuf =
          init?.body instanceof Uint8Array
            ? init.body
            : new Uint8Array(await new Response(init?.body).arrayBuffer());

        remoteBytes = new Uint8Array(bodyBuf);
        remoteExec = headers.get(LOCAL_MIRROR_EXECUTABLE_HEADER) === "1";

        return Response.json(
          {
            relativePath: "src/app.ts",
            sha256: sha256Hex(remoteBytes),
            sizeBytes: remoteBytes.byteLength,
            mtimeMs: 2000,
            executable: remoteExec,
          },
          { status: 200 },
        );
      }

      return new Response("Not Found", { status: 404 });
    };

    const engine = createLocalMirrorSingleFileEngine({
      cacheRoot,
      watcher: manual.watcher,
      fetchFn: fakeFetch,
      createWebSocket: () => {
        activeSocket = new FakeWebSocket();

        return activeSocket;
      },
      requestAccess: async (): Promise<DesktopLocalMirrorAccessCredentials> => ({
        httpBaseUrl: "https://remote.example.test",
        ticket: "test-ticket",
        expiresAtMillis: 1_800_000_000_000,
      }),
    });

    try {
      const materialized = await engine.materializeFile({
        environmentId: envId,
        environmentLabel: "Dev Box",
        workspaceRoot: "/srv/repo",
        relativePath: "src/app.ts",
      });

      expect(materialized.ok).toBe(true);

      if (!materialized.ok) return;

      const localPath = materialized.localPath;
      const parentDir = NodePath.dirname(localPath);
      expect(await NodeFSP.readFile(localPath, "utf8")).toBe("initial remote\n");

      manual.emit(parentDir, { kind: "change", fileName: "app.ts" });
      await engine.flushPending();
      expect(putCount).toBe(0);

      manual.emit(parentDir, { kind: "change", fileName: ".#app.ts" });
      manual.emit(parentDir, { kind: "change", fileName: "app.ts~" });
      await engine.flushPending();
      expect(putCount).toBe(0);

      const tempSavePath = NodePath.join(parentDir, ".tmp-vscode-save");
      await NodeFSP.writeFile(tempSavePath, "local atomic edit\n");
      await NodeFSP.rename(tempSavePath, localPath);
      manual.emit(parentDir, { kind: "change", fileName: "app.ts" });
      await engine.flushPending();

      expect(putCount).toBe(1);
      expect(seenIfMatches[0]).toBe(sha256Hex("initial remote\n"));
      expect(new TextDecoder().decode(remoteBytes)).toBe("local atomic edit\n");

      expect(activeSocket).not.toBeNull();
      const subscribeMsg = decodeClientMessage(activeSocket!.sent[0] ?? "");
      expect(subscribeMsg.type).toBe("subscribe");

      if (subscribeMsg.type !== "subscribe") return;

      const remoteV2 = new TextEncoder().encode("remote streamed edit\n");
      remoteBytes = remoteV2;

      activeSocket!.receiveServerMessage({
        type: "delta",
        watchId: subscribeMsg.watchId,
        relativePath: "src/app.ts",
        sha256: sha256Hex(remoteV2),
        sizeBytes: remoteV2.byteLength,
        mtimeMs: 3000,
        executable: false,
        encoding: "raw",
        contentBase64: Buffer.from(remoteV2).toString("base64"),
      });
      await engine.flushPending();

      expect(await NodeFSP.readFile(localPath, "utf8")).toBe("remote streamed edit\n");

      manual.emit(parentDir, { kind: "change", fileName: "app.ts" });
      await engine.flushPending();
      expect(putCount).toBe(1);

      remoteBytes = new TextEncoder().encode("concurrent remote edit\n");
      await NodeFSP.writeFile(localPath, "concurrent local edit\n");
      manual.emit(parentDir, { kind: "change", fileName: "app.ts" });
      await engine.flushPending();

      expect(putCount).toBe(2);
      expect(await NodeFSP.readFile(localPath, "utf8")).toBe("concurrent local edit\n");
      const siblings = await NodeFSP.readdir(parentDir);
      expect(siblings).toEqual(["app.ts"]);
      const status = engine.listStatus()[0];
      expect(status?.state).toBe("conflict");
    } finally {
      await engine.dispose();
      await NodeFSP.rm(cacheRoot, { recursive: true, force: true });
    }
  });

  it("preserves Windows +x bit from Ancestor O, preserves verbatim CRLF/binary bytes, and retries atomic rename on EBUSY/EACCES", async () => {
    const cacheRoot = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-single-win-"));
    const manual = createManualWatcher();
    const envId = EnvironmentId.make("env-remote-win");
    let remoteBytes = new TextEncoder().encode("#!/bin/sh\r\necho v1\r\n");
    let remoteExec = true;
    const sleeps: number[] = [];
    let renameCalls = 0;

    const fakeFetch = async (_input: string | URL, init?: RequestInit): Promise<Response> => {
      const method = init?.method ?? "GET";

      if (method === "GET") {
        return new Response(remoteBytes, {
          status: 200,
          headers: {
            [LOCAL_MIRROR_SHA256_HEADER]: sha256Hex(remoteBytes),
            [LOCAL_MIRROR_EXECUTABLE_HEADER]: remoteExec ? "1" : "0",
            [LOCAL_MIRROR_SIZE_HEADER]: String(remoteBytes.byteLength),
          },
        });
      }

      if (method === "PUT") {
        const headers = new Headers(init?.headers);

        const bodyBuf =
          init?.body instanceof Uint8Array
            ? init.body
            : new Uint8Array(await new Response(init?.body).arrayBuffer());

        remoteBytes = new Uint8Array(bodyBuf);
        remoteExec = headers.get(LOCAL_MIRROR_EXECUTABLE_HEADER) === "1";

        return Response.json(
          {
            relativePath: "scripts/build.sh",
            sha256: sha256Hex(remoteBytes),
            sizeBytes: remoteBytes.byteLength,
            mtimeMs: 2000,
            executable: remoteExec,
          },
          { status: 200 },
        );
      }

      return new Response("Not Found", { status: 404 });
    };

    const engine = createLocalMirrorSingleFileEngine({
      cacheRoot,
      platform: "win32",
      fsCapabilities: {
        dev: 303,
        caseSensitive: false,
        supportsSymlinks: false,
        supportsExecBit: false,
        supportsClone: false,
      },
      renameOptions: {
        sleep: async (ms) => {
          sleeps.push(ms);
        },
        renameFn: async (from, to) => {
          renameCalls += 1;

          if (renameCalls === 1) {
            throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
          }

          if (renameCalls === 2) {
            throw Object.assign(new Error("EACCES"), { code: "EACCES" });
          }

          await NodeFSP.rename(from, to);
        },
      },
      watcher: manual.watcher,
      fetchFn: fakeFetch,
      createWebSocket: () => new FakeWebSocket(),
      requestAccess: async (): Promise<DesktopLocalMirrorAccessCredentials> => ({
        httpBaseUrl: "https://remote.example.test",
        ticket: "test-ticket",
        expiresAtMillis: 1_800_000_000_000,
      }),
    });

    try {
      const materialized = await engine.materializeFile({
        environmentId: envId,
        workspaceRoot: "/srv/repo",
        relativePath: "scripts/build.sh",
      });

      expect(materialized.ok).toBe(true);

      if (!materialized.ok) return;

      expect(sleeps).toEqual([20, 50]);
      expect(await NodeFSP.readFile(materialized.localPath, "utf8")).toBe(
        "#!/bin/sh\r\necho v1\r\n",
      );

      // Edit file locally with non-exec mode + CRLF bytes -> remote Linux preserves +x and exact CRLF.
      await NodeFSP.writeFile(materialized.localPath, "#!/bin/sh\r\necho v2\r\n");
      await NodeFSP.chmod(materialized.localPath, 0o644);
      manual.emit(NodePath.dirname(materialized.localPath), {
        kind: "change",
        fileName: "build.sh",
      });
      await engine.flushPending();

      expect(remoteExec).toBe(true);
      expect(new TextDecoder().decode(remoteBytes)).toBe("#!/bin/sh\r\necho v2\r\n");
    } finally {
      await engine.dispose();
      await NodeFSP.rm(cacheRoot, { recursive: true, force: true });
    }
  });
});
