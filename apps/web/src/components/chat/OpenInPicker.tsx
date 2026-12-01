import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { EditorId, type EnvironmentId, type ResolvedKeybindingsConfig } from "@t3tools/contracts";
import { T, useGT, useMessages, Var } from "gt-react";
import { memo, use, useRef } from "react";
import { BackgroundThreadContext } from "./backgroundThread";
import { shortcutLabelForCommand } from "../../keybindings";
import type { FileManagerAction } from "./OpenInPicker.logic";
import { OPEN_FAVORITE_EDITOR_ATTRIBUTE } from "./OpenInPickerShortcut";
import { usePreferredEditor } from "../../editorPreferences";
import { editorLabelForPlatform } from "../../editorLabels";
import type { MessageResolver } from "../../i18n/messages";
import type * as Types from "effect/Types";
import {
  resolveOpenInAvailableEditors,
  useOpenInDispatch,
  type OpenInDispatchRequest,
} from "../../openInDispatch";
import { useRemoteOpenHint } from "../../remoteOpen";
import { useEnvironment } from "../../state/environments";
import { ChevronDownIcon, SquareArrowOutUpRightIcon } from "lucide-react";

import { Group, GroupSeparator } from "../ui/group";
import {
  Menu,
  MenuItem,
  MenuItemLabel,
  MenuPopup,
  MenuShortcut,
  MenuSub,
  MenuSubTrigger,
  MenuSubPopup,
  MenuTrigger,
} from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { type EditorIconOption, editorIconOptions } from "../editorIcons";
import { announce } from "~/lib/announce";
import { cn } from "~/lib/utils";
import {
  THREAD_DETAILS_PANEL_CHEVRON_CLASS,
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LABEL_CLASS,
  THREAD_DETAILS_PANEL_SPLIT_GROUP_CLASS,
  THREAD_DETAILS_PANEL_SPLIT_SEPARATOR_CLASS,
} from "./threadDetailsPanelStyles";
import { useComposerMenuState } from "./useComposerMenuState";
import { Predicate } from "effect";

type OpenInOption = EditorIconOption & { label: string };

const resolveOpenInOptions = (
  platform: string,
  availableEditors: ReadonlyArray<EditorId>,
  resolve: MessageResolver,
): ReadonlyArray<OpenInOption> => {
  const availableEditorSet = new Set(availableEditors);

  return editorIconOptions(platform)
    .filter((option) => availableEditorSet.has(option.value))
    .map((option) => ({
      ...option,
      label: editorLabelForPlatform(option.value, platform, resolve),
    }));
};

function getOpenInIconClass(kind: OpenInOption["kind"]) {
  return cn(kind === "brand" ? "text-foreground opacity-100" : "text-muted-foreground");
}

