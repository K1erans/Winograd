import { ThreadDetailsControl } from "./ThreadDetailsControl";
import {
  LocalMirrorDropdownItems,
  LocalMirrorSkippedFilesControl,
  LocalMirrorStatusBadge,
} from "../localMirror/LocalMirrorConflictPanel";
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
import {
  parseCustomOpenProfileTargetId,
  toCustomOpenProfileTargetId,
  usePreferredOpenTarget,
  type OpenInTargetId,
} from "../../editorPreferences";
import { editorLabelForPlatform } from "../../editorLabels";
import type { MessageResolver } from "../../i18n/messages";
import {
  resolveOpenInAvailableEditors,
  useOpenInDispatch,
  type OpenInDispatchTransport,
} from "../../openInDispatch";
import { useRemoteOpenHint } from "../../remoteOpen";
import { useEnvironment } from "../../state/environments";
import {
  useLocalMirrorWorkspaceStatus,
  useOpenInPrewarmHover,
} from "../../state/localMirrorStatus";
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

type OpenInOption = EditorIconOption & { label: string };

const resolveOpenInOptions = (
  platform: string,
  availableEditors: ReadonlyArray<EditorId>,
  resolve: MessageResolver,
): ReadonlyArray<OpenInOption> => {
  const available = new Set(availableEditors);

  return editorIconOptions(platform)
    .filter((o) => available.has(o.value))
    .map((o) => ({ ...o, label: editorLabelForPlatform(o.value, platform, resolve) }));
};

const iconClass = (kind: OpenInOption["kind"]) =>
  cn(kind === "brand" ? "text-foreground opacity-100" : "text-muted-foreground");

