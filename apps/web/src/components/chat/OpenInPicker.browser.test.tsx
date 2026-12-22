import {
  AuthFilesystemReadScope,
  AuthOrchestrationOperateScope,
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  type CustomOpenProfile,
  type DesktopLocalMirrorWorkspaceStatus,
  type EditorId,
} from "@t3tools/contracts";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { AsyncResult } from "effect/reactivity";
import { createPortal } from "react-dom";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, render as renderUi } from "../../../test/render";
import { OwnerWindowContext } from "../../lib/ownerWindow";
import type { OpenInDispatchTransport } from "../../openInDispatch";
import type { RemoteOpenState } from "../../remoteOpen";
import {
  installMockDesktopBridge,
  makeMirrorStatus,
  makeMockLocalLauncher,
  makeMockLocalMirror,
} from "../../test-localMirror";

const state = vi.hoisted(() => ({
  allowed: new Set<string>(),
  allowedRead: new Set<string>(),
  // SAFETY: widens the literal to the full union so tests can switch remote modes.
  remote: { mode: "local-exec" } as RemoteOpenState,
  // SAFETY: widens boolean literal so tests can simulate unresolved/loading config.
  serverSupportsLocalMirror: false as boolean | undefined,
  preferSshOpen: false,
  // SAFETY: widens the literal to the editor id union so tests can swap editors.
  clientEditors: ["vscode"] as readonly EditorId[],
  // SAFETY: widens the literal to the editor id union so tests can swap local editors.
  desktopLocalEditors: ["vscode", "file-manager"] as readonly EditorId[],
  // SAFETY: initializes typed empty array for test profile overrides.
  customProfiles: [] as CustomOpenProfile[],
  run: vi.fn(),
  openUrl: vi.fn(),
  setPreferred: vi.fn(),
  markHintSeen: vi.fn(),
  listeners: new Set<() => void>(),
}));

vi.mock(import("../../hooks/useSettings"), async (importOriginal) => ({
  ...(await importOriginal()),
  // SAFETY: test stub returns fixed DEFAULT_CLIENT_SETTINGS shape.
  useClientSettings: (<T = typeof DEFAULT_CLIENT_SETTINGS,>(
    sel?: (s: typeof DEFAULT_CLIENT_SETTINGS) => T,
  ) => {
    const s = {
      ...DEFAULT_CLIENT_SETTINGS,
      customOpenProfiles: [...state.customProfiles],
      preferSshOpen: state.preferSshOpen,
    };

    return sel ? sel(s) : s;
  }) as never,
}));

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
    // SAFETY: test stub reports no denied scopes by default.
    useEnvironmentScopeDenied: (() => false) as never,
  };
});

vi.mock(import("../../state/use-atom-command"), async (importOriginal) => ({
  ...(await importOriginal()),
  // SAFETY: the picker only calls the returned command runner, which this spy records.
  useAtomCommand: (() => state.run) as never,
}));

vi.mock(import("../../connection/catalog"), async (importOriginal) => {
  const { Atom } = await import("effect/reactivity");
  const actual = await importOriginal();
  const catalogValueAtom = Atom.make({
    isReady: true,
    entries: new Map([[EnvironmentId.make("selected"), { target: { label: "Test host" } }]]),
  });
  return {
    ...actual,
    environmentCatalog: {
      ...actual.environmentCatalog,
      catalogValueAtom: catalogValueAtom as never,
    },
  };
});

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
    usePreferredOpenTarget: (av: readonly EditorId[], cp: readonly CustomOpenProfile[]) => {
      const [p, setP] = actual.usePreferredOpenTarget(av, cp);

      return [
        p,
        (next: Parameters<typeof setP>[0]) => (state.setPreferred(next), setP(next)),
      ] as const;
    },
  };
});

