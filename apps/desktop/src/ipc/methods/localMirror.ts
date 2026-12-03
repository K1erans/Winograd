import * as C from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DesktopLocalMirror from "../../localMirror/DesktopLocalMirror.ts";
import type * as DesktopLocalLauncher from "../../shell/DesktopLocalLauncher.ts";
import * as Ch from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

type Svc = DesktopLocalMirror.DesktopLocalMirror["Service"];

type ChKey = keyof typeof Ch extends infer K
  ? K extends `LOCAL_MIRROR_${infer R}_CHANNEL`
    ? R
    : never
  : never;

type ScKey = keyof typeof C extends infer K
  ? K extends `DesktopLocalMirror${infer R}Schema`
    ? R
    : never
  : never;

type IpcP = Schema.Codec<unknown, DesktopIpc.DesktopIpcPayload, never, never>;

type IpcR = Schema.Codec<unknown, DesktopIpc.DesktopIpcResult, never, never>;

const [U, V, B, A, N, O] = [
  Schema.Undefined,
  Schema.Void,
  Schema.Boolean,
  Schema.Array,
  Schema.NullOr,
  Schema.UndefinedOr,
];

const s = <K extends ScKey>(k: K) => C[`DesktopLocalMirror${k}Schema`];
const c = <K extends ChKey>(k: K) => Ch[`LOCAL_MIRROR_${k}_CHANNEL`];

const lm = <const Channel extends string, P extends IpcP, R extends IpcR>(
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
  K extends ChKey,
  M extends Exclude<keyof Svc, "resolveAccess">,
  P extends IpcP,
  R extends IpcR,
>(
  cKey: K,
  key: M,
  payload: P,
  result: R,
) =>
  lm(c(cKey), key, payload, result, (svc, i) =>
    // SAFETY: Each method's payload/result schemas match DesktopLocalMirror[M].
    (svc[key] as (arg: P["Type"]) => Effect.Effect<R["Type"]>)(i),
  );

type Pair<K> = K extends `${infer B}Input` ? (`${B}Result` extends ScKey ? B : never) : never;

const mr = <K extends ChKey, M extends Exclude<keyof Svc, "resolveAccess">, P extends Pair<ScKey>>(
  ck: K,
  key: M,
  base: P,
) => m(ck, key, s(`${base}Input`), s(`${base}Result`));

export const LOCAL_MIRROR_IPC_METHODS: ReadonlyArray<
  DesktopIpc.DesktopIpcMethod<
    Schema.SchemaError,
    DesktopLocalMirror.DesktopLocalMirror | DesktopLocalLauncher.DesktopLocalLauncher
  >
> = [
  mr("MATERIALIZE_FILE", "materializeFile", "MaterializeFile"),
  m(
    "DOWNLOAD_SKIPPED_FILE",
    "downloadSkippedFile",
    s("DownloadSkippedFileInput"),
    s("MaterializeFileResult"),
  ),
  m("CLOSE_FILE", "closeFile", s("CloseFileInput"), V),
  m("LIST_STATUS", "listStatus", U, A(s("FileStatus"))),
  mr("OPEN_WORKSPACE", "openWorkspace", "OpenWorkspace"),
  m("CANCEL_OPEN_WORKSPACE", "cancelOpenWorkspace", s("OpenControlInput"), V),
  m("OPEN_WORKSPACE_NOW", "openWorkspaceNow", s("OpenControlInput"), V),
  m("STOP_MIRROR", "stopMirror", s("StopMirrorInput"), V),
  m("PAUSE_MIRROR", "pauseMirror", s("PauseMirrorInput"), B),
  m("RESUME_MIRROR", "resumeMirror", s("ResumeMirrorInput"), B),
  m("GET_DIAGNOSTICS", "getDiagnostics", U, s("DiagnosticsSnapshot")),
  m("GET_MIRROR_STATE", "getMirrorState", s("GetMirrorStateInput"), N(s("WorkspaceStatus"))),
  m("LIST_MIRRORS", "listMirrors", U, A(s("WorkspaceStatus"))),
  m("LIST_CONFLICTS", "listConflicts", s("ListConflictsInput"), A(s("WorkspaceConflict"))),
  mr("GET_CONFLICT_DIFF", "getConflictDiff", "ConflictDiff"),
  mr("RESOLVE_CONFLICT", "resolveConflict", "ResolveConflict"),
  mr("CONFIRM_MASS_DELETE", "confirmMassDelete", "CircuitBreakerAction"),
  mr("ABORT_MASS_DELETE", "abortMassDelete", "CircuitBreakerAction"),
  m("PIN_MIRROR", "pinMirror", s("PinMirrorInput"), B),
  mr("REMOVE_MIRROR", "removeMirror", "RemoveMirror"),
  m("CLEAR_CACHE", "clearCache", O(s("ClearCacheInput")), s("ClearCacheResult")),
  m("GET_CACHE_STATS", "getCacheStats", U, s("CacheStats")),
  mr("PURGE_ENVIRONMENT", "purgeEnvironment", "PurgeEnvironment"),
  mr("NOTIFY_WORKTREE_DELETED", "notifyWorktreeDeleted", "NotifyWorktreeDeleted"),
  lm(
    c("ACCESS_RESOLVE"),
    "resolveAccess",
    s("AccessResolutionInput"),
    V,
    (svc, { requestId, access }) => svc.resolveAccess(requestId, access),
  ),
  m("NOTIFY_ROUTE_CHANGE", "notifyRouteChange", s("RouteUpdateInput"), V),
  m("PREWARM_PROJECT", "prewarmProject", s("PrewarmProjectInput"), s("PrewarmResult")),
  m("PREWARM_WORKTREE", "prewarmWorktree", s("PrewarmWorktreeInput"), s("PrewarmResult")),
  m("CANCEL_PREWARM", "cancelPrewarm", O(s("CancelPrewarmInput")), V),
  m("SET_PREWARM_ENABLED", "setPrewarmEnabled", s("SetPrewarmEnabledInput"), V),
];
