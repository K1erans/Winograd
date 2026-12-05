import appCss from "../index.css?inline";
import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import * as shelfHooks from "../state/olderSettledShelf";
import { createWorkspaceFocusController, workspaceAreaProps } from "../lib/workspaceFocus";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  type LocalApi,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, fakeTimers, render } from "../../test/render";
import { openCommandPalette } from "../commandPaletteBus";
import { DraftId, useComposerDraftStore } from "../composerDraftStore";
import { makeThreadFixture } from "../test-fixtures";
import { useHandleNewThread } from "../hooks/useHandleNewThread";
import { useNowMinute } from "../hooks/useNowMinute";
import { useScratchProject } from "../hooks/useScratchProject";
import { __setClientSettingsForTests, getClientSettings } from "../hooks/useSettings";
import { useThreadRouteTarget } from "../hooks/useThreadRouteTarget";
import { useProjects, useServerConfigs, useQuietThreadShells } from "../state/entities";
import { useConnectedEnvironmentIds, usePrimaryEnvironmentId } from "../state/environments";
import { readEnvironmentScope, useEnvironmentScope } from "../state/session";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { useTerminalUiStateStore } from "../terminalUiStateStore";
import { useUiStateStore } from "../uiStateStore";
import { useThreadSelectionStore } from "../threadSelectionStore";
import { readLocalApi } from "../localApi";
import type { Project } from "../types";
import Sidebar from "./Sidebar";
import { THREAD_JUMP_HINT_SHOW_DELAY_MS } from "./Sidebar.logic";
import { SortableThreadRow } from "./sidebar/SidebarThreadRow";
import {
  resetSidebarFilters,
  setSidebarGroupBy,
  setSidebarShow,
} from "./sidebar/sidebarViewFilter";
import { SidebarProvider, useSidebar } from "./ui/sidebar";
import { AsyncResult } from "effect/reactivity";

function contextMenuApi(show: LocalApi["contextMenu"]["show"]): LocalApi {
  const close: LocalApi["contextMenu"]["close"] = vi.fn(async () => undefined);
  const api = { contextMenu: { show, close } } satisfies Partial<LocalApi>;

  // SAFETY: these sidebar tests only reach the local API's context menu.
  return api as LocalApi;
}

function groupByProject() {
  setSidebarGroupBy("project");
  onTestFinished(() => window.localStorage.removeItem("t3code:sidebar:group-by"));
}

vi.mock(import("../state/olderSettledShelf"), async (original) => {
  const actual = await original();

  return {
    ...actual,
    useOlderSettledShelf: vi.fn(actual.useOlderSettledShelf),
    useOlderSettledShelfGrowth: vi.fn(actual.useOlderSettledShelfGrowth),
  };
});

vi.mock("../state/entities", { spy: true });

vi.mock("../state/environments", { spy: true });

vi.mock("../hooks/useHandleNewThread", { spy: true });

vi.mock("../hooks/useNowMinute", { spy: true });

vi.mock("../hooks/useScratchProject", { spy: true });

vi.mock("../hooks/useThreadRouteTarget", { spy: true });

vi.mock("./sidebar/SidebarThreadRow", { spy: true });

vi.mock("../state/session", { spy: true });

vi.mock("../state/use-orchestration-command", { spy: true });

vi.mock("../localApi", { spy: true });

vi.mock(import("../state/server"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  const { compileResolvedKeybindingsConfig } = await import("@t3tools/shared/keybindings");

  // The desktop defaults: holding Mod alone already matches a thread jump.
  const keybindings = compileResolvedKeybindingsConfig([
    { key: "mod+1", command: "thread.jump.1" },
    { key: "mod+2", command: "thread.jump.2" },
    { key: "mod+shift+[", command: "thread.previous" },
  ]);

  return { ...(await original()), primaryServerKeybindingsAtom: Atom.make(keybindings) };
});

vi.mock("../commandPaletteBus", () => ({
  openCommandPalette: vi.fn(),
  isCommandPaletteOpen: () => false,
}));

vi.mock("./sidebar/SidebarChrome", () => ({
  SidebarChromeHeader: () => null,
  SidebarChromeFooter: () => null,
}));

