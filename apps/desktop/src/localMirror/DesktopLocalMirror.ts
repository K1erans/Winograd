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
import * as IpcChannels from "../ipc/channels.ts";
import * as DesktopClientSettings from "../settings/DesktopClientSettings.ts";
import { resolveLocalMirrorCacheRoot } from "./LocalMirrorCacheLayout.ts";
import { DEFAULT_LOCAL_MIRROR_DIAGNOSTICS_CAPACITY } from "./LocalMirrorDiagnostics.ts";
import type {
  LocalMirrorMainToWorkerMessage,
  LocalMirrorWorkerNotifyMap,
  LocalMirrorWorkerNotifyMethod,
  LocalMirrorWorkerRpcMap,
  LocalMirrorWorkerRpcMethod,
  LocalMirrorWorkerToMainMessage,
} from "./LocalMirrorWorkerProtocol.ts";

const EXIT_MSG = "Local Mirror worker exited unexpectedly.";
const mirrorKey = (envId: string, root: string) => `${envId}\0${root}`;

const errObj = <Code extends "sync-failed" | "read-failed" | "not-found">(
  code: Code,
  message: string,
) => ({ ok: false as const, code, message });

const notRunning = () => errObj("not-found", "Local Mirror worker is not running.");

const postToWorker = (proc: Electron.UtilityProcess, msg: LocalMirrorMainToWorkerMessage) => {
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Electron UtilityProcess IPC does not take a window targetOrigin.
  proc.postMessage(msg);
};

