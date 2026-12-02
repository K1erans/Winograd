// @effect-diagnostics nodeBuiltinImport:off -- Tests DesktopLocalMirror graceful worker shutdown against a temporary cache directory on disk.
import * as NodeEvents from "node:events";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

const { forkMock } = vi.hoisted(() => ({
  forkMock: vi.fn(),
}));

vi.mock("electron", () => ({
  default: {
    utilityProcess: {
      fork: forkMock,
    },
  },
  utilityProcess: {
    fork: forkMock,
  },
}));

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopLocalMirror from "./DesktopLocalMirror.ts";
import { createLocalMirrorCacheManager } from "./LocalMirrorCacheManager.ts";
import type { LocalMirrorMainToWorkerMessage } from "./LocalMirrorWorkerProtocol.ts";

class FakeUtilityProcess extends NodeEvents.EventEmitter {
  readonly postedMessages: LocalMirrorMainToWorkerMessage[] = [];
  killed = false;
  private readonly onPost: (message: LocalMirrorMainToWorkerMessage) => void;

  constructor(onPost: (message: LocalMirrorMainToWorkerMessage) => void) {
    super();
    this.onPost = onPost;
  }

  postMessage(message: LocalMirrorMainToWorkerMessage): void {
    this.postedMessages.push(message);
    this.onPost(message);
  }

  kill(): boolean {
    this.killed = true;
    this.emit("exit", 1);

    return true;
  }
}

function makeTestLayer(homeDirectory: string) {
  const envLayer = Layer.succeed(
    DesktopEnvironment.DesktopEnvironment,
    DesktopEnvironment.DesktopEnvironment.of(
      // SAFETY: DesktopLocalMirror reads only platform, homeDirectory, and dirname from DesktopEnvironment.
      {
        platform: "linux",
        homeDirectory,
        dirname: "/tmp/desktop-dist",
      } as DesktopEnvironment.DesktopEnvironment["Service"],
    ),
  );

  const windowLayer = Layer.mock(ElectronWindow.ElectronWindow, {});

  const randomLayer = Layer.mock(SecureRandom.SecureRandom, {
    uuidV4: () => Effect.succeed("00000000-0000-4000-8000-000000000001"),
  });

  return DesktopLocalMirror.layer.pipe(
    Layer.provide(Layer.mergeAll(envLayer, windowLayer, randomLayer)),
  );
}

