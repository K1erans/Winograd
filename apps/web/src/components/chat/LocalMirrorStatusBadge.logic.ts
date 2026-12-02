import type {
  DesktopLocalMirrorFileStatus,
  DesktopLocalMirrorWorkspaceStatus,
  EnvironmentId,
} from "@t3tools/contracts";
import { relativePathWithinWorkspace } from "@t3tools/shared/localMirrorPath";

export const LOCAL_MIRROR_FOCUS_CONFLICTS_EVENT = "t3-local-mirror-focus-conflicts" as const;

export interface LocalMirrorFocusConflictsDetail {
  readonly environmentId: EnvironmentId;
  readonly workspaceRoot: string;
}

export function dispatchFocusLocalMirrorConflicts(detail: LocalMirrorFocusConflictsDetail): void {
  if (typeof window === "undefined") return;

  window.dispatchEvent(
    new CustomEvent<LocalMirrorFocusConflictsDetail>(LOCAL_MIRROR_FOCUS_CONFLICTS_EVENT, {
      detail,
    }),
  );

  const panel = document.querySelector<HTMLElement>('[data-slot="local-mirror-conflict-panel"]');
  panel?.scrollIntoView({ behavior: "smooth", block: "nearest" });
}

export type LocalMirrorStatusIndicator =
  | {
      readonly kind: "halted";
    }
  | {
      readonly kind: "conflict";
      readonly conflictCount: number;
    }
  | {
      readonly kind: "paused";
    }
  | {
      readonly kind: "disconnected-pending";
      readonly pendingLocalChanges: number;
    }
  | {
      readonly kind: "disconnected";
      readonly pendingLocalChanges: 0;
    }
  | {
      readonly kind: "error";
      readonly message: string | null;
    }
  | {
      readonly kind: "syncing";
      readonly syncedFiles: number;
      readonly totalFiles: number | null;
    }
  | {
      readonly kind: "read-only";
      readonly pendingLocalChanges: number;
    }
  | {
      readonly kind: "synced";
      readonly syncedFiles: number;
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

  if (active.state === "halted" || (input.mirror?.circuitBreaker ?? null) !== null) {
    return { kind: "halted" };
  }

  const conflictCount =
    input.mirror !== null
      ? input.mirror.conflicts.length
      : input.fileStatus?.state === "conflict"
        ? 1
        : 0;

  if (conflictCount > 0 || active.state === "conflict") {
    return { kind: "conflict", conflictCount: Math.max(1, conflictCount) };
  }

  if (active.state === "paused") {
    return { kind: "paused" };
  }

  if (active.state === "disconnected") {
    return pendingLocalChanges > 0
      ? { kind: "disconnected-pending", pendingLocalChanges }
      : { kind: "disconnected", pendingLocalChanges: 0 };
  }

  if (active.state === "error") {
    return { kind: "error", message: active.lastError ?? null };
  }

  if (active.state === "syncing") {
    return {
      kind: "syncing",
      syncedFiles: input.mirror?.syncedFiles ?? 0,
      totalFiles: input.mirror?.totalFiles ?? null,
    };
  }

  if (active.readOnly === true || input.writeScopeDenied) {
    return { kind: "read-only", pendingLocalChanges };
  }

  return {
    kind: "synced",
    syncedFiles: input.mirror?.syncedFiles ?? 1,
  };
}
