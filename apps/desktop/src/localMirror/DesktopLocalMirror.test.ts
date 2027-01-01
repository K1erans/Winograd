// oxlint-disable effecttsgo/node-builtin-import -- Tests DesktopLocalMirror graceful worker shutdown and Audit 3 L1 crash recovery.
import * as NodeEvents from "node:events";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

const { forkMock } = vi.hoisted(() => ({ forkMock: vi.fn() }));

vi.mock("electron", () => ({
  default: { utilityProcess: { fork: forkMock } },
  utilityProcess: { fork: forkMock },
}));

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopLocalMirror from "./DesktopLocalMirror.ts";
import type { LocalMirrorMainToWorkerMessage } from "./DesktopLocalMirror.ts";
import { createLocalMirrorCacheManager } from "./LocalMirrorCacheManager.ts";

interface FakeProc extends NodeEvents.EventEmitter {
  readonly posted: LocalMirrorMainToWorkerMessage[];
  killed: boolean;
  postMessage: (m: LocalMirrorMainToWorkerMessage) => void;
  kill: () => boolean;
}

const makeProc = (onPost: (m: LocalMirrorMainToWorkerMessage, p: FakeProc) => void): FakeProc => {
  const posted: LocalMirrorMainToWorkerMessage[] = [];

  const p: FakeProc = Object.assign(new NodeEvents.EventEmitter(), {
    posted,
    killed: false,
    postMessage: (m: LocalMirrorMainToWorkerMessage) => void (posted.push(m), onPost(m, p)),
    kill: () => ((p.killed = true), p.emit("exit", 1), true),
  });

  return p;
};

const buildSvc = (homeDirectory: string, scope: Scope.Closeable) => {
  let seq = 0;

  // SAFETY: DesktopLocalMirror reads only platform, homeDirectory, and dirname from DesktopEnvironment.
  const envSvc = {
    platform: "linux",
    homeDirectory,
    dirname: "/tmp/dist",
  } as DesktopEnvironment.DesktopEnvironment["Service"];

  const uuidV4 = () =>
    Effect.sync(() => `00000000-0000-4000-8000-${String(++seq).padStart(12, "0")}`);

  const deps = Layer.mergeAll(
    Layer.succeed(
      DesktopEnvironment.DesktopEnvironment,
      DesktopEnvironment.DesktopEnvironment.of(envSvc),
    ),
    Layer.mock(ElectronWindow.ElectronWindow, {}),
    Layer.mock(SecureRandom.SecureRandom, { uuidV4 }),
  );

  return Layer.buildWithScope(DesktopLocalMirror.layer.pipe(Layer.provide(deps)), scope).pipe(
    Effect.map((c) => Context.get(c, DesktopLocalMirror.DesktopLocalMirror)),
  );
};

const STATS = {
  totalBytes: 0,
  configuredCapBytes: 0,
  effectiveCapBytes: 0,
  freeDiskBytes: null,
  mirrorCount: 7,
  singleFileCount: 0,
  pinnedCount: 0,
  dirtyCount: 0,
  conflictedCount: 0,
  standbyCount: 0,
  pendingTrashCount: 0,
  entries: [],
};

const OPEN_OK = {
  ok: true,
  localPath: "/tmp/m",
  syncedFiles: 1,
  skippedLargeFiles: 0,
  conflictCount: 0,
  readOnly: false,
  launchWave: 1,
  backgroundSyncing: false,
  hydrationSource: "pack",
};

describe("DesktopLocalMirror", () => {
  it.live("sweeps single files on quit and enforces Audit 3 L1 respawn + stale exit guard", () =>
    Effect.gen(function* () {
      const tmp = yield* Effect.promise(() =>
        NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-lm-")),
      );

      yield* Effect.ensuring(
        Effect.gen(function* () {
          const procs: FakeProc[] = [];
          let [cacheRoot, swept] = ["", false];
          let cache!: ReturnType<typeof createLocalMirrorCacheManager>;
          let resolveReopen!: () => void;
          const reopened = new Promise<void>((r) => void (resolveReopen = r));
          forkMock.mockImplementation((_p: string, args: readonly string[]) => {
            if (!cache)
              cache = createLocalMirrorCacheManager({
                cacheRoot: (cacheRoot = args[0] ?? ""),
                platform: "linux",
                sweepSingleFilesOnQuit: true,
              });

            const p = makeProc((m, self) => {
              if (m.type === "rpc" && m.method === "openWorkspace") {
                self.emit("message", { type: "rpc-result", rpcId: m.rpcId, value: OPEN_OK });

                if (procs.length >= 2) resolveReopen();
              } else if (m.type === "rpc" && m.method === "getCacheStats")
                queueMicrotask(() =>
                  self.emit("message", { type: "rpc-result", rpcId: m.rpcId, value: STATS }),
                );
              else if (m.type === "shutdown")
                void cache
                  .runEvictionSweep({ trigger: "quit" })
                  .then(() => !self.killed && ((swept = true), self.emit("exit", 0)));
            });

            return (procs.push(p), p);
          });
          const s = yield* Scope.make();
          const svc = yield* buildSvc(tmp, s);
          const e1 = EnvironmentId.make("e1");
          expect((yield* svc.openWorkspace({ environmentId: e1, workspaceRoot: "/r" })).ok).toBe(
            true,
          );
          // Audit 3 L1: auto-respawn + reopen active workspaces; stale exit must not fail newer RPCs.
          procs[0]!.emit("exit", 137);
          yield* Effect.promise(() => reopened);
          expect(
            procs.length === 2 &&
              procs[1]!.posted.some((m) => m.type === "rpc" && m.method === "openWorkspace"),
          ).toBe(true);
          const statsFiber = yield* Effect.forkChild(svc.getCacheStats());
          procs[0]!.emit("exit", 137);
          expect((yield* Fiber.join(statsFiber)).mirrorCount).toBe(7);
          yield* Effect.promise(async () => {
            await cache.initialize();
            const f = NodePath.join(cacheRoot, "f", "e1", "r.md");
            await NodeFSP.mkdir(NodePath.dirname(f), { recursive: true });
            await NodeFSP.writeFile(f, "hi");
            await cache.recordOpen({
              kind: "single-file",
              environmentId: e1,
              workspaceRoot: "/r",
              relativePath: "r.md",
              localPath: f,
              sizeBytes: 2,
            });
          });
          yield* Scope.close(s, Exit.void);
          expect(
            swept &&
              !procs[1]!.killed &&
              (yield* Effect.promise(() => cache.getCacheStats())).singleFileCount === 0,
          ).toBe(true);
        }),
        Effect.promise(() => NodeFSP.rm(tmp, { recursive: true, force: true })),
      );
    }),
  );

  it.effect("force-kills a hung worker after the shutdown grace timeout", () =>
    Effect.gen(function* () {
      let proc!: FakeProc;
      forkMock.mockImplementationOnce(
        () =>
          (proc = makeProc(
            (m, p) =>
              void (
                m.type === "rpc" &&
                m.method === "getCacheStats" &&
                p.emit("message", { type: "rpc-result", rpcId: m.rpcId, value: STATS })
              ),
          )),
      );
      const scope = yield* Scope.make();
      yield* (yield* buildSvc("/tmp/wino-hung", scope)).getCacheStats();
      const closeFiber = yield* Effect.forkChild(Scope.close(scope, Exit.void));
      yield* Effect.yieldNow;
      expect(proc.killed).toBe(false);
      yield* TestClock.adjust("5 seconds");
      yield* Fiber.join(closeFiber);
      expect(proc.killed).toBe(true);
    }),
  );
});
