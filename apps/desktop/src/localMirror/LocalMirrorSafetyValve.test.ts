// @effect-diagnostics nodeBuiltinImport:off -- Tests LocalMirrorWorkspaceEngine safety valve, skipped-file download, and per-project filter overrides on real temp dirs.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  EnvironmentId,
  LOCAL_MIRROR_DEFAULT_BULK_FILE_BYTES,
  LOCAL_MIRROR_EXECUTABLE_HEADER,
  LOCAL_MIRROR_FILE_ROUTE,
  LOCAL_MIRROR_MANIFEST_ROUTE,
  LOCAL_MIRROR_PACK_ROUTE,
  LOCAL_MIRROR_SHA256_HEADER,
  LOCAL_MIRROR_SIZE_HEADER,
  LocalMirrorManifestRequestSchema,
  LocalMirrorWatchClientMessageSchema,
  type DesktopLocalMirrorAccessCredentials,
  type DesktopLocalMirrorWorkspaceStatus,
  type LocalMirrorFilterOverrides,
  type LocalMirrorSafetyValveSummary,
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

const decodeManifestRequest = Schema.decodeUnknownSync(
  Schema.fromJsonString(LocalMirrorManifestRequestSchema),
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

  receiveServerMessage(msg: LocalMirrorWatchServerMessage) {
    this.dispatch("message", { data: JSON.stringify(msg) });
  }

  private dispatch(type: string, event: LocalMirrorWebSocketEvent) {
    const set = this.listeners.get(type);

    if (!set) return;

    for (const listener of set) listener(event);
  }
}

