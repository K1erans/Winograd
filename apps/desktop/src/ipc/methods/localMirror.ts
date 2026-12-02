import {
  DesktopLocalMirrorAccessResolutionInputSchema,
  DesktopLocalMirrorCacheStatsSchema,
  DesktopLocalMirrorCancelPrewarmInputSchema,
  DesktopLocalMirrorCircuitBreakerActionInputSchema,
  DesktopLocalMirrorCircuitBreakerActionResultSchema,
  DesktopLocalMirrorClearCacheInputSchema,
  DesktopLocalMirrorClearCacheResultSchema,
  DesktopLocalMirrorCloseFileInputSchema,
  DesktopLocalMirrorConflictDiffInputSchema,
  DesktopLocalMirrorConflictDiffResultSchema,
  DesktopLocalMirrorDiagnosticsSnapshotSchema,
  DesktopLocalMirrorDownloadSkippedFileInputSchema,
  DesktopLocalMirrorFileStatusSchema,
  DesktopLocalMirrorGetMirrorStateInputSchema,
  DesktopLocalMirrorListConflictsInputSchema,
  DesktopLocalMirrorMaterializeFileInputSchema,
  DesktopLocalMirrorMaterializeFileResultSchema,
  DesktopLocalMirrorNotifyWorktreeDeletedInputSchema,
  DesktopLocalMirrorNotifyWorktreeDeletedResultSchema,
  DesktopLocalMirrorOpenControlInputSchema,
  DesktopLocalMirrorOpenWorkspaceInputSchema,
  DesktopLocalMirrorOpenWorkspaceResultSchema,
  DesktopLocalMirrorPauseMirrorInputSchema,
  DesktopLocalMirrorPinMirrorInputSchema,
  DesktopLocalMirrorPrewarmProjectInputSchema,
  DesktopLocalMirrorPrewarmResultSchema,
  DesktopLocalMirrorPrewarmWorktreeInputSchema,
  DesktopLocalMirrorPurgeEnvironmentInputSchema,
  DesktopLocalMirrorPurgeEnvironmentResultSchema,
  DesktopLocalMirrorRemoveMirrorInputSchema,
  DesktopLocalMirrorRemoveMirrorResultSchema,
  DesktopLocalMirrorResolveConflictInputSchema,
  DesktopLocalMirrorResolveConflictResultSchema,
  DesktopLocalMirrorResumeMirrorInputSchema,
  DesktopLocalMirrorRouteUpdateInputSchema,
  DesktopLocalMirrorSetPrewarmEnabledInputSchema,
  DesktopLocalMirrorStopMirrorInputSchema,
  DesktopLocalMirrorWorkspaceConflictSchema,
  DesktopLocalMirrorWorkspaceStatusSchema,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DesktopLocalMirror from "../../localMirror/DesktopLocalMirror.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

export const materializeLocalMirrorFile = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.LOCAL_MIRROR_MATERIALIZE_FILE_CHANNEL,
  payload: DesktopLocalMirrorMaterializeFileInputSchema,
  result: DesktopLocalMirrorMaterializeFileResultSchema,
  handler: Effect.fn("desktop.ipc.localMirror.materializeFile")(function* (input) {
    const localMirror = yield* DesktopLocalMirror.DesktopLocalMirror;

    return yield* localMirror.materializeFile(input);
  }),
});

export const downloadSkippedLocalMirrorFile = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.LOCAL_MIRROR_DOWNLOAD_SKIPPED_FILE_CHANNEL,
  payload: DesktopLocalMirrorDownloadSkippedFileInputSchema,
  result: DesktopLocalMirrorMaterializeFileResultSchema,
  handler: Effect.fn("desktop.ipc.localMirror.downloadSkippedFile")(function* (input) {
    const localMirror = yield* DesktopLocalMirror.DesktopLocalMirror;

    return yield* localMirror.downloadSkippedFile(input);
  }),
});

export const closeLocalMirrorFile = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.LOCAL_MIRROR_CLOSE_FILE_CHANNEL,
  payload: DesktopLocalMirrorCloseFileInputSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.localMirror.closeFile")(function* (input) {
    const localMirror = yield* DesktopLocalMirror.DesktopLocalMirror;
    yield* localMirror.closeFile(input);
  }),
});

