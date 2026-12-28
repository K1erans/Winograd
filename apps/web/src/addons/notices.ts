import type { AddonSnapshot, AddonTurnNotice } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { msg } from "gt-react";

import { toastManager } from "../components/ui/toast";
import { m } from "../i18n/messages";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { shownViewAtom } from "./shownView";
import { addonEnvironment } from "./state";

const MAX_SEEN_NOTICES = 1_000;

/** Whether a running add-on can block or rewrite a message sent in that environment. */
export function addonsGuardTurns(snapshot: AddonSnapshot | null): boolean {
  return (
    snapshot !== null &&
    snapshot.availability === "on" &&
    snapshot.addons.some(
      (addon) =>
        addon.enabled &&
        addon.contributes.hooks.includes("beforeTurnSend") &&
        (addon.state.status === "active" ||
          (addon.state.status === "error" && addon.state.activeVersion !== undefined)),
    )
  );
}

export interface ShownNotices {
  readonly threadKey: string;
  /** Most recent first. */
  readonly notices: ReadonlyArray<AddonTurnNotice>;
}

/** The shown thread's turn notices; its subscription is open only while a turn guard runs there. */
const shownNoticesAtom = Atom.make((get): ShownNotices | null => {
  const { environmentId, threadId } = get(shownViewAtom);

  if (environmentId === null || threadId === null) return null;

  if (!addonsGuardTurns(get(addonEnvironment.snapshotAtom(environmentId)))) return null;
  const projection = get(addonEnvironment.threadProjectionAtom(environmentId, threadId));

  return projection === null
    ? null
    : { threadKey: `${environmentId}|${threadId}`, notices: projection.notices };
}).pipe(Atom.withLabel("web-addons-shown-notices"));

/**
 * Returns the notices to show, oldest first, each once. What a thread already holds when it is
 * first shown is history, not news.
 */
export function makeAddonNoticeFilter() {
  let shownThread: string | null = null;
  const seen = new Set<string>();

  return (shown: ShownNotices | null): ReadonlyArray<AddonTurnNotice> => {
    if (shown === null) {
      shownThread = null;

      return [];
    }

    if (seen.size > MAX_SEEN_NOTICES) seen.clear();

    const fresh = shown.notices.filter((notice) => {
      const key = `${shown.threadKey}|${notice.at}|${notice.addonId}|${notice.kind}`;

      if (seen.has(key)) return false;
      seen.add(key);

      return true;
    });

    if (shown.threadKey !== shownThread) {
      shownThread = shown.threadKey;

      return [];
    }

    return fresh.toReversed();
  };
}

function toastNotice(notice: AddonTurnNotice): void {
  const name = notice.addonName;

  switch (notice.kind) {
    case "blocked": {
      const toast: Parameters<typeof toastManager.add>[0] = {
        type: "warning",
        title: m(msg`${{ name }} blocked your message.`),
      };

      if (notice.reason !== undefined) toast.description = notice.reason;
      toastManager.add(toast);

      return;
    }

    case "rewritten":
      toastManager.add({ type: "info", title: m(msg`${{ name }} rewrote your message.`) });

      return;
    case "timed-out":
      toastManager.add({
        type: "warning",
        title: m(msg`${{ name }} did not check your message in time, so it was sent as written.`),
      });

      return;
  }
}

/** Toasts a turn guard's block, rewrite or timeout on the shown thread as it happens. */
export function startAddonNotices(): () => void {
  const filter = makeAddonNoticeFilter();

  return appAtomRegistry.subscribe(
    shownNoticesAtom,
    (shown) => {
      for (const notice of filter(shown)) toastNotice(notice);
    },
    { immediate: true },
  );
}
