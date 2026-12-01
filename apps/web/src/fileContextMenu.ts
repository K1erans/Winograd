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

import { contextMenuSourceOf } from "./contextMenuSource";
import { resolveDiffPathForWorkspace } from "./diffFileActions";
import {
  revealInFileExplorerLabel,
  revealInFileExplorerLabelForKind,
  revealInFileExplorerLabelForOs,
} from "~/components/preview/fileExplorerLabel";
import { useEditorMenuIcons } from "./editorMenuIcons";
import { useClientSettings } from "./hooks/useSettings";
import { readLocalApi } from "./localApi";
import {
  resolveAvailableCustomOpenProfiles,
  resolveOpenInAvailableEditors,
  useOpenInDispatch,
  type OpenInDispatchRequest,
  type OpenInDispatchTransport,
  type UseOpenInDispatchConfig,
} from "./openInDispatch";
import type * as Types from "effect/Types";
import { serverEnvironment } from "./state/server";
import { resolvePathLinkTarget } from "@t3tools/shared/fileLinks";
import { toastManager } from "./components/ui/toast";
import { useAtomValue } from "@effect/atom-react";
import { msg, useMessages } from "gt-react";

import type { MessageResolver } from "./i18n/messages";
import { Predicate } from "effect";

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

  const editorIds = input.capabilities.editorIds.filter((id) => id !== "file-manager");
  const customProfiles = input.capabilities.customProfiles;

  if (editorIds.length > 0 || customProfiles.length > 0) {
    const editorChildren: ContextMenuItem<FileContextMenuAction>[] = editorIds.map((editorId) => {
      const iconImage = input.editorIcons.get(editorId);

      return iconImage === undefined
        ? {
            id: `editor:${editorId}` as const,
            label: EDITOR_LABEL_BY_ID.get(editorId) ?? editorId,
          }
        : {
            id: `editor:${editorId}` as const,
            label: EDITOR_LABEL_BY_ID.get(editorId) ?? editorId,
            iconImage,
          };
    });

    const profileChildren: ContextMenuItem<FileContextMenuAction>[] = customProfiles.map(
      (profile, index) => {
        const item: ContextMenuItem<FileContextMenuAction> = {
          id: `profile:${profile.id}` as const,
          label: profile.name,
          icon: "terminal",
        };

        if (index === 0 && editorChildren.length > 0) {
          item.separatorBefore = true;
        }

        return item;
      },
    );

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
  const dispatchConfig: Types.Mutable<UseOpenInDispatchConfig> = { isFileTarget: true };

  if (options?.transport !== undefined) {
    dispatchConfig.transport = options.transport;
  }

  const openIn = useOpenInDispatch(environmentId, { reportFailure: false }, dispatchConfig);
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const configuredProfiles = useClientSettings((settings) => settings.customOpenProfiles);
  const resolve = useMessages();

  const isLocalExec = openIn.mode.kind === "local-exec";
  const isLocalMirror = openIn.mode.kind === "local-mirror";
  const isDesktopLocal = openIn.mode.kind === "desktop-local";

  const availableEditorsInput: Types.Mutable<Parameters<typeof resolveOpenInAvailableEditors>[0]> =
    {
      mode: openIn.mode,
      serverAvailableEditors: serverConfig?.availableEditors ?? [],
      remoteCapableEditors: openIn.remoteCapableEditors,
      desktopLocalEditors: options?.desktopLocalEditors ?? openIn.desktopLocalEditors,
    };

  const availableEditors = resolveOpenInAvailableEditors(availableEditorsInput);

  const customProfiles = resolveAvailableCustomOpenProfiles({
    mode: openIn.mode,
    hasDesktopLocalLauncher: openIn.hasDesktopLocalLauncher,
    customProfiles: configuredProfiles,
  });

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
    // WSL can reveal in Windows Explorer despite reporting Linux; use server wording.
    revealLabel:
      isLocalExec &&
      serverConfig?.shellRevealInFileManager === true &&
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
    resolve(
      msg("Could not open in {editor}", {
        editor: label,
      }),
    );

  const activate = async (
    action: FileContextMenuAction,
    target: FileContextMenuTarget,
  ): Promise<void> => {
    const absolutePath = resolveFileContextMenuAbsolutePath(target);

    if (absolutePath === null) return;

    if (action.startsWith("profile:")) {
      const profileId = action.slice("profile:".length);
      const profile = findCustomOpenProfile(capabilities.customProfiles, profileId);

      if (profile === undefined) return;

      const profileRequest: Types.Mutable<
        Extract<OpenInDispatchRequest, { readonly action: "open-profile" }>
      > = {
        action: "open-profile",
        targetPath: absolutePath,
        profileId: profile.id,
        isFile: target.isDirectory !== true,
      };

      if (target.workspaceRoot !== undefined) {
        profileRequest.workspaceRoot = target.workspaceRoot;
      }

      const result = await openIn.dispatch(profileRequest);

      if (!Predicate.isTagged(result, "Failure")) return;
      toastManager.add({
        type: "error",
        title: editorFailureTitle(profile.name),
        description: absolutePath,
      });

      return;
    }

    if (environmentId === null && !isDesktopLocal) return;

    const reveal = action === "reveal-in-folder";

    // SAFETY: every remaining action besides open and reveal is `editor:${EditorId}`, so the suffix is an EditorId.
    const editor =
      action === "open" || reveal
        ? ("file-manager" as const)
        : (action.slice("editor:".length) as EditorId);

    if (action === "open" && !capabilities.canOpenDefault) return;

    if (reveal && capabilities.revealLabel === undefined) return;

    if (action !== "open" && !reveal && !capabilities.editorIds.includes(editor)) return;

    const workspaceRoot = target.workspaceRoot;

    const request: Types.Mutable<
      Extract<OpenInDispatchRequest, { readonly action: "open-editor" }>
    > = {
      action: "open-editor",
      targetPath: absolutePath,
      editor,
      isFile: target.isDirectory !== true,
    };

    if (workspaceRoot !== undefined) {
      request.workspaceRoot = workspaceRoot;
    }

    if (reveal) request.reveal = true;

    if (options?.transport !== undefined) request.transport = options.transport;

    const result = await openIn.dispatch(request);

    if (!Predicate.isTagged(result, "Failure")) return;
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
  };

  const itemsForTarget = (target: FileContextMenuTarget) => {
    // Single-file On-Demand Local File (#23) applies to files; full directory mirror is #24.
    if (isLocalMirror && target.isDirectory === true) {
      return [];
    }

    return buildFileContextMenuItems({
      hasAbsolutePath: resolveFileContextMenuAbsolutePath(target) !== null,
      capabilities,
      editorIcons,
      resolve,
    });
  };

  const show = async (
    target: FileContextMenuTarget,
    position?: { x: number; y: number },
    source?: ContextMenuSource,
  ): Promise<void> => {
    const api = readLocalApi();
    const items = itemsForTarget(target);

    if (items.length === 0 || api === undefined) return;
    const clicked = await api.contextMenu.show(items, position, source);

    if (clicked === null) return;
    await activate(clicked, target);
  };

  return {
    buildItems: itemsForTarget,
    capabilities,
    activate,
    show,
  };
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