export const listLocalMirrorStatus = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.LOCAL_MIRROR_LIST_STATUS_CHANNEL,
  payload: Schema.Undefined,
  result: Schema.Array(DesktopLocalMirrorFileStatusSchema),
  handler: Effect.fn("desktop.ipc.localMirror.listStatus")(function* () {
    const localMirror = yield* DesktopLocalMirror.DesktopLocalMirror;

    return yield* localMirror.listStatus();
  }),
});

export const openLocalMirrorWorkspace = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.LOCAL_MIRROR_OPEN_WORKSPACE_CHANNEL,
  payload: DesktopLocalMirrorOpenWorkspaceInputSchema,
  result: DesktopLocalMirrorOpenWorkspaceResultSchema,
  handler: Effect.fn("desktop.ipc.localMirror.openWorkspace")(function* (input) {
    const localMirror = yield* DesktopLocalMirror.DesktopLocalMirror;

    return yield* localMirror.openWorkspace(input);
  }),
});

export const stopLocalMirror = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.LOCAL_MIRROR_STOP_MIRROR_CHANNEL,
  payload: DesktopLocalMirrorStopMirrorInputSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.localMirror.stopMirror")(function* (input) {
    const localMirror = yield* DesktopLocalMirror.DesktopLocalMirror;
    yield* localMirror.stopMirror(input);
  }),
});

export const getLocalMirrorState = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.LOCAL_MIRROR_GET_MIRROR_STATE_CHANNEL,
  payload: DesktopLocalMirrorGetMirrorStateInputSchema,
  result: Schema.NullOr(DesktopLocalMirrorWorkspaceStatusSchema),
  handler: Effect.fn("desktop.ipc.localMirror.getMirrorState")(function* (input) {
    const localMirror = yield* DesktopLocalMirror.DesktopLocalMirror;

    return yield* localMirror.getMirrorState(input);
  }),
});

export const listLocalMirrors = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.LOCAL_MIRROR_LIST_MIRRORS_CHANNEL,
  payload: Schema.Undefined,
  result: Schema.Array(DesktopLocalMirrorWorkspaceStatusSchema),
  handler: Effect.fn("desktop.ipc.localMirror.listMirrors")(function* () {
    const localMirror = yield* DesktopLocalMirror.DesktopLocalMirror;

    return yield* localMirror.listMirrors();
  }),
});

export const listLocalMirrorConflicts = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.LOCAL_MIRROR_LIST_CONFLICTS_CHANNEL,
  payload: DesktopLocalMirrorListConflictsInputSchema,
  result: Schema.Array(DesktopLocalMirrorWorkspaceConflictSchema),
  handler: Effect.fn("desktop.ipc.localMirror.listConflicts")(function* (input) {
    const localMirror = yield* DesktopLocalMirror.DesktopLocalMirror;

    return yield* localMirror.listConflicts(input);
  }),
});

export const getLocalMirrorConflictDiff = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.LOCAL_MIRROR_GET_CONFLICT_DIFF_CHANNEL,
  payload: DesktopLocalMirrorConflictDiffInputSchema,
  result: DesktopLocalMirrorConflictDiffResultSchema,
  handler: Effect.fn("desktop.ipc.localMirror.getConflictDiff")(function* (input) {
    const localMirror = yield* DesktopLocalMirror.DesktopLocalMirror;

    return yield* localMirror.getConflictDiff(input);
  }),
});

export const resolveLocalMirrorConflict = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.LOCAL_MIRROR_RESOLVE_CONFLICT_CHANNEL,
  payload: DesktopLocalMirrorResolveConflictInputSchema,
  result: DesktopLocalMirrorResolveConflictResultSchema,
  handler: Effect.fn("desktop.ipc.localMirror.resolveConflict")(function* (input) {
    const localMirror = yield* DesktopLocalMirror.DesktopLocalMirror;

    return yield* localMirror.resolveConflict(input);
  }),
});

export const confirmLocalMirrorMassDelete = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.LOCAL_MIRROR_CONFIRM_MASS_DELETE_CHANNEL,
  payload: DesktopLocalMirrorCircuitBreakerActionInputSchema,
  result: DesktopLocalMirrorCircuitBreakerActionResultSchema,
  handler: Effect.fn("desktop.ipc.localMirror.confirmMassDelete")(function* (input) {
    const localMirror = yield* DesktopLocalMirror.DesktopLocalMirror;

    return yield* localMirror.confirmMassDelete(input);
  }),
});