describe("DesktopLocalMirror", () => {
  it.live(
    "awaits graceful worker exit on clean shutdown so On-Demand Local Files are swept before exit",
    () =>
      Effect.gen(function* () {
        const tmpHome = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-desktop-lm-quit-")),
        );

        yield* Effect.ensuring(
          Effect.gen(function* () {
            let capturedCacheRoot = "";
            let fakeProc!: FakeUtilityProcess;
            let sweepCompletedBeforeExit = false;

            const cacheManagerPromise = new Promise<
              ReturnType<typeof createLocalMirrorCacheManager>
            >((resolve) => {
              forkMock.mockImplementationOnce((_workerPath: string, args: readonly string[]) => {
                capturedCacheRoot = args[0] ?? "";

                const cacheManager = createLocalMirrorCacheManager({
                  cacheRoot: capturedCacheRoot,
                  platform: "linux",
                  sweepSingleFilesOnQuit: true,
                });

                resolve(cacheManager);

                fakeProc = new FakeUtilityProcess((message) => {
                  if (message.type === "get-cache-stats") {
                    void cacheManager.getCacheStats().then((stats) => {
                      fakeProc.emit("message", {
                        type: "get-cache-stats-result",
                        rpcId: message.rpcId,
                        stats,
                      });
                    });
                  } else if (message.type === "shutdown") {
                    // Mirror LocalMirrorWorker's async shutdown sweep before process.exit(0).
                    void cacheManager.runEvictionSweep({ trigger: "quit" }).then(() => {
                      if (!fakeProc.killed) {
                        sweepCompletedBeforeExit = true;
                        fakeProc.emit("exit", 0);
                      }
                    });
                  }
                });

                return fakeProc;
              });
            });

            const scope = yield* Scope.make();

            const service = yield* Layer.buildWithScope(makeTestLayer(tmpHome), scope).pipe(
              Effect.map((ctx) => Context.get(ctx, DesktopLocalMirror.DesktopLocalMirror)),
            );

            // Trigger worker spawn via an RPC round-trip.
            yield* service.getCacheStats();
            const cacheManager = yield* Effect.promise(() => cacheManagerPromise);
            yield* Effect.promise(() => cacheManager.initialize());

            // Materialize an On-Demand Local File in the worker's cache.
            const singleFilePath = NodePath.join(capturedCacheRoot, "f", "env-1", "readme.md");
            yield* Effect.promise(async () => {
              await NodeFSP.mkdir(NodePath.dirname(singleFilePath), { recursive: true });
              await NodeFSP.writeFile(singleFilePath, "ephemeral single file\n");
              await cacheManager.recordOpen({
                kind: "single-file",
                environmentId: EnvironmentId.make("env-1"),
                workspaceRoot: "/remote/repo",
                relativePath: "readme.md",
                localPath: singleFilePath,
                sizeBytes: 22,
              });
            });

            const beforeQuit = yield* Effect.promise(() => cacheManager.getCacheStats());
            expect(beforeQuit.singleFileCount).toBe(1);

            // Closing DesktopLocalMirror's scope simulates clean desktop quit.
            yield* Scope.close(scope, Exit.void);

            expect(fakeProc.postedMessages.some((m) => m.type === "shutdown")).toBe(true);
            expect(fakeProc.killed).toBe(false);
            expect(sweepCompletedBeforeExit).toBe(true);

            const afterQuit = yield* Effect.promise(() => cacheManager.getCacheStats());
            expect(afterQuit.singleFileCount).toBe(0);
          }),
          Effect.promise(() => NodeFSP.rm(tmpHome, { recursive: true, force: true })),
        );
      }),
  );

  it.effect("force-kills a hung worker after the bounded shutdown grace timeout", () =>
    Effect.gen(function* () {
      let fakeProc!: FakeUtilityProcess;

      forkMock.mockImplementationOnce(() => {
        fakeProc = new FakeUtilityProcess((message) => {
          if (message.type === "get-cache-stats") {
            fakeProc.emit("message", {
              type: "get-cache-stats-result",
              rpcId: message.rpcId,
              stats: {
                totalBytes: 0,
                configuredCapBytes: 0,
                effectiveCapBytes: 0,
                freeDiskBytes: null,
                mirrorCount: 0,
                singleFileCount: 0,
                pinnedCount: 0,
                dirtyCount: 0,
                conflictedCount: 0,
                standbyCount: 0,
                pendingTrashCount: 0,
                entries: [],
              },
            });
          }
          // Deliberately ignore "shutdown" to simulate a hung worker.
        });

        return fakeProc;
      });

      const scope = yield* Scope.make();

      const service = yield* Layer.buildWithScope(makeTestLayer("/tmp/wino-hung-test"), scope).pipe(
        Effect.map((ctx) => Context.get(ctx, DesktopLocalMirror.DesktopLocalMirror)),
      );

      yield* service.getCacheStats();

      const closeFiber = yield* Effect.forkChild(Scope.close(scope, Exit.void));
      yield* Effect.yieldNow;

      // Immediately after posting shutdown, the hung worker must NOT be killed yet.
      expect(fakeProc.postedMessages.some((m) => m.type === "shutdown")).toBe(true);
      expect(fakeProc.killed).toBe(false);

      // Once the bounded shutdown grace timeout elapses, kill() fires.
      yield* TestClock.adjust("5 seconds");
      yield* Fiber.join(closeFiber);

      expect(fakeProc.killed).toBe(true);
    }),
  );
});
