import appCss from "../index.css?inline";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import * as ThreadUndo from "@t3tools/client-runtime/state/thread-undo";
import { secondTick } from "@t3tools/client-runtime/clock";
import { sortSettledThreads } from "@t3tools/client-runtime/state/thread-sort";
import * as shelfHooks from "../state/olderSettledShelf";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { IssueTrackerKind } from "@t3tools/contracts/issue";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { resolveSidebarRowLayout } from "./sidebar/sidebarRowLayout";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import * as Match from "effect/Match";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { useState } from "react";

import { act, fakeTimers, render, stubGlobal } from "../../test/render";
import { openCommandPalette } from "../commandPaletteBus";
import { DraftId, useComposerDraftStore } from "../composerDraftStore";
import { makeThreadFixture } from "../test-fixtures";
import { useHandleNewThread } from "../hooks/useHandleNewThread";
import { useNowMinute } from "../hooks/useNowMinute";
import { useNowSecond } from "../hooks/useNowSecond";
import { useScratchProject } from "../hooks/useScratchProject";
import { __setClientSettingsForTests, getClientSettings } from "../hooks/useSettings";
import { useThreadRouteTarget } from "../hooks/useThreadRouteTarget";
import { I18nProvider } from "../i18n/I18nProvider";
import {
  readEnvironmentServerConfigLoaded,
  readThreadShell,
  useProjects,
  useQuietThreadShells,
  useServerConfigEnvironmentIds,
  useServerConfigs,
} from "../state/entities";
import { projectFaviconUrlAtom } from "../state/assets";
import {
  useConnectedEnvironmentIds,
  useEnvironmentIdentities,
  usePrimaryEnvironmentId,
} from "../state/environments";
import { readLocalApi } from "../localApi";
import { readEnvironmentScope, useEnvironmentScope } from "../state/session";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { useThreadRunningTerminalIds } from "../state/terminalSessions";
import { useTerminalUiStateStore } from "../terminalUiStateStore";
import { useUiStateStore } from "../uiStateStore";
import { useThreadSelectionStore } from "../threadSelectionStore";
import { useMoveProject } from "../projectNesting";
import type { Project } from "../types";
import Sidebar from "./Sidebar";
import { THREAD_JUMP_HINT_SHOW_DELAY_MS } from "./Sidebar.logic";
import { SortableThreadRow } from "./sidebar/SidebarThreadRow";
import {
  resetSidebarFilters,
  setSidebarGroupBy,
  setSidebarShow,
} from "./sidebar/sidebarViewFilter";
import { SharedTooltipProvider } from "./ui/shared-tooltip";
import { SidebarProvider } from "./ui/sidebar";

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
vi.mock("../state/assets", { spy: true });
vi.mock("@t3tools/client-runtime/state/thread-sort", { spy: true });
vi.mock("../state/entities", { spy: true });

vi.mock("../state/environments", { spy: true });

vi.mock("../hooks/useHandleNewThread", { spy: true });

vi.mock("../hooks/useNowMinute", { spy: true });

vi.mock("../hooks/useNowSecond", { spy: true });

vi.mock("../hooks/useScratchProject", { spy: true });

vi.mock("../hooks/useThreadRouteTarget", { spy: true });

vi.mock("./sidebar/SidebarThreadRow", { spy: true });

vi.mock("../state/session", { spy: true });

vi.mock("../state/use-orchestration-command", { spy: true });

vi.mock("../localApi", { spy: true });

vi.mock("../state/terminalSessions", { spy: true });

vi.mock("../projectNesting", { spy: true });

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
    onTestFinished(() => void vi.mocked(useServerConfigEnvironmentIds).mockReset());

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
    vi.mocked(useServerConfigEnvironmentIds).mockReturnValue(new Set([scratch.environmentId]));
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

it("offers a way back when the environment filter hides every thread", async () => {
  using stack = new DisposableStack();
  const ui = useUiStateStore.getState();
  stack.defer(() => useUiStateStore.setState(ui, true));
  const local = project("web");
  const remote = { ...project("api"), environmentId: EnvironmentId.make("remote") };
  useUiStateStore.setState({
    sidebarProjectScopeKeys: [],
    sidebarExcludedEnvironmentIds: [local.environmentId],
  });
  vi.mocked(useEnvironmentIdentities).mockReturnValue([
    { environmentId: local.environmentId, label: "Laptop" },
    { environmentId: remote.environmentId, label: "Studio" },
  ]);
  vi.mocked(useProjects).mockReturnValue([local, remote]);
  vi.mocked(useQuietThreadShells).mockReturnValue([threadShell(local.id, 0)]);
  stack.defer(() => vi.mocked(useEnvironmentIdentities).mockRestore());
  stack.defer(() => vi.mocked(useProjects).mockRestore());
  stack.defer(() => vi.mocked(useQuietThreadShells).mockRestore());

  await using screen = await render(
    <SidebarProvider>
      <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
    </SidebarProvider>,
  );
  await expect
    .element(screen.getByText("No threads in the selected environments"))
    .toBeInTheDocument();
  await screen.getByRole("button", { name: "Show all environments" }).click();
  await expect.element(screen.getByText("Thread 0").first()).toBeInTheDocument();
  expect(useUiStateStore.getState().sidebarExcludedEnvironmentIds).toEqual([]);
});

