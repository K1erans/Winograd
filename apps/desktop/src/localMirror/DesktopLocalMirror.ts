// @effect-diagnostics nodeBuiltinImport:off -- Spawns the bundled Electron UtilityProcess worker relative to __dirname.
import * as NodePath from "node:path";

import Electron from "electron";
import { DEFAULT_LOCAL_MIRROR_MAX_CACHE_BYTES } from "@t3tools/contracts";
import type * as C from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as ElectronPowerMonitor from "../electron/ElectronPowerMonitor.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as Ch from "../ipc/channels.ts";
import * as DesktopClientSettings from "../settings/DesktopClientSettings.ts";
import { resolveLocalMirrorCacheRoot } from "./localMirrorShared.ts";
import { createLocalMirrorDiagnostics } from "./LocalMirrorDiagnostics.ts";

type CM = typeof import("@t3tools/contracts");

type S<K extends string> = `DesktopLocalMirror${K}Schema` extends keyof CM
  ? CM[`DesktopLocalMirror${K}Schema`] extends { readonly Type: infer A }
    ? A
    : never
  : never;

type Pair<B extends string> = [S<`${B}Input`>, S<`${B}Result`>];

export interface LocalMirrorWorkerRpcMap {
  readonly materializeFile: Pair<"MaterializeFile">;
  readonly downloadSkippedFile: [S<"DownloadSkippedFileInput">, S<"MaterializeFileResult">];
  readonly closeFile: [S<"CloseFileInput">, void];
  readonly listStatus: [undefined, readonly S<"FileStatus">[]];
  readonly openWorkspace: Pair<"OpenWorkspace">;
  readonly stopMirror: [S<"StopMirrorInput">, void];
  readonly pauseMirror: [S<"PauseMirrorInput">, boolean];
  readonly resumeMirror: [S<"ResumeMirrorInput">, boolean];
  readonly getDiagnostics: [undefined, S<"DiagnosticsSnapshot">];
  readonly getMirrorState: [S<"GetMirrorStateInput">, S<"WorkspaceStatus"> | null];
  readonly listMirrors: [undefined, readonly S<"WorkspaceStatus">[]];
  readonly listConflicts: [S<"ListConflictsInput">, readonly S<"WorkspaceConflict">[]];
  readonly getConflictDiff: Pair<"ConflictDiff">;
  readonly resolveConflict: Pair<"ResolveConflict">;
  readonly confirmMassDelete: Pair<"CircuitBreakerAction">;
  readonly abortMassDelete: Pair<"CircuitBreakerAction">;
  readonly pinMirror: [S<"PinMirrorInput">, boolean];
  readonly removeMirror: Pair<"RemoveMirror">;
  readonly clearCache: [S<"ClearCacheInput"> | undefined, S<"ClearCacheResult">];
  readonly getCacheStats: [number | undefined, S<"CacheStats">];
  readonly purgeEnvironment: Pair<"PurgeEnvironment">;
  readonly notifyWorktreeDeleted: Pair<"NotifyWorktreeDeleted">;
  readonly prewarmProject: [S<"PrewarmProjectInput">, S<"PrewarmResult">];
  readonly prewarmWorktree: [S<"PrewarmWorktreeInput">, S<"PrewarmResult">];
}

export interface LocalMirrorWorkerNotifyMap {
  readonly configureCache: {
    readonly configuredCapBytes?: number;
    readonly autoEvict?: boolean;
    readonly sweepSingleFilesOnQuit?: boolean;
  };
  readonly cancelOpenWorkspace: S<"OpenControlInput">;
  readonly openWorkspaceNow: S<"OpenControlInput">;
  readonly notifyRouteChange: S<"RouteUpdateInput">;
  readonly cancelPrewarm: S<"CancelPrewarmInput"> | undefined;
  readonly setPrewarmEnabled: boolean;
  readonly systemSuspend: undefined;
  readonly systemResume: undefined;
}

type RpcM = keyof LocalMirrorWorkerRpcMap;

type NotifyM = keyof LocalMirrorWorkerNotifyMap;

type RpcVal = LocalMirrorWorkerRpcMap[RpcM][1];

