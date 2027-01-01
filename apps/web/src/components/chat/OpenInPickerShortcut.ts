import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { findCustomOpenProfile } from "@t3tools/contracts/customOpenProfile";
import type { EditorId } from "@t3tools/contracts/editor";
import type { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import { useMessages, msg } from "gt-react";
import { useEffect } from "react";

import { parseCustomOpenProfileTargetId, usePreferredOpenTarget } from "../../editorPreferences";
import { editorLabelForPlatform } from "../../editorLabels";
import { isOpenFavoriteEditorShortcut } from "../../keybindings";

import { announce } from "../../lib/announce";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { resolveOpenInAvailableEditors, useOpenInDispatch } from "../../openInDispatch";
import { registerCommands } from "../../shortcuts/dispatcher";
import * as Predicate from "effect/Predicate";

/** Marks an OpenInPicker's primary button as the target of `editor.openFavorite`. */
export const OPEN_FAVORITE_EDITOR_ATTRIBUTE = "data-open-favorite-editor";

/**
 * `editor.openFavorite` presses the marked OpenInPicker primary button, so the shortcut opens
 * exactly what the button on screen would. A missing or disabled button leaves the chord to the
 * bubble-phase fallback below. Capture phase, so a focused terminal does not swallow the chord.
 */
export function registerOpenFavoriteEditorCommand(view: Window = window): () => void {
  return registerCommands(
    {
      "editor.openFavorite": (event) => {
        if (event.repeat) return false;

        const button = [
          ...view.document.querySelectorAll<HTMLButtonElement>(
            `[${OPEN_FAVORITE_EDITOR_ATTRIBUTE}]`,
          ),
        ].at(-1);

        if (button === undefined || button.disabled) return false;
        event.preventDefault();
        button.click();
      },
    },
    { view, capture: true },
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
  const m = useMessages();
  const openIn = useOpenInDispatch(environmentId, "open in editor");
  const { customProfiles } = openIn;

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
  // Each chat opens its own checkout, so it hears the chord in the window that shows it only.
  const view = useOwnerWindow();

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
            exactPath: true,
          })
          .then((result) => {
            if (Predicate.isTagged(result, "Success"))
              announce(m(msg`Opened in ${{ editor: profile.name }}`));
          });

        return;
      }

      // SAFETY: preferredTarget is not a custom profile id, so it is a built-in EditorId.
      const editor = preferredTarget as EditorId;
      const label = editorLabelForPlatform(editor, navigator.platform, m);

      void openIn
        .dispatch({
          action: "open-editor",
          targetPath: openInCwd,
          editor,
          exactPath: true,
        })
        .then((result) => {
          if (Predicate.isTagged(result, "Success"))
            announce(m(msg`Opened in ${{ editor: label }}`));
        });
    };

    view.addEventListener("keydown", handler);

    return () => view.removeEventListener("keydown", handler);
  }, [m, view, customProfiles, enabled, keybindings, openIn, openInCwd, preferredTarget]);
}
