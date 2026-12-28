import { createAddonEnvironmentAtoms } from "@t3tools/client-runtime/addons";
import type { AddonDesktopRequest, EnvironmentId } from "@t3tools/contracts";

import { connectionAtomRuntime } from "../connection/runtime";
import { isElectron } from "../env";
import { serverEnvironment } from "../state/server";

type AddonDesktopRequestListener = (
  environmentId: EnvironmentId,
  request: AddonDesktopRequest,
) => void;

const desktopRequestListeners = new Set<AddonDesktopRequestListener>();

/** Hears each `ctx.desktop` request an environment sends this desktop client; returns the unsubscribe. */
export function onAddonDesktopRequest(listener: AddonDesktopRequestListener): () => void {
  desktopRequestListeners.add(listener);

  return () => desktopRequestListeners.delete(listener);
}

export const addonEnvironment = createAddonEnvironmentAtoms(connectionAtomRuntime, {
  configValueAtom: serverEnvironment.configValueAtom,
  desktop: isElectron,
  onDesktopRequest: (environmentId, request) => {
    for (const listener of desktopRequestListeners) listener(environmentId, request);
  },
});
