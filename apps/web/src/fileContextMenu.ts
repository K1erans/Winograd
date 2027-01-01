import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  findCustomOpenProfile,
  type CustomOpenProfile,
  type CustomOpenProfileId,
} from "@t3tools/contracts/customOpenProfile";
import type { EditorId } from "@t3tools/contracts/editor";
import type { ContextMenuItem, ContextMenuSource } from "@t3tools/contracts/ipc";

import { contextMenuSourceOf } from "./contextMenuSource";
import { joinDiffFilePath, resolveDiffPathForWorkspace } from "./diffFileActions";
import {
  revealInFileExplorerLabel,
  revealInFileExplorerLabelForKind,
  revealInFileExplorerLabelForOs,
} from "~/components/preview/fileExplorerLabel";
import { useFileCopy } from "./components/files/useFileCopy";
import { editorDisplayName } from "./editorLabels";
import { useEditorMenuIcons } from "./editorMenuIcons";
import { readLocalApi } from "./localApi";
import {
  resolveOpenInAvailableEditors,
  useOpenInDispatch,
  type OpenInDispatchTransport,
} from "./openInDispatch";
import { serverEnvironment } from "./state/server";
import { toastManager } from "./components/ui/toast";
import { useAtomValue } from "@effect/atom-react";
import { msg, useMessages } from "gt-react";

import type { MessageResolver } from "./i18n/messages";
import * as Predicate from "effect/Predicate";

export type FileContextMenuAction =
  | "reveal-in-folder"
  | "open"
  /** Submenu parent; never the activated id. */
  | "open-with"
  | `editor:${EditorId}`
  | `profile:${CustomOpenProfileId}`;

export interface FileContextMenuTarget {
  readonly environmentId: EnvironmentId | null;
  /** Repo- or workspace-relative file path, as shown in diffs. */
  readonly filePath: string;
  readonly workspaceRoot: string | undefined;
  readonly repositoryRoot?: string | undefined;
  readonly isDirectory?: boolean;
}

function resolveFileContextMenuAbsolutePath(target: FileContextMenuTarget): string | null {
  const workspaceFilePath = resolveDiffPathForWorkspace({
    filePath: target.filePath,
    workspaceRoot: target.workspaceRoot,
    repositoryRoot: target.repositoryRoot,
  });

  if (workspaceFilePath === null) return null;

  if (target.workspaceRoot === undefined) {
    return workspaceFilePath.startsWith("/") || /^[a-zA-Z]:/.test(workspaceFilePath)
      ? workspaceFilePath
      : null;
  }

  return joinDiffFilePath(target.workspaceRoot, workspaceFilePath);
}

export interface FileContextMenuCapabilities {
  readonly revealLabel: string | undefined;
  readonly canOpenDefault: boolean;
  readonly editorIds: ReadonlyArray<EditorId>;
  readonly customProfiles: ReadonlyArray<CustomOpenProfile>;
}

function buildFileContextMenuItems(input: {
  readonly hasAbsolutePath: boolean;
  readonly capabilities: FileContextMenuCapabilities;
  readonly editorIcons: ReadonlyMap<EditorId, string>;
  readonly resolve: MessageResolver;
}): readonly ContextMenuItem<FileContextMenuAction>[] {
  if (!input.hasAbsolutePath) return [];
  const items: ContextMenuItem<FileContextMenuAction>[] = [];

  if (input.capabilities.canOpenDefault) {
    items.push({
      id: "open",
      label: input.resolve(msg({ context: "verb, opens a file" })`Open`),
      icon: "pencil",
    });
  }

  if (input.capabilities.revealLabel !== undefined) {
    items.push({
      id: "reveal-in-folder",
      label: input.capabilities.revealLabel,
      icon: "folder-tree",
    });
  }

  const editorIds = input.capabilities.editorIds.filter((id) => id !== "file-manager");

  if (editorIds.length > 0 || input.capabilities.customProfiles.length > 0) {
    items.push({
      id: "open-with",
      label: input.resolve(msg("Open with")),
      children: [
        ...editorIds.map((editorId) => {
          const iconImage = input.editorIcons.get(editorId);
          return {
            id: `editor:${editorId}` as FileContextMenuAction,
            label: editorDisplayName(editorId, input.resolve),
            ...(iconImage === undefined ? {} : { iconImage }),
          };
        }),
        ...input.capabilities.customProfiles.map((p, i) => ({
          id: `profile:${p.id}` as const,
          label: p.name,
          icon: "terminal" as const,
          ...(i === 0 && editorIds.length > 0 && { separatorBefore: true }),
        })),
      ],
    });
  }

  return items;
}

