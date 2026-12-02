// @effect-diagnostics nodeBuiltinImport:off -- Tests LocalMirrorPackHydrator against real temporary staging & mirror directories.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  EnvironmentId,
  LOCAL_MIRROR_PACK_ROUTE,
  type DesktopLocalMirrorOpenProgress,
} from "@t3tools/contracts";
import {
  encodeDedupFileRecords,
  encodePackFrame,
  encodePackFrameAsync,
  LOCAL_MIRROR_PACK_ENCODING,
  LOCAL_MIRROR_PACK_FRAME_KIND,
} from "@t3tools/shared/localMirrorPack";
import type { LocalMirrorEntrySnapshot } from "@t3tools/shared/localMirrorReconcile";
import { describe, expect, it } from "vite-plus/test";

import { createLocalMirrorPackHydrator } from "./LocalMirrorPackHydrator.ts";

function sha256Hex(data: Uint8Array | string): string {
  return NodeCrypto.createHash("sha256").update(data).digest("hex");
}

function createGate() {
  let resolve!: () => void;

  const promise = new Promise<void>((res) => {
    resolve = res;
  });

  return { promise, resolve };
}

function makeStreamResponse(
  chunks: readonly Uint8Array[],
  headers?: Record<string, string>,
): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(chunk);
      }

      controller.close();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Encoding": "identity",
      ...headers,
    },
  });
}

async function buildShardedPackPayloads(workspaceRoot: string) {
  const w0File = new TextEncoder().encode('{"name":"demo"}\n');
  const dupContent = new TextEncoder().encode("export const shared = 42;\n".repeat(30));

  const shardBytes: Uint8Array[] = [];

  for (let s = 0; s < 4; s++) {
    const content = new TextEncoder().encode(`export const shard${s} = "${"z".repeat(400)}";\n`);

    const files =
      s === 0
        ? [
            {
              relativePath: `src/shard-${s}.ts`,
              sha256: sha256Hex(content),
              executable: false,
              bytes: content,
            },
            {
              relativePath: "src/dup-a.ts",
              sha256: sha256Hex(dupContent),
              executable: true,
              bytes: dupContent,
            },
            {
              relativePath: "src/dup-b.ts",
              sha256: sha256Hex(dupContent),
              executable: true,
              bytes: dupContent,
            },
          ]
        : [
            {
              relativePath: `src/shard-${s}.ts`,
              sha256: sha256Hex(content),
              executable: false,
              bytes: content,
            },
          ];

    const wave1Frame = await encodePackFrameAsync(
      LOCAL_MIRROR_PACK_FRAME_KIND.WAVE1,
      LOCAL_MIRROR_PACK_ENCODING.ZSTD,
      encodeDedupFileRecords(files),
      { zstdLevel: 6, enableLdm: true },
    );

    const done1 = encodePackFrame(
      LOCAL_MIRROR_PACK_FRAME_KIND.WAVE1_DONE,
      LOCAL_MIRROR_PACK_ENCODING.RAW,
      new Uint8Array(0),
    );

    const done = encodePackFrame(
      LOCAL_MIRROR_PACK_FRAME_KIND.DONE,
      LOCAL_MIRROR_PACK_ENCODING.RAW,
      new Uint8Array(0),
    );

    shardBytes.push(Buffer.concat([wave1Frame, done1, done]));
  }

  const wave1WireBytes = shardBytes.reduce((sum, b) => sum + b.byteLength, 0);

  const metaObj = {
    workspaceRoot,
    dirs: ["src", "assets"],
    skippedLargeFiles: [],
    totalFiles: 9,
    totalBytes: 5000,
    revision: 1,
    waveCounts: [1, 6, 1, 1],
    waveBytes: [16, 4000, 500, 484],
    wave1WireBytes,
    wave1Shards: 4,
    leafDirs: ["assets", "src"],
    prodLeafDirs: ["src"],
  };

  const w0Payload = Buffer.concat([
    await encodePackFrameAsync(
      LOCAL_MIRROR_PACK_FRAME_KIND.META,
      LOCAL_MIRROR_PACK_ENCODING.ZSTD,
      new TextEncoder().encode(JSON.stringify(metaObj)),
      { zstdLevel: 3 },
    ),
    await encodePackFrameAsync(
      LOCAL_MIRROR_PACK_FRAME_KIND.WAVE0,
      LOCAL_MIRROR_PACK_ENCODING.ZSTD,
      encodeDedupFileRecords([
        {
          relativePath: "package.json",
          sha256: sha256Hex(w0File),
          executable: false,
          bytes: w0File,
        },
      ]),
      { zstdLevel: 3 },
    ),
    encodePackFrame(
      LOCAL_MIRROR_PACK_FRAME_KIND.WAVE0_DONE,
      LOCAL_MIRROR_PACK_ENCODING.RAW,
      new Uint8Array(0),
    ),
    encodePackFrame(
      LOCAL_MIRROR_PACK_FRAME_KIND.DONE,
      LOCAL_MIRROR_PACK_ENCODING.RAW,
      new Uint8Array(0),
    ),
  ]);

  const w2File = new TextEncoder().encode("export const testSuite = true;\n");

  const w2Payload = Buffer.concat([
    await encodePackFrameAsync(
      LOCAL_MIRROR_PACK_FRAME_KIND.WAVE2,
      LOCAL_MIRROR_PACK_ENCODING.ZSTD,
      encodeDedupFileRecords([
        {
          relativePath: "src/shard-0.test.ts",
          sha256: sha256Hex(w2File),
          executable: false,
          bytes: w2File,
        },
      ]),
      { zstdLevel: 6, enableLdm: true },
    ),
    encodePackFrame(
      LOCAL_MIRROR_PACK_FRAME_KIND.WAVE2_DONE,
      LOCAL_MIRROR_PACK_ENCODING.RAW,
      new Uint8Array(0),
    ),
    encodePackFrame(
      LOCAL_MIRROR_PACK_FRAME_KIND.DONE,
      LOCAL_MIRROR_PACK_ENCODING.RAW,
      new Uint8Array(0),
    ),
  ]);

  const w3Png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);

  const w3Payload = Buffer.concat([
    await encodePackFrameAsync(
      LOCAL_MIRROR_PACK_FRAME_KIND.WAVE3,
      LOCAL_MIRROR_PACK_ENCODING.RAW,
      encodeDedupFileRecords([
        {
          relativePath: "assets/hero.png",
          sha256: sha256Hex(w3Png),
          executable: false,
          bytes: w3Png,
        },
      ]),
    ),
    encodePackFrame(
      LOCAL_MIRROR_PACK_FRAME_KIND.DONE,
      LOCAL_MIRROR_PACK_ENCODING.RAW,
      new Uint8Array(0),
    ),
  ]);

  return { w0Payload, shardBytes, w2Payload, w3Payload, w3Png };
}

