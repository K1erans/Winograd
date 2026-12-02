// @effect-diagnostics nodeBuiltinImport:off -- Tests LocalMirrorPrewarmCoordinator against real temp cache directories with deterministic virtual clocks.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  EnvironmentId,
  LOCAL_MIRROR_MANIFEST_ROUTE,
  LOCAL_MIRROR_PACK_ROUTE,
  LOCAL_MIRROR_WORKTREE_DELTA_ROUTE,
  type LocalMirrorWorktreeDeltaMeta,
} from "@t3tools/contracts";
import {
  compressZstdWithDictionary,
  encodeWorktreeDeltaFrame,
  encodeWorktreeDeltaRecords,
  LOCAL_MIRROR_DELTA_OP,
  LOCAL_MIRROR_WORKTREE_DELTA_FRAME_KIND,
  type LocalMirrorWorktreeDeltaRecord,
} from "@t3tools/shared/localMirrorDictDelta";
import {
  encodeDedupFileRecords,
  encodePackFrame,
  encodePackFrameAsync,
  LOCAL_MIRROR_PACK_ENCODING,
  LOCAL_MIRROR_PACK_FRAME_KIND,
} from "@t3tools/shared/localMirrorPack";
import { describe, expect, it } from "vite-plus/test";

import {
  ensureLocalMirrorCacheDirectories,
  resolveWorkspaceMirrorCachePaths,
} from "./LocalMirrorCacheLayout.ts";
import { createLocalMirrorPrewarmCoordinator } from "./LocalMirrorPrewarmCoordinator.ts";
import { createLocalMirrorStandbyPool, resolveStandbySlotPath } from "./LocalMirrorStandbyPool.ts";

function sha256Hex(data: Uint8Array | string): string {
  return NodeCrypto.createHash("sha256").update(data).digest("hex");
}

function makeAbortError(): Error {
  const err = new Error("Aborted");
  err.name = "AbortError";

  return err;
}

function makeStreamResponse(payload: Uint8Array): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(payload);
      controller.close();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Encoding": "identity",
    },
  });
}