const emptyStats = (
  cap = DEFAULT_LOCAL_MIRROR_MAX_CACHE_BYTES,
): C.DesktopLocalMirrorCacheStats => ({
  totalBytes: 0,
  configuredCapBytes: cap,
  effectiveCapBytes: cap,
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

type RpcFn<M extends LocalMirrorWorkerRpcMethod> = LocalMirrorWorkerRpcMap[M][0] extends undefined
  ? () => Effect.Effect<LocalMirrorWorkerRpcMap[M][1]>
  : (input: LocalMirrorWorkerRpcMap[M][0]) => Effect.Effect<LocalMirrorWorkerRpcMap[M][1]>;

export class DesktopLocalMirror extends Context.Service<
  DesktopLocalMirror,
  {
    readonly materializeFile: RpcFn<"materialize-file">;
    readonly downloadSkippedFile: RpcFn<"download-skipped-file">;
    readonly closeFile: RpcFn<"close-file">;
    readonly listStatus: RpcFn<"list-status">;
    readonly openWorkspace: RpcFn<"open-workspace">;
    readonly cancelOpenWorkspace: (i: C.DesktopLocalMirrorOpenControlInput) => Effect.Effect<void>;
    readonly openWorkspaceNow: (i: C.DesktopLocalMirrorOpenControlInput) => Effect.Effect<void>;
    readonly stopMirror: RpcFn<"stop-mirror">;
    readonly pauseMirror: RpcFn<"pause-mirror">;
    readonly resumeMirror: RpcFn<"resume-mirror">;
    readonly getDiagnostics: RpcFn<"get-diagnostics">;
    readonly getMirrorState: RpcFn<"get-mirror-state">;
    readonly listMirrors: RpcFn<"list-mirrors">;
    readonly listConflicts: RpcFn<"list-conflicts">;
    readonly getConflictDiff: RpcFn<"get-conflict-diff">;
    readonly resolveConflict: RpcFn<"resolve-conflict">;
    readonly confirmMassDelete: RpcFn<"confirm-mass-delete">;
    readonly abortMassDelete: RpcFn<"abort-mass-delete">;
    readonly pinMirror: RpcFn<"pin-mirror">;
    readonly removeMirror: RpcFn<"remove-mirror">;
    readonly clearCache: (
      i?: C.DesktopLocalMirrorClearCacheInput,
    ) => Effect.Effect<C.DesktopLocalMirrorClearCacheResult>;
    readonly getCacheStats: () => Effect.Effect<C.DesktopLocalMirrorCacheStats>;
    readonly purgeEnvironment: RpcFn<"purge-environment">;
    readonly notifyWorktreeDeleted: RpcFn<"notify-worktree-deleted">;
    readonly resolveAccess: (
      requestId: string,
      access: C.DesktopLocalMirrorAccessCredentials | null,
    ) => Effect.Effect<void>;
    readonly notifyRouteChange: (i: C.DesktopLocalMirrorRouteUpdateInput) => Effect.Effect<void>;
    readonly prewarmProject: RpcFn<"prewarm-project">;
    readonly prewarmWorktree: RpcFn<"prewarm-worktree">;
    readonly cancelPrewarm: (i?: C.DesktopLocalMirrorCancelPrewarmInput) => Effect.Effect<void>;
    readonly setPrewarmEnabled: (
      i: C.DesktopLocalMirrorSetPrewarmEnabledInput,
    ) => Effect.Effect<void>;
  }
>()("@t3tools/desktop/localMirror/DesktopLocalMirror") {}

const make = Effect.gen(function* () {
  const [environment, electronWindow, powerMonitor, random, clientSettings] = [
    yield* DesktopEnvironment.DesktopEnvironment,
    yield* ElectronWindow.ElectronWindow,
    yield* Effect.serviceOption(ElectronPowerMonitor.ElectronPowerMonitor),
    yield* SecureRandom.SecureRandom,
    yield* Effect.serviceOption(DesktopClientSettings.DesktopClientSettings),
  ];

  const runFork = Effect.runForkWith(yield* Effect.context<never>());

  const cacheRoot = resolveLocalMirrorCacheRoot({
    platform: environment.platform,
    homeDir: environment.homeDirectory,
  });

  let worker: Electron.UtilityProcess | null = null;
  let workerExitDef: Deferred.Deferred<void> | null = null;
  let [shuttingDown, crashRecoveries] = [false, 0];
  let prewarmOverride: boolean | null = null;
  let lastStatuses: readonly C.DesktopLocalMirrorFileStatus[] = [];
  let lastMirrors: readonly C.DesktopLocalMirrorWorkspaceStatus[] = [];

  type RpcResultValue = LocalMirrorWorkerRpcMap[LocalMirrorWorkerRpcMethod][1];

  const pendingRpcs = new Map<
    string,
    {
      readonly proc: Electron.UtilityProcess;
      readonly resolve: (v: RpcResultValue) => void;
      readonly onExit: () => void;
    }
  >();

  const pendingAccess = new Map<
    string,
    Deferred.Deferred<C.DesktopLocalMirrorAccessCredentials | null>
  >();

  const activeWorkspaces = new Map<string, C.DesktopLocalMirrorOpenWorkspaceInput>();

  const notify = <M extends LocalMirrorWorkerNotifyMethod>(
    method: M,
    input: LocalMirrorWorkerNotifyMap[M],
    proc = worker,
  ) => {
    if (proc)
      // SAFETY: method and input are correlated by LocalMirrorWorkerNotifyMap[M].
      postToWorker(proc, { type: "notify", method, input } as LocalMirrorMainToWorkerMessage);
  };

  const failPending = (target: Electron.UtilityProcess | null) => {
    for (const [id, e] of pendingRpcs)
      if (!target || e.proc === target) {
        pendingRpcs.delete(id);
        e.onExit();
      }
  };

  const broadcast = (
    ch: string,
    payload:
      | readonly C.DesktopLocalMirrorFileStatus[]
      | readonly C.DesktopLocalMirrorWorkspaceStatus[]
      | C.DesktopLocalMirrorOpenProgress,
  ) => runFork(electronWindow.sendAll(ch, payload).pipe(Effect.ignoreCause));

  const readPolicy = Effect.gen(function* () {
    const s = Option.getOrUndefined(
      Option.isSome(clientSettings)
        ? yield* clientSettings.value.get.pipe(Effect.orElseSucceed(() => Option.none()))
        : Option.none(),
    );

    return {
      configuredCapBytes: s?.localMirrorMaxCacheBytes ?? DEFAULT_LOCAL_MIRROR_MAX_CACHE_BYTES,
      autoEvict: s?.localMirrorAutoEvict ?? true,
      sweepSingleFilesOnQuit: s?.localMirrorSweepSingleFilesOnQuit ?? true,
      prewarmEnabled: s?.localMirrorPrewarmEnabled ?? true,
    };
  });

  const onMessage = (msg: LocalMirrorWorkerToMainMessage) => {
    crashRecoveries = 0;

    if (msg.type === "rpc-result") {
      const e = pendingRpcs.get(msg.rpcId);

      if (e) {
        pendingRpcs.delete(msg.rpcId);
        // SAFETY: Worker only posts typed LocalMirrorWorkerRpcMap[M][1] values in rpc-result messages.
        e.resolve(msg.value as RpcResultValue);
      }
    } else if (msg.type === "status-change")
      broadcast(IpcChannels.LOCAL_MIRROR_STATUS_CHANGE_CHANNEL, (lastStatuses = msg.statuses));
    else if (msg.type === "mirror-state-change")
      broadcast(IpcChannels.LOCAL_MIRROR_MIRROR_STATE_CHANGE_CHANNEL, (lastMirrors = msg.mirrors));
    else if (msg.type === "open-progress")
      broadcast(IpcChannels.LOCAL_MIRROR_OPEN_PROGRESS_CHANNEL, msg.progress);
    else if (msg.type === "access-request") {
      const def = Deferred.makeUnsafe<C.DesktopLocalMirrorAccessCredentials | null>();
      pendingAccess.set(msg.requestId, def);

      const req: C.DesktopLocalMirrorAccessRequest = msg.forceRefresh
        ? {
            requestId: msg.requestId,
            environmentId: msg.environmentId,
            method: msg.method,
            path: msg.path,
            forceRefresh: true,
          }
        : {
            requestId: msg.requestId,
            environmentId: msg.environmentId,
            method: msg.method,
            path: msg.path,
          };

      runFork(
        Effect.gen(function* () {
          yield* electronWindow
            .sendAll(IpcChannels.LOCAL_MIRROR_ACCESS_REQUEST_CHANNEL, req)
            .pipe(Effect.ignoreCause);
          const res = yield* Deferred.await(def).pipe(Effect.timeoutOption("15 seconds"));
          pendingAccess.delete(msg.requestId);

          if (worker)
            postToWorker(worker, {
              type: "access-response",
              requestId: msg.requestId,
              access: Option.getOrNull(res),
            });
        }).pipe(Effect.ignoreCause),
      );
    }
  };

  const ensureWorker = Effect.sync(() => {
    if (worker) return worker;

    const spawned = Electron.utilityProcess.fork(
      NodePath.join(environment.dirname, "localMirror", "LocalMirrorWorker.cjs"),
      [cacheRoot],
      {
        serviceName: "Winograd Local Mirror",
        execArgv: ["--max-old-space-size=128", "--max-semi-space-size=4"],
      },
    );

    const exitDef = Deferred.makeUnsafe<void>();
    spawned.on("message", (raw) => {
      // SAFETY: LocalMirrorWorker only posts LocalMirrorWorkerToMainMessage payloads.
      onMessage(raw as LocalMirrorWorkerToMainMessage);
    });
    spawned.on("exit", () => {
      Deferred.doneUnsafe(exitDef, Exit.void);
      failPending(spawned);

      // Audit 3 L1: ignore stale exits from workers already replaced by a newer spawn.
      if (worker !== spawned) return;
      [worker, workerExitDef] = [null, null];

      if (!shuttingDown && activeWorkspaces.size > 0 && crashRecoveries < 3) {
        crashRecoveries += 1;
        const list = [...activeWorkspaces.entries()];
        runFork(
          Effect.gen(function* () {
            for (const [k, i] of list)
              if (!shuttingDown && activeWorkspaces.has(k)) yield* openWorkspace(i);
          }).pipe(Effect.ignoreCause),
        );
      }
    });
    [worker, workerExitDef] = [spawned, exitDef];
    runFork(
      readPolicy.pipe(
        Effect.tap((p) =>
          Effect.sync(() => {
            if (worker !== spawned) return;
            notify("configure-cache", p, spawned);
            notify("set-prewarm-enabled", prewarmOverride ?? p.prewarmEnabled, spawned);
          }),
        ),
        Effect.ignoreCause,
      ),
    );

    return spawned;
  });

  const callRpc = Effect.fn("DesktopLocalMirror.callRpc")(function* <
    M extends LocalMirrorWorkerRpcMethod,
  >(
    method: M,
    input: LocalMirrorWorkerRpcMap[M][0],
    spawn: boolean,
    onExit: () => LocalMirrorWorkerRpcMap[M][1],
    onTimeout: () => LocalMirrorWorkerRpcMap[M][1] = onExit,
    timeout: "30 seconds" | "120 seconds" = "30 seconds",
    onUnavailable?: () => LocalMirrorWorkerRpcMap[M][1],
  ) {
    const proc = spawn ? yield* ensureWorker : worker;

    if (!proc) return (onUnavailable ?? onExit)();

    const [rpcId, def] = [
      yield* random.uuidV4(),
      yield* Deferred.make<LocalMirrorWorkerRpcMap[M][1]>(),
    ];

    pendingRpcs.set(rpcId, {
      proc,
      resolve: (v) => {
        // SAFETY: Worker replies to rpcId with LocalMirrorWorkerRpcMap[M][1].
        Deferred.doneUnsafe(def, Exit.succeed(v as LocalMirrorWorkerRpcMap[M][1]));
      },
      onExit: () => Deferred.doneUnsafe(def, Exit.succeed(onExit())),
    });
    // SAFETY: method and input are correlated by LocalMirrorWorkerRpcMap[M].
    postToWorker(proc, { type: "rpc", rpcId, method, input } as LocalMirrorMainToWorkerMessage);

    return Option.getOrElse(
      yield* Deferred.await(def).pipe(
        Effect.timeoutOption(timeout),
        Effect.ensuring(Effect.sync(() => pendingRpcs.delete(rpcId))),
      ),
      onTimeout,
    );
  });

  const rpc = <M extends LocalMirrorWorkerRpcMethod>(
    method: M,
    spawn: boolean,
    onExit: () => LocalMirrorWorkerRpcMap[M][1],
    onTimeout: () => LocalMirrorWorkerRpcMap[M][1] = onExit,
    timeout: "30 seconds" | "120 seconds" = "30 seconds",
    onUnavailable?: (i: LocalMirrorWorkerRpcMap[M][0]) => LocalMirrorWorkerRpcMap[M][1],
  ) =>
    Effect.fn(`DesktopLocalMirror.${method}`)((input: LocalMirrorWorkerRpcMap[M][0]) =>
      callRpc(
        method,
        input,
        spawn,
        onExit,
        onTimeout,
        timeout,
        onUnavailable ? () => onUnavailable(input) : undefined,
      ),
    );

  const syncRpc = <
    M extends
      | "materialize-file"
      | "download-skipped-file"
      | "resolve-conflict"
      | "confirm-mass-delete"
      | "abort-mass-delete",
  >(
    method: M,
    spawn: boolean,
    timeoutMsg: string,
    timeout: "30 seconds" | "120 seconds" = "30 seconds",
  ) =>
    rpc(
      method,
      spawn,
      () => errObj("sync-failed", EXIT_MSG),
      () => errObj("sync-failed", timeoutMsg),
      timeout,
      spawn ? undefined : notRunning,
    );

  const noArgRpc = <M extends "list-status" | "get-diagnostics" | "list-mirrors">(
    method: M,
    fallback: () => LocalMirrorWorkerRpcMap[M][1],
  ) => Effect.fn(`DesktopLocalMirror.${method}`)(() => callRpc(method, undefined, false, fallback));

  const notifyRpc = <M extends LocalMirrorWorkerNotifyMethod>(method: M) =>
    Effect.fn(`DesktopLocalMirror.${method}`)((input: LocalMirrorWorkerNotifyMap[M]) =>
      Effect.sync(() => notify(method, input)),
    );

  if (Option.isSome(powerMonitor)) {
    yield* powerMonitor.value.onSimpleEvent("suspend", () => notify("system-suspend", undefined));
    yield* powerMonitor.value.onSimpleEvent("resume", () => notify("system-resume", undefined));
  }

  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      shuttingDown = true;

      for (const d of pendingAccess.values()) Deferred.doneUnsafe(d, Exit.succeed(null));
      pendingAccess.clear();
      const [running, exitDef] = [worker, workerExitDef];

      if (running) {
        const posted = yield* Effect.try({
          try: () => (postToWorker(running, { type: "shutdown" }), true),
          catch: () => false,
        }).pipe(Effect.orElseSucceed(() => false));

        const clean =
          posted && exitDef
            ? Option.isSome(yield* Deferred.await(exitDef).pipe(Effect.timeoutOption("3 seconds")))
            : false;

        if (!clean && worker === running) running.kill();

        if (worker === running) [worker, workerExitDef] = [null, null];
      }

      failPending(null);
    }),
  );

  const findLast = (envId: C.EnvironmentId, root: string) =>
    lastMirrors.find((m) => m.environmentId === envId && m.workspaceRoot === root) ?? null;

  const openWorkspace = Effect.fn("DesktopLocalMirror.openWorkspace")(function* (
    i: C.DesktopLocalMirrorOpenWorkspaceInput,
  ) {
    const res = yield* callRpc(
      "open-workspace",
      i,
      true,
      () => errObj("sync-failed", EXIT_MSG),
      () => errObj("sync-failed", "Timed out waiting for Local Mirror workspace sync."),
      "120 seconds",
    );

    if (res.ok) activeWorkspaces.set(mirrorKey(i.environmentId, i.workspaceRoot), i);

    return res;
  });

  const prewarm = <M extends "prewarm-project" | "prewarm-worktree">(
    method: M,
    msg: string,
    timeout: "30 seconds" | "120 seconds" = "30 seconds",
  ) =>
    Effect.fn(`DesktopLocalMirror.${method}`)(function* (i: LocalMirrorWorkerRpcMap[M][0]) {
      if (!(prewarmOverride ?? (yield* readPolicy).prewarmEnabled))
        return { status: "skipped-disabled" as const };

      return yield* callRpc(
        method,
        i,
        true,
        () => ({ status: "cancelled" as const }),
        () => ({ status: "cancelled" as const, reason: msg }),
        timeout,
      );
    });

  return DesktopLocalMirror.of({
    materializeFile: syncRpc(
      "materialize-file",
      true,
      "Timed out waiting for Local Mirror worker.",
    ),
    downloadSkippedFile: syncRpc(
      "download-skipped-file",
      true,
      "Timed out downloading skipped file.",
      "120 seconds",
    ),
    closeFile: rpc("close-file", false, () => undefined),
    listStatus: noArgRpc("list-status", () => lastStatuses),
    openWorkspace,
    cancelOpenWorkspace: notifyRpc("cancel-open-workspace"),
    openWorkspaceNow: notifyRpc("open-workspace-now"),
    stopMirror: Effect.fn("DesktopLocalMirror.stopMirror")(function* (i) {
      activeWorkspaces.delete(mirrorKey(i.environmentId, i.workspaceRoot));
      yield* callRpc("stop-mirror", i, false, () => undefined);
    }),
    pauseMirror: rpc("pause-mirror", false, () => false),
    resumeMirror: rpc("resume-mirror", false, () => false),
    getDiagnostics: noArgRpc("get-diagnostics", () => ({
      capacity: DEFAULT_LOCAL_MIRROR_DIAGNOSTICS_CAPACITY,
      recordedCount: 0,
      droppedCount: 0,
      activeMirrorCount: lastMirrors.length,
      activeSingleFileCount: lastStatuses.length,
      activeConflictCount: lastMirrors.reduce((s, m) => s + m.conflicts.length, 0),
      totalSkippedLargeFiles: lastMirrors.reduce((s, m) => s + m.skippedLargeFiles, 0),
      echoesAbsorbed: 0,
      watcherOverflows: 0,
      lastRttMs: null,
      avgRttMs: null,
      lastWaveTimings: null,
      entries: [],
    })),
    getMirrorState: rpc(
      "get-mirror-state",
      false,
      () => null,
      () => null,
      "30 seconds",
      (i) => findLast(i.environmentId, i.workspaceRoot),
    ),
    listMirrors: noArgRpc("list-mirrors", () => lastMirrors),
    listConflicts: rpc(
      "list-conflicts",
      false,
      () => [],
      () => [],
      "30 seconds",
      (i) => findLast(i.environmentId, i.workspaceRoot)?.conflicts ?? [],
    ),
    getConflictDiff: rpc(
      "get-conflict-diff",
      false,
      () => errObj("read-failed", EXIT_MSG),
      () => errObj("read-failed", "Timed out reading conflict diff."),
      "30 seconds",
      notRunning,
    ),
    resolveConflict: syncRpc("resolve-conflict", false, "Timed out resolving conflict."),
    confirmMassDelete: syncRpc(
      "confirm-mass-delete",
      false,
      "Timed out confirming mass delete.",
      "120 seconds",
    ),
    abortMassDelete: syncRpc(
      "abort-mass-delete",
      false,
      "Timed out reverting mass delete.",
      "120 seconds",
    ),
    pinMirror: rpc("pin-mirror", true, () => false),
    removeMirror: Effect.fn("DesktopLocalMirror.removeMirror")(function* (i) {
      activeWorkspaces.delete(mirrorKey(i.environmentId, i.workspaceRoot));

      return yield* callRpc("remove-mirror", i, true, () => ({
        removed: false,
        action: "not-found",
        reclaimedBytes: 0,
      }));
    }),
    clearCache: Effect.fn("DesktopLocalMirror.clearCache")((i) =>
      callRpc("clear-cache", i, true, () => ({
        removedCount: 0,
        recycledCount: 0,
        skippedCount: 0,
        reclaimedBytes: 0,
      })),
    ),
    getCacheStats: Effect.fn("DesktopLocalMirror.getCacheStats")(function* () {
      const p = yield* readPolicy;
      notify("configure-cache", p, yield* ensureWorker);

      return yield* callRpc(
        "get-cache-stats",
        p.configuredCapBytes,
        true,
        () => emptyStats(),
        () => emptyStats(p.configuredCapBytes),
      );
    }),
    purgeEnvironment: Effect.fn("DesktopLocalMirror.purgeEnvironment")(function* (i) {
      for (const [k, ws] of activeWorkspaces)
        if (ws.environmentId === i.environmentId) activeWorkspaces.delete(k);

      return yield* callRpc("purge-environment", i, true, () => ({
        environmentId: i.environmentId,
        purgedCount: 0,
        reclaimedBytes: 0,
        preservedCount: 0,
        recoveryDirPath: null,
        preservedEntries: [],
        warning: null,
      }));
    }),
    notifyWorktreeDeleted: rpc("notify-worktree-deleted", true, () => ({ action: "not-found" })),
    resolveAccess: Effect.fn("DesktopLocalMirror.resolveAccess")(function* (id, access) {
      const d = pendingAccess.get(id);

      if (d) {
        pendingAccess.delete(id);
        yield* Deferred.succeed(d, access);
      }
    }),
    notifyRouteChange: notifyRpc("route-change"),
    prewarmProject: prewarm(
      "prewarm-project",
      "Timed out waiting for project pre-warm.",
      "120 seconds",
    ),
    prewarmWorktree: prewarm("prewarm-worktree", "Timed out waiting for worktree pre-warm."),
    cancelPrewarm: notifyRpc("cancel-prewarm"),
    setPrewarmEnabled: Effect.fn("DesktopLocalMirror.setPrewarmEnabled")(({ enabled }) =>
      Effect.sync(() => {
        prewarmOverride = enabled;
        notify("set-prewarm-enabled", enabled);
      }),
    ),
  });
});

export const layer = Layer.effect(DesktopLocalMirror, make);
