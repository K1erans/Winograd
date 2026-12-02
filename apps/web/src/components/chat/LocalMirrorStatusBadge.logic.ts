import type {
  DesktopLocalMirrorFileStatus,
  DesktopLocalMirrorWorkspaceStatus,
  EnvironmentId,
} from "@t3tools/contracts";
import { relativePathWithinWorkspace } from "@t3tools/shared/localMirrorPath";

export type LocalMirrorStatusIndicator =
  | {
      readonly kind: "disconnected-pending";
      readonly pendingLocalChanges: number;
    }
  | {
      readonly kind: "disconnected";
      readonly pendingLocalChanges: 0;
    }
  | {
      readonly kind: "read-only";
      readonly pendingLocalChanges: number;
    };

export interface ActiveLocalMirrorStatus {
  readonly mirror: DesktopLocalMirrorWorkspaceStatus | null;
  readonly fileStatus: DesktopLocalMirrorFileStatus | null;
}

export function resolveActiveLocalMirrorStatus(input: {
  readonly environmentId: EnvironmentId;
  readonly targetPath: string | null;
  readonly workspaceRoot: string | null;
  readonly isFile: boolean;
  readonly mirrors: readonly DesktopLocalMirrorWorkspaceStatus[];
  readonly files: readonly DesktopLocalMirrorFileStatus[];
}): ActiveLocalMirrorStatus {
  if (input.targetPath === null || input.targetPath.length === 0) {
    return { mirror: null, fileStatus: null };
  }

  const effectiveRoot =
    input.workspaceRoot !== null && input.workspaceRoot.length > 0
      ? input.workspaceRoot
      : !input.isFile
        ? input.targetPath
        : null;

  const mirror =
    effectiveRoot !== null
      ? (input.mirrors.find(
          (candidate) =>
            candidate.environmentId === input.environmentId &&
            candidate.workspaceRoot === effectiveRoot,
        ) ?? null)
      : null;

  if (!input.isFile) {
    return { mirror, fileStatus: null };
  }

  const relativePath =
    effectiveRoot !== null ? relativePathWithinWorkspace(effectiveRoot, input.targetPath) : null;

  const fileStatus =
    effectiveRoot !== null && relativePath !== null
      ? (input.files.find(
          (candidate) =>
            candidate.environmentId === input.environmentId &&
            candidate.workspaceRoot === effectiveRoot &&
            candidate.relativePath === relativePath,
        ) ?? null)
      : null;

  return { mirror, fileStatus };
}

export function deriveLocalMirrorStatusIndicator(input: {
  readonly mirror: DesktopLocalMirrorWorkspaceStatus | null;
  readonly fileStatus: DesktopLocalMirrorFileStatus | null;
  readonly writeScopeDenied: boolean;
}): LocalMirrorStatusIndicator | null {
  const active = input.mirror ?? input.fileStatus;

  if (active === null) return null;

  const pendingLocalChanges = active.pendingLocalChanges ?? 0;

  if (active.state === "disconnected") {
    return pendingLocalChanges > 0
      ? { kind: "disconnected-pending", pendingLocalChanges }
      : { kind: "disconnected", pendingLocalChanges: 0 };
  }

  if (active.readOnly === true || input.writeScopeDenied) {
    return { kind: "read-only", pendingLocalChanges };
  }

  return null;
}