async function buildShardedPackFixture(workspaceRoot: string) {
  const wave0Bytes = new TextEncoder().encode('{"name":"demo"}\n');
  const wave1Bytes = new TextEncoder().encode("export const app = 'v1';\n".repeat(40));
  const wave2Bytes = new TextEncoder().encode("export const testOnly = true;\n");

  const meta = {
    workspaceRoot,
    totalFiles: 3,
    totalBytes: wave0Bytes.byteLength + wave1Bytes.byteLength + wave2Bytes.byteLength,
    dirs: ["src", "test"],
    prodLeafDirs: ["src"],
    skippedLargeFiles: [],
    wave1Shards: 1,
    wave1WireBytes: wave1Bytes.byteLength,
    waveCounts: [1, 1, 1, 0],
  };

  const wave0Payload = Buffer.concat([
    Buffer.from(
      encodePackFrame(
        LOCAL_MIRROR_PACK_FRAME_KIND.META,
        LOCAL_MIRROR_PACK_ENCODING.RAW,
        new TextEncoder().encode(JSON.stringify(meta)),
      ),
    ),
    Buffer.from(
      await encodePackFrameAsync(
        LOCAL_MIRROR_PACK_FRAME_KIND.WAVE0,
        LOCAL_MIRROR_PACK_ENCODING.ZSTD,
        encodeDedupFileRecords([
          {
            relativePath: "package.json",
            sha256: sha256Hex(wave0Bytes),
            executable: false,
            bytes: wave0Bytes,
          },
        ]),
      ),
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

  const wave1Payload = Buffer.concat([
    Buffer.from(
      await encodePackFrameAsync(
        LOCAL_MIRROR_PACK_FRAME_KIND.WAVE1,
        LOCAL_MIRROR_PACK_ENCODING.ZSTD,
        encodeDedupFileRecords([
          {
            relativePath: "src/app.ts",
            sha256: sha256Hex(wave1Bytes),
            executable: false,
            bytes: wave1Bytes,
          },
        ]),
      ),
    ),
    Buffer.from(
      encodePackFrame(
        LOCAL_MIRROR_PACK_FRAME_KIND.WAVE1_DONE,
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

  return {
    wave0Bytes,
    wave1Bytes,
    wave2Bytes,
    wave0Payload,
    wave1Payload,
  };
}

async function buildMockDeltaResponse(
  meta: LocalMirrorWorktreeDeltaMeta,
  records: readonly LocalMirrorWorktreeDeltaRecord[],
): Promise<Response> {
  const metaBytes = new TextEncoder().encode(JSON.stringify(meta));

  const payload = Buffer.concat([
    Buffer.from(
      encodeWorktreeDeltaFrame(LOCAL_MIRROR_WORKTREE_DELTA_FRAME_KIND.META, metaBytes, {
        compress: true,
      }),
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

  return makeStreamResponse(payload);
}

describe("LocalMirrorPrewarmCoordinator", () => {
  it("silently pre-warms Wave 0 + Wave 1 only, persists ancestor DB, and seeds the standby pool", async () => {
    const tmpRoot = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-prewarm-proj-"));

    try {
      const cacheRoot = NodePath.join(tmpRoot, "cache");
      await ensureLocalMirrorCacheDirectories(cacheRoot, "linux");

      const envId = EnvironmentId.make("env-remote-1");
      const workspaceRoot = "/srv/repo";
      const fixture = await buildShardedPackFixture(workspaceRoot);
      const requestedWaves: string[] = [];

      const standbyPool = createLocalMirrorStandbyPool({
        cacheRoot,
        platform: "linux",
        probeCowSupport: async () => true,
      });

      const coordinator = createLocalMirrorPrewarmCoordinator({
        cacheRoot,
        platform: "linux",
        standbyPool,
        authedFetch: async (req) => {
          const url = new URL(`https://remote.test${req.path}`);

          if (url.pathname === LOCAL_MIRROR_MANIFEST_ROUTE && req.method === "POST") {
            return new Response(
              JSON.stringify({
                workspaceRoot,
                generatedAtMs: 100,
                manifestRev: 7,
                totalFiles: 3,
                totalBytes: 2048,
                entries: [],
                skippedLargeFiles: [],
                safetyValve: {
                  exceeded: false,
                  totalFiles: 3,
                  totalBytes: 2048,
                  maxFiles: 25_000,
                  maxBytes: 500 * 1024 * 1024,
                  topDirectories: [],
                },
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }

          if (url.pathname === LOCAL_MIRROR_PACK_ROUTE && req.method === "GET") {
            const wave = url.searchParams.get("wave") ?? "";
            requestedWaves.push(wave);

            if (wave === "0") return makeStreamResponse(fixture.wave0Payload);

            if (wave === "1") return makeStreamResponse(fixture.wave1Payload);

            throw new Error(`Unexpected background pack wave requested: ${wave}`);
          }

          return new Response("Not Found", { status: 404 });
        },
      });

      const result = await coordinator.prewarmProject({
        environmentId: envId,
        projectId: "proj-alpha",
        workspaceRoot,
      });

      expect(result).toEqual({ status: "warmed" });
      expect(requestedWaves).toEqual(["0", "1"]);

      const paths = resolveWorkspaceMirrorCachePaths({
        cacheRoot,
        environmentId: envId,
        workspaceRoot,
      });

      // Wave 0 + Wave 1 files materialized locally and ancestor DB persisted for warm hits.
      expect(await NodeFSP.readFile(NodePath.join(paths.localPath, "package.json"), "utf8")).toBe(
        '{"name":"demo"}\n',
      );
      expect(
        await NodeFSP.readFile(NodePath.join(paths.localPath, "src/app.ts"), "utf8"),
      ).toContain("export const app = 'v1';");
      expect(await NodeFSP.stat(paths.ancestorDbPath).then((s) => s.isFile())).toBe(true);

      // Standby CoW slot seeded for fast worktree opens!
      expect(await standbyPool.hasStandby("proj-alpha")).toBe(true);

      // Subsequent prewarm for the same already-warm project is a zero-network no-op.
      const second = await coordinator.prewarmProject({
        environmentId: envId,
        projectId: "proj-alpha",
        workspaceRoot,
      });

      expect(second).toEqual({ status: "already-warm" });
      expect(requestedWaves).toEqual(["0", "1"]);

      await standbyPool.dispose();
    } finally {
      await NodeFSP.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it("aborts background project pre-warm cleanly when the 25k-file / 500 MB safety valve is exceeded", async () => {
    const tmpRoot = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-prewarm-valve-"));

    try {
      const cacheRoot = NodePath.join(tmpRoot, "cache");
      await ensureLocalMirrorCacheDirectories(cacheRoot, "linux");

      const envId = EnvironmentId.make("env-remote-2");
      const workspaceRoot = "/srv/huge-repo";
      let packFetchCount = 0;

      const standbyPool = createLocalMirrorStandbyPool({
        cacheRoot,
        platform: "linux",
        probeCowSupport: async () => true,
      });

      const coordinator = createLocalMirrorPrewarmCoordinator({
        cacheRoot,
        platform: "linux",
        standbyPool,
        authedFetch: async (req) => {
          const url = new URL(`https://remote.test${req.path}`);

          if (url.pathname === LOCAL_MIRROR_MANIFEST_ROUTE && req.method === "POST") {
            return new Response(
              JSON.stringify({
                workspaceRoot,
                generatedAtMs: 100,
                totalFiles: 30_000,
                totalBytes: 700 * 1024 * 1024,
                entries: [],
                skippedLargeFiles: [],
                safetyValve: {
                  exceeded: true,
                  totalFiles: 30_000,
                  totalBytes: 700 * 1024 * 1024,
                  maxFiles: 25_000,
                  maxBytes: 500 * 1024 * 1024,
                  topDirectories: [
                    { path: "datasets", fileCount: 28_000, totalBytes: 680 * 1024 * 1024 },
                  ],
                },
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }

          if (url.pathname === LOCAL_MIRROR_PACK_ROUTE) {
            packFetchCount += 1;
          }

          return new Response("Not Found", { status: 404 });
        },
      });

      const result = await coordinator.prewarmProject({
        environmentId: envId,
        projectId: "proj-huge",
        workspaceRoot,
      });

      expect(result.status).toBe("skipped-safety-valve");
      expect(packFetchCount).toBe(0);
      expect(await standbyPool.hasStandby("proj-huge")).toBe(false);

      await standbyPool.dispose();
    } finally {
      await NodeFSP.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it("pre-warms worktree dictionary deltas into the standby slot and cancels cleanly on navigate-away or setEnabled(false)", async () => {
    const tmpRoot = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-prewarm-wt-"));

    try {
      const cacheRoot = NodePath.join(tmpRoot, "cache");
      await ensureLocalMirrorCacheDirectories(cacheRoot, "linux");

      const envId = EnvironmentId.make("env-remote-3");
      const primaryRoot = "/srv/repo";
      const worktreeRoot = "/srv/wt-feature";
      const worktreeRoot2 = "/srv/wt-cancelled";
      const fixture = await buildShardedPackFixture(primaryRoot);

      const updatedAppBytes = new TextEncoder().encode(
        "export const app = 'v2-feature';\n".repeat(40),
      );

      const dictDeltaPayload = await compressZstdWithDictionary(
        updatedAppBytes,
        fixture.wave1Bytes,
      );

      let resolveBlockedFetch!: () => void;
      let fetchStartedResolve!: () => void;

      const fetchStarted = new Promise<void>((res) => {
        fetchStartedResolve = res;
      });

      let sawAbortOnDisabled = false;
      let deltaCalls = 0;

      const standbyPool = createLocalMirrorStandbyPool({
        cacheRoot,
        platform: "linux",
        probeCowSupport: async () => true,
      });

      const coordinator = createLocalMirrorPrewarmCoordinator({
        cacheRoot,
        platform: "linux",
        standbyPool,
        authedFetch: async (req) => {
          const url = new URL(`https://remote.test${req.path}`);

          if (url.pathname === LOCAL_MIRROR_MANIFEST_ROUTE && req.method === "POST") {
            return new Response(
              JSON.stringify({
                workspaceRoot: primaryRoot,
                generatedAtMs: 100,
                manifestRev: 1,
                totalFiles: 2,
                totalBytes: 2048,
                entries: [],
                skippedLargeFiles: [],
                safetyValve: {
                  exceeded: false,
                  totalFiles: 2,
                  totalBytes: 2048,
                  maxFiles: 25_000,
                  maxBytes: 500 * 1024 * 1024,
                  topDirectories: [],
                },
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }

          if (url.pathname === LOCAL_MIRROR_PACK_ROUTE && req.method === "GET") {
            const wave = url.searchParams.get("wave");

            return wave === "0"
              ? makeStreamResponse(fixture.wave0Payload)
              : makeStreamResponse(fixture.wave1Payload);
          }

          if (url.pathname === LOCAL_MIRROR_WORKTREE_DELTA_ROUTE && req.method === "POST") {
            deltaCalls += 1;
            // SAFETY: Test mock only receives JSON-serialized LocalMirrorWorktreeDeltaRequest payloads.
            const parsed = JSON.parse(String(req.body ?? "{}")) as { workspaceRoot?: string };

            if (parsed.workspaceRoot === worktreeRoot2) {
              fetchStartedResolve();

              return new Promise<Response>((resolve, reject) => {
                if (req.signal?.aborted) {
                  sawAbortOnDisabled = true;
                  reject(makeAbortError());

                  return;
                }

                req.signal?.addEventListener(
                  "abort",
                  () => {
                    sawAbortOnDisabled = true;
                    reject(makeAbortError());
                  },
                  { once: true },
                );

                resolveBlockedFetch = () => resolve(new Response("unused", { status: 500 }));
              });
            }

            return buildMockDeltaResponse(
              {
                workspaceRoot: worktreeRoot,
                targetCommitSha: "b".repeat(40),
                targetManifestRev: 2,
                deltaCount: 1,
                skippedLargeFiles: [],
                dirs: ["src"],
              },
              [
                {
                  op: LOCAL_MIRROR_DELTA_OP.DICT_DELTA_ZSTD,
                  relativePath: "src/app.ts",
                  sha256: sha256Hex(updatedAppBytes),
                  baseSha256: sha256Hex(fixture.wave1Bytes),
                  executable: false,
                  payload: dictDeltaPayload,
                },
              ],
            );
          }

          return new Response("Not Found", { status: 404 });
        },
      });

      // 1. Seed primary root + standby slot first.
      const projResult = await coordinator.prewarmProject({
        environmentId: envId,
        projectId: "proj-wt",
        workspaceRoot: primaryRoot,
      });

      expect(projResult).toEqual({ status: "warmed" });

      // 2. Pre-warm worktree dictionary delta into the standby slot!
      const wtResult = await coordinator.prewarmWorktree({
        environmentId: envId,
        projectId: "proj-wt",
        workspaceRoot: worktreeRoot,
        targetCommitSha: "b".repeat(40),
      });

      expect(wtResult).toEqual({ status: "warmed" });
      expect(deltaCalls).toBe(1);

      const slotPath = resolveStandbySlotPath(cacheRoot, "proj-wt");
      expect(await NodeFSP.readFile(NodePath.join(slotPath, "src/app.ts"), "utf8")).toContain(
        "export const app = 'v2-feature';",
      );

      // Re-hovering the same already-warm worktree is a zero-network hit!
      const secondHover = await coordinator.prewarmWorktree({
        environmentId: envId,
        projectId: "proj-wt",
        workspaceRoot: worktreeRoot,
        targetCommitSha: "b".repeat(40),
      });

      expect(secondHover).toEqual({ status: "already-warm" });
      expect(deltaCalls).toBe(1);

      // 3. Disabling background pre-warming immediately aborts an in-flight transfer and preserves the standby slot!
      const inFlight = coordinator.prewarmWorktree({
        environmentId: envId,
        projectId: "proj-wt",
        workspaceRoot: worktreeRoot2,
      });

      await fetchStarted;
      coordinator.setEnabled(false);
      await expect(inFlight).resolves.toEqual({ status: "cancelled" });
      expect(sawAbortOnDisabled).toBe(true);

      // Standby slot remains intact with previously warmed worktree content.
      expect(await NodeFSP.readFile(NodePath.join(slotPath, "src/app.ts"), "utf8")).toContain(
        "export const app = 'v2-feature';",
      );

      // Future pre-warm requests while disabled immediately return skipped-disabled.
      const blocked = await coordinator.prewarmProject({
        environmentId: envId,
        projectId: "proj-wt",
        workspaceRoot: "/srv/other",
      });

      expect(blocked).toEqual({ status: "skipped-disabled" });
      void resolveBlockedFetch;

      await standbyPool.dispose();
    } finally {
      await NodeFSP.rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
