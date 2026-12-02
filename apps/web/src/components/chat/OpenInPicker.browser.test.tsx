import {
  AuthFilesystemReadScope,
  AuthOrchestrationOperateScope,
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  type CustomOpenProfile,
  type DesktopLocalLauncherBridge,
  type DesktopLocalMirrorBridge,
  type DesktopLocalMirrorWorkspaceStatus,
  type EditorId,
} from "@t3tools/contracts";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { Cause } from "effect";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, fakeTimers, render as renderUi } from "../../../test/render";
import type { OpenInDispatchTransport } from "../../openInDispatch";
import type { RemoteOpenState } from "../../remoteOpen";

const state = vi.hoisted(() => {
  const customProfiles: CustomOpenProfile[] = [];

  return {
    allowed: new Set<string>(),
    allowedRead: new Set<string>(),
    // SAFETY: widens the literal to the full union so tests can switch remote modes.
    remote: { mode: "local-exec" } as RemoteOpenState,
    serverSupportsLocalMirror: false,
    preferSshOpen: false,
    // SAFETY: widens the literal to the editor id union so tests can swap editors.
    clientEditors: ["vscode"] as readonly EditorId[],
    // SAFETY: widens the literal to the editor id union so tests can swap local editors.
    desktopLocalEditors: ["vscode", "file-manager"] as readonly EditorId[],
    customProfiles,
    run: vi.fn(),
    openUrl: vi.fn(),
    setPreferred: vi.fn(),
    markHintSeen: vi.fn(),
    listeners: new Set<() => void>(),
  };
});

vi.mock(import("../../hooks/useSettings"), async (importOriginal) => {
  const actual = await importOriginal();

  const useClientSettingsStub = <T = typeof DEFAULT_CLIENT_SETTINGS,>(
    selector?: (settings: typeof DEFAULT_CLIENT_SETTINGS) => T,
  ) => {
    const settings = {
      ...DEFAULT_CLIENT_SETTINGS,
      customOpenProfiles: [...state.customProfiles],
      preferSshOpen: state.preferSshOpen,
    };

    return selector ? selector(settings) : settings;
  };

  return {
    ...actual,
    // SAFETY: stub implements both overloads of useClientSettings for test fixtures.
    useClientSettings: useClientSettingsStub as typeof actual.useClientSettings,
  };
});

vi.mock(import("../../state/session"), async (importOriginal) => {
  const { useSyncExternalStore } = await import("react");

  const readEnvironmentScope = (environmentId: string, scope: string) =>
    (scope === AuthOrchestrationOperateScope && state.allowed.has(environmentId)) ||
    (scope === AuthFilesystemReadScope && state.allowedRead.has(environmentId));

  return {
    ...(await importOriginal()),
    // SAFETY: the stub has the real signature with plain strings in place of branded ids.
    readEnvironmentScope: readEnvironmentScope as never,
    // SAFETY: the stub has the real signature with plain strings in place of branded ids.
    useEnvironmentScope: ((environmentId: string, scope: string) =>
      useSyncExternalStore(
        (listener) => {
          state.listeners.add(listener);

          return () => state.listeners.delete(listener);
        },
        () => readEnvironmentScope(environmentId, scope),
      )) as never,
    // SAFETY: test stub defaults to false unless mirror status reports readOnly.
    useEnvironmentScopeDenied: (() => false) as never,
  };
});

vi.mock(import("../../state/use-atom-command"), async (importOriginal) => ({
  ...(await importOriginal()),
  // SAFETY: the picker only calls the returned command runner, which this spy records.
  useAtomCommand: (() => state.run) as never,
}));

vi.mock(import("../../state/environments"), async (importOriginal) => ({
  ...(await importOriginal()),
  // SAFETY: the picker reads only the environment label.
  useEnvironment: (() => ({ label: "Test host" })) as never,
}));

