import {
  type DesktopLocalMirrorWorkspaceStatus,
  type EnvironmentId,
  type EditorId,
} from "@t3tools/contracts";
import { fileDisplayName } from "@t3tools/shared/path";
import { useGT } from "gt-react";
import {
  ClipboardCopyIcon,
  FolderOpenIcon,
  FolderSyncIcon,
  HardDriveIcon,
  PauseIcon,
  PinIcon,
  PinOffIcon,
  PlayIcon,
  SquareArrowOutUpRightIcon,
  Trash2Icon,
} from "lucide-react";
import { useEffect, useState } from "react";

import { usePreferredEditor } from "../editorPreferences";
import { writeTextToClipboard } from "../hooks/useCopyToClipboard";
import { useOpenInDispatch } from "../openInDispatch";
import { useEnvironments } from "../state/environments";
import { useLocalMirrorSnapshot } from "../state/localMirrorStatus";
import {
  ADDON_ICON_CLASS,
  ITEM_ICON_CLASS,
  type CommandPaletteActionItem,
  type CommandPaletteGroup,
  type CommandPaletteSubmenuItem,
} from "./CommandPalette.logic";
import { toastManager } from "./ui/toast";

/** Prefix of this submenu's group values; the palette rebuilds them live while it is open. */
export const LOCAL_MIRROR_GROUP_PREFIX = "local-mirrors:";

function mirrorPinKey(environmentId: EnvironmentId, workspaceRoot: string): string {
  return `${environmentId}\0${workspaceRoot}`;
}

export interface CommandPaletteLocalMirrorResult {
  readonly localMirrorItem: CommandPaletteSubmenuItem | null;
  readonly localMirrorActions: readonly CommandPaletteActionItem[];
}

