import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type {
  SubagentActivity,
  SubagentTree,
  SubagentTreeNode,
} from "@t3tools/client-runtime/state/subagent-tree";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { useHandleNewThread } from "../../hooks/useHandleNewThread";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useThreadRouteTarget } from "../../hooks/useThreadRouteTarget";
import {
  useProjects,
  useQuietThreadShell,
  useQuietThreadShells,
  useSubagentTree,
} from "../../state/entities";
import { useConnectedEnvironmentIds, usePrimaryEnvironmentId } from "../../state/environments";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { makeThreadFixture } from "../../test-fixtures";
import type { Project } from "../../types";
import Sidebar from "../Sidebar";
import { SidebarProvider } from "../ui/sidebar";
import { resetSidebarFilters, setSidebarGroupBy } from "./sidebarViewFilter";

vi.mock("../../state/entities", { spy: true });

vi.mock("../../state/environments", { spy: true });

vi.mock("../../hooks/useHandleNewThread", { spy: true });

vi.mock("../../hooks/useNowMinute", { spy: true });

vi.mock("../../hooks/useThreadRouteTarget", { spy: true });

vi.mock("../../state/session", { spy: true });

vi.mock("../../commandPaletteBus", () => ({
  openCommandPalette: vi.fn(),
  isCommandPaletteOpen: () => false,
}));

vi.mock("./SidebarChrome", () => ({
  SidebarChromeHeader: () => null,
  SidebarChromeFooter: () => null,
}));

const environmentId = EnvironmentId.make("local");

const web: Project = {
  id: ProjectId.make("web"),
  environmentId,
  title: "web",
  workspaceRoot: "/projects/web",
  repositoryIdentity: null,
  defaultModelSelection: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  scripts: [],
};

const PARENT = "Build the feature";

const keyOf = (id: string) => scopedThreadKey(scopeThreadRef(environmentId, ThreadId.make(id)));

function shell(id: string, parent?: string): EnvironmentThreadShell {
  const fixture = makeThreadFixture({
    environmentId,
    id: ThreadId.make(id),
    projectId: web.id,
    title: id,
  });

  if (parent === undefined) return fixture;

  return {
    ...fixture,
    lineage: {
      rootThreadId: ThreadId.make(parent),
      parentThreadId: ThreadId.make(parent),
      relationshipToParent: "subagent",
    },
  };
}

/** One parent and its children, newest first in the given order. */
function treeOf(children: ReadonlyArray<{ id: string; activity: SubagentActivity }>): SubagentTree {
  const parentKey = keyOf(PARENT);

  const nodes: SubagentTreeNode[] = children.map((child, index) => ({
    key: keyOf(child.id),
    ref: scopeThreadRef(environmentId, ThreadId.make(child.id)),
    activity: child.activity,
    lastActivityAt: `2026-01-01T00:${String(59 - index).padStart(2, "0")}:00.000Z`,
  }));

  const tokens = nodes.flatMap((node) =>
    node.activity === "finished" ? [] : [`${node.key}:run:run-1`],
  );

  return {
    childrenByParent: new Map([[parentKey, nodes]]),
    parentByChild: new Map(nodes.map((node) => [node.key, parentKey])),
    activeTokensByParent: tokens.length > 0 ? new Map([[parentKey, tokens]]) : new Map(),
    anchorByThread: new Map(),
  };
}

