import {
  type ThreadActivityInput,
  threadActivityMs,
} from "@t3tools/client-runtime/state/thread-list-filter";

import type { SidebarSection } from "../Sidebar.logic";

export type SidebarFolderDot = "attention" | "failed" | "unread" | "working";

/** A dot that calls for the user; a working thread asks for nothing until it finishes. */
export type SidebarAttentionDot = Exclude<SidebarFolderDot, "working">;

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

/**
 * Projects whose live threads call for something, the most urgent first, each with the thread a
 * click should open: its most urgent, then most recently active.
 */
export function sidebarAttentionProjects<T extends ThreadActivityInput>(
  entries: ReadonlyArray<{
    readonly projectKey: string;
    readonly section: SidebarSection;
    readonly dot: SidebarFolderDot | null;
    readonly thread: T;
  }>,
): Array<{ projectKey: string; dot: SidebarAttentionDot; thread: T }> {
  const best = new Map<string, { projectKey: string; dot: SidebarAttentionDot; thread: T }>();

  for (const entry of entries) {
    if (
      entry.dot === null ||
      entry.dot === "working" ||
      entry.section === "snoozed" ||
      entry.section === "settled"
    ) {
      continue;
    }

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
