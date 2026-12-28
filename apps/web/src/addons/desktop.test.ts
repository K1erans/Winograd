import {
  AddonId,
  EnvironmentId,
  ThreadId,
  type AddonCatalogEntry,
  type AddonSnapshot,
} from "@t3tools/contracts";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  toastAdd: vi.fn(),
  setBadge: vi.fn(),
  runAddonEffect: vi.fn(async () => {}),
  mode: { value: "notifications" },
  snapshotListeners: new Map<string, (snapshot: AddonSnapshot | null) => void>(),
}));

vi.mock("../components/ui/toast", () => ({ toastManager: { add: mocks.toastAdd } }));

vi.mock("../hooks/useSettings", () => ({
  getClientSettings: () => ({ notificationMode: mocks.mode.value }),
}));

vi.mock("../threadNotifications", () => ({
  hasDesktopNotifications: (mode: string) =>
    mode === "notifications" || mode === "notifications-and-sound",
  setAddonNotificationBadge: mocks.setBadge,
  threadNotificationTag: (environmentId: string, threadId: string) =>
    `${environmentId}:${threadId}`,
}));

vi.mock("./effects", () => ({
  runAddonAction: vi.fn(),
  runAddonEffect: mocks.runAddonEffect,
}));

vi.mock("./state", () => ({
  addonEnvironment: { snapshotAtom: (environmentId: string) => environmentId },
  onAddonDesktopRequest: () => () => {},
}));

vi.mock("../state/primaryEnvironment", () => ({ localEnvironmentIdAtom: {} }));

vi.mock("../rpc/atomRegistry", () => ({
  appAtomRegistry: {
    subscribe: (
      atom: string,
      listener: (value: AddonSnapshot | null | ReadonlyArray<never>) => void,
      options?: { immediate?: boolean },
    ) => {
      // The menu atom is the one subscribed with immediate; it starts empty here.
      if (options?.immediate === true) {
        listener([]);

        return () => {};
      }

      mocks.snapshotListeners.set(atom, listener);

      return () => mocks.snapshotListeners.delete(atom);
    },
    get: () => ({ environmentId: null, threadId: null }),
    set: () => {},
  },
}));

import { handleAddonDesktopRequest, startAddonDesktop } from "./desktop";

const environmentId = EnvironmentId.make("env-1");
const addonId = AddonId.make("deploys");
const threadId = ThreadId.make("thread-1");

const navigate = vi.fn(async () => {});
const router = { navigate };
const revealWindow = vi.fn(async () => {});
const notifications: Array<{ title: string; options: NotificationOptions }> = [];

class FakeNotification {
  static permission = "granted";
  readonly listeners = new Map<string, () => void>();
  constructor(
    readonly title: string,
    readonly options: NotificationOptions,
  ) {
    notifications.push({ title, options });
    lastNotification = this;
  }
  addEventListener(type: string, listener: () => void) {
    this.listeners.set(type, listener);
  }
  close() {}
}

let lastNotification: FakeNotification | undefined;
let focused = false;

beforeEach(() => {
  for (const id of ["deploys", "notes"]) {
    handleAddonDesktopRequest(router, environmentId, {
      kind: "setTrayBadge",
      addonId: AddonId.make(id),
      count: null,
    });
  }

  vi.clearAllMocks();
  notifications.length = 0;
  lastNotification = undefined;
  focused = false;
  mocks.mode.value = "notifications";
  FakeNotification.permission = "granted";
  vi.stubGlobal("Notification", FakeNotification);
  vi.stubGlobal("window", { focus: vi.fn(), desktopBridge: { revealWindow } });
  vi.stubGlobal("document", {
    get visibilityState() {
      return focused ? "visible" : "hidden";
    },
    hasFocus: () => focused,
  });
});

describe("notify", () => {
  it("shows a native notification when the app is in the background, and a click opens the thread", () => {
    handleAddonDesktopRequest(router, environmentId, {
      kind: "notify",
      addonId,
      title: "Deploy failed",
      body: "main is red",
      threadId,
    });

    expect(notifications).toEqual([
      {
        title: "Deploy failed",
        options: { body: "main is red", tag: "env-1:thread-1", silent: true },
      },
    ]);

    lastNotification?.listeners.get("click")?.();
    expect(revealWindow).toHaveBeenCalledOnce();
    expect(navigate).toHaveBeenCalledWith({
      to: "/$environmentId/$threadId",
      params: { environmentId, threadId },
    });
  });

  it("uses a per-add-on tag and omits the body when there is none", () => {
    handleAddonDesktopRequest(router, environmentId, { kind: "notify", addonId, title: "Hi" });

    expect(notifications[0]?.options).toEqual({ tag: "addon-deploys", silent: true });
    lastNotification?.listeners.get("click")?.();
    expect(navigate).not.toHaveBeenCalled();
  });

  it("shows a toast instead while the app is focused", () => {
    focused = true;
    handleAddonDesktopRequest(router, environmentId, {
      kind: "notify",
      addonId,
      title: "Done",
      threadId,
    });

    expect(notifications).toEqual([]);
    expect(mocks.toastAdd).toHaveBeenCalledOnce();
    expect(mocks.toastAdd.mock.calls[0]?.[0]).toMatchObject({ type: "info", title: "Done" });
    expect(mocks.toastAdd.mock.calls[0]?.[0].actionProps).toBeDefined();
  });

  it("stays quiet when notifications are off or not permitted", () => {
    mocks.mode.value = "off";
    handleAddonDesktopRequest(router, environmentId, { kind: "notify", addonId, title: "x" });
    mocks.mode.value = "notifications";
    FakeNotification.permission = "denied";
    handleAddonDesktopRequest(router, environmentId, { kind: "notify", addonId, title: "x" });

    expect(notifications).toEqual([]);
    expect(mocks.toastAdd).not.toHaveBeenCalled();
  });
});

