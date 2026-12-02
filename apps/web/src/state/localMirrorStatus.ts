import type {
  DesktopLocalMirrorBridge,
  DesktopLocalMirrorFileStatus,
  DesktopLocalMirrorWorkspaceStatus,
} from "@t3tools/contracts";
import { useSyncExternalStore } from "react";

export interface LocalMirrorSnapshot {
  readonly mirrors: readonly DesktopLocalMirrorWorkspaceStatus[];
  readonly files: readonly DesktopLocalMirrorFileStatus[];
}

const EMPTY_SNAPSHOT: LocalMirrorSnapshot = {
  mirrors: [],
  files: [],
};

interface BridgeStore {
  snapshot: LocalMirrorSnapshot;
  listeners: Set<() => void>;
  stopMirrors: (() => void) | null;
  stopStatus: (() => void) | null;
  hydrated: boolean;
}

const storesByBridge = new WeakMap<DesktopLocalMirrorBridge, BridgeStore>();

function getBridgeStore(bridge: DesktopLocalMirrorBridge): BridgeStore {
  let store = storesByBridge.get(bridge);

  if (!store) {
    store = {
      snapshot: EMPTY_SNAPSHOT,
      listeners: new Set(),
      stopMirrors: null,
      stopStatus: null,
      hydrated: false,
    };
    storesByBridge.set(bridge, store);
  }

  return store;
}

function notifyListeners(store: BridgeStore) {
  for (const listener of store.listeners) {
    listener();
  }
}

function subscribeToBridge(bridge: DesktopLocalMirrorBridge | undefined, listener: () => void) {
  if (!bridge) return () => {};

  const store = getBridgeStore(bridge);
  store.listeners.add(listener);

  if (store.stopMirrors === null) {
    store.stopMirrors = bridge.onMirrorStateChange((mirrors) => {
      store.snapshot = { ...store.snapshot, mirrors };
      notifyListeners(store);
    });
  }

  if (store.stopStatus === null) {
    store.stopStatus = bridge.onStatusChange((files) => {
      store.snapshot = { ...store.snapshot, files };
      notifyListeners(store);
    });
  }

  if (!store.hydrated) {
    store.hydrated = true;

    void Promise.all([
      bridge.listMirrors().catch(() => store.snapshot.mirrors),
      bridge.listStatus().catch(() => store.snapshot.files),
    ]).then(([mirrors, files]) => {
      if (mirrors === store.snapshot.mirrors && files === store.snapshot.files) return;
      store.snapshot = { mirrors, files };
      notifyListeners(store);
    });
  }

  return () => {
    store.listeners.delete(listener);

    if (store.listeners.size === 0) {
      store.stopMirrors?.();
      store.stopMirrors = null;
      store.stopStatus?.();
      store.stopStatus = null;
      store.hydrated = false;
    }
  };
}

function getBridgeSnapshot(bridge: DesktopLocalMirrorBridge | undefined): LocalMirrorSnapshot {
  if (!bridge) return EMPTY_SNAPSHOT;

  return getBridgeStore(bridge).snapshot;
}

export function useLocalMirrorSnapshot(): LocalMirrorSnapshot {
  const bridge = typeof window !== "undefined" ? window.desktopBridge?.localMirror : undefined;

  return useSyncExternalStore(
    (listener) => subscribeToBridge(bridge, listener),
    () => getBridgeSnapshot(bridge),
    () => EMPTY_SNAPSHOT,
  );
}
