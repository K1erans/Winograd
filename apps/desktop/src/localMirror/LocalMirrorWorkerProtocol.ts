import type {
  DesktopLocalMirrorAccessCredentials,
  DesktopLocalMirrorCacheStats,
  DesktopLocalMirrorCancelPrewarmInput,
  DesktopLocalMirrorCircuitBreakerActionInput,
  DesktopLocalMirrorCircuitBreakerActionResult,
  DesktopLocalMirrorClearCacheInput,
  DesktopLocalMirrorClearCacheResult,
  DesktopLocalMirrorCloseFileInput,
  DesktopLocalMirrorConflictDiffInput,
  DesktopLocalMirrorConflictDiffResult,
  DesktopLocalMirrorDiagnosticsSnapshot,
  DesktopLocalMirrorDownloadSkippedFileInput,
  DesktopLocalMirrorFileStatus,
  DesktopLocalMirrorGetMirrorStateInput,
  DesktopLocalMirrorListConflictsInput,
  DesktopLocalMirrorMaterializeFileInput,
  DesktopLocalMirrorMaterializeFileResult,
  DesktopLocalMirrorNotifyWorktreeDeletedInput,
  DesktopLocalMirrorNotifyWorktreeDeletedResult,
  DesktopLocalMirrorOpenControlInput,
  DesktopLocalMirrorOpenProgress,
  DesktopLocalMirrorOpenWorkspaceInput,
  DesktopLocalMirrorOpenWorkspaceResult,
  DesktopLocalMirrorPauseMirrorInput,
  DesktopLocalMirrorPinMirrorInput,
  DesktopLocalMirrorPrewarmProjectInput,
  DesktopLocalMirrorPrewarmResult,
  DesktopLocalMirrorPrewarmWorktreeInput,
  DesktopLocalMirrorPurgeEnvironmentInput,
  DesktopLocalMirrorPurgeEnvironmentResult,
  DesktopLocalMirrorRemoveMirrorInput,
  DesktopLocalMirrorRemoveMirrorResult,
  DesktopLocalMirrorResolveConflictInput,
  DesktopLocalMirrorResolveConflictResult,
  DesktopLocalMirrorResumeMirrorInput,
  DesktopLocalMirrorRouteUpdateInput,
  DesktopLocalMirrorStopMirrorInput,
  DesktopLocalMirrorWorkspaceConflict,
  DesktopLocalMirrorWorkspaceStatus,
  EnvironmentId,
} from "@t3tools/contracts";

export type LocalMirrorMainToWorkerMessage =
  | {
      readonly type: "materialize-file";
      readonly rpcId: string;
      readonly input: DesktopLocalMirrorMaterializeFileInput;
    }
  | {
      readonly type: "download-skipped-file";
      readonly rpcId: string;
      readonly input: DesktopLocalMirrorDownloadSkippedFileInput;
    }
  | {
      readonly type: "close-file";
      readonly rpcId: string;
      readonly input: DesktopLocalMirrorCloseFileInput;
    }
  | {
      readonly type: "list-status";
      readonly rpcId: string;
    }
  | {
      readonly type: "open-workspace";
      readonly rpcId: string;
      readonly input: DesktopLocalMirrorOpenWorkspaceInput;
    }
  | {
      readonly type: "cancel-open-workspace";
      readonly input: DesktopLocalMirrorOpenControlInput;
    }
  | {
      readonly type: "open-workspace-now";
      readonly input: DesktopLocalMirrorOpenControlInput;
    }
  | {
      readonly type: "stop-mirror";
      readonly rpcId: string;
      readonly input: DesktopLocalMirrorStopMirrorInput;
    }
  | {
      readonly type: "pause-mirror";
      readonly rpcId: string;
      readonly input: DesktopLocalMirrorPauseMirrorInput;
    }
  | {
      readonly type: "resume-mirror";
      readonly rpcId: string;
      readonly input: DesktopLocalMirrorResumeMirrorInput;
    }
  | {
      readonly type: "get-diagnostics";
      readonly rpcId: string;
    }
  | {
      readonly type: "get-mirror-state";
      readonly rpcId: string;
      readonly input: DesktopLocalMirrorGetMirrorStateInput;
    }
  | {
      readonly type: "list-mirrors";
      readonly rpcId: string;
    }
  | {
      readonly type: "list-conflicts";
      readonly rpcId: string;
      readonly input: DesktopLocalMirrorListConflictsInput;
    }
  | {
      readonly type: "get-conflict-diff";
      readonly rpcId: string;
      readonly input: DesktopLocalMirrorConflictDiffInput;
    }
  | {
      readonly type: "resolve-conflict";
      readonly rpcId: string;
      readonly input: DesktopLocalMirrorResolveConflictInput;
    }
  | {
      readonly type: "confirm-mass-delete";
      readonly rpcId: string;
      readonly input: DesktopLocalMirrorCircuitBreakerActionInput;
    }
  | {
      readonly type: "abort-mass-delete";
      readonly rpcId: string;
      readonly input: DesktopLocalMirrorCircuitBreakerActionInput;
    }
  | {
      readonly type: "pin-mirror";
      readonly rpcId: string;
      readonly input: DesktopLocalMirrorPinMirrorInput;
    }
  | {
      readonly type: "remove-mirror";
      readonly rpcId: string;
      readonly input: DesktopLocalMirrorRemoveMirrorInput;
    }
  | {
      readonly type: "clear-cache";
      readonly rpcId: string;
      readonly input?: DesktopLocalMirrorClearCacheInput;
    }
  | {
      readonly type: "get-cache-stats";
      readonly rpcId: string;
      readonly configuredCapBytes?: number;
    }
  | {
      readonly type: "purge-environment";
      readonly rpcId: string;
      readonly input: DesktopLocalMirrorPurgeEnvironmentInput;
    }
  | {
      readonly type: "notify-worktree-deleted";
      readonly rpcId: string;
      readonly input: DesktopLocalMirrorNotifyWorktreeDeletedInput;
    }
  | {
      readonly type: "configure-cache";
      readonly configuredCapBytes?: number;
      readonly autoEvict?: boolean;
      readonly sweepSingleFilesOnQuit?: boolean;
    }
  | {
      readonly type: "access-response";
      readonly requestId: string;
      readonly access: DesktopLocalMirrorAccessCredentials | null;
    }
  | {
      readonly type: "route-change";
      readonly input: DesktopLocalMirrorRouteUpdateInput;
    }
  | {
      readonly type: "prewarm-project";
      readonly rpcId: string;
      readonly input: DesktopLocalMirrorPrewarmProjectInput;
    }
  | {
      readonly type: "prewarm-worktree";
      readonly rpcId: string;
      readonly input: DesktopLocalMirrorPrewarmWorktreeInput;
    }
  | {
      readonly type: "cancel-prewarm";
      readonly input?: DesktopLocalMirrorCancelPrewarmInput;
    }
  | {
      readonly type: "set-prewarm-enabled";
      readonly enabled: boolean;
    }
  | {
      readonly type: "system-suspend";
    }
  | {
      readonly type: "system-resume";
    }
  | {
      readonly type: "shutdown";
    };

