import * as C from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DesktopLocalMirror from "../../localMirror/DesktopLocalMirror.ts";
import * as Ch from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

type Svc = DesktopLocalMirror.DesktopLocalMirror["Service"];

const lm = <const Channel extends string, P extends Schema.Top, R extends Schema.Top>(
  channel: Channel,
  name: string,
  payload: P,
  result: R,
  run: (svc: Svc, input: P["Type"]) => Effect.Effect<R["Type"]>,
) =>
  DesktopIpc.makeIpcMethod({
    channel,
    payload,
    result,
    handler: Effect.fn(`desktop.ipc.localMirror.${name}`)(function* (input) {
      return yield* run(yield* DesktopLocalMirror.DesktopLocalMirror, input);
    }),
  });

const m = <
  const Channel extends string,
  K extends Exclude<keyof Svc, "resolveAccess">,
  P extends Schema.Top,
  R extends Schema.Top,
>(
  channel: Channel,
  key: K,
  payload: P,
  result: R,
) =>
  lm(channel, key, payload, result, (svc, i) =>
    // SAFETY: Each method's payload/result schemas match DesktopLocalMirror[K].
    (svc[key] as (arg: P["Type"]) => Effect.Effect<R["Type"]>)(i),
  );

export const LOCAL_MIRROR_IPC_METHODS = [
  m(
    Ch.LOCAL_MIRROR_MATERIALIZE_FILE_CHANNEL,
    "materializeFile",
    C.DesktopLocalMirrorMaterializeFileInputSchema,
    C.DesktopLocalMirrorMaterializeFileResultSchema,
  ),
  m(
    Ch.LOCAL_MIRROR_DOWNLOAD_SKIPPED_FILE_CHANNEL,
    "downloadSkippedFile",
    C.DesktopLocalMirrorDownloadSkippedFileInputSchema,
    C.DesktopLocalMirrorMaterializeFileResultSchema,
  ),
  m(
    Ch.LOCAL_MIRROR_CLOSE_FILE_CHANNEL,
    "closeFile",
    C.DesktopLocalMirrorCloseFileInputSchema,
    Schema.Void,
  ),
  m(
    Ch.LOCAL_MIRROR_LIST_STATUS_CHANNEL,
    "listStatus",
    Schema.Undefined,
    Schema.Array(C.DesktopLocalMirrorFileStatusSchema),
  ),
  m(
    Ch.LOCAL_MIRROR_OPEN_WORKSPACE_CHANNEL,
    "openWorkspace",
    C.DesktopLocalMirrorOpenWorkspaceInputSchema,
    C.DesktopLocalMirrorOpenWorkspaceResultSchema,
  ),
  m(
    Ch.LOCAL_MIRROR_CANCEL_OPEN_WORKSPACE_CHANNEL,
    "cancelOpenWorkspace",
    C.DesktopLocalMirrorOpenControlInputSchema,
    Schema.Void,
  ),
  m(
    Ch.LOCAL_MIRROR_OPEN_WORKSPACE_NOW_CHANNEL,
    "openWorkspaceNow",
    C.DesktopLocalMirrorOpenControlInputSchema,
    Schema.Void,
  ),
  m(
    Ch.LOCAL_MIRROR_STOP_MIRROR_CHANNEL,
    "stopMirror",
    C.DesktopLocalMirrorStopMirrorInputSchema,
    Schema.Void,
  ),
  m(
    Ch.LOCAL_MIRROR_PAUSE_MIRROR_CHANNEL,
    "pauseMirror",
    C.DesktopLocalMirrorPauseMirrorInputSchema,
    Schema.Boolean,
  ),
  m(
    Ch.LOCAL_MIRROR_RESUME_MIRROR_CHANNEL,
    "resumeMirror",
    C.DesktopLocalMirrorResumeMirrorInputSchema,
    Schema.Boolean,
  ),
  m(
    Ch.LOCAL_MIRROR_GET_DIAGNOSTICS_CHANNEL,
    "getDiagnostics",
    Schema.Undefined,
    C.DesktopLocalMirrorDiagnosticsSnapshotSchema,
  ),
  m(
    Ch.LOCAL_MIRROR_GET_MIRROR_STATE_CHANNEL,
    "getMirrorState",
    C.DesktopLocalMirrorGetMirrorStateInputSchema,
    Schema.NullOr(C.DesktopLocalMirrorWorkspaceStatusSchema),
  ),
  m(
    Ch.LOCAL_MIRROR_LIST_MIRRORS_CHANNEL,
    "listMirrors",
    Schema.Undefined,
    Schema.Array(C.DesktopLocalMirrorWorkspaceStatusSchema),
  ),
  m(
    Ch.LOCAL_MIRROR_LIST_CONFLICTS_CHANNEL,
    "listConflicts",
    C.DesktopLocalMirrorListConflictsInputSchema,
    Schema.Array(C.DesktopLocalMirrorWorkspaceConflictSchema),
  ),
  m(
    Ch.LOCAL_MIRROR_GET_CONFLICT_DIFF_CHANNEL,
    "getConflictDiff",
    C.DesktopLocalMirrorConflictDiffInputSchema,
    C.DesktopLocalMirrorConflictDiffResultSchema,
  ),
  m(
    Ch.LOCAL_MIRROR_RESOLVE_CONFLICT_CHANNEL,
    "resolveConflict",
    C.DesktopLocalMirrorResolveConflictInputSchema,
    C.DesktopLocalMirrorResolveConflictResultSchema,
  ),
  m(
    Ch.LOCAL_MIRROR_CONFIRM_MASS_DELETE_CHANNEL,
    "confirmMassDelete",
    C.DesktopLocalMirrorCircuitBreakerActionInputSchema,
    C.DesktopLocalMirrorCircuitBreakerActionResultSchema,
  ),
  m(
    Ch.LOCAL_MIRROR_ABORT_MASS_DELETE_CHANNEL,
    "abortMassDelete",
    C.DesktopLocalMirrorCircuitBreakerActionInputSchema,
    C.DesktopLocalMirrorCircuitBreakerActionResultSchema,
  ),
  m(
    Ch.LOCAL_MIRROR_PIN_MIRROR_CHANNEL,
    "pinMirror",
    C.DesktopLocalMirrorPinMirrorInputSchema,
    Schema.Boolean,
  ),
  m(
    Ch.LOCAL_MIRROR_REMOVE_MIRROR_CHANNEL,
    "removeMirror",
    C.DesktopLocalMirrorRemoveMirrorInputSchema,
    C.DesktopLocalMirrorRemoveMirrorResultSchema,
  ),
  m(
    Ch.LOCAL_MIRROR_CLEAR_CACHE_CHANNEL,
    "clearCache",
    Schema.UndefinedOr(C.DesktopLocalMirrorClearCacheInputSchema),
    C.DesktopLocalMirrorClearCacheResultSchema,
  ),
  m(
    Ch.LOCAL_MIRROR_GET_CACHE_STATS_CHANNEL,
    "getCacheStats",
    Schema.Undefined,
    C.DesktopLocalMirrorCacheStatsSchema,
  ),
  m(
    Ch.LOCAL_MIRROR_PURGE_ENVIRONMENT_CHANNEL,
    "purgeEnvironment",
    C.DesktopLocalMirrorPurgeEnvironmentInputSchema,
    C.DesktopLocalMirrorPurgeEnvironmentResultSchema,
  ),
  m(
    Ch.LOCAL_MIRROR_NOTIFY_WORKTREE_DELETED_CHANNEL,
    "notifyWorktreeDeleted",
    C.DesktopLocalMirrorNotifyWorktreeDeletedInputSchema,
    C.DesktopLocalMirrorNotifyWorktreeDeletedResultSchema,
  ),
  lm(
    Ch.LOCAL_MIRROR_ACCESS_RESOLVE_CHANNEL,
    "resolveAccess",
    C.DesktopLocalMirrorAccessResolutionInputSchema,
    Schema.Void,
    (svc, { requestId, access }) => svc.resolveAccess(requestId, access),
  ),
  m(
    Ch.LOCAL_MIRROR_NOTIFY_ROUTE_CHANGE_CHANNEL,
    "notifyRouteChange",
    C.DesktopLocalMirrorRouteUpdateInputSchema,
    Schema.Void,
  ),
  m(
    Ch.LOCAL_MIRROR_PREWARM_PROJECT_CHANNEL,
    "prewarmProject",
    C.DesktopLocalMirrorPrewarmProjectInputSchema,
    C.DesktopLocalMirrorPrewarmResultSchema,
  ),
  m(
    Ch.LOCAL_MIRROR_PREWARM_WORKTREE_CHANNEL,
    "prewarmWorktree",
    C.DesktopLocalMirrorPrewarmWorktreeInputSchema,
    C.DesktopLocalMirrorPrewarmResultSchema,
  ),
  m(
    Ch.LOCAL_MIRROR_CANCEL_PREWARM_CHANNEL,
    "cancelPrewarm",
    Schema.UndefinedOr(C.DesktopLocalMirrorCancelPrewarmInputSchema),
    Schema.Void,
  ),
  m(
    Ch.LOCAL_MIRROR_SET_PREWARM_ENABLED_CHANNEL,
    "setPrewarmEnabled",
    C.DesktopLocalMirrorSetPrewarmEnabledInputSchema,
    Schema.Void,
  ),
] as const;
