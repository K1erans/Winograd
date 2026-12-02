// @effect-diagnostics nodeBuiltinImport:off -- Tests LocalMirrorWorkspaceEngine standby CoW hit/miss worktree opens and live Zstd dict-delta PUT + WS frames.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  EnvironmentId,
  LOCAL_MIRROR_DELTA_ENCODING_HEADER,
  LOCAL_MIRROR_EXECUTABLE_HEADER,
  LOCAL_MIRROR_FILE_ROUTE,
  LOCAL_MIRROR_MANIFEST_ROUTE,
  LOCAL_MIRROR_PACK_ROUTE,
  LOCAL_MIRROR_SHA256_HEADER,
  LOCAL_MIRROR_WORKTREE_DELTA_ROUTE,
  LOCAL_MIRROR_ZSTD_DICT_ENCODING,
  LocalMirrorWatchClientMessageSchema,
  LocalMirrorWorktreeDeltaRequestSchema,
  type DesktopLocalMirrorAccessCredentials,
  type LocalMirrorWatchServerMessage,
  type LocalMirrorWorktreeDeltaMeta,
} from "@t3tools/contracts";
import {
  compressZstdWithDictionary,
  decompressZstdWithDictionary,
  encodeWorktreeDeltaFrame,
  encodeWorktreeDeltaRecords,
  LOCAL_MIRROR_DELTA_OP,
  LOCAL_MIRROR_WORKTREE_DELTA_FRAME_KIND,
  type LocalMirrorWorktreeDeltaRecord,
} from "@t3tools/shared/localMirrorDictDelta";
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

const decodeDeltaRequest = Schema.decodeUnknownSync(
  Schema.fromJsonString(LocalMirrorWorktreeDeltaRequestSchema),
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

  receiveServerMessage(message: LocalMirrorWatchServerMessage) {
    this.dispatch("message", { data: JSON.stringify(message) });
  }

  private dispatch(type: string, event: LocalMirrorWebSocketEvent) {
    const set = this.listeners.get(type);

    if (!set) return;

    for (const listener of set) listener(event);
  }
}

function buildPackResponse(
  workspaceRoot: string,
  files: ReadonlyArray<{
    readonly relativePath: string;
    readonly bytes: Uint8Array;
    readonly executable?: boolean;
  }>,
): Response {
  const metaJson = JSON.stringify({
    workspaceRoot,
    dirs: ["src"],
    skippedLargeFiles: [],
    totalFiles: files.length,
    totalBytes: files.reduce((sum, f) => sum + f.bytes.byteLength, 0),
    waveCounts: [files.length, 0, 0, 0],
    waveBytes: [files.reduce((sum, f) => sum + f.bytes.byteLength, 0), 0, 0, 0],
    wave1WireBytes: 0,
    wave1Shards: 1,
    leafDirs: ["src"],
    prodLeafDirs: ["src"],
  });

  const records = encodeDedupFileRecords(
    files.map((f) => ({
      relativePath: f.relativePath,
      sha256: sha256Hex(f.bytes),
      executable: f.executable ?? false,
      bytes: f.bytes,
    })),
  );

  const payload = Buffer.concat([
    Buffer.from(
      encodePackFrame(
        LOCAL_MIRROR_PACK_FRAME_KIND.META,
        LOCAL_MIRROR_PACK_ENCODING.ZSTD,
        new TextEncoder().encode(metaJson),
      ),
    ),
    Buffer.from(
      encodePackFrame(LOCAL_MIRROR_PACK_FRAME_KIND.WAVE0, LOCAL_MIRROR_PACK_ENCODING.ZSTD, records),
    ),
    Buffer.from(
      encodePackFrame(
        LOCAL_MIRROR_PACK_FRAME_KIND.WAVE0_DONE,
        LOCAL_MIRROR_PACK_ENCODING.RAW,
        new Uint8Array(0),
      ),
    ),
    Buffer.from(
      encodePackFrame(
        LOCAL_MIRROR_PACK_FRAME_KIND.DONE,
        LOCAL_MIRROR_PACK_ENCODING.RAW,
        new Uint8Array(0),
      ),
    ),
  ]);

  return new Response(payload, {
    status: 200,
    headers: { "Content-Type": "application/octet-stream", "Content-Encoding": "identity" },
  });
}

