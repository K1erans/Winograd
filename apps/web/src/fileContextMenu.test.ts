import { DEFAULT_CLIENT_SETTINGS, EnvironmentId, type CustomOpenProfile } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { resolveFileContextMenuAbsolutePath, useFileContextMenu } from "./fileContextMenu";
import type { RemoteOpenResolution } from "./remoteOpen";
import { makeMockLocalLauncher } from "./test-localMirror";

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
  useClientSettings: <T>(s: (settings: typeof DEFAULT_CLIENT_SETTINGS) => T) =>
    s({ ...DEFAULT_CLIENT_SETTINGS, customOpenProfiles: state.customOpenProfiles }),
}));

vi.mock("@effect/atom-react", () => ({
  useAtomValue: () => ({
    availableEditors: ["cursor", "file-manager"],
    shellRevealInFileManager: true,
    shellRevealInFileManagerKind: "xdg-open",
    environment: { platform: { os: "linux" } },
  }),
}));

vi.mock("gt-react", async (orig) => ({
  ...(await orig<typeof import("gt-react")>()),
  useMessages: () => (t: string) => t,
}));

vi.mock(import("./state/session"), async (orig) => ({
  ...(await orig()),
  readEnvironmentScope: () => true,
  useEnvironmentScope: () => true,
}));

vi.mock("./editorMenuIcons", () => ({ useEditorMenuIcons: () => new Map() }));

vi.mock("./state/use-atom-command", () => ({ useAtomCommand: () => state.openInEditor }));

vi.mock(import("./remoteOpen"), async (orig) => ({
  ...(await orig()),
  useRemoteOpenResolution: () => state.remoteOpen,
  useRemoteCapableEditors: () => ["vscode"],
  useDesktopLocalEditors: () => [],
  openRemoteEditorUrl: state.openRemoteEditorUrl,
}));

const BASE = {
  environmentId: EnvironmentId.make("environment-local"),
  filePath: "src/index.ts",
  workspaceRoot: "/workspace/project",
};

describe("fileContextMenu", () => {
  it("resolves workspace paths and gates items across local-exec, SSH, unavailable, and desktop-local custom profiles", async () => {
    expect(
      resolveFileContextMenuAbsolutePath({
        ...BASE,
        workspaceRoot: "/workspace/project/packages/app",
        repositoryRoot: "/workspace/project",
        filePath: "packages/app/src/index.ts",
      }),
    ).toBe("/workspace/project/packages/app/src/index.ts");
    expect(
      resolveFileContextMenuAbsolutePath({
        ...BASE,
        workspaceRoot: "/workspace/project/packages/app",
        repositoryRoot: "/workspace/project",
        filePath: "other/src/index.ts",
      }),
    ).toBeNull();
    expect(
      resolveFileContextMenuAbsolutePath({
        ...BASE,
        workspaceRoot: undefined,
        filePath: "/absolute/src/index.ts",
      }),
    ).toBeNull();

    for (const resolution of [
      { state: { mode: "remote-unavailable" }, isResolved: true },
      { state: { mode: "local-exec" }, isResolved: false },
    ] satisfies RemoteOpenResolution[]) {
      state.remoteOpen = resolution;
      state.openInEditor.mockClear();
      const menu = useFileContextMenu(BASE.environmentId);
      expect(menu.buildItems(BASE)).toEqual([]);
      await menu.activate("open", BASE);
      expect(state.openInEditor).not.toHaveBeenCalled();
    }

    state.remoteOpen = {
      state: { mode: "remote-links", host: { kind: "ssh-alias", host: "box", username: "me" } },
      isResolved: true,
    };
    state.openRemoteEditorUrl.mockClear();
    const sshMenu = useFileContextMenu(BASE.environmentId);
    expect(sshMenu.buildItems(BASE)).toEqual([
      {
        id: "open-with",
        label: "Open with",
        children: [{ id: "editor:vscode", label: "VS Code" }],
      },
    ]);
    await sshMenu.activate("editor:vscode", BASE);
    await sshMenu.activate("editor:vscode", { ...BASE, filePath: "src", isDirectory: true });
    expect(state.openRemoteEditorUrl.mock.calls).toEqual([
      ["vscode://vscode-remote/ssh-remote+me%40box/workspace/project/src/index.ts:1:1"],
      ["vscode://vscode-remote/ssh-remote+me%40box/workspace/project/src?windowId=_blank"],
    ]);

    const localLauncher = makeMockLocalLauncher();
    const openProfile = vi.mocked(localLauncher.openProfile);

    const prev = globalThis.window;
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: { desktopBridge: { localLauncher } },
    });

    try {
      state.customOpenProfiles = [
        { id: "emacs", name: "Emacs", command: "ghostty", args: ["-e", "emacs", "-nw", "{path}"] },
      ];
      state.remoteOpen = { state: { mode: "local-exec" }, isResolved: true };
      state.openInEditor.mockClear();
      const localMenu = useFileContextMenu(BASE.environmentId);
      expect(localMenu.buildItems(BASE).find((i) => i.id === "open-with")?.children).toEqual([
        { id: "editor:cursor", label: "Cursor" },
        { id: "profile:emacs", label: "Emacs", icon: "terminal", separatorBefore: true },
      ]);
      await localMenu.activate("open", BASE);
      expect(state.openInEditor).toHaveBeenCalledWith({
        environmentId: BASE.environmentId,
        input: { cwd: "/workspace/project/src/index.ts", editor: "file-manager" },
      });
      await localMenu.activate("profile:emacs", BASE);
      expect(openProfile).toHaveBeenCalledWith({
        path: "/workspace/project/src/index.ts",
        profileId: "emacs",
        isFile: true,
      });

      state.remoteOpen = { state: { mode: "remote-unavailable" }, isResolved: true };
      openProfile.mockClear();

      const mirrorMenu = useFileContextMenu(BASE.environmentId, {
        transport: "desktop-local",
        desktopLocalEditors: [],
      });

      await mirrorMenu.activate("profile:emacs", { ...BASE, filePath: "src", isDirectory: true });
      expect(openProfile).toHaveBeenCalledWith({
        path: "/workspace/project/src",
        profileId: "emacs",
        isFile: false,
      });
    } finally {
      state.customOpenProfiles = [];
      Object.defineProperty(globalThis, "window", { configurable: true, value: prev });
    }
  });
});
