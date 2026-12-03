import {
  AuthFilesystemReadScope,
  AuthOrchestrationOperateScope,
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentAuthorizationError,
  EnvironmentId,
  type CustomOpenProfile,
  type DesktopLocalMirrorBridge,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { assert, beforeEach, expect, it, vi } from "vite-plus/test";
import type { RemoteOpenResolution } from "./remoteOpen";

const state = vi.hoisted(() => ({
  allowed: new Set<string>(),
  // SAFETY: widens literal to RemoteOpenResolution union so tests can switch modes.
  remoteOpen: { state: { mode: "local-exec" }, isResolved: true } as RemoteOpenResolution,
  // SAFETY: initializes typed empty array for test profile overrides.
  customOpenProfiles: [] as CustomOpenProfile[],
  run: vi.fn(),
  openRemoteUrl: vi.fn(),
  getPreference: vi.fn(),
  setPreference: vi.fn(),
  safetyValve: vi.fn(),
}));

vi.mock("./hooks/useSettings", () => ({
  getClientSettings: () => ({
    ...DEFAULT_CLIENT_SETTINGS,
    customOpenProfiles: state.customOpenProfiles,
  }),
}));

vi.mock("react", async (o) => ({
  ...(await o<typeof import("react")>()),
  useCallback: <T>(callback: T) => callback,
}));

vi.mock("./state/shell", () => ({ shellEnvironment: { openInEditor: "openInEditor" } }));

vi.mock("./state/use-atom-command", () => ({ useAtomCommand: () => state.run }));

vi.mock("./state/localMirrorStatus", () => ({
  requestLocalMirrorSafetyValveDecision: state.safetyValve,
}));

vi.mock("./state/session", () => ({
  readEnvironmentScope: (environmentId: string, scope: string) =>
    (scope === AuthOrchestrationOperateScope || scope === AuthFilesystemReadScope) &&
    state.allowed.has(environmentId),
  useEnvironmentScope: () => true,
}));

vi.mock("./remoteOpen", () => ({
  readRemoteOpenResolution: () => state.remoteOpen,
  readRemoteCapableEditors: () => ["vscode"] as const,
  readDesktopLocalEditors: () => ["vscode"] as const,
  openRemoteEditorUrl: state.openRemoteUrl,
}));

vi.mock("./hooks/useLocalStorage", () => ({
  getLocalStorageItem: state.getPreference,
  setLocalStorageItem: state.setPreference,
  useLocalStorage: () => [null, vi.fn()],
}));

import { useOpenInPreferredEditor } from "./editorPreferences";
import { Predicate } from "effect";
import { makeMockLocalLauncher, makeMockLocalMirror, MOCK_SAFETY_VALVE } from "./test-localMirror";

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
  state.safetyValve.mockReset();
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

it("routes SSH, custom profiles, H2 workspaceRoot, and L2 safety-valve", async () => {
  state.allowed.add(secondary);
  state.remoteOpen = {
    state: { mode: "remote-links", host: { kind: "ssh-alias", host: "box", username: "dev" } },
    isResolved: true,
  };
  assert(
    AsyncResult.isSuccess(
      await useOpenInPreferredEditor(secondary, [])("/work/project/src/index.ts", { isFile: true }),
    ),
  );
  expect(state.openRemoteUrl).toHaveBeenCalledExactlyOnceWith(
    "vscode://vscode-remote/ssh-remote+dev%40box/work/project/src/index.ts:1:1",
  );

  const localLauncher = makeMockLocalLauncher();

  const openWorkspace = vi
    .fn<DesktopLocalMirrorBridge["openWorkspace"]>()
    .mockResolvedValueOnce({
      ok: false,
      code: "safety-valve-exceeded",
      message: "Too large",
      safetyValve: MOCK_SAFETY_VALVE,
    })
    .mockResolvedValueOnce({
      ok: true,
      localPath: "/cache/m/env/repo",
      syncedFiles: 10,
      skippedLargeFiles: 0,
      conflictCount: 0,
    });

  state.safetyValve.mockResolvedValueOnce({ action: "proceed" });
  const localMirror = makeMockLocalMirror({ openWorkspace });
  const prevWindow = globalThis.window;
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { desktopBridge: { localLauncher, localMirror } },
  });

  try {
    state.remoteOpen = {
      state: { mode: "remote-unavailable" },
      isResolved: true,
      serverSupportsLocalMirror: true,
      environmentLabel: "Prod Box",
    };
    state.customOpenProfiles = [
      { id: "emacs", name: "Emacs", command: "ghostty", args: ["-e", "emacs", "{path}"] },
    ];
    state.getPreference.mockReturnValue("profile:emacs");
    assert(
      AsyncResult.isSuccess(
        await useOpenInPreferredEditor(
          secondary,
          ["vscode"],
          "/srv/thread",
        )("/srv/outside-repo/a.ts", { isFile: true, workspaceRoot: "/srv/outside-repo" }),
      ),
    );
    expect(localMirror.materializeFile).toHaveBeenCalledWith({
      environmentId: secondary,
      environmentLabel: "Prod Box",
      workspaceRoot: "/srv/outside-repo",
      relativePath: "a.ts",
    });
    expect(localLauncher.openProfile).toHaveBeenCalledWith({
      path: "/cache/winograd/f/box-1234/repo-abcd/src/app.ts",
      profileId: "emacs",
      isFile: true,
    });

    state.getPreference.mockReturnValue("vscode");
    assert(
      AsyncResult.isSuccess(
        await useOpenInPreferredEditor(secondary, ["vscode"], "/srv/repo")("/srv/repo"),
      ),
    );
    expect(state.safetyValve).toHaveBeenCalledWith(
      expect.objectContaining({ environmentLabel: "Prod Box" }),
    );
    expect(localLauncher.openPath).toHaveBeenCalledWith({
      path: "/cache/m/env/repo",
      editor: "vscode",
    });
  } finally {
    Object.defineProperty(globalThis, "window", { configurable: true, value: prevWindow });
  }
});