function buildWorktreeDeltaResponse(
  meta: LocalMirrorWorktreeDeltaMeta,
  records: readonly LocalMirrorWorktreeDeltaRecord[],
): Response {
  const payload = Buffer.concat([
    Buffer.from(
      encodeWorktreeDeltaFrame(
        LOCAL_MIRROR_WORKTREE_DELTA_FRAME_KIND.META,
        new TextEncoder().encode(JSON.stringify(meta)),
        { compress: true },
      ),
    ),
    ...(records.length > 0
      ? [
          Buffer.from(
            encodeWorktreeDeltaFrame(
              LOCAL_MIRROR_WORKTREE_DELTA_FRAME_KIND.RECORDS,
              encodeWorktreeDeltaRecords(records),
            ),
          ),
        ]
      : []),
    Buffer.from(
      encodeWorktreeDeltaFrame(LOCAL_MIRROR_WORKTREE_DELTA_FRAME_KIND.DONE, new Uint8Array(0)),
    ),
  ]);

  return new Response(payload, {
    status: 200,
    headers: { "Content-Type": "application/octet-stream", "Content-Encoding": "identity" },
  });
}

describe("LocalMirrorWorkspaceEngine worktree standby pool & live Zstd dict deltas", () => {
  it("opens worktrees via Standby Hit + Standby Miss CoW overlap and uses Zstd dict deltas for live PUT & WS edits", async () => {
    const tmpRoot = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-engine-dict-"));

    try {
      const cacheRoot = NodePath.join(tmpRoot, "cache");
      const envId = EnvironmentId.make("env-1");
      const manual = createManualWatcher();
      const sockets: FakeWebSocket[] = [];

      const encoder = new TextEncoder();

      const baseLines = Array.from(
        { length: 250 },
        (_, i) => `export const mod_${i} = "${sha256Hex(`mod-${i}`)}";`,
      );

      const baseText = `${baseLines.join("\n")}\n`;
      const baseBytes = encoder.encode(baseText);
      const baseSha = sha256Hex(baseBytes);

      const wt1Lines = [...baseLines];
      wt1Lines[60] = `export const mod_60 = "WT1_BRANCH_CHANGE";`;
      const wt1Text = `${wt1Lines.join("\n")}\n`;
      const wt1Bytes = encoder.encode(wt1Text);

      const wt1EditedLines = [...wt1Lines];
      wt1EditedLines[90] = `export const mod_90 = "LOCAL_LIVE_EDIT_UPLOADED_AS_DICT_DELTA";`;
      const wt1EditedText = `${wt1EditedLines.join("\n")}\n`;
      const wt1EditedBytes = encoder.encode(wt1EditedText);
      const wt1EditedSha = sha256Hex(wt1EditedBytes);

      const wt1RemoteEditLines = [...wt1EditedLines];
      wt1RemoteEditLines[120] = `export const mod_120 = "REMOTE_WS_DICT_DELTA_EDIT";`;
      const wt1RemoteEditText = `${wt1RemoteEditLines.join("\n")}\n`;
      const wt1RemoteEditBytes = encoder.encode(wt1RemoteEditText);
      const wt1RemoteEditSha = sha256Hex(wt1RemoteEditBytes);

      const remoteStore = new Map<string, Uint8Array>();
      remoteStore.set("/srv/repo::src/module.ts", baseBytes);
      remoteStore.set("/srv/repo-wt1::src/module.ts", wt1Bytes);

      let packCalls = 0;
      let deltaCalls = 0;
      let capturedPutDeltaHeader: string | null = null;
      let capturedPutBodyLength = 0;
      let manifestCalls = 0;

      const engine = createLocalMirrorWorkspaceEngine({
        cacheRoot,
        platform: "linux",
        watcher: manual.watcher,
        probeCowSupport: async () => true,
        createWebSocket: () => {
          const ws = new FakeWebSocket();
          sockets.push(ws);

          return ws;
        },
        requestAccess: async () =>
          ({
            httpBaseUrl: "http://127.0.0.1:3773",
            ticket: "local-mirror-ticket",
            expiresAtMillis: FIXED_EXPIRES_AT_MS,
            readOnly: false,
          }) satisfies DesktopLocalMirrorAccessCredentials,
        fetchFn: async (input, init) => {
          const url = new URL(Predicate.isString(input) ? input : input.toString());
          const method = (init?.method ?? "GET").toUpperCase();

          if (method === "POST" && url.pathname === LOCAL_MIRROR_MANIFEST_ROUTE) {
            manifestCalls += 1;

            return new Response(
              JSON.stringify({
                workspaceRoot: "/srv/repo",
                entries: [],
                skippedLargeFiles: [],
                totalFiles: 1,
                totalBytes: baseBytes.byteLength,
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }

          if (method === "GET" && url.pathname === LOCAL_MIRROR_PACK_ROUTE) {
            packCalls += 1;
            const wsRoot = url.searchParams.get("workspaceRoot") ?? "";
            const wave = url.searchParams.get("wave") ?? "all";

            if (wave === "2" || wave === "3") {
              return new Response(
                Buffer.from(
                  encodePackFrame(
                    LOCAL_MIRROR_PACK_FRAME_KIND.DONE,
                    LOCAL_MIRROR_PACK_ENCODING.RAW,
                    new Uint8Array(0),
                  ),
                ),
                { status: 200, headers: { "Content-Type": "application/octet-stream" } },
              );
            }

            return buildPackResponse(wsRoot, [{ relativePath: "src/module.ts", bytes: baseBytes }]);
          }

          if (method === "POST" && url.pathname === LOCAL_MIRROR_WORKTREE_DELTA_ROUTE) {
            deltaCalls += 1;
            const reqBody = decodeDeltaRequest(String(init?.body ?? "{}"));

            const targetBytes =
              remoteStore.get(`${reqBody.workspaceRoot}::src/module.ts`) ?? wt1Bytes;

            const deltaPayload = await compressZstdWithDictionary(targetBytes, baseBytes);

            return buildWorktreeDeltaResponse(
              {
                workspaceRoot: reqBody.workspaceRoot,
                deltaCount: 1,
                skippedLargeFiles: [],
                dirs: ["src"],
              },
              [
                {
                  op: LOCAL_MIRROR_DELTA_OP.DICT_DELTA_ZSTD,
                  relativePath: "src/module.ts",
                  sha256: sha256Hex(targetBytes),
                  baseSha256: baseSha,
                  executable: false,
                  payload: deltaPayload,
                },
              ],
            );
          }

          if (method === "PUT" && url.pathname === LOCAL_MIRROR_FILE_ROUTE) {
            const wsRoot = url.searchParams.get("workspaceRoot") ?? "";
            const relPath = url.searchParams.get("relativePath") ?? "";
            const headers = new Headers(init?.headers);
            const deltaHeader = headers.get(LOCAL_MIRROR_DELTA_ENCODING_HEADER);
            const ifMatch = headers.get("if-match");
            capturedPutDeltaHeader = deltaHeader;

            const rawBody =
              init?.body instanceof Uint8Array
                ? init.body
                : new Uint8Array(await new Response(init?.body).arrayBuffer());

            capturedPutBodyLength = rawBody.byteLength;

            const currentBytes = remoteStore.get(`${wsRoot}::${relPath}`);
            expect(currentBytes).toBeDefined();
            expect(sha256Hex(currentBytes!)).toBe(ifMatch);

            const decodedBytes =
              deltaHeader === LOCAL_MIRROR_ZSTD_DICT_ENCODING
                ? await decompressZstdWithDictionary(rawBody, currentBytes!)
                : rawBody;

            remoteStore.set(`${wsRoot}::${relPath}`, decodedBytes);

            return new Response(
              JSON.stringify({
                relativePath: relPath,
                sha256: sha256Hex(decodedBytes),
                sizeBytes: decodedBytes.byteLength,
                mtimeMs: 1_000,
                executable: false,
              }),
              {
                status: 200,
                headers: {
                  "Content-Type": "application/json",
                  [LOCAL_MIRROR_SHA256_HEADER]: sha256Hex(decodedBytes),
                  [LOCAL_MIRROR_EXECUTABLE_HEADER]: "0",
                },
              },
            );
          }

          return new Response("not found", { status: 404 });
        },
      });

      try {
        // 1. First open of Project ("proj-1") hydrates via pack and warms Standby CoW pool
        const mainRes = await engine.openWorkspace({
          environmentId: envId,
          workspaceRoot: "/srv/repo",
          projectId: "proj-1",
        });

        expect(mainRes.ok).toBe(true);

        if (mainRes.ok) {
          expect(mainRes.hydrationSource).toBe("pack");
        }

        await engine.flushPending();
        const packsAfterMain = packCalls;
        const manifestsAfterMain = manifestCalls;

        // Verify WS subscribe advertises supportsZstdDictDelta: true
        const subMsgs = sockets.flatMap((ws) =>
          ws.sent.flatMap((raw) => {
            const msg = decodeClientMessage(raw);

            return msg.type === "subscribe" ? [msg] : [];
          }),
        );

        expect(subMsgs.some((msg) => msg.supportsZstdDictDelta === true)).toBe(true);

        // 2. Open new worktree of same Project -> Standby Hit via /worktree-delta (zero /pack or /manifest calls!)
        const wt1Res = await engine.openWorkspace({
          environmentId: envId,
          workspaceRoot: "/srv/repo-wt1",
          projectId: "proj-1",
        });

        expect(wt1Res.ok).toBe(true);
        expect(packCalls).toBe(packsAfterMain);
        expect(manifestCalls).toBe(manifestsAfterMain);
        expect(deltaCalls).toBe(1);

        if (wt1Res.ok) {
          expect(wt1Res.hydrationSource).toBe("standby-hit");
          expect(
            await NodeFSP.readFile(NodePath.join(wt1Res.localPath, "src", "module.ts"), "utf8"),
          ).toBe(wt1Text);

          // 3. Live local edit -> uploaded via PUT /file with X-Local-Mirror-Delta: zstd-dict
          await NodeFSP.writeFile(
            NodePath.join(wt1Res.localPath, "src", "module.ts"),
            wt1EditedBytes,
          );
          manual.emit(NodePath.join(wt1Res.localPath, "src"), {
            kind: "change",
            fileName: "module.ts",
          });
          await engine.flushPending();

          expect(capturedPutDeltaHeader).toBe(LOCAL_MIRROR_ZSTD_DICT_ENCODING);
          expect(capturedPutBodyLength).toBeLessThan(wt1EditedBytes.byteLength / 20);
          expect(
            Buffer.compare(
              Buffer.from(remoteStore.get("/srv/repo-wt1::src/module.ts")!),
              Buffer.from(wt1EditedBytes),
            ),
          ).toBe(0);

          // 4. Incoming WS inline zstd-dict delta frame -> decoded against Ancestor O and written byte-for-byte
          const wt1Sub = sockets
            .flatMap((ws) => ws.sent.map((raw) => ({ ws, msg: decodeClientMessage(raw) })))
            .find(
              (item) => item.msg.type === "subscribe" && item.msg.workspaceRoot === "/srv/repo-wt1",
            );

          expect(wt1Sub).toBeDefined();

          if (wt1Sub && wt1Sub.msg.type === "subscribe") {
            const wsDelta = await compressZstdWithDictionary(wt1RemoteEditBytes, wt1EditedBytes);
            wt1Sub.ws.receiveServerMessage({
              type: "delta",
              watchId: wt1Sub.msg.watchId,
              relativePath: "src/module.ts",
              sha256: wt1RemoteEditSha,
              baseSha256: wt1EditedSha,
              sizeBytes: wt1RemoteEditBytes.byteLength,
              mtimeMs: 2_000,
              executable: false,
              encoding: "zstd-dict",
              contentBase64: Buffer.from(wsDelta).toString("base64"),
            });
            await engine.flushPending();

            expect(
              await NodeFSP.readFile(NodePath.join(wt1Res.localPath, "src", "module.ts"), "utf8"),
            ).toBe(wt1RemoteEditText);
          }

          // 5. Standby miss on a second worktree (when standby slot is absent) overlaps CoW clone from clean sibling
          await engine.flushPending();
          const metaEntries = await NodeFSP.readdir(NodePath.join(cacheRoot, ".meta"));

          for (const name of metaEntries) {
            if (name.startsWith(".standby-")) {
              await NodeFSP.rm(NodePath.join(cacheRoot, ".meta", name), {
                recursive: true,
                force: true,
              });
            }
          }

          const wt2Lines = [...baseLines];
          wt2Lines[10] = `export const mod_10 = "WT2_STANDBY_MISS_COW";`;
          const wt2Bytes = encoder.encode(`${wt2Lines.join("\n")}\n`);
          remoteStore.set("/srv/repo-wt2::src/module.ts", wt2Bytes);

          const wt2Res = await engine.openWorkspace({
            environmentId: envId,
            workspaceRoot: "/srv/repo-wt2",
            projectId: "proj-1",
          });

          expect(wt2Res.ok).toBe(true);
          expect(packCalls).toBe(packsAfterMain);

          if (wt2Res.ok) {
            expect(wt2Res.hydrationSource).toBe("standby-miss-cow");
            expect(
              await NodeFSP.readFile(NodePath.join(wt2Res.localPath, "src", "module.ts"), "utf8"),
            ).toBe(`${wt2Lines.join("\n")}\n`);
          }
        }
      } finally {
        await engine.dispose();
      }
    } finally {
      await NodeFSP.rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
