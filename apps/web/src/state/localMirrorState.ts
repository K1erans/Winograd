import type { DesktopLocalMirrorWorkspaceStatus, EnvironmentId } from "@t3tools/contracts";

import { useLocalMirrorSnapshot } from "./localMirrorStatus";

function normalizeRootForMatch(value: string): string {
  const unified = value.replace(/\\/g, "/");

  return unified.length > 1 ? unified.replace(/\/+$/, "") : unified;
}

export function useLocalMirrorWorkspaceStatus(
  environmentId: EnvironmentId | null,
  workspaceRoot: string | null,
): DesktopLocalMirrorWorkspaceStatus | null {
  const { mirrors } = useLocalMirrorSnapshot();

  if (environmentId === null || workspaceRoot === null || workspaceRoot.trim().length === 0) {
    return null;
  }

  const normalizedRoot = normalizeRootForMatch(workspaceRoot.trim());

  return (
    mirrors.find(
      (mirror) =>
        mirror.environmentId === environmentId &&
        normalizeRootForMatch(mirror.workspaceRoot) === normalizedRoot,
    ) ?? null
  );
}
