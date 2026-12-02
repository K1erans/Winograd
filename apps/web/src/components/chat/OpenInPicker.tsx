import { ThreadDetailsControl } from "./ThreadDetailsControl";
import {
  LocalMirrorDropdownItems,
  LocalMirrorStatusBadge,
  useActiveLocalMirrorForPicker,
} from "./LocalMirrorStatusBadge";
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
import { useClientSettings } from "../../hooks/useSettings";
import type { MessageResolver } from "../../i18n/messages";
import {
  resolveAvailableCustomOpenProfiles,
  resolveOpenInAvailableEditors,
  useOpenInDispatch,
  type OpenInDispatchRequest,
  type OpenInDispatchTransport,
  type UseOpenInDispatchConfig,
} from "../../openInDispatch";
import type * as Types from "effect/Types";
import { useRemoteOpenHint } from "../../remoteOpen";
import { useEnvironment } from "../../state/environments";
import { useOpenInPrewarmHover } from "../../state/localMirrorPrewarm";
import { useLocalMirrorWorkspaceStatus } from "../../state/localMirrorState";
import { LocalMirrorSkippedFilesControl } from "../localMirror/LocalMirrorSkippedFilesControl";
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
  const ActionGroup = isPanel ? "div" : Group;
  const panelAnchorRef = useRef<HTMLDivElement | null>(null);

  const dispatchConfig: Types.Mutable<UseOpenInDispatchConfig> = {
    isFileTarget: openInCwdIsFile,
  };

  if (transport !== undefined) {
    dispatchConfig.transport = transport;
  }

  const openIn = useOpenInDispatch(environmentId, "open in editor", dispatchConfig);
  const configuredProfiles = useClientSettings((settings) => settings.customOpenProfiles);

  const { mirror: activeWorkspaceMirror } = useActiveLocalMirrorForPicker({
    environmentId,
    targetPath: openInCwd,
    workspaceRoot: openInWorkspaceRoot,
    isFile: openInCwdIsFile,
  });

  const isHostEditorDenied =
    openIn.mode.kind === "unavailable" && openIn.mode.reason === "unauthorized";

  const canOpenEditor = openIn.mode.kind !== "unavailable";
  const [menuOpen, setMenuOpen] = useComposerMenuState(isHostEditorDenied);
  const [remoteHintSeen, markRemoteHintSeen] = useRemoteOpenHint();
  const environmentLabel = useEnvironment(environmentId)?.label ?? null;

  const activeMirrorStatus = useLocalMirrorWorkspaceStatus(
    openIn.mode.kind === "local-mirror" && !openInCwdIsFile ? environmentId : null,
    openInCwd,
  );

  const skippedLargeFileEntries = activeMirrorStatus?.skippedLargeFileEntries ?? [];

  // Remote editors run on the viewing machine; only desktop can probe that PATH.
  const effectiveEditors = resolveOpenInAvailableEditors({
    mode: openIn.mode,
    serverAvailableEditors: availableEditors,
    remoteCapableEditors: openIn.remoteCapableEditors,
    desktopLocalEditors:
      desktopLocalEditors ??
      (openIn.mode.kind === "local-mirror" ? openIn.desktopLocalEditors : availableEditors),
    includeWhenUnauthorized: true,
  });

  const customProfiles = resolveAvailableCustomOpenProfiles({
    mode: openIn.mode,
    hasDesktopLocalLauncher: openIn.hasDesktopLocalLauncher,
    customProfiles: configuredProfiles,
  });

  const [preferredTarget, setPreferredTarget] = usePreferredOpenTarget(
    effectiveEditors,
    customProfiles,
  );

  const isTargetUnavailable = (target: OpenInTargetId | null) =>
    target === "file-manager" && fileManagerAction === "unavailable";

  const openInTarget = async (targetId: OpenInTargetId | null): Promise<boolean> => {
    if (!openInCwd) return false;
    const target = targetId ?? preferredTarget;

    if (!target || isTargetUnavailable(target)) return false;

    const workspaceRoot =
      openInWorkspaceRoot !== null && openInWorkspaceRoot.length > 0
        ? openInWorkspaceRoot
        : undefined;

    const profileId = parseCustomOpenProfileTargetId(target);

    let result;

    if (profileId !== null) {
      const profileRequest: Types.Mutable<
        Extract<OpenInDispatchRequest, { readonly action: "open-profile" }>
      > = {
        action: "open-profile",
        targetPath: openInCwd,
        profileId,
        isFile: openInCwdIsFile,
      };

      if (workspaceRoot !== undefined) {
        profileRequest.workspaceRoot = workspaceRoot;
      }

      result = await openIn.dispatch(profileRequest);
    } else {
      // SAFETY: target is not a custom profile id, so it is a built-in EditorId.
      const editor = target as EditorId;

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

      if (transport !== undefined) {
        request.transport = transport;
      }

      result = await openIn.dispatch(request);
    }

    if (!Predicate.isTagged(result, "Success")) return false;

    if (result.value === "remote-ssh") {
      markRemoteHintSeen();
    }

    setPreferredTarget(target);

    return true;
  };

  const openInWithTransport = async (
    editor: EditorId,
    explicitTransport: OpenInDispatchTransport,
  ): Promise<boolean> => {
    if (!openInCwd) return false;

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
      transport: explicitTransport,
    };

    if (workspaceRoot !== undefined) {
      request.workspaceRoot = workspaceRoot;
    }

    const result = await openIn.dispatch(request);

    if (!Predicate.isTagged(result, "Success")) return false;

    if (result.value === "remote-ssh") {
      markRemoteHintSeen();
    }

    return true;
  };

  const runLocalMirrorAuxAction = async (
    action: "open-terminal" | "copy-local-path",
  ): Promise<void> => {
    if (!openInCwd) return;

    const workspaceRoot =
      openInWorkspaceRoot !== null && openInWorkspaceRoot.length > 0
        ? openInWorkspaceRoot
        : undefined;

    const request: Types.Mutable<
      Extract<OpenInDispatchRequest, { readonly action: "open-terminal" | "copy-local-path" }>
    > = {
      action,
      targetPath: openInCwd,
      isFile: openInCwdIsFile,
    };

    if (workspaceRoot !== undefined) {
      request.workspaceRoot = workspaceRoot;
    }

    const result = await openIn.dispatch(request);

    if (Predicate.isTagged(result, "Success") && action === "copy-local-path") {
      announce(gt("Copied local path"));
    }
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

  const preferredProfile =
    preferredProfileId !== null
      ? findCustomOpenProfile(customProfiles, preferredProfileId)
      : undefined;

  const primaryBuiltInOption =
    preferredProfile === undefined
      ? (options.find(({ value }) => value === preferredTarget) ?? null)
      : null;

  const primaryOption: {
    readonly label: string;
    readonly Icon: OpenInOption["Icon"] | typeof TerminalIcon;
    readonly kind: OpenInOption["kind"];
  } | null =
    preferredProfile !== undefined
      ? { label: preferredProfile.name, Icon: TerminalIcon, kind: "generic" }
      : primaryBuiltInOption;

  const hasAnyTargets = options.length > 0 || customProfiles.length > 0;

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
          : openIn.mode.kind === "remote-ssh" && !hasAnyTargets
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
          {!hasAnyTargets && (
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
                (presentation === "menu" && isTargetUnavailable(value))
              }
              key={value}
              onClick={() => {
                if (presentation === "menu") {
                  void openInTarget(value);
                } else {
                  setPreferredTarget(value);
                }
              }}
            >
              <Icon aria-hidden="true" className={getOpenInIconClass(kind)} />
              <MenuItemLabel>{label}</MenuItemLabel>
              {value === preferredTarget && openFavoriteEditorShortcutLabel && (
                <MenuShortcut>{openFavoriteEditorShortcutLabel}</MenuShortcut>
              )}
            </MenuItem>
          ))}
          {options.length > 0 && customProfiles.length > 0 ? <MenuSeparator /> : null}
          {customProfiles.map((profile) => {
            const targetId = toCustomOpenProfileTargetId(profile.id);

            return (
              <MenuItem
                density={presentation === "menu" ? "touch" : "default"}
                disabled={!openInCwd || !canOpenEditor}
                key={targetId}
                onClick={() => {
                  if (presentation === "menu") {
                    void openInTarget(targetId);
                  } else {
                    setPreferredTarget(targetId);
                  }
                }}
              >
                <TerminalIcon aria-hidden="true" className="text-muted-foreground" />
                <MenuItemLabel>{profile.name}</MenuItemLabel>
                {targetId === preferredTarget && openFavoriteEditorShortcutLabel && (
                  <MenuShortcut>{openFavoriteEditorShortcutLabel}</MenuShortcut>
                )}
              </MenuItem>
            );
          })}
          {openIn.mode.kind === "local-mirror" && openIn.hasDesktopLocalLauncher ? (
            <>
              <MenuSeparator />
              <MenuItem
                density={presentation === "menu" ? "touch" : "default"}
                disabled={!openInCwd || !canOpenEditor}
                onClick={() => {
                  void runLocalMirrorAuxAction("open-terminal");
                }}
              >
                <TerminalIcon aria-hidden="true" className="text-muted-foreground" />
                <MenuItemLabel>
                  <T>Open in Terminal</T>
                </MenuItemLabel>
              </MenuItem>
              {activeWorkspaceMirror === null ? (
                <MenuItem
                  density={presentation === "menu" ? "touch" : "default"}
                  disabled={!openInCwd || !canOpenEditor}
                  onClick={() => {
                    void runLocalMirrorAuxAction("copy-local-path");
                  }}
                >
                  <CopyIcon aria-hidden="true" className="text-muted-foreground" />
                  <MenuItemLabel>
                    <T>Copy Local Path</T>
                  </MenuItemLabel>
                </MenuItem>
              ) : null}
            </>
          ) : null}
          {openIn.mode.kind === "local-mirror" && activeWorkspaceMirror !== null ? (
            <LocalMirrorDropdownItems
              mirror={activeWorkspaceMirror}
              density={presentation === "menu" ? "touch" : "default"}
            />
          ) : null}
          {openIn.mode.kind === "local-mirror" && sshOptions.length > 0 ? (
            <>
              <MenuSeparator />
              {sshOptions.length === 1 ? (
                <MenuItem
                  density={presentation === "menu" ? "touch" : "default"}
                  disabled={!openInCwd}
                  onClick={() => {
                    void openInWithTransport(sshOptions[0]!.value, "remote-ssh");
                  }}
                >
                  <SquareArrowOutUpRightIcon aria-hidden="true" className="text-muted-foreground" />
                  <MenuItemLabel>
                    <T>Open over SSH</T>
                  </MenuItemLabel>
                </MenuItem>
              ) : (
                <MenuSub>
                  <MenuSubTrigger
                    density={presentation === "menu" ? "touch" : "default"}
                    disabled={!openInCwd}
                  >
                    <SquareArrowOutUpRightIcon
                      aria-hidden="true"
                      className="text-muted-foreground"
                    />
                    <MenuItemLabel>
                      <T>Open over SSH</T>
                    </MenuItemLabel>
                  </MenuSubTrigger>
                  <MenuSubPopup>
                    {sshOptions.map(({ label, Icon, value, kind }) => (
                      <MenuItem
                        density={presentation === "menu" ? "touch" : "default"}
                        disabled={!openInCwd}
                        key={`ssh:${value}`}
                        onClick={() => {
                          void openInWithTransport(value, "remote-ssh");
                        }}
                      >
                        <Icon aria-hidden="true" className={getOpenInIconClass(kind)} />
                        <MenuItemLabel>{label}</MenuItemLabel>
                      </MenuItem>
                    ))}
                  </MenuSubPopup>
                </MenuSub>
              )}
            </>
          ) : null}
          {openIn.mode.kind === "remote-ssh" && localMirrorOptions.length > 0 ? (
            <>
              <MenuSeparator />
              {localMirrorOptions.length === 1 ? (
                <MenuItem
                  density={presentation === "menu" ? "touch" : "default"}
                  disabled={!openInCwd}
                  onClick={() => {
                    void openInWithTransport(localMirrorOptions[0]!.value, "local-mirror");
                  }}
                >
                  <SquareArrowOutUpRightIcon aria-hidden="true" className="text-muted-foreground" />
                  <MenuItemLabel>
                    <T>Open Locally</T>
                  </MenuItemLabel>
                </MenuItem>
              ) : (
                <MenuSub>
                  <MenuSubTrigger
                    density={presentation === "menu" ? "touch" : "default"}
                    disabled={!openInCwd}
                  >
                    <SquareArrowOutUpRightIcon
                      aria-hidden="true"
                      className="text-muted-foreground"
                    />
                    <MenuItemLabel>
                      <T>Open Locally</T>
                    </MenuItemLabel>
                  </MenuSubTrigger>
                  <MenuSubPopup>
                    {localMirrorOptions.map(({ label, Icon, value, kind }) => (
                      <MenuItem
                        density={presentation === "menu" ? "touch" : "default"}
                        disabled={!openInCwd}
                        key={`local:${value}`}
                        onClick={() => {
                          void openInWithTransport(value, "local-mirror");
                        }}
                      >
                        <Icon aria-hidden="true" className={getOpenInIconClass(kind)} />
                        <MenuItemLabel>{label}</MenuItemLabel>
                      </MenuItem>
                    ))}
                  </MenuSubPopup>
                </MenuSub>
              )}
            </>
          ) : null}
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
            disabled={!openInCwd || !canOpenEditor || isTargetUnavailable(preferredTarget)}
            onClick={() => openInTarget(preferredTarget)}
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
        !preferredTarget || !openInCwd || !canOpenEditor || isTargetUnavailable(preferredTarget)
      }
      {...(enableShortcut && !backgroundThread ? { [OPEN_FAVORITE_EDITOR_ATTRIBUTE]: "" } : {})}
      onClick={() => {
        if (!preferredTarget) return;

        const label =
          preferredProfile !== undefined
            ? preferredProfile.name
            : editorLabelForPlatform(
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

  const mirrorStatusBadge =
    openIn.mode.kind === "local-mirror" ? (
      <LocalMirrorStatusBadge
        environmentId={environmentId}
        isFile={openInCwdIsFile}
        targetPath={openInCwd}
        workspaceRoot={openInWorkspaceRoot}
      />
    ) : null;

  const skippedLargeFilesControl =
    skippedLargeFileEntries.length > 0 && openInCwd ? (
      <LocalMirrorSkippedFilesControl
        environmentId={environmentId}
        environmentLabel={environmentLabel}
        workspaceRoot={openInCwd}
        skippedFiles={skippedLargeFileEntries}
      />
    ) : null;

  return (
    <>
      {mirrorStatusBadge}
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
      {skippedLargeFilesControl}
    </>
  );
});
