import {
  AuthFilesystemWriteScope,
  type DesktopLocalMirrorWorkspaceStatus,
  type EnvironmentId,
} from "@t3tools/contracts";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  AlertTriangleIcon,
  CheckIcon,
  CloudOffIcon,
  CopyIcon,
  FolderOpenIcon,
  LockIcon,
  PauseIcon,
  PlayIcon,
  RefreshCwIcon,
  ShieldAlertIcon,
  Trash2Icon,
} from "lucide-react";

import { editorLabelForPlatform } from "../../editorLabels";
import { writeTextToClipboard } from "../../hooks/useCopyToClipboard";
import { announce } from "../../lib/announce";
import { useLocalMirrorSnapshot } from "../../state/localMirrorStatus";
import { useEnvironmentScopeDenied } from "../../state/session";
import { Badge } from "../ui/badge";
import { MenuItem, MenuItemLabel, MenuSeparator } from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { toastManager } from "../ui/toast";
import {
  deriveLocalMirrorStatusIndicator,
  dispatchFocusLocalMirrorConflicts,
  resolveActiveLocalMirrorStatus,
} from "./LocalMirrorStatusBadge.logic";

export function useActiveLocalMirrorForPicker(input: {
  readonly environmentId: EnvironmentId;
  readonly targetPath: string | null;
  readonly workspaceRoot: string | null;
  readonly isFile: boolean;
}) {
  const snapshot = useLocalMirrorSnapshot();

  return resolveActiveLocalMirrorStatus({
    environmentId: input.environmentId,
    targetPath: input.targetPath,
    workspaceRoot: input.workspaceRoot,
    isFile: input.isFile,
    mirrors: snapshot.mirrors,
    files: snapshot.files,
  });
}