vi.mock(import("../../editorPreferences"), async (importOriginal) => {
  const actual = await importOriginal();

  return {
    ...actual,
    usePreferredEditor: (available: readonly EditorId[]) => {
      const [preferred, setPreferred] = actual.usePreferredEditor(available);

      const recordPreferred: typeof setPreferred = (editor) => {
        state.setPreferred(editor);
        setPreferred(editor);
      };

      return [preferred, recordPreferred] as const;
    },
    usePreferredOpenTarget: (
      available: readonly EditorId[],
      customProfiles: readonly CustomOpenProfile[],
    ) => {
      const [preferred, setPreferred] = actual.usePreferredOpenTarget(available, customProfiles);

      const recordPreferred: typeof setPreferred = (target) => {
        state.setPreferred(target);
        setPreferred(target);
      };

      return [preferred, recordPreferred] as const;
    },
  };
});

vi.mock(import("../../remoteOpen"), async (importOriginal) => ({
  ...(await importOriginal()),
  useRemoteOpenState: () => state.remote,
  useRemoteOpenResolution: () => ({
    state: state.remote,
    isResolved: true,
    serverSupportsLocalMirror: state.serverSupportsLocalMirror,
    environmentLabel: "Prod Box",
  }),
  useRemoteCapableEditors: () => state.clientEditors,
  useDesktopLocalEditors: () => state.desktopLocalEditors,
  useRemoteOpenHint: () => [false, state.markHintSeen] as const,
  openRemoteEditorUrl: state.openUrl,
}));

import { OpenInPicker } from "./OpenInPicker";
import { LOCAL_MIRROR_FOCUS_CONFLICTS_EVENT } from "./LocalMirrorStatusBadge.logic";
import type { FileManagerAction } from "./OpenInPicker.logic";
import {
  registerOpenFavoriteEditorCommand,
  useOpenFavoriteEditorShortcut,
} from "./OpenInPickerShortcut";

const primary = EnvironmentId.make("primary");
const selected = EnvironmentId.make("selected");
const editors: readonly EditorId[] = ["vscode"];

