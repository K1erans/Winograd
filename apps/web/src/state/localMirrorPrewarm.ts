import type {
  DesktopLocalMirrorBridge,
  DesktopLocalMirrorPrewarmProjectInput,
  DesktopLocalMirrorPrewarmWorktreeInput,
  EnvironmentId,
} from "@t3tools/contracts";
import {
  canRunLocalMirrorPrewarm,
  defaultPrewarmClock,
  LOCAL_MIRROR_PREWARM_DWELL_MS,
  type MeteredConnectionSnapshot,
  type PrewarmClock,
  type PrewarmTimerHandle,
} from "@t3tools/shared/localMirrorPrewarm";
import type * as Types from "effect/Types";
import { useEffect, useRef } from "react";

import { useClientSettings } from "../hooks/useSettings";

export type WebLocalMirrorPrewarmBridge = Pick<
  DesktopLocalMirrorBridge,
  "prewarmProject" | "prewarmWorktree" | "cancelPrewarm" | "setPrewarmEnabled"
>;

interface BrowserNetworkInformation extends MeteredConnectionSnapshot {
  readonly addEventListener?: (type: "change", listener: () => void) => void;
  readonly removeEventListener?: (type: "change", listener: () => void) => void;
}

function getBrowserNetworkConnection(): BrowserNetworkInformation | null {
  if (typeof navigator === "undefined") return null;

  // SAFETY: Network Information API (`navigator.connection`) is an optional Chromium/Electron extension.
  const nav = navigator as Navigator & { readonly connection?: BrowserNetworkInformation };

  return nav.connection ?? null;
}

function normalizeWorkspacePath(value: string): string {
  const unified = value.replace(/\\/g, "/");

  return unified.length > 1 ? unified.replace(/\/+$/, "") : unified;
}

function isDistinctWorktreePath(
  workspaceRoot: string | null | undefined,
  projectWorkspaceRoot: string | null | undefined,
): boolean {
  if (
    workspaceRoot === null ||
    workspaceRoot === undefined ||
    workspaceRoot.trim().length === 0 ||
    projectWorkspaceRoot === null ||
    projectWorkspaceRoot === undefined ||
    projectWorkspaceRoot.trim().length === 0
  ) {
    return false;
  }

  return normalizeWorkspacePath(workspaceRoot) !== normalizeWorkspacePath(projectWorkspaceRoot);
}

export interface CreateWebLocalMirrorPrewarmControllerOptions {
  readonly bridge: WebLocalMirrorPrewarmBridge | undefined;
  readonly clock?: PrewarmClock;
  readonly getConnection?: () => MeteredConnectionSnapshot | null;
  readonly dwellMs?: number;
  readonly initialEnabled?: boolean;
}

