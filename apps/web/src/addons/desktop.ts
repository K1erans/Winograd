import {
  AddonId,
  EnvironmentId,
  type AddonDesktopRequest,
  type AddonSnapshot,
  type ThreadId,
} from "@t3tools/contracts";
import type { AnyRouter } from "@tanstack/react-router";
import { Atom } from "effect/reactivity";
import { msg } from "gt-react";

import { toastManager } from "../components/ui/toast";
import { getClientSettings } from "../hooks/useSettings";
import { m } from "../i18n/messages";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { localEnvironmentIdAtom } from "../state/primaryEnvironment";
import {
  hasDesktopNotifications,
  setAddonNotificationBadge,
  threadNotificationTag,
} from "../threadNotifications";
import { addonMenuEntries, parseAddonMenuKey, type AddonMenuEntry } from "./availability";
import { runAddonAction, runAddonEffect } from "./effects";
import { shownViewAtom } from "./shownView";
import { addonEnvironment, onAddonDesktopRequest } from "./state";

const noop = () => undefined;

type AnyNavigator = Pick<AnyRouter, "navigate">;

const MAX_ADDON_BADGE_COUNT = 99_999;

const NO_ENTRIES: ReadonlyArray<AddonMenuEntry> = [];

const addonMenuAtom = Atom.make((get) => {
  const active = get(shownViewAtom);
  const environmentId = active.environmentId ?? get(localEnvironmentIdAtom);

  if (environmentId === null) return NO_ENTRIES;
  const snapshot = get(addonEnvironment.snapshotAtom(environmentId));

  if (snapshot === null || snapshot.desktopMenu.length === 0) return NO_ENTRIES;

  const projection =
    active.threadId === null
      ? null
      : get(addonEnvironment.threadProjectionAtom(environmentId, active.threadId));

  return addonMenuEntries(environmentId, {
    snapshot,
    projection,
    hasThread: active.threadId !== null,
    canWrite: get(addonEnvironment.writeAccessAtom(environmentId)),
  });
}).pipe(Atom.withLabel("web-addons-desktop-menu"));

const badgeCounts = new Map<EnvironmentId, Map<string, number>>();

// Watching an environment that holds a badge also keeps its desktop requests coming.
const badgeWatches = new Map<EnvironmentId, () => void>();

function runsAddon(snapshot: AddonSnapshot, addonId: string): boolean {
  const addon = snapshot.addons.find((entry) => entry.id === addonId);

  return (
    snapshot.availability === "on" &&
    addon !== undefined &&
    addon.enabled &&
    (addon.state.status === "active" ||
      (addon.state.status === "error" && addon.state.activeVersion !== undefined))
  );
}

function dropStoppedBadges(environmentId: EnvironmentId, snapshot: AddonSnapshot | null): void {
  if (snapshot === null) return;

  for (const addonId of badgeCounts.get(environmentId)?.keys() ?? []) {
    if (!runsAddon(snapshot, addonId)) setAddonBadge(environmentId, addonId, null);
  }
}

function setAddonBadge(environmentId: EnvironmentId, addonId: string, count: number | null): void {
  const counts = badgeCounts.get(environmentId) ?? new Map<string, number>();

  if (count === null || !Number.isFinite(count) || count < 1) counts.delete(addonId);
  else counts.set(addonId, Math.min(Math.floor(count), MAX_ADDON_BADGE_COUNT));

  if (counts.size === 0) {
    badgeCounts.delete(environmentId);
    badgeWatches.get(environmentId)?.();
    badgeWatches.delete(environmentId);
  } else {
    badgeCounts.set(environmentId, counts);

    if (!badgeWatches.has(environmentId)) {
      badgeWatches.set(
        environmentId,
        appAtomRegistry.subscribe(addonEnvironment.snapshotAtom(environmentId), (snapshot) =>
          dropStoppedBadges(environmentId, snapshot),
        ),
      );
    }
  }

  let total = 0;

  for (const values of badgeCounts.values()) for (const value of values.values()) total += value;
  setAddonNotificationBadge(total);
}

function clearAddonBadges(): void {
  for (const stop of badgeWatches.values()) stop();
  badgeWatches.clear();
  badgeCounts.clear();
  setAddonNotificationBadge(0);
}

function revealWindow(): Promise<void> {
  window.focus();

  return window.desktopBridge?.revealWindow().catch(noop) ?? Promise.resolve();
}

