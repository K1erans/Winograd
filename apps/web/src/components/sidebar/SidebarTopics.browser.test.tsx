import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  DEFAULT_THREAD_LIST_FILTER,
  ThreadListFilter,
} from "@t3tools/client-runtime/state/thread-list-filter";
import {
  EnvironmentId,
  type LocalApi,
  ProjectId,
  ThreadId,
  TopicId,
  type ThreadTopic,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { type Locator, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { writeLocalStorageValue } from "../../hooks/useLocalStorage";
import { useHandleNewThread } from "../../hooks/useHandleNewThread";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useThreadRouteTarget } from "../../hooks/useThreadRouteTarget";
import { readLocalApi } from "../../localApi";
import { useProjects, useQuietThreadShells, useServerConfigs } from "../../state/entities";
import { useConnectedEnvironmentIds, usePrimaryEnvironmentId } from "../../state/environments";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { makeThreadFixture } from "../../test-fixtures";
import type { Project } from "../../types";
import Sidebar from "../Sidebar";
import { SidebarProvider } from "../ui/sidebar";
import { resetSidebarFilters, setSidebarGroupBy, setSidebarShow } from "./sidebarViewFilter";

const RENAME_TOPIC_LABEL = "environment-data:commands:thread:rename-topic";
const REMOVE_FROM_TOPIC_LABEL = "environment-data:commands:thread:remove-from-topic";

const CREATE_TOPIC_LABEL = "environment-data:commands:thread:create-topic";
const JOIN_TOPIC_LABEL = "environment-data:commands:thread:join-topic";

const commands = vi.hoisted(() => ({
  renameTopic: vi.fn(),
  removeFromTopic: vi.fn(),
  createTopic: vi.fn(),
  joinTopic: vi.fn(),
}));

vi.mock("../../state/entities", { spy: true });

vi.mock("../../state/environments", { spy: true });

vi.mock("../../hooks/useHandleNewThread", { spy: true });

vi.mock("../../hooks/useNowMinute", { spy: true });

vi.mock("../../hooks/useThreadRouteTarget", { spy: true });

vi.mock("../../state/session", { spy: true });

vi.mock("../../localApi", { spy: true });

vi.mock("../../commandPaletteBus", () => ({
  openCommandPalette: vi.fn(),
  isCommandPaletteOpen: () => false,
}));

vi.mock("./SidebarChrome", () => ({
  SidebarChromeHeader: () => null,
  SidebarChromeFooter: () => null,
}));

vi.mock(import("../../state/threads"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const allowed = Atom.make(true);

  return {
    ...actual,
    threadEnvironment: {
      ...actual.threadEnvironment,
      renameTopic: { ...actual.threadEnvironment.renameTopic, permissionAtom: () => allowed },
    },
  };
});

vi.mock(import("../../state/use-atom-command"), async (original) => {
  const actual = await original();

  return {
    ...actual,
    useAtomCommand: (command, options) =>
      command.label === RENAME_TOPIC_LABEL
        ? commands.renameTopic
        : actual.useAtomCommand(command, options),
  };
});

vi.mock(import("../../state/use-orchestration-command"), async (original) => {
  const actual = await original();

  return {
    ...actual,
    useOrchestrationCommand: (command, options, permitted) =>
      command.label === REMOVE_FROM_TOPIC_LABEL
        ? commands.removeFromTopic
        : command.label === CREATE_TOPIC_LABEL
          ? commands.createTopic
          : command.label === JOIN_TOPIC_LABEL
            ? commands.joinTopic
            : actual.useOrchestrationCommand(command, options, permitted),
  };
});

const environmentId = EnvironmentId.make("local");

function project(id: string): Project {
  return {
    id: ProjectId.make(id),
    environmentId,
    title: id,
    workspaceRoot: `/projects/${id}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
  };
}

const scratch = { ...project("scratch"), isScratch: true as const };

const polish: ThreadTopic = {
  id: TopicId.make("topic-polish"),
  name: "Sidebar polish",
  summary: "Counts, hover states and title fitting",
};

function thread(id: string, projectId: string, topic?: ThreadTopic): EnvironmentThreadShell {
  const shell = makeThreadFixture({
    environmentId,
    id: ThreadId.make(id),
    projectId: ProjectId.make(projectId),
    title: id,
  });

  return topic ? { ...shell, topic } : shell;
}

const fixtureThreads = [
  thread("Fix truncation", "web", polish),
  thread("Add badge", "docs", polish),
  thread("Unrelated question", "web"),
];

async function renderSidebar(options: {
  readonly groupBy: "topic" | "project";
  readonly threads?: readonly EnvironmentThreadShell[];
  readonly show?: "chats" | "projects";
  readonly status?: ThreadListFilter["status"];
}) {
  setSidebarGroupBy(options.groupBy);
  onTestFinished(resetSidebarFilters);

  if (options.show !== undefined) setSidebarShow(options.show);

  if (options.status !== undefined) {
    writeLocalStorageValue(
      "t3code:sidebar:view-filter",
      { ...DEFAULT_THREAD_LIST_FILTER, status: options.status },
      DEFAULT_THREAD_LIST_FILTER,
      ThreadListFilter,
    );
  }

  onTestFinished(() => window.localStorage.removeItem("t3code:sidebar:group-by"));
  onTestFinished(() => window.localStorage.removeItem("t3code:sidebar:collapsed-topics"));
  commands.renameTopic.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  commands.removeFromTopic.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  commands.createTopic.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  commands.joinTopic.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  const web = project("web");
  const docs = project("docs");
  vi.mocked(useNowMinute).mockReturnValue("2026-01-01T00:00");
  vi.mocked(usePrimaryEnvironmentId).mockReturnValue(environmentId);
  vi.mocked(useConnectedEnvironmentIds).mockReturnValue([environmentId]);
  vi.mocked(readEnvironmentScope).mockReturnValue(true);
  vi.mocked(useEnvironmentScope).mockReturnValue(true);
  vi.mocked(useProjects).mockReturnValue([web, docs, scratch]);
  vi.mocked(useQuietThreadShells).mockReturnValue(options.threads ?? fixtureThreads);
  vi.mocked(useThreadRouteTarget).mockReturnValue(null);
  vi.mocked(useHandleNewThread).mockReturnValue({
    activeDraftThread: null,
    activeThread: null,
    defaultProjectRef: scopeProjectRef(environmentId, web.id),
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

function contextMenuApi(show: LocalApi["contextMenu"]["show"]): LocalApi {
  const close: LocalApi["contextMenu"]["close"] = vi.fn(async () => undefined);
  const api = { contextMenu: { show, close } } satisfies Partial<LocalApi>;

  // SAFETY: these sidebar tests only reach the local API's context menu.
  return api as LocalApi;
}

const pointer = (type: string, at: { x: number; y: number }) =>
  new PointerEvent(type, {
    bubbles: true,
    cancelable: true,
    isPrimary: true,
    pointerId: 1,
    button: 0,
    buttons: type === "pointerup" ? 0 : 1,
    clientX: at.x,
    clientY: at.y,
  });

const centerOf = (element: Element) => {
  const rect = element.getBoundingClientRect();

  return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
};

/** Presses a row, moves over `target` until it lights up as a drop target, and drops. */
async function dragThread(row: Locator, target: Locator) {
  const start = centerOf(row.element());
  row.element().dispatchEvent(pointer("pointerdown", start));
  document.dispatchEvent(pointer("pointermove", { x: start.x, y: start.y + 12 }));

  const end = centerOf(target.element());
  document.dispatchEvent(pointer("pointermove", end));
  await expect.element(target).toHaveAttribute("data-drop-over", "true");
  document.dispatchEvent(pointer("pointerup", end));
}

function shownItemIds(show: ReturnType<typeof vi.fn>): string[] {
  const items: ReadonlyArray<{ readonly id: string }> = show.mock.lastCall?.[0] ?? [];

  return items.map((item) => item.id);
}

describe("sidebar topics", () => {
  it("groups same-topic threads from different projects under one header", async () => {
    await using screen = await renderSidebar({ groupBy: "topic" });

    const header = screen.getByTestId("sidebar-topic-header");
    await expect.element(header.getByText("Sidebar polish")).toBeVisible();
    await expect.element(header.getByText("2", { exact: true })).toBeVisible();
    await expect.element(header.getByText("Counts, hover states and title fitting")).toBeVisible();
    await expect.element(screen.getByText("Fix truncation")).toBeVisible();
    await expect.element(screen.getByText("Add badge")).toBeVisible();
    await expect.element(screen.getByText("Unrelated question")).toBeVisible();
    expect(screen.getByTestId("sidebar-project-folder").query()).toBeNull();
  });

  it("shows today's project folders and no topic header when grouped by project", async () => {
    await using screen = await renderSidebar({ groupBy: "project" });

    await expect.element(screen.getByText("Fix truncation")).toBeVisible();
    expect(screen.getByTestId("sidebar-topic-header").query()).toBeNull();
    expect(document.querySelectorAll('[data-testid="sidebar-project-folder"]')).toHaveLength(2);
  });

  it("hides the members of a collapsed topic and shows them again on expand", async () => {
    await using screen = await renderSidebar({ groupBy: "topic" });

    await userEvent.click(screen.getByRole("button", { name: "Collapse topic Sidebar polish" }));

    await expect
      .element(screen.getByRole("button", { name: "Expand topic Sidebar polish" }))
      .toHaveAttribute("aria-expanded", "false");
    await expect.element(screen.getByText("Fix truncation")).not.toBeInTheDocument();
    await expect.element(screen.getByText("Add badge")).not.toBeInTheDocument();
    await expect.element(screen.getByText("Unrelated question")).toBeVisible();
    expect(window.localStorage.getItem("t3code:sidebar:collapsed-topics")).toBe(
      JSON.stringify([`${environmentId}:${polish.id}`]),
    );

    await userEvent.click(screen.getByRole("button", { name: "Expand topic Sidebar polish" }));

    await expect.element(screen.getByText("Fix truncation")).toBeVisible();
    await expect.element(screen.getByText("Add badge")).toBeVisible();
  });

  it("shows the urgency dot on a collapsed topic that hides a thread waiting on the user", async () => {
    window.localStorage.setItem(
      "t3code:sidebar:collapsed-topics",
      JSON.stringify([`${environmentId}:${polish.id}`]),
    );

    await using screen = await renderSidebar({
      groupBy: "topic",
      threads: [
        thread("Fix truncation", "web", polish),
        { ...thread("Add badge", "docs", polish), hasPendingApprovals: true },
      ],
    });

    const header = screen.getByTestId("sidebar-topic-header");
    await expect.element(header.getByText("Sidebar polish")).toBeVisible();
    await expect.element(screen.getByText("Add badge")).not.toBeInTheDocument();
    await expect.element(header.getByText(", needs you")).toBeInTheDocument();
    expect(
      document.querySelector('[data-testid="sidebar-topic-header"] [data-status-dot="attention"]'),
    ).not.toBeNull();
  });

  it("shows no urgency dot on an expanded topic", async () => {
    await using screen = await renderSidebar({
      groupBy: "topic",
      threads: [
        thread("Fix truncation", "web", polish),
        { ...thread("Add badge", "docs", polish), hasPendingApprovals: true },
      ],
    });

    await expect.element(screen.getByText("Add badge")).toBeVisible();
    expect(
      document.querySelector('[data-testid="sidebar-topic-header"] [data-status-dot]'),
    ).toBeNull();
  });

  it("renames the topic from the header menu", async () => {
    const show = vi.fn().mockResolvedValue("rename");
    await using screen = await renderSidebar({ groupBy: "topic" });
    vi.mocked(readLocalApi).mockReturnValue(contextMenuApi(show));

    await userEvent.click(screen.getByText("Sidebar polish"), { button: "right" });
    await vi.waitFor(() => expect(show).toHaveBeenCalledTimes(1));
    expect(show.mock.lastCall?.[0]).toEqual([
      expect.objectContaining({ id: "rename", label: "Rename topic" }),
    ]);

    const input = screen.getByRole("textbox", { name: "Topic name" });
    await userEvent.fill(input, "Header fixes");
    await userEvent.keyboard("{Enter}");

    await vi.waitFor(() => expect(commands.renameTopic).toHaveBeenCalledTimes(1));
    expect(commands.renameTopic).toHaveBeenCalledWith({
      environmentId,
      input: { topicId: polish.id, name: "Header fixes" },
    });
  });

  it("does not rename on Escape or an unchanged name", async () => {
    const show = vi.fn().mockResolvedValue("rename");
    await using screen = await renderSidebar({ groupBy: "topic" });
    vi.mocked(readLocalApi).mockReturnValue(contextMenuApi(show));

    await userEvent.click(screen.getByText("Sidebar polish"), { button: "right" });
    await userEvent.fill(screen.getByRole("textbox", { name: "Topic name" }), "Throwaway");
    await userEvent.keyboard("{Escape}");
    await expect
      .element(screen.getByRole("button", { name: "Collapse topic Sidebar polish" }))
      .toBeVisible();

    await userEvent.click(screen.getByText("Sidebar polish"), { button: "right" });
    await userEvent.keyboard("{Enter}");
    await expect
      .element(screen.getByRole("button", { name: "Collapse topic Sidebar polish" }))
      .toBeVisible();

    expect(commands.renameTopic).not.toHaveBeenCalled();
  });

  it("removes a thread from its topic through the thread menu", async () => {
    const show = vi.fn().mockResolvedValue("remove-from-topic");
    await using screen = await renderSidebar({ groupBy: "topic" });
    vi.mocked(readLocalApi).mockReturnValue(contextMenuApi(show));

    await userEvent.click(screen.getByText("Fix truncation"), { button: "right" });

    await vi.waitFor(() => expect(commands.removeFromTopic).toHaveBeenCalledTimes(1));
    expect(commands.removeFromTopic).toHaveBeenCalledWith({
      environmentId,
      input: { threadId: ThreadId.make("Fix truncation") },
    });

    const menuIds = shownItemIds(show);

    expect(menuIds).toContain("remove-from-topic");
  });

  it("leaves Remove from topic out of the menu of a thread without a topic", async () => {
    const show = vi.fn().mockResolvedValue(null);
    await using screen = await renderSidebar({ groupBy: "topic" });
    vi.mocked(readLocalApi).mockReturnValue(contextMenuApi(show));

    await userEvent.click(screen.getByText("Unrelated question"), { button: "right" });

    await vi.waitFor(() => expect(show).toHaveBeenCalledTimes(1));
    const menuIds = shownItemIds(show);

    expect(menuIds).not.toContain("remove-from-topic");
  });

  it("groups a thread dropped on an ungrouped thread after naming, and joins a topic dropped on its header", async () => {
    onTestFinished(() => void vi.mocked(useServerConfigs).mockReset());
    // SAFETY: the sidebar reads only the config map's keys here.
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([[environmentId, {} as EnvironmentServerConfig]]),
    );

    await using screen = await renderSidebar({
      groupBy: "topic",
      threads: [...fixtureThreads, thread("Loose end", "docs")],
    });

    const row = (title: string) =>
      screen.getByTestId("sidebar-row-card").filter({ hasText: title });

    await dragThread(row("Unrelated question"), row("Loose end"));

    const name = screen.getByRole("textbox", { name: "Topic name" });
    await expect.element(screen.getByText("Name this group")).toBeVisible();
    await expect.element(name).toHaveValue("Loose end");
    await expect.element(name).toHaveFocus();
    await userEvent.fill(name, "Odds and ends");
    await expect.element(screen.getByRole("button", { name: "Create group" })).toBeVisible();
    await userEvent.keyboard("{Enter}");

    await vi.waitFor(() =>
      expect(commands.createTopic).toHaveBeenCalledWith({
        environmentId,
        input: {
          threadIds: [ThreadId.make("Unrelated question"), ThreadId.make("Loose end")],
          name: "Odds and ends",
        },
      }),
    );
    await expect.element(screen.getByText("Name this group")).not.toBeInTheDocument();

    await dragThread(row("Unrelated question"), screen.getByTestId("sidebar-topic-header"));

    await vi.waitFor(() =>
      expect(commands.joinTopic).toHaveBeenCalledWith({
        environmentId,
        input: { threadId: ThreadId.make("Unrelated question"), topicId: polish.id },
      }),
    );
    expect(screen.getByText("Name this group").query()).toBeNull();
    expect(commands.createTopic).toHaveBeenCalledTimes(1);
  });

  describe("follows the Show filter", () => {
    const chatTopic: ThreadTopic = {
      ...polish,
      id: TopicId.make("topic-chats"),
      name: "Chat topic",
    };

    const mixedThreads = [
      thread("A project member", "web", polish),
      thread("A chat member", "scratch", polish),
      thread("Plain chat", "scratch"),
    ];

    it("lists a mixed topic as a block and an ungrouped chat as a card when Show is Everything", async () => {
      await using screen = await renderSidebar({ groupBy: "topic", threads: mixedThreads });

      const header = screen.getByTestId("sidebar-topic-header");
      await expect.element(header.getByText("Sidebar polish")).toBeVisible();
      await expect.element(header.getByText("2", { exact: true })).toBeVisible();
      await expect.element(screen.getByText("A project member")).toBeVisible();
      await expect.element(screen.getByText("A chat member")).toBeVisible();
      await expect.element(screen.getByText("Plain chat")).toBeVisible();
      expect(document.querySelectorAll('[data-testid="sidebar-topic-header"]')).toHaveLength(1);
    });

    it("hides a topic's project members and lists the chat as a card when Show is Chats", async () => {
      await using screen = await renderSidebar({
        groupBy: "topic",
        show: "chats",
        threads: mixedThreads,
      });

      await expect.element(screen.getByText("A chat member")).toBeVisible();
      await expect.element(screen.getByText("Plain chat")).toBeVisible();
      await expect.element(screen.getByText("A project member")).not.toBeInTheDocument();
      expect(screen.getByTestId("sidebar-topic-header").query()).toBeNull();
    });

    it("leaves a topic of chats out when Show is Projects", async () => {
      await using screen = await renderSidebar({
        groupBy: "topic",
        show: "projects",
        threads: [
          thread("A project member", "web", polish),
          thread("Another project member", "docs", polish),
          thread("Chat one", "scratch", chatTopic),
          thread("Chat two", "scratch", chatTopic),
        ],
      });

      await expect.element(screen.getByText("A project member")).toBeVisible();
      await expect.element(screen.getByText("Another project member")).toBeVisible();
      await expect.element(screen.getByText("Chat one")).not.toBeInTheDocument();
      await expect.element(screen.getByText("Chat two")).not.toBeInTheDocument();
      expect(document.querySelectorAll('[data-testid="sidebar-topic-header"]')).toHaveLength(1);
    });
  });
});

describe("sidebar thread kind icon", () => {
  it("marks project threads as Work or Discussion and leaves a Chat unmarked", async () => {
    await using screen = await renderSidebar({
      groupBy: "project",
      threads: [
        { ...thread("Fix the build", "web"), hasChangedFiles: true },
        thread("Ask about the build", "web"),
        { ...thread("Plain chat", "scratch"), hasChangedFiles: true },
      ],
    });

    const row = (title: string) =>
      screen.getByTestId("sidebar-row-card").filter({ hasText: title });

    await expect
      .element(row("Fix the build").getByRole("img", { name: "Work thread" }))
      .toBeVisible();

    await expect
      .element(row("Ask about the build").getByRole("img", { name: "Discussion" }))
      .toBeVisible();

    await expect.element(row("Plain chat")).toBeVisible();
    expect(document.querySelectorAll('[data-testid^="thread-kind-"]')).toHaveLength(2);
  });

  it("marks settled project threads on their slim rows and leaves a settled Chat unmarked", async () => {
    onTestFinished(() => void vi.mocked(useServerConfigs).mockReset());
    // SAFETY: the sidebar reads only the config map's keys here.
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([[environmentId, {} as EnvironmentServerConfig]]),
    );

    await using screen = await renderSidebar({
      groupBy: "project",
      status: "settled",
      threads: [
        { ...thread("Fix the build", "web"), hasChangedFiles: true, settledOverride: "settled" },
        { ...thread("Ask about the build", "web"), settledOverride: "settled" },
        { ...thread("Plain chat", "scratch"), hasChangedFiles: true, settledOverride: "settled" },
      ],
    });

    const row = (title: string) =>
      screen.getByTestId("sidebar-row-slim").filter({ hasText: title });

    await expect
      .element(row("Fix the build").getByRole("img", { name: "Work thread" }))
      .toBeVisible();

    await expect
      .element(row("Ask about the build").getByRole("img", { name: "Discussion" }))
      .toBeVisible();

    await expect.element(row("Plain chat")).toBeVisible();
    expect(document.querySelectorAll('[data-testid^="thread-kind-"]')).toHaveLength(2);
  });

  it("names the kind in the row's accessible label", async () => {
    await using screen = await renderSidebar({
      groupBy: "project",
      threads: [{ ...thread("Fix the build", "web"), hasChangedFiles: true }],
    });

    await expect
      .element(screen.getByRole("button", { name: "Fix the build, web, Work thread" }))
      .toBeVisible();
  });
});
