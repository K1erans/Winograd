// oxlint-disable effecttsgo/node-builtin-import -- Tests LocalMirrorPackCache against real temporary workspaces on disk.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as Pack from "@t3tools/shared/localMirrorPack";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as PackCache from "./LocalMirrorPackCache.ts";
import * as Fence from "./LocalMirrorWorkspaceFence.ts";
import * as WatchSvc from "./WorkspaceWatchService.ts";
import * as H from "./testHarness.ts";

const E = Pack.LOCAL_MIRROR_PACK_ENCODING;
const K = Pack.LOCAL_MIRROR_PACK_FRAME_KIND;

const decRecs = (f: Pack.LocalMirrorPackFrame) =>
  Pack.decodeDedupFileRecords(Pack.decodePackFramePayload(f.encoding, f.payload));

const mkFiles = (n: number, pfx: string, body: (i: number) => string) =>
  Object.fromEntries(Array.from({ length: n }, (_, i) => [`${pfx}-${i}.ts`, body(i)]));

const runColdWarmShards = (root: string, outside: string) => {
  const stateBase = NodePath.join(root, ".t3-state");

  return Effect.gen(function* () {
    const cfg = yield* ServerConfig.ServerConfig;
    const cache = yield* PackCache.LocalMirrorPackCache;
    yield* H.wf(root, {
      "package.json": '{"name":"demo"}\n',
      "src/nested/dup-a.ts": "export const same = 123;\n",
      "src/nested/dup-b.ts": "export const same = 123;\n",
      "src/mod-0.test.ts": "export const t = true;\n",
      "assets/icon.png": Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]),
      "assets/scene.glb": H.encUtf8("glTF-vertex-".repeat(80)),
      ...mkFiles(8, "src/mod", (i) => `export const m${i} = "${"x".repeat(120)}";\n`),
    });
    yield* H.wf(cfg.secretsDir, { "tok.key": "SECRET" });
    yield* H.wf(outside, { "ext.txt": "OUTSIDE" });

    if (symlinksSupported)
      yield* Effect.promise(async () => {
        await NodeFSP.symlink("../..", NodePath.join(root, "src/nested/up"));
        await NodeFSP.symlink(
          `up/../${NodePath.basename(outside)}/ext.txt`,
          NodePath.join(root, "src/nested/chain.txt"),
        );
      });

    const pull = (
      o: Omit<PackCache.LocalMirrorPackStreamInput, "workspaceRoot" | "encoding"> & {
        readonly encoding?: "zstd" | "gzip";
      },
    ) =>
      cache
        .streamPack({ workspaceRoot: root, encoding: o.encoding ?? "zstd", ...o })
        .pipe(
          Effect.flatMap((res) =>
            H.collectPackFrames(res.stream).pipe(Effect.map((frames) => ({ res, frames }))),
          ),
        );

    const { res: cold0, frames: cf } = yield* pull({
      wave: "1",
      shard: 0,
      shards: 4,
      includeWave0: true,
    });

    const cm = H.decMeta(cf[0]!);
    expect([
      cold0.cacheStatus,
      cf[0]?.kind,
      cf.at(-1)?.kind,
      cf.some((f) => f.kind === K.WAVE0_DONE),
      cf.some((f) => f.kind === K.WAVE1_DONE),
      cm.dirs.some((d) => d.includes("secrets")),
      [...H.unpackPackFiles(cf, [K.WAVE0, K.WAVE1]).keys()].some((p) => p.includes("tok.key")),
    ]).toEqual(["cold", K.META, K.DONE, true, true, false, false]);

    if (symlinksSupported)
      expect([
        Boolean(cm.symlinks?.some((s) => s.relativePath === "src/nested/chain.txt")),
        Boolean(cm.skippedSymlinks?.some((s) => s.relativePath === "src/nested/chain.txt")),
      ]).toEqual([false, true]);

    const cold0W1 = [...H.unpackPackFiles(cf, [K.WAVE1]).keys()].sort();
    yield* cache.awaitPendingRebuilds();
    const st = yield* cache.getCacheStats(root);

    const { res: warm0, frames: wf0 } = yield* pull({
      wave: "1",
      shard: 0,
      shards: 4,
      expectedRevision: cold0.revision,
    });

    expect([
      st?.isWarm,
      st?.waveCounts,
      warm0.cacheStatus,
      [...H.unpackPackFiles(wf0, [K.WAVE1]).keys()].sort(),
    ]).toEqual([true, [1, 10, 1, 2], "warm", cold0W1]);
    expect(
      yield* H.flipTag(
        cache.streamPack({
          workspaceRoot: root,
          encoding: "zstd",
          wave: "1",
          shard: 0,
          shards: 4,
          expectedRevision: st!.revision + 99,
        }),
      ),
    ).toBe("LocalMirrorPackRevisionMismatchError");

    const allW1: string[] = [];

    for (let s = 0; s < 4; s++)
      allW1.push(
        ...H.unpackPackFiles((yield* pull({ wave: "1", shard: s, shards: 4 })).frames, [
          K.WAVE1,
        ]).keys(),
      );

    const s1 = (yield* pull({ wave: "1", shard: 0, shards: 1 })).frames
      .filter((f) => f.kind === K.WAVE1)
      .flatMap(decRecs);

    const w3 = (yield* pull({ wave: "3" })).frames.filter((f) => f.kind === K.WAVE3);

    const encOf = (rel: string) =>
      w3.find((f) => decRecs(f).some((r) => r.paths.includes(rel)))?.encoding;

    const gzCold = yield* pull({ encoding: "gzip", wave: "all" });
    yield* cache.awaitPendingRebuilds();
    expect([
      new Set(allW1).size,
      allW1.length,
      s1.some(
        (r) => r.paths.includes("src/nested/dup-a.ts") && r.paths.includes("src/nested/dup-b.ts"),
      ),
      encOf("assets/icon.png"),
      encOf("assets/scene.glb"),
      gzCold.res.cacheStatus,
      (yield* pull({ encoding: "gzip", wave: "0" })).res.cacheStatus,
    ]).toEqual([10, 10, true, E.RAW, E.ZSTD, "cold", "warm"]);
  }).pipe(Effect.provide(H.makeMirrorServicesLayer([root], { configBaseDir: stateBase })));
};

