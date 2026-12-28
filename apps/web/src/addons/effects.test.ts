import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  AddonId,
  AddonRequestError,
  EnvironmentId,
  ThreadId,
  type AddonSnapshot,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  toastAdd: vi.fn(),
  openExternal: vi.fn(async (_url: string) => {}),
  writeText: vi.fn(async (_text: string) => true),
  runAtomCommand: vi.fn(),
}));

vi.mock("../components/ui/toast", () => ({
  toastManager: { add: mocks.toastAdd },
  stackedThreadToast: <Toast>(toast: Toast) => toast,
}));

vi.mock("../localApi", () => ({
  readLocalApi: () => ({ shell: { openExternal: mocks.openExternal } }),
}));

vi.mock("../hooks/useCopyToClipboard", () => ({ writeTextToClipboard: mocks.writeText }));

vi.mock("@t3tools/client-runtime/state/runtime", async (original) => ({
  ...(await original<typeof import("@t3tools/client-runtime/state/runtime")>()),
  runAtomCommand: mocks.runAtomCommand,
}));

vi.mock("./state", async () => {
  const { AddonId } = await import("@t3tools/contracts");
  const { Atom } = await import("effect/reactivity");
  const addonId = AddonId.make("deploy-watcher");

  const snapshot = Atom.make<AddonSnapshot | null>({
    availability: "on",
    addons: [
      {
        id: addonId,
        name: "Deploy watcher",
        file: "deploy-watcher.ts",
        state: { status: "active" },
        enabled: true,
        contributes: {
          settings: 0,
          ops: 1,
          mcpTools: 0,
          rows: 1,
          views: 3,
          commands: 0,
          desktopMenu: 0,
          schedules: 0,
          hooks: [],
          providers: 0,
          css: false,
        },
        settingsPage: "iframe",
      },
    ],
    styles: [],
    settings: [],
    rows: [],
    views: [
      { addonId, viewId: "logs", title: "Deploy logs", scope: "thread", slot: "right-panel" },
      { addonId, viewId: "board", title: "Board", scope: "global", slot: "page" },
      { addonId, viewId: ":settings", title: "Settings", scope: "global", slot: "settings" },
    ],
    commands: [],
    desktopMenu: [],
  });

  return { addonEnvironment: { snapshotAtom: () => snapshot, runAction: {} } };
});

import { selectThreadRightPanelState, useRightPanelStore } from "../rightPanelStore";
import { bindAddonRouter, runAddonAction, runAddonEffect } from "./effects";

const environmentId = EnvironmentId.make("env-1");
const threadId = ThreadId.make("thread-1");
const addonId = AddonId.make("deploy-watcher");

const navigate = vi.fn(async () => {});

const toastTitles = () => mocks.toastAdd.mock.calls.map(([toast]) => toast.title);

beforeEach(() => {
  vi.clearAllMocks();
  bindAddonRouter({ navigate });
  useRightPanelStore.setState({ byThreadKey: {}, userActionRevisionByThreadKey: {} });
});

describe("runAddonEffect", () => {
  it.each([
    "javascript:alert(1)",
    "file:///etc/passwd",
    "data:text/html,<script>1</script>",
    "//example.com/no-scheme",
    "",
    "   ",
  ])("refuses to open %j", async (url) => {
    await runAddonEffect(environmentId, addonId, { kind: "openExternal", url }, {});

    expect(mocks.openExternal).not.toHaveBeenCalled();
    expect(toastTitles()).toEqual(["Deploy watcher could not do that"]);
  });

  it.each(["https://example.com/deploys?id=1", "HTTP://EXAMPLE.COM", "  https://example.com  "])(
    "opens the web link %j",
    async (url) => {
      await runAddonEffect(environmentId, addonId, { kind: "openExternal", url }, {});

      expect(mocks.openExternal).toHaveBeenCalledWith(url);
      expect(mocks.toastAdd).not.toHaveBeenCalled();
    },
  );

  it("shows an add-on's toast in its tone, defaulting to info", async () => {
    await runAddonEffect(environmentId, addonId, { kind: "toast", message: "Deploy: ok" }, {});
    await runAddonEffect(
      environmentId,
      addonId,
      { kind: "toast", message: "Deploy: failed", tone: "error" },
      {},
    );

    expect(mocks.toastAdd.mock.calls.map(([toast]) => [toast.type, toast.title])).toEqual([
      ["info", "Deploy: ok"],
      ["error", "Deploy: failed"],
    ]);
  });

  it("copies the add-on's text", async () => {
    await runAddonEffect(environmentId, addonId, { kind: "copy", text: "thread-1" }, {});

    expect(mocks.writeText).toHaveBeenCalledWith("thread-1");
    expect(toastTitles()).toEqual(["Copied to clipboard"]);
  });

  it("opens a thread view beside the thread, titled from its descriptor", async () => {
    await runAddonEffect(
      environmentId,
      addonId,
      { kind: "openView", viewId: "logs" },
      { threadId },
    );

    const panel = selectThreadRightPanelState(
      useRightPanelStore.getState().byThreadKey,
      scopeThreadRef(environmentId, threadId),
    );

    expect(panel.surfaces).toEqual([
      expect.objectContaining({ kind: "addon-view", viewId: "logs", title: "Deploy logs" }),
    ]);
    expect(navigate).not.toHaveBeenCalled();
  });

  it("opens a global view as its page", async () => {
    await runAddonEffect(environmentId, addonId, { kind: "openView", viewId: "board" }, {});

    expect(navigate).toHaveBeenCalledWith({
      to: "/addons/$environmentId/$addonId/$viewId",
      params: { environmentId, addonId, viewId: "board" },
    });
  });

  it.each([
    ["an unknown view", "nope", { threadId }],
    ["the settings page", ":settings", { threadId }],
    ["a thread view without a thread", "logs", {}],
  ])("refuses %s", async (_case, viewId, context) => {
    await runAddonEffect(environmentId, addonId, { kind: "openView", viewId }, context);

    expect(navigate).not.toHaveBeenCalled();
    expect(useRightPanelStore.getState().byThreadKey).toEqual({});
    expect(toastTitles()).toEqual(["Deploy watcher could not do that"]);
  });
});

describe("runAddonAction", () => {
  const source = { kind: "row", threadId, rowId: "deploy", actionIndex: 0 } as const;

  it("applies the effect the action returned", async () => {
    mocks.runAtomCommand.mockResolvedValueOnce(
      AsyncResult.success({ data: null, effect: { kind: "openView", viewId: "logs" } }),
    );

    await runAddonAction(environmentId, addonId, source);

    expect(
      selectThreadRightPanelState(
        useRightPanelStore.getState().byThreadKey,
        scopeThreadRef(environmentId, threadId),
      ).surfaces,
    ).toHaveLength(1);
  });

  it("shows the host's error under the add-on's name", async () => {
    mocks.runAtomCommand.mockResolvedValueOnce(
      AsyncResult.failure(
        Cause.fail(
          new AddonRequestError({ reason: "forbidden", message: "Needs operate access." }),
        ),
      ),
    );

    await runAddonAction(environmentId, addonId, source);

    expect(mocks.toastAdd.mock.calls.map(([toast]) => [toast.title, toast.description])).toEqual([
      ["Deploy watcher could not do that", "Needs operate access."],
    ]);
  });

  it("stays quiet when a second click is folded into the first", async () => {
    mocks.runAtomCommand.mockResolvedValueOnce(AsyncResult.failure(Cause.interrupt()));

    await runAddonAction(environmentId, addonId, source);

    expect(mocks.toastAdd).not.toHaveBeenCalled();
  });
});
