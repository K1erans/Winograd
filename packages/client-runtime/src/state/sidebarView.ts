import type { EnvironmentId } from "@t3tools/contracts";
import type { SidebarView } from "@t3tools/contracts/settings";
import { orderItemsByPreferredIds } from "@t3tools/shared/Array";
import * as Match from "effect/Match";
import { scopedThreadKey, scopeThreadRef } from "../environment/scoped.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import {
  isThreadWorking,
  sortInboxThreadsByReturn,
  sortWorkingThreadsBySend,
  type InboxObservation,
} from "./threadInbox.ts";
import { effectiveSnoozed } from "./threadSettled.ts";
import { isShownUnderParent } from "./threadShell.ts";
import {
  sortActiveThreadsByOrderKey,
  sortPinnedThreadsByOrderKey,
  sortSettledThreads,
} from "./threadSort.ts";

export type SidebarSection = "pinned" | "active" | "working" | "snoozed" | "settled";

type ProjectGroup = {
  readonly memberProjectRefs: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly projectId: string;
  }>;
};

export type SidebarViewSection<G> =
  | {
      readonly kind: SidebarSection;
      readonly threads: readonly EnvironmentThreadShell[];
    }
  | {
      readonly kind: "project-folder";
      readonly group: G;
      readonly threads: readonly EnvironmentThreadShell[];
    };

/** A drop the server has not confirmed yet, shown where the user dropped it. */
export interface SidebarPendingDrop {
  readonly key: string;
  readonly section: "pinned" | "active" | "settled";
  readonly occurredAt: string;
  readonly clearsSnooze: boolean;
  readonly order: readonly string[] | null;
  readonly assignedKeys: ReadonlyMap<string, string>;
}

export interface SidebarViewContext<G extends ProjectGroup> {
  /** Snooze wakes compare against this ISO time; the caller owns the clock. */
  readonly now: string;
  /** Called with the threads, or null while the Working shelf is off. */
  readonly observeInbox: (threads: readonly EnvironmentThreadShell[] | null) => InboxObservation;
  readonly workingShelfEnabled: boolean;
  /** Snooze and settle state only counts once the thread's environment config has loaded. */
  readonly shelfStateKnown: (thread: EnvironmentThreadShell) => boolean;
  readonly scopedProjectKeys: ReadonlySet<string> | null;
  /** Tasks linked environments run for a listed thread; they show under it. */
  readonly delegatedUnderParent: ReadonlySet<string>;
  readonly pendingDrop: SidebarPendingDrop | null;
  /** Folder order when grouped by project. */
  readonly projectGroups: readonly G[];
  readonly keepEmptyProjectGroup: (group: G) => boolean;
}

const threadKeyOf = (thread: Pick<EnvironmentThreadShell, "environmentId" | "id">) =>
  scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));

/**
 * `delegatedUnderParent` holds the tasks linked environments run for a thread
 * the sidebar lists, by thread key; they show under that thread, as subagents do.
 */
export function filterSidebarV2VisibleThreads<
  T extends Pick<EnvironmentThreadShell, "archivedAt" | "environmentId" | "id" | "lineage"> & {
    projectId: string;
  },
>(
  threads: readonly T[],
  scopedProjectKeys: ReadonlySet<string> | null,
  delegatedUnderParent: ReadonlySet<string>,
): T[] {
  return threads.filter(
    (thread) =>
      thread.archivedAt === null &&
      !isShownUnderParent(
        { environmentId: thread.environmentId, threadId: thread.id },
        thread.lineage,
        delegatedUnderParent,
      ) &&
      (scopedProjectKeys === null ||
        scopedProjectKeys.has(`${thread.environmentId}:${thread.projectId}`)),
  );
}

function resolveSidebarThreadSection(input: {
  readonly snoozed: boolean;
  readonly settled: boolean;
  readonly pinned: boolean;
}): SidebarSection {
  if (input.snoozed) return "snoozed";

  if (input.settled) return "settled";

  if (input.pinned) return "pinned";

  return "active";
}

