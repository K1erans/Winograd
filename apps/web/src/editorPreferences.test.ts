import {
  AuthOrchestrationOperateScope,
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentAuthorizationError,
  EnvironmentId,
  type CustomOpenProfile,
  type DesktopLocalLauncherBridge,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { assert, beforeEach, expect, it, vi } from "vite-plus/test";

import type { RemoteOpenResolution } from "./remoteOpen";

const state = vi.hoisted(() => {
  const customOpenProfiles: CustomOpenProfile[] = [];

  return {
    allowed: new Set<string>(),
    // SAFETY: widens the literal so tests can switch remote open modes.
    remoteOpen: { state: { mode: "local-exec" }, isResolved: true } as RemoteOpenResolution,
    remoteCapableEditors: ["vscode"] as const,
    customOpenProfiles,
    run: vi.fn(),
    openRemoteUrl: vi.fn(),
    getPreference: vi.fn(),
    setPreference: vi.fn(),
  };
});

vi.mock("./hooks/useSettings", () => ({
  getClientSettings: () => ({
    ...DEFAULT_CLIENT_SETTINGS,
    customOpenProfiles: state.customOpenProfiles,
  }),
}));

vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useCallback: <T>(callback: T) => callback,
}));

vi.mock("./state/shell", () => ({ shellEnvironment: { openInEditor: "openInEditor" } }));

vi.mock("./state/use-atom-command", () => ({ useAtomCommand: () => state.run }));

vi.mock("./state/session", () => ({
  readEnvironmentScope: (environmentId: string, scope: string) =>
    scope === AuthOrchestrationOperateScope && state.allowed.has(environmentId),
  useEnvironmentScope: () => true,
}));

vi.mock("./remoteOpen", () => ({
  readRemoteOpenResolution: () => state.remoteOpen,
  readRemoteCapableEditors: () => state.remoteCapableEditors,
  readDesktopLocalEditors: () => [],
  openRemoteEditorUrl: state.openRemoteUrl,
}));

vi.mock("./hooks/useLocalStorage", () => ({
  getLocalStorageItem: state.getPreference,
  setLocalStorageItem: state.setPreference,
  useLocalStorage: vi.fn(),
}));

import { useOpenInPreferredEditor } from "./editorPreferences";
import { Predicate } from "effect";

const primary = EnvironmentId.make("primary");
const secondary = EnvironmentId.make("secondary");

beforeEach(() => {
  state.allowed.clear();
  state.remoteOpen = { state: { mode: "local-exec" }, isResolved: true };
  state.customOpenProfiles = [];
  state.run.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.openRemoteUrl.mockReset().mockResolvedValue(true);
  state.getPreference.mockReset().mockReturnValue(null);
  state.setPreference.mockReset();
});

it("does not use another environment's grant or change preferences when denied", async () => {
  state.allowed.add(primary);
  const open = useOpenInPreferredEditor(secondary, ["vscode"]);
  const result = await open("/work/readme.md");
  assert(Predicate.isTagged(result, "Failure"));
  const error = Cause.squash(result.cause);
  expect(error).toBeInstanceOf(EnvironmentAuthorizationError);
  expect(error).toMatchObject({ requiredScope: AuthOrchestrationOperateScope });
  expect(state.run).not.toHaveBeenCalled();
  expect(state.getPreference).not.toHaveBeenCalled();
  expect(state.setPreference).not.toHaveBeenCalled();
});

it("checks revocation and regrant when a retained editor callback is invoked", async () => {
  state.allowed.add(secondary);
  const open = useOpenInPreferredEditor(secondary, ["vscode"]);
  state.allowed.delete(secondary);
  expect((await open("/work/readme.md:5"))._tag).toBe("Failure");
  expect(state.run).not.toHaveBeenCalled();

  state.allowed.add(secondary);
  const reopened = await open("/work/readme.md:5");
  assert(AsyncResult.isSuccess(reopened));
  expect(reopened.value).toBe("vscode");
  expect(state.run).toHaveBeenCalledExactlyOnceWith({
    environmentId: secondary,
    input: { cwd: "/work/readme.md:5", editor: "vscode" },
  });
  expect(state.setPreference).toHaveBeenCalledTimes(1);
});