// regression: #33251 opening a thread outside the project filter reset it to All projects
it("keeps unrelated projects filtered out when a thread outside the filter opens", async () => {
  using stack = new DisposableStack();
  const ui = useUiStateStore.getState();
  stack.defer(() => useUiStateStore.setState(ui, true));
  const [filtered, opened, unrelated] = [project("web"), project("api"), project("docs")];
  useUiStateStore.setState({
    sidebarProjectScopeKeys: [`local:${filtered.workspaceRoot}`],
    sidebarExcludedEnvironmentIds: [],
  });
  const openedThread = threadShell(opened.id, 1);
  vi.mocked(useProjects).mockReturnValue([filtered, opened, unrelated]);
  vi.mocked(useQuietThreadShells).mockReturnValue([
    threadShell(filtered.id, 0),
    openedThread,
    threadShell(unrelated.id, 2),
  ]);
  vi.mocked(useThreadRouteTarget).mockReturnValue(null);
  stack.defer(() => vi.mocked(useProjects).mockRestore());
  stack.defer(() => vi.mocked(useQuietThreadShells).mockRestore());
  stack.defer(() => vi.mocked(useThreadRouteTarget).mockRestore());
  const routeReveal = { observedKey: null, pendingKey: null };
  const sidebar = () => (
    <SidebarProvider>
      <Sidebar routeReveal={routeReveal} />
    </SidebarProvider>
  );

  await using screen = await render(sidebar());
  await expect.element(screen.getByText("Thread 0").first()).toBeInTheDocument();
  await expect.element(screen.getByText("Thread 1")).not.toBeInTheDocument();
  await expect.element(screen.getByText("Thread 2")).not.toBeInTheDocument();

  vi.mocked(useThreadRouteTarget).mockReturnValue({
    kind: "server",
    threadRef: scopeThreadRef(openedThread.environmentId, openedThread.id),
  });
  await screen.rerender(sidebar());
  await expect.element(screen.getByText("Thread 1").first()).toBeInTheDocument();
  expect(useUiStateStore.getState().sidebarProjectScopeKeys).not.toEqual([]);
  await expect.element(screen.getByText("Thread 2")).not.toBeInTheDocument();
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
    expect(rowRenders() - beforeHold, "rows without a jump hint re-rendered").toBe(2);
    const beforeRelease = rowRenders();
    await userEvent.keyboard(`{/${modifier}}`);
    expect(rowRenders()).toBeGreaterThan(beforeRelease);
    expect(jumpLabelsSince(beforeRelease)).toEqual([]);
  });

  it("reuses the sorted Settled shelf while only an active thread changes", async () => {
    const activeProject = project("active");
    const active = threadShell(activeProject.id, 0);
    const settled = Array.from({ length: 40 }, (_, index) => ({
      ...threadShell(activeProject.id, index + 1),
      settledOverride: "settled" as const,
      settledAt: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
    }));
    vi.mocked(useNowMinute).mockReturnValue("2026-01-01T00:00");
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue([active, ...settled]);
    await using _restore = {
      [Symbol.asyncDispose]: async () => {
        vi.mocked(useNowMinute).mockReset();
        vi.mocked(useProjects).mockReset();
        vi.mocked(useQuietThreadShells).mockReset();
      },
    };
    const ui = () => (
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>
    );
    await using screen = await render(ui());
    await expect.element(screen.getByText("Thread 0").first()).toBeInTheDocument();

    const sortsBefore = vi.mocked(sortSettledThreads).mock.calls.length;
    const readsBefore = vi.mocked(useQuietThreadShells).mock.calls.length;
    for (let tick = 1; tick <= 5; tick += 1) {
      vi.mocked(useQuietThreadShells).mockReturnValue([
        { ...active, runningSubagentCount: tick },
        ...settled,
      ]);
      await screen.rerender(ui());
    }
    expect(vi.mocked(useQuietThreadShells).mock.calls.length - readsBefore).toBeGreaterThan(4);
    expect(
      vi.mocked(sortSettledThreads).mock.calls.length - sortsBefore,
      "redundant settled sorts while only an active thread changed",
    ).toBe(0);

    const resettled = { ...settled[0]!, settledAt: "2026-01-02T00:00:00.000Z" };
    vi.mocked(useQuietThreadShells).mockReturnValue([active, resettled, ...settled.slice(1)]);
    await screen.rerender(ui());
    const resorts = vi.mocked(sortSettledThreads).mock.results.slice(sortsBefore);
    expect(resorts).toHaveLength(1);
    expect(resorts[0]?.value[0]).toBe(resettled);
  });

  it("virtualizes a large projects menu, isolates thread rows, and defers offscreen and flyby favicons", async () => {
    using stack = new DisposableStack();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());

    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, sidebarProjectSortOrder: "manual" });

    const previousScopeKeys = useUiStateStore.getState().sidebarProjectScopeKeys;
    useUiStateStore.getState().setSidebarProjectScopeKeys([]);
    stack.defer(() => useUiStateStore.getState().setSidebarProjectScopeKeys(previousScopeKeys));

    const projects = Array.from({ length: 120 }, (_, index) =>
      project(`project-${String(index).padStart(3, "0")}`),
    );
    const threads = Array.from({ length: 4 }, (_, index) => threadShell(projects[0]!.id, index));
    const routeThreadRef: ScopedThreadRef = {
      environmentId: projects[0]!.environmentId,
      threadId: threads[0]!.id,
    };

    vi.mocked(useNowMinute).mockReturnValue("2026-01-01T00:00");
    vi.mocked(useProjects).mockReturnValue(projects);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef: routeThreadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: projects[0]!.environmentId,
        projectId: projects[0]!.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef,
    });
    vi.mocked(projectFaviconUrlAtom).mockClear();
    stack.defer(() => {
      vi.mocked(useNowMinute).mockReset();
      vi.mocked(useProjects).mockReset();
      vi.mocked(useQuietThreadShells).mockReset();
      vi.mocked(useThreadRouteTarget).mockReset();
      vi.mocked(useHandleNewThread).mockReset();
    });

    await using screen = await render(
      <SidebarProvider>
        <div className="flex h-[640px] w-72 min-w-0 flex-col overflow-hidden">
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </div>
      </SidebarProvider>,
    );
    await expect.element(screen.getByText("Thread 3").first()).toBeInTheDocument();

    const requestedMenuProjectCwds = () =>
      new Set(
        vi
          .mocked(projectFaviconUrlAtom)
          .mock.calls.map(([target]) => target.cwd)
          .filter((cwd) => cwd !== projects[0]!.workspaceRoot),
      );
    expect(requestedMenuProjectCwds().size).toBe(0);

    const rowRenders = () => vi.mocked(SortableThreadRow).mock.calls.length;
    const beforeOpen = rowRenders();
    await userEvent.click(screen.getByRole("combobox", { name: "Projects", exact: true }));
    const searchInput = page.getByPlaceholder("Search projects...");
    await expect.element(searchInput).toBeVisible();

    await vi.waitFor(() => {
      const items = document.querySelectorAll('[data-slot="combobox-item"]');
      expect(items.length).toBeGreaterThan(0);
      expect(items.length).toBeLessThan(35);
      expect(requestedMenuProjectCwds().size).toBeGreaterThan(0);
    });
    expect(rowRenders() - beforeOpen, "opening Projects menu re-rendered thread rows").toBe(0);

    const mountedOnOpen = document.querySelectorAll('[data-slot="combobox-item"]');
    expect(mountedOnOpen[0]?.getAttribute("aria-setsize")).toBe("122");
    expect(requestedMenuProjectCwds().size).toBeLessThan(mountedOnOpen.length);

    // Highlight an early option via keyboard before manually scrolling far away;
    // aria-activedescendant must keep resolving to that same mounted option.
    const searchInputEl = searchInput.element() as HTMLInputElement;
    await userEvent.keyboard("{ArrowDown}");
    let activeIdBeforeScroll = "";
    await vi.waitFor(() => {
      const activeId = searchInputEl.getAttribute("aria-activedescendant");
      expect(activeId).toBeTruthy();
      const activeOption = document.getElementById(activeId!);
      expect(activeOption?.textContent).toContain("project-000");
      activeIdBeforeScroll = activeId!;
    });

    // Jumping past middle rows settles on the destination without fetching skipped rows.
    const listRoot = document.querySelector<HTMLElement>('[data-slot="combobox-list"]')!;
    const scrollEl = Array.from(listRoot.querySelectorAll<HTMLElement>("*")).find(
      (element) => element.scrollHeight > element.clientHeight,
    )!;
    await act(() => {
      scrollEl.scrollTop = 960;
      scrollEl.dispatchEvent(new Event("scroll"));
      scrollEl.scrollTop = 2560;
      scrollEl.dispatchEvent(new Event("scroll"));
    });

    await vi.waitFor(() => {
      const hasDeepLoaded = Array.from(requestedMenuProjectCwds()).some((cwd) => {
        const match = /^\/projects\/project-(\d+)$/.exec(cwd);
        return match !== null && Number(match[1]) >= 65;
      });
      expect(hasDeepLoaded).toBe(true);
    });
    expect(requestedMenuProjectCwds().has("/projects/project-030")).toBe(false);
    expect(searchInputEl.getAttribute("aria-activedescendant")).toBe(activeIdBeforeScroll);
    const activeOptionAfterScroll = document.getElementById(activeIdBeforeScroll);
    expect(activeOptionAfterScroll).not.toBeNull();
    expect(activeOptionAfterScroll?.textContent).toContain("project-000");
    // Only the active row stays pinned offscreen; neighboring top rows still unmount.
    expect(
      Array.from(document.querySelectorAll('[data-slot="combobox-item"]')).some((item) =>
        item.textContent?.includes("project-002"),
      ),
    ).toBe(false);

    // Search stays isolated from thread rows, commits via Enter, and deep reopen skips row 0..5.
    const beforeSearch = rowRenders();
    await userEvent.type(searchInput, "project-095");
    await expect.element(page.getByText("project-095")).toBeVisible();
    expect(rowRenders() - beforeSearch, "searching projects re-rendered thread rows").toBe(0);
    await userEvent.keyboard("{Enter}");
    await expect.element(searchInput).not.toBeInTheDocument();
    expect(useUiStateStore.getState().sidebarProjectScopeKeys).toEqual([
      "local:/projects/project-095",
    ]);

    vi.mocked(projectFaviconUrlAtom).mockClear();
    await userEvent.click(screen.getByRole("combobox", { name: "Projects: project-095" }));
    const reopenedSearch = page.getByPlaceholder("Search projects...");
    await expect.element(page.getByText("project-095")).toBeVisible();
    await vi.waitFor(() => expect(requestedMenuProjectCwds().size).toBeGreaterThan(0));
    expect(requestedMenuProjectCwds().has("/projects/project-002")).toBe(false);

    await userEvent.type(reopenedSearch, "project-001");
    await expect.element(page.getByText("project-001")).toBeVisible();
    await userEvent.clear(reopenedSearch);
    await expect.element(page.getByText("project-095")).toBeVisible();

    // Alt+Enter, not Shift+Enter, toggles a project into the scope here.
    await userEvent.keyboard("{ArrowDown}{Alt>}{Enter}{/Alt}");
    await vi.waitFor(() =>
      expect(useUiStateStore.getState().sidebarProjectScopeKeys).toEqual([
        "local:/projects/project-095",
        "local:/projects/project-096",
      ]),
    );
    await expect.element(reopenedSearch).toBeVisible();
  });

  it("only re-renders affected thread rows when switching threads", async () => {
    // Keep visibility subscriptions fixed while counting route-driven renders.
    using _observer = stubGlobal("IntersectionObserver", undefined);
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, sidebarWorkingShelfEnabled: false });

    const activeProject = project("active");

    const threads = ["aa", "ba", "ca", "da"].map((activeOrderKey, index) => ({
      ...threadShell(activeProject.id, index),
      activeOrderKey,
    }));

    const keys = threads.map((thread) =>
      scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
    );

    const settledThread = threads[1]!;
    const selection = useThreadSelectionStore.getState();
    selection.clearSelection();
    stack.defer(() => selection.clearSelection());
    stack.defer(() => ThreadUndo.invalidate("settle", keys[1]!));

    const settle = vi.fn().mockResolvedValue(AsyncResult.success(undefined));
    vi.mocked(useNowMinute).mockReturnValue("2026-01-01T00:00");
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useThreadRouteTarget).mockReset();
    vi.mocked(useServerConfigEnvironmentIds).mockReturnValue(
      new Set([activeProject.environmentId]),
    );
    vi.mocked(readEnvironmentServerConfigLoaded).mockReturnValue(true);
    vi.mocked(useOrchestrationCommand).mockReturnValue(settle);
    vi.mocked(readThreadShell).mockImplementation((ref) =>
      ref.threadId === settledThread.id && settle.mock.calls.length > 0
        ? { ...settledThread, settledOverride: "settled", settledAt: settledThread.createdAt }
        : (threads.find((thread) => thread.id === ref.threadId) ?? null),
    );
    stack.defer(() => {
      vi.mocked(useNowMinute).mockReset();
      vi.mocked(useProjects).mockReset();
      vi.mocked(useQuietThreadShells).mockReset();
      vi.mocked(useServerConfigEnvironmentIds).mockReset();
      vi.mocked(readEnvironmentServerConfigLoaded).mockReset();
      vi.mocked(useOrchestrationCommand).mockReset();
      vi.mocked(readThreadShell).mockReset();
    });

    const root = createRootRoute({
      component: () => (
        <SidebarProvider>
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </SidebarProvider>
      ),
    });

    const router = createRouter({
      routeTree: root.addChildren([
        createRoute({ getParentRoute: () => root, path: "/" }),
        createRoute({ getParentRoute: () => root, path: "/$environmentId/$threadId" }),
      ]),
      history: createMemoryHistory({ initialEntries: ["/local/thread-0"] }),
      disableGlobalCatchBoundary: true,
    });

    vi.mocked(useThreadRunningTerminalIds).mockClear();

    await using screen = await render(
      <I18nProvider>
        <RouterProvider router={router} />
      </I18nProvider>,
      {
        // The sidebar needs real route params for each navigation.
        router: false,
      },
    );

    const row = (index: number) =>
      page.elementLocator(screen.container.querySelector(`[data-sidebar-row="${keys[index]}"]`)!);

    const unaffectedRowRenders = () =>
      vi.mocked(useThreadRunningTerminalIds).mock.calls.filter(([ref]) => {
        return ref.threadId === threads[2]!.id || ref.threadId === threads[3]!.id;
      }).length;

    await expect.element(row(0)).toHaveAttribute("aria-current", "page");
    const beforeSwitch = unaffectedRowRenders();
    expect(beforeSwitch).toBeGreaterThan(0);

    await userEvent.click(screen.getByText("Thread 1", { exact: true }));
    await expect.element(row(1)).toHaveAttribute("aria-current", "page");
    expect(unaffectedRowRenders() - beforeSwitch, "unaffected row renders").toBe(0);

    const modifier = isMacPlatform(navigator.platform) ? "Meta" : "Control";
    await userEvent.click(screen.getByText("Thread 3", { exact: true }), { modifiers: [modifier] });
    expect(useThreadSelectionStore.getState().selectedThreadKeys).toEqual(
      new Set([keys[1], keys[3]]),
    );
    expect(router.state.location.pathname).toBe("/local/thread-1");

    await act(() => selection.clearSelection());
    await userEvent.click(row(1).getByRole("button", { name: "Settle thread", exact: true }));
    expect(settle).toHaveBeenCalledExactlyOnceWith({
      environmentId: settledThread.environmentId,
      input: { threadId: settledThread.id },
    });
    await expect.element(row(2)).toHaveAttribute("aria-current", "page");
  });

  it("only re-renders the search results whose highlight changes", async () => {
    // Keep visibility subscriptions fixed while counting highlight-driven renders.
    using _observer = stubGlobal("IntersectionObserver", undefined);
    using stack = new DisposableStack();
    const activeProject = project("active");
    const threads = Array.from({ length: 6 }, (_, index) => threadShell(activeProject.id, index));
    vi.mocked(useNowMinute).mockReturnValue("2026-01-01T00:00");
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    stack.defer(() => {
      vi.mocked(useNowMinute).mockReset();
      vi.mocked(useProjects).mockReset();
      vi.mocked(useQuietThreadShells).mockReset();
    });
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    using _timers = fakeTimers();
    const search = screen.getByRole("combobox", { name: "Search threads" });
    await userEvent.fill(search, "Threa");
    const results = screen
      .getByRole("listbox", { name: "Thread search results" })
      .getByRole("option");
    await expect.element(results).toHaveLength(6);
    await expect.element(results.nth(0)).toHaveAttribute("aria-selected", "true");
    // The message search debounce renders the sidebar once; polling assertions advance fake
    // timers, so finish it before counting.
    vi.advanceTimersByTime(1_000);
    const untouched = new Set(threads.slice(4).map((thread) => thread.id));
    const rendersOfUntouched = () =>
      vi
        .mocked(useThreadRunningTerminalIds)
        .mock.calls.filter(([ref]) => ref.threadId !== null && untouched.has(ref.threadId)).length;

    vi.mocked(useThreadRunningTerminalIds).mockClear();
    await userEvent.keyboard("{ArrowDown}");
    await expect.element(results.nth(1)).toHaveAttribute("aria-selected", "true");
    // The first move renders the sidebar once, to lock the message order.
    vi.mocked(useQuietThreadShells).mockClear();
    await userEvent.hover(results.nth(2));
    await expect.element(results.nth(2)).toHaveAttribute("aria-selected", "true");
    expect(
      rendersOfUntouched(),
      "redundant search result renders while the highlight moved between other rows",
    ).toBe(0);

    await userEvent.keyboard("{ArrowDown}");
    await expect.element(results.nth(3)).toHaveAttribute("aria-selected", "true");
    expect(useQuietThreadShells, "sidebar renders while the highlight moved").toHaveBeenCalledTimes(
      0,
    );

    vi.mocked(useThreadRunningTerminalIds).mockClear();
    await userEvent.fill(search, "Thread");
    await expect.element(results.nth(0)).toHaveAttribute("aria-selected", "true");
    expect(rendersOfUntouched(), "redundant search result renders while typing").toBe(0);
  });
});

