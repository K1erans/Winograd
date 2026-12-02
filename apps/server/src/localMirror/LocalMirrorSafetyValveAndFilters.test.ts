// @effect-diagnostics nodeBuiltinImport:off globalFetchInEffect:off -- Integration test drives Local Mirror server services with real workspace temp directories.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as PlatformNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProjectId, type LocalMirrorFilterOverrides } from "@t3tools/contracts";
import {
  createPackFrameDecoder,
  decodeDedupFileRecords,
  decodePackFramePayload,
  LOCAL_MIRROR_PACK_FRAME_KIND,
} from "@t3tools/shared/localMirrorPack";
import type { WorkspaceWatchEvent, WorkspaceWatcher } from "@t3tools/shared/localMirrorWatcher";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as ServerInternalPaths from "../auth/serverInternalPaths.ts";
import * as ServerConfig from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as KnownWorkspaces from "../workspace/KnownWorkspaces.ts";
import * as LocalMirrorFileService from "./LocalMirrorFileService.ts";
import * as LocalMirrorPackCache from "./LocalMirrorPackCache.ts";
import * as LocalMirrorProjectFilterResolver from "./LocalMirrorProjectFilterResolver.ts";
import * as LocalMirrorWorkspaceFence from "./LocalMirrorWorkspaceFence.ts";
import * as WorkspaceWatchService from "./WorkspaceWatchService.ts";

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

function makeTestLayer(
  workspaceRoot: string,
  options?: {
    readonly filter?: LocalMirrorFilterOverrides;
    readonly watcher?: WorkspaceWatcher;
    readonly maxSingleFileBytes?: number;
  },
) {
  const knownWorkspacesLayer = Layer.succeed(
    KnownWorkspaces.KnownWorkspaces,
    KnownWorkspaces.KnownWorkspaces.of({
      contains: (candidate) =>
        Effect.sync(() => {
          const allowed = NodePath.resolve(workspaceRoot);
          const resolved = NodePath.resolve(candidate);

          return resolved === allowed || resolved.startsWith(`${allowed}${NodePath.sep}`);
        }),
      assertContains: (candidate) =>
        Effect.gen(function* () {
          const allowed = NodePath.resolve(workspaceRoot);
          const resolved = NodePath.resolve(candidate);

          if (resolved !== allowed && !resolved.startsWith(`${allowed}${NodePath.sep}`)) {
            return yield* new KnownWorkspaces.UnknownWorkspaceError({ cwd: candidate });
          }
        }),
    }),
  );

  const serverConfigLayer = ServerConfig.layerTest(workspaceRoot, {
    prefix: "wino-lm-sv-test-",
  });

  const fenceLayer = LocalMirrorWorkspaceFence.layer.pipe(
    Layer.provide(Layer.mergeAll(knownWorkspacesLayer, ServerInternalPaths.layer)),
  );

  const filterLayer = options?.filter
    ? LocalMirrorProjectFilterResolver.layerStatic(options.filter)
    : LocalMirrorProjectFilterResolver.layerEmpty;

  return Layer.mergeAll(
    LocalMirrorFileService.layer(
      options?.maxSingleFileBytes !== undefined
        ? { maxSingleFileBytes: options.maxSingleFileBytes }
        : undefined,
    ),
    LocalMirrorPackCache.layer(),
    WorkspaceWatchService.layer(options?.watcher ? { watcher: options.watcher } : undefined),
    filterLayer,
  ).pipe(
    Layer.provideMerge(fenceLayer),
    Layer.provideMerge(filterLayer),
    Layer.provideMerge(serverConfigLayer),
    Layer.provideMerge(PlatformNodeCrypto.layer),
    Layer.provideMerge(NodeServices.layer),
  );
}