it.each(["read", "write"] as const)(
  "opens an available editor when its preference %s fails",
  async (operation) => {
    state.allowed.add(secondary);
    const preference = operation === "read" ? state.getPreference : state.setPreference;
    preference.mockImplementationOnce(() => {
      throw new Error("Preference storage unavailable");
    });
    using _warnings = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const open = useOpenInPreferredEditor(secondary, ["vscode"]);
    const opened = await open("/work/readme.md:5");
    assert(AsyncResult.isSuccess(opened));
    expect(opened.value).toBe("vscode");
    expect(state.run).toHaveBeenCalledExactlyOnceWith({
      environmentId: secondary,
      input: { cwd: "/work/readme.md:5", editor: "vscode" },
    });
  },
);

it.each([
  ["file:///work/read%20me.md", "/work/read me.md", {}],
  [
    "file://foreign/share/read%20me.md:12#L5",
    String.raw`\\foreign\share\read me.md:12`,
    { line: 5 },
  ],
  ["file:///work/report.txt:12", "/work/report.txt:12", {}],
  ["file:///work/report.txt:12#L5C3", "/work/report.txt:12", { line: 5, column: 3 }],
])(
  "sends a plain exact path for %s to compatible and older servers",
  async (uri, cwd, position) => {
    state.allowed.add(secondary);
    const open = useOpenInPreferredEditor(secondary, ["vscode"]);
    await open(uri);
    expect(state.run).toHaveBeenCalledExactlyOnceWith({
      environmentId: secondary,
      input: { cwd, position, editor: "vscode" },
    });
  },
);

it("routes remote SSH environments through remote editor links instead of server openInEditor", async () => {
  state.remoteOpen = {
    state: { mode: "remote-links", host: { kind: "ssh-alias", host: "box", username: "dev" } },
    isResolved: true,
  };

  const open = useOpenInPreferredEditor(secondary, []);
  const result = await open("/work/project/src/index.ts", { isFile: true });

  assert(AsyncResult.isSuccess(result));
  expect(result.value).toBe("vscode");
  expect(state.run).not.toHaveBeenCalled();
  expect(state.openRemoteUrl).toHaveBeenCalledExactlyOnceWith(
    "vscode://vscode-remote/ssh-remote+dev%40box/work/project/src/index.ts:1:1",
  );
});

it("dispatches a preferred custom profile through desktop localLauncher", async () => {
  const openProfile = vi.fn(async () => ({ ok: true as const }));

  const localLauncher: DesktopLocalLauncherBridge = {
    probeEditors: vi.fn(async () => []),
    openPath: vi.fn(async () => ({ ok: true as const })),
    openProfile,
    copyPath: vi.fn(async () => ({ ok: true as const })),
    openInTerminal: vi.fn(async () => ({ ok: true as const })),
  };

  const previousWindow = globalThis.window;

  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { desktopBridge: { localLauncher } },
  });

  try {
    state.allowed.add(secondary);
    state.customOpenProfiles = [
      { id: "emacs", name: "Emacs", command: "ghostty", args: ["-e", "emacs", "-nw", "{path}"] },
    ];
    state.getPreference.mockReturnValue("profile:emacs");

    const open = useOpenInPreferredEditor(secondary, ["vscode"]);
    const result = await open("/work/project/src/index.ts", { isFile: true });

    assert(AsyncResult.isSuccess(result));
    expect(result.value).toBe("profile:emacs");
    expect(state.run).not.toHaveBeenCalled();
    expect(openProfile).toHaveBeenCalledExactlyOnceWith({
      path: "/work/project/src/index.ts",
      profileId: "emacs",
      isFile: true,
    });
  } finally {
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: previousWindow,
    });
  }
});