describe("sidebar settle sweep", () => {
  // regression: #53960 dragging off the Settle button into the chat pane settled every row the cursor's y crossed
  it("settles nothing when the press is released outside the sidebar", async () => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, sidebarWorkingShelfEnabled: false });

    const activeProject = project("active");
    const threads = ["aa", "ba", "ca", "da"].map((activeOrderKey, index) => ({
      ...threadShell(activeProject.id, index),
      activeOrderKey,
    }));
    const keys = threads.map((thread) =>
      scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
    );
    stack.defer(() => {
      for (const key of keys) ThreadUndo.invalidate("settle", key);
    });
    const settle = vi.fn().mockResolvedValue(AsyncResult.success(undefined));
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useServerConfigEnvironmentIds).mockReturnValue(
      new Set([activeProject.environmentId]),
    );
    vi.mocked(readEnvironmentServerConfigLoaded).mockReturnValue(true);
    vi.mocked(useOrchestrationCommand).mockReturnValue(settle);
    stack.defer(() => {
      vi.mocked(useProjects).mockReset();
      vi.mocked(useQuietThreadShells).mockReset();
      vi.mocked(useServerConfigEnvironmentIds).mockReset();
      vi.mocked(readEnvironmentServerConfigLoaded).mockReset();
      vi.mocked(useOrchestrationCommand).mockReset();
    });

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
      { router: "/" },
    );
    const rowAt = (index: number) =>
      screen.container.querySelector<HTMLElement>(`[data-sidebar-row="${keys[index]}"]`)!;
    await expect.element(page.elementLocator(rowAt(3))).toBeInTheDocument();
    const button = rowAt(0).querySelector<HTMLElement>('button[aria-label="Settle thread"]')!;
    const start = button.getBoundingClientRect();
    const outsideX = rowAt(0).getBoundingClientRect().right + 400;
    const pointer = (type: string, x: number, y: number, buttons: number) =>
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        isPrimary: true,
        pointerId: 1,
        button: 0,
        buttons,
        clientX: x,
        clientY: y,
      });

    await act(() => {
      button.dispatchEvent(pointer("pointerdown", start.x + 4, start.y + 4, 1));
      document.dispatchEvent(pointer("pointermove", outsideX, start.y + 4, 1));
      const below = rowAt(2).getBoundingClientRect();
      document.dispatchEvent(pointer("pointermove", outsideX, below.y + 10, 1));
      document.dispatchEvent(pointer("pointerup", outsideX, below.y + 10, 0));
    });

    expect(settle).not.toHaveBeenCalled();
  });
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

describe("sidebar rename", () => {
  it("keeps the row while it is renamed, and ends the rename when the row leaves", async () => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    const proj = project("t3code");
    const idle = threadShell(proj.id, 0);
    const other = threadShell(proj.id, 1);
    const running: EnvironmentThreadShell = {
      ...idle,
      runtime: {
        status: "running",
        activeRunId: RunId.make("run-active"),
        providerInstanceId: idle.providerInstanceId,
        providerName: null,
        lastError: null,
        updatedAt: "2026-01-01T00:05:00.000Z",
      },
    };
    for (const scope of [vi.mocked(readEnvironmentScope), vi.mocked(useEnvironmentScope)]) {
      scope.mockReturnValue(true);
      stack.defer(() => scope.mockRestore());
    }
    vi.mocked(useProjects).mockReturnValue([proj]);
    vi.mocked(useServerConfigEnvironmentIds).mockReturnValue(new Set([proj.environmentId]));
    vi.mocked(useThreadRouteTarget).mockReturnValue(null);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: { environmentId: proj.environmentId, projectId: proj.id },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: null,
    });
    const show = (...threads: EnvironmentThreadShell[]) => {
      vi.mocked(useQuietThreadShells).mockReturnValue(threads);
      return (
        <SidebarProvider>
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </SidebarProvider>
      );
    };
    await using screen = await render(show(idle, other));
    const row = (thread: EnvironmentThreadShell) =>
      screen.container.querySelector<HTMLElement>(`[data-sidebar-row="local:${thread.id}"]`);
    const title = screen.getByRole("textbox", { name: "Thread title" });
    const rename = async (thread: EnvironmentThreadShell) => {
      await vi.waitFor(() => expect(row(thread)).not.toBeNull());
      await act(() => row(thread)!.focus());
      await userEvent.keyboard("{F2}");
      await expect.element(title).toHaveFocus();
    };

    await rename(idle);
    await userEvent.keyboard("New");
    await screen.rerender(show(running, other));
    await userEvent.keyboard("er");
    await expect.element(title).toHaveValue("Newer");
    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() => expect(row(idle)).toBeNull());

    await rename(other);
    await screen.rerender(show(running, { ...other, archivedAt: "2026-01-02T00:00:00.000Z" }));
    await vi.waitFor(() => expect(row(other)).toBeNull());
    await screen.rerender(show(running, other));
    await vi.waitFor(() => expect(row(other)).not.toBeNull());
    expect(title.query()).toBeNull();
  });
});