export function createWebLocalMirrorPrewarmController(
  options: CreateWebLocalMirrorPrewarmControllerOptions,
) {
  const clock = options.clock ?? defaultPrewarmClock;
  const getConnection = options.getConnection ?? (() => getBrowserNetworkConnection());
  const dwellMs = Math.max(0, options.dwellMs ?? LOCAL_MIRROR_PREWARM_DWELL_MS);
  let settingsEnabled = options.initialEnabled ?? true;
  let lastSyncedEnabled: boolean | null = null;
  let pendingDwellTimer: PrewarmTimerHandle | null = null;

  const clearPendingDwell = () => {
    if (pendingDwellTimer !== null) {
      clock.clearTimeout(pendingDwellTimer);
      pendingDwellTimer = null;
    }
  };

  const canPrewarmNow = (): boolean =>
    canRunLocalMirrorPrewarm({
      prewarmEnabled: settingsEnabled,
      connection: getConnection(),
    });

  const syncEnabled = (enabled: boolean): void => {
    settingsEnabled = enabled;

    if (lastSyncedEnabled !== enabled) {
      lastSyncedEnabled = enabled;
      void options.bridge?.setPrewarmEnabled?.({ enabled }).catch(() => undefined);
    }

    if (!canPrewarmNow()) {
      clearPendingDwell();
      void options.bridge?.cancelPrewarm?.({ kind: "all" }).catch(() => undefined);
    }
  };

  const handleConnectionChange = (): void => {
    if (!canPrewarmNow()) {
      clearPendingDwell();
      void options.bridge?.cancelPrewarm?.({ kind: "all" }).catch(() => undefined);
    }
  };

  const enterProject = (input: {
    readonly environmentId: EnvironmentId;
    readonly projectId: string;
    readonly workspaceRoot: string;
    readonly environmentLabel?: string | null;
    readonly workspaceLabel?: string | null;
  }): (() => void) => {
    clearPendingDwell();

    if (!options.bridge?.prewarmProject || !canPrewarmNow()) {
      return () => {};
    }

    let active = true;
    let dispatched = false;

    const payload: Types.Mutable<DesktopLocalMirrorPrewarmProjectInput> = {
      environmentId: input.environmentId,
      projectId: input.projectId,
      workspaceRoot: input.workspaceRoot,
    };

    if (input.environmentLabel && input.environmentLabel.trim().length > 0) {
      payload.environmentLabel = input.environmentLabel.trim();
    }

    if (input.workspaceLabel && input.workspaceLabel.trim().length > 0) {
      payload.workspaceLabel = input.workspaceLabel.trim();
    }

    const timerHandle = clock.setTimeout(() => {
      if (pendingDwellTimer === timerHandle) {
        pendingDwellTimer = null;
      }

      if (!active || !canPrewarmNow()) return;

      dispatched = true;
      void options.bridge?.prewarmProject?.(payload).catch(() => undefined);
    }, dwellMs);

    pendingDwellTimer = timerHandle;

    return () => {
      active = false;

      if (pendingDwellTimer === timerHandle) {
        clock.clearTimeout(timerHandle);
        pendingDwellTimer = null;
      }

      if (dispatched) {
        void options.bridge
          ?.cancelPrewarm?.({
            environmentId: input.environmentId,
            projectId: input.projectId,
            workspaceRoot: input.workspaceRoot,
            kind: "project",
          })
          .catch(() => undefined);
      }
    };
  };

  const enterWorktree = (input: {
    readonly environmentId: EnvironmentId;
    readonly projectId: string;
    readonly workspaceRoot: string;
    readonly environmentLabel?: string | null;
    readonly workspaceLabel?: string | null;
    readonly targetCommitSha?: string | null;
  }): (() => void) => {
    if (!options.bridge?.prewarmWorktree || !canPrewarmNow()) {
      return () => {};
    }

    const payload: Types.Mutable<DesktopLocalMirrorPrewarmWorktreeInput> = {
      environmentId: input.environmentId,
      projectId: input.projectId,
      workspaceRoot: input.workspaceRoot,
    };

    if (input.environmentLabel && input.environmentLabel.trim().length > 0) {
      payload.environmentLabel = input.environmentLabel.trim();
    }

    if (input.workspaceLabel && input.workspaceLabel.trim().length > 0) {
      payload.workspaceLabel = input.workspaceLabel.trim();
    }

    if (input.targetCommitSha && input.targetCommitSha.trim().length > 0) {
      payload.targetCommitSha = input.targetCommitSha.trim();
    }

    void options.bridge.prewarmWorktree(payload).catch(() => undefined);

    return () => {
      void options.bridge
        ?.cancelPrewarm?.({
          environmentId: input.environmentId,
          projectId: input.projectId,
          workspaceRoot: input.workspaceRoot,
          kind: "worktree",
        })
        .catch(() => undefined);
    };
  };

  const triggerOpenInHover = (input: {
    readonly environmentId: EnvironmentId;
    readonly projectId: string;
    readonly workspaceRoot: string;
    readonly projectWorkspaceRoot?: string | null;
    readonly environmentLabel?: string | null;
    readonly workspaceLabel?: string | null;
  }): (() => void) => {
    if (!canPrewarmNow()) {
      return () => {};
    }

    if (
      input.projectWorkspaceRoot === undefined ||
      input.projectWorkspaceRoot === null ||
      isDistinctWorktreePath(input.workspaceRoot, input.projectWorkspaceRoot)
    ) {
      return enterWorktree(input);
    }

    if (!options.bridge?.prewarmProject) {
      return () => {};
    }

    const payload: Types.Mutable<DesktopLocalMirrorPrewarmProjectInput> = {
      environmentId: input.environmentId,
      projectId: input.projectId,
      workspaceRoot: input.workspaceRoot,
    };

    if (input.environmentLabel && input.environmentLabel.trim().length > 0) {
      payload.environmentLabel = input.environmentLabel.trim();
    }

    if (input.workspaceLabel && input.workspaceLabel.trim().length > 0) {
      payload.workspaceLabel = input.workspaceLabel.trim();
    }

    void options.bridge.prewarmProject(payload).catch(() => undefined);

    return () => {
      void options.bridge
        ?.cancelPrewarm?.({
          environmentId: input.environmentId,
          projectId: input.projectId,
          workspaceRoot: input.workspaceRoot,
          kind: "project",
        })
        .catch(() => undefined);
    };
  };

  const dispose = (): void => {
    clearPendingDwell();
  };

  return {
    syncEnabled,
    handleConnectionChange,
    enterProject,
    enterWorktree,
    triggerOpenInHover,
    dispose,
  };
}