function AlternateTransportMenu(p: {
  readonly options: ReadonlyArray<OpenInOption>;
  readonly label: React.ReactNode;
  readonly keyPrefix: string;
  readonly density: "default" | "touch";
  readonly disabled: boolean;
  readonly onSelect: (editor: EditorId) => void;
}) {
  if (p.options.length === 0) return null;

  const trigger = (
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
          {trigger}
        </MenuItem>
      ) : (
        <MenuSub>
          <MenuSubTrigger density={p.density} disabled={p.disabled}>
            {trigger}
          </MenuSubTrigger>
          <MenuSubPopup>
            {p.options.map(({ label, Icon, value, kind }) => (
              <MenuItem
                density={p.density}
                disabled={p.disabled}
                key={`${p.keyPrefix}:${value}`}
                onClick={() => p.onSelect(value)}
              >
                <Icon aria-hidden="true" className={iconClass(kind)} />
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
  transport?: OpenInDispatchTransport;
}) {
  const gt = useGT();
  const messages = useMessages();
  const isPanel = displayMode === "panel";
  const density = presentation === "menu" ? "touch" : "default";
  const ActionGroup = isPanel ? "div" : Group;
  const panelAnchorRef = useRef<HTMLDivElement | null>(null);

  const openIn = useOpenInDispatch(
    environmentId,
    "open in editor",
    transport !== undefined ? { transport } : undefined,
  );

  const activeWorkspaceMirror = useLocalMirrorWorkspaceStatus(
    environmentId,
    openInCwd ? openInWorkspaceRoot || (!openInCwdIsFile ? openInCwd : null) : null,
  );

  const isHostEditorDenied =
    openIn.mode.kind === "unavailable" && openIn.mode.reason === "unauthorized";

  const canOpenEditor = openIn.mode.kind !== "unavailable";
  const [menuOpen, setMenuOpen] = useComposerMenuState(isHostEditorDenied);
  const [remoteHintSeen, markRemoteHintSeen] = useRemoteOpenHint();
  const environmentLabel = useEnvironment(environmentId)?.label ?? null;

  const skippedLargeFileEntries =
    openIn.mode.kind === "local-mirror" && !openInCwdIsFile
      ? (activeWorkspaceMirror?.skippedLargeFileEntries ?? [])
      : [];

  const effectiveEditors = resolveOpenInAvailableEditors({
    mode: openIn.mode,
    serverAvailableEditors: availableEditors,
    remoteCapableEditors: openIn.remoteCapableEditors,
    desktopLocalEditors:
      desktopLocalEditors ??
      (openIn.mode.kind === "local-mirror" ? openIn.desktopLocalEditors : availableEditors),
    includeWhenUnauthorized: true,
  });

  const { customProfiles } = openIn;

  const [preferredTarget, setPreferredTarget] = usePreferredOpenTarget(
    effectiveEditors,
    customProfiles,
  );

  const isTargetUnavailable = (target: OpenInTargetId | null) =>
    target === "file-manager" && fileManagerAction === "unavailable";

  const rootField = openInWorkspaceRoot ? { workspaceRoot: openInWorkspaceRoot } : {};

  const openInTarget = async (
    targetId: OpenInTargetId | null,
    explicitTransport?: OpenInDispatchTransport,
  ): Promise<boolean> => {
    const target = targetId ?? preferredTarget;

    if (!openInCwd || !target || (!explicitTransport && isTargetUnavailable(target))) return false;
    const profileId = explicitTransport ? null : parseCustomOpenProfileTargetId(target);
    const common = { targetPath: openInCwd, isFile: openInCwdIsFile, ...rootField };

    const result = await openIn.dispatch(
      profileId !== null
        ? { action: "open-profile", profileId, ...common }
        : {
            action: "open-editor",
            // SAFETY: target is not a custom profile id, so it is a built-in EditorId.
            editor: target as EditorId,
            ...common,
            ...(fileManagerAction === "reveal" &&
              target === "file-manager" &&
              !explicitTransport && { reveal: true }),
            ...((explicitTransport ?? transport) !== undefined && {
              transport: explicitTransport ?? transport,
            }),
          },
    );

    if (!Predicate.isTagged(result, "Success")) return false;

    if (result.value === "remote-ssh") markRemoteHintSeen();

    if (!explicitTransport) setPreferredTarget(target);

    return true;
  };

  const runLocalMirrorAuxAction = async (action: "open-terminal" | "copy-local-path") => {
    if (!openInCwd) return;

    const result = await openIn.dispatch({
      action,
      targetPath: openInCwd,
      isFile: openInCwdIsFile,
      ...rootField,
    });

    if (Predicate.isTagged(result, "Success") && action === "copy-local-path")
      announce(gt("Copied local path"));
  };

  const openFavoriteEditorShortcutLabel = shortcutLabelForCommand(
    keybindings,
    "editor.openFavorite",
  );

  const backgroundThread = use(BackgroundThreadContext);

  const handlePrewarmHover = useOpenInPrewarmHover({
    enabled: openIn.mode.kind === "local-mirror" && !openInCwdIsFile && !backgroundThread,
    environmentId,
    environmentLabel,
    projectId,
    workspaceRoot: openInCwd,
    projectWorkspaceRoot,
  });

  const options = resolveOpenInOptions(navigator.platform, effectiveEditors, messages);

  const sshOptions = openIn.canOpenOverSsh
    ? resolveOpenInOptions(navigator.platform, openIn.remoteCapableEditors, messages)
    : [];

  const localMirrorOptions = openIn.canOpenLocally
    ? resolveOpenInOptions(
        navigator.platform,
        desktopLocalEditors ?? openIn.desktopLocalEditors,
        messages,
      )
    : [];

  const preferredProfileId = parseCustomOpenProfileTargetId(preferredTarget);

  const preferredProfile = preferredProfileId
    ? findCustomOpenProfile(customProfiles, preferredProfileId)
    : undefined;

  const primaryOption = preferredProfile
    ? { label: preferredProfile.name, Icon: TerminalIcon, kind: "generic" as const }
    : (options.find(({ value }) => value === preferredTarget) ?? null);

  const hasAnyTargets = options.length > 0 || customProfiles.length > 0;

  const primaryLabel = isPanel
    ? primaryOption
      ? gt("Open in {editor}", { editor: primaryOption.label })
      : gt("Open in editor")
    : gt("Open", { $context: "verb, opens the project in the preferred editor" });

  const mode = openIn.mode;
  const env = environmentLabel;

  const unavailableReason =
    mode.kind === "unavailable" && mode.reason === "server-upgrade-required"
      ? env
        ? gt("Update Winograd server on {environment} to enable Open Locally", { environment: env })
        : gt("Update Winograd server to enable Open Locally")
      : mode.kind === "unavailable" && mode.reason === "desktop-required"
        ? gt("Open Locally requires Winograd Desktop")
        : mode.kind === "unavailable" && mode.reason === "no-route"
          ? env
            ? gt("No SSH route to {environment}", { environment: env })
            : gt("No SSH route to this machine")
          : mode.kind === "remote-ssh" && !hasAnyTargets
            ? env
              ? gt("Open from a computer to edit on {environment}", { environment: env })
              : gt("Open from a computer to edit on this machine")
            : null;

  const isLocalMirror = mode.kind === "local-mirror";

  const selectTarget = (t: OpenInTargetId) =>
    presentation === "menu" ? void openInTarget(t) : setPreferredTarget(t);

  const targetItem = (
    id: OpenInTargetId,
    label: string,
    Icon: OpenInOption["Icon"],
    iconCls: string,
    disabled: boolean,
  ) => (
    <MenuItem density={density} disabled={disabled} key={id} onClick={() => selectTarget(id)}>
      <Icon aria-hidden="true" className={iconCls} />
      <MenuItemLabel>{label}</MenuItemLabel>
      {id === preferredTarget && openFavoriteEditorShortcutLabel && (
        <MenuShortcut>{openFavoriteEditorShortcutLabel}</MenuShortcut>
      )}
    </MenuItem>
  );

  const editorItems =
    unavailableReason !== null ? (
      <MenuItem density={density} disabled>
        {unavailableReason}
      </MenuItem>
    ) : (
      <>
        {!hasAnyTargets && (
          <MenuItem density={density} disabled>
            <T>No installed editors found</T>
          </MenuItem>
        )}
        {options.map(({ label, Icon, value, kind }) =>
          targetItem(
            value,
            label,
            Icon,
            iconClass(kind),
            !openInCwd || !canOpenEditor || (presentation === "menu" && isTargetUnavailable(value)),
          ),
        )}
        {options.length > 0 && customProfiles.length > 0 && <MenuSeparator />}
        {customProfiles.map((p) =>
          targetItem(
            toCustomOpenProfileTargetId(p.id),
            p.name,
            TerminalIcon,
            "text-muted-foreground",
            !openInCwd || !canOpenEditor,
          ),
        )}
        {isLocalMirror && openIn.hasDesktopLocalLauncher && (
          <>
            <MenuSeparator />
            <MenuItem
              density={density}
              disabled={!openInCwd || !canOpenEditor}
              onClick={() => void runLocalMirrorAuxAction("open-terminal")}
            >
              <TerminalIcon aria-hidden="true" className="text-muted-foreground" />
              <MenuItemLabel>
                <T>Open in Terminal</T>
              </MenuItemLabel>
            </MenuItem>
            {activeWorkspaceMirror === null && (
              <MenuItem
                density={density}
                disabled={!openInCwd || !canOpenEditor}
                onClick={() => void runLocalMirrorAuxAction("copy-local-path")}
              >
                <CopyIcon aria-hidden="true" className="text-muted-foreground" />
                <MenuItemLabel>
                  <T>Copy Local Path</T>
                </MenuItemLabel>
              </MenuItem>
            )}
          </>
        )}
        {isLocalMirror && activeWorkspaceMirror !== null && (
          <LocalMirrorDropdownItems mirror={activeWorkspaceMirror} density={density} />
        )}
        {(isLocalMirror || mode.kind === "remote-ssh") && (
          <AlternateTransportMenu
            options={isLocalMirror ? sshOptions : localMirrorOptions}
            label={isLocalMirror ? <T>Open over SSH</T> : <T>Open Locally</T>}
            keyPrefix={isLocalMirror ? "ssh" : "local"}
            density={density}
            disabled={!openInCwd}
            onSelect={(ed) => void openInTarget(ed, isLocalMirror ? "remote-ssh" : "local-mirror")}
          />
        )}
        {mode.kind === "remote-ssh" && !remoteHintSeen && (
          <MenuItem density={density} disabled>
            {environmentLabel !== null
              ? gt("Opens over SSH. Needs your key on {environment}", {
                  environment: environmentLabel,
                })
              : gt("Opens over SSH. Needs your key on this machine")}
          </MenuItem>
        )}
      </>
    );

  if (presentation === "menu") {
    return (
      <>
        {primaryOption && (
          <MenuItem
            density="touch"
            disabled={!openInCwd || !canOpenEditor || isTargetUnavailable(preferredTarget)}
            onClick={() => openInTarget(preferredTarget)}
            onPointerEnter={handlePrewarmHover}
            onFocus={handlePrewarmHover}
          >
            <primaryOption.Icon className={cn("size-4", iconClass(primaryOption.kind))} />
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
        !preferredTarget || !openInCwd || !canOpenEditor || isTargetUnavailable(preferredTarget)
      }
      {...(enableShortcut && !backgroundThread ? { [OPEN_FAVORITE_EDITOR_ATTRIBUTE]: "" } : {})}
      onClick={() => {
        if (!preferredTarget) return;

        const label =
          preferredProfile?.name ??
          editorLabelForPlatform(
            // SAFETY: preferredTarget is not a custom profile id, so it is a built-in EditorId.
            preferredTarget as EditorId,
            navigator.platform,
          );

        void openInTarget(preferredTarget).then((opened) => {
          if (opened) announce(gt("Opened in {editor}", { editor: label }));
        });
      }}
    >
      {primaryOption?.Icon ? (
        <primaryOption.Icon
          aria-hidden="true"
          className={cn(
            isPanel ? THREAD_DETAILS_PANEL_ICON_CLASS : "size-3.5",
            iconClass(primaryOption.kind),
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
    <>
      {openIn.mode.kind === "local-mirror" ? (
        <LocalMirrorStatusBadge
          environmentId={environmentId}
          isFile={openInCwdIsFile}
          targetPath={openInCwd}
          workspaceRoot={openInWorkspaceRoot}
        />
      ) : null}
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
          <GroupSeparator
            {...(!compact ? { className: "hidden @3xl/header-actions:block" } : {})}
          />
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
            label={<T>Choose editor</T>}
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
      {skippedLargeFileEntries.length > 0 && openInCwd ? (
        <LocalMirrorSkippedFilesControl
          environmentId={environmentId}
          environmentLabel={environmentLabel}
          workspaceRoot={openInCwd}
          skippedFiles={skippedLargeFileEntries}
        />
      ) : null}
    </>
  );
});
