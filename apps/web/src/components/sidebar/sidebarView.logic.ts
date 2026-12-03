import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";

import type { SidebarSection } from "../Sidebar.logic";

export type SidebarFolderDot = "attention" | "failed" | "unread" | "working";

const DOT_WEIGHT: Record<SidebarFolderDot, number> = {
  attention: 4,
  failed: 3,
  unread: 2,
  working: 1,
};

export function mostUrgentDot(
  dots: Iterable<SidebarFolderDot | null | undefined>,
): SidebarFolderDot | null {
  let most: SidebarFolderDot | null = null;

  for (const dot of dots) {
    if (dot && (most === null || DOT_WEIGHT[dot] > DOT_WEIGHT[most])) most = dot;
  }

  return most;
}

/** A folded header shows its rows' most urgent state; an open one only "needs you", since its rows show the rest. */
export function rolledUpDot(
  dot: SidebarFolderDot | null,
  expanded: boolean,
): SidebarFolderDot | null {
  return !expanded || dot === "attention" ? dot : null;
}

type ActivityInput = Pick<
  EnvironmentThreadShell,
  "createdAt" | "latestRun" | "latestUserAuthoredMessageAt"
>;

function timestampMs(value: string | null | undefined): number {
  if (!value) return 0;
  const ms = Date.parse(value);

  return Number.isNaN(ms) ? 0 : ms;
}

/** When the thread last moved: created, last sent to, or last finished a run. */
function threadActivityMs(thread: ActivityInput): number {
  return Math.max(
    timestampMs(thread.createdAt),
    timestampMs(thread.latestUserAuthoredMessageAt ?? thread.latestRun?.requestedAt),
    timestampMs(thread.latestRun?.completedAt),
  );
}

/**
 * Splits threads into keyed buckets, keeping each bucket's first-seen order and the
 * threads' order inside it.
 */
export function bucketSidebarThreads<T, K extends string>(
  threads: readonly T[],
  keyOf: (thread: T) => K,
  order?: readonly K[],
): Array<{ key: K; threads: T[] }> {
  const buckets = new Map<K, T[]>();

  for (const key of order ?? []) buckets.set(key, []);

  for (const thread of threads) {
    const key = keyOf(thread);
    const bucket = buckets.get(key);

    if (bucket) bucket.push(thread);
    else buckets.set(key, [thread]);
  }

  return [...buckets].flatMap(([key, list]) => (list.length > 0 ? [{ key, threads: list }] : []));
}

export type SidebarBranchNesting<T> =
  | { readonly kind: "thread"; readonly thread: T }
  | { readonly kind: "branch"; readonly branch: string; readonly threads: readonly T[] };

/**
 * Inside a project folder, each thread on a branch sits under that branch's line, which takes the
 * place of the branch's first thread. Threads without a branch stay plain rows.
 */
export function nestSidebarThreadsByBranch<T extends { readonly branch: string | null }>(
  threads: readonly T[],
): SidebarBranchNesting<T>[] {
  const byBranch = new Map<string, T[]>();

  for (const thread of threads) {
    if (thread.branch === null) continue;
    const list = byBranch.get(thread.branch);

    if (list) list.push(thread);
    else byBranch.set(thread.branch, [thread]);
  }

  const placed = new Set<string>();
  const items: SidebarBranchNesting<T>[] = [];

  for (const thread of threads) {
    const list = thread.branch === null ? undefined : byBranch.get(thread.branch);

    if (thread.branch === null || list === undefined) {
      items.push({ kind: "thread", thread });
      continue;
    }

    if (placed.has(thread.branch)) continue;
    placed.add(thread.branch);
    items.push({ kind: "branch", branch: thread.branch, threads: list });
  }

  return items;
}

/** The sidebar tree row of a branch line inside a project folder. */
export function sidebarBranchRowId(projectKey: string, branch: string): string {
  return `branch:${projectKey}:${branch}`;
}

/**
 * Projects whose live threads call for something, the most urgent first, each with the thread a
 * click should open: its most urgent, then most recently active.
 */
export function sidebarAttentionProjects<T extends ActivityInput>(
  entries: ReadonlyArray<{
    readonly projectKey: string;
    readonly section: SidebarSection;
    readonly dot: SidebarFolderDot | null;
    readonly thread: T;
  }>,
): Array<{ projectKey: string; dot: SidebarFolderDot; thread: T }> {
  const best = new Map<string, { projectKey: string; dot: SidebarFolderDot; thread: T }>();

  for (const entry of entries) {
    if (entry.dot === null || entry.section === "snoozed" || entry.section === "settled") continue;
    const current = best.get(entry.projectKey);

    if (
      current === undefined ||
      DOT_WEIGHT[entry.dot] > DOT_WEIGHT[current.dot] ||
      (entry.dot === current.dot &&
        threadActivityMs(entry.thread) > threadActivityMs(current.thread))
    ) {
      best.set(entry.projectKey, {
        projectKey: entry.projectKey,
        dot: entry.dot,
        thread: entry.thread,
      });
    }
  }

  return [...best.values()].toSorted(
    (left, right) =>
      DOT_WEIGHT[right.dot] - DOT_WEIGHT[left.dot] ||
      threadActivityMs(right.thread) - threadActivityMs(left.thread),
  );
}
