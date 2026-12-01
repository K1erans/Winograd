import {
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  type CustomOpenProfile,
  type DesktopLocalLauncherBridge,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { resolveFileContextMenuAbsolutePath, useFileContextMenu } from "./fileContextMenu";
import type { RemoteOpenResolution } from "./remoteOpen";

const state = vi.hoisted(() => {
  const remoteOpen: RemoteOpenResolution = { state: { mode: "local-exec" }, isResolved: true };
  const customOpenProfiles: CustomOpenProfile[] = [];

  return {
    remoteOpen,
    customOpenProfiles,
    openInEditor: vi.fn(async () =>
      (await import("effect/reactivity")).AsyncResult.success(undefined),
    ),
    openRemoteEditorUrl: vi.fn(async (_url: string) => true),
  };
});

vi.mock("./hooks/useSettings", () => ({
  useClientSettings: <T>(selector: (settings: typeof DEFAULT_CLIENT_SETTINGS) => T) =>
    selector({
      ...DEFAULT_CLIENT_SETTINGS,
      customOpenProfiles: state.customOpenProfiles,
    }),
}));

vi.mock("@effect/atom-react", () => ({
  useAtomValue: () => ({
    availableEditors: ["cursor", "file-manager"],
    shellRevealInFileManager: true,
    shellRevealInFileManagerKind: "xdg-open",
    environment: { platform: { os: "linux" } },
  }),
}));

vi.mock("gt-react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("gt-react")>()),
  useMessages: () => (text: string) => text,
}));

vi.mock(import("./state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: () => true,
  useEnvironmentScope: () => true,
}));

vi.mock("./editorMenuIcons", () => ({ useEditorMenuIcons: () => new Map() }));

vi.mock("./state/use-atom-command", () => ({ useAtomCommand: () => state.openInEditor }));

vi.mock(import("./remoteOpen"), async (original) => ({
  ...(await original()),
  useRemoteOpenResolution: () => state.remoteOpen,
  useRemoteCapableEditors: () => ["vscode"],
  useDesktopLocalEditors: () => [],
  openRemoteEditorUrl: state.openRemoteEditorUrl,
}));

const BASE_TARGET = {
  environmentId: EnvironmentId.make("environment-local"),
  filePath: "src/index.ts",
  workspaceRoot: "/workspace/project",
};

describe("resolveFileContextMenuAbsolutePath", () => {
  it("strips the repository prefix when the repo root is nested in the workspace", () => {
    expect(
      resolveFileContextMenuAbsolutePath({
        ...BASE_TARGET,
        workspaceRoot: "/workspace/project/packages/app",
        repositoryRoot: "/workspace/project",
        filePath: "packages/app/src/index.ts",
      }),
    ).toBe("/workspace/project/packages/app/src/index.ts");
  });

  it("returns null for paths outside the workspace when a repository root is set", () => {
    expect(
      resolveFileContextMenuAbsolutePath({
        ...BASE_TARGET,
        workspaceRoot: "/workspace/project/packages/app",
        repositoryRoot: "/workspace/project",
        filePath: "other/src/index.ts",
      }),
    ).toBeNull();
  });

  it("rejects absolute paths without a workspace root, matching diff path resolution", () => {
    expect(
      resolveFileContextMenuAbsolutePath({
        ...BASE_TARGET,
        workspaceRoot: undefined,
        filePath: "/absolute/src/index.ts",
      }),
    ).toBeNull();
  });
});