export type LocalMirrorMainToWorkerMessage =
  | {
      readonly [M in RpcM]: {
        readonly type: "rpc";
        readonly rpcId: string;
        readonly method: M;
        readonly input: LocalMirrorWorkerRpcMap[M][0];
      };
    }[RpcM]
  | {
      readonly [M in NotifyM]: {
        readonly type: "notify";
        readonly method: M;
        readonly input: LocalMirrorWorkerNotifyMap[M];
      };
    }[NotifyM]
  | {
      readonly type: "access-response";
      readonly requestId: string;
      readonly access: S<"AccessCredentials"> | null;
    }
  | { readonly type: "shutdown" };

export type LocalMirrorWorkerToMainMessage =
  | { readonly type: "rpc-result"; readonly rpcId: string; readonly value: unknown }
  | {
      readonly type: "access-request";
      readonly requestId: string;
      readonly environmentId: C.EnvironmentId;
      readonly method: "GET" | "PUT" | "POST" | "DELETE" | "WS";
      readonly path: string;
      readonly forceRefresh?: boolean | undefined;
    }
  | { readonly type: "status-change"; readonly statuses: readonly S<"FileStatus">[] }
  | { readonly type: "mirror-state-change"; readonly mirrors: readonly S<"WorkspaceStatus">[] }
  | { readonly type: "open-progress"; readonly progress: S<"OpenProgress"> };

const EXIT_MSG = "Local Mirror worker exited unexpectedly.";
const ZERO_RM = { removed: false, action: "not-found" as const, reclaimedBytes: 0 };
const ZERO_CLEAR = { removedCount: 0, recycledCount: 0, skippedCount: 0, reclaimedBytes: 0 };

const mKey = (i: { environmentId: string; workspaceRoot: string }) =>
  `${i.environmentId}\0${i.workspaceRoot}`;

const err = <K extends "sync-failed" | "read-failed" | "not-found">(code: K, message: string) => ({
  ok: false as const,
  code,
  message,
});

const notRun = () => err("not-found", "Local Mirror worker is not running.");

const postTo = (proc: Electron.UtilityProcess, msg: LocalMirrorMainToWorkerMessage) => {
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Electron UtilityProcess IPC does not take a window targetOrigin.
  proc.postMessage(msg);
};

const emptyStats = (c = DEFAULT_LOCAL_MIRROR_MAX_CACHE_BYTES): C.DesktopLocalMirrorCacheStats => ({
  totalBytes: 0,
  configuredCapBytes: c,
  effectiveCapBytes: c,
  freeDiskBytes: null,
  mirrorCount: 0,
  singleFileCount: 0,
  pinnedCount: 0,
  dirtyCount: 0,
  conflictedCount: 0,
  standbyCount: 0,
  pendingTrashCount: 0,
  entries: [],
});

type RpcFn<M extends RpcM> = LocalMirrorWorkerRpcMap[M][0] extends undefined
  ? () => Effect.Effect<LocalMirrorWorkerRpcMap[M][1]>
  : undefined extends LocalMirrorWorkerRpcMap[M][0]
    ? (input?: LocalMirrorWorkerRpcMap[M][0]) => Effect.Effect<LocalMirrorWorkerRpcMap[M][1]>
    : (input: LocalMirrorWorkerRpcMap[M][0]) => Effect.Effect<LocalMirrorWorkerRpcMap[M][1]>;

type DesktopLocalMirrorService = Omit<{ readonly [M in RpcM]: RpcFn<M> }, "getCacheStats"> & {
  readonly [M in "cancelOpenWorkspace" | "openWorkspaceNow" | "notifyRouteChange"]: (
    i: LocalMirrorWorkerNotifyMap[M],
  ) => Effect.Effect<void>;
} & {
  readonly getCacheStats: () => Effect.Effect<C.DesktopLocalMirrorCacheStats>;
  readonly cancelPrewarm: (i?: S<"CancelPrewarmInput">) => Effect.Effect<void>;
  readonly setPrewarmEnabled: (i: S<"SetPrewarmEnabledInput">) => Effect.Effect<void>;
  readonly resolveAccess: (
    id: string,
    access: S<"AccessCredentials"> | null,
  ) => Effect.Effect<void>;
};

export class DesktopLocalMirror extends Context.Service<
  DesktopLocalMirror,
  DesktopLocalMirrorService