describe("setTrayBadge", () => {
  it("sums add-on counts and clears one with null", () => {
    const other = AddonId.make("notes");

    handleAddonDesktopRequest(router, environmentId, { kind: "setTrayBadge", addonId, count: 3 });
    handleAddonDesktopRequest(router, environmentId, {
      kind: "setTrayBadge",
      addonId: other,
      count: 2,
    });
    handleAddonDesktopRequest(router, environmentId, {
      kind: "setTrayBadge",
      addonId,
      count: null,
    });

    expect(mocks.setBadge.mock.calls.map(([count]) => count)).toEqual([3, 5, 2]);
  });

  it("treats zero, negative and non-finite counts as cleared, and bounds huge ones", () => {
    for (const count of [0, -4, Number.NaN, Number.POSITIVE_INFINITY]) {
      handleAddonDesktopRequest(router, environmentId, { kind: "setTrayBadge", addonId, count });
    }

    handleAddonDesktopRequest(router, environmentId, {
      kind: "setTrayBadge",
      addonId,
      count: 10_000_000,
    });

    expect(mocks.setBadge.mock.calls.map(([count]) => count)).toEqual([0, 0, 0, 0, 99_999]);
  });

  it("clears an add-on's badge once its environment stops running it", () => {
    const other = AddonId.make("notes");

    const entry = (id: string, overrides: Partial<AddonCatalogEntry> = {}) =>
      // SAFETY: the badge cleanup reads only id, enabled and state.
      ({ id, enabled: true, state: { status: "active" }, ...overrides }) as AddonCatalogEntry;

    const snapshot = (addons: AddonCatalogEntry[]): AddonSnapshot => ({
      availability: "on",
      addons,
      styles: [],
      settings: [],
      rows: [],
      views: [],
      commands: [],
      desktopMenu: [],
    });

    handleAddonDesktopRequest(router, environmentId, { kind: "setTrayBadge", addonId, count: 3 });
    handleAddonDesktopRequest(router, environmentId, {
      kind: "setTrayBadge",
      addonId: other,
      count: 2,
    });

    const emit = (value: AddonSnapshot | null) =>
      mocks.snapshotListeners.get(environmentId)?.(value);

    emit(null);
    emit(snapshot([entry("deploys"), entry("notes")]));
    emit(snapshot([entry("deploys", { enabled: false }), entry("notes")]));
    emit(snapshot([]));

    expect(mocks.setBadge.mock.calls.map(([count]) => count)).toEqual([3, 5, 2, 0]);
    expect(mocks.snapshotListeners.size).toBe(0);
  });
});

describe("openWindow", () => {
  it("only reveals the window with no target", async () => {
    handleAddonDesktopRequest(router, environmentId, { kind: "openWindow", addonId });
    await vi.waitFor(() => expect(revealWindow).toHaveBeenCalledOnce());

    expect(navigate).not.toHaveBeenCalled();
    expect(mocks.runAddonEffect).not.toHaveBeenCalled();
  });

  it("opens the thread, then its view", async () => {
    handleAddonDesktopRequest(router, environmentId, {
      kind: "openWindow",
      addonId,
      threadId,
      viewId: "logs",
    });
    await vi.waitFor(() => expect(mocks.runAddonEffect).toHaveBeenCalledOnce());

    expect(navigate).toHaveBeenCalledOnce();
    expect(mocks.runAddonEffect).toHaveBeenCalledWith(
      environmentId,
      addonId,
      { kind: "openView", viewId: "logs" },
      { threadId },
    );
  });

  it("opens a global view without a thread", async () => {
    handleAddonDesktopRequest(router, environmentId, {
      kind: "openWindow",
      addonId,
      viewId: "board",
    });
    await vi.waitFor(() => expect(mocks.runAddonEffect).toHaveBeenCalledOnce());

    expect(navigate).not.toHaveBeenCalled();
    expect(mocks.runAddonEffect).toHaveBeenCalledWith(
      environmentId,
      addonId,
      { kind: "openView", viewId: "board" },
      {},
    );
  });
});

describe("startAddonDesktop", () => {
  it("replaces the shell's menu after a reload even when there is nothing to show", () => {
    const setAddonMenu = vi.fn(async () => {});

    vi.stubGlobal("window", {
      focus: vi.fn(),
      desktopBridge: { revealWindow, setAddonMenu, onAddonMenuItem: () => () => {} },
    });

    const stop = startAddonDesktop(router);

    expect(setAddonMenu.mock.calls).toEqual([[[]]]);
    stop();
  });
});
