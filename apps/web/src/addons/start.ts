import type { AnyRouter } from "@tanstack/react-router";
import { Atom } from "effect/reactivity";

import { environmentCatalog } from "../connection/catalog";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { localEnvironmentIdAtom } from "../state/primaryEnvironment";
import { applyAddonCss } from "../themeCss";
import { startAddonDesktop } from "./desktop";
import { bindAddonRouter } from "./effects";
import { startAddonNotices } from "./notices";
import { recordShownView, shownViewAtom } from "./shownView";
import { addonEnvironment } from "./state";

/** Whose add-on CSS styles the app: the shown thread's or page's environment, else this machine's. */
const styledEnvironmentIdAtom = Atom.make((get) => {
  const routed = get(shownViewAtom).environmentId;

  if (routed !== null && get(environmentCatalog.catalogValueAtom).entries.has(routed)) {
    return routed;
  }

  return get(localEnvironmentIdAtom);
}).pipe(Atom.withLabel("web-addons-styled-environment-id"));

const EMPTY_STYLES: ReadonlyArray<{ addonId: string; css: string }> = [];

const addonStylesAtom = Atom.make((get) => {
  const environmentId = get(styledEnvironmentIdAtom);

  if (environmentId === null) return EMPTY_STYLES;

  return get(addonEnvironment.snapshotAtom(environmentId))?.styles ?? EMPTY_STYLES;
}).pipe(Atom.withLabel("web-addons-styles"));

/**
 * Applies the shown environment's add-on CSS for the life of the page, toasts turn notices, and
 * lets effects navigate.
 */
export function startAddons(router: AnyRouter): () => void {
  bindAddonRouter(router);
  recordShownView(router);

  const stopRoute = router.subscribe("onResolved", () => recordShownView(router));

  const stopStyles = appAtomRegistry.subscribe(addonStylesAtom, applyAddonCss, {
    immediate: true,
  });

  const stopDesktop = startAddonDesktop(router);
  const stopNotices = startAddonNotices();

  return () => {
    stopRoute();
    stopStyles();
    stopDesktop();
    stopNotices();
    applyAddonCss([]);
  };
}
