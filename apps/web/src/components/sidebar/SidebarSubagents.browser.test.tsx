import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { createThreadFamilyAtoms } from "@t3tools/client-runtime/state/threads";
import type {
  SubagentActivity,
  SubagentTree,
  SubagentTreeNode,
} from "@t3tools/client-runtime/state/subagent-tree";
import { useAtomValue } from "@effect/atom-react";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadFamily } from "@t3tools/contracts/orchestrationV2";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { AppAtomRegistryProvider, appAtomRegistry } from "../../rpc/atomRegistry";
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

type ThreadFamilyAtoms = ReturnType<typeof createThreadFamilyAtoms>;

type FamilyResult = AsyncResult.AsyncResult<OrchestrationV2ThreadFamily, unknown>;

// Each mount or refresh stands in for one getThreadFamily read over the wire.
const families = await vi.hoisted(async () => {
  const reactivity = await import("effect/reactivity");
  const atoms = new Map<string, Atom.Writable<FamilyResult>>();

  return {
    mount: vi.fn<ThreadFamilyAtoms["mount"]>(),
    refresh: vi.fn<ThreadFamilyAtoms["refresh"]>(),
    atoms,
    atomFor: (threadId: string) => {
      let atom = atoms.get(threadId);

      if (atom === undefined) {
        atom = reactivity.Atom.make<FamilyResult>(reactivity.AsyncResult.initial(true)).pipe(
          reactivity.Atom.keepAlive,
        );
        atoms.set(threadId, atom);
      }

      return atom;
    },
  };
});

vi.mock(import("../../state/threads"), async (original) => {
  const actual = await original();

  return {
    ...actual,
    threadFamilies: {
      ...actual.threadFamilies,
      mount: families.mount,
      refresh: families.refresh,
      // SAFETY: the sidebar only reads the family result through threadFamilyRead.
      familyAtom: ((_environmentId: string, threadId: string) =>
        families.atomFor(threadId)) as never,
    },
  };
});

const setFamily = (threadId: string, result: FamilyResult) =>
  act(() => appAtomRegistry.set(families.atomFor(threadId), result));

const treeAtom = Atom.make<SubagentTree | null>(null).pipe(Atom.keepAlive);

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
    childrenByParent: nodes.length > 0 ? new Map([[parentKey, nodes]]) : new Map(),
    parentByChild: new Map(nodes.map((node) => [node.key, parentKey])),
    activeTokensByParent: tokens.length > 0 ? new Map([[parentKey, tokens]]) : new Map(),
    anchorByThread: new Map(),
    countedParents: new Map(),
  };
}

const counted = (tree: SubagentTree): SubagentTree => ({
  ...tree,
  countedParents: new Map([[keyOf(PARENT), scopeThreadRef(environmentId, ThreadId.make(PARENT))]]),
});

async function renderSidebar(options: {
  readonly children: ReadonlyArray<{ id: string; activity: SubagentActivity }>;
  readonly routeThreadId?: string;
  /** The parent's shell carries a subagent count. */
  readonly counted?: boolean;
}) {
  families.mount.mockReset().mockReturnValue(() => undefined);
  families.refresh.mockReset();
  families.atoms.clear();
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
  const tree = treeOf(options.children);
  appAtomRegistry.set(treeAtom, options.counted === true ? counted(tree) : tree);
  vi.mocked(useSubagentTree).mockImplementation(() => useAtomValue(treeAtom) ?? tree);

  // A subagent the family read brings in is missing from the shell threads.
  vi.mocked(useQuietThreadShell).mockImplementation((ref) =>
    ref === null
      ? null
      : (threads.find(
          (thread) => thread.environmentId === ref.environmentId && thread.id === ref.threadId,
        ) ?? shell(ref.threadId, PARENT)),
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
    <AppAtomRegistryProvider>
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>
    </AppAtomRegistryProvider>,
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

  it("shows a chevron for a counted parent and reads its family only once opened", async () => {
    await using screen = await renderSidebar({ children: [], counted: true });

    const show = screen.getByRole("button", { name: "Show subagents" });
    await expect.element(show).toHaveAttribute("aria-expanded", "false");
    expect(families.mount).not.toHaveBeenCalled();

    await userEvent.click(show);

    await expect.element(screen.getByText("Loading subagents…")).toBeVisible();
    expect(families.mount).toHaveBeenCalledTimes(1);
    expect(families.mount.mock.calls[0]?.slice(1)).toEqual([environmentId, PARENT]);

    await setFamily(PARENT, AsyncResult.success({ snapshotSequence: 1, threads: [] }));
    await act(() =>
      appAtomRegistry.set(
        treeAtom,
        counted(treeOf([{ id: "Write the tests", activity: "finished" }])),
      ),
    );

    await expect.element(screen.getByText("Write the tests")).toBeVisible();
    expect(screen.getByText("Loading subagents…").query()).toBeNull();
    expect(families.mount).toHaveBeenCalledTimes(1);
  });

  it("reads the family of an open parent whose shell has a child but no count", async () => {
    await using screen = await renderSidebar({
      children: [{ id: "Write the tests", activity: "finished" }],
    });

    expect(families.mount).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Show subagents" }));

    await expect.element(screen.getByText("Write the tests")).toBeVisible();
    expect(families.mount).toHaveBeenCalledTimes(1);
    expect(families.mount.mock.calls[0]?.slice(1)).toEqual([environmentId, PARENT]);
  });

  it("offers a retry when the family read fails", async () => {
    await using screen = await renderSidebar({ children: [], counted: true });

    await userEvent.click(screen.getByRole("button", { name: "Show subagents" }));
    await setFamily(PARENT, AsyncResult.failure(Cause.fail("offline")));

    await expect.element(screen.getByText("Couldn't load subagents")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));

    expect(families.refresh).toHaveBeenCalledTimes(1);
    expect(families.refresh.mock.calls[0]?.slice(1)).toEqual([environmentId, PARENT]);
  });

  it("drops the chevron when a settled read finds no subagents", async () => {
    await using screen = await renderSidebar({ children: [], counted: true });

    await userEvent.click(screen.getByRole("button", { name: "Show subagents" }));
    await setFamily(PARENT, AsyncResult.success({ snapshotSequence: 1, threads: [] }));

    await expect
      .element(screen.getByRole("button", { name: /subagents$/ }))
      .not.toBeInTheDocument();
    expect(screen.getByText("Loading subagents…").query()).toBeNull();
  });

  it("shows no chevron for a parent without a count or children", async () => {
    await using screen = await renderSidebar({ children: [] });

    await expect.element(screen.getByText(PARENT)).toBeVisible();
    expect(screen.getByRole("button", { name: "Show subagents" }).query()).toBeNull();
    expect(families.mount).not.toHaveBeenCalled();
  });
});
