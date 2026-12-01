// @effect-diagnostics nodeBuiltinImport:off -- Tests real filesystem watch events and SHA-256 verification.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as PlatformNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  LOCAL_MIRROR_INLINE_DELTA_MAX_BYTES,
  type LocalMirrorWatchServerMessage,
} from "@t3tools/contracts";
import type { WorkspaceWatchEvent, WorkspaceWatcher } from "@t3tools/shared/localMirrorWatcher";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as ServerInternalPaths from "../auth/serverInternalPaths.ts";
import * as ServerConfig from "../config.ts";
import * as KnownWorkspaces from "../workspace/KnownWorkspaces.ts";
import * as LocalMirrorWorkspaceFence from "./LocalMirrorWorkspaceFence.ts";
import * as WorkspaceWatchService from "./WorkspaceWatchService.ts";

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

function makeWatchTestLayer(
  allowedWorkspaceRoot: string,
  options: WorkspaceWatchService.WorkspaceWatchServiceOptions,
) {
  const knownWorkspacesLayer = Layer.succeed(
    KnownWorkspaces.KnownWorkspaces,
    KnownWorkspaces.KnownWorkspaces.of({
      contains: (candidate) =>
        Effect.sync(() => {
          const resolvedAllowed = NodePath.resolve(allowedWorkspaceRoot);
          const resolvedCandidate = NodePath.resolve(candidate);

          return (
            resolvedCandidate === resolvedAllowed ||
            resolvedCandidate.startsWith(`${resolvedAllowed}${NodePath.sep}`)
          );
        }),
      assertContains: (candidate) =>
        Effect.gen(function* () {
          const resolvedAllowed = NodePath.resolve(allowedWorkspaceRoot);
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

  const serverConfigLayer = ServerConfig.layerTest(allowedWorkspaceRoot, {
    prefix: "wino-watch-test-",
  }).pipe(Layer.provide(NodeServices.layer));

  const baseLayer = Layer.mergeAll(
    NodeServices.layer,
    PlatformNodeCrypto.layer,
    serverConfigLayer,
    knownWorkspacesLayer,
  );

  const internalPathsLayer = ServerInternalPaths.layer.pipe(Layer.provide(baseLayer));

  const fenceLayer = LocalMirrorWorkspaceFence.layer.pipe(
    Layer.provide(Layer.mergeAll(baseLayer, internalPathsLayer)),
  );

  const watchLayer = WorkspaceWatchService.layer(options).pipe(
    Layer.provide(Layer.mergeAll(baseLayer, fenceLayer)),
  );

  return Layer.mergeAll(baseLayer, internalPathsLayer, fenceLayer, watchLayer);
}

describe("WorkspaceWatchService", () => {
  it.live(
    "emits inline delta for <= 64 KB files, metadata invalidation for > 64 KB files, and deleted invalidation on unlink",
    () =>
      Effect.gen(function* () {
        const workspace = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-ws-watch-")),
        );

        const realWorkspace = yield* Effect.promise(() => NodeFSP.realpath(workspace));
        const manual = createManualWatcher();

        yield* Effect.ensuring(
          Effect.gen(function* () {
            const smallFile = NodePath.join(realWorkspace, "src", "small.txt");
            const largeFile = NodePath.join(realWorkspace, "src", "large.bin");
            const srcDir = NodePath.dirname(smallFile);
            yield* Effect.promise(() => NodeFSP.mkdir(srcDir, { recursive: true }));
            yield* Effect.promise(() => NodeFSP.writeFile(smallFile, "initial"));
            yield* Effect.promise(() => NodeFSP.writeFile(largeFile, "initial"));

            const watchService = yield* WorkspaceWatchService.WorkspaceWatchService;

            const stream = yield* watchService.watch({
              watchId: "w1",
              workspaceRoot: realWorkspace,
              paths: ["src/small.txt", "src/large.bin"],
            });

            const events = yield* Queue.unbounded<LocalMirrorWatchServerMessage>();
            yield* Stream.runForEach(stream, (msg) => Queue.offer(events, msg)).pipe(
              Effect.forkScoped,
            );

            // 1. Small file edit (<= 64 KB) -> inline delta
            const smallContent = "hello inline delta";
            yield* Effect.promise(() => NodeFSP.writeFile(smallFile, smallContent));
            manual.emit(srcDir, { kind: "change", fileName: "small.txt" });
            const first = yield* Queue.take(events);

            // 2. Large file edit (> 64 KB) -> metadata invalidation
            const largeBytes = new Uint8Array(LOCAL_MIRROR_INLINE_DELTA_MAX_BYTES + 128).fill(0x5a);
            yield* Effect.promise(() => NodeFSP.writeFile(largeFile, largeBytes));
            manual.emit(srcDir, { kind: "change", fileName: "large.bin" });
            const second = yield* Queue.take(events);

            // 3. Delete small file -> deleted invalidation
            yield* Effect.promise(() => NodeFSP.unlink(smallFile));
            manual.emit(srcDir, { kind: "change", fileName: "small.txt" });
            const third = yield* Queue.take(events);

            expect(first.type).toBe("delta");

            if (first.type === "delta") {
              expect(first.watchId).toBe("w1");
              expect(first.relativePath).toBe("src/small.txt");
              expect(first.sha256).toBe(sha256Hex(smallContent));
              expect(Buffer.from(first.contentBase64, "base64").toString("utf8")).toBe(
                smallContent,
              );
            }

            expect(second.type).toBe("invalidate");

            if (second.type === "invalidate") {
              expect(second.kind).toBe("modified");
              expect(second.relativePath).toBe("src/large.bin");
              expect(second.sha256).toBe(sha256Hex(largeBytes));
              expect(second.sizeBytes).toBe(largeBytes.byteLength);
            }

            expect(third.type).toBe("invalidate");

            if (third.type === "invalidate") {
              expect(third.kind).toBe("deleted");
              expect(third.relativePath).toBe("src/small.txt");
            }
          }).pipe(
            Effect.scoped,
            Effect.provide(makeWatchTestLayer(realWorkspace, { watcher: manual.watcher })),
          ),
          Effect.promise(() => NodeFSP.rm(workspace, { recursive: true, force: true })),
        );
      }),
  );

  it.live("emits rescan_required when the watcher reports overflow", () =>
    Effect.gen(function* () {
      const workspace = yield* Effect.promise(() =>
        NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-ws-overflow-")),
      );

      const realWorkspace = yield* Effect.promise(() => NodeFSP.realpath(workspace));
      const manual = createManualWatcher();

      yield* Effect.ensuring(
        Effect.gen(function* () {
          const targetFile = NodePath.join(realWorkspace, "app.ts");
          yield* Effect.promise(() => NodeFSP.writeFile(targetFile, "x"));

          const watchService = yield* WorkspaceWatchService.WorkspaceWatchService;

          const stream = yield* watchService.watch({
            watchId: "w-overflow",
            workspaceRoot: realWorkspace,
            paths: ["app.ts"],
          });

          const nextFiber = yield* stream.pipe(Stream.take(1), Stream.runCollect, Effect.forkChild);

          manual.emit(realWorkspace, { kind: "overflow", reason: "watcher_overflow" });

          const [event] = yield* Fiber.join(nextFiber);
          expect(event).toEqual({
            type: "rescan_required",
            watchId: "w-overflow",
            reason: "watcher_overflow",
          });
        }).pipe(
          Effect.scoped,
          Effect.provide(makeWatchTestLayer(realWorkspace, { watcher: manual.watcher })),
        ),
        Effect.promise(() => NodeFSP.rm(workspace, { recursive: true, force: true })),
      );
    }),
  );

  it.live(
    "recursively watches non-excluded directories, attaches new subdirectories, and ignores excluded trees/temp files",
    () =>
      Effect.gen(function* () {
        const workspace = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-ws-full-")),
        );

        const realWorkspace = yield* Effect.promise(() => NodeFSP.realpath(workspace));
        const manual = createManualWatcher();

        yield* Effect.ensuring(
          Effect.gen(function* () {
            const srcDir = NodePath.join(realWorkspace, "src");
            const nodeModulesDir = NodePath.join(realWorkspace, "node_modules");
            const gitDir = NodePath.join(realWorkspace, ".git");
            yield* Effect.promise(async () => {
              await NodeFSP.mkdir(srcDir, { recursive: true });
              await NodeFSP.mkdir(nodeModulesDir, { recursive: true });
              await NodeFSP.mkdir(gitDir, { recursive: true });
              await NodeFSP.writeFile(NodePath.join(srcDir, "index.ts"), "v0");
            });

            const watchService = yield* WorkspaceWatchService.WorkspaceWatchService;

            const stream = yield* watchService.watch({
              watchId: "w-full",
              workspaceRoot: realWorkspace,
            });

            // Excluded directories must not have watchers attached.
            expect(manual.listeners.has(realWorkspace)).toBe(true);
            expect(manual.listeners.has(srcDir)).toBe(true);
            expect(manual.listeners.has(nodeModulesDir)).toBe(false);
            expect(manual.listeners.has(gitDir)).toBe(false);

            const events = yield* Queue.unbounded<LocalMirrorWatchServerMessage>();
            yield* Stream.runForEach(stream, (msg) => Queue.offer(events, msg)).pipe(
              Effect.forkScoped,
            );

            // Excluded temp files produce zero events; real nested edit produces delta.
            yield* Effect.promise(() =>
              NodeFSP.writeFile(NodePath.join(srcDir, "index.ts.swp"), "vim swap"),
            );
            manual.emit(srcDir, { kind: "change", fileName: "index.ts.swp" });

            yield* Effect.promise(() => NodeFSP.writeFile(NodePath.join(srcDir, "index.ts"), "v1"));
            manual.emit(srcDir, { kind: "change", fileName: "index.ts" });

            const first = yield* Queue.take(events);
            expect(first.type).toBe("delta");

            if (first.type === "delta") {
              expect(first.relativePath).toBe("src/index.ts");
              expect(Buffer.from(first.contentBase64, "base64").toString("utf8")).toBe("v1");
            }

            // Creating a new subdirectory emits dir invalidation and attaches a watcher to it.
            const subDir = NodePath.join(srcDir, "sub");
            yield* Effect.promise(() => NodeFSP.mkdir(subDir, { recursive: true }));
            manual.emit(srcDir, { kind: "change", fileName: "sub" });

            const dirEvent = yield* Queue.take(events);
            expect(dirEvent).toEqual({
              type: "invalidate",
              watchId: "w-full",
              relativePath: "src/sub",
              kind: "modified",
              entryKind: "dir",
            });

            expect(manual.listeners.has(subDir)).toBe(true);

            yield* Effect.promise(() =>
              NodeFSP.writeFile(NodePath.join(subDir, "leaf.ts"), "leaf"),
            );
            manual.emit(subDir, { kind: "change", fileName: "leaf.ts" });

            const leafEvent = yield* Queue.take(events);
            expect(leafEvent.type).toBe("delta");

            if (leafEvent.type === "delta") {
              expect(leafEvent.relativePath).toBe("src/sub/leaf.ts");
            }
          }).pipe(
            Effect.scoped,
            Effect.provide(makeWatchTestLayer(realWorkspace, { watcher: manual.watcher })),
          ),
          Effect.promise(() => NodeFSP.rm(workspace, { recursive: true, force: true })),
        );
      }),
  );
});