export function applySidebarThreadDrop<
  T extends Pick<
    EnvironmentThreadShell,
    | "pinnedAt"
    | "pinOrderKey"
    | "activeOrderKey"
    | "snoozedAt"
    | "snoozedUntil"
    | "settledAt"
    | "settledOverride"
    | "unsettledAt"
  >,
>(thread: T, section: "pinned" | "active" | "settled", now: string, orderKey?: string): T {
  const wasSettled = thread.settledOverride === "settled";
  const awake = { ...thread, snoozedAt: null, snoozedUntil: null };

  if (section === "settled") {
    return {
      ...awake,
      pinnedAt: null,
      pinOrderKey: null,
      activeOrderKey: null,
      settledOverride: "settled",
      settledAt: wasSettled ? (thread.settledAt ?? now) : now,
      unsettledAt: null,
    };
  }

  const resumed = wasSettled
    ? { ...awake, settledOverride: "active" as const, settledAt: null, unsettledAt: now }
    : awake;

  const moved = {
    ...resumed,
    pinnedAt: section === "pinned" ? (thread.pinnedAt ?? now) : null,
    pinOrderKey: section === "pinned" ? (orderKey ?? thread.pinOrderKey) : null,
  };

  return section === "active" && orderKey !== undefined
    ? { ...moved, activeOrderKey: orderKey }
    : moved;
}

/**
 * Folders follow `groups` order and threads keep their input order. A project
 * with no threads gets a folder only when `keepEmpty` says so. A thread whose
 * project is in no group has no folder and is left out.
 */
export function groupSidebarThreadsByProject<
  TGroup extends ProjectGroup,
  TThread extends Pick<EnvironmentThreadShell, "environmentId" | "projectId">,
>(
  groups: readonly TGroup[],
  threads: readonly TThread[],
  keepEmpty: (group: TGroup) => boolean,
): Array<{ group: TGroup; threads: TThread[] }> {
  // SAFETY: the cast only types each folder's empty thread list before threads are pushed into it.
  const folders = groups.map((group) => ({ group, threads: [] as TThread[] }));
  const folderByProject = new Map<string, (typeof folders)[number]>();

  for (const folder of folders) {
    for (const ref of folder.group.memberProjectRefs) {
      folderByProject.set(`${ref.environmentId}:${ref.projectId}`, folder);
    }
  }

  for (const thread of threads) {
    folderByProject.get(`${thread.environmentId}:${thread.projectId}`)?.threads.push(thread);
  }

  return folders.filter((folder) => folder.threads.length > 0 || keepEmpty(folder.group));
}

function firstValidTimestampMs(candidate: string | null | undefined): number {
  const parsed = candidate == null ? Number.NaN : Date.parse(candidate);

  return Number.isNaN(parsed) ? 0 : parsed;
}

/**
 * Places threads into the sidebar's shelves for `view`. `shelves` holds every
 * listed thread by section; `sections` is the rendered order, where grouping by
 * project replaces the active shelf with one section per folder.
 */
