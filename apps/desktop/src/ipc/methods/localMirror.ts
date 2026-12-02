import {
  DesktopLocalMirrorAccessResolutionInputSchema,
  DesktopLocalMirrorCacheStatsSchema,
  DesktopLocalMirrorClearCacheInputSchema,
  DesktopLocalMirrorClearCacheResultSchema,
  DesktopLocalMirrorCloseFileInputSchema,
  DesktopLocalMirrorFileStatusSchema,
  DesktopLocalMirrorGetMirrorStateInputSchema,
  DesktopLocalMirrorMaterializeFileInputSchema,
  DesktopLocalMirrorMaterializeFileResultSchema,
  DesktopLocalMirrorOpenControlInputSchema,
  DesktopLocalMirrorOpenWorkspaceInputSchema,
  DesktopLocalMirrorOpenWorkspaceResultSchema,
  DesktopLocalMirrorPinMirrorInputSchema,
  DesktopLocalMirrorPurgeEnvironmentInputSchema,
  DesktopLocalMirrorPurgeEnvironmentResultSchema,
  DesktopLocalMirrorRemoveMirrorInputSchema,
  DesktopLocalMirrorRemoveMirrorResultSchema,
  DesktopLocalMirrorStopMirrorInputSchema,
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

export const resolveLocalMirrorAccess = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.LOCAL_MIRROR_ACCESS_RESOLVE_CHANNEL,
  payload: DesktopLocalMirrorAccessResolutionInputSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.localMirror.resolveAccess")(function* ({ requestId, access }) {
    const localMirror = yield* DesktopLocalMirror.DesktopLocalMirror;
    yield* localMirror.resolveAccess(requestId, access);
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

export const purgeLocalMirrorEnvironment = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.LOCAL_MIRROR_PURGE_ENVIRONMENT_CHANNEL,
  payload: DesktopLocalMirrorPurgeEnvironmentInputSchema,
  result: DesktopLocalMirrorPurgeEnvironmentResultSchema,
  handler: Effect.fn("desktop.ipc.localMirror.purgeEnvironment")(function* (input) {
    const localMirror = yield* DesktopLocalMirror.DesktopLocalMirror;

    return yield* localMirror.purgeEnvironment(input);
  }),
});
