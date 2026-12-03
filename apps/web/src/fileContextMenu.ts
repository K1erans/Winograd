import {
  EDITORS,
  findCustomOpenProfile,
  type ContextMenuItem,
  type ContextMenuSource,
  type CustomOpenProfile,
  type CustomOpenProfileId,
  type EditorId,
  type EnvironmentId,
} from "@t3tools/contracts";
import { resolvePathLinkTarget } from "@t3tools/shared/fileLinks";
import { useAtomValue } from "@effect/atom-react";
import { Predicate } from "effect";
import { msg, useMessages } from "gt-react";

import {
  revealInFileExplorerLabel,
  revealInFileExplorerLabelForKind,
  revealInFileExplorerLabelForOs,
} from "~/components/preview/fileExplorerLabel";
import { toastManager } from "./components/ui/toast";
import { contextMenuSourceOf } from "./contextMenuSource";
import { resolveDiffPathForWorkspace } from "./diffFileActions";
import { useEditorMenuIcons } from "./editorMenuIcons";
import type { MessageResolver } from "./i18n/messages";
import { readLocalApi } from "./localApi";
import {
  resolveOpenInAvailableEditors,
  useOpenInDispatch,
  type OpenInDispatchTransport,
} from "./openInDispatch";
import { serverEnvironment } from "./state/server";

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

export function resolveFileContextMenuAbsolutePath(target: FileContextMenuTarget): string | null {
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

  return resolvePathLinkTarget(workspaceFilePath, target.workspaceRoot);
}

const EDITOR_LABEL_BY_ID = new Map(EDITORS.map((editor) => [editor.id, editor.label]));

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
      label: input.resolve(msg("Open", { $context: "verb, opens a file" })),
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

  const editorChildren: ContextMenuItem<FileContextMenuAction>[] = input.capabilities.editorIds
    .filter((id) => id !== "file-manager")
    .map((editorId) => {
      const iconImage = input.editorIcons.get(editorId);

      return {
        id: `editor:${editorId}` as const,
        label: EDITOR_LABEL_BY_ID.get(editorId) ?? editorId,
        ...(iconImage !== undefined && { iconImage }),
      };
    });

  const profileChildren: ContextMenuItem<FileContextMenuAction>[] =
    input.capabilities.customProfiles.map((profile, index) => ({
      id: `profile:${profile.id}` as const,
      label: profile.name,
      icon: "terminal",
      ...(index === 0 && editorChildren.length > 0 && { separatorBefore: true }),
    }));

  if (editorChildren.length > 0 || profileChildren.length > 0) {
    items.push({
      id: "open-with",
      label: input.resolve(msg("Open with")),
      children: [...editorChildren, ...profileChildren],
    });
  }

  return items;
}

export interface UseFileContextMenuOptions {
  readonly transport?: OpenInDispatchTransport;
  readonly desktopLocalEditors?: ReadonlyArray<EditorId>;
}

export function useFileContextMenu(
  environmentId: EnvironmentId | null,
  options?: UseFileContextMenuOptions,
) {
  const openIn = useOpenInDispatch(
    environmentId,
    { reportFailure: false },
    options?.transport !== undefined ? { transport: options.transport } : undefined,
  );

  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const resolve = useMessages();

  const isLocalExec = openIn.mode.kind === "local-exec";
  const isLocalMirror = openIn.mode.kind === "local-mirror";
  const isDesktopLocal = openIn.mode.kind === "desktop-local";

  const availableEditors = resolveOpenInAvailableEditors({
    mode: openIn.mode,
    serverAvailableEditors: serverConfig?.availableEditors ?? [],
    remoteCapableEditors: openIn.remoteCapableEditors,
    desktopLocalEditors: options?.desktopLocalEditors ?? openIn.desktopLocalEditors,
  });

  const { customProfiles } = openIn;

  const desktopRevealLabel =
    isDesktopLocal && availableEditors.includes("file-manager")
      ? revealInFileExplorerLabelForOs(
          typeof navigator !== "undefined" && /mac/iu.test(navigator.platform)
            ? "darwin"
            : typeof navigator !== "undefined" && /win/iu.test(navigator.platform)
              ? "windows"
              : "linux",
          resolve,
        )
      : undefined;

  const capabilities: FileContextMenuCapabilities = {
    revealLabel:
      isLocalExec &&
      serverConfig?.shellRevealInFileManager &&
      serverConfig.availableEditors.includes("file-manager")
        ? serverConfig.shellRevealInFileManagerKind === undefined
          ? revealInFileExplorerLabelForOs(serverConfig.environment.platform.os, resolve)
          : revealInFileExplorerLabelForKind(serverConfig.shellRevealInFileManagerKind, resolve)
        : isLocalMirror
          ? revealInFileExplorerLabel(navigator.platform, resolve)
          : desktopRevealLabel,
    canOpenDefault:
      (isLocalExec || isLocalMirror || isDesktopLocal) && availableEditors.includes("file-manager"),
    editorIds: availableEditors,
    customProfiles,
  };

  const editorIcons = useEditorMenuIcons(availableEditors);

  const editorFailureTitle = (label: string) =>
    resolve(msg("Could not open in {editor}", { editor: label }));

  const activate = async (action: FileContextMenuAction, target: FileContextMenuTarget) => {
    const absolutePath = resolveFileContextMenuAbsolutePath(target);

    if (absolutePath === null) return;

    const rootField =
      target.workspaceRoot !== undefined ? { workspaceRoot: target.workspaceRoot } : {};

    if (action.startsWith("profile:")) {
      const profile = findCustomOpenProfile(
        capabilities.customProfiles,
        action.slice("profile:".length),
      );

      if (!profile) return;

      const result = await openIn.dispatch({
        action: "open-profile",
        targetPath: absolutePath,
        profileId: profile.id,
        isFile: target.isDirectory !== true,
        ...rootField,
      });

      if (Predicate.isTagged(result, "Failure")) {
        toastManager.add({
          type: "error",
          title: editorFailureTitle(profile.name),
          description: absolutePath,
        });
      }

      return;
    }

    if (environmentId === null && !isDesktopLocal) return;
    const reveal = action === "reveal-in-folder";

    // SAFETY: every remaining action besides open and reveal is `editor:${EditorId}`.
    const editor =
      action === "open" || reveal
        ? ("file-manager" as const)
        : (action.slice("editor:".length) as EditorId);

    if (
      (action === "open" && !capabilities.canOpenDefault) ||
      (reveal && capabilities.revealLabel === undefined) ||
      (action !== "open" && !reveal && !capabilities.editorIds.includes(editor))
    ) {
      return;
    }

    const result = await openIn.dispatch({
      action: "open-editor",
      targetPath: absolutePath,
      editor,
      isFile: target.isDirectory !== true,
      ...rootField,
      reveal: reveal || undefined,
      transport: options?.transport,
    });

    if (Predicate.isTagged(result, "Failure")) {
      toastManager.add({
        type: "error",
        title:
          action === "open"
            ? resolve(msg("Could not open file"))
            : reveal
              ? resolve(msg("Unable to reveal file"))
              : editorFailureTitle(EDITOR_LABEL_BY_ID.get(editor) ?? editor),
        description: absolutePath,
      });
    }
  };

  const itemsForTarget = (target: FileContextMenuTarget) =>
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
  ) => {
    const api = readLocalApi();
    const items = itemsForTarget(target);

    if (items.length === 0 || !api) return;
    const clicked = await api.contextMenu.show(items, position, source);

    if (clicked !== null) await activate(clicked, target);
  };

  return { buildItems: itemsForTarget, capabilities, activate, show };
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
