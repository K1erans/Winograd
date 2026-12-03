// @effect-diagnostics nodeBuiltinImport:off -- Tests LocalMirrorPackCache against real temporary workspaces on disk.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as Pack from "@t3tools/shared/localMirrorPack";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as PackCache from "./LocalMirrorPackCache.ts";
import * as WatchSvc from "./WorkspaceWatchService.ts";
import * as H from "./testHarness.ts";

const E = Pack.LOCAL_MIRROR_PACK_ENCODING;
const K = Pack.LOCAL_MIRROR_PACK_FRAME_KIND;

const decMeta = (f: Pack.LocalMirrorPackFrame) =>
  H.decodePackMeta(new TextDecoder().decode(Pack.decodePackFramePayload(f.encoding, f.payload)));

describe("LocalMirrorPackCache", () => {
  it.live(
    "matches cold/warm Wave-1 shards (H1), cold includeWave0 (H2), raw .png vs zstd .glb, gzip warming (L2), and C1/M5 exclusions",
    () =>
      H.withTempDir("wino-pack-cache-", (root) =>
        H.withTempDir("wino-pack-outside-", (outside) => {
          const stateBase = NodePath.join(root, ".t3-state");

          return Effect.gen(function* () {
            const cfg = yield* ServerConfig.ServerConfig;
            yield* Effect.promise(async () => {
              await H.writeFiles(root, {
                "package.json": '{"name":"demo"}\n',
                "src/nested/dup-a.ts": "export const same = 123;\n",
                "src/nested/dup-b.ts": "export const same = 123;\n",
                "src/mod-0.test.ts": "export const t = true;\n",
                "assets/icon.png": Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]),
                "assets/scene.glb": new TextEncoder().encode("glTF-vertex-".repeat(80)),
                ...Object.fromEntries(
                  Array.from({ length: 8 }, (_, i) => [
                    `src/mod-${i}.ts`,
                    `export const m${i} = "${"x".repeat(120)}";\n`,
                  ]),
                ),
              });
              await H.writeFiles(cfg.secretsDir, { "tok.key": "SECRET" });
              await H.writeFiles(outside, { "ext.txt": "OUTSIDE" });

              if (symlinksSupported) {
                await NodeFSP.symlink("../..", NodePath.join(root, "src/nested/up"));
                await NodeFSP.symlink(
                  `up/../${NodePath.basename(outside)}/ext.txt`,
                  NodePath.join(root, "src/nested/chain.txt"),
                );
              }
            });
            const cache = yield* PackCache.LocalMirrorPackCache;

            const cold0 = yield* cache.streamPack({
              workspaceRoot: root,
              encoding: "zstd",
              wave: "1",
              shard: 0,
              shards: 4,
              includeWave0: true,
            });

            const cf = yield* H.collectPackFrames(cold0.stream);
            expect([
              cold0.cacheStatus,
              cf[0]?.kind,
              cf.at(-1)?.kind,
              cf.some((f) => f.kind === K.WAVE0_DONE),
              cf.some((f) => f.kind === K.WAVE1_DONE),
            ]).toEqual(["cold", K.META, K.DONE, true, true]);
            const cm = decMeta(cf[0]!);
            expect([
              cm.dirs.some((d) => d.includes("secrets")),
              [...H.unpackPackFiles(cf, [K.WAVE0, K.WAVE1]).keys()].some((p) =>
                p.includes("tok.key"),
              ),
            ]).toEqual([false, false]);

            if (symlinksSupported)
              expect([
                Boolean(cm.symlinks?.some((s) => s.relativePath === "src/nested/chain.txt")),
                Boolean(cm.skippedSymlinks?.some((s) => s.relativePath === "src/nested/chain.txt")),
              ]).toEqual([false, true]);

            const cold0W1 = [...H.unpackPackFiles(cf, [K.WAVE1]).keys()].sort();
            yield* cache.awaitPendingRebuilds();
            const st = yield* cache.getCacheStats(root);
            expect([st?.isWarm, st?.waveCounts]).toEqual([true, [1, 10, 1, 2]]);

            const warm0 = yield* cache.streamPack({
              workspaceRoot: root,
              encoding: "zstd",
              wave: "1",
              shard: 0,
              shards: 4,
              expectedRevision: st!.revision,
            });

            expect([
              warm0.cacheStatus,
              [
                ...H.unpackPackFiles(yield* H.collectPackFrames(warm0.stream), [K.WAVE1]).keys(),
              ].sort(),
            ]).toEqual(["warm", cold0W1]);
            expect(
              (yield* Effect.flip(
                cache.streamPack({
                  workspaceRoot: root,
                  encoding: "zstd",
                  wave: "1",
                  shard: 0,
                  shards: 4,
                  expectedRevision: st!.revision + 99,
                }),
              ))._tag,
            ).toBe("LocalMirrorPackRevisionMismatchError");

            const allW1: string[] = [];

            for (let s = 0; s < 4; s++)
              allW1.push(
                ...H.unpackPackFiles(
                  yield* H.collectPackFrames(
                    (yield* cache.streamPack({
                      workspaceRoot: root,
                      encoding: "zstd",
                      wave: "1",
                      shard: s,
                      shards: 4,
                    })).stream,
                  ),
                  [K.WAVE1],
                ).keys(),
              );
            expect([new Set(allW1).size, allW1.length]).toEqual([10, 10]);

            const s1 = (yield* H.collectPackFrames(
              (yield* cache.streamPack({
                workspaceRoot: root,
                encoding: "zstd",
                wave: "1",
                shard: 0,
                shards: 1,
              })).stream,
            ))
              .filter((f) => f.kind === K.WAVE1)
              .flatMap((f) =>
                Pack.decodeDedupFileRecords(Pack.decodePackFramePayload(f.encoding, f.payload)),
              );

            expect(
              s1.some(
                (r) =>
                  r.paths.includes("src/nested/dup-a.ts") &&
                  r.paths.includes("src/nested/dup-b.ts"),
              ),
            ).toBe(true);

            const w3 = (yield* H.collectPackFrames(
              (yield* cache.streamPack({ workspaceRoot: root, encoding: "zstd", wave: "3" }))
                .stream,
            )).filter((f) => f.kind === K.WAVE3);

            const encOf = (rel: string) =>
              w3.find((f) =>
                Pack.decodeDedupFileRecords(
                  Pack.decodePackFramePayload(f.encoding, f.payload),
                ).some((r) => r.paths.includes(rel)),
              )?.encoding;

            expect([encOf("assets/icon.png"), encOf("assets/scene.glb")]).toEqual([E.RAW, E.ZSTD]);

            const gzCold = yield* cache.streamPack({
              workspaceRoot: root,
              encoding: "gzip",
              wave: "all",
            });

            expect(gzCold.cacheStatus).toBe("cold");
            yield* H.collectPackFrames(gzCold.stream);
            yield* cache.awaitPendingRebuilds();
            expect(
              (yield* cache.streamPack({ workspaceRoot: root, encoding: "gzip", wave: "0" }))
                .cacheStatus,
            ).toBe("warm");
          }).pipe(Effect.provide(H.makeMirrorServicesLayer([root], { configBaseDir: stateBase })));
        }),
      ),
  );

  it.live(
    "emits suppressedBasePaths & sharded dirty overlay (H3), handles oversized dirty files (M3), nulls dirty warm meta (M4), and rebuilds >5% with monotonic revision (H4/L1)",
    () =>
      H.withTempDir("wino-pack-dirty-", (root) =>
        Effect.gen(function* () {
          yield* Effect.promise(() =>
            H.writeFiles(
              root,
              Object.fromEntries(
                Array.from({ length: 40 }, (_, i) => [
                  `src/f-${i}.ts`,
                  `export const v${i} = 1;\n`,
                ]),
              ),
            ),
          );
          const cache = yield* PackCache.LocalMirrorPackCache;
          const init = yield* cache.warmWorkspace({ workspaceRoot: root, maxBulkFileBytes: 1024 });
          expect([
            init.isWarm,
            init.revision,
            (yield* cache.getWarmPackMeta(root, { maxBulkFileBytes: 1024 })) !== null,
            yield* cache.getWarmPackMeta(root, { maxBulkFileBytes: 512 }),
          ]).toEqual([true, 1, true, null]);

          const rel = "src/f-0.ts";
          yield* Effect.promise(() =>
            NodeFSP.writeFile(NodePath.join(root, rel), "export const v0 = 999;\n"),
          );
          yield* cache.markDirty({ workspaceRoot: root, paths: [rel], kind: "modified" });
          yield* cache.awaitPendingRebuilds();
          expect(yield* cache.getWarmPackMeta(root, { maxBulkFileBytes: 1024 })).toBeNull();

          const w0 = yield* H.collectPackFrames(
            (yield* cache.streamPack({
              workspaceRoot: root,
              encoding: "zstd",
              wave: "0",
              maxBulkFileBytes: 1024,
            })).stream,
          );

          expect(decMeta(w0[0]!).suppressedBasePaths).toEqual([rel]);

          const sf = yield* H.collectPackFrames(
            (yield* cache.streamPack({
              workspaceRoot: root,
              encoding: "zstd",
              wave: "1",
              shard: Pack.shardIndexForLocalMirrorPath(rel, 4),
              shards: 4,
              maxBulkFileBytes: 1024,
            })).stream,
          );

          expect(new TextDecoder().decode(H.unpackPackFiles(sf, [K.OVERLAY]).get(rel))).toBe(
            "export const v0 = 999;\n",
          );

          yield* Effect.promise(() =>
            NodeFSP.writeFile(NodePath.join(root, "src/f-1.ts"), Buffer.alloc(2048, 0x41)),
          );
          yield* cache.markDirty({ workspaceRoot: root, paths: ["src/f-1.ts"], kind: "modified" });

          const bf = yield* H.collectPackFrames(
            (yield* cache.streamPack({
              workspaceRoot: root,
              encoding: "zstd",
              wave: "0",
              maxBulkFileBytes: 1024,
            })).stream,
          );

          expect(
            decMeta(bf[0]!).skippedLargeFiles.some((s) => s.relativePath === "src/f-1.ts"),
          ).toBe(true);
          const delF = bf.find((f) => f.kind === K.OVERLAY_DELETES)!;
          expect(
            JSON.parse(
              new TextDecoder().decode(Pack.decodePackFramePayload(delF.encoding, delF.payload)),
            ),
          ).toContain("src/f-1.ts");

          const rev0 = (yield* cache.getCacheStats(root))!.revision;
          yield* Effect.promise(() =>
            NodeFSP.writeFile(NodePath.join(root, "src/f-2.ts"), "export const v2 = 42;\n"),
          );
          yield* cache.markDirty({ workspaceRoot: root, paths: ["src/f-2.ts"], kind: "modified" });
          yield* cache.awaitPendingRebuilds();
          const after = yield* cache.getCacheStats(root);
          expect([after?.rebuildCount, after?.dirtyCount, after!.revision > rev0]).toEqual([
            2,
            0,
            true,
          ]);
        }).pipe(
          Effect.provide(
            H.makeMirrorServicesLayer([root], { packCacheOptions: { safetyValveMaxFiles: 100 } }),
          ),
        ),
      ),
  );

  it.live("enforces safety valve (H6) and invalidates via pathsOnly watch subscription (M10)", () =>
    H.withTempDir("wino-pack-sv-", (root) => {
      const manual = H.createManualWatcher();
      let sawPathsOnly = false;
      const done = Deferred.makeUnsafe<void>();
      let count = 0;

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

              return inner.watch(input).pipe(
                Effect.map((s) =>
                  Stream.tap(s, () =>
                    Effect.sync(() => {
                      if (++count >= 2) Deferred.doneUnsafe(done, Exit.void);
                    }),
                  ),
                ),
              );
            },
          }),
        ),
      ).pipe(Layer.provide(base));

      return Effect.gen(function* () {
        yield* Effect.promise(() =>
          H.writeFiles(
            root,
            Object.fromEntries(
              Array.from({ length: 6 }, (_, i) => [`src/f-${i}.ts`, `export const x = ${i};\n`]),
            ),
          ),
        );
        const cache = yield* PackCache.LocalMirrorPackCache;
        expect(
          (yield* Effect.flip(
            cache.streamPack({ workspaceRoot: root, encoding: "zstd", wave: "all" }),
          ))._tag,
        ).toBe("LocalMirrorPackTooLargeError");
        yield* cache.warmWorkspace({ workspaceRoot: root, allowOverSafetyValve: true });
        expect(sawPathsOnly).toBe(true);
        yield* Effect.promise(() =>
          H.writeFiles(root, {
            "src/f-0.ts": "export const x = 99;\n",
            "src/f-1.ts": "export const x = 88;\n",
          }),
        );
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
          new TextDecoder().decode(
            H.unpackPackFiles(yield* H.collectPackFrames(res.stream), [K.OVERLAY]).get(
              "src/f-0.ts",
            ),
          ),
        ).toBe("export const x = 99;\n");
      }).pipe(
        Effect.provide(
          PackCache.layer({ safetyValveMaxFiles: 5 }).pipe(
            Layer.provide(Layer.mergeAll(base, wrapped)),
          ),
        ),
      );
    }),
  );
});