export const abortLocalMirrorMassDelete = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.LOCAL_MIRROR_ABORT_MASS_DELETE_CHANNEL,
  payload: DesktopLocalMirrorCircuitBreakerActionInputSchema,
  result: DesktopLocalMirrorCircuitBreakerActionResultSchema,
  handler: Effect.fn("desktop.ipc.localMirror.abortMassDelete")(function* (input) {
    const localMirror = yield* DesktopLocalMirror.DesktopLocalMirror;

    return yield* localMirror.abortMassDelete(input);
  }),
});

export const resolveLocalMirrorAccess = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.LOCAL_MIRROR_ACCESS_RESOLVE_CHANNEL,
  payload: DesktopLocalMirrorAccessResolutionInputSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.localMirror.resolveAccess")(function* ({ requestId, access }) {
    const localMirror = yield* DesktopLocalMirror.DesktopLocalMirror;
    yield* localMirror.resolveAccess(requestId, access);
  }),
});

export const notifyLocalMirrorRouteChange = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.LOCAL_MIRROR_NOTIFY_ROUTE_CHANGE_CHANNEL,
  payload: DesktopLocalMirrorRouteUpdateInputSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.localMirror.notifyRouteChange")(function* (input) {
    const localMirror = yield* DesktopLocalMirror.DesktopLocalMirror;
    yield* localMirror.notifyRouteChange(input);
  }),
});

export const cancelLocalMirrorOpenWorkspace = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.LOCAL_MIRROR_CANCEL_OPEN_WORKSPACE_CHANNEL,
  payload: DesktopLocalMirrorOpenControlInputSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.localMirror.cancelOpenWorkspace")(function* (input) {
    const localMirror = yield* DesktopLocalMirror.DesktopLocalMirror;
    yield* localMirror.cancelOpenWorkspace(input);
  }),
});

export const openLocalMirrorWorkspaceNow = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.LOCAL_MIRROR_OPEN_WORKSPACE_NOW_CHANNEL,
  payload: DesktopLocalMirrorOpenControlInputSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.localMirror.openWorkspaceNow")(function* (input) {
    const localMirror = yield* DesktopLocalMirror.DesktopLocalMirror;
    yield* localMirror.openWorkspaceNow(input);
  }),
});

export const pinLocalMirror = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.LOCAL_MIRROR_PIN_MIRROR_CHANNEL,
  payload: DesktopLocalMirrorPinMirrorInputSchema,
  result: Schema.Boolean,
  handler: Effect.fn("desktop.ipc.localMirror.pinMirror")(function* (input) {
    const localMirror = yield* DesktopLocalMirror.DesktopLocalMirror;

    return yield* localMirror.pinMirror(input);
  }),
});

export const removeLocalMirror = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.LOCAL_MIRROR_REMOVE_MIRROR_CHANNEL,
  payload: DesktopLocalMirrorRemoveMirrorInputSchema,
  result: DesktopLocalMirrorRemoveMirrorResultSchema,
  handler: Effect.fn("desktop.ipc.localMirror.removeMirror")(function* (input) {
    const localMirror = yield* DesktopLocalMirror.DesktopLocalMirror;

    return yield* localMirror.removeMirror(input);
  }),
});

export const clearLocalMirrorCache = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.LOCAL_MIRROR_CLEAR_CACHE_CHANNEL,
  payload: Schema.UndefinedOr(DesktopLocalMirrorClearCacheInputSchema),
  result: DesktopLocalMirrorClearCacheResultSchema,
  handler: Effect.fn("desktop.ipc.localMirror.clearCache")(function* (input) {
    const localMirror = yield* DesktopLocalMirror.DesktopLocalMirror;

    return yield* localMirror.clearCache(input);
  }),
});

export const getLocalMirrorCacheStats = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.LOCAL_MIRROR_GET_CACHE_STATS_CHANNEL,
  payload: Schema.Undefined,
  result: DesktopLocalMirrorCacheStatsSchema,
  handler: Effect.fn("desktop.ipc.localMirror.getCacheStats")(function* () {
    const localMirror = yield* DesktopLocalMirror.DesktopLocalMirror;

    return yield* localMirror.getCacheStats();
  }),
});

