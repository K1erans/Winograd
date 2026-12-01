// @effect-diagnostics nodeBuiltinImport:off -- Spawns the bundled Electron UtilityProcess worker relative to __dirname.
import * as NodePath from "node:path";

import Electron from "electron";
import type {
  DesktopLocalMirrorAccessCredentials,
  DesktopLocalMirrorAccessRequest,
  DesktopLocalMirrorCloseFileInput,
  DesktopLocalMirrorFileStatus,
  DesktopLocalMirrorMaterializeFileInput,
  DesktopLocalMirrorMaterializeFileResult,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as IpcChannels from "../ipc/channels.ts";
import { resolveLocalMirrorCacheRoot } from "./LocalMirrorCacheLayout.ts";
import type {
  LocalMirrorMainToWorkerMessage,
  LocalMirrorWorkerToMainMessage,
} from "./LocalMirrorWorkerProtocol.ts";

const ACCESS_TIMEOUT = "15 seconds";
const RPC_TIMEOUT = "30 seconds";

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
    readonly resolveAccess: (
      requestId: string,
      access: DesktopLocalMirrorAccessCredentials | null,
    ) => Effect.Effect<void>;
  }
>()("@t3tools/desktop/localMirror/DesktopLocalMirror") {}

const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const random = yield* SecureRandom.SecureRandom;
  const services = yield* Effect.context<never>();
  const runFork = Effect.runForkWith(services);

  const cacheRoot = resolveLocalMirrorCacheRoot({
    platform: environment.platform,
    homeDir: environment.homeDirectory,
  });

  let worker: Electron.UtilityProcess | null = null;
  let lastStatuses: readonly DesktopLocalMirrorFileStatus[] = [];

  const pendingMaterialize = new Map<
    string,
    Deferred.Deferred<DesktopLocalMirrorMaterializeFileResult>
  >();

  const pendingClose = new Map<string, Deferred.Deferred<void>>();

  const pendingList = new Map<string, Deferred.Deferred<readonly DesktopLocalMirrorFileStatus[]>>();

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

    if (message.type === "status-change") {
      lastStatuses = message.statuses;
      runFork(
        electronWindow
          .sendAll(IpcChannels.LOCAL_MIRROR_STATUS_CHANGE_CHANNEL, message.statuses)
          .pipe(Effect.ignoreCause),
      );

      return;
    }

    if (message.type === "access-request") {
      const deferred = Deferred.makeUnsafe<DesktopLocalMirrorAccessCredentials | null>();
      pendingAccess.set(message.requestId, deferred);

      const requestPayload: DesktopLocalMirrorAccessRequest = {
        requestId: message.requestId,
        environmentId: message.environmentId,
        method: message.method,
        path: message.path,
      };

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

  const resolveAccess: DesktopLocalMirror["Service"]["resolveAccess"] = Effect.fn(
    "DesktopLocalMirror.resolveAccess",
  )(function* (requestId, access) {
    const deferred = pendingAccess.get(requestId);

    if (deferred !== undefined) {
      pendingAccess.delete(requestId);
      yield* Deferred.succeed(deferred, access);
    }
  });

  return DesktopLocalMirror.of({
    materializeFile,
    closeFile,
    listStatus,
    resolveAccess,
  });
});

export const layer = Layer.effect(DesktopLocalMirror, make);