function openThread(router: AnyNavigator, environmentId: EnvironmentId, threadId: ThreadId) {
  return router.navigate({ to: "/$environmentId/$threadId", params: { environmentId, threadId } });
}

function notify(
  router: AnyNavigator,
  environmentId: EnvironmentId,
  request: Extract<AddonDesktopRequest, { kind: "notify" }>,
): void {
  const { title, body, threadId } = request;

  const open = () => {
    void revealWindow();

    if (threadId !== undefined) void openThread(router, environmentId, threadId);
  };

  if (document.visibilityState === "visible" && document.hasFocus()) {
    const toast: Parameters<typeof toastManager.add>[0] = { type: "info", title };

    if (body !== undefined) toast.description = body;

    if (threadId !== undefined) {
      toast.actionProps = { children: m(msg("Open thread")), onClick: open };
    }

    toastManager.add(toast);

    return;
  }

  if (
    !hasDesktopNotifications(getClientSettings().notificationMode) ||
    typeof Notification === "undefined" ||
    Notification.permission !== "granted"
  )
    return;

  try {
    const options: NotificationOptions = {
      tag:
        threadId === undefined
          ? `addon-${request.addonId}`
          : threadNotificationTag(environmentId, threadId),
      silent: true,
    };

    if (body !== undefined) options.body = body;
    const notification = new Notification(title, options);

    notification.addEventListener("click", () => {
      notification.close();
      open();
    });
  } catch {
    // Some browsers expose Notification but reject desktop presentation.
  }
}

async function openWindow(
  router: AnyNavigator,
  environmentId: EnvironmentId,
  request: Extract<AddonDesktopRequest, { kind: "openWindow" }>,
): Promise<void> {
  await revealWindow();
  const { threadId, viewId } = request;

  if (threadId !== undefined) await openThread(router, environmentId, threadId);

  if (viewId !== undefined) {
    await runAddonEffect(
      environmentId,
      request.addonId,
      { kind: "openView", viewId },
      threadId === undefined ? {} : { threadId },
    );
  }
}

/** Applies a `ctx.desktop` request an add-on sent this client: a notification, a badge count, or showing the app. */
export function handleAddonDesktopRequest(
  router: AnyNavigator,
  environmentId: EnvironmentId,
  request: AddonDesktopRequest,
): void {
  switch (request.kind) {
    case "notify":
      notify(router, environmentId, request);

      return;
    case "setTrayBadge":
      setAddonBadge(environmentId, request.addonId, request.count);

      return;
    case "openWindow":
      void openWindow(router, environmentId, request);

      return;
  }
}

/**
 * Publishes the shown environment's add-on menu items to the desktop shell and runs the ones it
 * clicks, and applies add-on desktop requests. Only items (labels and keys) cross to the shell.
 */
export function startAddonDesktop(router: AnyNavigator): () => void {
  const bridge = window.desktopBridge;

  if (bridge === undefined) return noop;

  let sent: ReadonlyArray<AddonMenuEntry> = NO_ENTRIES;
  // Unknown at start: the shell keeps the last menu across a renderer reload.
  let sentJson: string | null = null;

  const publish = (items: ReadonlyArray<AddonMenuEntry>) => {
    const json = JSON.stringify(items);

    if (json === sentJson) return;
    sent = items;
    sentJson = json;
    void bridge.setAddonMenu(items).catch((error) => {
      console.warn("The desktop shell refused the add-on menu.", error);
    });
  };

  const stopMenu = appAtomRegistry.subscribe(addonMenuAtom, publish, { immediate: true });

  const stopClicks = bridge.onAddonMenuItem((key) => {
    const parsed = parseAddonMenuKey(key);

    // Only a key this client last published can run; a stale one from an older menu is dropped.
    if (parsed === null || !sent.some((item) => item.key === key)) return;
    const environmentId = EnvironmentId.make(parsed.environmentId);
    const active = appAtomRegistry.get(shownViewAtom);

    const { itemId } = parsed;
    const threadId = active.environmentId === environmentId ? active.threadId : null;

    void runAddonAction(
      environmentId,
      AddonId.make(parsed.addonId),
      threadId === null ? { kind: "menu", itemId } : { kind: "menu", itemId, threadId },
    );
  });

  const stopRequests = onAddonDesktopRequest((environmentId, request) =>
    handleAddonDesktopRequest(router, environmentId, request),
  );

  return () => {
    stopMenu();
    stopClicks();
    stopRequests();
    publish(NO_ENTRIES);
    clearAddonBadges();
  };
}