describe("sidebar settled pagination", () => {
  it("retries a failed page without revealing another one", async () => {
    // Threads below `loaded` are listed; a page past them fails while `failing` is set.
    let loaded = 0;
    let failing = false;
    const originalShelf = vi.mocked(shelfHooks.useOlderSettledShelf).getMockImplementation()!;

    using _shelf = vi.spyOn(shelfHooks, "useOlderSettledShelf").mockImplementation((input) => {
      const [, setVersion] = useState(0);

      if (!failing) loaded = Math.max(loaded, input.visibleCount);

      return {
        ...originalShelf(input),
        isListed: (thread) => Number(thread.id.split("-")[1]) < loaded,
        failed: input.visibleCount > loaded,
        retry: () => {
          if (input.visibleCount <= loaded) return;
          failing = false;
          setVersion((version) => version + 1);
        },
      };
    });

    const activeProject = project("active");

    const threads = Array.from({ length: 70 }, (_, index) =>
      makeThreadFixture({
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
        id: ThreadId.make(`settled-${String(index).padStart(2, "0")}`),
        title: `Settled thread ${index}`,
        settledOverride: "settled",
        settledAt: "2026-01-01T00:00:00.000Z",
      }),
    );

    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useServerConfigEnvironmentIds).mockReturnValue(
      new Set([activeProject.environmentId]),
    );

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );

    const shelf = screen.container.querySelector<HTMLElement>(
      '[data-sidebar-row="shelf:settled"]',
    )!;

    if (shelf.getAttribute("aria-expanded") === "false") await act(() => shelf.click());

    const settledRows = () =>
      screen.container.querySelectorAll(
        '[data-sidebar-parent="shelf:settled"][data-sidebar-row]:not([data-sidebar-row="settled:more"])',
      ).length;

    const retryButton = screen.getByRole("button", {
      name: "Could not load older threads. Retry",
      exact: true,
    });

    const moreButton = screen.getByRole("button", { name: /^Show \d+ more$/ });

    await expect.element(moreButton).toBeInTheDocument();
    expect(settledRows()).toBe(10);

    failing = true;
    // SAFETY: both locators were found by the button role.
    await act(() => (moreButton.element() as HTMLButtonElement).click());
    await expect.element(retryButton).toBeInTheDocument();
    expect(settledRows()).toBe(10);
    // SAFETY: the retry control is rendered as a <button>.
    await act(() => (retryButton.element() as HTMLButtonElement).click());
    await expect.element(moreButton).toBeInTheDocument();
    expect(settledRows()).toBe(35);
  });

  // regression: #55393 one offline environment's failed page blocked revealing rows other environments already loaded
  it("reveals loaded rows while another environment's page has failed", async () => {
    const originalShelf = vi.mocked(shelfHooks.useOlderSettledShelf).getMockImplementation()!;
    using _shelf = vi.spyOn(shelfHooks, "useOlderSettledShelf").mockImplementation((input) => ({
      ...originalShelf(input),
      isListed: () => true,
      failed: true,
      retry: () => {},
    }));
    const activeProject = project("active");
    const threads = Array.from({ length: 70 }, (_, index) =>
      makeThreadFixture({
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
        id: ThreadId.make(`settled-${String(index).padStart(2, "0")}`),
        title: `Settled thread ${index}`,
        settledOverride: "settled",
        settledAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useServerConfigEnvironmentIds).mockReturnValue(
      new Set([activeProject.environmentId]),
    );
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const shelf = screen.container.querySelector<HTMLElement>(
      '[data-sidebar-row="shelf:settled"]',
    )!;
    if (shelf.getAttribute("aria-expanded") === "false") await act(() => shelf.click());
    const settledRows = () =>
      screen.container.querySelectorAll(
        '[data-sidebar-parent="shelf:settled"][data-sidebar-row]:not([data-sidebar-row="settled:more"])',
      ).length;
    const more = () =>
      screen.container.querySelector<HTMLButtonElement>('[data-sidebar-row="settled:more"]')!;
    await expect.poll(() => more()).not.toBeNull();
    expect(settledRows()).toBe(10);

    await act(() => more().click());

    await expect.poll(settledRows).toBe(35);
  });
});

describe("sidebar settled placement", () => {
  // regression: #57384 a settled thread showed in Active while its environment's config was missing
  it("keeps a settled thread in Settled while its environment's config has not loaded", async () => {
    const activeProject = project("active");
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue([
      makeThreadFixture({
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
        id: ThreadId.make("settled-thread"),
        title: "Settled thread",
        settledOverride: "settled",
        settledAt: "2026-01-01T00:00:00.000Z",
      }),
    ]);
    vi.mocked(useServerConfigEnvironmentIds).mockReturnValue(new Set());
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const shelf = () =>
      screen.container.querySelector<HTMLElement>('[data-sidebar-row="shelf:settled"]');
    await expect.poll(shelf).not.toBeNull();
    if (shelf()!.getAttribute("aria-expanded") === "false") await act(() => shelf()!.click());

    await expect
      .poll(
        () =>
          screen.container.querySelectorAll(
            '[data-sidebar-parent="shelf:settled"][data-sidebar-row]:not([data-sidebar-row="settled:more"])',
          ).length,
      )
      .toBe(1);
  });

  // regression: #61399 Settled rows drew the project icon after the layout hid it
  it("hides the project icon on a settled row when the layout hides it", async () => {
    const previousSettings = getClientSettings();
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      sidebarRowLayout: { hidden: ["projectIcon"] },
    });
    const activeProject = project("active");
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue([
      makeThreadFixture({
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
        id: ThreadId.make("settled-thread"),
        title: "Settled thread",
        settledOverride: "settled",
        settledAt: "2026-01-01T00:00:00.000Z",
      }),
    ]);
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    await using _restore = {
      [Symbol.asyncDispose]: async () => __setClientSettingsForTests(previousSettings),
    };
    const shelf = () =>
      screen.container.querySelector<HTMLElement>('[data-sidebar-row="shelf:settled"]');
    await expect.poll(shelf).not.toBeNull();
    if (shelf()!.getAttribute("aria-expanded") === "false") await act(() => shelf()!.click());
    const settledRow = () =>
      screen.container.querySelector<HTMLElement>(
        '[data-sidebar-parent="shelf:settled"][data-sidebar-row]:not([data-sidebar-row="settled:more"])',
      );
    await expect.poll(settledRow).not.toBeNull();

    expect(settledRow()!.querySelector('[data-slot="project-monogram"]')).toBeNull();
  });
});

async function useDesktopViewport() {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(1280, 800);

  return { [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height) };
}

/** Elements that poke out of the card, which would paint over the card next to it. */
function overflowingParts(card: HTMLElement) {
  const box = card.getBoundingClientRect();

  return [...card.querySelectorAll<HTMLElement>("*")].flatMap((node) => {
    const rect = node.getBoundingClientRect();

    const past = Math.max(
      rect.right - box.right,
      box.left - rect.left,
      rect.bottom - box.bottom,
      box.top - rect.top,
    );

    return rect.width > 0 && rect.height > 0 && past > 0.5
      ? [`${Math.round(past)}px ${node.outerHTML.slice(0, 60)}`]
      : [];
  });
}