function getDesktopPrewarmBridge(): WebLocalMirrorPrewarmBridge | undefined {
  return typeof window !== "undefined" ? window.desktopBridge?.localMirror : undefined;
}

export interface UseLocalMirrorPrewarmInput {
  readonly enabled: boolean;
  readonly environmentId: EnvironmentId | null;
  readonly environmentLabel?: string | null;
  readonly projectId: string | null;
  readonly projectWorkspaceRoot: string | null;
  readonly worktreePath: string | null;
}

export function useLocalMirrorPrewarm(input: UseLocalMirrorPrewarmInput): void {
  const prewarmEnabled = useClientSettings((settings) => settings.localMirrorPrewarmEnabled);

  const {
    enabled,
    environmentId,
    environmentLabel,
    projectId,
    projectWorkspaceRoot,
    worktreePath,
  } = input;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- syncs localMirrorPrewarmEnabled and navigator.connection metered status to Desktop Local Mirror IPC
  useEffect(() => {
    const bridge = getDesktopPrewarmBridge();

    if (bridge === undefined) return;

    const controller = createWebLocalMirrorPrewarmController({
      bridge,
      initialEnabled: prewarmEnabled,
    });

    controller.syncEnabled(prewarmEnabled);

    const connection = getBrowserNetworkConnection();

    const onConnectionChange = () => {
      controller.handleConnectionChange();
    };

    connection?.addEventListener?.("change", onConnectionChange);

    return () => {
      connection?.removeEventListener?.("change", onConnectionChange);
      controller.dispose();
    };
  }, [prewarmEnabled]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drives the >3s project dwell timer and Desktop prewarmProject/cancelPrewarm lifecycle while viewing a remote project
  useEffect(() => {
    const bridge = getDesktopPrewarmBridge();

    if (
      !enabled ||
      !prewarmEnabled ||
      bridge === undefined ||
      environmentId === null ||
      projectId === null ||
      projectWorkspaceRoot === null ||
      projectWorkspaceRoot.trim().length === 0
    ) {
      return;
    }

    const controller = createWebLocalMirrorPrewarmController({
      bridge,
      initialEnabled: prewarmEnabled,
    });

    const projectInput: Types.Mutable<Parameters<typeof controller.enterProject>[0]> = {
      environmentId,
      projectId,
      workspaceRoot: projectWorkspaceRoot,
    };

    if (environmentLabel !== undefined) {
      projectInput.environmentLabel = environmentLabel;
    }

    const leaveProject = controller.enterProject(projectInput);

    return () => {
      leaveProject();
      controller.dispose();
    };
  }, [enabled, prewarmEnabled, environmentId, environmentLabel, projectId, projectWorkspaceRoot]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- triggers Desktop prewarmWorktree/cancelPrewarm lifecycle on remote worktree thread open and navigation away
  useEffect(() => {
    const bridge = getDesktopPrewarmBridge();

    if (
      !enabled ||
      !prewarmEnabled ||
      bridge === undefined ||
      environmentId === null ||
      projectId === null ||
      worktreePath === null ||
      !isDistinctWorktreePath(worktreePath, projectWorkspaceRoot)
    ) {
      return;
    }

    const controller = createWebLocalMirrorPrewarmController({
      bridge,
      initialEnabled: prewarmEnabled,
    });

    const worktreeInput: Types.Mutable<Parameters<typeof controller.enterWorktree>[0]> = {
      environmentId,
      projectId,
      workspaceRoot: worktreePath,
    };

    if (environmentLabel !== undefined) {
      worktreeInput.environmentLabel = environmentLabel;
    }

    const leaveWorktree = controller.enterWorktree(worktreeInput);

    return () => {
      leaveWorktree();
      controller.dispose();
    };
  }, [
    enabled,
    prewarmEnabled,
    environmentId,
    environmentLabel,
    projectId,
    projectWorkspaceRoot,
    worktreePath,
  ]);
}

export interface UseOpenInPrewarmHoverInput {
  readonly enabled: boolean;
  readonly environmentId: EnvironmentId;
  readonly environmentLabel?: string | null;
  readonly projectId?: string | null;
  readonly workspaceRoot: string | null;
  readonly projectWorkspaceRoot?: string | null;
}

export function useOpenInPrewarmHover(input: UseOpenInPrewarmHoverInput): () => void {
  const prewarmEnabled = useClientSettings((settings) => settings.localMirrorPrewarmEnabled);
  const cancelHoverRef = useRef<(() => void) | null>(null);

  const {
    enabled,
    environmentId,
    environmentLabel,
    projectId,
    workspaceRoot,
    projectWorkspaceRoot,
  } = input;

  const hoverScopeKey = `${String(enabled)}:${String(prewarmEnabled)}:${environmentId}:${projectId ?? ""}:${workspaceRoot ?? ""}`;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels an active Open in hover worktree pre-warm when navigating away or disabling pre-warming
  useEffect(() => {
    if (hoverScopeKey.length === 0) return;

    return () => {
      cancelHoverRef.current?.();
      cancelHoverRef.current = null;
    };
  }, [hoverScopeKey]);

  const onPrewarmIntent = () => {
    const bridge = getDesktopPrewarmBridge();

    if (
      !enabled ||
      !prewarmEnabled ||
      bridge === undefined ||
      projectId === undefined ||
      projectId === null ||
      projectId.trim().length === 0 ||
      workspaceRoot === null ||
      workspaceRoot.trim().length === 0
    ) {
      return;
    }

    const controller = createWebLocalMirrorPrewarmController({
      bridge,
      initialEnabled: prewarmEnabled,
    });

    const hoverInput: Types.Mutable<Parameters<typeof controller.triggerOpenInHover>[0]> = {
      environmentId,
      projectId,
      workspaceRoot,
    };

    if (projectWorkspaceRoot !== undefined) {
      hoverInput.projectWorkspaceRoot = projectWorkspaceRoot;
    }

    if (environmentLabel !== undefined) {
      hoverInput.environmentLabel = environmentLabel;
    }

    const cancel = controller.triggerOpenInHover(hoverInput);

    cancelHoverRef.current = () => {
      cancel();
      controller.dispose();
    };
  };

  return onPrewarmIntent;
}
