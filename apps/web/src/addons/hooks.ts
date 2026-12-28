import { useAtomValue } from "@effect/atom-react";
import type { AddonViewTarget } from "@t3tools/client-runtime/addons";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";

import { useAtomCommand } from "../state/use-atom-command";
import { addonEnvironment } from "./state";

/** Null while unknown; an off snapshot (no subscription) when the server's Labs switch is off. */
export function useAddonSnapshot(environmentId: EnvironmentId) {
  return useAtomValue(addonEnvironment.snapshotAtom(environmentId));
}

/** Subscribes while mounted, and only when an add-on is running; null until there is data. */
export function useAddonThreadProjection(environmentId: EnvironmentId, threadId: ThreadId) {
  return useAtomValue(addonEnvironment.threadProjectionAtom(environmentId, threadId));
}

/** The view's html and props as an AsyncResult; subscribes while mounted. */
export function useAddonView(target: AddonViewTarget) {
  return useAtomValue(addonEnvironment.viewAtom(target));
}

/** Whether `write` ops and actions may run here; read ones need only the read scope. */
export function useAddonWriteAccess(environmentId: EnvironmentId) {
  return useAtomValue(addonEnvironment.writeAccessAtom(environmentId));
}

/** Whether this client may install, update, remove, enable or disable add-ons. */
export function useCanManageAddons(environmentId: EnvironmentId) {
  return useAtomValue(addonEnvironment.install.permissionAtom(environmentId));
}

export function useCanEditAddonSettings(environmentId: EnvironmentId) {
  return useAtomValue(addonEnvironment.setSettings.permissionAtom(environmentId));
}

export function useCallAddonOp() {
  return useAtomCommand(addonEnvironment.callOp, { label: "add-on op", reportFailure: false });
}

export function useInstallAddon() {
  return useAtomCommand(addonEnvironment.install, "add-on install");
}

export function useUpdateAddon() {
  return useAtomCommand(addonEnvironment.update, "add-on update");
}

export function useRemoveAddon() {
  return useAtomCommand(addonEnvironment.remove, "add-on remove");
}

export function useSetAddonEnabled() {
  return useAtomCommand(addonEnvironment.setEnabled, "add-on enable");
}

export function useSetAddonSettings() {
  return useAtomCommand(addonEnvironment.setSettings, "add-on settings");
}

export function useAddonSource() {
  return useAtomCommand(addonEnvironment.getSource, "add-on source");
}

export function useAddonLogs() {
  return useAtomCommand(addonEnvironment.getLogs, "add-on logs");
}