export const pauseLocalMirror = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.LOCAL_MIRROR_PAUSE_MIRROR_CHANNEL,
  payload: DesktopLocalMirrorPauseMirrorInputSchema,
  result: Schema.Boolean,
  handler: Effect.fn("desktop.ipc.localMirror.pauseMirror")(function* (input) {
    const localMirror = yield* DesktopLocalMirror.DesktopLocalMirror;

    return yield* localMirror.pauseMirror(input);
  }),
});

export const resumeLocalMirror = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.LOCAL_MIRROR_RESUME_MIRROR_CHANNEL,
  payload: DesktopLocalMirrorResumeMirrorInputSchema,
  result: Schema.Boolean,
  handler: Effect.fn("desktop.ipc.localMirror.resumeMirror")(function* (input) {
    const localMirror = yield* DesktopLocalMirror.DesktopLocalMirror;

    return yield* localMirror.resumeMirror(input);
  }),
});

export const getLocalMirrorDiagnostics = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.LOCAL_MIRROR_GET_DIAGNOSTICS_CHANNEL,
  payload: Schema.Undefined,
  result: DesktopLocalMirrorDiagnosticsSnapshotSchema,
  handler: Effect.fn("desktop.ipc.localMirror.getDiagnostics")(function* () {
    const localMirror = yield* DesktopLocalMirror.DesktopLocalMirror;

    return yield* localMirror.getDiagnostics();
  }),
});

export const purgeLocalMirrorEnvironment = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.LOCAL_MIRROR_PURGE_ENVIRONMENT_CHANNEL,
  payload: DesktopLocalMirrorPurgeEnvironmentInputSchema,
  result: DesktopLocalMirrorPurgeEnvironmentResultSchema,
  handler: Effect.fn("desktop.ipc.localMirror.purgeEnvironment")(function* (input) {
    const localMirror = yield* DesktopLocalMirror.DesktopLocalMirror;

    return yield* localMirror.purgeEnvironment(input);
  }),
});

export const notifyLocalMirrorWorktreeDeleted = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.LOCAL_MIRROR_NOTIFY_WORKTREE_DELETED_CHANNEL,
  payload: DesktopLocalMirrorNotifyWorktreeDeletedInputSchema,
  result: DesktopLocalMirrorNotifyWorktreeDeletedResultSchema,
  handler: Effect.fn("desktop.ipc.localMirror.notifyWorktreeDeleted")(function* (input) {
    const localMirror = yield* DesktopLocalMirror.DesktopLocalMirror;

    return yield* localMirror.notifyWorktreeDeleted(input);
  }),
});

export const prewarmLocalMirrorProject = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.LOCAL_MIRROR_PREWARM_PROJECT_CHANNEL,
  payload: DesktopLocalMirrorPrewarmProjectInputSchema,
  result: DesktopLocalMirrorPrewarmResultSchema,
  handler: Effect.fn("desktop.ipc.localMirror.prewarmProject")(function* (input) {
    const localMirror = yield* DesktopLocalMirror.DesktopLocalMirror;

    return yield* localMirror.prewarmProject(input);
  }),
});

export const prewarmLocalMirrorWorktree = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.LOCAL_MIRROR_PREWARM_WORKTREE_CHANNEL,
  payload: DesktopLocalMirrorPrewarmWorktreeInputSchema,
  result: DesktopLocalMirrorPrewarmResultSchema,
  handler: Effect.fn("desktop.ipc.localMirror.prewarmWorktree")(function* (input) {
    const localMirror = yield* DesktopLocalMirror.DesktopLocalMirror;

    return yield* localMirror.prewarmWorktree(input);
  }),
});

export const cancelLocalMirrorPrewarm = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.LOCAL_MIRROR_CANCEL_PREWARM_CHANNEL,
  payload: Schema.UndefinedOr(DesktopLocalMirrorCancelPrewarmInputSchema),
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.localMirror.cancelPrewarm")(function* (input) {
    const localMirror = yield* DesktopLocalMirror.DesktopLocalMirror;
    yield* localMirror.cancelPrewarm(input);
  }),
});

export const setLocalMirrorPrewarmEnabled = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.LOCAL_MIRROR_SET_PREWARM_ENABLED_CHANNEL,
  payload: DesktopLocalMirrorSetPrewarmEnabledInputSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.localMirror.setPrewarmEnabled")(function* (input) {
    const localMirror = yield* DesktopLocalMirror.DesktopLocalMirror;
    yield* localMirror.setPrewarmEnabled(input);
  }),
});
