import { ThreadDetailsControl } from "./ThreadDetailsControl";
import {
  EditorId,
  findCustomOpenProfile,
  type EnvironmentId,
  type ResolvedKeybindingsConfig,
} from "@t3tools/contracts";
import { T, useGT, useMessages, Var } from "gt-react";
import { memo, use, useRef } from "react";
import { BackgroundThreadContext } from "./backgroundThread";
import { shortcutLabelForCommand } from "../../keybindings";
import type { FileManagerAction } from "./OpenInPicker.logic";
import { OPEN_FAVORITE_EDITOR_ATTRIBUTE } from "./OpenInPickerShortcut";
import * as EP from "../../editorPreferences";
import { editorLabelForPlatform } from "../../editorLabels";
import type { MessageResolver } from "../../i18n/messages";
import { useRemoteOpenHint } from "../../remoteOpen";
import { useEnvironment } from "../../state/environments";
import { ChevronDownIcon, CopyIcon, SquareArrowOutUpRightIcon, TerminalIcon } from "lucide-react";

import { Group, GroupSeparator } from "../ui/group";
import {
  Menu,
  MenuItem,
  MenuItemLabel,
  MenuPopup,
  MenuSeparator,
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
import * as OD from "../../openInDispatch";
import * as LM from "../../state/localMirrorStatus";
import * as LMC from "../localMirror/LocalMirrorConflictPanel";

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

function AltTransportMenu(p: {
  options: ReadonlyArray<OpenInOption>;
  label: React.ReactNode;
  prefix: string;
  density: "default" | "touch";
  disabled: boolean;
  onSelect: (editor: EditorId) => void;
}) {
  if (p.options.length === 0) return null;

  const head = (
    <>
      <SquareArrowOutUpRightIcon aria-hidden="true" className="text-muted-foreground" />
      <MenuItemLabel>{p.label}</MenuItemLabel>
    </>
  );

  return (
    <>
      <MenuSeparator />
      {p.options.length === 1 ? (
        <MenuItem
          density={p.density}
          disabled={p.disabled}
          onClick={() => p.onSelect(p.options[0]!.value)}
        >
          {head}
        </MenuItem>
      ) : (
        <MenuSub>
          <MenuSubTrigger density={p.density} disabled={p.disabled}>
            {head}
          </MenuSubTrigger>
          <MenuSubPopup>
            {p.options.map(({ label, Icon, value, kind }) => (
              <MenuItem
                density={p.density}
                disabled={p.disabled}
                key={`${p.prefix}:${value}`}
                onClick={() => p.onSelect(value)}
              >
                <Icon aria-hidden="true" className={getOpenInIconClass(kind)} />
                <MenuItemLabel>{label}</MenuItemLabel>
              </MenuItem>
            ))}
          </MenuSubPopup>
        </MenuSub>
      )}
    </>
  );
}

export const OpenInPicker = memo(function OpenInPicker({
  environmentId,
  keybindings,
  availableEditors,
  desktopLocalEditors,
  openInCwd,
  openInCwdIsFile = false,
  openInWorkspaceRoot = null,
  projectId = null,
  projectWorkspaceRoot = null,
  presentation = "toolbar",
  compact = false,
  enableShortcut = true,
  displayMode = "toolbar",
  fileManagerAction = "open",
  transport,
}: {
  environmentId: EnvironmentId;
  keybindings: ResolvedKeybindingsConfig;
  availableEditors: ReadonlyArray<EditorId>;
  desktopLocalEditors?: ReadonlyArray<EditorId>;
  openInCwd: string | null;
  openInCwdIsFile?: boolean;
  openInWorkspaceRoot?: string | null;
  projectId?: string | null;
  projectWorkspaceRoot?: string | null;
  presentation?: "toolbar" | "menu";
  compact?: boolean;
  enableShortcut?: boolean;
  displayMode?: "toolbar" | "panel";
  fileManagerAction?: FileManagerAction;
  transport?: OD.OpenInDispatchTransport;
}) {
  const gt = useGT();
  const messages = useMessages();
  const isPanel = displayMode === "panel";
  const ActionGroup = isPanel ? "div" : Group;
  const panelAnchorRef = useRef<HTMLDivElement | null>(null);

  const openIn = OD.useOpenInDispatch(
    environmentId,
    "open in editor",
    transport ? { transport } : undefined,
  );

  const mode = openIn.mode;
  const isLocalMirror = mode.kind === "local-mirror";
  const isHostEditorDenied = mode.kind === "unavailable" && mode.reason === "unauthorized";
  const canOpenEditor = mode.kind !== "unavailable";
  const [menuOpen, setMenuOpen] = useComposerMenuState(isHostEditorDenied);
  const [remoteHintSeen, markRemoteHintSeen] = useRemoteOpenHint();
  const environmentLabel = useEnvironment(environmentId)?.label ?? null;
  const wsRoot = openInCwd ? openInWorkspaceRoot || (!openInCwdIsFile ? openInCwd : null) : null;
  const activeMirror = LM.useLocalMirrorWorkspaceStatus(environmentId, wsRoot);

  const skipped =
    isLocalMirror && !openInCwdIsFile ? (activeMirror?.skippedLargeFileEntries ?? []) : [];

  const effectiveEditors = OD.resolveOpenInAvailableEditors({
    mode,
    serverAvailableEditors: availableEditors,
    remoteCapableEditors: openIn.remoteCapableEditors,
    desktopLocalEditors:
      desktopLocalEditors ?? (isLocalMirror ? openIn.desktopLocalEditors : availableEditors),
    includeWhenUnauthorized: true,
  });

  const [preferredEditor, setPreferredEditor] = EP.usePreferredOpenTarget(
    effectiveEditors,
    openIn.customProfiles,
  );

  const isEditorUnavailable = (editor: EP.OpenInTargetId | null) =>
    editor === "file-manager" && fileManagerAction === "unavailable";

  const rootField = openInWorkspaceRoot ? { workspaceRoot: openInWorkspaceRoot } : {};

  const openInEditor = async (
    editorId: EP.OpenInTargetId | null,
    explicitTransport?: OD.OpenInDispatchTransport,
  ): Promise<boolean> => {
    const editor = editorId ?? preferredEditor;

    if (!openInCwd || !editor || (!explicitTransport && isEditorUnavailable(editor))) return false;
    const profileId = explicitTransport ? null : EP.parseCustomOpenProfileTargetId(editor);
    const common = { targetPath: openInCwd, isFile: openInCwdIsFile, ...rootField };
    const nextTransport = explicitTransport ?? transport;

    const reveal =
      fileManagerAction === "reveal" && editor === "file-manager" && !explicitTransport;

    const req: OD.OpenInDispatchRequest =
      profileId !== null
        ? { action: "open-profile", profileId, ...common }
        : {
            action: "open-editor",
            // SAFETY: editor is not a custom profile id, so it is a built-in EditorId.
            editor: editor as EditorId,
            ...common,
            ...(reveal && { reveal: true }),
            ...(nextTransport !== undefined && { transport: nextTransport }),
          };

    const result = await openIn.dispatch(req);

    if (!Predicate.isTagged(result, "Success")) return false;

    if (result.value === "remote-ssh") markRemoteHintSeen();

    if (!explicitTransport) setPreferredEditor(editor);

    return true;
  };

  const runAux = async (action: "open-terminal" | "copy-local-path") => {
    if (!openInCwd) return;

    const r = await openIn.dispatch({
      action,
      targetPath: openInCwd,
      isFile: openInCwdIsFile,
      ...rootField,
    });

    if (Predicate.isTagged(r, "Success") && action === "copy-local-path")
      announce(gt("Copied local path"));
  };

  const openFavoriteEditorShortcutLabel = shortcutLabelForCommand(
    keybindings,
    "editor.openFavorite",
  );

  const backgroundThread = use(BackgroundThreadContext);

  const handlePrewarmHover = LM.useOpenInPrewarmHover({
    enabled: isLocalMirror && !openInCwdIsFile && !backgroundThread,
    environmentId,
    environmentLabel,
    projectId,
    workspaceRoot: openInCwd,
    projectWorkspaceRoot,
  });

  const options = resolveOpenInOptions(navigator.platform, effectiveEditors, messages);
  const pid = EP.parseCustomOpenProfileTargetId(preferredEditor);
  const preferredProfile = pid ? findCustomOpenProfile(openIn.customProfiles, pid) : undefined;

  const primaryOption = preferredProfile
    ? { label: preferredProfile.name, Icon: TerminalIcon, kind: "generic" as const }
    : (options.find(({ value }) => value === preferredEditor) ?? null);

  const hasTargets = options.length > 0 || openIn.customProfiles.length > 0;

  const primaryLabel = isPanel
    ? primaryOption
      ? gt("Open in {editor}", { editor: primaryOption.label })
      : gt("Open in editor")
    : gt("Open", { $context: "verb, opens the project in the preferred editor" });

  const localUnavail =
    mode.kind === "unavailable" && mode.reason === "server-upgrade-required"
      ? environmentLabel !== null
        ? gt("Update Winograd server on {environment} to enable Open Locally", {
            environment: environmentLabel,
          })
        : gt("Update Winograd server to enable Open Locally")
      : mode.kind === "unavailable" && mode.reason === "desktop-required"
        ? gt("Open Locally requires Winograd Desktop")
        : null;

  const unavailableReason =
    localUnavail ??
    (mode.kind === "unavailable" && mode.reason === "no-route"
      ? environmentLabel !== null
        ? gt("No SSH route to {environment}", { environment: environmentLabel })
        : gt("No SSH route to this machine")
      : mode.kind === "remote-ssh" && !hasTargets
        ? environmentLabel !== null
          ? gt("Open from a computer to edit on {environment}", { environment: environmentLabel })
          : gt("Open from a computer to edit on this machine")
        : null);

  const density = presentation === "menu" ? "touch" : "default";

  const altEds = isLocalMirror
    ? openIn.canOpenOverSsh
      ? openIn.remoteCapableEditors
      : []
    : openIn.canOpenLocally
      ? (desktopLocalEditors ?? openIn.desktopLocalEditors)
      : [];

  const altOptions = resolveOpenInOptions(navigator.platform, altEds, messages);
  const itemDisabled = !openInCwd || !canOpenEditor;

  const editorItems = (
    <>
      {unavailableReason !== null ? (
        <MenuItem density={presentation === "menu" ? "touch" : "default"} disabled>
          {unavailableReason}
        </MenuItem>
      ) : (
        <>
          {!hasTargets && (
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
          {options.length > 0 && openIn.customProfiles.length > 0 && <MenuSeparator />}
          {openIn.customProfiles.map((p) => {
            const id = EP.toCustomOpenProfileTargetId(p.id);

            const onPick = () =>
              presentation === "menu" ? void openInEditor(id) : setPreferredEditor(id);

            return (
              <MenuItem density={density} disabled={itemDisabled} key={id} onClick={onPick}>
                <TerminalIcon aria-hidden="true" className="text-muted-foreground" />
                <MenuItemLabel>{p.name}</MenuItemLabel>
                {id === preferredEditor && openFavoriteEditorShortcutLabel && (
                  <MenuShortcut>{openFavoriteEditorShortcutLabel}</MenuShortcut>
                )}
              </MenuItem>
            );
          })}
          {isLocalMirror && openIn.hasDesktopLocalLauncher && (
            <>
              <MenuSeparator />
              <MenuItem
                density={density}
                disabled={itemDisabled}
                onClick={() => void runAux("open-terminal")}
              >
                <TerminalIcon aria-hidden="true" className="text-muted-foreground" />
                <MenuItemLabel>
                  <T>Open in Terminal</T>
                </MenuItemLabel>
              </MenuItem>
              {activeMirror === null && (
                <MenuItem
                  density={density}
                  disabled={itemDisabled}
                  onClick={() => void runAux("copy-local-path")}
                >
                  <CopyIcon aria-hidden="true" className="text-muted-foreground" />
                  <MenuItemLabel>
                    <T>Copy Local Path</T>
                  </MenuItemLabel>
                </MenuItem>
              )}
            </>
          )}
          {isLocalMirror && activeMirror !== null && (
            <LMC.LocalMirrorDropdownItems mirror={activeMirror} density={density} />
          )}
          {(isLocalMirror || mode.kind === "remote-ssh") && (
            <AltTransportMenu
              options={altOptions}
              label={isLocalMirror ? <T>Open over SSH</T> : <T>Open Locally</T>}
              prefix={isLocalMirror ? "ssh" : "local"}
              density={density}
              disabled={!openInCwd}
              onSelect={(ed) =>
                void openInEditor(ed, isLocalMirror ? "remote-ssh" : "local-mirror")
              }
            />
          )}
          {mode.kind === "remote-ssh" && !remoteHintSeen && (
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
            onPointerEnter={handlePrewarmHover}
            onFocus={handlePrewarmHover}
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
          <MenuSubTrigger
            density="touch"
            disabled={isHostEditorDenied}
            onPointerEnter={handlePrewarmHover}
            onFocus={handlePrewarmHover}
          >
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

        const label =
          preferredProfile?.name ??
          editorLabelForPlatform(
            // SAFETY: preferredEditor is not a custom profile id, so it is a built-in EditorId.
            preferredEditor as EditorId,
            navigator.platform,
          );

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

  const actionGroup = (
    <ActionGroup
      aria-label={gt("Open in editor")}
      role="group"
      onPointerEnter={handlePrewarmHover}
      onFocus={handlePrewarmHover}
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

  return (
    <>
      {isLocalMirror && (
        <LMC.LocalMirrorStatusBadge
          environmentId={environmentId}
          isFile={openInCwdIsFile}
          targetPath={openInCwd}
          workspaceRoot={openInWorkspaceRoot}
        />
      )}
      {actionGroup}
      {skipped.length > 0 && openInCwd && (
        <LMC.LocalMirrorSkippedFilesControl
          environmentId={environmentId}
          environmentLabel={environmentLabel}
          workspaceRoot={openInCwd}
          skippedFiles={skipped}
        />
      )}
    </>
  );
});