export function buildSidebarView<G extends ProjectGroup>(
  threads: readonly EnvironmentThreadShell[],
  view: SidebarView,
  context: SidebarViewContext<G>,
) {
  const { now, pendingDrop } = context;
  const groupedByProject = view.groupBy === "project";
  // Folders already separate the work, so project grouping has no Working shelf.
  const workingShelfEnabled = context.workingShelfEnabled && !groupedByProject;

  const visibleThreads = filterSidebarV2VisibleThreads(
    threads,
    context.scopedProjectKeys,
    context.delegatedUnderParent,
  );

  const inboxObservation = context.observeInbox(workingShelfEnabled ? threads : null);
  const pinned: EnvironmentThreadShell[] = [];
  const active: EnvironmentThreadShell[] = [];
  const working: EnvironmentThreadShell[] = [];
  const snoozed: EnvironmentThreadShell[] = [];
  const settled: EnvironmentThreadShell[] = [];

  const inbox = (thread: EnvironmentThreadShell, manuallyMoved = false) =>
    workingShelfEnabled &&
    (manuallyMoved ? isThreadWorking(thread) : inboxObservation.isWorking(thread))
      ? working
      : active;

  for (const thread of visibleThreads) {
    const threadKey = threadKeyOf(thread);

    if (pendingDrop?.key === threadKey) {
      const projected = applySidebarThreadDrop(
        thread,
        pendingDrop.section,
        pendingDrop.occurredAt,
        pendingDrop.assignedKeys.get(threadKey),
      );

      Match.value(pendingDrop.section)
        .pipe(
          Match.when("pinned", () => pinned),
          Match.when("settled", () => settled),
          Match.orElse(() => inbox(projected, true)),
        )
        .push(
          pendingDrop.clearsSnooze
            ? projected
            : { ...projected, snoozedAt: thread.snoozedAt, snoozedUntil: thread.snoozedUntil },
        );
      continue;
    }

    const known = context.shelfStateKnown(thread);

    const section = resolveSidebarThreadSection({
      snoozed: known && effectiveSnoozed(thread, { now }),
      settled: known && thread.settledOverride === "settled",
      pinned: thread.pinnedAt != null,
    });

    Match.value(section)
      .pipe(
        Match.when("snoozed", () => snoozed),
        Match.when("settled", () => settled),
        Match.when("pinned", () => pinned),
        Match.orElse(() => inbox(thread)),
      )
      .push(thread);
  }

  const withPendingOrder = (
    section: "pinned" | "active",
    sorted: EnvironmentThreadShell[],
  ): EnvironmentThreadShell[] =>
    pendingDrop?.section !== section || pendingDrop.order === null
      ? sorted
      : orderItemsByPreferredIds({
          items: sorted,
          preferredIds: pendingDrop.order,
          getId: threadKeyOf,
        });

  const activeThreads = withPendingOrder(
    "active",
    groupedByProject
      ? sortWorkingThreadsBySend(active)
      : workingShelfEnabled
        ? sortInboxThreadsByReturn(active, inboxObservation.returnedAt)
        : sortActiveThreadsByOrderKey(active),
  );

  const shelves: Record<SidebarSection, readonly EnvironmentThreadShell[]> = {
    pinned: withPendingOrder("pinned", sortPinnedThreadsByOrderKey(pinned)),
    active: activeThreads,
    working: sortWorkingThreadsBySend(working),
    snoozed: [...snoozed].sort(
      (left, right) =>
        firstValidTimestampMs(left.snoozedUntil) - firstValidTimestampMs(right.snoozedUntil),
    ),
    settled: sortSettledThreads(settled),
  };

  const sectionByThreadKey = new Map<string, SidebarSection>();

  for (const section of ["pinned", "active", "working", "snoozed", "settled"] as const) {
    for (const thread of shelves[section]) sectionByThreadKey.set(threadKeyOf(thread), section);
  }

  const middle: SidebarViewSection<G>[] = groupedByProject
    ? groupSidebarThreadsByProject(
        context.projectGroups,
        activeThreads,
        context.keepEmptyProjectGroup,
      ).map((folder) => ({ kind: "project-folder", ...folder }))
    : [{ kind: "active", threads: activeThreads }];

  const sections: SidebarViewSection<G>[] = [
    { kind: "pinned", threads: shelves.pinned },
    ...middle,
    { kind: "working", threads: shelves.working },
    { kind: "snoozed", threads: shelves.snoozed },
    { kind: "settled", threads: shelves.settled },
  ];

  return { sections, shelves, sectionByThreadKey, visibleThreads, workingShelfEnabled };
}