const runDirtyAndRebuild = (root: string) =>
  Effect.gen(function* () {
    yield* H.wf(
      root,
      mkFiles(40, "src/f", (i) => `export const v${i} = 1;\n`),
    );
    const cache = yield* PackCache.LocalMirrorPackCache;

    const pull = (o: Omit<PackCache.LocalMirrorPackStreamInput, "workspaceRoot" | "encoding">) =>
      cache
        .streamPack({ workspaceRoot: root, encoding: "zstd", maxBulkFileBytes: 1024, ...o })
        .pipe(Effect.flatMap((r) => H.collectPackFrames(r.stream)));

    const init = yield* cache.warmWorkspace({ workspaceRoot: root, maxBulkFileBytes: 1024 });
    expect([
      init.isWarm,
      init.revision,
      (yield* cache.getWarmPackMeta(root, { maxBulkFileBytes: 1024 })) !== null,
      yield* cache.getWarmPackMeta(root, { maxBulkFileBytes: 512 }),
    ]).toEqual([true, 0, true, null]);

    const rel = "src/f-0.ts";
    yield* H.wf(root, { [rel]: "export const v0 = 999;\n" });
    yield* cache.markDirty({ workspaceRoot: root, paths: [rel], kind: "modified" });
    yield* cache.awaitPendingRebuilds();

    const sf = yield* pull({
      wave: "1",
      shard: Pack.shardIndexForLocalMirrorPath(rel, 4),
      shards: 4,
    });

    expect([
      yield* cache.getWarmPackMeta(root, { maxBulkFileBytes: 1024 }),
      H.decMeta((yield* pull({ wave: "0" }))[0]!).suppressedBasePaths,
      H.decUtf8(H.unpackPackFiles(sf, [K.OVERLAY]).get(rel)),
    ]).toEqual([null, [rel], "export const v0 = 999;\n"]);

    yield* H.wf(root, { "src/f-1.ts": Buffer.alloc(2048, 0x41) });
    yield* cache.markDirty({ workspaceRoot: root, paths: ["src/f-1.ts"], kind: "modified" });
    const bf = yield* pull({ wave: "0" });
    const delF = bf.find((f) => f.kind === K.OVERLAY_DELETES)!;
    yield* H.wf(root, { "src/f-2.ts": "export const v2 = 42;\n" });
    yield* cache.markDirty({ workspaceRoot: root, paths: ["src/f-2.ts"], kind: "modified" });
    const rev0 = (yield* cache.getCacheStats(root))!.revision;
    yield* cache.awaitPendingRebuilds();
    const after = yield* cache.getCacheStats(root);
    expect([
      H.decMeta(bf[0]!).skippedLargeFiles.some((s) => s.relativePath === "src/f-1.ts"),
      JSON.parse(H.decUtf8(Pack.decodePackFramePayload(delF.encoding, delF.payload))).includes(
        "src/f-1.ts",
      ),
      after?.rebuildCount,
      after?.dirtyCount,
      after!.revision > rev0,
    ]).toEqual([true, true, 2, 0, true]);
  }).pipe(
    Effect.provide(
      H.makeMirrorServicesLayer([root], { packCacheOptions: { safetyValveMaxFiles: 100 } }),
    ),
  );

