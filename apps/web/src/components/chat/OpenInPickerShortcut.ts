import {
  findCustomOpenProfile,
  type EditorId,
  type EnvironmentId,
  type ResolvedKeybindingsConfig,
} from "@t3tools/contracts";
import { msg } from "gt-react";
import { useEffect } from "react";

import { parseCustomOpenProfileTargetId, usePreferredOpenTarget } from "../../editorPreferences";
import { editorLabelForPlatform } from "../../editorLabels";
import { useClientSettings } from "../../hooks/useSettings";
import { isOpenFavoriteEditorShortcut } from "../../keybindings";
import { m } from "../../i18n/messages";
import { announce } from "../../lib/announce";
import {
  resolveAvailableCustomOpenProfiles,
  resolveOpenInAvailableEditors,
  useOpenInDispatch,
} from "../../openInDispatch";
import { registerCommands } from "../../shortcuts/dispatcher";
import { Predicate } from "effect";

/** Marks an OpenInPicker's primary button as the target of `editor.openFavorite`. */
export const OPEN_FAVORITE_EDITOR_ATTRIBUTE = "data-open-favorite-editor";

/**
 * `editor.openFavorite` presses the marked OpenInPicker primary button, so the shortcut opens
 * exactly what the button on screen would. A missing or disabled button leaves the chord to the
 * bubble-phase fallback below. Capture phase, so a focused terminal does not swallow the chord.
 */
export function registerOpenFavoriteEditorCommand(): () => void {
  return registerCommands(
    {
      "editor.openFavorite": (event) => {
        if (event.repeat) return false;

        const button = [
          ...document.querySelectorAll<HTMLButtonElement>(`[${OPEN_FAVORITE_EDITOR_ATTRIBUTE}]`),
        ].at(-1);

        if (button === undefined || button.disabled) return false;
        event.preventDefault();
        button.click();
      },
    },
    { capture: true },
  );
}

export function useOpenFavoriteEditorShortcut({
  enabled,
  environmentId,
  keybindings,
  availableEditors,
  openInCwd,
}: {
  enabled: boolean;
  environmentId: EnvironmentId;
  keybindings: ResolvedKeybindingsConfig;
  availableEditors: ReadonlyArray<EditorId>;
  openInCwd: string | null;
}) {
  const openIn = useOpenInDispatch(environmentId, "open in editor");
  const configuredProfiles = useClientSettings((settings) => settings.customOpenProfiles);

  const customProfiles = resolveAvailableCustomOpenProfiles({
    mode: openIn.mode,
    hasDesktopLocalLauncher: openIn.hasDesktopLocalLauncher,
    customProfiles: configuredProfiles,
  });

  // Matches the picker: remote editors run on the viewing machine.
  const [preferredTarget] = usePreferredOpenTarget(
    resolveOpenInAvailableEditors({
      mode: openIn.mode,
      serverAvailableEditors: availableEditors,
      remoteCapableEditors: openIn.remoteCapableEditors,
      desktopLocalEditors: openIn.desktopLocalEditors,
    }),
    customProfiles,
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes a window keydown listener for the open-in-editor shortcut while enabled
  useEffect(() => {
    if (!enabled || openIn.mode.kind === "unavailable") return;

    const handler = (event: globalThis.KeyboardEvent) => {
      if (
        event.repeat ||
        event.defaultPrevented ||
        !isOpenFavoriteEditorShortcut(event, keybindings)
      )
        return;

      if (!openInCwd || !preferredTarget) return;

      event.preventDefault();
      const profileId = parseCustomOpenProfileTargetId(preferredTarget);

      if (profileId !== null) {
        const profile = findCustomOpenProfile(customProfiles, profileId);

        if (profile === undefined) return;

        void openIn
          .dispatch({
            action: "open-profile",
            targetPath: openInCwd,
            profileId: profile.id,
          })
          .then((result) => {
            if (Predicate.isTagged(result, "Success"))
              announce(m(msg("Opened in {editor}", { editor: profile.name })));
          });

        return;
      }

      // SAFETY: preferredTarget is not a custom profile id, so it is a built-in EditorId.
      const editor = preferredTarget as EditorId;
      const label = editorLabelForPlatform(editor, navigator.platform);

      void openIn
        .dispatch({
          action: "open-editor",
          targetPath: openInCwd,
          editor,
        })
        .then((result) => {
          if (Predicate.isTagged(result, "Success"))
            announce(m(msg("Opened in {editor}", { editor: label })));
        });
    };

    window.addEventListener("keydown", handler);

    return () => window.removeEventListener("keydown", handler);
  }, [customProfiles, enabled, keybindings, openIn, openInCwd, preferredTarget]);
}
