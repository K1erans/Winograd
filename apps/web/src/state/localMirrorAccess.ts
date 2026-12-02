import type { EnvironmentId } from "@t3tools/contracts";
import {
  createLocalMirrorAccessReader,
  createLocalMirrorRouteWatcher,
} from "@t3tools/client-runtime/state/localMirrorAccess";

import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentSession } from "./session";

const readLocalMirrorAccess = createLocalMirrorAccessReader({
  runtime: connectionAtomRuntime,
  registry: appAtomRegistry,
  preparedConnectionAtom: environmentSession.preparedConnectionValueAtom,
  sessionStateAtom: environmentSession.sessionStateAtom,
});

/**
 * Subscribes the renderer to Desktop Local Mirror access-ticket requests and pushes
 * LAN <-> Tailscale <-> T3 Connect route & scope updates for active mirrored environments.
 */
export function startDesktopLocalMirrorHost(): () => void {
  const localMirror = window.desktopBridge?.localMirror;

  if (!localMirror) return () => {};

  const routeWatcher = createLocalMirrorRouteWatcher({
    registry: appAtomRegistry,
    preparedConnectionAtom: environmentSession.preparedConnectionValueAtom,
    sessionStateAtom: environmentSession.sessionStateAtom,
    onRouteChange: (update) => {
      void localMirror.notifyRouteChange?.(update).catch(() => undefined);
    },
  });

  let activeMirrorEnvs = new Set<EnvironmentId>();
  let activeFileEnvs = new Set<EnvironmentId>();

  const syncWatched = () => {
    const combined = new Set<EnvironmentId>([...activeMirrorEnvs, ...activeFileEnvs]);
    routeWatcher.syncWatchedEnvironments(combined);
  };

  const stopAccess = localMirror.onAccessRequest((request) => {
    routeWatcher.watchEnvironment(request.environmentId);
    void readLocalMirrorAccess(request).then((access) =>
      localMirror.resolveAccess({ requestId: request.requestId, access }),
    );
  });

  const stopMirrors = localMirror.onMirrorStateChange((mirrors) => {
    activeMirrorEnvs = new Set(mirrors.map((mirror) => mirror.environmentId));
    syncWatched();
  });

  const stopStatus = localMirror.onStatusChange((statuses) => {
    activeFileEnvs = new Set(statuses.map((status) => status.environmentId));
    syncWatched();
  });

  // Purge cached Local Mirrors whenever a remote Environment disappears from the catalog
  // (backend removed, cloud unlink, or T3 Connect sign-out).
  let previousCatalogEnvIds: Set<EnvironmentId> | null = null;

  const stopCatalog = appAtomRegistry.subscribe(
    environmentCatalog.catalogValueAtom,
    (catalog) => {
      const currentEnvIds = new Set<EnvironmentId>(catalog.entries.keys());

      if (previousCatalogEnvIds !== null) {
        for (const removedEnvId of previousCatalogEnvIds) {
          if (!currentEnvIds.has(removedEnvId)) {
            void localMirror
              .purgeEnvironment?.({ environmentId: removedEnvId, reason: "unlinked" })
              .catch(() => undefined);
          }
        }
      }

      previousCatalogEnvIds = currentEnvIds;
    },
    { immediate: true },
  );

  return () => {
    stopAccess();
    stopMirrors();
    stopStatus();
    stopCatalog();
    routeWatcher.dispose();
  };
}