const runValveAndWatch = (root: string) => {
  const manual = H.createManualWatcher();
  let sawPathsOnly = false;
  let count = 0;
  const done = Deferred.makeUnsafe<void>();

  const base = H.makeMirrorServicesLayer([root], {
    watcher: manual.watcher,
    packCacheOptions: { safetyValveMaxFiles: 5 },
  });

  const wrapped = Layer.effect(
    WatchSvc.WorkspaceWatchService,
    Effect.map(WatchSvc.WorkspaceWatchService, (inner) =>
      WatchSvc.WorkspaceWatchService.of({
        watch: (input) => {
          if (input.pathsOnly) sawPathsOnly = true;

          return inner
            .watch(input)
            .pipe(
              Effect.map((s) =>
                Stream.tap(s, () =>
                  Effect.sync(() => void (++count >= 2 && Deferred.doneUnsafe(done, Exit.void))),
                ),
              ),
            );
        },
      }),
    ),
  ).pipe(Layer.provide(base));

  return Effect.gen(function* () {
    yield* H.wf(
      root,
      mkFiles(6, "src/f", (i) => `export const x = ${i};\n`),
    );
    const cache = yield* PackCache.LocalMirrorPackCache;
    expect(
      yield* H.flipTag(cache.streamPack({ workspaceRoot: root, encoding: "zstd", wave: "all" })),
    ).toBe("LocalMirrorPackTooLargeError");
    yield* cache.warmWorkspace({ workspaceRoot: root, allowOverSafetyValve: true });
    expect(sawPathsOnly).toBe(true);
    yield* H.wf(root, {
      "src/f-0.ts": "export const x = 99;\n",
      "src/f-1.ts": "export const x = 88;\n",
    });
    manual.emit(NodePath.join(root, "src"), { kind: "change", fileName: "f-0.ts" });
    manual.emit(NodePath.join(root, "src"), { kind: "change", fileName: "f-1.ts" });
    yield* Deferred.await(done);

    const res = yield* cache.streamPack({
      workspaceRoot: root,
      encoding: "zstd",
      wave: "all",
      allowOverSafetyValve: true,
    });

    expect(
      H.decUtf8(
        H.unpackPackFiles(yield* H.collectPackFrames(res.stream), [K.OVERLAY]).get("src/f-0.ts"),
      ),
    ).toBe("export const x = 99;\n");
  }).pipe(
    Effect.provide(
      PackCache.layer({ safetyValveMaxFiles: 5 }).pipe(
        Layer.provide(Layer.mergeAll(base, wrapped)),
      ),
    ),
  );
};

