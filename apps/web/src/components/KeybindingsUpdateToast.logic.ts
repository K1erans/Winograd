import type { ServerConfigStreamEvent } from "@t3tools/contracts";
import * as Data from "effect/Data";
import * as Match from "effect/Match";

const KEYBINDINGS_TOAST_COOLDOWN_MS = 2_000;

export type KeybindingsUpdateToastDecision = Data.TaggedEnum<{
  Success: {};
  InvalidConfiguration: { readonly message: string };
}>;

export const KeybindingsUpdateToastDecision = Data.taggedEnum<KeybindingsUpdateToastDecision>();

export interface KeybindingsUpdateToastController {
  readonly handle: (event: ServerConfigStreamEvent | null) => KeybindingsUpdateToastDecision | null;
}

export function createKeybindingsUpdateToastController(input: {
  readonly now?: () => number;
}): KeybindingsUpdateToastController {
  const now = input.now ?? Date.now;
  let lastToast: { readonly key: string; readonly at: number } | null = null;
  let lastInvalidKey: string | null = null;

  return {
    handle: (event) => {
      // A file already invalid when the app connects arrives in the snapshot, not as a reload.
      const issues = Match.value(event).pipe(
        Match.when({ type: "keybindingsUpdated" }, (updated) => updated.payload.issues),
        Match.when({ type: "snapshot" }, (snapshot) => snapshot.config.issues),
        Match.orElse(() => null),
      );

      if (issues === null) {
        return null;
      }

      const issue = issues.find((entry) => entry.kind.startsWith("keybindings."));
      const key = issue ? `invalid:${issue.message}` : "success";
      const alreadyWarned = key === lastInvalidKey;
      lastInvalidKey = issue ? key : null;

      // Every reconnect sends a snapshot: warn once per distinct problem, never a success toast.
      if (event?.type === "snapshot" && (!issue || alreadyWarned)) {
        return null;
      }

      const decision: KeybindingsUpdateToastDecision = issue
        ? KeybindingsUpdateToastDecision.InvalidConfiguration({ message: issue.message })
        : KeybindingsUpdateToastDecision.Success();

      // A save and the server's file watcher each publish the same snapshot,
      // so an identical toast inside the cooldown is the same change twice.
      const currentTime = now();

      if (
        lastToast !== null &&
        lastToast.key === key &&
        currentTime - lastToast.at < KEYBINDINGS_TOAST_COOLDOWN_MS
      ) {
        return null;
      }

      lastToast = { key, at: currentTime };

      return decision;
    },
  };
}