describe("sidebar thread card layout", () => {
  const states = ["plain", "long", "linked", "working", "pinned"] as const;
  const RUNNING_TERMINALS = ["term-1"];
  // Heights per thread state, in the order above, including the li's py-0.5.
  it.each([
    { name: "default", layout: {}, heights: [82, 82, 82, 82, 82] },
    // Heights are measured back at the 16px default, so the card must scale with its contents.
    {
      name: "default, 20px interface font",
      layout: {},
      fontSize: 20,
      heights: [82, 82, 82, 82, 82],
    },
    {
      name: "everything on one line",
      layout: {
        top: [
          "projectIcon",
          "projectName",
          "title",
          "branch",
          "terminals",
          "pullRequest",
          "issues",
          "agents",
          "spacer",
          "time",
        ],
        middle: [],
        bottom: [],
        hidden: ["environment"],
      },
      heights: [40, 40, 40, 40, 40],
    },
    {
      name: "fixed height",
      layout: {
        top: ["projectIcon", "projectName", "spacer"],
        middle: ["title"],
        bottom: ["branch", "spacer", "agents"],
        // An older layout that kept only one line still means a fixed height.
        keep: ["bottom"],
      },
      heights: [82, 82, 82, 82, 82],
    },
    {
      // A kept line with nothing on it still folds.
      name: "fixed height, title on top, empty middle",
      layout: {
        top: ["projectIcon", "title", "time"],
        middle: [],
        bottom: ["branch", "spacer", "pullRequest", "agents"],
        hidden: ["projectName", "terminals", "issues"],
        keep: ["middle", "bottom"],
      },
      heights: [58, 58, 58, 58, 58],
    },
    {
      name: "fixed height with only the title",
      layout: {
        top: [],
        middle: ["title"],
        bottom: [],
        hidden: [
          "projectIcon",
          "projectName",
          "branch",
          "agents",
          "environment",
          "terminals",
          "subagents",
          "pullRequest",
          "issues",
        ],
        keep: ["middle", "bottom"],
      },
      heights: [64, 64, 64, 64, 64],
    },
    {
      name: "fixed height with only agents under the title",
      layout: {
        top: ["projectIcon", "projectName"],
        middle: ["title"],
        bottom: ["spacer", "agents"],
        hidden: ["branch", "terminals", "pullRequest", "issues", "time"],
        keep: ["middle", "bottom"],
      },
      heights: [82, 82, 82, 82, 82],
    },
    {
      // The time keeps a sparse card's last line, so that line never folds.
      name: "time on the bottom line",
      layout: {
        top: ["projectIcon", "projectName"],
        middle: ["title"],
        bottom: ["branch", "spacer", "time"],
      },
      heights: [82, 82, 82, 82, 82],
    },
    {
      // Under Fit, only the long title takes a second line; the hint stays at one line.
      name: "title wrapping onto two lines",
      layout: { middle: ["title:wrap"] },
      heights: [82, 102, 82, 82, 82],
      reserved: [82, 82, 82, 82, 82],
    },
    {
      // Same height reserves the second line on every card.
      name: "title wrapping, same height",
      layout: { middle: ["title:wrap"], keep: ["middle", "bottom"] },
      heights: [102, 102, 102, 102, 102],
    },
    {
      // On the top line hover controls narrow the title, so it reserves both lines to not jump.
      name: "title wrapping on the top line",
      layout: {
        top: ["projectIcon", "title:wrap", "time"],
        middle: [],
        bottom: ["environment:wide", "spacer", "pullRequest", "agents"],
        hidden: ["projectName"],
      },
      heights: [78, 78, 78, 78, 78],
    },
    {
      // With the time hidden, a status still shows, at the end of the top line.
      name: "time hidden",
      layout: {
        top: ["projectIcon", "projectName", "spacer"],
        middle: ["title"],
        bottom: ["branch", "spacer", "terminals", "pullRequest", "issues", "agents"],
        hidden: ["time"],
      },
      heights: [82, 82, 82, 82, 82],
    },
    {
      // A time that ends the top line sits in the status slot, even after agents fold into it.
      name: "title on top, agents folding into its line",
      layout: {
        top: ["projectIcon", "title", "time"],
        middle: [],
        bottom: ["branch", "agents"],
        hidden: ["projectName", "terminals", "pullRequest", "issues", "environment"],
      },
      heights: [40, 58, 58, 58, 58],
    },
    {
      name: "compact forms",
      layout: {
        top: ["projectIcon", "projectName", "branch:compact", "spacer", "time"],
        middle: ["title", "environment:compact"],
        bottom: ["terminals", "pullRequest", "issues", "spacer", "agents"],
      },
      heights: [64, 64, 82, 64, 64],
    },
    {
      name: "empty middle, title on the bottom line",
      layout: {
        top: ["projectIcon", "projectName", "spacer", "time"],
        middle: [],
        bottom: ["title", "branch", "pullRequest", "issues", "agents"],
      },
      heights: [62, 62, 62, 62, 62],
    },
    // Threads on two machines show the environment; the long thread lives on the second one.
    {
      name: "two environments, wide environment on the bottom line",
      layout: {
        top: ["projectIcon", "projectName", "spacer", "time"],
        middle: ["title"],
        bottom: ["environment:wide", "branch", "spacer", "pullRequest", "issues", "agents"],
      },
      heights: [82, 82, 82, 82, 82],
      environments: 2,
    },
    {
      name: "two environments, wide environment crowding the title's line",
      layout: {
        top: ["projectIcon", "title", "environment:wide", "spacer", "time"],
        middle: [],
        bottom: ["branch", "spacer", "pullRequest", "agents"],
      },
      heights: [40, 58, 58, 58, 58],
      environments: 2,
    },
  ])("$name: every card fits the height it reserves", async (row) => {
    const { layout, heights } = row;
    const environments = "environments" in row ? row.environments : 1;
    const scale = ("fontSize" in row ? row.fontSize : 16) / 16;
    await using _viewport = await useDesktopViewport();
    using stack = new DisposableStack();
    const root = document.documentElement;
    const previousFontSize = root.style.fontSize;
    root.style.fontSize = `${16 * scale}px`;
    stack.defer(() => {
      root.style.fontSize = previousFontSize;
    });
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    // Opening the Working shelf is remembered; later tests expect it folded.
    stack.defer(() => window.localStorage.removeItem("t3code:sidebar:working-expanded"));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, sidebarRowLayout: layout });
    const shortProject = project("web");
    const longName = "a-project-name-long-enough-to-crowd-any-line-it-is-placed-on";
    const remoteId = EnvironmentId.make("remote");
    const remoteLabel = "Studio Mac mini in the back office";

    const longProject = {
      ...project("long"),
      title: longName,
      ...(environments === 2 && { environmentId: remoteId }),
    };

    const environmentId = shortProject.environmentId;
    vi.mocked(useEnvironmentIdentities).mockReturnValue([
      { environmentId, label: "This Mac" },
      ...(environments === 2 ? [{ environmentId: remoteId, label: remoteLabel }] : []),
    ]);
    stack.defer(() => vi.mocked(useEnvironmentIdentities).mockRestore());

    // A frozen clock, so the working time stays put while the rows are measured.
    const nowMs = Date.parse("2026-01-01T00:10:00.000Z");
    const workingStartedAt = new Date(nowMs - 5_000).toISOString();
    vi.mocked(useNowSecond).mockReturnValue(nowMs);
    stack.defer(() => vi.mocked(useNowSecond).mockRestore());
    // The working time ticks on the shared second clock rather than useNowSecond.
    const secondClock = vi.spyOn(secondTick, "getSnapshot").mockReturnValue(nowMs);
    stack.defer(() => secondClock.mockRestore());

    const thread = (state: (typeof states)[number]) =>
      makeThreadFixture({
        environmentId: state === "long" ? longProject.environmentId : environmentId,
        id: ThreadId.make(`thread-${state}`),
        projectId: state === "long" ? longProject.id : shortProject.id,
        title:
          state === "long"
            ? "A thread title long enough that it can never fit on one sidebar line at all"
            : `Thread ${state}`,
        branch: Match.value(state).pipe(
          Match.when(
            "long",
            () => "feature/a-branch-name-long-enough-to-crowd-the-line-it-sits-on-too",
          ),
          Match.when("plain", () => null),
          Match.orElse(() => "fix/login"),
        ),
        pinnedAt: state === "pinned" ? "2026-01-01T00:00:00.000Z" : null,
        ...(state === "working" && {
          runtime: {
            status: "running" as const,
            activeRunId: RunId.make("run-working"),
            providerInstanceId: ProviderInstanceId.make("codex"),
            providerName: "Codex",
            lastError: null,
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
          // A started run, so the card can show how long it has been working.
          latestRun: {
            runId: RunId.make("run-working"),
            status: "running" as const,
            requestedAt: workingStartedAt,
            startedAt: workingStartedAt,
            completedAt: null,
            assistantMessageId: null,
          },
        }),
        ...(state === "linked" && {
          pullRequests: [
            {
              host: "github.com",
              repository: "pingdotgg/t3code",
              number: 4242,
              url: "https://github.com/pingdotgg/t3code/pull/4242",
              source: "manual" as const,
              linkedAt: "2026-01-01T00:00:00.000Z",
              snapshot: null,
              stack: null,
            },
          ],
          issues: [
            {
              tracker: IssueTrackerKind.make("linear"),
              host: "linear.app",
              scope: "example",
              key: "ABCDE-1234",
              projectId: shortProject.id,
              url: "https://linear.app/example/issue/ABCDE-1234",
              source: "manual" as const,
              linkedAt: "2026-01-01T00:00:00.000Z",
              displayKey: "ABCDE-1234",
              title: "Login redirect loops",
            },
          ],
        }),
      });

    vi.mocked(useThreadRunningTerminalIds).mockImplementation(({ threadId }) =>
      threadId === ThreadId.make("thread-linked") ? RUNNING_TERMINALS : [],
    );
    stack.defer(() => vi.mocked(useThreadRunningTerminalIds).mockRestore());
    // A server config is what lets rows show linked pull requests and issues.
    vi.mocked(useServerConfigEnvironmentIds).mockReturnValue(new Set([environmentId, remoteId]));
    vi.mocked(useProjects).mockReturnValue([shortProject, longProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(states.map(thread));
    vi.mocked(useThreadRouteTarget).mockReturnValue(null);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: { environmentId, projectId: shortProject.id },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: null,
    });

    await using screen = await render(
      <SidebarProvider>
        {/* The app sidebar's width, so crowded lines have to fit it. */}
        <div className="flex w-64 min-w-0 flex-col overflow-hidden">
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </div>
      </SidebarProvider>,
    );

    // The Working shelf's name also carries its status dot, so find it by its test id.
    const working = screen.getByTestId("sidebar-working-shelf-toggle");

    if (working.element().getAttribute("aria-expanded") !== "true") await userEvent.click(working);

    for (const state of states) {
      await expect.element(screen.getByText(thread(state).title).first()).toBeVisible();
    }

    if (!("hidden" in layout && layout.hidden.includes("pullRequest"))) {
      await expect.element(screen.getByRole("link", { name: /PR #4242/ })).toBeInTheDocument();
    }

    for (const [index, state] of states.entries()) {
      const item = screen.container.querySelector<HTMLElement>(
        `[data-thread-item$="thread-${state}"]`,
      )!;

      const card = item.querySelector<HTMLElement>("[data-testid=sidebar-row-card] > div")!;

      const reserved =
        Number.parseFloat(getComputedStyle(item).containIntrinsicSize.replace("auto ", "")) / scale;

      expect(Math.round(item.getBoundingClientRect().height / scale), state).toBe(heights[index]);
      expect(reserved + 4, `${state} reserved`).toBe(
        ("reserved" in row ? row.reserved : heights)[index],
      );
      expect(overflowingParts(card), state).toEqual([]);
      const issueKey = card.querySelector<HTMLElement>(
        '[aria-label^="Issue ABCDE-1234"] span > span',
      );
      if (issueKey) {
        const button = issueKey.closest("button")!;
        const siblings = [...button.parentElement!.children].filter((child) => child !== button);
        // Past its old 64px cap (78px with the icon) the key takes only room the line's other
        // text leaves over.
        const grown = button.getBoundingClientRect().width / scale - 78;
        const clippedText = siblings.filter(
          (child) =>
            child.classList.contains("basis-0") &&
            [child, ...child.querySelectorAll("*")].some(
              (node) => node.scrollWidth > node.clientWidth,
            ),
        );
        if (clippedText.length > 0)
          expect(grown, `${state}: issue key took a label's room`).toBeLessThan(1.5);
        // And it is clipped only when it got at least the spacers' share of that room.
        if (issueKey.scrollWidth > issueKey.clientWidth) {
          const freeRoom = siblings
            .filter((child) => child.classList.contains("flex-1"))
            .reduce((sum, child) => sum + child.getBoundingClientRect().width / scale, 0);
          expect(freeRoom, `${state}: issue key clipped beside free room`).toBeLessThanOrEqual(
            Math.max(grown, 0) + 1,
          );
        }
      }
      if ("top" in layout && layout.top.at(-1) === "time") {
        const inlineTime = card.querySelector(":scope > div:first-child > .tabular-nums");
        expect(inlineTime, `${state}: time outside the status slot`).toBeNull();
      }

      if (state === "working") {
        // The status takes the time's place: on its line, or the top line when the time is hidden.
        const timeLine =
          (["middle", "bottom"] as const).find(
            (line) =>
              line in layout &&
              // SAFETY: `line in layout` was just checked, so the key holds a list of slots.
              (layout as Record<string, string[]>)[line]!.includes("time"),
          ) ?? "top";

        const walker = document.createTreeWalker(card, NodeFilter.SHOW_TEXT);
        let working: Node | null = null;

        // A card that shows its agents spins the provider icon for "working" and keeps only
        // the working time in the status's place.
        while (working === null && walker.nextNode()) {
          const text = walker.currentNode.textContent ?? "";

          if (text === "Working" || /^\d+s$/.test(text)) working = walker.currentNode;
        }

        const lines = [...card.children];
        const statusLine = lines.findIndex((line) => line.contains(working));
        expect(statusLine, "working: line holding the status").toBe(
          Match.value(timeLine).pipe(
            Match.when("top", () => 0),
            Match.when("bottom", () => lines.length - 1),
            Match.orElse(() => 1),
          ),
        );
      }

      // The environment shows wherever the layout places it, as on main, even with one machine.
      const resolved = resolveSidebarRowLayout(layout);

      const placesEnvironment = (["top", "middle", "bottom"] as const).some((line) =>
        resolved[line].some((token) => token.id === "environment"),
      );

      const environmentLabel = state === "long" && environments === 2 ? remoteLabel : "This Mac";

      const showsEnvironment =
        card.querySelector(`[aria-label="${environmentLabel}"]`) !== null ||
        card.textContent?.includes(environmentLabel) === true;

      expect(showsEnvironment, `${state}: environment shown`).toBe(placesEnvironment);
      const title = screen.getByText(thread(state).title, { exact: true }).first().element();
      expect(title.getBoundingClientRect().width, state).toBeGreaterThan(0);
      // Hover swaps the status label for the row's controls.
      await userEvent.hover(card);
      expect(overflowingParts(card), `${state} hovered`).toEqual([]);
    }
  });

  it("shows the running subagents badge on a Working thread with no pending background tasks", async () => {
    await using _viewport = await useDesktopViewport();
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    stack.defer(() => window.localStorage.removeItem("t3code:sidebar:working-expanded"));
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    const proj = project("t3code");

    const workingWithSubagents = makeThreadFixture({
      environmentId: proj.environmentId,
      id: ThreadId.make("thread-working-subagents"),
      projectId: proj.id,
      title: "J: Three-Tier Telemetry Privacy Audit",
      runtime: {
        status: "running",
        activeRunId: RunId.make("run-active"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerName: "codex",
        lastError: null,
        updatedAt: "2026-06-20T00:05:00.000Z",
      },
      latestRun: {
        runId: RunId.make("run-active"),
        status: "running",
        requestedAt: "2026-06-20T00:00:00.000Z",
        startedAt: "2026-06-20T00:00:00.000Z",
        completedAt: null,
        assistantMessageId: null,
      },
      pendingBackgroundTasks: [],
      runningSubagentCount: 4,
    });

    const workingWithoutSubagents = makeThreadFixture({
      environmentId: proj.environmentId,
      id: ThreadId.make("thread-working-solo"),
      projectId: proj.id,
      title: "Solo working thread",
      runtime: {
        status: "running",
        activeRunId: RunId.make("run-solo"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerName: "codex",
        lastError: null,
        updatedAt: "2026-06-20T00:05:00.000Z",
      },
      latestRun: {
        runId: RunId.make("run-solo"),
        status: "running",
        requestedAt: "2026-06-20T00:00:00.000Z",
        startedAt: "2026-06-20T00:00:00.000Z",
        completedAt: null,
        assistantMessageId: null,
      },
      pendingBackgroundTasks: [],
    });

    vi.mocked(useProjects).mockReturnValue([proj]);
    vi.mocked(useQuietThreadShells).mockReturnValue([
      workingWithSubagents,
      workingWithoutSubagents,
    ]);
    vi.mocked(useThreadRouteTarget).mockReturnValue(null);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: { environmentId: proj.environmentId, projectId: proj.id },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: null,
    });

    await using screen = await render(
      <SidebarProvider>
        <div className="flex w-64 min-w-0 flex-col overflow-hidden">
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </div>
      </SidebarProvider>,
    );

    // The Working shelf's name also carries its status dot, so find it by its test id.
    const workingToggle = screen.getByTestId("sidebar-working-shelf-toggle");

    if (workingToggle.element().getAttribute("aria-expanded") !== "true") {
      await userEvent.click(workingToggle);
    }

    await expect.element(screen.getByText(workingWithSubagents.title)).toBeVisible();
    await expect.element(screen.getByText(workingWithoutSubagents.title)).toBeVisible();

    const withBadgeRow = screen.container.querySelector<HTMLElement>(
      '[data-thread-item$="thread-working-subagents"]',
    )!;

    const withoutBadgeRow = screen.container.querySelector<HTMLElement>(
      '[data-thread-item$="thread-working-solo"]',
    )!;

    const badge = withBadgeRow.querySelector('[role="img"][aria-label="4 subagents running"]');
    expect(badge).not.toBeNull();
    expect(badge?.textContent).toBe("4");
    expect(withoutBadgeRow.querySelector('[role="img"][aria-label*="subagent"]')).toBeNull();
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

describe("nested projects", () => {
  const environmentId = EnvironmentId.make("local");
  const college = { ...project("college"), title: "College" };
  const co510 = { ...project("co510"), title: "CO510", parentProjectId: college.id };
  const co520 = { ...project("co520"), title: "CO520" };

  const thread = (id: string, projectId: ProjectId) =>
    makeThreadFixture({ environmentId, projectId, id: ThreadId.make(id), title: id });

  // SAFETY: the sidebar reads only the nesting capability and scratch root from this config.
  const nestingConfig = {
    environment: { capabilities: { projectNesting: true } },
  } as EnvironmentServerConfig;

  // The favicon fallback prints initials ahead of the name, so match its end.
  function folderRow(screen: { container: HTMLElement }, title: string) {
    const row = [
      ...screen.container.querySelectorAll<HTMLElement>(
        '[data-testid="sidebar-project-folder"] [data-sidebar-row]',
      ),
    ].find((element) => element.textContent?.endsWith(title));

    if (row === undefined) throw new Error(`No project row named ${title}`);

    return row;
  }

  async function drag(type: string, target: Element, dataTransfer: DataTransfer) {
    await act(async () => {
      target.dispatchEvent(new DragEvent(type, { dataTransfer, bubbles: true, cancelable: true }));
    });
  }

  it("nests a project dropped on another, and offers the top level for a sub-project", async () => {
    groupByProject();
    const previousSettings = getClientSettings();
    onTestFinished(() => __setClientSettingsForTests(previousSettings));
    onTestFinished(() => void vi.mocked(useServerConfigs).mockReset());
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    const move = vi.fn().mockResolvedValue(true);

    vi.mocked(usePrimaryEnvironmentId).mockReturnValue(environmentId);
    vi.mocked(useConnectedEnvironmentIds).mockReturnValue([environmentId]);
    vi.mocked(useProjects).mockReturnValue([college, co510, co520]);
    vi.mocked(useServerConfigs).mockReturnValue(new Map([[environmentId, nestingConfig]]));
    vi.mocked(useMoveProject).mockReturnValue(move);

    vi.mocked(useQuietThreadShells).mockReturnValue([
      thread("course notes", co510.id),
      thread("lab report", co520.id),
    ]);

    vi.mocked(useThreadRouteTarget).mockReturnValue(null);

    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: scopeProjectRef(environmentId, co520.id),
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: null,
    });

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );

    await expect.element(screen.getByText("course notes")).toBeVisible();

    // College has no threads of its own but stays listed above its sub-project.
    const collegeRow = folderRow(screen, "College");
    const co510Row = folderRow(screen, "CO510");
    const co520Row = folderRow(screen, "CO520");
    expect(co510Row.dataset.sidebarParent).toBe(collegeRow.dataset.sidebarRow);
    expect(co520Row.dataset.sidebarParent).toBeUndefined();
    expect(co510Row.getAttribute("draggable")).toBe("true");
    expect(screen.getByText("Move to top level").query()).toBeNull();

    const dataTransfer = new DataTransfer();
    await drag("dragstart", co510Row, dataTransfer);

    await expect.element(screen.getByText("Move to top level")).toBeVisible();

    // CO510 already sits in College, so College offers nothing.
    await drag("dragover", collegeRow, dataTransfer);
    expect(collegeRow.dataset.dropTarget).toBeUndefined();

    await drag("dragover", co520Row, dataTransfer);
    expect(co520Row.dataset.dropTarget).toBe("true");

    await drag("drop", co520Row, dataTransfer);

    expect(move).toHaveBeenCalledExactlyOnceWith(
      scopeProjectRef(environmentId, co510.id),
      co520.id,
    );
    expect(screen.getByText("Move to top level").query()).toBeNull();
  });

  const PINNED = "2026-01-02T00:00:00.000Z";

  async function renderTree(
    projects: ReadonlyArray<Project>,
    threads: ReadonlyArray<ReturnType<typeof thread>>,
    routeThread: ReturnType<typeof thread> | null = null,
    handleNewThread = vi.fn().mockResolvedValue(null),
  ) {
    groupByProject();
    const previousSettings = getClientSettings();
    onTestFinished(() => __setClientSettingsForTests(previousSettings));
    onTestFinished(() => useUiStateStore.getState().setSidebarProjectScopeKeys([]));
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    useUiStateStore.getState().setSidebarProjectScopeKeys([]);

    vi.mocked(usePrimaryEnvironmentId).mockReturnValue(environmentId);
    vi.mocked(useConnectedEnvironmentIds).mockReturnValue([
      ...new Set(projects.map((group) => group.environmentId)),
    ]);
    vi.mocked(useProjects).mockReturnValue([...projects]);
    vi.mocked(useQuietThreadShells).mockReturnValue([...threads]);

    vi.mocked(useThreadRouteTarget).mockReturnValue(
      routeThread === null
        ? null
        : { kind: "server", threadRef: scopeThreadRef(environmentId, routeThread.id) },
    );

    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: scopeProjectRef(environmentId, projects[0]!.id),
      defaultProjectFallbackReady: true,
      handleNewThread,
      routeDraftId: null,
      routeThreadRef: null,
    });

    return render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
  }

  const otherCourse = { ...project("other"), title: "Other" };
  const otherCo510 = { ...project("other-co510"), title: "CO510", parentProjectId: otherCourse.id };

  it("offers only roots in the Projects filter and lists even empty sub-projects under them", async () => {
    await using screen = await renderTree(
      [college, co510, otherCourse, otherCo510],
      [thread("other notes", otherCo510.id)],
    );

    const trigger = screen.getByRole("combobox", { name: /^Projects/ });
    await userEvent.click(trigger);
    expect(page.getByRole("option", { name: /CO510/ }).query()).toBeNull();

    await userEvent.keyboard("College");
    await expect.element(page.getByRole("option", { name: /College$/ })).toBeVisible();
    expect(page.getByRole("option", { name: /CO510/ }).query()).toBeNull();

    await userEvent.click(page.getByRole("option", { name: /College$/ }));
    await expect.element(trigger).toHaveAttribute("aria-label", "Projects: College");
    await expect.element(screen.getByText("other notes")).not.toBeInTheDocument();
    expect(folderRow(screen, "CO510").dataset.sidebarParent).toBe(
      folderRow(screen, "College").dataset.sidebarRow,
    );
  });

  it("targets the chosen machine inside one project across devices", async () => {
    const remote = EnvironmentId.make("remote");
    const handleNewThread = vi.fn().mockResolvedValue(null);
    const remoteCollege = { ...college, environmentId: remote };
    vi.mocked(useEnvironmentIdentities).mockReturnValue([
      { environmentId, label: "Laptop" },
      { environmentId: remote, label: "Office" },
    ]);
    onTestFinished(() => vi.mocked(useEnvironmentIdentities).mockRestore());

    await using screen = await renderTree(
      [college, remoteCollege, { ...co510, environmentId: remote }],
      [
        { ...thread("term plan", college.id), branch: "feature/plan" },
        { ...thread("course notes", co510.id), environmentId: remote, branch: "main" },
      ],
      null,
      handleNewThread,
    );

    setSidebarGroupBy("topic");
    await userEvent.click(screen.getByRole("combobox", { name: /^Projects/ }));
    await expect.element(page.getByRole("option", { name: /College/ })).toBeVisible();
    await userEvent.click(page.getByRole("option", { name: /College/ }));
    await expect.element(screen.getByText("course notes")).toBeVisible();
    await expect.element(screen.getByText("term plan")).toBeVisible();
    const root = folderRow(screen, "College");
    const office = folderRow(screen, "Office");
    const laptop = folderRow(screen, "Laptop");
    expect(laptop.dataset.sidebarParent).toBe(root.dataset.sidebarRow);
    expect(screen.getByText("term plan").element().closest("[data-sidebar-row]")).toHaveAttribute(
      "data-sidebar-parent",
      laptop.dataset.sidebarRow,
    );
    expect(office.dataset.sidebarParent).toBe(root.dataset.sidebarRow);
    expect(folderRow(screen, "CO510").dataset.sidebarParent).toBe(office.dataset.sidebarRow);
    await userEvent.click(screen.getByRole("button", { name: "New thread in College / Office" }));
    expect(handleNewThread).toHaveBeenCalledExactlyOnceWith(
      scopeProjectRef(remote, remoteCollege.id),
    );
  });

  it("keeps a parent's sub-projects and their threads when scoped to the parent", async () => {
    await using screen = await renderTree(
      [college, co510, co520],
      [
        thread("term plan", college.id),
        thread("course notes", co510.id),
        thread("lab report", co520.id),
      ],
    );

    await userEvent.click(screen.getByRole("combobox", { name: /^Projects/ }));
    await userEvent.click(page.getByRole("option", { name: /College$/ }));

    await expect.element(screen.getByText("lab report")).not.toBeInTheDocument();
    await expect.element(screen.getByText("course notes")).toBeVisible();
    await expect.element(screen.getByText("term plan")).toBeVisible();
    expect(folderRow(screen, "CO510").dataset.sidebarParent).toBe(
      folderRow(screen, "College").dataset.sidebarRow,
    );
  });

  const rowOrder = (screen: { container: HTMLElement }) =>
    [
      ...screen.container.querySelectorAll<HTMLElement>(
        '[data-testid="sidebar-pinned-header"], [data-testid="sidebar-section-label"], [data-testid="sidebar-project-folder"] [data-sidebar-row]',
      ),
    ].map((element) =>
      element.dataset.testid === undefined
        ? (element.textContent ?? "").replace(/^[A-Z0-9]{1,2}(?=[A-Z])/, "")
        : element.dataset.testid,
    );

  it("lists a pinned sub-project in Pinned by its path, not under its unpinned parent", async () => {
    await using screen = await renderTree(
      [college, { ...co510, pinnedAt: PINNED }, co520],
      [thread("term plan", college.id), thread("lab report", co520.id)],
    );

    await expect.element(screen.getByText("lab report")).toBeVisible();
    const pinnedRow = folderRow(screen, "College / CO510");
    expect(pinnedRow.dataset.sidebarParent).toBeUndefined();
    expect(rowOrder(screen).slice(0, 3)).toEqual([
      "sidebar-pinned-header",
      expect.stringMatching(/College \/ CO510$/),
      "sidebar-section-label",
    ]);
    expect(folderRow(screen, "College").dataset.sidebarRow).not.toBe(pinnedRow.dataset.sidebarRow);
  });

  it("keeps the parent row above the open thread's sub-project while Pinned is collapsed", async () => {
    window.localStorage.setItem("t3code:sidebar:pinned-expanded", "false");
    onTestFinished(() => window.localStorage.removeItem("t3code:sidebar:pinned-expanded"));
    const open = thread("course notes", co510.id);

    await using screen = await renderTree(
      [{ ...college, pinnedAt: PINNED }, co510, co520],
      [open, thread("lab report", co520.id)],
      open,
    );

    await expect.element(screen.getByText("course notes")).toBeVisible();
    expect(folderRow(screen, "CO510").dataset.sidebarParent).toBe(
      folderRow(screen, "College").dataset.sidebarRow,
    );
  });
});

describe("sidebar thread group rows", () => {
  // regression: #62559 grouped rows drew the project icon after the layout hid it
  it("hides the project icon on a grouped row when the layout hides it", async () => {
    const previousSettings = getClientSettings();
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      sidebarRowLayout: { hidden: ["projectIcon"] },
    });
    await using _restore = {
      [Symbol.asyncDispose]: async () => __setClientSettingsForTests(previousSettings),
    };
    const activeProject = project("active");
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue([
      makeThreadFixture({
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
        id: ThreadId.make("grouped-thread"),
        title: "Grouped thread",
        pinnedAt: "2026-03-01T00:00:00.000Z",
        group: { id: "icon-group", name: "Icon group" },
      }),
    ]);
    vi.mocked(useServerConfigEnvironmentIds).mockReturnValue(
      new Set([activeProject.environmentId]),
    );
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const groupedRow = () =>
      screen.container.querySelector<HTMLElement>('[data-testid="sidebar-row-outline"]');
    await expect.poll(groupedRow).not.toBeNull();

    expect(groupedRow()!.querySelector('[data-slot="project-monogram"]')).toBeNull();
  });
});

