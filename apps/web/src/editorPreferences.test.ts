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
import { Predicate } from "effect";
import { AsyncResult } from "effect/reactivity";
import { assert, beforeEach, expect, it, vi } from "vite-plus/test";
import type { RemoteOpenResolution } from "./remoteOpen";

const state = vi.hoisted(() => {
  const remoteOpen: RemoteOpenResolution = { state: { mode: "local-exec" }, isResolved: true };
  const customOpenProfiles: CustomOpenProfile[] = [];

  return {
    allowed: new Set<string>(),
    remoteOpen,
    customOpenProfiles,
    run: vi.fn(),
    openRemoteUrl: vi.fn(),
    getPreference: vi.fn(),
    setPreference: vi.fn(),
    safetyValve: vi.fn(),
  };
});

vi.mock("./hooks/useSettings", () => ({
  getClientSettings: () => ({
    ...DEFAULT_CLIENT_SETTINGS,
    customOpenProfiles: state.customOpenProfiles,
  }),
}));

vi.mock("react", async (o) => ({
  ...(await o<typeof import("react")>()),
  useCallback: <T>(c: T) => c,
}));

vi.mock("./state/shell", () => ({ shellEnvironment: { openInEditor: "openInEditor" } }));

vi.mock("./state/use-atom-command", () => ({ useAtomCommand: () => state.run }));

vi.mock("./state/localMirrorStatus", () => ({
  requestLocalMirrorSafetyValveDecision: state.safetyValve,
}));

vi.mock("./state/session", () => ({
  readEnvironmentScope: (id: string, scope: string) =>
    (scope === AuthOrchestrationOperateScope || scope === AuthFilesystemReadScope) &&
    state.allowed.has(id),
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
import { makeMockLocalLauncher, makeMockLocalMirror, MOCK_SAFETY_VALVE } from "./test-localMirror";

const [primary, secondary] = [EnvironmentId.make("primary"), EnvironmentId.make("secondary")];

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

it("enforces scope, handles preference errors, decodes file:// URIs, and routes SSH/profiles/H2/L2", async () => {
  state.allowed.add(primary);
  const denied = await useOpenInPreferredEditor(secondary, ["vscode"])("/work/readme.md");
  assert(Predicate.isTagged(denied, "Failure"));
  expect(Cause.squash(denied.cause)).toBeInstanceOf(EnvironmentAuthorizationError);
  expect(state.run).not.toHaveBeenCalled();

  state.allowed.add(secondary);
  const open = useOpenInPreferredEditor(secondary, ["vscode"]);
  state.allowed.delete(secondary);
  expect((await open("/work/readme.md:5"))._tag).toBe("Failure");

  state.allowed.add(secondary);
  assert(AsyncResult.isSuccess(await open("/work/readme.md:5")));
  expect(state.run).toHaveBeenCalledExactlyOnceWith({
    environmentId: secondary,
    input: { cwd: "/work/readme.md:5", editor: "vscode" },
  });

  using _warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  state.getPreference.mockImplementationOnce(() => {
    throw new Error("unavailable");
  });
  assert(AsyncResult.isSuccess(await open("/work/readme.md:5")));

  for (const [uri, cwd, position] of [
    ["file:///work/read%20me.md", "/work/read me.md", {}],
    [
      "file://foreign/share/read%20me.md:12#L5",
      String.raw`\\foreign\share\read me.md:12`,
      { line: 5 },
    ],
    ["file:///work/report.txt:12", "/work/report.txt:12", {}],
    ["file:///work/report.txt:12#L5C3", "/work/report.txt:12", { line: 5, column: 3 }],
  ] as const) {
    state.run.mockClear();
    await open(uri);
    expect(state.run).toHaveBeenCalledExactlyOnceWith({
      environmentId: secondary,
      input: { cwd, position, editor: "vscode" },
    });
  }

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
