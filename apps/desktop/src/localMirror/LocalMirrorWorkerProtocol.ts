import type {
  DesktopLocalMirrorAccessCredentials,
  DesktopLocalMirrorCloseFileInput,
  DesktopLocalMirrorFileStatus,
  DesktopLocalMirrorGetMirrorStateInput,
  DesktopLocalMirrorMaterializeFileInput,
  DesktopLocalMirrorMaterializeFileResult,
  DesktopLocalMirrorOpenControlInput,
  DesktopLocalMirrorOpenProgress,
  DesktopLocalMirrorOpenWorkspaceInput,
  DesktopLocalMirrorOpenWorkspaceResult,
  DesktopLocalMirrorStopMirrorInput,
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
      readonly type: "get-mirror-state";
      readonly rpcId: string;
      readonly input: DesktopLocalMirrorGetMirrorStateInput;
    }
  | {
      readonly type: "list-mirrors";
      readonly rpcId: string;
    }
  | {
      readonly type: "access-response";
      readonly requestId: string;
      readonly access: DesktopLocalMirrorAccessCredentials | null;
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
      readonly type: "access-request";
      readonly requestId: string;
      readonly environmentId: EnvironmentId;
      readonly method: "GET" | "PUT" | "POST" | "DELETE" | "WS";
      readonly path: string;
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
    };