describe("sidebar bots", () => {
  it("lists active captain threads 1:1 with project name as primary title and full-width status", async () => {
    const activeProject = project("alpha");
    const scratchProject: Project = { ...project("scratch"), isScratch: true };
    const captainThread = makeThreadFixture({
      environmentId: activeProject.environmentId,
      id: ThreadId.make("captain-1"),
      projectId: activeProject.id,
      title: "How do bots work",
      pinnedAt: "2026-01-02T00:00:00.000Z",
      note: "Watching release queue",
      captain: { promotedAt: "2026-01-01T00:00:00.000Z", status: "Building continuous profiler" },
    });
    const scratchCaptain = makeThreadFixture({
      environmentId: scratchProject.environmentId,
      id: ThreadId.make("captain-scratch"),
      projectId: scratchProject.id,
      title: "Scratch Bot",
      captain: { promotedAt: "2026-01-01T00:00:00.000Z" },
    });
    vi.mocked(useProjects).mockReturnValue([activeProject, scratchProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue([captainThread, scratchCaptain]);

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );

    const botsSection = screen.getByTestId("sidebar-bots-section");
    const projectBotRow = botsSection
      .element()
      .querySelector(
        `[data-sidebar-row="${scopedThreadKey(scopeThreadRef(activeProject.environmentId, captainThread.id))}"]`,
      );
    expect(projectBotRow).not.toBeNull();
    // Primary title is the project name, not the thread title, and the status line does not duplicate it.
    expect(projectBotRow!.textContent).toContain("alpha");
    expect(projectBotRow!.textContent).toContain("Building continuous profiler");
    expect(projectBotRow!.textContent).not.toContain("How do bots work");
    expect(projectBotRow!.textContent).not.toContain("alpha ·");
    expect(projectBotRow!.textContent).toContain("Watching release queue");
    expect(projectBotRow!.querySelector('[aria-label="Pinned"]')).not.toBeNull();
    await expect.element(botsSection.getByText("Scratch Bot")).toBeVisible();
    expect(botsSection.element().textContent).not.toContain("Lead Engineer");
  });

  it("handles right-click rename and project settings on bot cards", async () => {
    const activeProject = project("alpha");
    const captainThread = makeThreadFixture({
      environmentId: activeProject.environmentId,
      id: ThreadId.make("captain-ctx"),
      projectId: activeProject.id,
      title: "Release Captain",
      captain: { promotedAt: "2026-01-01T00:00:00.000Z" },
    });
    const showMenu = vi
      .fn()
      .mockResolvedValueOnce("rename")
      .mockResolvedValueOnce("project-settings");
    const commandRun = vi.fn().mockResolvedValue(AsyncResult.success(undefined));
    onTestFinished(() => {
      vi.mocked(useProjects).mockReset();
      vi.mocked(useQuietThreadShells).mockReset();
      vi.mocked(useServerConfigEnvironmentIds).mockReset();
      vi.mocked(readEnvironmentScope).mockReset();
      vi.mocked(useEnvironmentScope).mockReset();
      vi.mocked(useOrchestrationCommand).mockReset();
      vi.mocked(readLocalApi).mockRestore();
    });
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue([captainThread]);
    vi.mocked(useServerConfigEnvironmentIds).mockReturnValue(
      new Set([activeProject.environmentId]),
    );
    vi.mocked(readEnvironmentScope).mockReturnValue(true);
    vi.mocked(useEnvironmentScope).mockReturnValue(true);
    vi.mocked(useOrchestrationCommand).mockReturnValue(commandRun);
    // SAFETY: handleThreadContextMenu only reads contextMenu/dialogs from LocalApi in this test.
    vi.mocked(readLocalApi).mockReturnValue({
      contextMenu: { show: showMenu, close: vi.fn().mockResolvedValue(undefined) },
      dialogs: { confirm: vi.fn().mockResolvedValue(true), pickFolder: vi.fn() },
      shell: { openExternal: vi.fn(), openSystemSettings: vi.fn() },
      persistence: { getClientSettings: vi.fn(), setClientSettings: vi.fn() },
    } as unknown as NonNullable<ReturnType<typeof readLocalApi>>);

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
      { router: "/" },
    );

    const navigate = vi.spyOn(screen.router!, "navigate").mockResolvedValue(undefined);
    const botRowSelector = `[data-sidebar-row="${scopedThreadKey(scopeThreadRef(activeProject.environmentId, captainThread.id))}"]`;
    const botRow = screen.container.querySelector<HTMLElement>(botRowSelector);
    expect(botRow).not.toBeNull();

    await act(() => {
      botRow!.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: 20,
          clientY: 20,
        }),
      );
    });

    const renameInput = screen.getByRole("textbox", { name: "Thread title" });
    await expect.element(renameInput).toBeVisible();
    await userEvent.fill(renameInput, "Ops Captain");
    await userEvent.keyboard("{Enter}");

    await vi.waitFor(() =>
      expect(commandRun).toHaveBeenCalledWith({
        environmentId: activeProject.environmentId,
        input: { threadId: captainThread.id, title: "Ops Captain" },
      }),
    );

    const botRowAfterRename = screen.container.querySelector<HTMLElement>(botRowSelector);
    await act(() => {
      botRowAfterRename!.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: 20,
          clientY: 20,
        }),
      );
    });

    await vi.waitFor(() =>
      expect(navigate).toHaveBeenCalledWith(
        expect.objectContaining({
          to: "/projects/$projectKey",
        }),
      ),
    );
  });

  it("renders the Pinned section above the Bots section", async () => {
    const activeProject = project("alpha");
    const pinnedThread = makeThreadFixture({
      environmentId: activeProject.environmentId,
      id: ThreadId.make("pinned-1"),
      projectId: activeProject.id,
      title: "Pinned Thread",
      pinnedAt: "2026-01-02T00:00:00.000Z",
    });
    const captainThread = makeThreadFixture({
      environmentId: activeProject.environmentId,
      id: ThreadId.make("captain-1"),
      projectId: activeProject.id,
      title: "Release Captain",
      captain: { promotedAt: "2026-01-01T00:00:00.000Z" },
    });
    const activeThread = makeThreadFixture({
      environmentId: activeProject.environmentId,
      id: ThreadId.make("active-1"),
      projectId: activeProject.id,
      title: "Recent Thread",
    });
    onTestFinished(() => {
      vi.mocked(useProjects).mockReset();
      vi.mocked(useQuietThreadShells).mockReset();
    });
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue([pinnedThread, captainThread, activeThread]);

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );

    const pinnedHeader = screen.container.querySelector<HTMLElement>(
      '[data-testid="sidebar-pinned-header"]',
    );
    const pinnedRow = screen.container.querySelector<HTMLElement>(
      `[data-sidebar-row="${scopedThreadKey(scopeThreadRef(activeProject.environmentId, pinnedThread.id))}"]`,
    );
    const botsSection = screen.getByTestId("sidebar-bots-section").element();
    const recentsLabel = screen.container.querySelector<HTMLElement>(
      '[data-testid="sidebar-section-label"]',
    );

    expect(pinnedHeader).not.toBeNull();
    expect(pinnedRow).not.toBeNull();
    expect(recentsLabel).not.toBeNull();
    expect(
      pinnedHeader!.compareDocumentPosition(pinnedRow!) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      pinnedRow!.compareDocumentPosition(botsSection) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      botsSection.compareDocumentPosition(recentsLabel!) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(pinnedHeader!.getBoundingClientRect().top).toBeLessThan(
      botsSection.getBoundingClientRect().top,
    );
    expect(pinnedRow!.getBoundingClientRect().bottom).toBeLessThanOrEqual(
      botsSection.getBoundingClientRect().top,
    );
  });

  it("blocks creating a captain when captain mode is off and creates one in the chosen project when on", async () => {
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    const initialComposerState = useComposerDraftStore.getState();
    const alphaProject = project("alpha");
    const betaProject = project("beta");
    const createdDraftId = DraftId.make("draft-captain-beta");
    const createdThreadId = ThreadId.make("captain-beta");
    const handleNewThread = vi.fn().mockImplementation(async (projectRef) => {
      useComposerDraftStore.getState().setProjectDraftThreadId(projectRef, createdDraftId, {
        threadId: createdThreadId,
        interactionMode: "plan",
      });
      return {
        draftId: createdDraftId,
        threadId: createdThreadId,
      };
    });
    onTestFinished(() => {
      style.remove();
      vi.mocked(useServerConfigs).mockReset();
      vi.mocked(useHandleNewThread).mockReset();
      useComposerDraftStore.setState(initialComposerState, true);
      window.localStorage.removeItem("t3code:sidebar-bot-thread-avatars:v1");
    });
    vi.mocked(useProjects).mockReturnValue([alphaProject, betaProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue([]);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: scopeProjectRef(alphaProject.environmentId, alphaProject.id),
      defaultProjectFallbackReady: true,
      handleNewThread,
      routeDraftId: null,
      routeThreadRef: null,
    });
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [
          alphaProject.environmentId,
          { settings: { captainModeEnabled: false } } as unknown as EnvironmentServerConfig,
        ],
      ]),
    );

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );

    const botsSection = screen.getByTestId("sidebar-bots-section");
    await botsSection.getByRole("button", { name: "New bot" }).first().click();
    await expect.element(page.getByRole("button", { name: "Create bot" })).toBeDisabled();
    await expect
      .element(
        page.getByText("Captain mode is turned off on this server. Turn it on in Labs settings."),
      )
      .toBeVisible();
    expect(handleNewThread).not.toHaveBeenCalled();

    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [
          alphaProject.environmentId,
          { settings: { captainModeEnabled: true } } as unknown as EnvironmentServerConfig,
        ],
      ]),
    );
    await screen.rerender(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );

    await page.getByRole("combobox", { name: "Project" }).click();
    await page.getByRole("option", { name: "beta" }).click();
    await page.getByRole("radio", { name: "Reviewer" }).click();
    await page.getByRole("button", { name: "Create bot" }).click();

    await vi.waitFor(() =>
      expect(handleNewThread).toHaveBeenCalledWith(
        scopeProjectRef(betaProject.environmentId, betaProject.id),
        {
          captain: true,
          environmentSelection: "manual",
          manualEnvironment: true,
        },
      ),
    );
    expect(useComposerDraftStore.getState().getDraftThread(createdDraftId)?.interactionMode).toBe(
      "default",
    );
    expect(
      JSON.parse(window.localStorage.getItem("t3code:sidebar-bot-thread-avatars:v1") ?? "{}"),
    ).toMatchObject({
      [scopedThreadKey(scopeThreadRef(betaProject.environmentId, createdThreadId))]: "reviewer",
    });
  });

  it("lists every machine copy of a merged project so a bot can target a remote machine", async () => {
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    const localEnvId = EnvironmentId.make("local");
    const remoteEnvId = EnvironmentId.make("remote");
    const sharedRepo = {
      canonicalKey: "github.com/acme/shared",
      locator: {
        source: "git-remote" as const,
        remoteName: "origin",
        remoteUrl: "https://github.com/acme/shared.git",
      },
      rootPath: "/projects/shared",
      owner: "acme",
      name: "shared",
      displayName: "acme/shared",
    };
    const localProject: Project = {
      ...project("shared-local"),
      environmentId: localEnvId,
      title: "shared",
      repositoryIdentity: sharedRepo,
    };
    const remoteProject: Project = {
      ...project("shared-remote"),
      environmentId: remoteEnvId,
      title: "shared",
      repositoryIdentity: sharedRepo,
    };
    const handleNewThread = vi.fn().mockResolvedValue({
      draftId: DraftId.make("draft-captain-remote"),
      threadId: ThreadId.make("captain-remote"),
    });
    onTestFinished(() => {
      style.remove();
      vi.mocked(useServerConfigs).mockReset();
      vi.mocked(useHandleNewThread).mockReset();
      vi.mocked(useEnvironmentIdentities).mockRestore();
    });
    vi.mocked(useProjects).mockReturnValue([localProject, remoteProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue([]);
    vi.mocked(useEnvironmentIdentities).mockReturnValue([
      { environmentId: localEnvId, label: "Local Mac" },
      { environmentId: remoteEnvId, label: "Remote Box" },
    ]);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: scopeProjectRef(localProject.environmentId, localProject.id),
      defaultProjectFallbackReady: true,
      handleNewThread,
      routeDraftId: null,
      routeThreadRef: null,
    });
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [
          localEnvId,
          { settings: { captainModeEnabled: true } } as unknown as EnvironmentServerConfig,
        ],
        [
          remoteEnvId,
          { settings: { captainModeEnabled: true } } as unknown as EnvironmentServerConfig,
        ],
      ]),
    );

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );

    const botsSection = screen.getByTestId("sidebar-bots-section");
    await botsSection.getByRole("button", { name: "New bot" }).first().click();
    await page.getByRole("combobox", { name: "Project" }).click();
    await page.getByRole("option", { name: /Remote Box/ }).click();
    await page.getByRole("button", { name: "Create bot" }).click();

    await vi.waitFor(() =>
      expect(handleNewThread).toHaveBeenCalledWith(
        scopeProjectRef(remoteProject.environmentId, remoteProject.id),
        {
          captain: true,
          environmentSelection: "manual",
          manualEnvironment: true,
        },
      ),
    );
  });
});

describe("sidebar thread hover card", () => {
  it("lays a right-to-left machine name out right to left", async () => {
    using stack = new DisposableStack();
    const activeProject = project("active");
    const machineName = "حاسوب المكتب الرئيسي في الطابق الثاني";
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue([threadShell(activeProject.id, 0)]);
    vi.mocked(useEnvironmentIdentities).mockReturnValue([
      { environmentId: activeProject.environmentId, label: machineName },
    ]);
    stack.defer(() => vi.mocked(useEnvironmentIdentities).mockRestore());
    await using screen = await render(
      <SharedTooltipProvider>
        <SidebarProvider>
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </SidebarProvider>
      </SharedTooltipProvider>,
    );

    await userEvent.hover(screen.getByText("Thread 0").first());

    const cardLine = () =>
      Array.from(document.querySelectorAll('[data-slot="tooltip-popup"] .truncate')).find(
        (element) => element.textContent === machineName,
      );
    await expect.poll(() => cardLine()?.getAttribute("dir")).toBe("rtl");
  });
});