function project(id: string): Project {
  return {
    id: ProjectId.make(id),
    environmentId: EnvironmentId.make("local"),
    title: id,
    workspaceRoot: `/projects/${id}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
  };
}

describe("sidebar header new thread", () => {
  it.each([
    { mode: "normal", count: 2, shift: false, picker: true },
    { mode: "boring", count: 2, shift: false, picker: true },
    { mode: "boring", count: 2, shift: true, picker: false },
    { mode: "boring", count: 1, shift: false, picker: false },
  ] as const)("$mode sidebar, $count projects, shift=$shift: picker=$picker", async (scenario) => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      boringSidebarEnabled: scenario.mode === "boring",
    });
    const projects = [project("active"), project("idle")].slice(0, scenario.count);

    const currentProjectRef = {
      environmentId: projects[0]!.environmentId,
      projectId: projects[0]!.id,
    };

    const startThread = vi.fn().mockResolvedValue(null);
    vi.mocked(useProjects).mockReturnValue(projects);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: currentProjectRef,
      defaultProjectFallbackReady: true,
      handleNewThread: startThread,
      routeDraftId: null,
      routeThreadRef: null,
    });
    vi.mocked(openCommandPalette).mockClear();

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );

    await userEvent.click(screen.getByTestId("sidebar-nav-new"), {
      modifiers: scenario.shift ? ["Shift"] : [],
    });

    if (scenario.picker) {
      expect(openCommandPalette).toHaveBeenCalledExactlyOnceWith({ open: "new-thread-in" });
      expect(startThread).not.toHaveBeenCalled();
    } else {
      expect(openCommandPalette).not.toHaveBeenCalled();
      expect(startThread).toHaveBeenCalledExactlyOnceWith(currentProjectRef);
    }
  });
});

describe("sidebar new and show", () => {
  const scratch = { ...project("scratch"), isScratch: true as const };
  const work = project("work");

  const chat = { ...threadShell(scratch.id, 1), title: "A chat" };
  const task = { ...threadShell(work.id, 2), title: "A task" };
  const otherTask = { ...threadShell(work.id, 3), title: "Another task" };

  function setUp(startScratchThread = vi.fn(), handleNewThread = vi.fn().mockResolvedValue(null)) {
    onTestFinished(() => {
      resetSidebarFilters();
      vi.mocked(useThreadRouteTarget).mockRestore();
      vi.mocked(useHandleNewThread).mockRestore();
    });
    vi.mocked(useProjects).mockReturnValue([scratch, work]);
    vi.mocked(useQuietThreadShells).mockReturnValue([chat, task, otherTask]);
    vi.mocked(useThreadRouteTarget).mockReturnValue(null);

    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: scopeProjectRef(work.environmentId, work.id),
      defaultProjectFallbackReady: true,
      handleNewThread,
      routeDraftId: null,
      routeThreadRef: null,
    });

    vi.mocked(useScratchProject).mockReturnValue({
      scratchWorkspaceRootFor: () => "/scratch",
      scratchEnvironmentId: () => EnvironmentId.make("local"),
      openScratchProject: vi.fn().mockResolvedValue(null),
      startScratchThread,
    });
  }

  const renderSidebar = () =>
    render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );

  it("has one New, and it starts an Auto thread", async () => {
    const startScratchThread = vi.fn();
    setUp(startScratchThread);
    await using screen = await renderSidebar();
    const nav = screen.getByRole("navigation", { name: "Sidebar menu" });
    expect(nav.getByRole("button", { name: /^New\b/ }).elements()).toHaveLength(1);
    await userEvent.click(screen.getByTestId("sidebar-nav-new"));
    expect(startScratchThread).toHaveBeenCalledExactlyOnceWith(EnvironmentId.make("local"), {
      kind: "auto",
    });
  });

  it("starts a thread in the current project from Shift+click", async () => {
    const startScratchThread = vi.fn();
    const handleNewThread = vi.fn().mockResolvedValue(null);
    setUp(startScratchThread, handleNewThread);
    await using screen = await renderSidebar();
    await userEvent.click(screen.getByTestId("sidebar-nav-new"), { modifiers: ["Shift"] });
    expect(startScratchThread).not.toHaveBeenCalled();
    expect(handleNewThread).toHaveBeenCalledExactlyOnceWith(
      scopeProjectRef(work.environmentId, work.id),
    );
  });

  it("lists a chat and project threads together", async () => {
    setUp();
    await using screen = await renderSidebar();
    await expect.element(screen.getByText("A chat")).toBeInTheDocument();
    await expect.element(screen.getByText("A task")).toBeInTheDocument();
    await expect.element(screen.getByText("Another task")).toBeInTheDocument();
    expect(screen.getByText(/hidden by filters/).elements()).toHaveLength(0);
  });

  it("hides project threads and counts them when Show is Chats", async () => {
    setUp();
    await using screen = await renderSidebar();
    await act(async () => setSidebarShow("chats"));
    await expect.element(screen.getByText("A chat")).toBeInTheDocument();
    await expect.element(screen.getByText("A task")).not.toBeInTheDocument();
    await expect.element(screen.getByText("Another task")).not.toBeInTheDocument();
    await expect.element(screen.getByText("2 threads hidden by filters")).toBeInTheDocument();
  });

  it("pages older settled chats in by chats only when Show is Chats", async () => {
    setUp();
    onTestFinished(() => void vi.mocked(useServerConfigs).mockReset());

    const settledTasks = Array.from({ length: 30 }, (_, index) =>
      makeThreadFixture({
        environmentId: work.environmentId,
        projectId: work.id,
        id: ThreadId.make(`settled-task-${index}`),
        title: `Settled task ${index}`,
        settledOverride: "settled",
        settledAt: "2026-01-01T00:00:00.000Z",
      }),
    );

    vi.mocked(useQuietThreadShells).mockReturnValue([chat, ...settledTasks]);
    // SAFETY: the sidebar reads only the config map's keys here.
    const serverConfig = {} as EnvironmentServerConfig;
    vi.mocked(useServerConfigs).mockReturnValue(new Map([[scratch.environmentId, serverConfig]]));
    vi.mocked(shelfHooks.useOlderSettledShelf).mockClear();
    vi.mocked(shelfHooks.useOlderSettledShelfGrowth).mockClear();
    await using screen = await renderSidebar();
    await act(async () => setSidebarShow("chats"));
    await expect.element(screen.getByText("A chat")).toBeInTheDocument();

    expect(vi.mocked(shelfHooks.useOlderSettledShelf).mock.lastCall?.[0].scopes).toEqual([
      { environmentId: "local", projectIds: [scratch.id] },
    ]);
    expect(vi.mocked(shelfHooks.useOlderSettledShelfGrowth).mock.lastCall?.[1]).toHaveLength(0);
  });

  it("keeps an unsent New draft listed under a chosen project scope", async () => {
    using stack = new DisposableStack();
    const initial = useComposerDraftStore.getState();
    stack.defer(() => useComposerDraftStore.setState(initial, true));
    const previousScope = useUiStateStore.getState().sidebarProjectScopeKeys;
    stack.defer(() => useUiStateStore.getState().setSidebarProjectScopeKeys(previousScope));
    setUp();
    const work2 = project("work2");
    vi.mocked(useProjects).mockReturnValue([scratch, work, work2]);
    const threadRef = scopeThreadRef(task.environmentId, task.id);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef });
    const draftId = DraftId.make("unsent-new-draft");
    initial.setProjectDraftThreadId(scopeProjectRef(scratch.environmentId, scratch.id), draftId, {
      threadId: ThreadId.make("unsent-new-draft-thread"),
      createdAt: "2026-01-02T00:00:00.000Z",
    });
    initial.setPrompt(draftId, "Unsent New message");
    useUiStateStore.getState().setSidebarProjectScopeKeys(["local:/projects/work"]);

    await using screen = await renderSidebar();

    await expect.element(screen.getByTestId("sidebar-draft-row")).toBeInTheDocument();
  });
});

// regression: #41549 a grouped project's folder New thread went to the primary copy
describe("sidebar project scope picker", () => {
  const modifier = isMacPlatform(navigator.platform) ? "Meta" : "Control";

  async function openPicker() {
    useUiStateStore.getState().setSidebarProjectScopeKeys([]);
    vi.mocked(useProjects).mockReturnValue([project("alpha"), project("beta"), project("gamma")]);

    const screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );

    const trigger = screen.getByRole("combobox", { name: /^Projects/ });
    await userEvent.click(trigger);
    await expect.element(screen.getByRole("option", { name: "alpha" })).toBeVisible();

    return {
      screen,
      trigger,
      async [Symbol.asyncDispose]() {
        useUiStateStore.getState().setSidebarProjectScopeKeys([]);
        await screen[Symbol.asyncDispose]();
      },
    };
  }

  const scopedNames = (trigger: { element(): Element }) =>
    (trigger.element().getAttribute("aria-label") ?? "")
      .replace(/^Projects:?\s*/, "")
      .split(", ")
      .filter(Boolean)
      .toSorted();

  it("replaces the scope on a plain click", async () => {
    await using picker = await openPicker();
    const { screen, trigger } = picker;
    await userEvent.click(screen.getByRole("option", { name: "alpha" }));
    await vi.waitFor(() => expect(scopedNames(trigger)).toEqual(["alpha"]));
    await userEvent.click(trigger);
    await userEvent.click(screen.getByRole("option", { name: "beta" }));
    await vi.waitFor(() => expect(scopedNames(trigger)).toEqual(["beta"]));
  });

  it.each<{ name: string; modifiers: ("Alt" | "Control" | "Meta")[] }>([
    { name: "Cmd/Ctrl", modifiers: [modifier] },
    { name: "Alt", modifiers: ["Alt"] },
  ])("$name+click toggles a project in the scope", async ({ modifiers }) => {
    await using picker = await openPicker();
    const { screen, trigger } = picker;
    await userEvent.click(screen.getByRole("option", { name: "alpha" }), { modifiers });
    await userEvent.click(screen.getByRole("option", { name: "beta" }), { modifiers });
    await vi.waitFor(() => expect(scopedNames(trigger)).toEqual(["alpha", "beta"]));
    await userEvent.click(screen.getByRole("option", { name: "alpha" }), { modifiers });
    await vi.waitFor(() => expect(scopedNames(trigger)).toEqual(["beta"]));
  });

  it("no longer toggles on Shift+click", async () => {
    await using picker = await openPicker();
    const { screen, trigger } = picker;
    await userEvent.click(screen.getByRole("option", { name: "alpha" }), { modifiers: ["Shift"] });
    await vi.waitFor(() => expect(scopedNames(trigger)).toEqual(["alpha"]));
    await userEvent.click(trigger);
    await userEvent.click(screen.getByRole("option", { name: "beta" }), { modifiers: ["Shift"] });
    await vi.waitFor(() => expect(scopedNames(trigger)).toEqual(["beta"]));
  });

  it.each([
    { name: "Cmd/Ctrl+Enter", chord: `{${modifier}>}{Enter}{/${modifier}}` },
    { name: "Alt+Enter", chord: "{Alt>}{Enter}{/Alt}" },
  ])("$name toggles the highlighted project", async ({ chord }) => {
    await using picker = await openPicker();
    const { trigger } = picker;
    await userEvent.keyboard("{ArrowDown}");
    await userEvent.keyboard(chord);
    await vi.waitFor(() => expect(scopedNames(trigger)).toHaveLength(1));
    await userEvent.keyboard("{ArrowDown}");
    await userEvent.keyboard(chord);
    await vi.waitFor(() => expect(scopedNames(trigger)).toHaveLength(2));
  });
});

// regression: #41549 a grouped project's folder New thread went to the primary copy
describe("sidebar project folder new thread", () => {
  it("starts in the copy of the viewed thread, as the new-thread shortcut does", async () => {
    groupByProject();
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled: true });
    const primary = EnvironmentId.make("local");
    const dev1 = EnvironmentId.make("dev1");

    const repositoryIdentity = {
      canonicalKey: "github.com/acme/demo-repo",
      locator: {
        source: "git-remote" as const,
        remoteName: "origin",
        remoteUrl: "https://github.com/acme/demo-repo.git",
      },
      displayName: "acme/demo-repo",
    };

    const primaryCopy = { ...project("demo-primary"), repositoryIdentity };

    const dev1Copy = {
      ...project("demo-dev1"),
      environmentId: dev1,
      repositoryIdentity,
    };

    vi.mocked(usePrimaryEnvironmentId).mockReturnValue(primary);
    vi.mocked(useConnectedEnvironmentIds).mockReturnValue([primary, dev1]);
    vi.mocked(useProjects).mockReturnValue([primaryCopy, dev1Copy]);

    const dev1Thread = makeThreadFixture({
      environmentId: dev1,
      id: ThreadId.make("dev1-thread"),
      projectId: dev1Copy.id,
      title: "dev1 work",
    });

    vi.mocked(useQuietThreadShells).mockReturnValue([dev1Thread]);
    const threadRef = scopeThreadRef(dev1, dev1Thread.id);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef });
    const dev1ProjectRef = scopeProjectRef(dev1, dev1Copy.id);
    const startThread = vi.fn().mockResolvedValue(null);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: dev1Thread,
      defaultProjectRef: dev1ProjectRef,
      defaultProjectFallbackReady: true,
      handleNewThread: startThread,
      routeDraftId: null,
      routeThreadRef: threadRef,
    });

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );

    await userEvent.click(screen.getByRole("button", { name: "New thread in acme/demo-repo" }));

    expect(startThread).toHaveBeenCalledExactlyOnceWith(dev1ProjectRef);
  });
});

// regression: #38623 unsent drafts are listed above threads but mod+1..9 skipped them
describe("sidebar numbered jumps", () => {
  it("numbers the unsent draft at the top before the threads below it", async () => {
    const initial = useComposerDraftStore.getState();
    using stack = new DisposableStack();
    stack.defer(() => useComposerDraftStore.setState(initial, true));
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    const web = project("web");
    vi.mocked(useProjects).mockReturnValue([web]);
    const thread = threadShell(web.id, 0);
    vi.mocked(useQuietThreadShells).mockReturnValue([thread]);
    const threadRef = scopeThreadRef(thread.environmentId, thread.id);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: null,
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn(),
      routeDraftId: null,
      routeThreadRef: threadRef,
    });
    const draftId = DraftId.make("unsent-draft");
    initial.setProjectDraftThreadId(scopeProjectRef(web.environmentId, web.id), draftId, {
      threadId: ThreadId.make("unsent-draft-thread"),
      createdAt: "2026-01-02T00:00:00.000Z",
    });
    initial.setPrompt(draftId, "Unsent prompt");

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );

    const draftRow = screen.getByTestId("sidebar-draft-row");
    await expect.element(draftRow).toBeInTheDocument();
    await expect.element(screen.getByText("Thread 0").first()).toBeInTheDocument();
    await userEvent.keyboard("{Control>}");
    await expect.element(screen.getByText("Ctrl+1")).toBeVisible();
    await expect.element(draftRow.getByText("Ctrl+1")).toBeVisible();
    await expect.element(screen.getByText("Ctrl+2")).toBeVisible();
    await userEvent.keyboard("{/Control}");

    // Previous thread from the open thread steps up to the draft above it.
    await userEvent.keyboard("{Control>}{Shift>}{BracketLeft}{/Shift}{/Control}");
    await vi.waitFor(() =>
      expect(screen.router!.state.location.pathname).toBe(`/draft/${draftId}`),
    );
    await userEvent.keyboard("{Control>}2{/Control}");
    await vi.waitFor(() =>
      expect(screen.router!.state.location.pathname).not.toBe(`/draft/${draftId}`),
    );
    await userEvent.keyboard("{Control>}1{/Control}");
    await vi.waitFor(() =>
      expect(screen.router!.state.location.pathname).toBe(`/draft/${draftId}`),
    );
  });
});

function threadShell(projectId: ProjectId, index: number): EnvironmentThreadShell {
  return makeThreadFixture({
    environmentId: EnvironmentId.make("local"),
    id: ThreadId.make(`thread-${index}`),
    projectId,
    title: `Thread ${index}`,
  });
}

describe("sidebar render isolation", () => {
  // regression: #33100 Cmd+J re-rendered every sidebar row, which took hundreds of ms with many threads
  it("does not re-render thread rows when a quick Mod shortcut opens and focuses the terminal", async () => {
    using stack = new DisposableStack();
    const activeProject = project("active");
    const threads = Array.from({ length: 5 }, (_, index) => threadShell(activeProject.id, index));

    const routeThreadRef: ScopedThreadRef = {
      environmentId: activeProject.environmentId,
      threadId: threads[0]!.id,
    };

    threads.unshift(threadShell(activeProject.id, 100));
    // A real wall-clock minute tick mid-test re-renders every row and reads as a leak.
    vi.mocked(useNowMinute).mockReturnValue("2026-01-01T00:00");
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef: routeThreadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef,
    });
    const terminal = document.createElement("div");
    terminal.dataset.terminalOwner = "drawer";
    const terminalInput = document.createElement("textarea");
    terminal.append(terminalInput);
    document.body.append(terminal);
    stack.defer(() => terminal.remove());
    stack.defer(() => useTerminalUiStateStore.getState().setTerminalOpen(routeThreadRef, false));

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );

    await expect.element(screen.getByText("Thread 4").first()).toBeInTheDocument();
    const rowRenders = () => vi.mocked(SortableThreadRow).mock.calls.length;

    using _timers = fakeTimers();
    const modifier = isMacPlatform(navigator.platform) ? "Meta" : "Control";
    const beforeShortcut = rowRenders();
    await userEvent.keyboard(`{${modifier}>}`);
    await act(() => useTerminalUiStateStore.getState().setTerminalOpen(routeThreadRef, true));
    await act(() => terminalInput.focus());
    await userEvent.keyboard(`{/${modifier}}`);
    await act(() => terminalInput.blur());
    expect(
      rowRenders() - beforeShortcut,
      "thread rows re-rendered while opening the terminal with a quick Mod shortcut",
    ).toBe(0);

    const jumpLabelsSince = (start: number) =>
      vi
        .mocked(SortableThreadRow)
        .mock.calls.slice(start)
        .map(([props]) => props.jumpLabel)
        .filter((label) => label !== null);

    const beforeHold = rowRenders();
    await userEvent.keyboard(`{${modifier}>}`);
    await act(() => vi.advanceTimersByTime(THREAD_JUMP_HINT_SHOW_DELAY_MS));
    expect(jumpLabelsSince(beforeHold), "holding Mod showed no jump hints").toHaveLength(2);
    const beforeRelease = rowRenders();
    await userEvent.keyboard(`{/${modifier}}`);
    expect(rowRenders()).toBeGreaterThan(beforeRelease);
    expect(jumpLabelsSince(beforeRelease)).toEqual([]);
  });
});

describe("sidebar thread rename", () => {
  // regression: #35151 an untouched rename wrote back the title it opened with over a newer one
  it.each(["{Enter}", "{Tab}"])(
    "ending an untouched rename with %s keeps a title that arrived while it was open",
    async (finish) => {
      const activeProject = project("active");

      const routeThreadRef: ScopedThreadRef = {
        environmentId: activeProject.environmentId,
        threadId: ThreadId.make("thread-0"),
      };

      const shellTitled = (title: string) => ({ ...threadShell(activeProject.id, 0), title });
      const updateMetadata = vi.fn().mockResolvedValue(AsyncResult.success(undefined));
      vi.mocked(useOrchestrationCommand).mockReturnValue(updateMetadata);
      vi.mocked(readEnvironmentScope).mockReturnValue(true);
      vi.mocked(useEnvironmentScope).mockReturnValue(true);
      vi.mocked(useProjects).mockReturnValue([activeProject]);
      vi.mocked(useQuietThreadShells).mockReturnValue([shellTitled("Fix the login redirect")]);
      vi.mocked(useThreadRouteTarget).mockReturnValue({
        kind: "server",
        threadRef: routeThreadRef,
      });
      vi.mocked(useHandleNewThread).mockReturnValue({
        activeDraftThread: null,
        activeThread: null,
        defaultProjectRef: {
          environmentId: activeProject.environmentId,
          projectId: activeProject.id,
        },
        defaultProjectFallbackReady: true,
        handleNewThread: vi.fn().mockResolvedValue(null),
        routeDraftId: null,
        routeThreadRef,
      });

      const tree = () => (
        <SidebarProvider>
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </SidebarProvider>
      );

      await using screen = await render(tree());
      await userEvent.dblClick(screen.getByText("Fix the login redirect").first());
      const input = screen.getByRole("textbox", { name: "Thread title" });
      await expect.element(input).toHaveValue("Fix the login redirect");

      vi.mocked(useQuietThreadShells).mockReturnValue([shellTitled("Generated title")]);
      await screen.rerender(tree());
      await userEvent.keyboard(finish);

      await expect.element(input).not.toBeInTheDocument();
      expect(updateMetadata).not.toHaveBeenCalled();
    },
  );
});

describe("sidebar thread click", () => {
  // regression: #40715 macOS counts quick clicks on different rows, so the next row got detail 2 and was ignored
  it("opens another thread when the click arrives with a double-click count", async () => {
    const activeProject = project("active");
    const threads = [threadShell(activeProject.id, 0), threadShell(activeProject.id, 1)];

    const routeThreadRef: ScopedThreadRef = {
      environmentId: activeProject.environmentId,
      threadId: threads[0]!.id,
    };

    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef: routeThreadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef,
    });

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
      { router: "/local/thread-0" },
    );

    const navigate = vi.spyOn(screen.router!, "navigate").mockResolvedValue(undefined);

    const openRow = screen.getByText("Thread 0").first().element();
    await act(() => {
      openRow.dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true, detail: 2 }),
      );
    });
    expect(navigate).not.toHaveBeenCalled();

    const row = screen.getByText("Thread 1").first().element();
    await act(() => {
      row.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 2 }));
    });

    expect(navigate).toHaveBeenCalledWith(
      expect.objectContaining({ params: expect.objectContaining({ threadId: "thread-1" }) }),
    );
  });
});

describe("sidebar thread menu", () => {
  it("tells the menu whether the keyboard opened it", async () => {
    const activeProject = project("active");
    const thread = threadShell(activeProject.id, 0);
    const threadRef = { environmentId: activeProject.environmentId, threadId: thread.id };
    const show = vi.fn().mockResolvedValue(null);
    vi.mocked(readLocalApi).mockReturnValue(contextMenuApi(show));
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue([thread]);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: threadRef,
    });

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );

    const row = screen.getByText("Thread 0").first();
    await expect.element(row).toBeInTheDocument();
    row.element().closest<HTMLElement>("[data-sidebar-row]")!.focus();
    await userEvent.keyboard("{Shift>}{F10}{/Shift}");
    await vi.waitFor(() => expect(show).toHaveBeenCalledTimes(1));
    expect(show.mock.lastCall?.[2]).toBe("keyboard");
    await userEvent.click(row, { button: "right" });
    await vi.waitFor(() => expect(show).toHaveBeenCalledTimes(2));
    expect(show.mock.lastCall?.[2]).toBe("mouse");
  });
});

function MobileSheetProbe() {
  const { openMobile, setOpenMobile } = useSidebar();

  return (
    <button type="button" onClick={() => setOpenMobile(true)}>
      {openMobile ? "Sheet open" : "Sheet closed"}
    </button>
  );
}

async function usePhoneViewport() {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(390, 844);

  return { [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height) };
}

describe("sidebar thread menu on a phone", () => {
  it("closes the sheet when New thread on branch starts the thread", async () => {
    await using _viewport = await usePhoneViewport();
    const activeProject = project("active");

    const thread = makeThreadFixture({
      environmentId: EnvironmentId.make("local"),
      id: ThreadId.make("thread-branch"),
      projectId: activeProject.id,
      title: "Branch thread",
      branch: "feature/login",
    });

    const threadRef = { environmentId: activeProject.environmentId, threadId: thread.id };
    const show = vi.fn().mockResolvedValue("new-thread-on-branch");
    const startThread = vi.fn().mockResolvedValue(null);
    vi.mocked(readLocalApi).mockReturnValue(contextMenuApi(show));
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue([thread]);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: startThread,
      routeDraftId: null,
      routeThreadRef: threadRef,
    });

    await using screen = await render(
      <SidebarProvider>
        <MobileSheetProbe />
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );

    await userEvent.click(screen.getByRole("button", { name: "Sheet closed" }));
    await expect.element(screen.getByRole("button", { name: "Sheet open" })).toBeInTheDocument();
    await userEvent.click(screen.getByText("Branch thread").first(), { button: "right" });
    await vi.waitFor(() => expect(startThread).toHaveBeenCalledTimes(1));
    expect(startThread.mock.lastCall?.[1]).toMatchObject({ branch: "feature/login" });
    await expect.element(screen.getByRole("button", { name: "Sheet closed" })).toBeInTheDocument();
  });

  it("closes the sheet when Add project opens the picker, as New thread does", async () => {
    await using _viewport = await usePhoneViewport();
    vi.mocked(useProjects).mockReturnValue([]);
    vi.mocked(useQuietThreadShells).mockReturnValue([]);
    vi.mocked(useThreadRouteTarget).mockReturnValue(null);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: null,
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: null,
    });
    vi.mocked(openCommandPalette).mockClear();

    await using screen = await render(
      <SidebarProvider>
        <MobileSheetProbe />
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );

    await userEvent.click(screen.getByRole("button", { name: "Sheet closed" }));
    await userEvent.click(screen.getByRole("button", { name: "Add project" }));
    expect(openCommandPalette).toHaveBeenCalledExactlyOnceWith({ open: "add-project" });
    await expect.element(screen.getByRole("button", { name: "Sheet closed" })).toBeInTheDocument();
  });
});

describe("sidebar selection menu", () => {
  it("counts only the selected threads Settle will settle", async () => {
    const activeProject = project("active");
    const activeThread = threadShell(activeProject.id, 0);

    const settledThread = makeThreadFixture({
      environmentId: activeProject.environmentId,
      projectId: activeProject.id,
      id: ThreadId.make("thread-1"),
      title: "Thread 1",
      settledOverride: "settled",
      settledAt: "2026-01-01T00:00:00.000Z",
    });

    const settledRef = { environmentId: activeProject.environmentId, threadId: settledThread.id };
    const show = vi.fn().mockResolvedValue(null);
    vi.mocked(readLocalApi).mockReturnValue(contextMenuApi(show));
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue([activeThread, settledThread]);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef: settledRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: settledRef,
    });

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );

    await expect.element(screen.getByText("Thread 1").first()).toBeInTheDocument();
    const selection = useThreadSelectionStore.getState();
    selection.clearSelection();
    selection.toggleThread(
      scopedThreadKey(scopeThreadRef(activeProject.environmentId, activeThread.id)),
    );
    selection.toggleThread(scopedThreadKey(settledRef));
    await userEvent.click(screen.getByText("Thread 0").first(), { button: "right" });
    await vi.waitFor(() => expect(show).toHaveBeenCalledTimes(1));
    const settleItem = show.mock.lastCall?.[0].find((item: { id: string }) => item.id === "settle");
    expect(settleItem?.label).toBe("Settle (1)");
    selection.clearSelection();
  });
});

describe("sidebar settled pagination", () => {
  it("keeps the viewport in place when showing more settled threads", async () => {
    using stack = new DisposableStack();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());
    const focusController = createWorkspaceFocusController(document);
    stack.defer(() => focusController.dispose());
    let loading = false;
    const originalShelf = vi.mocked(shelfHooks.useOlderSettledShelf).getMockImplementation()!;

    using _shelf = vi.spyOn(shelfHooks, "useOlderSettledShelf").mockImplementation((input) => ({
      ...originalShelf(input),
      loading,
      retry: () => {
        loading = true;
      },
    }));

    const activeProject = project("active");

    const threads = Array.from({ length: 70 }, (_, index) =>
      makeThreadFixture({
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
        id: ThreadId.make(`settled-${index}`),
        title: `Settled thread ${index}`,
        settledOverride: "settled",
        settledAt: "2026-01-01T00:00:00.000Z",
      }),
    );

    threads.unshift(threadShell(activeProject.id, 100));
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useThreadRouteTarget).mockReturnValue({
      kind: "server",
      threadRef: { environmentId: activeProject.environmentId, threadId: threads[0]!.id },
    });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: { environmentId: activeProject.environmentId, threadId: threads[0]!.id },
    });

    // No scratchWorkspaceRoot: the environment has no scratch root.
    const serverConfig: Partial<EnvironmentServerConfig> = { shellThreadFamilies: false };

    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [
          activeProject.environmentId,
          // SAFETY: the sidebar reads only scratchWorkspaceRoot and shellThreadFamilies from this config.
          serverConfig as EnvironmentServerConfig,
        ],
      ]),
    );

    await using screen = await render(
      <SidebarProvider
        {...workspaceAreaProps("sidebar", 0, "Threads")}
        style={{ height: 400, minHeight: 400 }}
      >
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );

    const shelf = screen.container.querySelector<HTMLElement>(
      '[data-sidebar-row="shelf:settled"]',
    )!;

    if (shelf.getAttribute("aria-expanded") === "false") await act(() => shelf.click());
    const more = screen.getByRole("button", { name: "Show 25 more", exact: true });
    await expect.element(more).toBeInTheDocument();
    // SAFETY: the locator was found by the button role.
    const moreButton = more.element() as HTMLButtonElement;
    const viewport = moreButton.closest<HTMLElement>('[data-slot="scroll-area-viewport"]')!;
    viewport.style.height = "300px";
    viewport.style.maxHeight = "300px";
    moreButton.scrollIntoView({ block: "nearest" });
    const before = viewport.scrollTop;
    expect(before).toBeGreaterThan(0);
    moreButton.focus({ preventScroll: true });
    await act(() => moreButton.click());
    await expect
      .element(screen.getByRole("button", { name: "Loading", exact: true }))
      .toBeInTheDocument();
    await expect
      .element(screen.getByRole("button", { name: "Loading", exact: true }))
      .toHaveFocus();
    expect(viewport.scrollTop).toBe(before);
    const loadedRows = screen.container.querySelectorAll("[data-thread-item]").length;
    await act(() => moreButton.click());
    expect(screen.container.querySelectorAll("[data-thread-item]")).toHaveLength(loadedRows);
  });
});

describe("sidebar view", () => {
  async function renderSidebarView(threads: readonly ReturnType<typeof makeThreadFixture>[]) {
    groupByProject();
    const previousSettings = getClientSettings();
    onTestFinished(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    const environmentId = EnvironmentId.make("local");
    const demo = project("demo");

    vi.mocked(usePrimaryEnvironmentId).mockReturnValue(environmentId);
    vi.mocked(useConnectedEnvironmentIds).mockReturnValue([environmentId]);
    vi.mocked(useProjects).mockReturnValue([demo]);
    vi.mocked(useQuietThreadShells).mockReturnValue([...threads]);
    vi.mocked(useThreadRouteTarget).mockReturnValue(null);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: scopeProjectRef(environmentId, demo.id),
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: null,
    });

    return render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
  }

  const thread = (id: string, overrides: Parameters<typeof makeThreadFixture>[0] = {}) =>
    makeThreadFixture({
      environmentId: EnvironmentId.make("local"),
      projectId: ProjectId.make("demo"),
      id: ThreadId.make(id),
      title: id,
      ...overrides,
    });

  it("keeps project folders open: the header has no fold", async () => {
    await using screen = await renderSidebarView([thread("demo work")]);

    const folder = screen.getByTestId("sidebar-project-folder");
    await expect.element(folder).toBeVisible();
    expect(folder.element().querySelector("[aria-expanded]")).toBeNull();

    await userEvent.click(folder.getByText("demo", { exact: true }));

    await expect.element(screen.getByText("demo work")).toBeVisible();
  });

  it("nests each thread under its branch line, which folds", async () => {
    await using screen = await renderSidebarView([
      thread("first on feature", { branch: "feature/x" }),
      thread("second on feature", { branch: "feature/x" }),
      thread("alone on main", { branch: "main" }),
    ]);

    const branch = screen.getByRole("button", { name: "Branch feature/x, 2 threads" });
    await expect.element(branch).toHaveAttribute("aria-expanded", "true");
    await expect.element(screen.getByText("second on feature")).toBeVisible();
    expect(document.querySelectorAll('[data-testid="sidebar-branch-line"]')).toHaveLength(2);

    await userEvent.click(branch);

    await expect.element(branch).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByText("second on feature").query()).toBeNull();
    await expect.element(screen.getByText("alone on main")).toBeVisible();
  });

  it("moves a running thread out of its project folder into Working", async () => {
    onTestFinished(() => window.localStorage.removeItem("t3code:sidebar:working-expanded"));

    await using screen = await renderSidebarView([
      thread("idle work"),
      thread("running work", {
        runtime: {
          status: "running",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          activeRunId: null,
          lastError: null,
          updatedAt: "2026-03-29T00:00:10.000Z",
        },
      }),
    ]);

    // Working starts folded, so a running row still in its folder would show here.
    await expect.element(screen.getByText("idle work")).toBeVisible();
    expect(screen.getByText("running work").query()).toBeNull();

    const working = screen.getByTestId("sidebar-working-shelf-toggle");
    await userEvent.click(working);

    await expect.element(screen.getByText("running work")).toBeVisible();
  });
});