export function LocalMirrorStatusBadge({
  environmentId,
  targetPath,
  workspaceRoot,
  isFile,
  onConflictClick,
}: {
  readonly environmentId: EnvironmentId;
  readonly targetPath: string | null;
  readonly workspaceRoot: string | null;
  readonly isFile: boolean;
  readonly onConflictClick?: () => void;
}) {
  const gt = useGT();
  const writeScopeDenied = useEnvironmentScopeDenied(environmentId, AuthFilesystemWriteScope);

  const { mirror, fileStatus } = useActiveLocalMirrorForPicker({
    environmentId,
    targetPath,
    workspaceRoot,
    isFile,
  });

  const indicator = deriveLocalMirrorStatusIndicator({
    mirror,
    fileStatus,
    writeScopeDenied,
  });

  if (indicator === null) return null;

  const effectiveWorkspaceRoot =
    mirror?.workspaceRoot ?? fileStatus?.workspaceRoot ?? workspaceRoot;

  const handleJumpToConflicts = () => {
    if (onConflictClick) {
      onConflictClick();

      return;
    }

    if (effectiveWorkspaceRoot !== null && effectiveWorkspaceRoot.length > 0) {
      dispatchFocusLocalMirrorConflicts({
        environmentId,
        workspaceRoot: effectiveWorkspaceRoot,
      });
    }
  };

  if (indicator.kind === "halted") {
    return (
      <SharedTooltipTrigger
        label={gt("Local Mirror sync halted by safety breaker. Click to review.")}
        render={
          <Badge
            render={<button type="button" onClick={handleJumpToConflicts} />}
            size="sm"
            variant="error"
          >
            <ShieldAlertIcon aria-hidden="true" />
            <span>{gt("Halted")}</span>
          </Badge>
        }
      />
    );
  }

  if (indicator.kind === "conflict") {
    const label = gt("{count, plural, one {{count} conflict} other {{count} conflicts}}", {
      count: indicator.conflictCount,
    });

    return (
      <SharedTooltipTrigger
        label={gt("Click to review and resolve Local Mirror conflicts.")}
        render={
          <Badge
            render={<button type="button" onClick={handleJumpToConflicts} />}
            size="sm"
            variant="warning"
          >
            <AlertTriangleIcon aria-hidden="true" />
            <span>{label}</span>
          </Badge>
        }
      />
    );
  }

  if (indicator.kind === "paused") {
    return (
      <SharedTooltipTrigger
        label={gt("Local Mirror sync is paused. Resume from the Open in menu.")}
        render={
          <Badge size="sm" variant="secondary">
            <PauseIcon aria-hidden="true" />
            <span>{gt("Paused")}</span>
          </Badge>
        }
      />
    );
  }

  if (indicator.kind === "syncing") {
    const label =
      indicator.totalFiles !== null && indicator.totalFiles > 0
        ? gt("Syncing {completed}/{total}", {
            completed: indicator.syncedFiles,
            total: indicator.totalFiles,
          })
        : gt("Syncing");

    return (
      <SharedTooltipTrigger
        label={gt("Syncing Local Mirror files with the remote environment.")}
        render={
          <Badge size="sm" variant="info">
            <RefreshCwIcon aria-hidden="true" />
            <span>{label}</span>
          </Badge>
        }
      />
    );
  }

  if (indicator.kind === "error") {
    return (
      <SharedTooltipTrigger
        label={indicator.message ?? gt("Local Mirror encountered a sync error.")}
        render={
          <Badge size="sm" variant="error">
            <AlertTriangleIcon aria-hidden="true" />
            <span>{gt("Sync error")}</span>
          </Badge>
        }
      />
    );
  }

  if (indicator.kind === "read-only") {
    const tooltip =
      indicator.pendingLocalChanges > 0
        ? gt(
            "{count, plural, one {{count} local edit will not sync with read-only access} other {{count} local edits will not sync with read-only access}}",
            { count: indicator.pendingLocalChanges },
          )
        : gt("Remote changes sync locally; local edits are not pushed.");

    return (
      <SharedTooltipTrigger
        label={tooltip}
        render={
          <Badge size="sm" variant="secondary">
            <LockIcon aria-hidden="true" />
            <span>{gt("Read-only access")}</span>
          </Badge>
        }
      />
    );
  }

  if (indicator.kind === "disconnected-pending") {
    const tooltip = gt(
      "{count, plural, one {{count} local change waiting to sync on reconnect} other {{count} local changes waiting to sync on reconnect}}",
      { count: indicator.pendingLocalChanges },
    );

    return (
      <SharedTooltipTrigger
        label={tooltip}
        render={
          <Badge size="sm" variant="warning">
            <CloudOffIcon aria-hidden="true" />
            <span>{gt("Disconnected · Pending sync")}</span>
          </Badge>
        }
      />
    );
  }

  if (indicator.kind === "disconnected") {
    return (
      <SharedTooltipTrigger
        label={gt("Local files remain editable offline and reconcile automatically on reconnect.")}
        render={
          <Badge size="sm" variant="warning">
            <CloudOffIcon aria-hidden="true" />
            <span>{gt("Disconnected")}</span>
          </Badge>
        }
      />
    );
  }

  return (
    <SharedTooltipTrigger
      label={gt(
        "{count, plural, one {Local Mirror synced ({count} file)} other {Local Mirror synced ({count} files)}}",
        { count: indicator.syncedFiles },
      )}
      render={
        <Badge size="sm" variant="success">
          <CheckIcon aria-hidden="true" />
          <span>{gt("Synced")}</span>
        </Badge>
      }
    />
  );
}

