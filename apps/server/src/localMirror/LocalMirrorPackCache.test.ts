// @effect-diagnostics nodeBuiltinImport:off -- Tests LocalMirrorPackCache against real temporary workspaces on disk.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as PlatformNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { LocalMirrorPackMetaSchema } from "@t3tools/contracts";
import {
  createPackFrameDecoder,
  decodeDedupFileRecords,
  decodePackFramePayload,
  LOCAL_MIRROR_PACK_ENCODING,
  LOCAL_MIRROR_PACK_FRAME_KIND,
} from "@t3tools/shared/localMirrorPack";
import type { WorkspaceWatchEvent, WorkspaceWatcher } from "@t3tools/shared/localMirrorWatcher";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerInternalPaths from "../auth/serverInternalPaths.ts";
import * as ServerConfig from "../config.ts";
import * as KnownWorkspaces from "../workspace/KnownWorkspaces.ts";
import * as LocalMirrorPackCache from "./LocalMirrorPackCache.ts";
import * as LocalMirrorWorkspaceFence from "./LocalMirrorWorkspaceFence.ts";
import * as WorkspaceWatchService from "./WorkspaceWatchService.ts";

const decodePackMeta = Schema.decodeUnknownSync(Schema.fromJsonString(LocalMirrorPackMetaSchema));

function makePackCacheTestLayer(
  allowedRoot: string,
  options?: LocalMirrorPackCache.LocalMirrorPackCacheOptions,
) {
  const knownWorkspacesLayer = Layer.succeed(
    KnownWorkspaces.KnownWorkspaces,
    KnownWorkspaces.KnownWorkspaces.of({
      contains: (candidate) =>
        Effect.sync(() => {
          const resolvedAllowed = NodePath.resolve(allowedRoot);
          const resolvedCandidate = NodePath.resolve(candidate);

          return (
            resolvedCandidate === resolvedAllowed ||
            resolvedCandidate.startsWith(`${resolvedAllowed}${NodePath.sep}`)
          );
        }),
      assertContains: (candidate) =>
        Effect.gen(function* () {
          const resolvedAllowed = NodePath.resolve(allowedRoot);
          const resolvedCandidate = NodePath.resolve(candidate);

          if (
            resolvedCandidate !== resolvedAllowed &&
            !resolvedCandidate.startsWith(`${resolvedAllowed}${NodePath.sep}`)
          ) {
            return yield* new KnownWorkspaces.UnknownWorkspaceError({ cwd: candidate });
          }

          return resolvedCandidate;
        }),
    }),
  );

  const baseLayer = Layer.mergeAll(
    NodeServices.layer,
    ServerConfig.layerTest(allowedRoot, { prefix: "wino-pack-cache-test-" }).pipe(
      Layer.provide(NodeServices.layer),
    ),
    knownWorkspacesLayer,
  );

  const fenceLayer = LocalMirrorWorkspaceFence.layer.pipe(
    Layer.provide(
      Layer.mergeAll(baseLayer, ServerInternalPaths.layer.pipe(Layer.provide(baseLayer))),
    ),
  );

  return LocalMirrorPackCache.layer(options).pipe(
    Layer.provide(Layer.mergeAll(baseLayer, fenceLayer)),
  );
}

function collectFrames(
  stream: Stream.Stream<Uint8Array, LocalMirrorPackCache.LocalMirrorPackCacheError>,
) {
  return Stream.runCollect(stream).pipe(
    Effect.map((chunks) => {
      const decoder = createPackFrameDecoder();
      const frames = [];

      for (const chunk of chunks) {
        frames.push(...decoder.push(chunk));
      }

      expect(decoder.pendingBytes()).toBe(0);

      return frames;
    }),
  );
}