export const OpenInPicker = memo(function OpenInPicker({
  environmentId,
  keybindings,
  availableEditors,
  openInCwd,
  openInCwdIsFile = false,
  openInWorkspaceRoot = null,
  presentation = "toolbar",
  compact = false,
  enableShortcut = true,
  displayMode = "toolbar",
  fileManagerAction = "open",
}: {
  environmentId: EnvironmentId;
  keybindings: ResolvedKeybindingsConfig;
  availableEditors: ReadonlyArray<EditorId>;
  openInCwd: string | null;
  openInCwdIsFile?: boolean;
  openInWorkspaceRoot?: string | null;
  presentation?: "toolbar" | "menu";
  compact?: boolean;
  enableShortcut?: boolean;
  displayMode?: "toolbar" | "panel";
  fileManagerAction?: FileManagerAction;
}) {
  const gt = useGT();
  const messages = useMessages();
  const isPanel = displayMode === "panel";
  const ActionGroup = isPanel ? "div" : Group;
  const panelAnchorRef = useRef<HTMLDivElement | null>(null);

  const openIn = useOpenInDispatch(environmentId, "open in editor", {
    isFileTarget: openInCwdIsFile,
  });

  const isHostEditorDenied =
    openIn.mode.kind === "unavailable" && openIn.mode.reason === "unauthorized";

  const canOpenEditor = openIn.mode.kind !== "unavailable";
  const [menuOpen, setMenuOpen] = useComposerMenuState(isHostEditorDenied);
  const [remoteHintSeen, markRemoteHintSeen] = useRemoteOpenHint();
  const environmentLabel = useEnvironment(environmentId)?.label ?? null;

  // Remote editors run on the viewing machine; only desktop can probe that PATH.
  const effectiveEditors = resolveOpenInAvailableEditors({
    mode: openIn.mode,
    serverAvailableEditors: availableEditors,
    remoteCapableEditors: openIn.remoteCapableEditors,
    desktopLocalEditors: openIn.desktopLocalEditors,
    includeWhenUnauthorized: true,
  });

  const [preferredEditor, setPreferredEditor] = usePreferredEditor(effectiveEditors);

  const isEditorUnavailable = (editor: EditorId | null) =>
    editor === "file-manager" && fileManagerAction === "unavailable";

  const openInEditor = async (editorId: EditorId | null): Promise<boolean> => {
    if (!openInCwd) return false;
    const editor = editorId ?? preferredEditor;

    if (!editor || isEditorUnavailable(editor)) return false;

    const workspaceRoot =
      openInWorkspaceRoot !== null && openInWorkspaceRoot.length > 0
        ? openInWorkspaceRoot
        : undefined;

    const request: Types.Mutable<
      Extract<OpenInDispatchRequest, { readonly action: "open-editor" }>
    > = {
      action: "open-editor",
      targetPath: openInCwd,
      editor,
      isFile: openInCwdIsFile,
    };

    if (workspaceRoot !== undefined) {
      request.workspaceRoot = workspaceRoot;
    }

    if (fileManagerAction === "reveal" && editor === "file-manager") {
      request.reveal = true;
    }

    const result = await openIn.dispatch(request);

    if (!Predicate.isTagged(result, "Success")) return false;

    if (result.value === "remote-ssh") {
      markRemoteHintSeen();
    }

    setPreferredEditor(editor);

    return true;
  };

  const openFavoriteEditorShortcutLabel = shortcutLabelForCommand(
    keybindings,
    "editor.openFavorite",
  );

  const backgroundThread = use(BackgroundThreadContext);
  const options = resolveOpenInOptions(navigator.platform, effectiveEditors, messages);
  const primaryOption = options.find(({ value }) => value === preferredEditor) ?? null;

  const primaryLabel = isPanel
    ? primaryOption
      ? gt("Open in {editor}", { editor: primaryOption.label })
      : gt("Open in editor")
    : gt("Open", { $context: "verb, opens the project in the preferred editor" });

  const unavailableReason =
    openIn.mode.kind === "unavailable" && openIn.mode.reason === "server-upgrade-required"
      ? environmentLabel !== null
        ? gt("Update Winograd server on {environment} to enable Open Locally", {
            environment: environmentLabel,
          })
        : gt("Update Winograd server to enable Open Locally")
      : openIn.mode.kind === "unavailable" && openIn.mode.reason === "desktop-required"
        ? gt("Open Locally requires Winograd Desktop")
        : openIn.mode.kind === "unavailable" && openIn.mode.reason === "no-route"
          ? environmentLabel !== null
            ? gt("No SSH route to {environment}", { environment: environmentLabel })
            : gt("No SSH route to this machine")
          : openIn.mode.kind === "remote-ssh" && options.length === 0
            ? environmentLabel !== null
              ? gt("Open from a computer to edit on {environment}", {
                  environment: environmentLabel,
                })
              : gt("Open from a computer to edit on this machine")
            : null;

  const editorItems = (
    <>
      {unavailableReason !== null ? (
        <MenuItem density={presentation === "menu" ? "touch" : "default"} disabled>
          {unavailableReason}
        </MenuItem>
      ) : (
        <>
          {options.length === 0 && (
            <MenuItem density={presentation === "menu" ? "touch" : "default"} disabled>
              <T>No installed editors found</T>
            </MenuItem>
          )}
          {options.map(({ label, Icon, value, kind }) => (
            <MenuItem
              density={presentation === "menu" ? "touch" : "default"}
              disabled={
                !openInCwd ||
                !canOpenEditor ||
                (presentation === "menu" && isEditorUnavailable(value))
              }
              key={value}
              onClick={() => {
                if (presentation === "menu") {
                  void openInEditor(value);
                } else {
                  setPreferredEditor(value);
                }
              }}
            >
              <Icon aria-hidden="true" className={getOpenInIconClass(kind)} />
              <MenuItemLabel>{label}</MenuItemLabel>
              {value === preferredEditor && openFavoriteEditorShortcutLabel && (
                <MenuShortcut>{openFavoriteEditorShortcutLabel}</MenuShortcut>
              )}
            </MenuItem>
          ))}
          {openIn.mode.kind === "remote-ssh" && !remoteHintSeen && (
            <MenuItem density={presentation === "menu" ? "touch" : "default"} disabled>
              {environmentLabel !== null
                ? gt("Opens over SSH. Needs your key on {environment}", {
                    environment: environmentLabel,
                  })
                : gt("Opens over SSH. Needs your key on this machine")}
            </MenuItem>
          )}
        </>
      )}
    </>
  );

  if (presentation === "menu") {
    return (
      <>
        {primaryOption && (
          <MenuItem
            density={presentation === "menu" ? "touch" : "default"}
            disabled={!openInCwd || !canOpenEditor || isEditorUnavailable(preferredEditor)}
            onClick={() => openInEditor(preferredEditor)}
          >
            <primaryOption.Icon className={cn("size-4", getOpenInIconClass(primaryOption.kind))} />
            <MenuItemLabel>
              <T>
                Open in <Var>{primaryOption.label}</Var>
              </T>
            </MenuItemLabel>
            {openFavoriteEditorShortcutLabel && (
              <MenuShortcut>{openFavoriteEditorShortcutLabel}</MenuShortcut>
            )}
          </MenuItem>
        )}
        <MenuSub>
          <MenuSubTrigger density="touch" disabled={isHostEditorDenied}>
            <SquareArrowOutUpRightIcon className="size-4" />
            <MenuItemLabel>
              <T>Open in…</T>
            </MenuItemLabel>
          </MenuSubTrigger>
          <MenuSubPopup>{editorItems}</MenuSubPopup>
        </MenuSub>
      </>
    );
  }

  const primaryControlLabel = compact ? gt("Open file in preferred editor") : primaryLabel;

  const primaryControl = (
    <ThreadDetailsControl
      aria-label={primaryControlLabel}
      // Tooltip replaces the button data-slot, so toolbar theming needs a separate hook.
      data-toolbar-control=""
      size={isPanel ? "sm" : "xs"}
      variant={isPanel ? "ghost" : "outline"}
      part="primary"
      panel={isPanel}
      disabled={
        !preferredEditor || !openInCwd || !canOpenEditor || isEditorUnavailable(preferredEditor)
      }
      {...(enableShortcut && !backgroundThread ? { [OPEN_FAVORITE_EDITOR_ATTRIBUTE]: "" } : {})}
      onClick={() => {
        if (!preferredEditor) return;
        const label = editorLabelForPlatform(preferredEditor, navigator.platform);
        void openInEditor(preferredEditor).then((opened) => {
          if (opened) announce(gt("Opened in {editor}", { editor: label }));
        });
      }}
    >
      {primaryOption?.Icon ? (
        <primaryOption.Icon
          aria-hidden="true"
          className={cn(
            isPanel ? THREAD_DETAILS_PANEL_ICON_CLASS : "size-3.5",
            getOpenInIconClass(primaryOption.kind),
          )}
        />
      ) : isPanel ? (
        <SquareArrowOutUpRightIcon aria-hidden="true" className={THREAD_DETAILS_PANEL_ICON_CLASS} />
      ) : null}
      <span
        className={cn(
          compact
            ? "sr-only"
            : "sr-only @3xl/header-actions:not-sr-only @3xl/header-actions:ml-0.5",
          isPanel && cn("not-sr-only ml-0 min-w-0 truncate", THREAD_DETAILS_PANEL_LABEL_CLASS),
        )}
      >
        {primaryLabel}
      </span>
    </ThreadDetailsControl>
  );

  return (
    <ActionGroup
      aria-label={gt("Open in editor")}
      role="group"
      {...(isPanel
        ? { className: THREAD_DETAILS_PANEL_SPLIT_GROUP_CLASS, ref: panelAnchorRef }
        : {})}
    >
      <SharedTooltipTrigger render={primaryControl} label={primaryControlLabel} />
      {isPanel ? (
        <span aria-hidden="true" className={THREAD_DETAILS_PANEL_SPLIT_SEPARATOR_CLASS} />
      ) : (
        <GroupSeparator {...(!compact ? { className: "hidden @3xl/header-actions:block" } : {})} />
      )}
      <Menu open={menuOpen} onOpenChange={setMenuOpen}>
        <SharedTooltipTrigger
          render={
            <MenuTrigger
              disabled={isHostEditorDenied}
              render={
                <ThreadDetailsControl
                  aria-label={gt("Choose editor")}
                  data-toolbar-control=""
                  size={isPanel ? "sm" : "icon-xs"}
                  variant={isPanel ? "ghost" : "outline"}
                  part="secondary"
                  panel={isPanel}
                />
              }
            />
          }
          label={
            <>
              <T>Choose editor</T>
            </>
          }
        >
          <ChevronDownIcon
            aria-hidden="true"
            className={isPanel ? THREAD_DETAILS_PANEL_CHEVRON_CLASS : "size-4"}
          />
        </SharedTooltipTrigger>
        <MenuPopup
          align="end"
          {...(isPanel ? { anchor: panelAnchorRef } : {})}
          className={isPanel ? "w-(--anchor-width)" : undefined}
        >
          {editorItems}
        </MenuPopup>
      </Menu>
    </ActionGroup>
  );
});
