// @effect-diagnostics nodeBuiltinImport:off -- Spawns the bundled Electron UtilityProcess worker relative to __dirname.
import * as NodePath from "node:path";

import Electron from "electron";
import type {
  DesktopLocalMirrorAccessCredentials,
  DesktopLocalMirrorAccessRequest,
  DesktopLocalMirrorCloseFileInput,
  DesktopLocalMirrorFileStatus,
  DesktopLocalMirrorGetMirrorStateInput,
  DesktopLocalMirrorMaterializeFileInput,
  DesktopLocalMirrorMaterializeFileResult,
  DesktopLocalMirrorOpenWorkspaceInput,
  DesktopLocalMirrorOpenWorkspaceResult,
  DesktopLocalMirrorRouteUpdateInput,
  DesktopLocalMirrorStopMirrorInput,
  DesktopLocalMirrorWorkspaceStatus,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SecureRandom from "effect/crypto/SecureRandom";
import type * as Types from "effect/Types";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as ElectronPowerMonitor from "../electron/ElectronPowerMonitor.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as IpcChannels from "../ipc/channels.ts";
import { resolveLocalMirrorCacheRoot } from "./LocalMirrorCacheLayout.ts";
import type {
  LocalMirrorMainToWorkerMessage,
  LocalMirrorWorkerToMainMessage,
} from "./LocalMirrorWorkerProtocol.ts";

const ACCESS_TIMEOUT = "15 seconds";
const RPC_TIMEOUT = "30 seconds";
const WORKSPACE_OPEN_TIMEOUT = "120 seconds";

function postToWorker(proc: Electron.UtilityProcess, message: LocalMirrorMainToWorkerMessage) {
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Electron UtilityProcess IPC does not take a window targetOrigin.
  proc.postMessage(message);
}

export class DesktopLocalMirror extends Context.Service<
  DesktopLocalMirror,
  {
    readonly materializeFile: (
      input: DesktopLocalMirrorMaterializeFileInput,
    ) => Effect.Effect<DesktopLocalMirrorMaterializeFileResult>;
    readonly closeFile: (input: DesktopLocalMirrorCloseFileInput) => Effect.Effect<void>;
    readonly listStatus: () => Effect.Effect<readonly DesktopLocalMirrorFileStatus[]>;
    readonly openWorkspace: (
      input: DesktopLocalMirrorOpenWorkspaceInput,
    ) => Effect.Effect<DesktopLocalMirrorOpenWorkspaceResult>;
    readonly stopMirror: (input: DesktopLocalMirrorStopMirrorInput) => Effect.Effect<void>;
    readonly getMirrorState: (
      input: DesktopLocalMirrorGetMirrorStateInput,
    ) => Effect.Effect<DesktopLocalMirrorWorkspaceStatus | null>;
    readonly listMirrors: () => Effect.Effect<readonly DesktopLocalMirrorWorkspaceStatus[]>;
    readonly resolveAccess: (
      requestId: string,
      access: DesktopLocalMirrorAccessCredentials | null,
    ) => Effect.Effect<void>;
    readonly notifyRouteChange: (input: DesktopLocalMirrorRouteUpdateInput) => Effect.Effect<void>;
  }
>()("@t3tools/desktop/localMirror/DesktopLocalMirror") {}

const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const powerMonitor = yield* Effect.serviceOption(ElectronPowerMonitor.ElectronPowerMonitor);
  const random = yield* SecureRandom.SecureRandom;
  const services = yield* Effect.context<never>();
  const runFork = Effect.runForkWith(services);

  const cacheRoot = resolveLocalMirrorCacheRoot({
    platform: environment.platform,
    homeDir: environment.homeDirectory,
  });

  let worker: Electron.UtilityProcess | null = null;
  let lastStatuses: readonly DesktopLocalMirrorFileStatus[] = [];
  let lastMirrors: readonly DesktopLocalMirrorWorkspaceStatus[] = [];

  const pendingMaterialize = new Map<
    string,
    Deferred.Deferred<DesktopLocalMirrorMaterializeFileResult>
  >();

  const pendingClose = new Map<string, Deferred.Deferred<void>>();

  const pendingList = new Map<string, Deferred.Deferred<readonly DesktopLocalMirrorFileStatus[]>>();

  const pendingOpenWorkspace = new Map<
    string,
    Deferred.Deferred<DesktopLocalMirrorOpenWorkspaceResult>
  >();

  const pendingStopMirror = new Map<string, Deferred.Deferred<void>>();

  const pendingGetMirrorState = new Map<
    string,
    Deferred.Deferred<DesktopLocalMirrorWorkspaceStatus | null>
  >();

  const pendingListMirrors = new Map<
    string,
    Deferred.Deferred<readonly DesktopLocalMirrorWorkspaceStatus[]>
  >();

  const pendingAccess = new Map<
    string,
    Deferred.Deferred<DesktopLocalMirrorAccessCredentials | null>
  >();

  const failPendingOnExit = () => {
    for (const deferred of pendingMaterialize.values()) {
      Deferred.doneUnsafe(
        deferred,
        Exit.succeed<DesktopLocalMirrorMaterializeFileResult>({
          ok: false,
          code: "sync-failed",
          message: "Local Mirror worker exited unexpectedly.",
        }),
      );
    }

    pendingMaterialize.clear();

    for (const deferred of pendingClose.values()) {
      Deferred.doneUnsafe(deferred, Exit.void);
    }

    pendingClose.clear();

    for (const deferred of pendingList.values()) {
      Deferred.doneUnsafe(deferred, Exit.succeed(lastStatuses));
    }

    pendingList.clear();

    for (const deferred of pendingOpenWorkspace.values()) {
      Deferred.doneUnsafe(
        deferred,
        Exit.succeed<DesktopLocalMirrorOpenWorkspaceResult>({
          ok: false,
          code: "sync-failed",
          message: "Local Mirror worker exited unexpectedly.",
        }),
      );
    }

    pendingOpenWorkspace.clear();

    for (const deferred of pendingStopMirror.values()) {
      Deferred.doneUnsafe(deferred, Exit.void);
    }

    pendingStopMirror.clear();

    for (const deferred of pendingGetMirrorState.values()) {
      Deferred.doneUnsafe(deferred, Exit.succeed(null));
    }

    pendingGetMirrorState.clear();

    for (const deferred of pendingListMirrors.values()) {
      Deferred.doneUnsafe(deferred, Exit.succeed(lastMirrors));
    }

    pendingListMirrors.clear();
  };

  const handleWorkerMessage = (message: LocalMirrorWorkerToMainMessage) => {
    if (message.type === "materialize-file-result") {
      const deferred = pendingMaterialize.get(message.rpcId);

      if (deferred) {
        pendingMaterialize.delete(message.rpcId);
        Deferred.doneUnsafe(deferred, Exit.succeed(message.result));
      }

      return;
    }

    if (message.type === "close-file-result") {
      const deferred = pendingClose.get(message.rpcId);

      if (deferred) {
        pendingClose.delete(message.rpcId);
        Deferred.doneUnsafe(deferred, Exit.void);
      }

      return;
    }

    if (message.type === "list-status-result") {
      const deferred = pendingList.get(message.rpcId);

      if (deferred) {
        pendingList.delete(message.rpcId);
        Deferred.doneUnsafe(deferred, Exit.succeed(message.statuses));
      }

      return;
    }

    if (message.type === "open-workspace-result") {
      const deferred = pendingOpenWorkspace.get(message.rpcId);

      if (deferred) {
        pendingOpenWorkspace.delete(message.rpcId);
        Deferred.doneUnsafe(deferred, Exit.succeed(message.result));
      }

      return;
    }

    if (message.type === "stop-mirror-result") {
      const deferred = pendingStopMirror.get(message.rpcId);

      if (deferred) {
        pendingStopMirror.delete(message.rpcId);
        Deferred.doneUnsafe(deferred, Exit.void);
      }

      return;
    }

    if (message.type === "get-mirror-state-result") {
      const deferred = pendingGetMirrorState.get(message.rpcId);

      if (deferred) {
        pendingGetMirrorState.delete(message.rpcId);
        Deferred.doneUnsafe(deferred, Exit.succeed(message.mirror));
      }

      return;
    }

    if (message.type === "list-mirrors-result") {
      const deferred = pendingListMirrors.get(message.rpcId);

      if (deferred) {
        pendingListMirrors.delete(message.rpcId);
        Deferred.doneUnsafe(deferred, Exit.succeed(message.mirrors));
      }

      return;
    }

    if (message.type === "status-change") {
      lastStatuses = message.statuses;
      runFork(
        electronWindow
          .sendAll(IpcChannels.LOCAL_MIRROR_STATUS_CHANGE_CHANNEL, message.statuses)
          .pipe(Effect.ignoreCause),
      );

      return;
    }

    if (message.type === "mirror-state-change") {
      lastMirrors = message.mirrors;
      runFork(
        electronWindow
          .sendAll(IpcChannels.LOCAL_MIRROR_MIRROR_STATE_CHANGE_CHANNEL, message.mirrors)
          .pipe(Effect.ignoreCause),
      );

      return;
    }

    if (message.type === "access-request") {
      const deferred = Deferred.makeUnsafe<DesktopLocalMirrorAccessCredentials | null>();
      pendingAccess.set(message.requestId, deferred);

      const requestPayload: Types.Mutable<DesktopLocalMirrorAccessRequest> = {
        requestId: message.requestId,
        environmentId: message.environmentId,
        method: message.method,
        path: message.path,
      };

      if (message.forceRefresh === true) {
        requestPayload.forceRefresh = true;
      }

      runFork(
        Effect.gen(function* () {
          yield* electronWindow
            .sendAll(IpcChannels.LOCAL_MIRROR_ACCESS_REQUEST_CHANNEL, requestPayload)
            .pipe(Effect.ignoreCause);

          const resolved = yield* Deferred.await(deferred).pipe(
            Effect.timeoutOption(ACCESS_TIMEOUT),
          );

          pendingAccess.delete(message.requestId);

          const response: LocalMirrorMainToWorkerMessage = {
            type: "access-response",
            requestId: message.requestId,
            access: Option.getOrNull(resolved),
          };

          if (worker !== null) {
            postToWorker(worker, response);
          }
        }).pipe(Effect.ignoreCause),
      );
    }
  };

  const ensureWorker = Effect.sync(() => {
    if (worker !== null) return worker;

    const workerPath = NodePath.join(environment.dirname, "localMirror", "LocalMirrorWorker.cjs");

    const spawned = Electron.utilityProcess.fork(workerPath, [cacheRoot], {
      serviceName: "Winograd Local Mirror",
    });

    spawned.on("message", (raw) => {
      // SAFETY: LocalMirrorWorker only posts LocalMirrorWorkerToMainMessage frames over parentPort.
      handleWorkerMessage(raw as LocalMirrorWorkerToMainMessage);
    });
    spawned.on("exit", () => {
      if (worker === spawned) {
        worker = null;
      }

      failPendingOnExit();
    });

    worker = spawned;

    return spawned;
  });

  if (Option.isSome(powerMonitor)) {
    yield* powerMonitor.value.onSimpleEvent("suspend", () => {
      if (worker !== null) {
        postToWorker(worker, { type: "system-suspend" });
      }
    });

    yield* powerMonitor.value.onSimpleEvent("resume", () => {
      if (worker !== null) {
        postToWorker(worker, { type: "system-resume" });
      }
    });
  }

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      if (worker !== null) {
        try {
          postToWorker(worker, { type: "shutdown" });
        } catch {
          // Worker already exited.
        }

        worker.kill();
        worker = null;
      }

      for (const deferred of pendingAccess.values()) {
        Deferred.doneUnsafe(deferred, Exit.succeed(null));
      }

      pendingAccess.clear();
      failPendingOnExit();
    }),
  );

  const materializeFile: DesktopLocalMirror["Service"]["materializeFile"] = Effect.fn(
    "DesktopLocalMirror.materializeFile",
  )(function* (input) {
    const proc = yield* ensureWorker;
    const rpcId = yield* random.uuidV4();
    const deferred = yield* Deferred.make<DesktopLocalMirrorMaterializeFileResult>();
    pendingMaterialize.set(rpcId, deferred);

    postToWorker(proc, {
      type: "materialize-file",
      rpcId,
      input,
    });

    const result = yield* Deferred.await(deferred).pipe(
      Effect.timeoutOption(RPC_TIMEOUT),
      Effect.ensuring(Effect.sync(() => pendingMaterialize.delete(rpcId))),
    );

    return Option.getOrElse(result, (): DesktopLocalMirrorMaterializeFileResult => ({
      ok: false,
      code: "sync-failed",
      message: "Timed out waiting for Local Mirror worker.",
    }));
  });

  const closeFile: DesktopLocalMirror["Service"]["closeFile"] = Effect.fn(
    "DesktopLocalMirror.closeFile",
  )(function* (input) {
    if (worker === null) return;
    const proc = worker;
    const rpcId = yield* random.uuidV4();
    const deferred = yield* Deferred.make<void>();
    pendingClose.set(rpcId, deferred);

    postToWorker(proc, {
      type: "close-file",
      rpcId,
      input,
    });

    yield* Deferred.await(deferred).pipe(
      Effect.timeoutOption(RPC_TIMEOUT),
      Effect.ensuring(Effect.sync(() => pendingClose.delete(rpcId))),
    );
  });

  const listStatus: DesktopLocalMirror["Service"]["listStatus"] = Effect.fn(
    "DesktopLocalMirror.listStatus",
  )(function* () {
    if (worker === null) return lastStatuses;
    const proc = worker;
    const rpcId = yield* random.uuidV4();
    const deferred = yield* Deferred.make<readonly DesktopLocalMirrorFileStatus[]>();
    pendingList.set(rpcId, deferred);

    postToWorker(proc, {
      type: "list-status",
      rpcId,
    });

    const result = yield* Deferred.await(deferred).pipe(
      Effect.timeoutOption(RPC_TIMEOUT),
      Effect.ensuring(Effect.sync(() => pendingList.delete(rpcId))),
    );

    return Option.getOrElse(result, () => lastStatuses);
  });

  const openWorkspace: DesktopLocalMirror["Service"]["openWorkspace"] = Effect.fn(
    "DesktopLocalMirror.openWorkspace",
  )(function* (input) {
    const proc = yield* ensureWorker;
    const rpcId = yield* random.uuidV4();
    const deferred = yield* Deferred.make<DesktopLocalMirrorOpenWorkspaceResult>();
    pendingOpenWorkspace.set(rpcId, deferred);

    postToWorker(proc, {
      type: "open-workspace",
      rpcId,
      input,
    });

    const result = yield* Deferred.await(deferred).pipe(
      Effect.timeoutOption(WORKSPACE_OPEN_TIMEOUT),
      Effect.ensuring(Effect.sync(() => pendingOpenWorkspace.delete(rpcId))),
    );

    return Option.getOrElse(result, (): DesktopLocalMirrorOpenWorkspaceResult => ({
      ok: false,
      code: "sync-failed",
      message: "Timed out waiting for Local Mirror workspace sync.",
    }));
  });

  const stopMirror: DesktopLocalMirror["Service"]["stopMirror"] = Effect.fn(
    "DesktopLocalMirror.stopMirror",
  )(function* (input) {
    if (worker === null) return;
    const proc = worker;
    const rpcId = yield* random.uuidV4();
    const deferred = yield* Deferred.make<void>();
    pendingStopMirror.set(rpcId, deferred);

    postToWorker(proc, {
      type: "stop-mirror",
      rpcId,
      input,
    });

    yield* Deferred.await(deferred).pipe(
      Effect.timeoutOption(RPC_TIMEOUT),
      Effect.ensuring(Effect.sync(() => pendingStopMirror.delete(rpcId))),
    );
  });

  const getMirrorState: DesktopLocalMirror["Service"]["getMirrorState"] = Effect.fn(
    "DesktopLocalMirror.getMirrorState",
  )(function* (input) {
    if (worker === null) {
      return (
        lastMirrors.find(
          (m) => m.environmentId === input.environmentId && m.workspaceRoot === input.workspaceRoot,
        ) ?? null
      );
    }

    const proc = worker;
    const rpcId = yield* random.uuidV4();
    const deferred = yield* Deferred.make<DesktopLocalMirrorWorkspaceStatus | null>();
    pendingGetMirrorState.set(rpcId, deferred);

    postToWorker(proc, {
      type: "get-mirror-state",
      rpcId,
      input,
    });

    const result = yield* Deferred.await(deferred).pipe(
      Effect.timeoutOption(RPC_TIMEOUT),
      Effect.ensuring(Effect.sync(() => pendingGetMirrorState.delete(rpcId))),
    );

    return Option.getOrNull(result);
  });

  const listMirrors: DesktopLocalMirror["Service"]["listMirrors"] = Effect.fn(
    "DesktopLocalMirror.listMirrors",
  )(function* () {
    if (worker === null) return lastMirrors;
    const proc = worker;
    const rpcId = yield* random.uuidV4();
    const deferred = yield* Deferred.make<readonly DesktopLocalMirrorWorkspaceStatus[]>();
    pendingListMirrors.set(rpcId, deferred);

    postToWorker(proc, {
      type: "list-mirrors",
      rpcId,
    });

    const result = yield* Deferred.await(deferred).pipe(
      Effect.timeoutOption(RPC_TIMEOUT),
      Effect.ensuring(Effect.sync(() => pendingListMirrors.delete(rpcId))),
    );

    return Option.getOrElse(result, () => lastMirrors);
  });

  const resolveAccess: DesktopLocalMirror["Service"]["resolveAccess"] = Effect.fn(
    "DesktopLocalMirror.resolveAccess",
  )(function* (requestId, access) {
    const deferred = pendingAccess.get(requestId);

    if (deferred !== undefined) {
      pendingAccess.delete(requestId);
      yield* Deferred.succeed(deferred, access);
    }
  });

  const notifyRouteChange: DesktopLocalMirror["Service"]["notifyRouteChange"] = Effect.fn(
    "DesktopLocalMirror.notifyRouteChange",
  )(function* (input) {
    yield* Effect.sync(() => {
      if (worker === null) return;
      postToWorker(worker, { type: "route-change", input });
    });
  });

  return DesktopLocalMirror.of({
    materializeFile,
    closeFile,
    listStatus,
    openWorkspace,
    stopMirror,
    getMirrorState,
    listMirrors,
    resolveAccess,
    notifyRouteChange,
  });
});

export const layer = Layer.effect(DesktopLocalMirror, make);