describe("LocalMirrorPackCache", () => {
  it.live(
    "serves cold on-the-fly packs then promotes to warm 4-shard Zstd packs with raw precompressed assets and compressed .glb",
    () =>
      Effect.gen(function* () {
        const workspace = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-pack-cache-")),
        );

        const realWorkspace = yield* Effect.promise(() => NodeFSP.realpath(workspace));

        yield* Effect.ensuring(
          Effect.gen(function* () {
            yield* Effect.promise(async () => {
              await NodeFSP.mkdir(NodePath.join(realWorkspace, "src", "nested"), {
                recursive: true,
              });
              await NodeFSP.mkdir(NodePath.join(realWorkspace, "assets"), { recursive: true });
              await NodeFSP.writeFile(
                NodePath.join(realWorkspace, "package.json"),
                '{"name":"demo"}\n',
              );

              for (let i = 0; i < 8; i++) {
                await NodeFSP.writeFile(
                  NodePath.join(realWorkspace, "src", `mod-${i}.ts`),
                  `export const mod${i} = "${"x".repeat(200)}";\n`,
                );
              }

              // Duplicate content for sha256 wire dedup
              await NodeFSP.writeFile(
                NodePath.join(realWorkspace, "src", "nested", "dup-a.ts"),
                "export const same = 123;\n",
              );
              await NodeFSP.writeFile(
                NodePath.join(realWorkspace, "src", "nested", "dup-b.ts"),
                "export const same = 123;\n",
              );

              // Wave 2 test file
              await NodeFSP.writeFile(
                NodePath.join(realWorkspace, "src", "mod-0.test.ts"),
                "export const testCase = true;\n",
              );

              // Wave 3 precompressed (.png -> enc=0 RAW) vs compressible binary (.glb -> enc=1 ZSTD)
              await NodeFSP.writeFile(
                NodePath.join(realWorkspace, "assets", "icon.png"),
                Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4, 5, 6, 7, 8]),
              );
              await NodeFSP.writeFile(
                NodePath.join(realWorkspace, "assets", "scene.glb"),
                new TextEncoder().encode("glTF-mesh-vertex-data-".repeat(80)),
              );
            });

            const cache = yield* LocalMirrorPackCache.LocalMirrorPackCache;

            // First cold request streams immediately as cold and kicks off async warm build.
            const coldRes = yield* cache.streamPack({
              workspaceRoot: realWorkspace,
              encoding: "zstd",
              wave: "0",
            });

            expect(coldRes.cacheStatus).toBe("cold");
            const coldFrames = yield* collectFrames(coldRes.stream);
            expect(coldFrames[0]?.kind).toBe(LOCAL_MIRROR_PACK_FRAME_KIND.META);
            expect(coldFrames.some((f) => f.kind === LOCAL_MIRROR_PACK_FRAME_KIND.WAVE0_DONE)).toBe(
              true,
            );

            // Drain background warm build cleanly (no sleeps).
            yield* cache.awaitPendingRebuilds();

            const stats = yield* cache.getCacheStats(realWorkspace);
            expect(stats?.isWarm).toBe(true);
            expect(stats?.wave1Shards).toBe(4);
            expect(stats?.waveCounts).toEqual([1, 10, 1, 2]);

            // Subsequent Wave 1 sharded fetches hit the warm cache across all 4 shards.
            const collectedWave1Paths: string[] = [];
            let sawDedupPair = false;

            for (let shard = 0; shard < 4; shard++) {
              const shardRes = yield* cache.streamPack({
                workspaceRoot: realWorkspace,
                encoding: "zstd",
                wave: "1",
                shard,
                shards: 4,
              });

              expect(shardRes.cacheStatus).toBe("warm");
              const frames = yield* collectFrames(shardRes.stream);

              for (const frame of frames) {
                if (frame.kind === LOCAL_MIRROR_PACK_FRAME_KIND.WAVE1) {
                  expect(frame.encoding).toBe(LOCAL_MIRROR_PACK_ENCODING.ZSTD);

                  const records = decodeDedupFileRecords(
                    decodePackFramePayload(frame.encoding, frame.payload),
                  );

                  for (const rec of records) {
                    collectedWave1Paths.push(...rec.paths);

                    if (
                      rec.paths.includes("src/nested/dup-a.ts") &&
                      rec.paths.includes("src/nested/dup-b.ts")
                    ) {
                      sawDedupPair = true;
                    }
                  }
                }
              }
            }

            expect(collectedWave1Paths).toHaveLength(10);
            expect(sawDedupPair).toBe(true);

            // Wave 3 sends .png raw (enc=0) and keeps .glb Zstd-compressed (enc=1).
            const wave3Res = yield* cache.streamPack({
              workspaceRoot: realWorkspace,
              encoding: "zstd",
              wave: "3",
            });

            expect(wave3Res.cacheStatus).toBe("warm");
            const wave3Frames = yield* collectFrames(wave3Res.stream);

            const wave3DataFrames = wave3Frames.filter(
              (f) => f.kind === LOCAL_MIRROR_PACK_FRAME_KIND.WAVE3,
            );

            const pngFrame = wave3DataFrames.find((frame) => {
              const recs = decodeDedupFileRecords(
                decodePackFramePayload(frame.encoding, frame.payload),
              );

              return recs.some((r) => r.paths.includes("assets/icon.png"));
            });

            const glbFrame = wave3DataFrames.find((frame) => {
              const recs = decodeDedupFileRecords(
                decodePackFramePayload(frame.encoding, frame.payload),
              );

              return recs.some((r) => r.paths.includes("assets/scene.glb"));
            });

            expect(pngFrame?.encoding).toBe(LOCAL_MIRROR_PACK_ENCODING.RAW);
            expect(glbFrame?.encoding).toBe(LOCAL_MIRROR_PACK_ENCODING.ZSTD);

            // Gzip fallback works cleanly.
            const gzipRes = yield* cache.streamPack({
              workspaceRoot: realWorkspace,
              encoding: "gzip",
              wave: "all",
            });

            const gzipFrames = yield* collectFrames(gzipRes.stream);

            const metaPayload = decodePackFramePayload(
              gzipFrames[0]!.encoding,
              gzipFrames[0]!.payload,
            );

            const meta = decodePackMeta(new TextDecoder().decode(metaPayload));
            expect(meta.leafDirs).toEqual(["assets", "src/nested"]);
            expect(
              gzipFrames.some(
                (f) =>
                  f.kind === LOCAL_MIRROR_PACK_FRAME_KIND.WAVE1 &&
                  f.encoding === LOCAL_MIRROR_PACK_ENCODING.GZIP,
              ),
            ).toBe(true);
          }).pipe(Effect.provide(makePackCacheTestLayer(realWorkspace))),
          Effect.promise(() => NodeFSP.rm(workspace, { recursive: true, force: true })),
        );
      }),
  );

  it.live(
    "invalidates single edits via dirty overlay without rebuilding base, and rebuilds asynchronously once dirty > 5%",
    () =>
      Effect.gen(function* () {
        const workspace = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-pack-dirty-")),
        );

        const realWorkspace = yield* Effect.promise(() => NodeFSP.realpath(workspace));

        yield* Effect.ensuring(
          Effect.gen(function* () {
            yield* Effect.promise(async () => {
              await NodeFSP.mkdir(NodePath.join(realWorkspace, "src"), { recursive: true });

              // 40 files so 1 edit = 2.5% (below 5% threshold), 3 edits = 7.5% (exceeds 5% threshold).
              for (let i = 0; i < 40; i++) {
                await NodeFSP.writeFile(
                  NodePath.join(realWorkspace, "src", `f-${i}.ts`),
                  `export const v${i} = 1;\n`,
                );
              }
            });

            const cache = yield* LocalMirrorPackCache.LocalMirrorPackCache;
            const initial = yield* cache.warmWorkspace({ workspaceRoot: realWorkspace });
            expect(initial.isWarm).toBe(true);
            expect(initial.rebuildCount).toBe(1);
            expect(initial.dirtyCount).toBe(0);

            // Modify 1 file (2.5% < 5%): should use dirty overlay WITHOUT rebuilding base pack.
            yield* Effect.promise(() =>
              NodeFSP.writeFile(
                NodePath.join(realWorkspace, "src", "f-0.ts"),
                "export const v0 = 999;\n",
              ),
            );
            yield* cache.markDirty({
              workspaceRoot: realWorkspace,
              paths: ["src/f-0.ts"],
              kind: "modified",
            });
            yield* cache.awaitPendingRebuilds();

            const afterSingleEdit = yield* cache.getCacheStats(realWorkspace);
            expect(afterSingleEdit?.rebuildCount).toBe(1);
            expect(afterSingleEdit?.dirtyCount).toBe(1);

            // Pack stream must include OVERLAY with the updated file content.
            const packWithOverlay = yield* cache.streamPack({
              workspaceRoot: realWorkspace,
              encoding: "zstd",
              wave: "all",
            });

            expect(packWithOverlay.cacheStatus).toBe("warm");
            const overlayFrames = yield* collectFrames(packWithOverlay.stream);

            const overlayData = overlayFrames.filter(
              (f) => f.kind === LOCAL_MIRROR_PACK_FRAME_KIND.OVERLAY,
            );

            expect(overlayData.length).toBeGreaterThan(0);

            const overlayRecords = overlayData.flatMap((f) =>
              decodeDedupFileRecords(decodePackFramePayload(f.encoding, f.payload)),
            );

            const updatedRec = overlayRecords.find((r) => r.paths.includes("src/f-0.ts"));
            expect(new TextDecoder().decode(updatedRec?.bytes)).toBe("export const v0 = 999;\n");

            // Delete 1 file (still 2/40 = 5.0%, not > 5%) -> emits OVERLAY_DELETES without rebuild.
            yield* Effect.promise(() =>
              NodeFSP.unlink(NodePath.join(realWorkspace, "src", "f-1.ts")),
            );
            yield* cache.markDirty({
              workspaceRoot: realWorkspace,
              paths: ["src/f-1.ts"],
              kind: "deleted",
            });
            yield* cache.awaitPendingRebuilds();

            const afterDelete = yield* cache.getCacheStats(realWorkspace);
            expect(afterDelete?.rebuildCount).toBe(1);
            expect(afterDelete?.dirtyCount).toBe(2);

            const packWithDelete = yield* cache.streamPack({
              workspaceRoot: realWorkspace,
              encoding: "zstd",
              wave: "0",
            });

            const deleteFrames = yield* collectFrames(packWithDelete.stream);

            const overlayDeleteFrame = deleteFrames.find(
              (f) => f.kind === LOCAL_MIRROR_PACK_FRAME_KIND.OVERLAY_DELETES,
            );

            expect(overlayDeleteFrame).toBeDefined();

            const deletedPaths = JSON.parse(
              new TextDecoder().decode(
                decodePackFramePayload(overlayDeleteFrame!.encoding, overlayDeleteFrame!.payload),
              ),
            );

            expect(deletedPaths).toEqual(["src/f-1.ts"]);

            // Third dirty file crosses > 5% (3/40 = 7.5%) -> triggers async rebuild & clears overlay!
            yield* Effect.promise(() =>
              NodeFSP.writeFile(
                NodePath.join(realWorkspace, "src", "f-2.ts"),
                "export const v2 = 42;\n",
              ),
            );
            yield* cache.markDirty({
              workspaceRoot: realWorkspace,
              paths: ["src/f-2.ts"],
              kind: "modified",
            });
            yield* cache.awaitPendingRebuilds();

            const afterRebuild = yield* cache.getCacheStats(realWorkspace);
            expect(afterRebuild?.rebuildCount).toBe(2);
            expect(afterRebuild?.dirtyCount).toBe(0);
          }).pipe(Effect.provide(makePackCacheTestLayer(realWorkspace))),
          Effect.promise(() => NodeFSP.rm(workspace, { recursive: true, force: true })),
        );
      }),
  );

  it.live(
    "invalidates warm pack cache automatically when external remote disk edits fire through WorkspaceWatchService",
    () =>
      Effect.gen(function* () {
        const workspace = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-pack-watch-")),
        );

        const realWorkspace = yield* Effect.promise(() => NodeFSP.realpath(workspace));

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

        const secondEventPulled = yield* Deferred.make<void>();
        let watchCalls = 0;
        let pulledEvents = 0;

        const knownWorkspacesLayer = Layer.succeed(
          KnownWorkspaces.KnownWorkspaces,
          KnownWorkspaces.KnownWorkspaces.of({
            contains: (candidate) =>
              Effect.sync(() => {
                const resolvedAllowed = NodePath.resolve(realWorkspace);
                const resolvedCandidate = NodePath.resolve(candidate);

                return (
                  resolvedCandidate === resolvedAllowed ||
                  resolvedCandidate.startsWith(`${resolvedAllowed}${NodePath.sep}`)
                );
              }),
            assertContains: (candidate) =>
              Effect.gen(function* () {
                const resolvedAllowed = NodePath.resolve(realWorkspace);
                const resolvedCandidate = NodePath.resolve(candidate);

                if (
                  resolvedCandidate !== resolvedAllowed &&
                  !resolvedCandidate.startsWith(`${resolvedAllowed}${NodePath.sep}`)
                ) {
                  return yield* new KnownWorkspaces.UnknownWorkspaceError({ cwd: candidate });
                }

                return resolvedCandidate;
              }),
          }),
        );

        const baseLayer = Layer.mergeAll(
          NodeServices.layer,
          PlatformNodeCrypto.layer,
          ServerConfig.layerTest(realWorkspace, { prefix: "wino-pack-watch-test-" }).pipe(
            Layer.provide(NodeServices.layer),
          ),
          knownWorkspacesLayer,
        );

        const fenceLayer = LocalMirrorWorkspaceFence.layer.pipe(
          Layer.provide(
            Layer.mergeAll(baseLayer, ServerInternalPaths.layer.pipe(Layer.provide(baseLayer))),
          ),
        );

        const watchLayer = Layer.effect(
          WorkspaceWatchService.WorkspaceWatchService,
          Effect.gen(function* () {
            const inner = yield* WorkspaceWatchService.WorkspaceWatchService;

            return WorkspaceWatchService.WorkspaceWatchService.of({
              watch: (input) => {
                watchCalls += 1;

                return inner.watch(input).pipe(
                  Effect.map((stream) =>
                    Stream.tap(stream, () =>
                      Effect.sync(() => {
                        pulledEvents += 1;

                        if (pulledEvents >= 2) {
                          Deferred.doneUnsafe(secondEventPulled, Exit.void);
                        }
                      }),
                    ),
                  ),
                );
              },
            });
          }),
        ).pipe(
          Layer.provide(
            WorkspaceWatchService.layer({ watcher }).pipe(
              Layer.provide(Layer.mergeAll(baseLayer, fenceLayer)),
            ),
          ),
        );

        const testLayer = LocalMirrorPackCache.layer().pipe(
          Layer.provide(Layer.mergeAll(baseLayer, fenceLayer, watchLayer)),
        );

        yield* Effect.ensuring(
          Effect.gen(function* () {
            const srcDir = NodePath.join(realWorkspace, "src");

            yield* Effect.promise(async () => {
              await NodeFSP.mkdir(srcDir, { recursive: true });

              for (let i = 0; i < 40; i++) {
                await NodeFSP.writeFile(
                  NodePath.join(srcDir, `file-${i}.ts`),
                  `export const v${i} = "initial";\n`,
                );
              }
            });

            const cache = yield* LocalMirrorPackCache.LocalMirrorPackCache;
            const initial = yield* cache.warmWorkspace({ workspaceRoot: realWorkspace });
            expect(initial.isWarm).toBe(true);
            expect(watchCalls).toBe(1);

            // Simulate external agent/git edits directly on disk (without calling HTTP endpoints).
            yield* Effect.promise(() =>
              NodeFSP.writeFile(
                NodePath.join(srcDir, "file-0.ts"),
                'export const v0 = "edited-by-agent";\n',
              ),
            );
            emit(srcDir, { kind: "change", fileName: "file-0.ts" });

            // Second event acts as a deterministic Stream.runForEach completion barrier for event 1.
            yield* Effect.promise(() =>
              NodeFSP.writeFile(
                NodePath.join(srcDir, "file-1.ts"),
                'export const v1 = "edited-by-git";\n',
              ),
            );
            emit(srcDir, { kind: "change", fileName: "file-1.ts" });

            yield* Deferred.await(secondEventPulled);

            const statsAfterEdit = yield* cache.getCacheStats(realWorkspace);
            expect(statsAfterEdit?.dirtyCount).toBeGreaterThanOrEqual(1);

            const packRes = yield* cache.streamPack({
              workspaceRoot: realWorkspace,
              encoding: "zstd",
              wave: "all",
            });

            expect(packRes.cacheStatus).toBe("warm");
            const frames = yield* collectFrames(packRes.stream);

            const overlayRecords = frames
              .filter((f) => f.kind === LOCAL_MIRROR_PACK_FRAME_KIND.OVERLAY)
              .flatMap((f) =>
                decodeDedupFileRecords(decodePackFramePayload(f.encoding, f.payload)),
              );

            const editedRec = overlayRecords.find((r) => r.paths.includes("src/file-0.ts"));
            expect(new TextDecoder().decode(editedRec?.bytes)).toBe(
              'export const v0 = "edited-by-agent";\n',
            );
          }).pipe(Effect.provide(testLayer)),
          Effect.promise(() => NodeFSP.rm(workspace, { recursive: true, force: true })),
        );
      }),
  );
});