describe("useFileContextMenu", () => {
  it.each<[string, RemoteOpenResolution]>([
    ["remote-unavailable", { state: { mode: "remote-unavailable" }, isResolved: true }],
    ["unresolved", { state: { mode: "local-exec" }, isResolved: false }],
  ])("offers no open actions when remote open is %s", async (_mode, resolution) => {
    state.remoteOpen = resolution;
    state.openInEditor.mockClear();
    const menu = useFileContextMenu(BASE_TARGET.environmentId);

    expect(menu.buildItems(BASE_TARGET)).toEqual([]);
    await menu.activate("open", BASE_TARGET);
    await menu.activate("editor:vscode", BASE_TARGET);
    expect(state.openInEditor).not.toHaveBeenCalled();
  });

  it("opens files over SSH remote links instead of on the server host", async () => {
    state.remoteOpen = {
      state: { mode: "remote-links", host: { kind: "ssh-alias", host: "box", username: "me" } },
      isResolved: true,
    };
    state.openInEditor.mockClear();
    state.openRemoteEditorUrl.mockClear();
    const menu = useFileContextMenu(BASE_TARGET.environmentId);

    expect(menu.buildItems(BASE_TARGET)).toEqual([
      {
        id: "open-with",
        label: "Open with",
        children: [{ id: "editor:vscode", label: "VS Code" }],
      },
    ]);
    await menu.activate("open", BASE_TARGET);
    await menu.activate("editor:vscode", BASE_TARGET);
    await menu.activate("editor:vscode", { ...BASE_TARGET, filePath: "src", isDirectory: true });
    expect(state.openInEditor).not.toHaveBeenCalled();
    expect(state.openRemoteEditorUrl.mock.calls).toEqual([
      ["vscode://vscode-remote/ssh-remote+me%40box/workspace/project/src/index.ts:1:1"],
      ["vscode://vscode-remote/ssh-remote+me%40box/workspace/project/src?windowId=_blank"],
    ]);
  });

  it("opens files on the server host when remote open is local-exec", async () => {
    state.remoteOpen = { state: { mode: "local-exec" }, isResolved: true };
    state.openInEditor.mockClear();
    const menu = useFileContextMenu(BASE_TARGET.environmentId);

    expect(menu.buildItems(BASE_TARGET).map((item) => item.id)).toEqual([
      "open",
      "reveal-in-folder",
      "open-with",
    ]);
    await menu.activate("open", BASE_TARGET);
    expect(state.openInEditor).toHaveBeenCalledWith({
      environmentId: BASE_TARGET.environmentId,
      input: { cwd: "/workspace/project/src/index.ts", editor: "file-manager" },
    });
  });

  it("includes configured custom profiles in Open with for local-exec and desktop-local targets and dispatches via localLauncher", async () => {
    const openProfile = vi.fn(async () => ({ ok: true as const }));

    const localLauncher: DesktopLocalLauncherBridge = {
      probeEditors: vi.fn(async () => ["vscode", "file-manager"] as const),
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
      state.customOpenProfiles = [
        {
          id: "emacs",
          name: "Emacs",
          command: "ghostty",
          args: ["-e", "emacs", "-nw", "{path}"],
        },
      ];
      state.remoteOpen = { state: { mode: "local-exec" }, isResolved: true };
      state.openInEditor.mockClear();

      const localMenu = useFileContextMenu(BASE_TARGET.environmentId);
      const localItems = localMenu.buildItems(BASE_TARGET);
      const openWith = localItems.find((item) => item.id === "open-with");
      expect(openWith?.children).toEqual([
        { id: "editor:cursor", label: "Cursor" },
        { id: "profile:emacs", label: "Emacs", icon: "terminal", separatorBefore: true },
      ]);

      await localMenu.activate("profile:emacs", BASE_TARGET);
      expect(openProfile).toHaveBeenCalledWith({
        path: "/workspace/project/src/index.ts",
        profileId: "emacs",
        isFile: true,
      });
      expect(state.openInEditor).not.toHaveBeenCalled();

      // Local Mirror / On-Demand Local File via explicit desktop-local transport
      state.remoteOpen = { state: { mode: "remote-unavailable" }, isResolved: true };
      openProfile.mockClear();

      const mirrorMenu = useFileContextMenu(BASE_TARGET.environmentId, {
        transport: "desktop-local",
        desktopLocalEditors: [],
      });

      expect(mirrorMenu.buildItems(BASE_TARGET)).toEqual([
        {
          id: "open-with",
          label: "Open with",
          children: [{ id: "profile:emacs", label: "Emacs", icon: "terminal" }],
        },
      ]);

      await mirrorMenu.activate("profile:emacs", {
        ...BASE_TARGET,
        filePath: "src",
        isDirectory: true,
      });
      expect(openProfile).toHaveBeenCalledWith({
        path: "/workspace/project/src",
        profileId: "emacs",
        isFile: false,
      });

      // Remote SSH without a local mirror must not offer local custom profiles.
      state.remoteOpen = {
        state: { mode: "remote-links", host: { kind: "ssh-alias", host: "box", username: "me" } },
        isResolved: true,
      };
      const sshMenu = useFileContextMenu(BASE_TARGET.environmentId);
      const sshOpenWith = sshMenu.buildItems(BASE_TARGET).find((item) => item.id === "open-with");
      expect(sshOpenWith?.children).toEqual([{ id: "editor:vscode", label: "VS Code" }]);
    } finally {
      state.customOpenProfiles = [];
      Object.defineProperty(globalThis, "window", {
        configurable: true,
        value: previousWindow,
      });
    }
  });
});