export function LocalMirrorDropdownItems({
  mirror,
  density = "default",
}: {
  readonly mirror: DesktopLocalMirrorWorkspaceStatus;
  readonly density?: "default" | "touch";
}) {
  const gt = useGT();
  const messages = useMessages();
  const fileManagerLabel = editorLabelForPlatform("file-manager", navigator.platform, messages);
  const isPaused = mirror.state === "paused";
  const hasConflicts = mirror.conflicts.length > 0 || (mirror.circuitBreaker ?? null) !== null;

  const handleReveal = async () => {
    const launcher = window.desktopBridge?.localLauncher;

    if (!launcher) return;
    await launcher.openPath({ path: mirror.localPath, editor: "file-manager", reveal: true });
  };

  const handleCopyLocalPath = async () => {
    const launcher = window.desktopBridge?.localLauncher;

    if (launcher) {
      const result = await launcher.copyPath(mirror.localPath);

      if (result.ok) {
        announce(gt("Copied local path"));

        return;
      }
    }

    await writeTextToClipboard(mirror.localPath);
    announce(gt("Copied local path"));
  };

  const handleTogglePause = async () => {
    const bridge = window.desktopBridge?.localMirror;

    if (!bridge) return;

    if (isPaused) {
      await bridge.resumeMirror?.({
        environmentId: mirror.environmentId,
        workspaceRoot: mirror.workspaceRoot,
      });
      announce(gt("Resumed Local Mirror sync"));
    } else {
      await bridge.pauseMirror?.({
        environmentId: mirror.environmentId,
        workspaceRoot: mirror.workspaceRoot,
      });
      announce(gt("Paused Local Mirror sync"));
    }
  };

  const handleStopAndRemove = async () => {
    const bridge = window.desktopBridge?.localMirror;

    if (!bridge) return;

    if (bridge.removeMirror) {
      await bridge.removeMirror({
        environmentId: mirror.environmentId,
        workspaceRoot: mirror.workspaceRoot,
        force: true,
      });
    } else {
      await bridge.stopMirror({
        environmentId: mirror.environmentId,
        workspaceRoot: mirror.workspaceRoot,
        removeFiles: true,
      });
    }

    toastManager.add({
      type: "success",
      title: gt("Stopped and removed Local Mirror"),
    });
  };

  return (
    <>
      <MenuSeparator />
      {hasConflicts ? (
        <MenuItem
          density={density}
          onClick={() => {
            dispatchFocusLocalMirrorConflicts({
              environmentId: mirror.environmentId,
              workspaceRoot: mirror.workspaceRoot,
            });
          }}
        >
          <AlertTriangleIcon aria-hidden="true" className="text-warning-foreground" />
          <MenuItemLabel>
            {mirror.conflicts.length > 0
              ? gt(
                  "{count, plural, one {Resolve {count} conflict} other {Resolve {count} conflicts}}",
                  { count: mirror.conflicts.length },
                )
              : gt("Review halted mirror")}
          </MenuItemLabel>
        </MenuItem>
      ) : null}
      <MenuItem
        density={density}
        onClick={() => {
          void handleReveal();
        }}
      >
        <FolderOpenIcon aria-hidden="true" className="text-muted-foreground" />
        <MenuItemLabel>
          <T>
            Reveal in <Var>{fileManagerLabel}</Var>
          </T>
        </MenuItemLabel>
      </MenuItem>
      <MenuItem
        density={density}
        onClick={() => {
          void handleCopyLocalPath();
        }}
      >
        <CopyIcon aria-hidden="true" className="text-muted-foreground" />
        <MenuItemLabel>
          <T>Copy Local Path</T>
        </MenuItemLabel>
      </MenuItem>
      <MenuItem
        density={density}
        onClick={() => {
          void handleTogglePause();
        }}
      >
        {isPaused ? (
          <PlayIcon aria-hidden="true" className="text-muted-foreground" />
        ) : (
          <PauseIcon aria-hidden="true" className="text-muted-foreground" />
        )}
        <MenuItemLabel>{isPaused ? <T>Resume Sync</T> : <T>Pause Sync</T>}</MenuItemLabel>
      </MenuItem>
      <MenuItem
        density={density}
        variant="destructive"
        onClick={() => {
          void handleStopAndRemove();
        }}
      >
        <Trash2Icon aria-hidden="true" />
        <MenuItemLabel>
          <T>Stop &amp; Remove Mirror</T>
        </MenuItemLabel>
      </MenuItem>
    </>
  );
}