const runStaleScan = (root: string) => {
  let gate: {
    readonly entered: Deferred.Deferred<void>;
    readonly release: Deferred.Deferred<void>;
  } | null = null;

  const opts = { dirtyRebuildThresholdFiles: 0 };
  const base = H.makeMirrorServicesLayer([root], { packCacheOptions: opts });

  // Parks one scan after it has listed the root but before it walks `gate/`.
  const gatedFence = Layer.effect(
    Fence.LocalMirrorWorkspaceFence,
    Effect.map(Fence.LocalMirrorWorkspaceFence, (inner) =>
      Fence.LocalMirrorWorkspaceFence.of({
        ...inner,
        isServerInternalPath: (abs) =>
          Effect.suspend(() => {
            const g = gate;

            if (!g || NodePath.basename(abs) !== "gate") return inner.isServerInternalPath(abs);
            gate = null;

            return Deferred.succeed(g.entered, undefined).pipe(
              Effect.andThen(Deferred.await(g.release)),
              Effect.andThen(inner.isServerInternalPath(abs)),
            );
          }),
      }),
    ),
  ).pipe(Layer.provide(base));

  return Effect.gen(function* () {
    yield* H.wf(root, { "gate/a.ts": "export const a = 1;\n" });
    const cache = yield* PackCache.LocalMirrorPackCache;

    const parkedWarm = Effect.gen(function* () {
      const g = { entered: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() };
      gate = g;
      const fiber = yield* Effect.forkChild(cache.warmWorkspace({ workspaceRoot: root }));
      yield* Deferred.await(g.entered);

      return Deferred.succeed(g.release, undefined).pipe(Effect.andThen(Fiber.join(fiber)));
    });

    const edit = (rel: string) =>
      H.wf(root, { [rel]: `export const v = "${rel}";\n` }).pipe(
        Effect.andThen(cache.markDirty({ workspaceRoot: root, paths: [rel] })),
      );

    const files = Effect.flatMap(
      cache.streamPack({ workspaceRoot: root, encoding: "zstd", wave: "all" }),
      (r) =>
        Effect.map(H.collectPackFrames(r.stream), (f) =>
          H.unpackPackFiles(f, [K.WAVE0, K.WAVE1, K.WAVE2, K.WAVE3, K.OVERLAY]),
        ),
    );

    // The rebuild must not reuse a scan that listed the root before the edit.
    const finishWarm = yield* parkedWarm;
    yield* edit("joined.ts");
    yield* finishWarm;
    yield* cache.awaitPendingRebuilds();
    expect(H.decUtf8((yield* files).get("joined.ts"))).toBe('export const v = "joined.ts";\n');

    // A warm pack from an older scan must not commit over a newer rebuild.
    const finishOlder = yield* parkedWarm;
    yield* edit("newer.ts");
    yield* cache.awaitPendingRebuilds();
    yield* finishOlder;
    expect(H.decUtf8((yield* files).get("newer.ts"))).toBe('export const v = "newer.ts";\n');
  }).pipe(
    Effect.provide(PackCache.layer(opts).pipe(Layer.provide(Layer.mergeAll(base, gatedFence)))),
  );
};

describe("LocalMirrorPackCache", () => {
  it.live(
    "matches cold/warm Wave-1 shards (H1), cold includeWave0 (H2), raw .png vs zstd .glb, gzip warming (L2), and C1/M5 exclusions",
    () =>
      H.withTempDir("wino-pack-cache-", (root) =>
        H.withTempDir("wino-pack-outside-", (out) => runColdWarmShards(root, out)),
      ),
  );
  it.live(
    "emits suppressedBasePaths & sharded dirty overlay (H3), handles oversized dirty files (M3), nulls dirty warm meta (M4), and rebuilds >5% with monotonic revision (H4/L1)",
    () => H.withTempDir("wino-pack-dirty-", runDirtyAndRebuild),
  );
  it.live("enforces safety valve (H6) and invalidates via pathsOnly watch subscription (M10)", () =>
    H.withTempDir("wino-pack-sv-", runValveAndWatch),
  );
  it.live("rebuilds never reuse or commit over a scan older than their dirty snapshot", () =>
    H.withTempDir("wino-pack-stale-", runStaleScan),
  );
});
