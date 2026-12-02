import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts";
import { DEFAULT_SIDEBAR_VIEW } from "@t3tools/contracts/settings";
import { describe, expect, it } from "vite-plus/test";

import { threadKey } from "./entities.ts";
import { presentThreadShell, type EnvironmentThreadShell } from "./models.ts";
import { v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import {
  buildSidebarView,
  type SidebarPendingDrop,
  type SidebarViewContext,
  type SidebarViewSection,
} from "./sidebarView.ts";
import { isThreadWorking } from "./threadInbox.ts";

const environmentId = EnvironmentId.make("environment-local");
const offlineEnvironmentId = EnvironmentId.make("environment-offline");
const appProject = ProjectId.make("app");
const docsProject = ProjectId.make("docs");
const now = "2026-06-20T12:00:00.000Z";

function makeThread(
  id: string,
  overrides: Partial<EnvironmentThreadShell> = {},
): EnvironmentThreadShell {
  return {
    ...presentThreadShell(environmentId, { ...v2ThreadShell, id: ThreadId.make(id) }),
    projectId: appProject,
    createdAt: "2026-06-20T00:00:00.000Z",
    updatedAt: "2026-06-20T00:00:00.000Z",
    ...overrides,
  };
}

function makeWorkingThread(id: string, overrides: Partial<EnvironmentThreadShell> = {}) {
  const runId = RunId.make(`run-${id}`);

  return makeThread(id, {
    ...presentThreadShell(environmentId, {
      ...v2ThreadShell,
      id: ThreadId.make(id),
      latestRunId: runId,
      activeRunId: runId,
      status: "running",
    }),
    projectId: appProject,
    ...overrides,
  });
}

const groups = [
  { projectKey: "docs", memberProjectRefs: [{ environmentId, projectId: docsProject }] },
  { projectKey: "app", memberProjectRefs: [{ environmentId, projectId: appProject }] },
  {
    projectKey: "empty",
    memberProjectRefs: [{ environmentId, projectId: ProjectId.make("empty") }],
  },
];

type Group = (typeof groups)[number];

function context(overrides: Partial<SidebarViewContext<Group>> = {}): SidebarViewContext<Group> {
  return {
    now,
    observeInbox: () => ({ isWorking: isThreadWorking, returnedAt: () => undefined }),
    workingShelfEnabled: true,
    shelfStateKnown: (thread) => thread.environmentId !== offlineEnvironmentId,
    scopedProjectKeys: null,
    delegatedUnderParent: new Set(),
    pendingDrop: null,
    projectGroups: groups,
    keepEmptyProjectGroup: () => false,
    ...overrides,
  };
}

const fixture = [
  makeThread("active-old", { createdAt: "2026-06-19T00:00:00.000Z" }),
  makeThread("active-new", { createdAt: "2026-06-20T10:00:00.000Z", projectId: docsProject }),
  makeThread("pinned-b", { pinnedAt: now, pinOrderKey: "b" }),
  makeThread("pinned-a", { pinnedAt: now, pinOrderKey: "a" }),
  makeWorkingThread("working"),
  makeThread("snoozed-late", { snoozedUntil: "2026-06-21T09:00:00.000Z" }),
  makeThread("snoozed-soon", { snoozedUntil: "2026-06-20T18:00:00.000Z" }),
  makeThread("woke", {
    createdAt: "2026-06-18T00:00:00.000Z",
    snoozedUntil: "2026-06-20T11:00:00.000Z",
  }),
  makeThread("settled", { settledOverride: "settled", settledAt: "2026-06-19T00:00:00.000Z" }),
  makeThread("archived", { archivedAt: now }),
  makeThread("offline-settled", {
    environmentId: offlineEnvironmentId,
    createdAt: "2026-06-17T00:00:00.000Z",
    settledOverride: "settled",
  }),
];

const ids = (threads: readonly EnvironmentThreadShell[]) => threads.map((thread) => thread.id);

function summarize(sections: readonly SidebarViewSection<Group>[]) {
  return sections.map((section) =>
    section.kind === "project-folder"
      ? { kind: `folder:${section.group.projectKey}`, threads: ids(section.threads) }
      : { kind: section.kind, threads: ids(section.threads) },
  );
}

describe("buildSidebarView", () => {
  it("lays out the default view as the state shelves", () => {
    const view = buildSidebarView(fixture, DEFAULT_SIDEBAR_VIEW, context());

    expect(summarize(view.sections)).toEqual([
      { kind: "pinned", threads: ["pinned-a", "pinned-b"] },
      // A snooze past its wake time is back among the active threads.
      { kind: "active", threads: ["active-new", "active-old", "woke", "offline-settled"] },
      { kind: "working", threads: ["working"] },
      { kind: "snoozed", threads: ["snoozed-soon", "snoozed-late"] },
      { kind: "settled", threads: ["settled"] },
    ]);
    expect(view.workingShelfEnabled).toBe(true);
    expect(view.sectionByThreadKey.get(`${environmentId}:working`)).toBe("working");
    expect(view.sectionByThreadKey.has(`${environmentId}:archived`)).toBe(false);
  });

  it("keeps a thread on the Working shelf while the inbox holds its grace", () => {
    const view = buildSidebarView(
      fixture,
      DEFAULT_SIDEBAR_VIEW,
      context({
        observeInbox: () => ({
          isWorking: (thread) => thread.id === "active-old" || isThreadWorking(thread),
          returnedAt: () => undefined,
        }),
      }),
    );

    expect(ids(view.shelves.working)).toEqual(["working", "active-old"]);
    expect(ids(view.shelves.active)).not.toContain("active-old");
  });

  it("lists working threads as active when the Working shelf is off", () => {
    const observed: Array<readonly EnvironmentThreadShell[] | null> = [];

    const view = buildSidebarView(
      fixture,
      DEFAULT_SIDEBAR_VIEW,
      context({
        workingShelfEnabled: false,
        observeInbox: (threads) => {
          observed.push(threads);

          return { isWorking: isThreadWorking, returnedAt: () => undefined };
        },
      }),
    );

    expect(observed).toEqual([null]);
    expect(view.shelves.working).toEqual([]);
    expect(ids(view.shelves.active)).toContain("working");
  });

  it("groups active threads into project folders without a Working shelf", () => {
    const observed: Array<readonly EnvironmentThreadShell[] | null> = [];

    const view = buildSidebarView(
      fixture,
      { ...DEFAULT_SIDEBAR_VIEW, groupBy: "project" },
      context({
        observeInbox: (threads) => {
          observed.push(threads);

          return { isWorking: isThreadWorking, returnedAt: () => undefined };
        },
        keepEmptyProjectGroup: (group) => group.projectKey === "empty",
      }),
    );

    expect(observed).toEqual([null]);
    expect(view.workingShelfEnabled).toBe(false);
    expect(summarize(view.sections)).toEqual([
      { kind: "pinned", threads: ["pinned-a", "pinned-b"] },
      { kind: "folder:docs", threads: ["active-new"] },
      // Folders order active threads by the user's latest send, so a running thread lists here.
      { kind: "folder:app", threads: ["working", "active-old", "woke"] },
      { kind: "folder:empty", threads: [] },
      { kind: "working", threads: [] },
      { kind: "snoozed", threads: ["snoozed-soon", "snoozed-late"] },
      { kind: "settled", threads: ["settled"] },
    ]);
    // A thread whose project has no folder stays active, though no folder lists it.
    expect(view.sectionByThreadKey.get(`${offlineEnvironmentId}:offline-settled`)).toBe("active");
  });

  it("leaves out archived, scoped-out and delegated threads", () => {
    const view = buildSidebarView(
      fixture,
      DEFAULT_SIDEBAR_VIEW,
      context({
        scopedProjectKeys: new Set([`${environmentId}:${appProject}`]),
        delegatedUnderParent: new Set([
          threadKey({ environmentId, threadId: ThreadId.make("active-old") }),
        ]),
      }),
    );

    expect(ids(view.visibleThreads)).not.toEqual(
      expect.arrayContaining(["archived", "active-new", "active-old", "offline-settled"]),
    );
    expect(ids(view.shelves.active)).toEqual(["woke"]);
  });

  it("shows a pending drop where it was dropped, in the dropped order", () => {
    const pendingDrop: SidebarPendingDrop = {
      key: `${environmentId}:settled`,
      section: "pinned",
      occurredAt: now,
      clearsSnooze: true,
      order: [`${environmentId}:pinned-b`, `${environmentId}:settled`, `${environmentId}:pinned-a`],
      assignedKeys: new Map(),
    };

    const view = buildSidebarView(fixture, DEFAULT_SIDEBAR_VIEW, context({ pendingDrop }));

    expect(ids(view.shelves.pinned)).toEqual(["pinned-b", "settled", "pinned-a"]);
    expect(view.shelves.settled).toEqual([]);
    expect(view.sectionByThreadKey.get(`${environmentId}:settled`)).toBe("pinned");
  });
});
