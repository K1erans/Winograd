import type { DesktopLocalMirrorWorkspaceStatus, EnvironmentId } from "@t3tools/contracts";
import { useSyncExternalStore } from "react";

let mirrorsSnapshot: readonly DesktopLocalMirrorWorkspaceStatus[] = [];
const listeners = new Set<() => void>();
let unsubscribeBridge: (() => void) | null = null;

function publishMirrors(next: readonly DesktopLocalMirrorWorkspaceStatus[]): void {
  mirrorsSnapshot = next;

  for (const listener of listeners) listener();
}

function subscribeMirrors(listener: () => void): () => void {
  listeners.add(listener);

  const bridge = typeof window !== "undefined" ? window.desktopBridge?.localMirror : undefined;

  if (bridge !== undefined && unsubscribeBridge === null) {
    unsubscribeBridge = bridge.onMirrorStateChange((next) => {
      publishMirrors(next);
    });
    void bridge
      .listMirrors()
      .then((initial) => {
        if (listeners.size > 0) {
          publishMirrors(initial);
        }
      })
      .catch(() => undefined);
  }

  return () => {
    listeners.delete(listener);

    if (listeners.size === 0 && unsubscribeBridge !== null) {
      unsubscribeBridge();
      unsubscribeBridge = null;
    }
  };
}

function readMirrorsSnapshot(): readonly DesktopLocalMirrorWorkspaceStatus[] {
  return mirrorsSnapshot;
}

function normalizeRootForMatch(value: string): string {
  const unified = value.replace(/\\/g, "/");

  return unified.length > 1 ? unified.replace(/\/+$/, "") : unified;
}

export function useLocalMirrorWorkspaceStatus(
  environmentId: EnvironmentId | null,
  workspaceRoot: string | null,
): DesktopLocalMirrorWorkspaceStatus | null {
  const mirrors = useSyncExternalStore(subscribeMirrors, readMirrorsSnapshot, readMirrorsSnapshot);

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
