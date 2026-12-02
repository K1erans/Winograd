import type { DesktopLocalMirrorBridge, DesktopLocalMirrorOpenProgress } from "@t3tools/contracts";
import type * as Types from "effect/Types";
import { msg } from "gt-react";

import { toastManager } from "./components/ui/toast";
import { m } from "./i18n/messages";

export interface LocalMirrorLaunchProgressHandle {
  readonly dispose: () => void;
}

export interface LaunchProgressToastApi {
  readonly add: (
    options: Parameters<typeof toastManager.add>[0],
  ) => ReturnType<typeof toastManager.add>;
  readonly update: (
    id: ReturnType<typeof toastManager.add>,
    options: Parameters<typeof toastManager.update>[1],
  ) => void;
  readonly close: (id: ReturnType<typeof toastManager.add>) => void;
}

export function formatLaunchGateProgressDescription(
  progress: DesktopLocalMirrorOpenProgress,
): string {
  const etaSeconds =
    progress.etaMs !== null && progress.etaMs > 0
      ? Math.max(1, Math.round(progress.etaMs / 1000))
      : null;

  if (progress.totalFiles > 0 && etaSeconds !== null) {
    return m(
      msg("{completed} / {total} files · ~{seconds}s remaining", {
        completed: progress.completedFiles,
        total: progress.totalFiles,
        seconds: etaSeconds,
      }),
    );
  }

  if (etaSeconds !== null) {
    return m(msg("~{seconds}s remaining", { seconds: etaSeconds }));
  }

  if (progress.totalFiles > 0) {
    return m(
      msg("{completed} / {total} files", {
        completed: progress.completedFiles,
        total: progress.totalFiles,
      }),
    );
  }

  return m(msg("Preparing workspace files…"));
}

export function attachLocalMirrorLaunchProgress(input: {
  readonly mirror: DesktopLocalMirrorBridge;
  readonly openSessionId: string;
  readonly toastApi?: LaunchProgressToastApi;
}): LocalMirrorLaunchProgressHandle {
  if (input.mirror.onOpenProgress === undefined) {
    return { dispose: () => undefined };
  }

  const toastApi = input.toastApi ?? toastManager;
  let toastId: ReturnType<typeof toastManager.add> | null = null;
  let disposed = false;

  const closeToast = () => {
    if (toastId !== null) {
      const current = toastId;
      toastId = null;
      toastApi.close(current);
    }
  };

  const handleOpenNow = () => {
    void input.mirror.openWorkspaceNow?.({ openSessionId: input.openSessionId });
  };

  const handleCancel = () => {
    void input.mirror.cancelOpenWorkspace?.({ openSessionId: input.openSessionId });
  };

  const unsubscribe = input.mirror.onOpenProgress((progress) => {
    if (disposed || progress.openSessionId !== input.openSessionId) return;

    if (
      progress.phase === "launching" ||
      progress.phase === "complete" ||
      progress.phase === "cancelled" ||
      progress.phase === "error"
    ) {
      closeToast();

      return;
    }

    if (!progress.showProgressUi) return;

    const title = m(msg("Opening workspace locally…"));
    const description = formatLaunchGateProgressDescription(progress);

    const toastOptions: Types.Mutable<Parameters<typeof toastManager.add>[0]> = {
      type: "loading",
      title,
      description,
      timeout: 0,
      data: {
        actionLayout: "stacked-end",
        secondaryActionProps: {
          children: m(msg("Cancel")),
          onClick: handleCancel,
        },
        onClose: handleCancel,
      },
    };

    if (progress.canOpenNow) {
      toastOptions.actionProps = {
        children: m(msg("Open now")),
        onClick: handleOpenNow,
      };
    }

    if (toastId === null) {
      toastId = toastApi.add(toastOptions);
    } else {
      toastApi.update(toastId, toastOptions);
    }
  });

  return {
    dispose: () => {
      if (disposed) return;
      disposed = true;
      unsubscribe();
      closeToast();
    },
  };
}