describe("LocalMirror safety valve, large-file skipping, and per-project filters", () => {
  it.live(
    "returns safetyValve summary with top heavy directories in summaryOnly preflight and full manifest, and skips >maxBulkFileBytes files cleanly",
    () =>
      Effect.gen(function* () {
        const root = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-lm-sv-manifest-")),
        );

        return yield* Effect.gen(function* () {
          yield* Effect.promise(async () => {
            await NodeFSP.mkdir(NodePath.join(root, "datasets", "raw"), { recursive: true });
            await NodeFSP.mkdir(NodePath.join(root, "vendor"), { recursive: true });
            await NodeFSP.mkdir(NodePath.join(root, "src"), { recursive: true });
            await NodeFSP.writeFile(NodePath.join(root, "datasets", "a.bin"), Buffer.alloc(600));
            await NodeFSP.writeFile(
              NodePath.join(root, "datasets", "raw", "b.bin"),
              Buffer.alloc(500),
            );
            await NodeFSP.writeFile(NodePath.join(root, "vendor", "c.bin"), Buffer.alloc(400));
            await NodeFSP.writeFile(NodePath.join(root, "src", "app.ts"), "export const x = 1;\n");
            // Large file exceeding custom 1000-byte bulk cap
            await NodeFSP.writeFile(NodePath.join(root, "src", "huge.bin"), Buffer.alloc(1500));
          });

          const fileService = yield* LocalMirrorFileService.LocalMirrorFileService;

          const preflight = yield* fileService.scanManifest({
            workspaceRoot: root,
            maxBulkFileBytes: 1000,
            summaryOnly: true,
            safetyValveMaxFiles: 100,
            safetyValveMaxBytes: 1000,
          });

          expect(preflight.entries).toEqual([]);
          expect(preflight.totalFiles).toBe(4);
          expect(preflight.totalBytes).toBeGreaterThan(1000);
          expect(preflight.skippedLargeFiles.map((f) => f.relativePath)).toEqual(["src/huge.bin"]);
          expect(preflight.safetyValve?.exceeded).toBe(true);
          expect(preflight.safetyValve?.topDirectories[0]).toEqual({
            path: "datasets",
            fileCount: 2,
            totalBytes: 1100,
          });
          expect(preflight.safetyValve?.topDirectories[1]).toEqual({
            path: "vendor",
            fileCount: 1,
            totalBytes: 400,
          });

          // Excluding datasets/** brings workspace below safety valve threshold
          const afterExclude = yield* fileService.scanManifest({
            workspaceRoot: root,
            maxBulkFileBytes: 1000,
            summaryOnly: true,
            safetyValveMaxFiles: 100,
            safetyValveMaxBytes: 1000,
            filterOverrides: { includeGlobs: [], excludeGlobs: ["datasets/**"] },
          });

          expect(afterExclude.safetyValve?.exceeded).toBe(false);
          expect(afterExclude.totalFiles).toBe(2);
          expect(afterExclude.appliedFilter).toEqual({
            includeGlobs: [],
            excludeGlobs: ["datasets/**"],
          });
        }).pipe(
          Effect.provide(makeTestLayer(root)),
          Effect.ensuring(Effect.promise(() => NodeFSP.rm(root, { recursive: true, force: true }))),
        );
      }),
  );

  it.live(
    "allows explicit single-file readFile inside dist/ and node_modules/ and above bulk cap while hard-blocking .git and ServerInternalPaths",
    () =>
      Effect.gen(function* () {
        const root = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-lm-sv-bypass-")),
        );

        return yield* Effect.gen(function* () {
          yield* Effect.promise(async () => {
            await NodeFSP.mkdir(NodePath.join(root, "dist"), { recursive: true });
            await NodeFSP.mkdir(NodePath.join(root, "node_modules", "pkg"), { recursive: true });
            await NodeFSP.mkdir(NodePath.join(root, ".git"), { recursive: true });
            await NodeFSP.writeFile(NodePath.join(root, "dist", "bundle.js"), "console.log(1);\n");
            await NodeFSP.writeFile(
              NodePath.join(root, "node_modules", "pkg", "index.d.ts"),
              "export type A = number;\n",
            );
            await NodeFSP.writeFile(NodePath.join(root, ".git", "config"), "[core]\n");
            await NodeFSP.writeFile(NodePath.join(root, "big.bin"), Buffer.alloc(2048, 0x42));
          });

          const fileService = yield* LocalMirrorFileService.LocalMirrorFileService;

          // Bulk manifest excludes dist/, node_modules/, .git/, and >1024 byte big.bin
          const manifest = yield* fileService.scanManifest({
            workspaceRoot: root,
            maxBulkFileBytes: 1024,
          });

          expect(manifest.entries).toEqual([]);
          expect(manifest.skippedLargeFiles.map((f) => f.relativePath)).toEqual(["big.bin"]);

          // Explicit single-file readFile bypasses heavy-tree defaults and bulk 1024-byte cap
          const distRead = yield* fileService.readFile({
            workspaceRoot: root,
            relativePath: "dist/bundle.js",
          });

          expect(distRead.metadata.relativePath).toBe("dist/bundle.js");

          const nmRead = yield* fileService.readFile({
            workspaceRoot: root,
            relativePath: "node_modules/pkg/index.d.ts",
          });

          expect(nmRead.metadata.relativePath).toBe("node_modules/pkg/index.d.ts");

          const bigRead = yield* fileService.readFile({
            workspaceRoot: root,
            relativePath: "big.bin",
          });

          expect(bigRead.metadata.sizeBytes).toBe(2048);

          // .git is ALWAYS hard-blocked
          const gitErr = yield* fileService
            .readFile({ workspaceRoot: root, relativePath: ".git/config" })
            .pipe(Effect.flip);

          expect(gitErr._tag).toBe("LocalMirrorPathBlockedError");

          // Files above maxSingleFileBytes fail with LocalMirrorFileTooLargeError
          yield* Effect.promise(() =>
            NodeFSP.writeFile(NodePath.join(root, "too-big.bin"), Buffer.alloc(5000, 0x41)),
          );

          const tooBigErr = yield* fileService
            .readFile({ workspaceRoot: root, relativePath: "too-big.bin" })
            .pipe(Effect.flip);

          expect(tooBigErr._tag).toBe("LocalMirrorFileTooLargeError");
        }).pipe(
          Effect.provide(makeTestLayer(root, { maxSingleFileBytes: 4096 })),
          Effect.ensuring(Effect.promise(() => NodeFSP.rm(root, { recursive: true, force: true }))),
        );
      }),
  );

  it.live(
    "applies per-project includeGlobs and excludeGlobs across manifest, pack, and workspace watch without ever exposing .git",
    () =>
      Effect.gen(function* () {
        const root = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-lm-sv-filters-")),
        );

        const manual = createManualWatcher();

        const projectFilter: LocalMirrorFilterOverrides = {
          includeGlobs: ["dist/public/**", ".git/**"],
          excludeGlobs: ["datasets/**"],
        };

        return yield* Effect.gen(function* () {
          yield* Effect.promise(async () => {
            await NodeFSP.mkdir(NodePath.join(root, "dist", "public"), { recursive: true });
            await NodeFSP.mkdir(NodePath.join(root, "dist", "private"), { recursive: true });
            await NodeFSP.mkdir(NodePath.join(root, "datasets"), { recursive: true });
            await NodeFSP.mkdir(NodePath.join(root, ".git"), { recursive: true });
            await NodeFSP.mkdir(NodePath.join(root, "src"), { recursive: true });
            await NodeFSP.writeFile(NodePath.join(root, "dist", "public", "app.js"), "ok");
            await NodeFSP.writeFile(NodePath.join(root, "dist", "private", "secret.js"), "nope");
            await NodeFSP.writeFile(NodePath.join(root, "datasets", "train.csv"), "a,b\n");
            await NodeFSP.writeFile(NodePath.join(root, ".git", "HEAD"), "ref: refs/heads/main\n");
            await NodeFSP.writeFile(NodePath.join(root, "src", "main.ts"), "export {};\n");
          });

          const fileService = yield* LocalMirrorFileService.LocalMirrorFileService;
          const manifest = yield* fileService.scanManifest({ workspaceRoot: root });

          const filePaths = manifest.entries
            .filter((e) => e.kind === "file")
            .map((e) => e.relativePath)
            .sort();

          expect(filePaths).toEqual(["dist/public/app.js", "src/main.ts"]);

          // Pack streams the exact same filtered set
          const packCache = yield* LocalMirrorPackCache.LocalMirrorPackCache;

          const packResult = yield* packCache.streamPack({
            workspaceRoot: root,
            encoding: "gzip",
          });

          const packChunks = yield* Stream.runCollect(packResult.stream);
          const decoder = createPackFrameDecoder();
          const packedPaths: string[] = [];

          for (const chunk of packChunks) {
            for (const frame of decoder.push(chunk)) {
              if (
                frame.kind === LOCAL_MIRROR_PACK_FRAME_KIND.WAVE0 ||
                frame.kind === LOCAL_MIRROR_PACK_FRAME_KIND.WAVE1 ||
                frame.kind === LOCAL_MIRROR_PACK_FRAME_KIND.WAVE2 ||
                frame.kind === LOCAL_MIRROR_PACK_FRAME_KIND.WAVE3
              ) {
                const decoded = decodePackFramePayload(frame.encoding, frame.payload);

                for (const rec of decodeDedupFileRecords(decoded)) {
                  packedPaths.push(...rec.paths);
                }
              }
            }
          }

          expect(packedPaths.sort()).toEqual(["dist/public/app.js", "src/main.ts"]);

          // Watch attaches to dist/public, does NOT attach to datasets or .git, and filters events
          const watchService = yield* WorkspaceWatchService.WorkspaceWatchService;
          const realRoot = yield* Effect.promise(() => NodeFSP.realpath(root));

          yield* Effect.scoped(
            Effect.gen(function* () {
              const stream = yield* watchService.watch({
                watchId: "w-1",
                workspaceRoot: root,
              });

              const collected = yield* Queue.unbounded<string>();

              const fiber = yield* Stream.runForEach(stream, (msg) =>
                msg.type === "delta" || msg.type === "invalidate"
                  ? Queue.offer(collected, msg.relativePath).pipe(Effect.asVoid)
                  : Effect.void,
              ).pipe(Effect.forkScoped);

              expect(manual.listeners.has(NodePath.join(realRoot, "dist", "public"))).toBe(true);
              expect(manual.listeners.has(NodePath.join(realRoot, "datasets"))).toBe(false);
              expect(manual.listeners.has(NodePath.join(realRoot, ".git"))).toBe(false);

              // Emit event in dist/public -> forwarded!
              manual.emit(NodePath.join(realRoot, "dist", "public"), {
                kind: "change",
                fileName: "app.js",
              });
              // Emit event in dist/private (root-level fallback) -> filtered out!
              manual.emit(realRoot, {
                kind: "change",
                fileName: "datasets/train.csv",
              });

              const first = yield* Queue.take(collected);
              expect(first).toBe("dist/public/app.js");

              yield* Fiber.interrupt(fiber);
            }),
          );
        }).pipe(
          Effect.provide(makeTestLayer(root, { filter: projectFilter, watcher: manual.watcher })),
          Effect.ensuring(Effect.promise(() => NodeFSP.rm(root, { recursive: true, force: true }))),
        );
      }),
  );

  it.live(
    "LocalMirrorProjectFilterResolver reads per-project localMirrorFilter from ProjectStoreV2 and ServerSettingsService",
    () =>
      Effect.gen(function* () {
        const rootA = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-lm-proj-a-")),
        );

        const rootB = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-lm-proj-b-")),
        );

        const projectIdA = ProjectId.make("project-a");
        const projectIdB = ProjectId.make("project-b");

        const sharedBase = Layer.mergeAll(
          SqlitePersistence.layerMemory,
          ServerSettings.layerTest({
            projectSettingsOverrides: {
              [projectIdA]: {
                localMirrorFilter: {
                  includeGlobs: ["dist/public/**"],
                  excludeGlobs: ["datasets/**"],
                },
              },
            },
          }),
          Layer.mock(ProjectStore.ProjectStoreV2)({
            listShells: () =>
              Effect.succeed([
                {
                  id: projectIdA,
                  title: "Project A",
                  workspaceRoot: rootA,
                  defaultModelSelection: null,
                  scripts: [],
                  createdAt: "2026-01-01T00:00:00.000Z",
                  updatedAt: "2026-01-01T00:00:00.000Z",
                  deletedAt: null,
                },
                {
                  id: projectIdB,
                  title: "Project B",
                  workspaceRoot: rootB,
                  defaultModelSelection: null,
                  scripts: [],
                  createdAt: "2026-01-01T00:00:00.000Z",
                  updatedAt: "2026-01-01T00:00:00.000Z",
                  deletedAt: null,
                },
              ]),
          }),
          NodeServices.layer,
        );

        const sharedLayer = LocalMirrorProjectFilterResolver.layer.pipe(
          Layer.provideMerge(sharedBase),
        );

        return yield* Effect.gen(function* () {
          const resolver = yield* LocalMirrorProjectFilterResolver.LocalMirrorProjectFilterResolver;

          const resolvedA = yield* resolver.resolveForWorkspace(rootA);
          expect(resolvedA).toEqual({
            includeGlobs: ["dist/public/**"],
            excludeGlobs: ["datasets/**"],
          });

          const resolvedB = yield* resolver.resolveForWorkspace(rootB);
          expect(resolvedB).toEqual({
            includeGlobs: [],
            excludeGlobs: [],
          });
        }).pipe(
          Effect.provide(sharedLayer),
          Effect.ensuring(
            Effect.promise(() =>
              Promise.all([
                NodeFSP.rm(rootA, { recursive: true, force: true }),
                NodeFSP.rm(rootB, { recursive: true, force: true }),
              ]),
            ),
          ),
        );
      }),
  );
});
