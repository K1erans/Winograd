import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  type AddonActionResult,
  type AddonActionSource,
  type AddonEffect,
  type AddonId,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts";
import type { AnyRouter } from "@tanstack/react-router";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-react";

import { isWebUrl } from "../browser/webUrl";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { writeTextToClipboard } from "../hooks/useCopyToClipboard";
import { m } from "../i18n/messages";
import { readLocalApi } from "../localApi";
import { useRightPanelStore } from "../rightPanelStore";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { addonEnvironment } from "./state";

let pageRouter: Pick<AnyRouter, "navigate"> | null = null;

/** Global views open as pages, so effects need the app's router; set once at startup. */
export function bindAddonRouter(router: Pick<AnyRouter, "navigate">): void {
  pageRouter = router;
}

function addonName(environmentId: EnvironmentId, addonId: AddonId): string {
  const snapshot = appAtomRegistry.get(addonEnvironment.snapshotAtom(environmentId));

  return snapshot?.addons.find((addon) => addon.id === addonId)?.name ?? addonId;
}

function showAddonError(environmentId: EnvironmentId, addonId: AddonId, description: string) {
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title: m(msg`${{ name: addonName(environmentId, addonId) }} could not do that`),
      description,
    }),
  );
}

function openAddonView(
  environmentId: EnvironmentId,
  addonId: AddonId,
  viewId: string,
  threadId: ThreadId | undefined,
): void {
  const snapshot = appAtomRegistry.get(addonEnvironment.snapshotAtom(environmentId));

  const view = snapshot?.views.find(
    (entry) => entry.addonId === addonId && entry.viewId === viewId && entry.slot !== "settings",
  );

  if (view === undefined) {
    showAddonError(environmentId, addonId, m(msg`It has no view named ${{ viewId }}.`));

    return;
  }

  if (view.scope === "global") {
    void pageRouter?.navigate({
      to: "/addons/$environmentId/$addonId/$viewId",
      params: { environmentId, addonId, viewId },
    });

    return;
  }

  if (threadId === undefined) {
    showAddonError(environmentId, addonId, m(msg("That view needs a thread to open beside.")));

    return;
  }

  useRightPanelStore.getState().openAddonView(scopeThreadRef(environmentId, threadId), {
    environmentId,
    addonId,
    viewId,
    threadId,
    title: view.title,
  });
}

/** Applies an effect an add-on returned or declared. Its text is the add-on's, shown as written. */
export async function runAddonEffect(
  environmentId: EnvironmentId,
  addonId: AddonId,
  effect: AddonEffect,
  context: { readonly threadId?: ThreadId },
): Promise<void> {
  switch (effect.kind) {
    case "copy":
      try {
        await writeTextToClipboard(effect.text);
        toastManager.add({ type: "success", title: m(msg("Copied to clipboard")) });
      } catch (error) {
        showAddonError(
          environmentId,
          addonId,
          errorDisplayMessage(error, m) ?? m(msg("Could not copy to the clipboard.")),
        );
      }

      return;
    case "toast":
      toastManager.add({ type: effect.tone ?? "info", title: effect.message });

      return;
    case "openExternal":
      // The server checks too; a page link must never become javascript: or file: here.
      if (!isWebUrl(effect.url)) {
        showAddonError(environmentId, addonId, m(msg("Only http and https links can open.")));

        return;
      }

      try {
        await readLocalApi()?.shell.openExternal(effect.url);
      } catch (error) {
        showAddonError(
          environmentId,
          addonId,
          errorDisplayMessage(error, m) ?? m(msg("Unable to open link.")),
        );
      }

      return;
    case "openView":
      openAddonView(environmentId, addonId, effect.viewId, context.threadId);

      return;
  }
}

/**
 * Runs a row action, command or menu item on the server, then applies the effect it returned.
 * Failures show as a toast naming the add-on; the result is returned for pending states.
 */
export async function runAddonAction(
  environmentId: EnvironmentId,
  addonId: AddonId,
  source: AddonActionSource,
): Promise<AtomCommandResult<AddonActionResult, unknown>> {
  const result = await runAtomCommand(
    appAtomRegistry,
    addonEnvironment.runAction,
    { environmentId, input: { addonId, source } },
    { label: "add-on action", reportFailure: false },
  );

  if (AsyncResult.isSuccess(result)) {
    if (result.value.effect !== undefined) {
      await runAddonEffect(environmentId, addonId, result.value.effect, source);
    }

    return result;
  }

  if (isAtomCommandInterrupted(result)) return result;
  const error = squashAtomCommandFailure(result);

  // An AddonRequestError's message is the host's own text about the add-on, safe to show.
  showAddonError(
    environmentId,
    addonId,
    errorDisplayMessage(error, m) ?? m(msg("An error occurred.")),
  );

  return result;
}
