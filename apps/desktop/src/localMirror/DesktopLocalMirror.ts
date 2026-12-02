// @effect-diagnostics nodeBuiltinImport:off -- Spawns the bundled Electron UtilityProcess worker relative to __dirname.
import * as NodePath from "node:path";

import Electron from "electron";
import {
  DEFAULT_LOCAL_MIRROR_MAX_CACHE_BYTES,
  type DesktopLocalMirrorAccessCredentials,
  type DesktopLocalMirrorAccessRequest,
  type DesktopLocalMirrorCacheStats,
  type DesktopLocalMirrorCancelPrewarmInput,
  type DesktopLocalMirrorCircuitBreakerActionInput,
  type DesktopLocalMirrorCircuitBreakerActionResult,
  type DesktopLocalMirrorClearCacheInput,
  type DesktopLocalMirrorClearCacheResult,
  type DesktopLocalMirrorCloseFileInput,
  type DesktopLocalMirrorConflictDiffInput,
  type DesktopLocalMirrorConflictDiffResult,
  type DesktopLocalMirrorDiagnosticsSnapshot,
  type DesktopLocalMirrorDownloadSkippedFileInput,
  type DesktopLocalMirrorFileStatus,
  type DesktopLocalMirrorGetMirrorStateInput,
  type DesktopLocalMirrorListConflictsInput,
  type DesktopLocalMirrorMaterializeFileInput,
  type DesktopLocalMirrorMaterializeFileResult,
  type DesktopLocalMirrorNotifyWorktreeDeletedInput,
  type DesktopLocalMirrorNotifyWorktreeDeletedResult,
  type DesktopLocalMirrorOpenControlInput,
  type DesktopLocalMirrorOpenWorkspaceInput,
  type DesktopLocalMirrorOpenWorkspaceResult,
  type DesktopLocalMirrorPauseMirrorInput,
  type DesktopLocalMirrorPinMirrorInput,
  type DesktopLocalMirrorPrewarmProjectInput,
  type DesktopLocalMirrorPrewarmResult,
  type DesktopLocalMirrorPrewarmWorktreeInput,
  type DesktopLocalMirrorPurgeEnvironmentInput,
  type DesktopLocalMirrorPurgeEnvironmentResult,
  type DesktopLocalMirrorRemoveMirrorInput,
  type DesktopLocalMirrorRemoveMirrorResult,
  type DesktopLocalMirrorResolveConflictInput,
  type DesktopLocalMirrorResolveConflictResult,
  type DesktopLocalMirrorResumeMirrorInput,
  type DesktopLocalMirrorRouteUpdateInput,
  type DesktopLocalMirrorSetPrewarmEnabledInput,
  type DesktopLocalMirrorStopMirrorInput,
  type DesktopLocalMirrorWorkspaceConflict,
  type DesktopLocalMirrorWorkspaceStatus,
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
import * as DesktopClientSettings from "../settings/DesktopClientSettings.ts";
import { resolveLocalMirrorCacheRoot } from "./LocalMirrorCacheLayout.ts";
import { DEFAULT_LOCAL_MIRROR_DIAGNOSTICS_CAPACITY } from "./LocalMirrorDiagnostics.ts";
import type {
  LocalMirrorMainToWorkerMessage,
  LocalMirrorWorkerToMainMessage,
} from "./LocalMirrorWorkerProtocol.ts";

const ACCESS_TIMEOUT = "15 seconds";
const RPC_TIMEOUT = "30 seconds";
const WORKSPACE_OPEN_TIMEOUT = "120 seconds";
const SHUTDOWN_GRACE_TIMEOUT = "3 seconds";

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
    readonly downloadSkippedFile: (
      input: DesktopLocalMirrorDownloadSkippedFileInput,
    ) => Effect.Effect<DesktopLocalMirrorMaterializeFileResult>;
    readonly closeFile: (input: DesktopLocalMirrorCloseFileInput) => Effect.Effect<void>;
    readonly listStatus: () => Effect.Effect<readonly DesktopLocalMirrorFileStatus[]>;
    readonly openWorkspace: (
      input: DesktopLocalMirrorOpenWorkspaceInput,
    ) => Effect.Effect<DesktopLocalMirrorOpenWorkspaceResult>;
    readonly cancelOpenWorkspace: (
      input: DesktopLocalMirrorOpenControlInput,
    ) => Effect.Effect<void>;
    readonly openWorkspaceNow: (input: DesktopLocalMirrorOpenControlInput) => Effect.Effect<void>;
    readonly stopMirror: (input: DesktopLocalMirrorStopMirrorInput) => Effect.Effect<void>;
    readonly pauseMirror: (input: DesktopLocalMirrorPauseMirrorInput) => Effect.Effect<boolean>;
    readonly resumeMirror: (input: DesktopLocalMirrorResumeMirrorInput) => Effect.Effect<boolean>;
    readonly getDiagnostics: () => Effect.Effect<DesktopLocalMirrorDiagnosticsSnapshot>;
    readonly getMirrorState: (
      input: DesktopLocalMirrorGetMirrorStateInput,
    ) => Effect.Effect<DesktopLocalMirrorWorkspaceStatus | null>;
    readonly listMirrors: () => Effect.Effect<readonly DesktopLocalMirrorWorkspaceStatus[]>;
    readonly listConflicts: (
      input: DesktopLocalMirrorListConflictsInput,
    ) => Effect.Effect<readonly DesktopLocalMirrorWorkspaceConflict[]>;
    readonly getConflictDiff: (
      input: DesktopLocalMirrorConflictDiffInput,
    ) => Effect.Effect<DesktopLocalMirrorConflictDiffResult>;
    readonly resolveConflict: (
      input: DesktopLocalMirrorResolveConflictInput,
    ) => Effect.Effect<DesktopLocalMirrorResolveConflictResult>;
    readonly confirmMassDelete: (
      input: DesktopLocalMirrorCircuitBreakerActionInput,
    ) => Effect.Effect<DesktopLocalMirrorCircuitBreakerActionResult>;
    readonly abortMassDelete: (
      input: DesktopLocalMirrorCircuitBreakerActionInput,
    ) => Effect.Effect<DesktopLocalMirrorCircuitBreakerActionResult>;
    readonly pinMirror: (input: DesktopLocalMirrorPinMirrorInput) => Effect.Effect<boolean>;
    readonly removeMirror: (
      input: DesktopLocalMirrorRemoveMirrorInput,
    ) => Effect.Effect<DesktopLocalMirrorRemoveMirrorResult>;
    readonly clearCache: (
      input?: DesktopLocalMirrorClearCacheInput,
    ) => Effect.Effect<DesktopLocalMirrorClearCacheResult>;
    readonly getCacheStats: () => Effect.Effect<DesktopLocalMirrorCacheStats>;
    readonly purgeEnvironment: (
      input: DesktopLocalMirrorPurgeEnvironmentInput,
    ) => Effect.Effect<DesktopLocalMirrorPurgeEnvironmentResult>;
    readonly notifyWorktreeDeleted: (
      input: DesktopLocalMirrorNotifyWorktreeDeletedInput,
    ) => Effect.Effect<DesktopLocalMirrorNotifyWorktreeDeletedResult>;
    readonly resolveAccess: (
      requestId: string,
      access: DesktopLocalMirrorAccessCredentials | null,
    ) => Effect.Effect<void>;
    readonly notifyRouteChange: (input: DesktopLocalMirrorRouteUpdateInput) => Effect.Effect<void>;
    readonly prewarmProject: (
      input: DesktopLocalMirrorPrewarmProjectInput,
    ) => Effect.Effect<DesktopLocalMirrorPrewarmResult>;
    readonly prewarmWorktree: (
      input: DesktopLocalMirrorPrewarmWorktreeInput,
    ) => Effect.Effect<DesktopLocalMirrorPrewarmResult>;
    readonly cancelPrewarm: (input?: DesktopLocalMirrorCancelPrewarmInput) => Effect.Effect<void>;
    readonly setPrewarmEnabled: (
      input: DesktopLocalMirrorSetPrewarmEnabledInput,
    ) => Effect.Effect<void>;
  }
