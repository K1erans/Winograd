import type {
  DesktopLocalMirrorWorkspaceConflictReason,
  DesktopLocalMirrorWorkspaceStatus,
  EnvironmentId,
} from "@t3tools/contracts";

function normalizeRoot(root: string): string {
  return root.replace(/[\\/]+$/, "");
}

export function findWorkspaceMirrorStatus(
  mirrors: readonly DesktopLocalMirrorWorkspaceStatus[],
  environmentId: EnvironmentId,
  workspaceRoot: string | null,
): DesktopLocalMirrorWorkspaceStatus | null {
  if (workspaceRoot === null || workspaceRoot.trim().length === 0) return null;

  const targetRoot = normalizeRoot(workspaceRoot.trim());

  return (
    mirrors.find(
      (mirror) =>
        mirror.environmentId === environmentId &&
        normalizeRoot(mirror.workspaceRoot) === targetRoot,
    ) ?? null
  );
}

export function isModifyDeleteConflict(reason: DesktopLocalMirrorWorkspaceConflictReason): boolean {
  return reason === "modify-delete-local" || reason === "modify-delete-remote";
}

export function conflictActionPair(reason: DesktopLocalMirrorWorkspaceConflictReason) {
  if (isModifyDeleteConflict(reason)) {
    return {
      primary: "keep-modified" as const,
      secondary: "confirm-delete" as const,
    };
  }

  return {
    primary: "keep-local" as const,
    secondary: "keep-remote" as const,
  };
}

export function formatCircuitBreakerPercent(ratio: number): number {
  if (!Number.isFinite(ratio)) return 0;

  return Math.max(0, Math.min(100, Math.round(ratio * 100)));
}