describe("LocalMirrorPackHydrator", () => {
  it("hydrates Wave 0+1 over max 4 concurrent streams via staging + atomic rename, then streams Wave 2/3 in background with lazy lstat", async () => {
    const tmpRoot = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-hydrator-fast-"));

    try {
      const workspaceRoot = "/remote/repo";
      const localPath = NodePath.join(tmpRoot, "m", "env-1", "repo");
      const stagingDirPath = NodePath.join(tmpRoot, ".meta", "stage");
      const payloads = await buildShardedPackPayloads(workspaceRoot);
      const wave2Gate = createGate();

      let inFlight = 0;
      let maxInFlight = 0;
      const requestedWaves: string[] = [];

      const hydrator = createLocalMirrorPackHydrator({
        maxConcurrentStreamsPerEnv: 4,
        platform: "linux",
        nowMs: () => 100,
        authedFetch: async ({ path: reqPath }) => {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);

          try {
            const url = new URL(`http://127.0.0.1${reqPath}`);
            expect(url.pathname).toBe(LOCAL_MIRROR_PACK_ROUTE);
            const wave = url.searchParams.get("wave") ?? "all";
            const shard = url.searchParams.get("shard");
            requestedWaves.push(shard !== null ? `${wave}:${shard}` : wave);

            if (wave === "0") {
              return makeStreamResponse([
                payloads.w0Payload.subarray(0, 23),
                payloads.w0Payload.subarray(23),
              ]);
            }

            if (wave === "1" && shard !== null) {
              const buf = payloads.shardBytes[Number(shard)]!;

              return makeStreamResponse([buf.subarray(0, 31), buf.subarray(31)]);
            }

            if (wave === "2") {
              await wave2Gate.promise;

              return makeStreamResponse([payloads.w2Payload]);
            }

            return makeStreamResponse([payloads.w3Payload]);
          } finally {
            inFlight -= 1;
          }
        },
      });

      const ancestor = new Map<string, LocalMirrorEntrySnapshot>();
      let backgroundDone = false;

      const result = await hydrator.hydrateWorkspace({
        openSessionId: "sess-fast",
        environmentId: EnvironmentId.make("env-1"),
        workspaceRoot,
        localPath,
        stagingDirPath,
        ancestor,
        target: { editor: "cursor" },
        onBackgroundComplete: () => {
          backgroundDone = true;
        },
      });

      expect(result.ok).toBe(true);

      if (result.ok) {
        expect(result.launchWave).toBe(1);
        expect(result.backgroundSyncing).toBe(true);
      }

      expect(maxInFlight).toBeLessThanOrEqual(4);
      expect(requestedWaves).toContain("0");
      expect(requestedWaves).toContain("1:0");
      expect(requestedWaves).toContain("1:1");
      expect(requestedWaves).toContain("1:2");
      expect(requestedWaves).toContain("1:3");

      // Wave 0 + Wave 1 (including deduplicated paths) are already materialized via atomic root rename!
      expect(await NodeFSP.readFile(NodePath.join(localPath, "package.json"), "utf8")).toBe(
        '{"name":"demo"}\n',
      );
      expect(await NodeFSP.readFile(NodePath.join(localPath, "src", "dup-a.ts"), "utf8")).toContain(
        "export const shared = 42;",
      );
      expect(await NodeFSP.readFile(NodePath.join(localPath, "src", "dup-b.ts"), "utf8")).toContain(
        "export const shared = 42;",
      );
      expect(backgroundDone).toBe(false);

      // Unblock background Wave 2 & Wave 3
      wave2Gate.resolve();
      await hydrator.awaitBackgroundWork();

      expect(backgroundDone).toBe(true);
      expect(
        await NodeFSP.readFile(NodePath.join(localPath, "src", "shard-0.test.ts"), "utf8"),
      ).toBe("export const testSuite = true;\n");
      expect(
        new Uint8Array(await NodeFSP.readFile(NodePath.join(localPath, "assets", "hero.png"))),
      ).toEqual(payloads.w3Png);

      // Lazy post-launch lstat populated real mtimeMs on cold-written entries
      const dupEntry = ancestor.get("src/dup-a.ts");
      expect(dupEntry?.kind === "file" && dupEntry.mtimeMs > 0).toBe(true);

      // No leftover .stage-* directories
      const stageEntries = await NodeFSP.readdir(stagingDirPath);
      expect(stageEntries.filter((e) => e.startsWith(".stage-"))).toEqual([]);
    } finally {
      await NodeFSP.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it("auto-launches lightweight editors at Wave 0 on slow WANs while heavy indexers show ETA + Open now override and Cancel", async () => {
    const tmpRoot = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-hydrator-gate-"));

    try {
      const workspaceRoot = "/remote/slow-repo";
      const stagingDirPath = NodePath.join(tmpRoot, ".meta", "stage");
      const payloads = await buildShardedPackPayloads(workspaceRoot);

      // Case 1: Lightweight editor (Emacs) auto-launches at Wave 0 on slow WAN (simulated elapsed clock -> ETA > 600ms)
      let clockMs = 0;
      const slowWave1Gate = createGate();

      const hydratorLight = createLocalMirrorPackHydrator({
        maxConcurrentStreamsPerEnv: 4,
        platform: "linux",
        nowMs: () => clockMs,
        authedFetch: async ({ path: reqPath }) => {
          const url = new URL(`http://127.0.0.1${reqPath}`);
          const wave = url.searchParams.get("wave") ?? "all";
          const shard = url.searchParams.get("shard");

          if (wave === "0") {
            // Simulate slow WAN: Wave 0 took 1500 ms for small payload -> estimated Wave 1 ETA >> 600 ms
            clockMs += 1500;

            return makeStreamResponse([payloads.w0Payload]);
          }

          if (wave === "1" && shard !== null) {
            await slowWave1Gate.promise;

            return makeStreamResponse([payloads.shardBytes[Number(shard)]!]);
          }

          if (wave === "2") return makeStreamResponse([payloads.w2Payload]);

          return makeStreamResponse([payloads.w3Payload]);
        },
      });

      const lightLocalPath = NodePath.join(tmpRoot, "m", "env-1", "light");
      const lightAncestor = new Map<string, LocalMirrorEntrySnapshot>();

      const lightResult = await hydratorLight.hydrateWorkspace({
        openSessionId: "sess-light",
        environmentId: EnvironmentId.make("env-1"),
        workspaceRoot,
        localPath: lightLocalPath,
        stagingDirPath,
        ancestor: lightAncestor,
        target: { editor: "Emacs", isCustomTerminalProfile: true },
      });

      expect(lightResult.ok).toBe(true);

      if (lightResult.ok) {
        expect(lightResult.launchWave).toBe(0);
        expect(lightResult.backgroundSyncing).toBe(true);
      }

      // Wave 0 already on disk before Wave 1 finishes
      expect(await NodeFSP.readFile(NodePath.join(lightLocalPath, "package.json"), "utf8")).toBe(
        '{"name":"demo"}\n',
      );

      slowWave1Gate.resolve();
      await hydratorLight.awaitBackgroundWork();

      expect(
        await NodeFSP.readFile(NodePath.join(lightLocalPath, "src", "shard-3.ts"), "utf8"),
      ).toContain("export const shard3");

      // Case 2: Heavy indexer (Cursor) holds on slow WAN with progress UI, released via "Open now" override
      let heavyClock = 0;
      const heavyWave1Gate = createGate();
      const progressEvents: DesktopLocalMirrorOpenProgress[] = [];
      const heavyLocalPath = NodePath.join(tmpRoot, "m", "env-1", "heavy");
      const heavyAncestor = new Map<string, LocalMirrorEntrySnapshot>();
      const sawProgressUi = createGate();

      const hydratorHeavyWithSignal = createLocalMirrorPackHydrator({
        maxConcurrentStreamsPerEnv: 4,
        platform: "linux",
        nowMs: () => heavyClock,
        onOpenProgress: (progress) => {
          progressEvents.push(progress);

          if (progress.showProgressUi && progress.canOpenNow) {
            sawProgressUi.resolve();
          }
        },
        authedFetch: async ({ path: reqPath }) => {
          const url = new URL(`http://127.0.0.1${reqPath}`);
          const wave = url.searchParams.get("wave") ?? "all";
          const shard = url.searchParams.get("shard");

          if (wave === "0") {
            heavyClock += 1500;

            return makeStreamResponse([payloads.w0Payload]);
          }

          if (wave === "1" && shard !== null) {
            await heavyWave1Gate.promise;

            return makeStreamResponse([payloads.shardBytes[Number(shard)]!]);
          }

          if (wave === "2") return makeStreamResponse([payloads.w2Payload]);

          return makeStreamResponse([payloads.w3Payload]);
        },
      });

      const openPromise = hydratorHeavyWithSignal.hydrateWorkspace({
        openSessionId: "sess-heavy-open-now",
        environmentId: EnvironmentId.make("env-1"),
        workspaceRoot,
        localPath: heavyLocalPath,
        stagingDirPath,
        ancestor: heavyAncestor,
        target: { editor: "cursor" },
      });

      await sawProgressUi.promise;
      expect(progressEvents.some((p) => p.showProgressUi && p.isSlowWan && p.canOpenNow)).toBe(
        true,
      );

      // User clicks "Open now"
      hydratorHeavyWithSignal.openNow("sess-heavy-open-now");

      const heavyResult = await openPromise;
      expect(heavyResult.ok).toBe(true);

      if (heavyResult.ok) {
        expect(heavyResult.launchWave).toBe(0);
      }

      heavyWave1Gate.resolve();
      await hydratorHeavyWithSignal.awaitBackgroundWork();

      // Case 3: Heavy indexer cancelled aborts streams and removes staging dir
      let cancelClock = 0;
      const sawCancelableProgress = createGate();
      const wave1Started = createGate();
      let abortedCount = 0;

      const hydratorCancel = createLocalMirrorPackHydrator({
        maxConcurrentStreamsPerEnv: 4,
        platform: "linux",
        nowMs: () => cancelClock,
        onOpenProgress: (progress) => {
          if (progress.showProgressUi && progress.canOpenNow) {
            sawCancelableProgress.resolve();
          }
        },
        authedFetch: async ({ path: reqPath, signal }) => {
          const url = new URL(`http://127.0.0.1${reqPath}`);
          const wave = url.searchParams.get("wave") ?? "all";

          if (wave === "0") {
            cancelClock += 1500;

            return makeStreamResponse([payloads.w0Payload]);
          }

          wave1Started.resolve();

          return await new Promise<Response>((_resolve, reject) => {
            signal?.addEventListener("abort", () => {
              abortedCount += 1;
              reject(new DOMException("Aborted", "AbortError"));
            });
          });
        },
      });

      const cancelLocalPath = NodePath.join(tmpRoot, "m", "env-1", "cancelled");

      const cancelPromise = hydratorCancel.hydrateWorkspace({
        openSessionId: "sess-cancel",
        environmentId: EnvironmentId.make("env-1"),
        workspaceRoot,
        localPath: cancelLocalPath,
        stagingDirPath,
        ancestor: new Map(),
        target: { editor: "zed" },
      });

      await Promise.all([sawCancelableProgress.promise, wave1Started.promise]);
      hydratorCancel.cancel("sess-cancel");

      const cancelResult = await cancelPromise;
      expect(cancelResult.ok).toBe(false);

      if (!cancelResult.ok) {
        expect(cancelResult.code).toBe("cancelled");
      }

      expect(abortedCount).toBeGreaterThan(0);

      const stageLeftovers = await NodeFSP.readdir(stagingDirPath);
      expect(stageLeftovers.filter((e) => e.startsWith(".stage-"))).toEqual([]);
    } finally {
      await NodeFSP.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it("preempts background Wave 2/3 streams with high-priority single-file fetch when an asset is requested early", async () => {
    const tmpRoot = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-hydrator-preempt-"));

    try {
      const workspaceRoot = "/remote/preempt-repo";
      const localPath = NodePath.join(tmpRoot, "m", "env-1", "repo");
      const stagingDirPath = NodePath.join(tmpRoot, ".meta", "stage");
      const payloads = await buildShardedPackPayloads(workspaceRoot);
      const wave2Gate = createGate();
      const wave2Started = createGate();
      const order: string[] = [];

      const hydrator = createLocalMirrorPackHydrator({
        maxConcurrentStreamsPerEnv: 1,
        platform: "linux",
        nowMs: () => 50,
        authedFetch: async ({ path: reqPath }) => {
          const url = new URL(`http://127.0.0.1${reqPath}`);
          const wave = url.searchParams.get("wave") ?? "all";
          const shard = url.searchParams.get("shard");

          if (wave === "0") return makeStreamResponse([payloads.w0Payload]);

          if (wave === "1" && shard !== null) {
            return makeStreamResponse([payloads.shardBytes[Number(shard)]!]);
          }

          if (wave === "2") {
            order.push("wave2-start");
            wave2Started.resolve();
            await wave2Gate.promise;
            order.push("wave2-end");

            return makeStreamResponse([payloads.w2Payload]);
          }

          order.push("wave3-start");

          return makeStreamResponse([payloads.w3Payload]);
        },
      });

      const ancestor = new Map<string, LocalMirrorEntrySnapshot>();

      const result = await hydrator.hydrateWorkspace({
        openSessionId: "sess-preempt",
        environmentId: EnvironmentId.make("env-1"),
        workspaceRoot,
        localPath,
        stagingDirPath,
        ancestor,
        target: { editor: "cursor" },
      });

      expect(result.ok).toBe(true);
      await wave2Started.promise;

      // Request Wave 3 asset while Wave 2 holds the single slot and Wave 3 is waiting behind it.
      const preemptedBytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 9, 9, 9, 9]);

      const preemptPromise = hydrator.runPriorityFetch(
        EnvironmentId.make("env-1"),
        workspaceRoot,
        "assets/hero.png",
        async () => {
          order.push("preempt-hero.png");
          await NodeFSP.mkdir(NodePath.join(localPath, "assets"), { recursive: true });
          await NodeFSP.writeFile(NodePath.join(localPath, "assets", "hero.png"), preemptedBytes);

          return preemptedBytes;
        },
      );

      // Release Wave 2: the high-priority preemption MUST run BEFORE Wave 3!
      wave2Gate.resolve();
      await preemptPromise;
      await hydrator.awaitBackgroundWork();

      expect(order.indexOf("preempt-hero.png")).toBeLessThan(order.indexOf("wave3-start"));
      // Background Wave 3 must NOT clobber the preempted file!
      expect(
        new Uint8Array(await NodeFSP.readFile(NodePath.join(localPath, "assets", "hero.png"))),
      ).toEqual(preemptedBytes);
    } finally {
      await NodeFSP.rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
