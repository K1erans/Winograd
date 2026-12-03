import type * as C from "@t3tools/contracts";

type I = C.DesktopLocalMirrorCircuitBreakerActionInput;

type O = C.DesktopLocalMirrorCircuitBreakerActionResult;

type MatRes = C.DesktopLocalMirrorMaterializeFileResult;

type PreRes = C.DesktopLocalMirrorPrewarmResult;

export interface LocalMirrorWorkerRpcMap {
  readonly "materialize-file": [C.DesktopLocalMirrorMaterializeFileInput, MatRes];
  readonly "download-skipped-file": [C.DesktopLocalMirrorDownloadSkippedFileInput, MatRes];
  readonly "close-file": [C.DesktopLocalMirrorCloseFileInput, void];
  readonly "list-status": [undefined, readonly C.DesktopLocalMirrorFileStatus[]];
  readonly "open-workspace": [
    C.DesktopLocalMirrorOpenWorkspaceInput,
    C.DesktopLocalMirrorOpenWorkspaceResult,
  ];
  readonly "stop-mirror": [C.DesktopLocalMirrorStopMirrorInput, void];
  readonly "pause-mirror": [C.DesktopLocalMirrorPauseMirrorInput, boolean];
  readonly "resume-mirror": [C.DesktopLocalMirrorResumeMirrorInput, boolean];
  readonly "get-diagnostics": [undefined, C.DesktopLocalMirrorDiagnosticsSnapshot];
  readonly "get-mirror-state": [
    C.DesktopLocalMirrorGetMirrorStateInput,
    C.DesktopLocalMirrorWorkspaceStatus | null,
  ];
  readonly "list-mirrors": [undefined, readonly C.DesktopLocalMirrorWorkspaceStatus[]];
  readonly "list-conflicts": [
    C.DesktopLocalMirrorListConflictsInput,
    readonly C.DesktopLocalMirrorWorkspaceConflict[],
  ];
  readonly "get-conflict-diff": [
    C.DesktopLocalMirrorConflictDiffInput,
    C.DesktopLocalMirrorConflictDiffResult,
  ];
  readonly "resolve-conflict": [
    C.DesktopLocalMirrorResolveConflictInput,
    C.DesktopLocalMirrorResolveConflictResult,
  ];
  readonly "confirm-mass-delete": [I, O];
  readonly "abort-mass-delete": [I, O];
  readonly "pin-mirror": [C.DesktopLocalMirrorPinMirrorInput, boolean];
  readonly "remove-mirror": [
    C.DesktopLocalMirrorRemoveMirrorInput,
    C.DesktopLocalMirrorRemoveMirrorResult,
  ];
  readonly "clear-cache": [
    C.DesktopLocalMirrorClearCacheInput | undefined,
    C.DesktopLocalMirrorClearCacheResult,
  ];
  readonly "get-cache-stats": [number | undefined, C.DesktopLocalMirrorCacheStats];
  readonly "purge-environment": [
    C.DesktopLocalMirrorPurgeEnvironmentInput,
    C.DesktopLocalMirrorPurgeEnvironmentResult,
  ];
  readonly "notify-worktree-deleted": [
    C.DesktopLocalMirrorNotifyWorktreeDeletedInput,
    C.DesktopLocalMirrorNotifyWorktreeDeletedResult,
  ];
  readonly "prewarm-project": [C.DesktopLocalMirrorPrewarmProjectInput, PreRes];
  readonly "prewarm-worktree": [C.DesktopLocalMirrorPrewarmWorktreeInput, PreRes];
}

export type LocalMirrorWorkerRpcMethod = keyof LocalMirrorWorkerRpcMap;

export interface LocalMirrorWorkerNotifyMap {
  readonly "configure-cache": {
    readonly configuredCapBytes?: number;
    readonly autoEvict?: boolean;
    readonly sweepSingleFilesOnQuit?: boolean;
  };
  readonly "cancel-open-workspace": C.DesktopLocalMirrorOpenControlInput;
  readonly "open-workspace-now": C.DesktopLocalMirrorOpenControlInput;
  readonly "route-change": C.DesktopLocalMirrorRouteUpdateInput;
  readonly "cancel-prewarm": C.DesktopLocalMirrorCancelPrewarmInput | undefined;
  readonly "set-prewarm-enabled": boolean;
  readonly "system-suspend": undefined;
  readonly "system-resume": undefined;
}

export type LocalMirrorWorkerNotifyMethod = keyof LocalMirrorWorkerNotifyMap;

export type LocalMirrorMainToWorkerMessage =
  | {
      readonly [M in LocalMirrorWorkerRpcMethod]: {
        readonly type: "rpc";
        readonly rpcId: string;
        readonly method: M;
        readonly input: LocalMirrorWorkerRpcMap[M][0];
      };
    }[LocalMirrorWorkerRpcMethod]
  | {
      readonly [M in LocalMirrorWorkerNotifyMethod]: {
        readonly type: "notify";
        readonly method: M;
        readonly input: LocalMirrorWorkerNotifyMap[M];
      };
    }[LocalMirrorWorkerNotifyMethod]
  | {
      readonly type: "access-response";
      readonly requestId: string;
      readonly access: C.DesktopLocalMirrorAccessCredentials | null;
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
  | { readonly type: "status-change"; readonly statuses: readonly C.DesktopLocalMirrorFileStatus[] }
  | {
      readonly type: "mirror-state-change";
      readonly mirrors: readonly C.DesktopLocalMirrorWorkspaceStatus[];
    }
  | { readonly type: "open-progress"; readonly progress: C.DesktopLocalMirrorOpenProgress };