export function useCommandPaletteLocalMirrorItems(input: {
  readonly activeWorkspace: {
    readonly environmentId: EnvironmentId;
    readonly workspaceRoot: string;
  } | null;
}): CommandPaletteLocalMirrorResult {
  const gt = useGT();
  const snapshot = useLocalMirrorSnapshot();
  const { environments } = useEnvironments();
  const [pinnedKeys, setPinnedKeys] = useState<ReadonlySet<string>>(() => new Set());

  const openIn = useOpenInDispatch(
    input.activeWorkspace?.environmentId ?? null,
    "open workspace locally",
  );

  const localEditors = openIn.desktopLocalEditors;
  const [preferredEditor] = usePreferredEditor(localEditors);

  const mirrorBridge =
    typeof window !== "undefined" ? window.desktopBridge?.localMirror : undefined;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads pinned mirror metadata from Electron desktopBridge cache stats
  useEffect(() => {
    if (!mirrorBridge?.getCacheStats) return;

    let cancelled = false;

    void mirrorBridge
      .getCacheStats()
      .then((stats) => {
        if (cancelled) return;
        const next = new Set<string>();

        for (const entry of stats.entries) {
          if (entry.kind === "mirror" && entry.pinned) {
            next.add(mirrorPinKey(entry.environmentId, entry.workspaceRoot));
          }
        }

        setPinnedKeys(next);
      })
      .catch(() => undefined);

    return () => {
      cancelled = true;
    };
  }, [mirrorBridge]);

  const mirrors = snapshot.mirrors;
  const activeWorkspace = input.activeWorkspace;
  const canOpenWorkspaceLocally = activeWorkspace !== null && openIn.canOpenLocally;

  const activeWorkspaceMirror =
    activeWorkspace !== null
      ? (mirrors.find(
          (candidate) =>
            candidate.environmentId === activeWorkspace.environmentId &&
            candidate.workspaceRoot === activeWorkspace.workspaceRoot,
        ) ?? null)
      : null;

  const resolvePreferredEditor = (): EditorId =>
    preferredEditor ?? localEditors[0] ?? "file-manager";

  const localMirrorActions: CommandPaletteActionItem[] = [];

  if (canOpenWorkspaceLocally && activeWorkspace !== null) {
    localMirrorActions.push(
      {
        kind: "action",
        value: "action:local-mirror:open-workspace",
        title: gt("Open Workspace Locally"),
        description: fileDisplayName(activeWorkspace.workspaceRoot),
        searchTerms: ["open locally", "local mirror", "open workspace locally", "mirror"],
        icon: <FolderSyncIcon className={ITEM_ICON_CLASS} />,
        run: async () => {
          await openIn.dispatch({
            action: "open-editor",
            targetPath: activeWorkspace.workspaceRoot,
            editor: resolvePreferredEditor(),
            isFile: false,
            transport: "local-mirror",
          });
        },
      },
      {
        kind: "action",
        value: "action:local-mirror:copy-workspace-path",
        title: gt("Copy Local Workspace Path"),
        description: fileDisplayName(activeWorkspace.workspaceRoot),
        searchTerms: ["copy local path", "local mirror", "workspace path", "copy path"],
        icon: <ClipboardCopyIcon className={ITEM_ICON_CLASS} />,
        run: async () => {
          if (activeWorkspaceMirror !== null) {
            const launcher = window.desktopBridge?.localLauncher;

            if (launcher) {
              const result = await launcher.copyPath(activeWorkspaceMirror.localPath);

              if (result.ok) {
                toastManager.add({
                  type: "success",
                  title: gt("Copied local workspace path"),
                });

                return;
              }
            }

            await writeTextToClipboard(activeWorkspaceMirror.localPath);
            toastManager.add({
              type: "success",
              title: gt("Copied local workspace path"),
            });

            return;
          }

          await openIn.dispatch({
            action: "copy-local-path",
            targetPath: activeWorkspace.workspaceRoot,
            isFile: false,
            transport: "local-mirror",
          });
          toastManager.add({
            type: "success",
            title: gt("Copied local workspace path"),
          });
        },
      },
    );
  }

  if (!mirrorBridge || (mirrors.length === 0 && localMirrorActions.length === 0)) {
    return { localMirrorItem: null, localMirrorActions };
  }

  const labelOf = (environmentId: EnvironmentId) =>
    environments.find((environment) => environment.environmentId === environmentId)?.label ??
    environmentId;

  const statusLabelOf = (mirror: DesktopLocalMirrorWorkspaceStatus): string => {
    if (mirror.state === "halted" || (mirror.circuitBreaker ?? null) !== null) {
      return gt("Halted");
    }

    if (mirror.conflicts.length > 0 || mirror.state === "conflict") {
      return gt("{count, plural, one {{count} conflict} other {{count} conflicts}}", {
        count: Math.max(1, mirror.conflicts.length),
      });
    }

    if (mirror.state === "paused") return gt("Paused");

    if (mirror.state === "disconnected") return gt("Disconnected");

    if (mirror.state === "syncing") return gt("Syncing");

    if (mirror.state === "error") return gt("Sync error");

    if (mirror.readOnly === true) return gt("Read-only");

    return gt("Synced");
  };

  const mirrorSubmenuItem = (
    mirror: DesktopLocalMirrorWorkspaceStatus,
  ): CommandPaletteSubmenuItem => {
    const workspaceName = fileDisplayName(mirror.workspaceRoot);
    const environment = labelOf(mirror.environmentId);
    const isPinned = pinnedKeys.has(mirrorPinKey(mirror.environmentId, mirror.workspaceRoot));
    const isPaused = mirror.state === "paused";
    const statusText = statusLabelOf(mirror);

    const descriptionParts = [environment, statusText];

    if (isPinned) {
      descriptionParts.push(gt("Pinned"));
    }

    return {
      kind: "submenu",
      value: `local-mirror:${mirror.environmentId}:${mirror.workspaceRoot}`,
      title: workspaceName,
      description: descriptionParts.join(" · "),
      searchTerms: [
        workspaceName,
        mirror.workspaceRoot,
        environment,
        statusText,
        "local mirror",
        ...(isPinned ? ["pinned"] : []),
      ],
      icon: <HardDriveIcon className={ITEM_ICON_CLASS} />,
      addonIcon: <HardDriveIcon className={ADDON_ICON_CLASS} />,
      groups: [
        {
          value: "local-mirror-actions",
          label: `${workspaceName} (${environment})`,
          items: [
            {
              kind: "action",
              value: "local-mirror:open",
              title: gt("Open", { $context: "verb, opens the local mirror in an editor" }),
              searchTerms: ["open", "editor"],
              icon: <SquareArrowOutUpRightIcon className={ITEM_ICON_CLASS} />,
              run: async () => {
                await window.desktopBridge?.localLauncher?.openPath({
                  path: mirror.localPath,
                  editor: resolvePreferredEditor(),
                });
              },
            },
            {
              kind: "action",
              value: "local-mirror:reveal",
              title: gt("Reveal", { $context: "verb, reveals local mirror in file manager" }),
              searchTerms: ["reveal", "finder", "explorer", "files", "folder"],
              icon: <FolderOpenIcon className={ITEM_ICON_CLASS} />,
              run: async () => {
                await window.desktopBridge?.localLauncher?.openPath({
                  path: mirror.localPath,
                  editor: "file-manager",
                  reveal: true,
                });
              },
            },
            {
              kind: "action",
              value: "local-mirror:copy",
              title: gt("Copy Local Path"),
              searchTerms: ["copy", "path", "local path"],
              icon: <ClipboardCopyIcon className={ITEM_ICON_CLASS} />,
              run: async () => {
                const launcher = window.desktopBridge?.localLauncher;

                if (launcher) {
                  const result = await launcher.copyPath(mirror.localPath);

                  if (result.ok) {
                    toastManager.add({
                      type: "success",
                      title: gt("Copied local path"),
                    });

                    return;
                  }
                }

                await writeTextToClipboard(mirror.localPath);
                toastManager.add({
                  type: "success",
                  title: gt("Copied local path"),
                });
              },
            },
            {
              kind: "action",
              value: "local-mirror:pin",
              title: isPinned
                ? gt("Unpin", { $context: "verb, unpins a cached local mirror" })
                : gt("Pin", { $context: "verb, pins a cached local mirror" }),
              searchTerms: ["pin", "unpin", "keep", "cache"],
              icon: isPinned ? (
                <PinOffIcon className={ITEM_ICON_CLASS} />
              ) : (
                <PinIcon className={ITEM_ICON_CLASS} />
              ),
              run: async () => {
                const nextPinned = !isPinned;

                await window.desktopBridge?.localMirror?.pinMirror?.({
                  environmentId: mirror.environmentId,
                  workspaceRoot: mirror.workspaceRoot,
                  pinned: nextPinned,
                });

                setPinnedKeys((previous) => {
                  const next = new Set(previous);
                  const key = mirrorPinKey(mirror.environmentId, mirror.workspaceRoot);

                  if (nextPinned) next.add(key);
                  else next.delete(key);

                  return next;
                });
              },
            },
            {
              kind: "action",
              value: "local-mirror:pause",
              title: isPaused ? gt("Resume Sync") : gt("Pause Sync"),
              searchTerms: ["pause", "resume", "sync"],
              icon: isPaused ? (
                <PlayIcon className={ITEM_ICON_CLASS} />
              ) : (
                <PauseIcon className={ITEM_ICON_CLASS} />
              ),
              run: async () => {
                if (isPaused) {
                  await window.desktopBridge?.localMirror?.resumeMirror?.({
                    environmentId: mirror.environmentId,
                    workspaceRoot: mirror.workspaceRoot,
                  });
                } else {
                  await window.desktopBridge?.localMirror?.pauseMirror?.({
                    environmentId: mirror.environmentId,
                    workspaceRoot: mirror.workspaceRoot,
                  });
                }
              },
            },
            {
              kind: "action",
              value: "local-mirror:remove",
              title: gt("Stop & Remove"),
              searchTerms: ["stop", "remove", "delete", "clean"],
              icon: <Trash2Icon className={ITEM_ICON_CLASS} />,
              run: async () => {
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
              },
            },
          ],
        },
      ],
    };
  };

  const groups: CommandPaletteGroup[] = [];

  if (mirrors.length > 0) {
    groups.push({
      value: `${LOCAL_MIRROR_GROUP_PREFIX}active`,
      label: gt("Active mirrors"),
      items: mirrors.map(mirrorSubmenuItem),
    });
  }

  // Always present so the open submenu keeps a recognizable group prefix even when the last mirror is removed.
  groups.push({
    value: `${LOCAL_MIRROR_GROUP_PREFIX}status`,
    label: "",
    items:
      mirrors.length === 0
        ? [
            {
              kind: "action",
              value: "local-mirror:empty",
              title: gt("No active Local Mirrors"),
              searchTerms: [],
              icon: <FolderSyncIcon className={ITEM_ICON_CLASS} />,
              disabled: true,
              run: async () => {},
            },
          ]
        : [],
  });

  const localMirrorItem: CommandPaletteSubmenuItem = {
    kind: "submenu",
    value: "action:local-mirrors",
    title: gt("Local Mirrors"),
    searchTerms: ["local mirrors", "open locally", "mirror", "sync", "remote workspace"],
    icon: <FolderSyncIcon className={ITEM_ICON_CLASS} />,
    addonIcon: <FolderSyncIcon className={ADDON_ICON_CLASS} />,
    groups,
  };

  return { localMirrorItem, localMirrorActions };
}