async function setup() {
  state.allowed.clear();
  state.allowedRead.clear();
  state.remote = { mode: "local-exec" };
  state.serverSupportsLocalMirror = false;
  state.preferSshOpen = false;
  state.clientEditors = editors;
  state.desktopLocalEditors = ["vscode", "file-manager"];
  state.customProfiles = [];
  state.run.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.openUrl.mockReset().mockResolvedValue(true);
  state.setPreferred.mockReset();
  state.markHintSeen.mockReset();
  state.listeners.clear();
  window.localStorage.clear();

  await using stack = new AsyncDisposableStack();
  const _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux");
  stack.use(_platform);
  const _storage = { [Symbol.dispose]: () => window.localStorage.clear() };
  stack.use(_storage);
  // The app registers this command at startup (appInit).
  const _openFavorite = { [Symbol.dispose]: registerOpenFavoriteEditorCommand() };
  stack.use(_openFavorite);
  const screen = stack.use(await renderUi(null));

  async function renderPicker(
    availableEditors: readonly EditorId[] = editors,
    panel = false,
    // SAFETY: widens the default to the FileManagerAction union so callers can pass either action.
    {
      openInCwd = "/work/project",
      openInCwdIsFile = false,
      fileManagerAction = "open" as FileManagerAction,
      transport = undefined as OpenInDispatchTransport | undefined,
    } = {},
  ) {
    await act(async () => {
      for (const listener of state.listeners) listener();

      const node = (
        <OpenInPicker
          environmentId={selected}
          keybindings={DEFAULT_RESOLVED_KEYBINDINGS}
          availableEditors={availableEditors}
          openInCwd={openInCwd}
          openInCwdIsFile={openInCwdIsFile}
          fileManagerAction={fileManagerAction}
          displayMode={panel ? "panel" : "toolbar"}
          compact={!panel}
          {...(transport !== undefined ? { transport } : {})}
        />
      );

      await screen.rerender(node);
    });
  }

  function byLabel(label: string) {
    const element = document.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`);
    expect(element, label).not.toBeNull();

    return element!;
  }

  const primaryButton = () => byLabel("Open file in preferred editor");
  const menuItems = () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];

  async function click(element: HTMLElement) {
    await act(async () => element.click());
  }

  async function pressOpenFavorite(mac = false) {
    const event = new KeyboardEvent("keydown", {
      key: "o",
      ctrlKey: !mac,
      metaKey: mac,
      bubbles: true,
      cancelable: true,
    });

    await act(async () => document.body.dispatchEvent(event));

    return event;
  }

  function FavoriteEditorFallback() {
    useOpenFavoriteEditorShortcut({
      enabled: true,
      environmentId: selected,
      keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
      availableEditors: editors,
      openInCwd: "/work/project",
    });

    return null;
  }

  const environment = stack.move();

  return {
    screen,
    renderPicker,
    byLabel,
    primaryButton,
    menuItems,
    click,
    pressOpenFavorite,
    FavoriteEditorFallback,
    [Symbol.asyncDispose]: () => environment.disposeAsync(),
  };
}

describe("host editor access", () => {
  it("uses the selected grant for both the button and a retained shortcut", async () => {
    await using fixture = await setup();
    const { renderPicker, byLabel, primaryButton, click, pressOpenFavorite } = fixture;
    state.allowed.add(selected);
    await renderPicker();
    // Revoke without rerendering to exercise execution-time grant checks.
    state.allowed.delete(selected);
    state.allowed.add(primary);
    await click(primaryButton());
    // The shortcut is consumed and opens nothing once the grant is gone.
    expect((await pressOpenFavorite()).defaultPrevented).toBe(true);
    expect(state.run).not.toHaveBeenCalled();
    expect(state.setPreferred).not.toHaveBeenCalled();

    await renderPicker();
    expect(primaryButton().disabled).toBe(true);
    expect(byLabel("Choose editor").disabled).toBe(true);
    expect((await pressOpenFavorite()).defaultPrevented).toBe(false);
  });
});

describe("file manager", () => {
  it("waits for the path's type, then shows a file in its folder", async () => {
    await using fixture = await setup();
    const { renderPicker, primaryButton, click, pressOpenFavorite } = fixture;
    state.allowed.add(selected);
    const openInCwd = "/work/project/notes.md";
    await renderPicker(["file-manager"], false, { openInCwd, fileManagerAction: "unavailable" });

    expect(primaryButton().disabled).toBe(true);
    await click(primaryButton());
    expect((await pressOpenFavorite()).defaultPrevented).toBe(false);
    expect(state.run).not.toHaveBeenCalled();

    // A failed open is not announced, so no timer outlives the test.
    state.run.mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("No file manager"))));
    await renderPicker(["file-manager"], false, { openInCwd, fileManagerAction: "reveal" });
    await click(primaryButton());
    expect(state.run.mock.calls).toEqual([
      [
        {
          environmentId: selected,
          input: { cwd: openInCwd, editor: "file-manager", reveal: true },
        },
      ],
    ]);
  });
});

describe("remote editor links", () => {
  it("opens the link from the fallback when the picker is not mounted", async () => {
    await using fixture = await setup();
    const { screen, pressOpenFavorite, FavoriteEditorFallback } = fixture;
    state.remote = { mode: "remote-links", host: { kind: "ssh-alias", host: "sol" } };
    // A successful open would announce on a real timer that fires in the next test.
    state.openUrl.mockResolvedValueOnce(false);
    await act(async () => screen.rerender(<FavoriteEditorFallback />));

    expect((await pressOpenFavorite()).defaultPrevented).toBe(true);
    expect(state.openUrl).toHaveBeenCalledWith(expect.stringContaining("ssh-remote+sol"));
    expect(state.run).not.toHaveBeenCalled();
  });

  it("explains why a phone or tablet browser has no editor to open", async () => {
    await using fixture = await setup();
    const { renderPicker, byLabel, primaryButton, menuItems, click, pressOpenFavorite } = fixture;
    state.remote = { mode: "remote-links", host: { kind: "ssh-alias", host: "sol" } };
    state.clientEditors = [];
    await renderPicker();

    expect(primaryButton().disabled).toBe(true);
    expect((await pressOpenFavorite()).defaultPrevented).toBe(false);
    await click(byLabel("Choose editor"));
    await vi.waitFor(() =>
      expect(menuItems().map((item) => item.textContent)).toEqual([
        "Open from a computer to edit on Test host",
      ]),
    );
    expect(menuItems()[0]!.getAttribute("aria-disabled")).toBe("true");
    expect(state.openUrl).not.toHaveBeenCalled();
  });
});

describe("open in editor announcement", () => {
  it("speaks only after the shortcut opened the editor, from the picker or the fallback", async () => {
    await using fixture = await setup();
    const { screen, renderPicker, pressOpenFavorite, FavoriteEditorFallback } = fixture;
    state.allowed.add(selected);
    await renderPicker();
    using _timers = fakeTimers();
    const regions = () => [...document.querySelectorAll('body > [aria-live="polite"]')];

    const spoken = async () => {
      await act(async () => vi.advanceTimersByTime(250));

      return regions()
        .map((region) => region.textContent)
        .join("");
    };

    const refuse = () =>
      state.run.mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("No editor"))));

    refuse();
    await pressOpenFavorite();
    expect(await spoken()).toBe("");
    await pressOpenFavorite();
    expect(await spoken()).toBe("Opened in VS Code");

    for (const region of regions()) region.textContent = "";
    await act(async () => screen.rerender(<FavoriteEditorFallback />));
    refuse();
    await pressOpenFavorite();
    expect(await spoken()).toBe("");
    await pressOpenFavorite();
    expect(await spoken()).toBe("Opened in VS Code");
  });
});

describe("custom terminal and editor profiles", () => {
  it("renders configured custom profiles as selectable targets and launches via desktop localLauncher", async () => {
    await using fixture = await setup();
    const { renderPicker, byLabel, primaryButton, menuItems, click } = fixture;

    const openProfile = vi.fn(async () => ({ ok: true as const }));

    const localLauncher: DesktopLocalLauncherBridge = {
      probeEditors: vi.fn(async () => []),
      openPath: vi.fn(async () => ({ ok: true as const })),
      openProfile,
      copyPath: vi.fn(async () => ({ ok: true as const })),
      openInTerminal: vi.fn(async () => ({ ok: true as const })),
    };

    const previousDesktopBridge = window.desktopBridge;

    Object.defineProperty(window, "desktopBridge", {
      configurable: true,
      value: { localLauncher },
    });

    try {
      state.allowed.add(selected);
      state.customProfiles = [
        {
          id: "emacs",
          name: "Emacs",
          command: "ghostty",
          args: ["-e", "emacs", "-nw", "{path}"],
        },
        {
          id: "nvim",
          name: "Neovim",
          command: "ghostty",
          args: ["-e", "nvim", "{path}"],
        },
      ];

      await renderPicker(["vscode"], true);
      await click(byLabel("Choose editor"));
      await vi.waitFor(() =>
        expect(menuItems().map((item) => item.textContent)).toEqual([
          expect.stringContaining("VS Code"),
          "Emacs",
          "Neovim",
        ]),
      );

      // Select Emacs as preferred target and launch via primary button.
      await click(menuItems()[1]!);
      await click(byLabel("Open in Emacs"));
      expect(openProfile).toHaveBeenCalledExactlyOnceWith({
        path: "/work/project",
        profileId: "emacs",
        isFile: false,
      });
      expect(state.run).not.toHaveBeenCalled();

      // Local Mirror / On-Demand Local File via desktop-local transport works even with no built-in editors.
      openProfile.mockClear();
      state.remote = { mode: "remote-unavailable" };
      await renderPicker([], false, {
        openInCwd: "/Users/me/Caches/Winograd/f/repo/foo$(evil).ts",
        openInCwdIsFile: true,
        transport: "desktop-local",
      });
      expect(primaryButton().disabled).toBe(false);
      await click(primaryButton());
      expect(openProfile).toHaveBeenCalledExactlyOnceWith({
        path: "/Users/me/Caches/Winograd/f/repo/foo$(evil).ts",
        profileId: "emacs",
        isFile: true,
      });

      // Remote SSH without a local mirror must not render local custom profiles.
      state.remote = { mode: "remote-links", host: { kind: "ssh-alias", host: "sol" } };
      await renderPicker(["vscode"], false);
      await click(byLabel("Choose editor"));
      await vi.waitFor(() =>
        expect(menuItems().some((item) => item.textContent?.includes("VS Code"))).toBe(true),
      );
      expect(menuItems().some((item) => item.textContent?.includes("Emacs"))).toBe(false);
    } finally {
      Object.defineProperty(window, "desktopBridge", {
        configurable: true,
        value: previousDesktopBridge,
      });
    }
  });
});

describe("workspace Local Mirror default and SSH coexistence", () => {
  it("defaults remote workspace header OpenInPicker to Open Locally even when an SSH route exists, while keeping Open over SSH selectable in the dropdown", async () => {
    await using fixture = await setup();
    const { renderPicker, byLabel, primaryButton, menuItems, click } = fixture;

    const openPath = vi.fn(async () => ({ ok: true as const }));
    const openInTerminal = vi.fn(async () => ({ ok: true as const }));
    const copyPath = vi.fn(async () => ({ ok: true as const }));

    const openWorkspace = vi.fn(async () => ({
      ok: true as const,
      localPath: "/cache/winograd/m/prod-box-1234/project-abcd",
      syncedFiles: 12,
      skippedLargeFiles: 0,
      conflictCount: 0,
    }));

    const localLauncher: DesktopLocalLauncherBridge = {
      probeEditors: vi.fn(async () => ["vscode", "file-manager"] as const),
      openPath,
      openProfile: vi.fn(async () => ({ ok: true as const })),
      copyPath,
      openInTerminal,
    };

    let mirrorListener: ((mirrors: readonly DesktopLocalMirrorWorkspaceStatus[]) => void) | null =
      null;

    const localMirror: DesktopLocalMirrorBridge = {
      materializeFile: vi.fn(async () => ({
        ok: true as const,
        localPath: "/cache/winograd/m/prod-box-1234/project-abcd/README.md",
        sha256: "a".repeat(64),
        executable: false,
        sizeBytes: 10,
      })),
      closeFile: vi.fn(async () => undefined),
      listStatus: vi.fn(async () => []),
      openWorkspace,
      stopMirror: vi.fn(async () => undefined),
      getMirrorState: vi.fn(async () => null),
      listMirrors: vi.fn(async () => []),
      onAccessRequest: vi.fn(() => () => undefined),
      resolveAccess: vi.fn(async () => undefined),
      onStatusChange: vi.fn(() => () => undefined),
      onMirrorStateChange: vi.fn((listener) => {
        mirrorListener = listener;

        return () => {
          if (mirrorListener === listener) mirrorListener = null;
        };
      }),
    };

    const previousDesktopBridge = window.desktopBridge;

    Object.defineProperty(window, "desktopBridge", {
      configurable: true,
      value: { localLauncher, localMirror },
    });

    try {
      state.remote = { mode: "remote-links", host: { kind: "ssh-alias", host: "prod" } };
      state.serverSupportsLocalMirror = true;
      state.allowedRead.add(selected);
      state.clientEditors = ["vscode"];
      state.desktopLocalEditors = ["vscode", "file-manager"];

      await renderPicker([], false, { openInCwd: "/srv/project" });

      // Primary action materializes the workspace locally instead of opening an SSH URL!
      await click(primaryButton());
      await vi.waitFor(() => expect(openWorkspace).toHaveBeenCalledTimes(1));
      expect(openWorkspace).toHaveBeenCalledWith({
        environmentId: selected,
        environmentLabel: "Prod Box",
        workspaceRoot: "/srv/project",
        editor: "vscode",
        openSessionId: expect.any(String),
      });
      expect(openPath).toHaveBeenCalledWith({
        path: "/cache/winograd/m/prod-box-1234/project-abcd",
        editor: "vscode",
      });
      expect(state.openUrl).not.toHaveBeenCalled();

      // Open dropdown -> Open in Terminal, Copy Local Path, and Open over SSH are selectable!
      await click(byLabel("Choose editor"));
      await vi.waitFor(() =>
        expect(menuItems().some((item) => item.textContent?.includes("Open over SSH"))).toBe(true),
      );
      expect(menuItems().some((item) => item.textContent?.includes("Open in Terminal"))).toBe(true);
      expect(menuItems().some((item) => item.textContent?.includes("Copy Local Path"))).toBe(true);

      // Click "Open over SSH" -> launches remote SSH URL!
      const sshItem = menuItems().find((item) => item.textContent?.includes("Open over SSH"))!;
      await click(sshItem);
      await vi.waitFor(() => expect(state.openUrl).toHaveBeenCalledTimes(1));
      expect(state.openUrl).toHaveBeenCalledWith(expect.stringContaining("ssh-remote+prod"));

      // Read-only mirror displays "Read-only access" badge
      await act(async () => {
        mirrorListener?.([
          {
            environmentId: selected,
            workspaceRoot: "/srv/project",
            localPath: "/cache/winograd/m/prod-box-1234/project-abcd",
            state: "synced",
            syncedFiles: 12,
            skippedLargeFiles: 0,
            conflicts: [],
            readOnly: true,
            pendingLocalChanges: 1,
          },
        ]);
      });
      await vi.waitFor(() => expect(document.body.textContent).toContain("Read-only access"));

      // Disconnected mirror with local edits displays "Disconnected · Pending sync" badge
      await act(async () => {
        mirrorListener?.([
          {
            environmentId: selected,
            workspaceRoot: "/srv/project",
            localPath: "/cache/winograd/m/prod-box-1234/project-abcd",
            state: "disconnected",
            syncedFiles: 12,
            skippedLargeFiles: 0,
            conflicts: [],
            readOnly: false,
            pendingLocalChanges: 2,
          },
        ]);
      });
      await vi.waitFor(() =>
        expect(document.body.textContent).toContain("Disconnected · Pending sync"),
      );
    } finally {
      Object.defineProperty(window, "desktopBridge", {
        configurable: true,
        value: previousDesktopBridge,
      });
    }
  });

  it("shows zero extra chrome when idle and exposes badge states, conflict jump, and dropdown reverse controls when a Local Mirror is active", async () => {
    await using fixture = await setup();
    const { renderPicker, byLabel, menuItems, click } = fixture;

    const openPath = vi.fn(async () => ({ ok: true as const }));
    const copyPath = vi.fn(async () => ({ ok: true as const }));
    const pauseMirror = vi.fn(async () => true);
    const resumeMirror = vi.fn(async () => true);

    const removeMirror = vi.fn(async () => ({
      removed: true,
      action: "trashed" as const,
      reclaimedBytes: 1024,
    }));

    const localLauncher: DesktopLocalLauncherBridge = {
      probeEditors: vi.fn(async () => ["vscode", "file-manager"] as const),
      openPath,
      openProfile: vi.fn(async () => ({ ok: true as const })),
      copyPath,
      openInTerminal: vi.fn(async () => ({ ok: true as const })),
    };

    let mirrorListener: ((mirrors: readonly DesktopLocalMirrorWorkspaceStatus[]) => void) | null =
      null;

    const localMirror: DesktopLocalMirrorBridge = {
      materializeFile: vi.fn(async () => ({
        ok: true as const,
        localPath: "/cache/winograd/m/prod/proj/README.md",
        sha256: "a".repeat(64),
        executable: false,
        sizeBytes: 10,
      })),
      closeFile: vi.fn(async () => undefined),
      listStatus: vi.fn(async () => []),
      openWorkspace: vi.fn(async () => ({
        ok: true as const,
        localPath: "/cache/winograd/m/prod/proj",
        syncedFiles: 10,
        skippedLargeFiles: 0,
        conflictCount: 0,
      })),
      stopMirror: vi.fn(async () => undefined),
      pauseMirror,
      resumeMirror,
      removeMirror,
      getMirrorState: vi.fn(async () => null),
      listMirrors: vi.fn(async () => []),
      onAccessRequest: vi.fn(() => () => undefined),
      resolveAccess: vi.fn(async () => undefined),
      onStatusChange: vi.fn(() => () => undefined),
      onMirrorStateChange: vi.fn((listener) => {
        mirrorListener = listener;

        return () => {
          if (mirrorListener === listener) mirrorListener = null;
        };
      }),
    };

    const previousDesktopBridge = window.desktopBridge;

    Object.defineProperty(window, "desktopBridge", {
      configurable: true,
      value: { localLauncher, localMirror },
    });

    const onFocusConflicts = vi.fn();
    window.addEventListener(LOCAL_MIRROR_FOCUS_CONFLICTS_EVENT, onFocusConflicts);

    try {
      state.remote = { mode: "remote-unavailable" };
      state.serverSupportsLocalMirror = true;
      state.allowedRead.add(selected);
      state.desktopLocalEditors = ["vscode", "file-manager"];

      await renderPicker([], false, { openInCwd: "/srv/project" });

      // Idle: zero extra toolbar badge chrome
      expect(document.querySelector('[data-slot="badge"]')).toBeNull();

      // Syncing with progress
      await act(async () => {
        mirrorListener?.([
          {
            environmentId: selected,
            workspaceRoot: "/srv/project",
            localPath: "/cache/winograd/m/prod/proj",
            state: "syncing",
            syncedFiles: 18,
            totalFiles: 60,
            skippedLargeFiles: 0,
            conflicts: [],
            readOnly: false,
          },
        ]);
      });
      await vi.waitFor(() => expect(document.body.textContent).toContain("Syncing 18/60"));

      // Synced
      await act(async () => {
        mirrorListener?.([
          {
            environmentId: selected,
            workspaceRoot: "/srv/project",
            localPath: "/cache/winograd/m/prod/proj",
            state: "synced",
            syncedFiles: 60,
            totalFiles: 60,
            skippedLargeFiles: 0,
            conflicts: [],
            readOnly: false,
          },
        ]);
      });
      await vi.waitFor(() => expect(document.body.textContent).toContain("Synced"));

      // Dropdown reverse controls: Reveal, Copy Local Path, Pause Sync, Stop & Remove Mirror
      await click(byLabel("Choose editor"));
      await vi.waitFor(() =>
        expect(menuItems().some((item) => item.textContent?.includes("Pause Sync"))).toBe(true),
      );
      expect(menuItems().some((item) => item.textContent?.includes("Reveal in"))).toBe(true);
      expect(menuItems().some((item) => item.textContent?.includes("Copy Local Path"))).toBe(true);
      expect(menuItems().some((item) => item.textContent?.includes("Stop & Remove Mirror"))).toBe(
        true,
      );

      await click(menuItems().find((item) => item.textContent?.includes("Reveal in"))!);
      await vi.waitFor(() =>
        expect(openPath).toHaveBeenCalledWith({
          path: "/cache/winograd/m/prod/proj",
          editor: "file-manager",
          reveal: true,
        }),
      );

      await click(byLabel("Choose editor"));
      await vi.waitFor(() =>
        expect(menuItems().some((item) => item.textContent?.includes("Copy Local Path"))).toBe(
          true,
        ),
      );
      await click(menuItems().find((item) => item.textContent?.includes("Copy Local Path"))!);
      await vi.waitFor(() => expect(copyPath).toHaveBeenCalledWith("/cache/winograd/m/prod/proj"));

      await click(byLabel("Choose editor"));
      await vi.waitFor(() =>
        expect(menuItems().some((item) => item.textContent?.includes("Pause Sync"))).toBe(true),
      );
      await click(menuItems().find((item) => item.textContent?.includes("Pause Sync"))!);
      await vi.waitFor(() =>
        expect(pauseMirror).toHaveBeenCalledWith({
          environmentId: selected,
          workspaceRoot: "/srv/project",
        }),
      );

      // Transition to Paused -> badge says Paused & dropdown shows Resume Sync
      await act(async () => {
        mirrorListener?.([
          {
            environmentId: selected,
            workspaceRoot: "/srv/project",
            localPath: "/cache/winograd/m/prod/proj",
            state: "paused",
            syncedFiles: 60,
            skippedLargeFiles: 0,
            conflicts: [],
            readOnly: false,
          },
        ]);
      });
      await vi.waitFor(() => expect(document.body.textContent).toContain("Paused"));

      await click(byLabel("Choose editor"));
      await vi.waitFor(() =>
        expect(menuItems().some((item) => item.textContent?.includes("Resume Sync"))).toBe(true),
      );
      await click(menuItems().find((item) => item.textContent?.includes("Resume Sync"))!);
      await vi.waitFor(() =>
        expect(resumeMirror).toHaveBeenCalledWith({
          environmentId: selected,
          workspaceRoot: "/srv/project",
        }),
      );

      // Conflicts badge -> clicking jumps directly to conflict resolution
      await act(async () => {
        mirrorListener?.([
          {
            environmentId: selected,
            workspaceRoot: "/srv/project",
            localPath: "/cache/winograd/m/prod/proj",
            state: "conflict",
            syncedFiles: 60,
            skippedLargeFiles: 0,
            conflicts: [
              {
                relativePath: "src/app.ts",
                reason: "divergent-edit",
                localPath: "/cache/winograd/m/prod/proj/src/app.ts",
                conflictDirPath: "/cache/winograd/.meta/conflicts/1",
              },
              {
                relativePath: "src/util.ts",
                reason: "modify-delete-local",
                localPath: "/cache/winograd/m/prod/proj/src/util.ts",
                conflictDirPath: "/cache/winograd/.meta/conflicts/2",
              },
            ],
            readOnly: false,
          },
        ]);
      });

      await vi.waitFor(() => expect(document.body.textContent).toContain("2 conflicts"));

      const conflictButton = Array.from(document.querySelectorAll("button")).find((button) =>
        button.textContent?.includes("2 conflicts"),
      )!;

      await click(conflictButton);
      expect(onFocusConflicts).toHaveBeenCalledTimes(1);

      // Stop & Remove Mirror
      await click(byLabel("Choose editor"));
      await vi.waitFor(() =>
        expect(menuItems().some((item) => item.textContent?.includes("Stop & Remove Mirror"))).toBe(
          true,
        ),
      );
      await click(menuItems().find((item) => item.textContent?.includes("Stop & Remove Mirror"))!);
      await vi.waitFor(() =>
        expect(removeMirror).toHaveBeenCalledWith({
          environmentId: selected,
          workspaceRoot: "/srv/project",
          force: true,
        }),
      );
    } finally {
      window.removeEventListener(LOCAL_MIRROR_FOCUS_CONFLICTS_EVENT, onFocusConflicts);
      Object.defineProperty(window, "desktopBridge", {
        configurable: true,
        value: previousDesktopBridge,
      });
    }
  });
});