vi.mock(import("../../remoteOpen"), async (importOriginal) => ({
  ...(await importOriginal()),
  useRemoteOpenState: () => state.remote,
  useRemoteOpenResolution: () => ({
    state: state.remote,
    isResolved: true,
    ...(state.serverSupportsLocalMirror !== undefined && {
      serverSupportsLocalMirror: state.serverSupportsLocalMirror,
    }),
    environmentLabel: "Prod Box",
  }),
  useRemoteCapableEditors: () => state.clientEditors,
  useDesktopLocalEditors: () => state.desktopLocalEditors,
  useRemoteOpenHint: () => [false, state.markHintSeen] as const,
  openRemoteEditorUrl: state.openUrl,
}));

import { OpenInPicker } from "./OpenInPicker";
import { LOCAL_MIRROR_FOCUS_CONFLICTS_EVENT } from "../localMirror/LocalMirrorConflictPanel";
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
          openFavoriteEditorShortcutLabel={null}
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

  function FavoriteEditorFallback({ openInCwd = "/work/project" }: { openInCwd?: string }) {
    useOpenFavoriteEditorShortcut({
      enabled: true,
      environmentId: selected,
      keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
      availableEditors: editors,
      openInCwd,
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

describe("custom profiles, Local Mirror default, SSH coexistence, and badge reverse controls", () => {
  it("supports custom profiles, avoids L3 loading flash, defaults remote Desktop to Open Locally with SSH fallback, and exposes badge/dropdown reverse controls (H1)", async () => {
    await using fixture = await setup();
    const { renderPicker, byLabel, primaryButton, menuItems, click } = fixture;
    const id = { environmentId: selected, workspaceRoot: "/srv/project" };
    const pauseMirror = vi.fn(async () => true);

    const removeMirror = vi.fn(async () => ({
      removed: true,
      action: "trashed" as const,
      reclaimedBytes: 1024,
    }));

    let mirrorListener: ((m: readonly DesktopLocalMirrorWorkspaceStatus[]) => void) | null = null;
    const localLauncher = makeMockLocalLauncher();

    const localMirror = makeMockLocalMirror({
      pauseMirror,
      removeMirror,
      onMirrorStateChange: vi.fn((l) => ((mirrorListener = l), () => undefined)),
    });

    const clickMenu = async (match: string) => {
      await click(byLabel("Choose editor"));
      await vi.waitFor(() =>
        expect(menuItems().some((i) => i.textContent?.includes(match))).toBe(true),
      );
      await click(menuItems().find((i) => i.textContent?.includes(match))!);
    };

    {
      using _launcherOnly = installMockDesktopBridge({ localLauncher, localMirror: undefined });
      state.allowed.add(selected);
      state.customProfiles = [
        { id: "emacs", name: "Emacs", command: "ghostty", args: ["-e", "emacs", "-nw", "{path}"] },
      ];
      await renderPicker(["vscode"], true);
      await clickMenu("Emacs");
      await click(byLabel("Open in Emacs"));
      expect(localLauncher.openProfile).toHaveBeenCalledExactlyOnceWith({
        path: "/work/project",
        profileId: "emacs",
        isFile: false,
      });
      state.remote = { mode: "remote-links", host: { kind: "ssh-alias", host: "sol" } };
      await renderPicker(["vscode"], false);
      await click(byLabel("Choose editor"));
      await vi.waitFor(() =>
        expect(menuItems().some((i) => i.textContent?.includes("VS Code"))).toBe(true),
      );
      expect(menuItems().some((i) => i.textContent?.includes("Emacs"))).toBe(false);
    }

    await act(async () => fixture.screen.rerender(null));
    state.customProfiles = [];
    window.localStorage.clear();
    using _fullBridge = installMockDesktopBridge({ localLauncher, localMirror });
    const onFocus = vi.fn();
    window.addEventListener(LOCAL_MIRROR_FOCUS_CONFLICTS_EVENT, onFocus);

    try {
      state.remote = { mode: "remote-unavailable" };
      state.serverSupportsLocalMirror = undefined;
      state.allowedRead.add(selected);
      await renderPicker([], false, { openInCwd: "/srv/project" });
      await click(byLabel("Choose editor"));
      await vi.waitFor(() => expect(menuItems().length).toBeGreaterThan(0));
      expect(document.body.textContent).not.toContain("Update Winograd server");
      await click(byLabel("Choose editor"));

      state.remote = { mode: "remote-links", host: { kind: "ssh-alias", host: "prod" } };
      state.serverSupportsLocalMirror = true;
      await renderPicker([], false, { openInCwd: "/srv/project" });
      expect(document.querySelector('[data-slot="badge"]')).toBeNull();
      await click(primaryButton());
      await vi.waitFor(() => expect(localMirror.openWorkspace).toHaveBeenCalledTimes(1));
      expect(localLauncher.openPath).toHaveBeenCalledWith({
        path: "/cache/winograd/m/box-1234/repo-abcd",
        editor: "vscode",
      });
      expect(state.openUrl).not.toHaveBeenCalled();
      await clickMenu("Open over SSH");
      await vi.waitFor(() =>
        expect(state.openUrl).toHaveBeenCalledWith(expect.stringContaining("ssh-remote+prod")),
      );

      const base = makeMirrorStatus({
        ...id,
        localPath: "/cache/m/p",
        syncedFiles: 60,
        totalFiles: 60,
      });

      const push = async (ov: Partial<DesktopLocalMirrorWorkspaceStatus>, text: string) => {
        await act(async () => mirrorListener?.([{ ...base, ...ov }]));
        await vi.waitFor(() => expect(document.body.textContent).toContain(text));
      };

      for (const [ov, txt] of [
        [{ state: "syncing", syncedFiles: 18 }, "Syncing 18/60"],
        [{ readOnly: true }, "Read-only access"],
        [{ state: "disconnected", pendingLocalChanges: 2 }, "Disconnected · Pending sync"],
        [
          {
            state: "conflict",
            conflicts: [
              {
                relativePath: "src/app.ts",
                reason: "divergent-edit",
                localPath: "/c/a.ts",
                conflictDirPath: "/c/.m/1",
              },
            ],
          },
          "1 conflict",
        ],
      ] as const)
        await push(ov, txt);

      await click(
        [...document.querySelectorAll("button")].find((b) =>
          b.textContent?.includes("1 conflict"),
        )!,
      );
      expect(onFocus).toHaveBeenCalledTimes(1);
      await clickMenu("Pause Sync");
      await vi.waitFor(() => expect(pauseMirror).toHaveBeenCalledWith(id));
      await clickMenu("Stop & Remove Mirror");
      await vi.waitFor(() => expect(removeMirror).toHaveBeenCalledWith({ ...id, force: false }));
    } finally {
      window.removeEventListener(LOCAL_MIRROR_FOCUS_CONFLICTS_EVENT, onFocus);
    }
  });
});

describe("previewed file targets", () => {
  it("opens a file whose name ends in a number as an exact path", async () => {
    await using fixture = await setup();
    const {
      screen,
      renderPicker,
      primaryButton,
      click,
      pressOpenFavorite,
      FavoriteEditorFallback,
    } = fixture;
    state.allowed.add(selected);
    const exact = {
      environmentId: selected,
      input: { cwd: "/work/report.txt:12", editor: "vscode", position: {} },
    };

    await renderPicker(editors, false, { openInCwd: "/work/report.txt:12" });
    await click(primaryButton());
    expect(state.run).toHaveBeenLastCalledWith(exact);

    state.run.mockClear();
    await act(async () =>
      screen.rerender(<FavoriteEditorFallback openInCwd="/work/report.txt:12" />),
    );
    await pressOpenFavorite();
    expect(state.run).toHaveBeenLastCalledWith(exact);
  });
});

describe("no detected editor", () => {
  it("keeps an icon on the compact open button", async () => {
    await using fixture = await setup();
    const { renderPicker, primaryButton } = fixture;
    state.allowed.add(selected);
    state.clientEditors = [];

    await renderPicker([]);
    expect(primaryButton().querySelector("svg")).not.toBeNull();
  });
});

describe("thread pop-out windows", () => {
  it("opens the pop-out previewed file in capture phase without touching the main window", async () => {
    const popoutWindow = window.open("about:blank", "", "popup");
    expect(popoutWindow).not.toBeNull();
    using _closePopout = { [Symbol.dispose]: () => popoutWindow!.close() };
    await using fixture = await setup();
    const { screen, pressOpenFavorite, FavoriteEditorFallback } = fixture;
    state.allowed.add(selected);
    const popoutDocument = popoutWindow!.document;
    // Matches threadPopoutStore's makeNodesWithThisDocument shim for portaled pop-out content.
    Object.defineProperties(popoutDocument, {
      createElement: { value: document.createElement.bind(document) },
      createElementNS: { value: document.createElementNS.bind(document) },
      createTextNode: { value: document.createTextNode.bind(document) },
      createComment: { value: document.createComment.bind(document) },
      createDocumentFragment: { value: document.createDocumentFragment.bind(document) },
    });
    const popoutHost = document.createElement("div");
    popoutDocument.body.appendChild(popoutHost);
    const terminalLike = document.createElement("div");
    terminalLike.tabIndex = 0;
    terminalLike.addEventListener("keydown", (event) => event.stopPropagation());
    popoutDocument.body.appendChild(terminalLike);

    using _popoutCommand = {
      [Symbol.dispose]: registerOpenFavoriteEditorCommand(popoutWindow!),
    };
    await act(async () => {
      for (const listener of state.listeners) listener();
      await screen.rerender(
        <>
          <OpenInPicker
            environmentId={selected}
            openFavoriteEditorShortcutLabel={null}
            availableEditors={editors}
            openInCwd="/work/main-project"
            displayMode="toolbar"
            compact
          />
          {createPortal(
            <OwnerWindowContext value={popoutWindow!}>
              <OpenInPicker
                environmentId={selected}
                openFavoriteEditorShortcutLabel={null}
                availableEditors={editors}
                openInCwd="/work/popout-file.ts"
                openInCwdIsFile
                displayMode="toolbar"
                compact
              />
              <FavoriteEditorFallback openInCwd="/work/popout-workspace" />
            </OwnerWindowContext>,
            popoutHost,
          )}
        </>,
      );
    });

    const PopoutKeyboardEvent = (popoutWindow as typeof window).KeyboardEvent;
    const pressInPopout = async (target: EventTarget) => {
      const event = new PopoutKeyboardEvent("keydown", {
        key: "o",
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      });
      await act(async () => target.dispatchEvent(event));
      return event;
    };

    const bodyEvent = await pressInPopout(popoutDocument.body);
    expect(bodyEvent.defaultPrevented).toBe(true);
    expect(state.run).toHaveBeenCalledTimes(1);
    expect(state.run).toHaveBeenLastCalledWith({
      environmentId: selected,
      input: { cwd: "/work/popout-file.ts", editor: "vscode", position: {} },
    });

    state.run.mockClear();
    const terminalEvent = await pressInPopout(terminalLike);
    expect(terminalEvent.defaultPrevented).toBe(true);
    expect(state.run).toHaveBeenCalledTimes(1);
    expect(state.run).toHaveBeenLastCalledWith({
      environmentId: selected,
      input: { cwd: "/work/popout-file.ts", editor: "vscode", position: {} },
    });

    state.run.mockClear();
    const mainEvent = await pressOpenFavorite();
    expect(mainEvent.defaultPrevented).toBe(true);
    expect(state.run).toHaveBeenCalledTimes(1);
    expect(state.run).toHaveBeenLastCalledWith({
      environmentId: selected,
      input: { cwd: "/work/main-project", editor: "vscode", position: {} },
    });
  });
});