export function useFileContextMenu(
  environmentId: EnvironmentId | null,
  options?: {
    readonly transport?: OpenInDispatchTransport;
    readonly desktopLocalEditors?: ReadonlyArray<EditorId>;
  },
) {
  const openIn = useOpenInDispatch(
    environmentId,
    { reportFailure: false },
    options?.transport !== undefined ? { transport: options.transport } : undefined,
  );

  const configAtom = serverEnvironment.configValueAtom(environmentId);
  const resolve = useMessages();

  const kind = openIn.mode.kind;
  const isLocalExec = kind === "local-exec";
  const isLocalMirror = kind === "local-mirror";
  const isDesktopLocal = kind === "desktop-local";

  const serverEditors = useAtomValue(configAtom, (config) => config?.availableEditors);
  const availableEditors = resolveOpenInAvailableEditors({
    mode: openIn.mode,
    serverAvailableEditors: serverEditors ?? [],
    remoteCapableEditors: openIn.remoteCapableEditors,
    desktopLocalEditors: options?.desktopLocalEditors ?? openIn.desktopLocalEditors,
  });
  // WSL can reveal in Windows Explorer despite reporting Linux; use server wording.
  const serverRevealLabel = useAtomValue(configAtom, (config) =>
    isLocalExec &&
    config?.shellRevealInFileManager === true &&
    config.availableEditors.includes("file-manager")
      ? config.shellRevealInFileManagerKind === undefined
        ? revealInFileExplorerLabelForOs(config.environment.platform.os, resolve)
        : revealInFileExplorerLabelForKind(config.shellRevealInFileManagerKind, resolve)
      : undefined,
  );

  const capabilities: FileContextMenuCapabilities = {
    revealLabel:
      serverRevealLabel ??
      (isLocalMirror || (isDesktopLocal && availableEditors.includes("file-manager"))
        ? revealInFileExplorerLabel(
            typeof navigator !== "undefined" ? navigator.platform : "",
            resolve,
          )
        : undefined),
    canOpenDefault:
      (isLocalExec || isLocalMirror || isDesktopLocal) && availableEditors.includes("file-manager"),
    editorIds: availableEditors,
    customProfiles: openIn.customProfiles,
  };

  const editorIcons = useEditorMenuIcons(availableEditors);

  const editorFailureTitle = (label: string) =>
    resolve(msg`Could not open in ${{ editor: label }}`);

  const copyFile = useFileCopy(environmentId);

  const activate = async (
    action: FileContextMenuAction,
    target: FileContextMenuTarget,
  ): Promise<void> => {
    const absolutePath = resolveFileContextMenuAbsolutePath(target);

    if (absolutePath === null) return;

    const base = {
      targetPath: absolutePath,
      isFile: target.isDirectory !== true,
      exactPath: true,
      ...(target.workspaceRoot !== undefined && { workspaceRoot: target.workspaceRoot }),
    };

    if (action.startsWith("profile:")) {
      const profile = findCustomOpenProfile(capabilities.customProfiles, action.slice(8));

      if (!profile) return;

      const result = await openIn.dispatch({
        action: "open-profile",
        profileId: profile.id,
        ...base,
      });

      if (Predicate.isTagged(result, "Failure"))
        toastManager.add({
          type: "error",
          title: editorFailureTitle(profile.name),
          description: absolutePath,
        });

      return;
    }

    if (environmentId === null && !isDesktopLocal) return;

    const reveal = action === "reveal-in-folder";

    // SAFETY: every action besides open and reveal is `editor:${EditorId}`, so the suffix is an EditorId.
    const editor =
      action === "open" || reveal
        ? ("file-manager" as const)
        : (action.slice("editor:".length) as EditorId);

    if (action === "open" && !capabilities.canOpenDefault) return;

    if (reveal && capabilities.revealLabel === undefined) return;

    if (action !== "open" && !reveal && !capabilities.editorIds.includes(editor)) return;

    const result = await openIn.dispatch({
      action: "open-editor",
      ...base,
      editor,
      reveal: reveal || undefined,
      transport: options?.transport,
    });

    if (!Predicate.isTagged(result, "Failure")) return;
    toastManager.add({
      type: "error",
      title:
        action === "open"
          ? resolve(msg("Could not open file"))
          : reveal
            ? resolve(msg("Unable to reveal file"))
            : editorFailureTitle(editorDisplayName(editor, resolve)),
      description: absolutePath,
    });
  };

  const buildItems = (target: FileContextMenuTarget) =>
    isLocalMirror && target.isDirectory
      ? []
      : buildFileContextMenuItems({
          hasAbsolutePath: resolveFileContextMenuAbsolutePath(target) !== null,
          capabilities,
          editorIcons,
          resolve,
        });

  const show = async (
    target: FileContextMenuTarget,
    position?: { x: number; y: number },
    source?: ContextMenuSource,
  ): Promise<void> => {
    const api = readLocalApi();
    const items = buildItems(target);
    const absolutePath = resolveFileContextMenuAbsolutePath(target);
    const canCopy = copyFile !== null && absolutePath !== null && target.isDirectory !== true;
    const menu = [
      ...items,
      ...(canCopy ? [{ id: "copy-file" as const, label: resolve(msg("Copy file")) }] : []),
    ];
    if (menu.length === 0 || api === undefined) return;
    const clicked = await api.contextMenu.show(menu, position, source);
    if (clicked === null) return;
    if (clicked === "copy-file") {
      if (canCopy) copyFile(target.workspaceRoot ?? absolutePath, absolutePath);
      return;
    }
    await activate(clicked, target);
  };

  return { buildItems, capabilities, activate, show };
}

export function useFileContextMenuHandler(environmentId: EnvironmentId | null) {
  const contextMenu = useFileContextMenu(environmentId);

  return (
    target: FileContextMenuTarget,
    event?: Pick<MouseEvent, "type" | "button" | "detail" | "clientX" | "clientY">,
  ) => {
    void contextMenu.show(
      target,
      event ? { x: event.clientX, y: event.clientY } : undefined,
      event ? contextMenuSourceOf(event) : undefined,
    );
  };
}