async function renderSidebar(options: {
  readonly children: ReadonlyArray<{ id: string; activity: SubagentActivity }>;
  readonly routeThreadId?: string;
}) {
  setSidebarGroupBy("project");
  onTestFinished(resetSidebarFilters);
  onTestFinished(() => window.localStorage.removeItem("t3code:sidebar:group-by"));
  onTestFinished(() => window.localStorage.removeItem("t3code:sidebar:expanded-subagent-parents"));

  const threads = [shell(PARENT), ...options.children.map((child) => shell(child.id, PARENT))];

  const routeThreadRef =
    options.routeThreadId === undefined
      ? null
      : scopeThreadRef(environmentId, ThreadId.make(options.routeThreadId));

  vi.mocked(useNowMinute).mockReturnValue("2026-01-01T01:00");
  vi.mocked(usePrimaryEnvironmentId).mockReturnValue(environmentId);
  vi.mocked(useConnectedEnvironmentIds).mockReturnValue([environmentId]);
  vi.mocked(readEnvironmentScope).mockReturnValue(true);
  vi.mocked(useEnvironmentScope).mockReturnValue(true);
  vi.mocked(useProjects).mockReturnValue([web]);
  vi.mocked(useQuietThreadShells).mockReturnValue(threads);
  vi.mocked(useSubagentTree).mockReturnValue(treeOf(options.children));

  vi.mocked(useQuietThreadShell).mockImplementation(
    (ref) =>
      threads.find(
        (thread) =>
          ref !== null && thread.environmentId === ref.environmentId && thread.id === ref.threadId,
      ) ?? null,
  );

  vi.mocked(useThreadRouteTarget).mockReturnValue(
    routeThreadRef === null ? null : { kind: "server", threadRef: routeThreadRef },
  );

  vi.mocked(useHandleNewThread).mockReturnValue({
    activeDraftThread: null,
    activeThread: null,
    defaultProjectRef: scopeProjectRef(environmentId, web.id),
    defaultProjectFallbackReady: true,
    handleNewThread: vi.fn().mockResolvedValue(null),
    routeDraftId: null,
    routeThreadRef,
  });

  return render(
    <SidebarProvider>
      <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
    </SidebarProvider>,
  );
}

const subagentRow = (title: string) =>
  `[data-testid="sidebar-row-subagent"][data-sidebar-row="${keyOf(title)}"]`;

describe("sidebar subagents", () => {
  it("opens a parent with a running subagent and folds it from the chevron", async () => {
    await using screen = await renderSidebar({
      children: [{ id: "Write the tests", activity: "running" }],
    });

    const child = screen.getByTestId("sidebar-row-subagent").filter({ hasText: "Write the tests" });
    await expect.element(child).toBeVisible();
    await expect.element(child).toHaveAttribute("data-sidebar-parent", keyOf(PARENT));

    const hide = screen.getByRole("button", { name: "Hide subagents" });
    await expect.element(hide).toHaveAttribute("aria-expanded", "true");
    await userEvent.click(hide);

    await expect
      .element(screen.getByRole("button", { name: "Show subagents" }))
      .toHaveAttribute("aria-expanded", "false");
    expect(document.querySelector(subagentRow("Write the tests"))).toBeNull();
    await expect.element(screen.getByText(PARENT)).toBeVisible();
  });

  it("highlights the open subagent's own row, and keeps it when the parent folds", async () => {
    await using screen = await renderSidebar({
      children: [
        { id: "Read the logs", activity: "finished" },
        { id: "Check the build", activity: "finished" },
      ],
      routeThreadId: "Read the logs",
    });

    const child = screen.getByTestId("sidebar-row-subagent").filter({ hasText: "Read the logs" });
    await expect.element(child).toHaveAttribute("aria-current", "page");
    await expect.element(screen.getByText("Check the build")).toBeVisible();

    const parentRow = screen.getByTestId("sidebar-row-card").filter({ hasText: PARENT });
    await expect.element(parentRow).toBeVisible();
    await expect.element(parentRow).not.toHaveAttribute("aria-current");

    await userEvent.click(screen.getByRole("button", { name: "Hide subagents" }));

    await expect
      .element(screen.getByRole("button", { name: "Show subagents" }))
      .toHaveAttribute("aria-expanded", "false");
    await expect.element(child).toHaveAttribute("aria-current", "page");
    expect(document.querySelector(subagentRow("Check the build"))).toBeNull();
    await expect.element(parentRow).not.toHaveAttribute("aria-current");
  });

  it("shows five finished subagents and reveals the rest from Show more", async () => {
    const children = ["One", "Two", "Three", "Four", "Five", "Six"].map((id) => ({
      id: `Task ${id}`,
      activity: "finished" as const,
    }));

    await using screen = await renderSidebar({ children });

    // Nothing is active, so the parent starts folded.
    expect(document.querySelector('[data-testid="sidebar-row-subagent"]')).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Show subagents" }));

    await expect.element(screen.getByText("Task Five")).toBeVisible();
    expect(document.querySelectorAll('[data-testid="sidebar-row-subagent"]')).toHaveLength(5);
    expect(document.querySelector(subagentRow("Task Six"))).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "Show 1 more" }));

    await expect.element(screen.getByText("Task Six")).toBeVisible();
    expect(document.querySelectorAll('[data-testid="sidebar-row-subagent"]')).toHaveLength(6);
  });
});