>()("@t3tools/desktop/localMirror/DesktopLocalMirror") {}

const make = Effect.gen(function* () {
  const [env, win, random, power, settings] = [
    yield* DesktopEnvironment.DesktopEnvironment,
    yield* ElectronWindow.ElectronWindow,
    yield* SecureRandom.SecureRandom,
    yield* Effect.serviceOption(ElectronPowerMonitor.ElectronPowerMonitor),
    yield* Effect.serviceOption(DesktopClientSettings.DesktopClientSettings),
  ];

  const runFork = Effect.runForkWith(yield* Effect.context<never>());

  const cacheRoot = resolveLocalMirrorCacheRoot({
    platform: env.platform,
    homeDir: env.homeDirectory,
  });

  let worker: Electron.UtilityProcess | null = null;
  let exitDef: Deferred.Deferred<void> | null = null;
  let [shuttingDown, crashes] = [false, 0];
  let prewarmOverride: boolean | null = null;
  let lastStatuses: readonly S<"FileStatus">[] = [];
  let lastMirrors: readonly S<"WorkspaceStatus">[] = [];

  const pendingRpcs = new Map<
    string,
    { proc: Electron.UtilityProcess; resolve: (v: RpcVal) => void; onExit: () => void }
  >();

  const pendingAccess = new Map<string, Deferred.Deferred<S<"AccessCredentials"> | null>>();
  const activeWs = new Map<string, S<"OpenWorkspaceInput">>();

  const notify = <M extends NotifyM>(
    method: M,
    input: LocalMirrorWorkerNotifyMap[M],
    proc = worker,
  ) => {
    if (proc)
      // SAFETY: method and input are correlated by LocalMirrorWorkerNotifyMap[M].
      postTo(proc, { type: "notify", method, input } as LocalMirrorMainToWorkerMessage);
  };

  const failPending = (target: Electron.UtilityProcess | null) =>
    [...pendingRpcs].forEach(
      ([id, e]) => (!target || e.proc === target) && void (pendingRpcs.delete(id), e.onExit()),
    );

  const broadcast = (
    ch: string,
    p: readonly S<"FileStatus">[] | readonly S<"WorkspaceStatus">[] | S<"OpenProgress">,
  ) => runFork(win.sendAll(ch, p).pipe(Effect.ignoreCause));

  const readPolicy = Effect.gen(function* () {
    const s = Option.isSome(settings)
      ? Option.getOrUndefined(
          yield* settings.value.get.pipe(Effect.orElseSucceed(() => Option.none())),
        )
      : undefined;

    return {
      configuredCapBytes: s?.localMirrorMaxCacheBytes ?? DEFAULT_LOCAL_MIRROR_MAX_CACHE_BYTES,
      autoEvict: s?.localMirrorAutoEvict ?? true,
      sweepSingleFilesOnQuit: s?.localMirrorSweepSingleFilesOnQuit ?? true,
      prewarmEnabled: s?.localMirrorPrewarmEnabled ?? true,
    };
  });

  const onMessage = (msg: LocalMirrorWorkerToMainMessage) => {
    crashes = 0;

    if (msg.type === "rpc-result") {
      const e = pendingRpcs.get(msg.rpcId);

      if (e) {
        pendingRpcs.delete(msg.rpcId);
        // SAFETY: Worker only posts typed LocalMirrorWorkerRpcMap[M][1] values in rpc-result messages.
        e.resolve(msg.value as RpcVal);
      }
    } else if (msg.type === "status-change")
      broadcast(Ch.LOCAL_MIRROR_STATUS_CHANGE_CHANNEL, (lastStatuses = msg.statuses));
    else if (msg.type === "mirror-state-change")
      broadcast(Ch.LOCAL_MIRROR_MIRROR_STATE_CHANGE_CHANNEL, (lastMirrors = msg.mirrors));
    else if (msg.type === "open-progress")
      broadcast(Ch.LOCAL_MIRROR_OPEN_PROGRESS_CHANNEL, msg.progress);
    else if (msg.type === "access-request") {
      const def = Deferred.makeUnsafe<S<"AccessCredentials"> | null>();
      pendingAccess.set(msg.requestId, def);
      const { type: _t, ...req } = msg;
      runFork(
        Effect.gen(function* () {
          yield* win.sendAll(Ch.LOCAL_MIRROR_ACCESS_REQUEST_CHANNEL, req).pipe(Effect.ignoreCause);
          const res = yield* Deferred.await(def).pipe(Effect.timeoutOption("15 seconds"));
          pendingAccess.delete(msg.requestId);
          void (
            worker &&
            postTo(worker, {
              type: "access-response",
              requestId: msg.requestId,
              access: Option.getOrNull(res),
            })
          );
        }).pipe(Effect.ignoreCause),
      );
    }
  };

  const ensureWorker = Effect.sync(() => {
    if (worker) return worker;

    const spawned = Electron.utilityProcess.fork(
      NodePath.join(env.dirname, "localMirror", "LocalMirrorWorker.cjs"),
      [cacheRoot],
      {
        serviceName: "Winograd Local Mirror",
        execArgv: ["--max-old-space-size=128", "--max-semi-space-size=4"],
      },
    );

    const ed = Deferred.makeUnsafe<void>();
    // SAFETY: LocalMirrorWorker only posts LocalMirrorWorkerToMainMessage payloads.
    spawned.on("message", (raw) => onMessage(raw as LocalMirrorWorkerToMainMessage));
    spawned.on("exit", () => {
      void (Deferred.doneUnsafe(ed, Exit.void), failPending(spawned));

      // Audit 3 L1: ignore stale exits from workers already replaced by a newer spawn.
      if (worker !== spawned) return;
      [worker, exitDef] = [null, null];

      if (!shuttingDown && activeWs.size > 0 && crashes < 3) {
        crashes += 1;
        const list = [...activeWs.entries()];
        runFork(
          Effect.gen(function* () {
            for (const [k, i] of list)
              if (!shuttingDown && activeWs.has(k)) yield* openWorkspace(i);
          }).pipe(Effect.ignoreCause),
        );
      }
    });
    [worker, exitDef] = [spawned, ed];
    runFork(
      readPolicy.pipe(
        Effect.tap((p) =>
          Effect.sync(
            () =>
              void (
                worker === spawned &&
                (notify("configureCache", p, spawned),
                notify("setPrewarmEnabled", prewarmOverride ?? p.prewarmEnabled, spawned))
              ),
          ),
        ),
        Effect.ignoreCause,
      ),
    );

    return spawned;
  });

  const callRpc = Effect.fn("DesktopLocalMirror.callRpc")(function* <M extends RpcM>(
    method: M,
    input: LocalMirrorWorkerRpcMap[M][0],
    spawn: boolean,
    onExit: () => LocalMirrorWorkerRpcMap[M][1],
    opts?: {
      onTimeout?: () => LocalMirrorWorkerRpcMap[M][1];
      long?: boolean;
      onUnavail?: () => LocalMirrorWorkerRpcMap[M][1];
    },
  ) {
    const proc = spawn ? yield* ensureWorker : worker;

    if (!proc) return (opts?.onUnavail ?? onExit)();

    const [rpcId, def] = [
      yield* random.uuidV4(),
      yield* Deferred.make<LocalMirrorWorkerRpcMap[M][1]>(),
    ];

    pendingRpcs.set(rpcId, {
      proc,
      // SAFETY: Worker replies to rpcId with LocalMirrorWorkerRpcMap[M][1].
      resolve: (v) => Deferred.doneUnsafe(def, Exit.succeed(v as LocalMirrorWorkerRpcMap[M][1])),
      onExit: () => Deferred.doneUnsafe(def, Exit.succeed(onExit())),
    });
    // SAFETY: method and input are correlated by LocalMirrorWorkerRpcMap[M].
    postTo(proc, { type: "rpc", rpcId, method, input } as LocalMirrorMainToWorkerMessage);

    return Option.getOrElse(
      yield* Deferred.await(def).pipe(
        Effect.timeoutOption(opts?.long ? "120 seconds" : "30 seconds"),
        Effect.ensuring(Effect.sync(() => pendingRpcs.delete(rpcId))),
      ),
      opts?.onTimeout ?? onExit,
    );
  });

  const rpc = <M extends RpcM>(
    method: M,
    spawn: boolean,
    fb: () => LocalMirrorWorkerRpcMap[M][1],
    unavail?: (i: LocalMirrorWorkerRpcMap[M][0]) => LocalMirrorWorkerRpcMap[M][1],
  ) =>
    Effect.fn(`DesktopLocalMirror.${method}`)((i: LocalMirrorWorkerRpcMap[M][0]) =>
      callRpc(method, i, spawn, fb, unavail ? { onUnavail: () => unavail(i) } : undefined),
    );

  const syncRpc = <
    M extends
      | "materializeFile"
      | "downloadSkippedFile"
      | "resolveConflict"
      | "confirmMassDelete"
      | "abortMassDelete",
  >(
    method: M,
    spawn: boolean,
    msg: string,
    long = false,
  ) =>
    Effect.fn(`DesktopLocalMirror.${method}`)((i: LocalMirrorWorkerRpcMap[M][0]) =>
      callRpc(method, i, spawn, () => err("sync-failed", EXIT_MSG), {
        onTimeout: () => err("sync-failed", msg),
        long,
        ...(spawn ? undefined : { onUnavail: notRun }),
      }),
    );

  const noArg = <M extends "listStatus" | "getDiagnostics" | "listMirrors">(
    method: M,
    fb: () => LocalMirrorWorkerRpcMap[M][1],
  ) => Effect.fn(`DesktopLocalMirror.${method}`)(() => callRpc(method, undefined, false, fb));

  const notifyRpc = <M extends NotifyM>(method: M) =>
    Effect.fn(`DesktopLocalMirror.${method}`)((i: LocalMirrorWorkerNotifyMap[M]) =>
      Effect.sync(() => notify(method, i)),
    );

  const prewarm = <M extends "prewarmProject" | "prewarmWorktree">(
    method: M,
    msg: string,
    long = false,
  ) =>
    Effect.fn(`DesktopLocalMirror.${method}`)(function* (i: LocalMirrorWorkerRpcMap[M][0]) {
      return !(prewarmOverride ?? (yield* readPolicy).prewarmEnabled)
        ? { status: "skipped-disabled" as const }
        : yield* callRpc(method, i, true, () => ({ status: "cancelled" as const }), {
            onTimeout: () => ({ status: "cancelled" as const, reason: msg }),
            long,
          });
    });

  if (Option.isSome(power)) {
    yield* power.value.onSimpleEvent("suspend", () => notify("systemSuspend", undefined));
    yield* power.value.onSimpleEvent("resume", () => notify("systemResume", undefined));
  }

  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      shuttingDown = true;
      [...pendingAccess.values()].forEach((d) => Deferred.doneUnsafe(d, Exit.succeed(null)));
      pendingAccess.clear();
      const [running, ed] = [worker, exitDef];

      if (running) {
        const posted = yield* Effect.try({
          try: () => (postTo(running, { type: "shutdown" }), true),
          catch: () => false,
        }).pipe(Effect.orElseSucceed(() => false));

        const clean =
          posted &&
          ed &&
          Option.isSome(yield* Deferred.await(ed).pipe(Effect.timeoutOption("3 seconds")));

        if (worker === running) void (!clean && running.kill(), ([worker, exitDef] = [null, null]));
      }

      failPending(null);
    }),
  );

  const findLast = (i: { environmentId: C.EnvironmentId; workspaceRoot: string }) =>
    lastMirrors.find(
      (m) => m.environmentId === i.environmentId && m.workspaceRoot === i.workspaceRoot,
    ) ?? null;

  const openWorkspace = Effect.fn("DesktopLocalMirror.openWorkspace")(function* (
    i: S<"OpenWorkspaceInput">,
  ) {
    const res = yield* callRpc("openWorkspace", i, true, () => err("sync-failed", EXIT_MSG), {
      onTimeout: () => err("sync-failed", "Timed out waiting for workspace sync."),
      long: true,
    });

    return (void (res.ok && activeWs.set(mKey(i), i)), res);
  });

  return DesktopLocalMirror.of({
    materializeFile: syncRpc("materializeFile", true, "Timed out materializing file."),
    downloadSkippedFile: syncRpc("downloadSkippedFile", true, "Timed out downloading file.", true),
    closeFile: rpc("closeFile", false, () => undefined),
    listStatus: noArg("listStatus", () => lastStatuses),
    openWorkspace,
    cancelOpenWorkspace: notifyRpc("cancelOpenWorkspace"),
    openWorkspaceNow: notifyRpc("openWorkspaceNow"),
    stopMirror: Effect.fn("DesktopLocalMirror.stopMirror")(
      (i) => (activeWs.delete(mKey(i)), callRpc("stopMirror", i, false, () => undefined)),
    ),
    pauseMirror: rpc("pauseMirror", false, () => false),
    resumeMirror: rpc("resumeMirror", false, () => false),
    getDiagnostics: noArg("getDiagnostics", () =>
      createLocalMirrorDiagnostics().snapshot({
        activeMirrorCount: lastMirrors.length,
        activeSingleFileCount: lastStatuses.length,
        activeConflictCount: lastMirrors.reduce((s, m) => s + m.conflicts.length, 0),
        totalSkippedLargeFiles: lastMirrors.reduce((s, m) => s + m.skippedLargeFiles, 0),
      }),
    ),
    getMirrorState: rpc("getMirrorState", false, () => null, findLast),
    listMirrors: noArg("listMirrors", () => lastMirrors),
    listConflicts: rpc(
      "listConflicts",
      false,
      () => [],
      (i) => findLast(i)?.conflicts ?? [],
    ),
    getConflictDiff: Effect.fn("DesktopLocalMirror.getConflictDiff")((i) =>
      callRpc("getConflictDiff", i, false, () => err("read-failed", EXIT_MSG), {
        onTimeout: () => err("read-failed", "Timed out."),
        onUnavail: notRun,
      }),
    ),
    resolveConflict: syncRpc("resolveConflict", false, "Timed out resolving conflict."),
    confirmMassDelete: syncRpc("confirmMassDelete", false, "Timed out confirming delete.", true),
    abortMassDelete: syncRpc("abortMassDelete", false, "Timed out reverting delete.", true),
    pinMirror: rpc("pinMirror", true, () => false),
    removeMirror: Effect.fn("DesktopLocalMirror.removeMirror")(
      (i) => (activeWs.delete(mKey(i)), callRpc("removeMirror", i, true, () => ZERO_RM)),
    ),
    clearCache: rpc("clearCache", true, () => ZERO_CLEAR),
    getCacheStats: Effect.fn("DesktopLocalMirror.getCacheStats")(function* () {
      const p = yield* readPolicy;
      notify("configureCache", p, yield* ensureWorker);

      return yield* callRpc("getCacheStats", p.configuredCapBytes, true, () => emptyStats(), {
        onTimeout: () => emptyStats(p.configuredCapBytes),
      });
    }),
    purgeEnvironment: Effect.fn("DesktopLocalMirror.purgeEnvironment")((i) => {
      [...activeWs].forEach(
        ([k, ws]) => void (ws.environmentId === i.environmentId && activeWs.delete(k)),
      );

      return callRpc("purgeEnvironment", i, true, () => ({
        environmentId: i.environmentId,
        purgedCount: 0,
        reclaimedBytes: 0,
        preservedCount: 0,
        recoveryDirPath: null,
        preservedEntries: [],
        warning: null,
      }));
    }),
    notifyWorktreeDeleted: rpc("notifyWorktreeDeleted", true, () => ({
      action: "not-found" as const,
    })),
    resolveAccess: Effect.fn("DesktopLocalMirror.resolveAccess")(function* (id, access) {
      const d = pendingAccess.get(id);

      if (d) void (pendingAccess.delete(id), yield* Deferred.succeed(d, access));
    }),
    notifyRouteChange: notifyRpc("notifyRouteChange"),
    prewarmProject: prewarm("prewarmProject", "Timed out pre-warming project.", true),
    prewarmWorktree: prewarm("prewarmWorktree", "Timed out pre-warming worktree."),
    cancelPrewarm: notifyRpc("cancelPrewarm"),
    setPrewarmEnabled: Effect.fn("DesktopLocalMirror.setPrewarmEnabled")(({ enabled }) =>
      Effect.sync(() => void ((prewarmOverride = enabled), notify("setPrewarmEnabled", enabled))),
    ),
  });
});

export const layer = Layer.effect(DesktopLocalMirror, make);