>()("@t3tools/desktop/localMirror/DesktopLocalMirror") {}

const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const powerMonitor = yield* Effect.serviceOption(ElectronPowerMonitor.ElectronPowerMonitor);
  const random = yield* SecureRandom.SecureRandom;

  const clientSettingsService = yield* Effect.serviceOption(
    DesktopClientSettings.DesktopClientSettings,
  );

  const services = yield* Effect.context<never>();
  const runFork = Effect.runForkWith(services);

  const cacheRoot = resolveLocalMirrorCacheRoot({
    platform: environment.platform,
    homeDir: environment.homeDirectory,
  });

  let worker: Electron.UtilityProcess | null = null;
  let workerExitDeferred: Deferred.Deferred<void> | null = null;
  let prewarmEnabledOverride: boolean | null = null;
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

  const pendingListConflicts = new Map<
    string,
    Deferred.Deferred<readonly DesktopLocalMirrorWorkspaceConflict[]>
  >();

  const pendingGetConflictDiff = new Map<
    string,
    Deferred.Deferred<DesktopLocalMirrorConflictDiffResult>
  >();

  const pendingResolveConflict = new Map<
    string,
    Deferred.Deferred<DesktopLocalMirrorResolveConflictResult>
  >();

  const pendingConfirmMassDelete = new Map<
    string,
    Deferred.Deferred<DesktopLocalMirrorCircuitBreakerActionResult>
  >();

  const pendingAbortMassDelete = new Map<
    string,
    Deferred.Deferred<DesktopLocalMirrorCircuitBreakerActionResult>
  >();

  const pendingPinMirror = new Map<string, Deferred.Deferred<boolean>>();

  const pendingRemoveMirror = new Map<
    string,
    Deferred.Deferred<DesktopLocalMirrorRemoveMirrorResult>
  >();

  const pendingClearCache = new Map<
    string,
    Deferred.Deferred<DesktopLocalMirrorClearCacheResult>
  >();

  const pendingGetCacheStats = new Map<string, Deferred.Deferred<DesktopLocalMirrorCacheStats>>();
  const pendingPauseMirror = new Map<string, Deferred.Deferred<boolean>>();
  const pendingResumeMirror = new Map<string, Deferred.Deferred<boolean>>();

  const pendingGetDiagnostics = new Map<
    string,
    Deferred.Deferred<DesktopLocalMirrorDiagnosticsSnapshot>
  >();

  const pendingPurgeEnvironment = new Map<
    string,
    {
      readonly environmentId: DesktopLocalMirrorPurgeEnvironmentInput["environmentId"];
      readonly deferred: Deferred.Deferred<DesktopLocalMirrorPurgeEnvironmentResult>;
    }
  >();

  const pendingNotifyWorktreeDeleted = new Map<
    string,
    Deferred.Deferred<DesktopLocalMirrorNotifyWorktreeDeletedResult>
  >();

  const pendingAccess = new Map<
    string,
    Deferred.Deferred<DesktopLocalMirrorAccessCredentials | null>
  >();

  const pendingPrewarmProject = new Map<
    string,
    Deferred.Deferred<DesktopLocalMirrorPrewarmResult>
  >();

  const pendingPrewarmWorktree = new Map<
    string,
    Deferred.Deferred<DesktopLocalMirrorPrewarmResult>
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

    for (const deferred of pendingListConflicts.values()) {
      Deferred.doneUnsafe(deferred, Exit.succeed([]));
    }

    pendingListConflicts.clear();

    for (const deferred of pendingGetConflictDiff.values()) {
      Deferred.doneUnsafe(
        deferred,
        Exit.succeed<DesktopLocalMirrorConflictDiffResult>({
          ok: false,
          code: "read-failed",
          message: "Local Mirror worker exited unexpectedly.",
        }),
      );
    }

    pendingGetConflictDiff.clear();

    for (const deferred of pendingResolveConflict.values()) {
      Deferred.doneUnsafe(
        deferred,
        Exit.succeed<DesktopLocalMirrorResolveConflictResult>({
          ok: false,
          code: "sync-failed",
          message: "Local Mirror worker exited unexpectedly.",
        }),
      );
    }

    pendingResolveConflict.clear();

    for (const deferred of pendingConfirmMassDelete.values()) {
      Deferred.doneUnsafe(
        deferred,
        Exit.succeed<DesktopLocalMirrorCircuitBreakerActionResult>({
          ok: false,
          code: "sync-failed",
          message: "Local Mirror worker exited unexpectedly.",
        }),
      );
    }

    pendingConfirmMassDelete.clear();

    for (const deferred of pendingAbortMassDelete.values()) {
      Deferred.doneUnsafe(
        deferred,
        Exit.succeed<DesktopLocalMirrorCircuitBreakerActionResult>({
          ok: false,
          code: "sync-failed",
          message: "Local Mirror worker exited unexpectedly.",
        }),
      );
    }

    pendingAbortMassDelete.clear();

    for (const deferred of pendingPinMirror.values()) {
      Deferred.doneUnsafe(deferred, Exit.succeed(false));
    }

    pendingPinMirror.clear();

    for (const deferred of pendingRemoveMirror.values()) {
      Deferred.doneUnsafe(
        deferred,
        Exit.succeed<DesktopLocalMirrorRemoveMirrorResult>({
          removed: false,
          action: "not-found",
          reclaimedBytes: 0,
        }),
      );
    }

    pendingRemoveMirror.clear();

    for (const deferred of pendingClearCache.values()) {
      Deferred.doneUnsafe(
        deferred,
        Exit.succeed<DesktopLocalMirrorClearCacheResult>({
          removedCount: 0,
          recycledCount: 0,
          skippedCount: 0,
          reclaimedBytes: 0,
        }),
      );
    }

    pendingClearCache.clear();

    for (const deferred of pendingGetCacheStats.values()) {
      Deferred.doneUnsafe(
        deferred,
        Exit.succeed<DesktopLocalMirrorCacheStats>({
          totalBytes: 0,
          configuredCapBytes: DEFAULT_LOCAL_MIRROR_MAX_CACHE_BYTES,
          effectiveCapBytes: DEFAULT_LOCAL_MIRROR_MAX_CACHE_BYTES,
          freeDiskBytes: null,
          mirrorCount: 0,
          singleFileCount: 0,
          pinnedCount: 0,
          dirtyCount: 0,
          conflictedCount: 0,
          standbyCount: 0,
          pendingTrashCount: 0,
          entries: [],
        }),
      );
    }

    pendingGetCacheStats.clear();

    for (const entry of pendingPurgeEnvironment.values()) {
      Deferred.doneUnsafe(
        entry.deferred,
        Exit.succeed<DesktopLocalMirrorPurgeEnvironmentResult>({
          environmentId: entry.environmentId,
          purgedCount: 0,
          reclaimedBytes: 0,
          preservedCount: 0,
          recoveryDirPath: null,
          preservedEntries: [],
          warning: null,
        }),
      );
    }

    pendingPurgeEnvironment.clear();

    for (const deferred of pendingNotifyWorktreeDeleted.values()) {
      Deferred.doneUnsafe(deferred, Exit.succeed({ action: "not-found" }));
    }

    pendingNotifyWorktreeDeleted.clear();

    for (const deferred of pendingPrewarmProject.values()) {
      Deferred.doneUnsafe(deferred, Exit.succeed({ status: "cancelled" }));
    }

    pendingPrewarmProject.clear();

    for (const deferred of pendingPrewarmWorktree.values()) {
      Deferred.doneUnsafe(deferred, Exit.succeed({ status: "cancelled" }));
    }

    pendingPrewarmWorktree.clear();

    for (const deferred of pendingPauseMirror.values()) {
      Deferred.doneUnsafe(deferred, Exit.succeed(false));
    }

    pendingPauseMirror.clear();

    for (const deferred of pendingResumeMirror.values()) {
      Deferred.doneUnsafe(deferred, Exit.succeed(false));
    }

    pendingResumeMirror.clear();

    for (const deferred of pendingGetDiagnostics.values()) {
      Deferred.doneUnsafe(
        deferred,
        Exit.succeed<DesktopLocalMirrorDiagnosticsSnapshot>({
          capacity: DEFAULT_LOCAL_MIRROR_DIAGNOSTICS_CAPACITY,
          recordedCount: 0,
          droppedCount: 0,
          activeMirrorCount: 0,
          activeSingleFileCount: 0,
          activeConflictCount: 0,
          totalSkippedLargeFiles: 0,
          echoesAbsorbed: 0,
          watcherOverflows: 0,
          lastRttMs: null,
          avgRttMs: null,
          lastWaveTimings: null,
          entries: [],
        }),
      );
    }

    pendingGetDiagnostics.clear();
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

    if (message.type === "list-conflicts-result") {
      const deferred = pendingListConflicts.get(message.rpcId);

      if (deferred) {
        pendingListConflicts.delete(message.rpcId);
        Deferred.doneUnsafe(deferred, Exit.succeed(message.conflicts));
      }

      return;
    }

    if (message.type === "get-conflict-diff-result") {
      const deferred = pendingGetConflictDiff.get(message.rpcId);

      if (deferred) {
        pendingGetConflictDiff.delete(message.rpcId);
        Deferred.doneUnsafe(deferred, Exit.succeed(message.result));
      }

      return;
    }

    if (message.type === "resolve-conflict-result") {
      const deferred = pendingResolveConflict.get(message.rpcId);

      if (deferred) {
        pendingResolveConflict.delete(message.rpcId);
        Deferred.doneUnsafe(deferred, Exit.succeed(message.result));
      }

      return;
    }

    if (message.type === "confirm-mass-delete-result") {
      const deferred = pendingConfirmMassDelete.get(message.rpcId);

      if (deferred) {
        pendingConfirmMassDelete.delete(message.rpcId);
        Deferred.doneUnsafe(deferred, Exit.succeed(message.result));
      }

      return;
    }

    if (message.type === "abort-mass-delete-result") {
      const deferred = pendingAbortMassDelete.get(message.rpcId);

      if (deferred) {
        pendingAbortMassDelete.delete(message.rpcId);
        Deferred.doneUnsafe(deferred, Exit.succeed(message.result));
      }

      return;
    }

    if (message.type === "pin-mirror-result") {
      const deferred = pendingPinMirror.get(message.rpcId);

      if (deferred) {
        pendingPinMirror.delete(message.rpcId);
        Deferred.doneUnsafe(deferred, Exit.succeed(message.pinned));
      }

      return;
    }

    if (message.type === "remove-mirror-result") {
      const deferred = pendingRemoveMirror.get(message.rpcId);

      if (deferred) {
        pendingRemoveMirror.delete(message.rpcId);
        Deferred.doneUnsafe(deferred, Exit.succeed(message.result));
      }

      return;
    }

    if (message.type === "clear-cache-result") {
      const deferred = pendingClearCache.get(message.rpcId);

      if (deferred) {
        pendingClearCache.delete(message.rpcId);
        Deferred.doneUnsafe(deferred, Exit.succeed(message.result));
      }

      return;
    }

    if (message.type === "get-cache-stats-result") {
      const deferred = pendingGetCacheStats.get(message.rpcId);

      if (deferred) {
        pendingGetCacheStats.delete(message.rpcId);
        Deferred.doneUnsafe(deferred, Exit.succeed(message.stats));
      }

      return;
    }

    if (message.type === "pause-mirror-result") {
      const deferred = pendingPauseMirror.get(message.rpcId);

      if (deferred) {
        pendingPauseMirror.delete(message.rpcId);
        Deferred.doneUnsafe(deferred, Exit.succeed(message.paused));
      }

      return;
    }

    if (message.type === "resume-mirror-result") {
      const deferred = pendingResumeMirror.get(message.rpcId);

      if (deferred) {
        pendingResumeMirror.delete(message.rpcId);
        Deferred.doneUnsafe(deferred, Exit.succeed(message.resumed));
      }

      return;
    }

    if (message.type === "get-diagnostics-result") {
      const deferred = pendingGetDiagnostics.get(message.rpcId);

      if (deferred) {
        pendingGetDiagnostics.delete(message.rpcId);
        Deferred.doneUnsafe(deferred, Exit.succeed(message.snapshot));
      }

      return;
    }

    if (message.type === "purge-environment-result") {
      const entry = pendingPurgeEnvironment.get(message.rpcId);

      if (entry) {
        pendingPurgeEnvironment.delete(message.rpcId);
        Deferred.doneUnsafe(entry.deferred, Exit.succeed(message.result));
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

    if (message.type === "open-progress") {
      runFork(
        electronWindow
          .sendAll(IpcChannels.LOCAL_MIRROR_OPEN_PROGRESS_CHANNEL, message.progress)
          .pipe(Effect.ignoreCause),
      );

      return;
    }

    if (message.type === "prewarm-project-result") {
      const deferred = pendingPrewarmProject.get(message.rpcId);

      if (deferred) {
        pendingPrewarmProject.delete(message.rpcId);
        Deferred.doneUnsafe(deferred, Exit.succeed(message.result));
      }

      return;
    }

    if (message.type === "prewarm-worktree-result") {
      const deferred = pendingPrewarmWorktree.get(message.rpcId);

      if (deferred) {
        pendingPrewarmWorktree.delete(message.rpcId);
        Deferred.doneUnsafe(deferred, Exit.succeed(message.result));
      }

      return;
    }

    if (message.type === "notify-worktree-deleted-result") {
      const deferred = pendingNotifyWorktreeDeleted.get(message.rpcId);

      if (deferred) {
        pendingNotifyWorktreeDeleted.delete(message.rpcId);
        Deferred.doneUnsafe(deferred, Exit.succeed(message.result));
      }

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

  const readCachePolicySettings = Effect.gen(function* () {
    if (Option.isNone(clientSettingsService)) {
      return {
        configuredCapBytes: DEFAULT_LOCAL_MIRROR_MAX_CACHE_BYTES,
        autoEvict: true,
        sweepSingleFilesOnQuit: true,
        prewarmEnabled: true,
      };
    }

    const stored = yield* clientSettingsService.value.get.pipe(
      Effect.orElseSucceed(() => Option.none()),
    );

    if (Option.isNone(stored)) {
      return {
        configuredCapBytes: DEFAULT_LOCAL_MIRROR_MAX_CACHE_BYTES,
        autoEvict: true,
        sweepSingleFilesOnQuit: true,
        prewarmEnabled: true,
      };
    }

    return {
      configuredCapBytes: stored.value.localMirrorMaxCacheBytes,
      autoEvict: stored.value.localMirrorAutoEvict,
      sweepSingleFilesOnQuit: stored.value.localMirrorSweepSingleFilesOnQuit,
      prewarmEnabled: stored.value.localMirrorPrewarmEnabled,
    };
  });

  const ensureWorker = Effect.sync(() => {
    if (worker !== null) return worker;

    const workerPath = NodePath.join(environment.dirname, "localMirror", "LocalMirrorWorker.cjs");

    const spawned = Electron.utilityProcess.fork(workerPath, [cacheRoot], {
      serviceName: "Winograd Local Mirror",
      execArgv: ["--max-old-space-size=128", "--max-semi-space-size=4"],
    });

    const exitDeferred = Deferred.makeUnsafe<void>();

    spawned.on("message", (raw) => {
      // SAFETY: LocalMirrorWorker only posts LocalMirrorWorkerToMainMessage frames over parentPort.
      handleWorkerMessage(raw as LocalMirrorWorkerToMainMessage);
    });
    spawned.on("exit", () => {
      Deferred.doneUnsafe(exitDeferred, Exit.void);

      if (worker === spawned) {
        worker = null;
        workerExitDeferred = null;
      }

      failPendingOnExit();
    });

    worker = spawned;
    workerExitDeferred = exitDeferred;

    runFork(
      readCachePolicySettings.pipe(
        Effect.tap((policy) =>
          Effect.sync(() => {
            if (worker === spawned) {
              postToWorker(spawned, {
                type: "configure-cache",
                configuredCapBytes: policy.configuredCapBytes,
                autoEvict: policy.autoEvict,
                sweepSingleFilesOnQuit: policy.sweepSingleFilesOnQuit,
              });
              postToWorker(spawned, {
                type: "set-prewarm-enabled",
                enabled: prewarmEnabledOverride ?? policy.prewarmEnabled,
              });
            }
          }),
        ),
        Effect.ignoreCause,
      ),
    );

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
    Effect.gen(function* () {
      for (const deferred of pendingAccess.values()) {
        Deferred.doneUnsafe(deferred, Exit.succeed(null));
      }

      pendingAccess.clear();

      const runningWorker = worker;
      const exitDeferred = workerExitDeferred;

      if (runningWorker !== null) {
        const shutdownPosted = yield* Effect.try({
          try: () => {
            postToWorker(runningWorker, { type: "shutdown" });

            return true;
          },
          catch: () => "post_failed" as const,
        }).pipe(Effect.orElseSucceed(() => false));

        if (shutdownPosted && exitDeferred !== null) {
          // Wait for the worker's clean-quit single-file eviction sweep before force-killing.
          const exitedCleanly = yield* Deferred.await(exitDeferred).pipe(
            Effect.as(true),
            Effect.timeoutOption(SHUTDOWN_GRACE_TIMEOUT),
            Effect.map(Option.isSome),
          );

          if (!exitedCleanly && worker === runningWorker) {
            runningWorker.kill();
          }
        } else if (worker === runningWorker) {
          runningWorker.kill();
        }

        if (worker === runningWorker) {
          worker = null;
          workerExitDeferred = null;
        }
      }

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

  const downloadSkippedFile: DesktopLocalMirror["Service"]["downloadSkippedFile"] = Effect.fn(
    "DesktopLocalMirror.downloadSkippedFile",
  )(function* (input) {
    const proc = yield* ensureWorker;
    const rpcId = yield* random.uuidV4();
    const deferred = yield* Deferred.make<DesktopLocalMirrorMaterializeFileResult>();
    pendingMaterialize.set(rpcId, deferred);

    postToWorker(proc, {
      type: "download-skipped-file",
      rpcId,
      input,
    });

    const result = yield* Deferred.await(deferred).pipe(
      Effect.timeoutOption(WORKSPACE_OPEN_TIMEOUT),
      Effect.ensuring(Effect.sync(() => pendingMaterialize.delete(rpcId))),
    );

    return Option.getOrElse(result, (): DesktopLocalMirrorMaterializeFileResult => ({
      ok: false,
      code: "sync-failed",
      message: "Timed out downloading skipped file.",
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

  const cancelOpenWorkspace: DesktopLocalMirror["Service"]["cancelOpenWorkspace"] = Effect.fn(
    "DesktopLocalMirror.cancelOpenWorkspace",
  )(function* (input) {
    yield* Effect.sync(() => {
      if (worker === null) return;
      postToWorker(worker, { type: "cancel-open-workspace", input });
    });
  });

  const openWorkspaceNow: DesktopLocalMirror["Service"]["openWorkspaceNow"] = Effect.fn(
    "DesktopLocalMirror.openWorkspaceNow",
  )(function* (input) {
    yield* Effect.sync(() => {
      if (worker === null) return;
      postToWorker(worker, { type: "open-workspace-now", input });
    });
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

  const listConflicts: DesktopLocalMirror["Service"]["listConflicts"] = Effect.fn(
    "DesktopLocalMirror.listConflicts",
  )(function* (input) {
    if (worker === null) {
      return (
        lastMirrors.find(
          (m) => m.environmentId === input.environmentId && m.workspaceRoot === input.workspaceRoot,
        )?.conflicts ?? []
      );
    }

    const proc = worker;
    const rpcId = yield* random.uuidV4();
    const deferred = yield* Deferred.make<readonly DesktopLocalMirrorWorkspaceConflict[]>();
    pendingListConflicts.set(rpcId, deferred);

    postToWorker(proc, {
      type: "list-conflicts",
      rpcId,
      input,
    });

    const result = yield* Deferred.await(deferred).pipe(
      Effect.timeoutOption(RPC_TIMEOUT),
      Effect.ensuring(Effect.sync(() => pendingListConflicts.delete(rpcId))),
    );

    return Option.getOrElse(result, () => []);
  });

  const getConflictDiff: DesktopLocalMirror["Service"]["getConflictDiff"] = Effect.fn(
    "DesktopLocalMirror.getConflictDiff",
  )(function* (input) {
    if (worker === null) {
      return {
        ok: false,
        code: "not-found",
        message: "Local Mirror worker is not running.",
      };
    }

    const proc = worker;
    const rpcId = yield* random.uuidV4();
    const deferred = yield* Deferred.make<DesktopLocalMirrorConflictDiffResult>();
    pendingGetConflictDiff.set(rpcId, deferred);

    postToWorker(proc, {
      type: "get-conflict-diff",
      rpcId,
      input,
    });

    const result = yield* Deferred.await(deferred).pipe(
      Effect.timeoutOption(RPC_TIMEOUT),
      Effect.ensuring(Effect.sync(() => pendingGetConflictDiff.delete(rpcId))),
    );

    return Option.getOrElse(result, (): DesktopLocalMirrorConflictDiffResult => ({
      ok: false,
      code: "read-failed",
      message: "Timed out reading Local Mirror conflict diff.",
    }));
  });

  const resolveConflict: DesktopLocalMirror["Service"]["resolveConflict"] = Effect.fn(
    "DesktopLocalMirror.resolveConflict",
  )(function* (input) {
    if (worker === null) {
      return {
        ok: false,
        code: "not-found",
        message: "Local Mirror worker is not running.",
      };
    }

    const proc = worker;
    const rpcId = yield* random.uuidV4();
    const deferred = yield* Deferred.make<DesktopLocalMirrorResolveConflictResult>();
    pendingResolveConflict.set(rpcId, deferred);

    postToWorker(proc, {
      type: "resolve-conflict",
      rpcId,
      input,
    });

    const result = yield* Deferred.await(deferred).pipe(
      Effect.timeoutOption(RPC_TIMEOUT),
      Effect.ensuring(Effect.sync(() => pendingResolveConflict.delete(rpcId))),
    );

    return Option.getOrElse(result, (): DesktopLocalMirrorResolveConflictResult => ({
      ok: false,
      code: "sync-failed",
      message: "Timed out resolving Local Mirror conflict.",
    }));
  });

  const confirmMassDelete: DesktopLocalMirror["Service"]["confirmMassDelete"] = Effect.fn(
    "DesktopLocalMirror.confirmMassDelete",
  )(function* (input) {
    if (worker === null) {
      return {
        ok: false,
        code: "not-found",
        message: "Local Mirror worker is not running.",
      };
    }

    const proc = worker;
    const rpcId = yield* random.uuidV4();
    const deferred = yield* Deferred.make<DesktopLocalMirrorCircuitBreakerActionResult>();
    pendingConfirmMassDelete.set(rpcId, deferred);

    postToWorker(proc, {
      type: "confirm-mass-delete",
      rpcId,
      input,
    });

    const result = yield* Deferred.await(deferred).pipe(
      Effect.timeoutOption(WORKSPACE_OPEN_TIMEOUT),
      Effect.ensuring(Effect.sync(() => pendingConfirmMassDelete.delete(rpcId))),
    );

    return Option.getOrElse(result, (): DesktopLocalMirrorCircuitBreakerActionResult => ({
      ok: false,
      code: "sync-failed",
      message: "Timed out confirming Local Mirror mass delete.",
    }));
  });

  const abortMassDelete: DesktopLocalMirror["Service"]["abortMassDelete"] = Effect.fn(
    "DesktopLocalMirror.abortMassDelete",
  )(function* (input) {
    if (worker === null) {
      return {
        ok: false,
        code: "not-found",
        message: "Local Mirror worker is not running.",
      };
    }

    const proc = worker;
    const rpcId = yield* random.uuidV4();
    const deferred = yield* Deferred.make<DesktopLocalMirrorCircuitBreakerActionResult>();
    pendingAbortMassDelete.set(rpcId, deferred);

    postToWorker(proc, {
      type: "abort-mass-delete",
      rpcId,
      input,
    });

    const result = yield* Deferred.await(deferred).pipe(
      Effect.timeoutOption(WORKSPACE_OPEN_TIMEOUT),
      Effect.ensuring(Effect.sync(() => pendingAbortMassDelete.delete(rpcId))),
    );

    return Option.getOrElse(result, (): DesktopLocalMirrorCircuitBreakerActionResult => ({
      ok: false,
      code: "sync-failed",
      message: "Timed out reverting Local Mirror mass delete.",
    }));
  });

  const pinMirror: DesktopLocalMirror["Service"]["pinMirror"] = Effect.fn(
    "DesktopLocalMirror.pinMirror",
  )(function* (input) {
    const proc = yield* ensureWorker;
    const rpcId = yield* random.uuidV4();
    const deferred = yield* Deferred.make<boolean>();
    pendingPinMirror.set(rpcId, deferred);

    postToWorker(proc, {
      type: "pin-mirror",
      rpcId,
      input,
    });

    const result = yield* Deferred.await(deferred).pipe(
      Effect.timeoutOption(RPC_TIMEOUT),
      Effect.ensuring(Effect.sync(() => pendingPinMirror.delete(rpcId))),
    );

    return Option.getOrElse(result, () => false);
  });

  const removeMirror: DesktopLocalMirror["Service"]["removeMirror"] = Effect.fn(
    "DesktopLocalMirror.removeMirror",
  )(function* (input) {
    const proc = yield* ensureWorker;
    const rpcId = yield* random.uuidV4();
    const deferred = yield* Deferred.make<DesktopLocalMirrorRemoveMirrorResult>();
    pendingRemoveMirror.set(rpcId, deferred);

    postToWorker(proc, {
      type: "remove-mirror",
      rpcId,
      input,
    });

    const result = yield* Deferred.await(deferred).pipe(
      Effect.timeoutOption(RPC_TIMEOUT),
      Effect.ensuring(Effect.sync(() => pendingRemoveMirror.delete(rpcId))),
    );

    return Option.getOrElse(result, (): DesktopLocalMirrorRemoveMirrorResult => ({
      removed: false,
      action: "not-found",
      reclaimedBytes: 0,
    }));
  });

  const clearCache: DesktopLocalMirror["Service"]["clearCache"] = Effect.fn(
    "DesktopLocalMirror.clearCache",
  )(function* (input) {
    const proc = yield* ensureWorker;
    const rpcId = yield* random.uuidV4();
    const deferred = yield* Deferred.make<DesktopLocalMirrorClearCacheResult>();
    pendingClearCache.set(rpcId, deferred);

    const clearMessage: LocalMirrorMainToWorkerMessage =
      input !== undefined ? { type: "clear-cache", rpcId, input } : { type: "clear-cache", rpcId };

    postToWorker(proc, clearMessage);

    const result = yield* Deferred.await(deferred).pipe(
      Effect.timeoutOption(RPC_TIMEOUT),
      Effect.ensuring(Effect.sync(() => pendingClearCache.delete(rpcId))),
    );

    return Option.getOrElse(result, (): DesktopLocalMirrorClearCacheResult => ({
      removedCount: 0,
      recycledCount: 0,
      skippedCount: 0,
      reclaimedBytes: 0,
    }));
  });

  const getCacheStats: DesktopLocalMirror["Service"]["getCacheStats"] = Effect.fn(
    "DesktopLocalMirror.getCacheStats",
  )(function* () {
    const policy = yield* readCachePolicySettings;
    const proc = yield* ensureWorker;

    postToWorker(proc, {
      type: "configure-cache",
      configuredCapBytes: policy.configuredCapBytes,
      autoEvict: policy.autoEvict,
      sweepSingleFilesOnQuit: policy.sweepSingleFilesOnQuit,
    });

    const rpcId = yield* random.uuidV4();
    const deferred = yield* Deferred.make<DesktopLocalMirrorCacheStats>();
    pendingGetCacheStats.set(rpcId, deferred);

    postToWorker(proc, {
      type: "get-cache-stats",
      rpcId,
      configuredCapBytes: policy.configuredCapBytes,
    });

    const result = yield* Deferred.await(deferred).pipe(
      Effect.timeoutOption(RPC_TIMEOUT),
      Effect.ensuring(Effect.sync(() => pendingGetCacheStats.delete(rpcId))),
    );

    return Option.getOrElse(result, (): DesktopLocalMirrorCacheStats => ({
      totalBytes: 0,
      configuredCapBytes: policy.configuredCapBytes,
      effectiveCapBytes: policy.configuredCapBytes,
      freeDiskBytes: null,
      mirrorCount: 0,
      singleFileCount: 0,
      pinnedCount: 0,
      dirtyCount: 0,
      conflictedCount: 0,
      standbyCount: 0,
      pendingTrashCount: 0,
      entries: [],
    }));
  });

  const purgeEnvironment: DesktopLocalMirror["Service"]["purgeEnvironment"] = Effect.fn(
    "DesktopLocalMirror.purgeEnvironment",
  )(function* (input) {
    const proc = yield* ensureWorker;
    const rpcId = yield* random.uuidV4();
    const deferred = yield* Deferred.make<DesktopLocalMirrorPurgeEnvironmentResult>();
    pendingPurgeEnvironment.set(rpcId, { environmentId: input.environmentId, deferred });

    postToWorker(proc, {
      type: "purge-environment",
      rpcId,
      input,
    });

    const result = yield* Deferred.await(deferred).pipe(
      Effect.timeoutOption(RPC_TIMEOUT),
      Effect.ensuring(Effect.sync(() => pendingPurgeEnvironment.delete(rpcId))),
    );

    return Option.getOrElse(result, (): DesktopLocalMirrorPurgeEnvironmentResult => ({
      environmentId: input.environmentId,
      purgedCount: 0,
      reclaimedBytes: 0,
      preservedCount: 0,
      recoveryDirPath: null,
      preservedEntries: [],
      warning: null,
    }));
  });

  const notifyWorktreeDeleted: DesktopLocalMirror["Service"]["notifyWorktreeDeleted"] = Effect.fn(
    "DesktopLocalMirror.notifyWorktreeDeleted",
  )(function* (input) {
    const proc = yield* ensureWorker;
    const rpcId = yield* random.uuidV4();
    const deferred = yield* Deferred.make<DesktopLocalMirrorNotifyWorktreeDeletedResult>();
    pendingNotifyWorktreeDeleted.set(rpcId, deferred);

    postToWorker(proc, {
      type: "notify-worktree-deleted",
      rpcId,
      input,
    });

    const result = yield* Deferred.await(deferred).pipe(
      Effect.timeoutOption(RPC_TIMEOUT),
      Effect.ensuring(Effect.sync(() => pendingNotifyWorktreeDeleted.delete(rpcId))),
    );

    return Option.getOrElse(result, (): DesktopLocalMirrorNotifyWorktreeDeletedResult => ({
      action: "not-found",
    }));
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

  const isPrewarmAllowed = Effect.gen(function* () {
    if (prewarmEnabledOverride !== null) {
      return prewarmEnabledOverride;
    }

    const policy = yield* readCachePolicySettings;

    return policy.prewarmEnabled;
  });

  const prewarmProject: DesktopLocalMirror["Service"]["prewarmProject"] = Effect.fn(
    "DesktopLocalMirror.prewarmProject",
  )(function* (input) {
    if (!(yield* isPrewarmAllowed)) {
      return { status: "skipped-disabled" };
    }

    const proc = yield* ensureWorker;
    const rpcId = yield* random.uuidV4();
    const deferred = yield* Deferred.make<DesktopLocalMirrorPrewarmResult>();
    pendingPrewarmProject.set(rpcId, deferred);

    postToWorker(proc, {
      type: "prewarm-project",
      rpcId,
      input,
    });

    const result = yield* Deferred.await(deferred).pipe(
      Effect.timeoutOption(WORKSPACE_OPEN_TIMEOUT),
      Effect.ensuring(Effect.sync(() => pendingPrewarmProject.delete(rpcId))),
    );

    return Option.getOrElse(result, (): DesktopLocalMirrorPrewarmResult => ({
      status: "cancelled",
      reason: "Timed out waiting for background project pre-warm.",
    }));
  });

  const prewarmWorktree: DesktopLocalMirror["Service"]["prewarmWorktree"] = Effect.fn(
    "DesktopLocalMirror.prewarmWorktree",
  )(function* (input) {
    if (!(yield* isPrewarmAllowed)) {
      return { status: "skipped-disabled" };
    }

    const proc = yield* ensureWorker;
    const rpcId = yield* random.uuidV4();
    const deferred = yield* Deferred.make<DesktopLocalMirrorPrewarmResult>();
    pendingPrewarmWorktree.set(rpcId, deferred);

    postToWorker(proc, {
      type: "prewarm-worktree",
      rpcId,
      input,
    });

    const result = yield* Deferred.await(deferred).pipe(
      Effect.timeoutOption(RPC_TIMEOUT),
      Effect.ensuring(Effect.sync(() => pendingPrewarmWorktree.delete(rpcId))),
    );

    return Option.getOrElse(result, (): DesktopLocalMirrorPrewarmResult => ({
      status: "cancelled",
      reason: "Timed out waiting for worktree delta pre-warm.",
    }));
  });

  const cancelPrewarm: DesktopLocalMirror["Service"]["cancelPrewarm"] = Effect.fn(
    "DesktopLocalMirror.cancelPrewarm",
  )(function* (input) {
    yield* Effect.sync(() => {
      if (worker === null) return;

      const message: LocalMirrorMainToWorkerMessage =
        input !== undefined ? { type: "cancel-prewarm", input } : { type: "cancel-prewarm" };

      postToWorker(worker, message);
    });
  });

  const setPrewarmEnabled: DesktopLocalMirror["Service"]["setPrewarmEnabled"] = Effect.fn(
    "DesktopLocalMirror.setPrewarmEnabled",
  )(function* ({ enabled }) {
    yield* Effect.sync(() => {
      prewarmEnabledOverride = enabled;

      if (worker === null) return;
      postToWorker(worker, { type: "set-prewarm-enabled", enabled });
    });
  });

  const pauseMirror: DesktopLocalMirror["Service"]["pauseMirror"] = Effect.fn(
    "DesktopLocalMirror.pauseMirror",
  )(function* (input) {
    if (worker === null) return false;
    const proc = worker;
    const rpcId = yield* random.uuidV4();
    const deferred = yield* Deferred.make<boolean>();
    pendingPauseMirror.set(rpcId, deferred);

    postToWorker(proc, {
      type: "pause-mirror",
      rpcId,
      input,
    });

    const result = yield* Deferred.await(deferred).pipe(
      Effect.timeoutOption(RPC_TIMEOUT),
      Effect.ensuring(Effect.sync(() => pendingPauseMirror.delete(rpcId))),
    );

    return Option.getOrElse(result, () => false);
  });

  const resumeMirror: DesktopLocalMirror["Service"]["resumeMirror"] = Effect.fn(
    "DesktopLocalMirror.resumeMirror",
  )(function* (input) {
    if (worker === null) return false;
    const proc = worker;
    const rpcId = yield* random.uuidV4();
    const deferred = yield* Deferred.make<boolean>();
    pendingResumeMirror.set(rpcId, deferred);

    postToWorker(proc, {
      type: "resume-mirror",
      rpcId,
      input,
    });

    const result = yield* Deferred.await(deferred).pipe(
      Effect.timeoutOption(RPC_TIMEOUT),
      Effect.ensuring(Effect.sync(() => pendingResumeMirror.delete(rpcId))),
    );

    return Option.getOrElse(result, () => false);
  });

  const getDiagnostics: DesktopLocalMirror["Service"]["getDiagnostics"] = Effect.fn(
    "DesktopLocalMirror.getDiagnostics",
  )(function* () {
    const emptySnapshot: DesktopLocalMirrorDiagnosticsSnapshot = {
      capacity: DEFAULT_LOCAL_MIRROR_DIAGNOSTICS_CAPACITY,
      recordedCount: 0,
      droppedCount: 0,
      activeMirrorCount: lastMirrors.length,
      activeSingleFileCount: lastStatuses.length,
      activeConflictCount: lastMirrors.reduce((sum, mirror) => sum + mirror.conflicts.length, 0),
      totalSkippedLargeFiles: lastMirrors.reduce(
        (sum, mirror) => sum + mirror.skippedLargeFiles,
        0,
      ),
      echoesAbsorbed: 0,
      watcherOverflows: 0,
      lastRttMs: null,
      avgRttMs: null,
      lastWaveTimings: null,
      entries: [],
    };

    if (worker === null) return emptySnapshot;
    const proc = worker;
    const rpcId = yield* random.uuidV4();
    const deferred = yield* Deferred.make<DesktopLocalMirrorDiagnosticsSnapshot>();
    pendingGetDiagnostics.set(rpcId, deferred);

    postToWorker(proc, {
      type: "get-diagnostics",
      rpcId,
    });

    const result = yield* Deferred.await(deferred).pipe(
      Effect.timeoutOption(RPC_TIMEOUT),
      Effect.ensuring(Effect.sync(() => pendingGetDiagnostics.delete(rpcId))),
    );

    return Option.getOrElse(result, () => emptySnapshot);
  });

  return DesktopLocalMirror.of({
    materializeFile,
    downloadSkippedFile,
    closeFile,
    listStatus,
    openWorkspace,
    cancelOpenWorkspace,
    openWorkspaceNow,
    stopMirror,
    pauseMirror,
    resumeMirror,
    getDiagnostics,
    getMirrorState,
    listMirrors,
    listConflicts,
    getConflictDiff,
    resolveConflict,
    confirmMassDelete,
    abortMassDelete,
    pinMirror,
    removeMirror,
    clearCache,
    getCacheStats,
    purgeEnvironment,
    notifyWorktreeDeleted,
    resolveAccess,
    notifyRouteChange,
    prewarmProject,
    prewarmWorktree,
    cancelPrewarm,
    setPrewarmEnabled,
  });
});

export const layer = Layer.effect(DesktopLocalMirror, make);
