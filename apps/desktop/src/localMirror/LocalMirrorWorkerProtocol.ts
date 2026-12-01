import type {
  DesktopLocalMirrorAccessCredentials,
  DesktopLocalMirrorCloseFileInput,
  DesktopLocalMirrorFileStatus,
  DesktopLocalMirrorMaterializeFileInput,
  DesktopLocalMirrorMaterializeFileResult,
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
      readonly type: "access-request";
      readonly requestId: string;
      readonly environmentId: EnvironmentId;
      readonly method: "GET" | "PUT" | "WS";
      readonly path: string;
    }
  | {
      readonly type: "status-change";
      readonly statuses: readonly DesktopLocalMirrorFileStatus[];
    };