export type LocalMirrorWorkerToMainMessage =
  | {
      readonly type: "materialize-file-result";
      readonly rpcId: string;
      readonly result: DesktopLocalMirrorMaterializeFileResult;
    }
  | {
      readonly type: "close-file-result";
      readonly rpcId: string;
    }
  | {
      readonly type: "list-status-result";
      readonly rpcId: string;
      readonly statuses: readonly DesktopLocalMirrorFileStatus[];
    }
  | {
      readonly type: "open-workspace-result";
      readonly rpcId: string;
      readonly result: DesktopLocalMirrorOpenWorkspaceResult;
    }
  | {
      readonly type: "stop-mirror-result";
      readonly rpcId: string;
    }
  | {
      readonly type: "pause-mirror-result";
      readonly rpcId: string;
      readonly paused: boolean;
    }
  | {
      readonly type: "resume-mirror-result";
      readonly rpcId: string;
      readonly resumed: boolean;
    }
  | {
      readonly type: "get-diagnostics-result";
      readonly rpcId: string;
      readonly snapshot: DesktopLocalMirrorDiagnosticsSnapshot;
    }
  | {
      readonly type: "get-mirror-state-result";
      readonly rpcId: string;
      readonly mirror: DesktopLocalMirrorWorkspaceStatus | null;
    }
  | {
      readonly type: "list-mirrors-result";
      readonly rpcId: string;
      readonly mirrors: readonly DesktopLocalMirrorWorkspaceStatus[];
    }
  | {
      readonly type: "list-conflicts-result";
      readonly rpcId: string;
      readonly conflicts: readonly DesktopLocalMirrorWorkspaceConflict[];
    }
  | {
      readonly type: "get-conflict-diff-result";
      readonly rpcId: string;
      readonly result: DesktopLocalMirrorConflictDiffResult;
    }
  | {
      readonly type: "resolve-conflict-result";
      readonly rpcId: string;
      readonly result: DesktopLocalMirrorResolveConflictResult;
    }
  | {
      readonly type: "confirm-mass-delete-result";
      readonly rpcId: string;
      readonly result: DesktopLocalMirrorCircuitBreakerActionResult;
    }
  | {
      readonly type: "abort-mass-delete-result";
      readonly rpcId: string;
      readonly result: DesktopLocalMirrorCircuitBreakerActionResult;
    }
  | {
      readonly type: "pin-mirror-result";
      readonly rpcId: string;
      readonly pinned: boolean;
    }
  | {
      readonly type: "remove-mirror-result";
      readonly rpcId: string;
      readonly result: DesktopLocalMirrorRemoveMirrorResult;
    }
  | {
      readonly type: "clear-cache-result";
      readonly rpcId: string;
      readonly result: DesktopLocalMirrorClearCacheResult;
    }
  | {
      readonly type: "get-cache-stats-result";
      readonly rpcId: string;
      readonly stats: DesktopLocalMirrorCacheStats;
    }
  | {
      readonly type: "purge-environment-result";
      readonly rpcId: string;
      readonly result: DesktopLocalMirrorPurgeEnvironmentResult;
    }
  | {
      readonly type: "notify-worktree-deleted-result";
      readonly rpcId: string;
      readonly result: DesktopLocalMirrorNotifyWorktreeDeletedResult;
    }
  | {
      readonly type: "access-request";
      readonly requestId: string;
      readonly environmentId: EnvironmentId;
      readonly method: "GET" | "PUT" | "POST" | "DELETE" | "WS";
      readonly path: string;
      readonly forceRefresh?: boolean;
    }
  | {
      readonly type: "status-change";
      readonly statuses: readonly DesktopLocalMirrorFileStatus[];
    }
  | {
      readonly type: "mirror-state-change";
      readonly mirrors: readonly DesktopLocalMirrorWorkspaceStatus[];
    }
  | {
      readonly type: "open-progress";
      readonly progress: DesktopLocalMirrorOpenProgress;
    }
  | {
      readonly type: "prewarm-project-result";
      readonly rpcId: string;
      readonly result: DesktopLocalMirrorPrewarmResult;
    }
  | {
      readonly type: "prewarm-worktree-result";
      readonly rpcId: string;
      readonly result: DesktopLocalMirrorPrewarmResult;
    };