describe("LocalMirrorWorkspaceEngine safety valve, skipped files, and filter overrides", () => {
  it("pauses before pack transfer when safetyValve is exceeded, resumes after exclusion or proceedDespiteSafetyValve", async () => {
    const cacheRoot = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-sv-pause-"));
    const envId = EnvironmentId.make("env-sv-1");
    const workspaceRoot = "/srv/repos/heavy";

    let packRequests = 0;

    const exceededValve: LocalMirrorSafetyValveSummary = {
      exceeded: true,
      totalFiles: 30_000,
      totalBytes: 600 * 1024 * 1024,
      maxFiles: 25_000,
      maxBytes: 500 * 1024 * 1024,
      topDirectories: [
        { path: "datasets", fileCount: 28_000, totalBytes: 550 * 1024 * 1024 },
        { path: "vendor", fileCount: 1_500, totalBytes: 40 * 1024 * 1024 },
      ],
    };

    const safeValve: LocalMirrorSafetyValveSummary = {
      exceeded: false,
      totalFiles: 1,
      totalBytes: 12,
      maxFiles: 25_000,
      maxBytes: 500 * 1024 * 1024,
      topDirectories: [{ path: "src", fileCount: 1, totalBytes: 12 }],
    };

    const fetchFn = async (input: string | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(Predicate.isString(input) ? input : input.toString());
      const method = init?.method ?? "GET";

      if (url.pathname === LOCAL_MIRROR_MANIFEST_ROUTE && method === "POST") {
        const body = decodeManifestRequest(String(init?.body ?? "{}"));
        const excludedDatasets = body.filterOverrides?.excludeGlobs?.includes("datasets/**");

        return Response.json({
          workspaceRoot,
          entries: [],
          skippedLargeFiles: [],
          totalFiles: excludedDatasets ? 1 : 30_000,
          totalBytes: excludedDatasets ? 12 : 600 * 1024 * 1024,
          safetyValve: excludedDatasets ? safeValve : exceededValve,
          appliedFilter: body.filterOverrides ?? { includeGlobs: [], excludeGlobs: [] },
        });
      }

      if (url.pathname === LOCAL_MIRROR_PACK_ROUTE && method === "GET") {
        packRequests += 1;
        const appBytes = new TextEncoder().encode("export {};\n");

        const metaFrame = encodePackFrame(
          LOCAL_MIRROR_PACK_FRAME_KIND.META,
          LOCAL_MIRROR_PACK_ENCODING.RAW,
          new TextEncoder().encode(
            JSON.stringify({
              workspaceRoot,
              dirs: ["src"],
              skippedLargeFiles: [],
              totalFiles: 1,
              totalBytes: appBytes.byteLength,
              appliedFilter: { includeGlobs: [], excludeGlobs: ["datasets/**"] },
            }),
          ),
        );

        const wave1 = encodePackFrame(
          LOCAL_MIRROR_PACK_FRAME_KIND.WAVE1,
          LOCAL_MIRROR_PACK_ENCODING.ZSTD,
          encodeDedupFileRecords([
            {
              relativePath: "src/index.ts",
              sha256: sha256Hex(appBytes),
              executable: false,
              bytes: appBytes,
            },
          ]),
        );

        const done = encodePackFrame(
          LOCAL_MIRROR_PACK_FRAME_KIND.DONE,
          LOCAL_MIRROR_PACK_ENCODING.RAW,
          new Uint8Array(0),
        );

        return new Response(Buffer.concat([metaFrame, wave1, done]), { status: 200 });
      }

      return new Response("not found", { status: 404 });
    };

    const manual = createManualWatcher();

    const engine = createLocalMirrorWorkspaceEngine({
      cacheRoot,
      watcher: manual.watcher,
      fetchFn,
      createWebSocket: () => new FakeWebSocket(),
      requestAccess: async (): Promise<DesktopLocalMirrorAccessCredentials> => ({
        httpBaseUrl: "https://remote.example",
        ticket: "ticket",
        expiresAtMillis: FIXED_EXPIRES_AT_MS,
      }),
    });

    try {
      // 1. Pauses before bulk transfer when exceeded
      const paused = await engine.openWorkspace({ environmentId: envId, workspaceRoot });
      expect(paused.ok).toBe(false);
      expect(packRequests).toBe(0);

      if (!paused.ok) {
        expect(paused.code).toBe("safety-valve-exceeded");

        if (paused.code === "safety-valve-exceeded") {
          expect(paused.safetyValve.totalFiles).toBe(30_000);
          expect(paused.safetyValve.topDirectories[0]?.path).toBe("datasets");
        }
      }

      expect(engine.getMirrorState({ environmentId: envId, workspaceRoot })).toBeNull();

      // 2. Retrying after excluding datasets/** succeeds and hydrates pack
      const opened = await engine.openWorkspace({
        environmentId: envId,
        workspaceRoot,
        filterOverrides: { includeGlobs: [], excludeGlobs: ["datasets/**"] },
      });

      expect(opened.ok).toBe(true);
      expect(packRequests).toBe(1);

      // 3. Stop & test proceedDespiteSafetyValve bypasses pause directly
      await engine.stopMirror({ environmentId: envId, workspaceRoot, removeFiles: true });

      const forced = await engine.openWorkspace({
        environmentId: envId,
        workspaceRoot,
        proceedDespiteSafetyValve: true,
      });

      expect(forced.ok).toBe(true);
      expect(packRequests).toBe(2);
    } finally {
      await engine.dispose();
      await NodeFSP.rm(cacheRoot, { recursive: true, force: true });
    }
  });

  it("exposes skippedLargeFileEntries, downloads skipped files on demand without reconcile deleting them, and routes excluded heavy-tree single-file opens out of workspace mirror", async () => {
    const cacheRoot = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-sv-skipped-"));
    const envId = EnvironmentId.make("env-sv-2");
    const workspaceRoot = "/srv/repos/media";
    const appBytes = new TextEncoder().encode("export const ok = true;\n");
    const bigBytes = new TextEncoder().encode("simulated-20mb-asset");
    const bigSha = sha256Hex(bigBytes);
    const hugeSize = LOCAL_MIRROR_DEFAULT_BULK_FILE_BYTES + 5_000_000;
    const pushedFiles = new Map<string, Uint8Array>();

    const appliedFilter: LocalMirrorFilterOverrides = {
      includeGlobs: ["dist/public/**"],
      excludeGlobs: ["datasets/**"],
    };

    const distPublicBytes = new TextEncoder().encode("console.log('public');\n");
    let activeSocket: FakeWebSocket | null = null;
    const statusHistory: Array<readonly DesktopLocalMirrorWorkspaceStatus[]> = [];

    const fetchFn = async (input: string | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(Predicate.isString(input) ? input : input.toString());
      const method = init?.method ?? "GET";

      if (url.pathname === LOCAL_MIRROR_MANIFEST_ROUTE && method === "POST") {
        return Response.json({
          workspaceRoot,
          entries: [
            { kind: "dir", relativePath: "src", mtimeMs: 1000 },
            { kind: "dir", relativePath: "dist", mtimeMs: 1000 },
            { kind: "dir", relativePath: "dist/public", mtimeMs: 1000 },
            {
              kind: "file",
              relativePath: "src/app.ts",
              sha256: sha256Hex(appBytes),
              sizeBytes: appBytes.byteLength,
              mtimeMs: 1000,
              executable: false,
            },
            {
              kind: "file",
              relativePath: "dist/public/app.js",
              sha256: sha256Hex(distPublicBytes),
              sizeBytes: distPublicBytes.byteLength,
              mtimeMs: 1000,
              executable: false,
            },
          ],
          skippedLargeFiles: [
            { relativePath: "assets/huge.bin", sizeBytes: hugeSize, mtimeMs: 2000 },
            { relativePath: "assets/too-big.iso", sizeBytes: 150 * 1024 * 1024, mtimeMs: 2000 },
          ],
          totalFiles: 2,
          totalBytes: appBytes.byteLength + distPublicBytes.byteLength,
          safetyValve: {
            exceeded: false,
            totalFiles: 2,
            totalBytes: appBytes.byteLength + distPublicBytes.byteLength,
            maxFiles: 25_000,
            maxBytes: 500 * 1024 * 1024,
            topDirectories: [],
          },
          appliedFilter,
        });
      }

      if (url.pathname === LOCAL_MIRROR_PACK_ROUTE && method === "GET") {
        const metaFrame = encodePackFrame(
          LOCAL_MIRROR_PACK_FRAME_KIND.META,
          LOCAL_MIRROR_PACK_ENCODING.RAW,
          new TextEncoder().encode(
            JSON.stringify({
              workspaceRoot,
              dirs: ["src", "dist", "dist/public"],
              skippedLargeFiles: [
                { relativePath: "assets/huge.bin", sizeBytes: hugeSize, mtimeMs: 2000 },
                { relativePath: "assets/too-big.iso", sizeBytes: 150 * 1024 * 1024, mtimeMs: 2000 },
              ],
              totalFiles: 2,
              totalBytes: appBytes.byteLength + distPublicBytes.byteLength,
              appliedFilter,
            }),
          ),
        );

        const wave1 = encodePackFrame(
          LOCAL_MIRROR_PACK_FRAME_KIND.WAVE1,
          LOCAL_MIRROR_PACK_ENCODING.ZSTD,
          encodeDedupFileRecords([
            {
              relativePath: "src/app.ts",
              sha256: sha256Hex(appBytes),
              executable: false,
              bytes: appBytes,
            },
            {
              relativePath: "dist/public/app.js",
              sha256: sha256Hex(distPublicBytes),
              executable: false,
              bytes: distPublicBytes,
            },
          ]),
        );

        const done = encodePackFrame(
          LOCAL_MIRROR_PACK_FRAME_KIND.DONE,
          LOCAL_MIRROR_PACK_ENCODING.RAW,
          new Uint8Array(0),
        );

        return new Response(Buffer.concat([metaFrame, wave1, done]), { status: 200 });
      }

      if (url.pathname === LOCAL_MIRROR_FILE_ROUTE) {
        const rel = url.searchParams.get("relativePath") ?? "";

        if (method === "GET") {
          if (rel === "assets/huge.bin") {
            return new Response(Buffer.from(bigBytes), {
              status: 200,
              headers: {
                [LOCAL_MIRROR_SHA256_HEADER]: bigSha,
                [LOCAL_MIRROR_EXECUTABLE_HEADER]: "0",
                [LOCAL_MIRROR_SIZE_HEADER]: String(bigBytes.byteLength),
              },
            });
          }

          if (rel === "assets/too-big.iso") {
            return Response.json({ error: "payload_too_large" }, { status: 413 });
          }

          return new Response("not found", { status: 404 });
        }

        if (method === "PUT") {
          const body =
            init?.body instanceof Uint8Array
              ? new Uint8Array(init.body)
              : new TextEncoder().encode(String(init?.body ?? ""));

          pushedFiles.set(rel, body);

          return Response.json({
            relativePath: rel,
            sha256: sha256Hex(body),
            sizeBytes: body.byteLength,
            mtimeMs: 3000,
            executable: false,
          });
        }
      }

      return new Response("not found", { status: 404 });
    };

    const manual = createManualWatcher();

    const engine = createLocalMirrorWorkspaceEngine({
      cacheRoot,
      watcher: manual.watcher,
      fetchFn,
      createWebSocket: () => {
        activeSocket = new FakeWebSocket();

        return activeSocket;
      },
      onMirrorStateChange: (mirrors) => {
        statusHistory.push(mirrors);
      },
      requestAccess: async (): Promise<DesktopLocalMirrorAccessCredentials> => ({
        httpBaseUrl: "https://remote.example",
        ticket: "ticket",
        expiresAtMillis: FIXED_EXPIRES_AT_MS,
      }),
    });

    try {
      const opened = await engine.openWorkspace({ environmentId: envId, workspaceRoot });
      expect(opened.ok).toBe(true);

      if (!opened.ok) return;

      // Mirror state exposes structured skippedLargeFileEntries list & count
      const initial = engine.getMirrorState({ environmentId: envId, workspaceRoot });
      expect(initial?.skippedLargeFiles).toBe(2);
      expect(initial?.skippedLargeFileEntries?.map((e) => e.relativePath)).toEqual([
        "assets/huge.bin",
        "assets/too-big.iso",
      ]);

      // Applied per-project includeGlob hydrated dist/public/app.js
      expect(
        await NodeFSP.readFile(NodePath.join(opened.localPath, "dist", "public", "app.js"), "utf8"),
      ).toBe("console.log('public');\n");

      // Local edit in dist/public/app.js syncs back to remote (respects appliedFilter!)
      await NodeFSP.writeFile(
        NodePath.join(opened.localPath, "dist", "public", "app.js"),
        "console.log('updated');\n",
      );
      manual.emit(NodePath.join(opened.localPath, "dist", "public"), {
        kind: "change",
        fileName: "app.js",
      });
      await engine.flushPending();
      expect(new TextDecoder().decode(pushedFiles.get("dist/public/app.js"))).toBe(
        "console.log('updated');\n",
      );

      // Explicit single-file open for an excluded heavy-tree file returns null so SingleFileEngine handles it
      const excludedFile = await engine.resolveFileInActiveMirror({
        environmentId: envId,
        workspaceRoot,
        relativePath: "node_modules/pkg/index.js",
      });

      expect(excludedFile).toBeNull();

      // Download skipped file on demand -> writes into mirror and removes from skipped list
      const downloaded = await engine.downloadSkippedFile({
        environmentId: envId,
        workspaceRoot,
        relativePath: "assets/huge.bin",
      });

      expect(downloaded.ok).toBe(true);

      if (downloaded.ok) {
        expect(downloaded.localPath).toBe(NodePath.join(opened.localPath, "assets", "huge.bin"));
        expect(await NodeFSP.readFile(downloaded.localPath, "utf8")).toBe("simulated-20mb-asset");
      }

      const afterDownload = engine.getMirrorState({ environmentId: envId, workspaceRoot });
      expect(afterDownload?.skippedLargeFiles).toBe(1);
      expect(afterDownload?.skippedLargeFileEntries?.map((e) => e.relativePath)).toEqual([
        "assets/too-big.iso",
      ]);

      // Downloading a >100MB file returns too-large cleanly
      const tooBig = await engine.downloadSkippedFile({
        environmentId: envId,
        workspaceRoot,
        relativePath: "assets/too-big.iso",
      });

      expect(tooBig.ok).toBe(false);

      if (!tooBig.ok) {
        expect(tooBig.code).toBe("too-large");
      }

      // Subsequent manifest reconcile (rescan_required) preserves the downloaded large file!
      const subscribeSent = decodeClientMessage(activeSocket!.sent[0]!);

      if (subscribeSent.type === "subscribe") {
        activeSocket!.receiveServerMessage({
          type: "rescan_required",
          watchId: subscribeSent.watchId,
          reason: "watcher_overflow",
        });
      }

      await engine.flushPending();
      expect(
        await NodeFSP.readFile(NodePath.join(opened.localPath, "assets", "huge.bin"), "utf8"),
      ).toBe("simulated-20mb-asset");
      const afterReconcile = engine.getMirrorState({ environmentId: envId, workspaceRoot });
      expect(afterReconcile?.skippedLargeFileEntries?.map((e) => e.relativePath)).toEqual([
        "assets/too-big.iso",
      ]);
    } finally {
      await engine.dispose();
      await NodeFSP.rm(cacheRoot, { recursive: true, force: true });
    }
  });
});
