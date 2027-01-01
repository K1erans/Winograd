import type { EnvironmentThreadShell } from "./models.ts";
import {
  filterVisibleThreadListThreads,
  type FilterVisibleThreadListOptions,
} from "./threadList.ts";
import { threadActivityMs } from "./threadListFilter.ts";
import { effectiveSnoozed } from "./threadSettled.ts";
import {
  hasUnseenCompletion,
  resolveThreadListRowStatus,
  type ThreadListRowStatusInput,
} from "./threadStatus.ts";

export type ThreadNotificationDot = "attention" | "failed" | "unread";

export type ThreadNotificationStatus =
  | "approval"
  | "input"
  | "action"
  | "request"
  | "limited"
  | "failed"
  | "unread";

export interface ThreadNotificationEntry<
  T extends EnvironmentThreadShell = EnvironmentThreadShell,
> {
  readonly thread: T;
  readonly dot: ThreadNotificationDot;
  readonly status: ThreadNotificationStatus;
  readonly activityMs: number;
}

export interface SelectThreadNotificationsOptions<
  T extends EnvironmentThreadShell,
> extends FilterVisibleThreadListOptions {
  readonly now: string;
  readonly resolveLastVisitedAt?: ((thread: T) => string | null | undefined) | undefined;
}

const DOT_WEIGHT: Record<ThreadNotificationDot, number> = {
  attention: 3,
  failed: 2,
  unread: 1,
};

function classifyNotificationStatus(
  thread: ThreadListRowStatusInput,
): { readonly dot: ThreadNotificationDot; readonly status: ThreadNotificationStatus } | null {
  const status = resolveThreadListRowStatus(thread);

  if (
    status === "approval" ||
    status === "input" ||
    status === "action" ||
    status === "request" ||
    status === "limited"
  ) {
    return { dot: "attention", status };
  }

  if (status === "failed") {
    return { dot: "failed", status: "failed" };
  }

  if (status === "ready" && hasUnseenCompletion(thread)) {
    return { dot: "unread", status: "unread" };
  }

  return null;
}

/**
 * Live threads that call for the user's look, ordered most urgent first and then most recently
 * active. Excludes archived, settled, snoozed, and child threads shown under a parent.
 */
export function selectThreadNotifications<T extends EnvironmentThreadShell>(
  threads: readonly T[],
  options: SelectThreadNotificationsOptions<T>,
): ThreadNotificationEntry<T>[] {
  const visible = filterVisibleThreadListThreads(threads, options);
  const entries: ThreadNotificationEntry<T>[] = [];

  for (const thread of visible) {
    if (thread.settledOverride === "settled") continue;

    if (effectiveSnoozed(thread, { now: options.now })) continue;

    const lastVisitedAt = options.resolveLastVisitedAt
      ? options.resolveLastVisitedAt(thread)
      : thread.lastVisitedAt;

    const classified = classifyNotificationStatus(
      lastVisitedAt === thread.lastVisitedAt ? thread : { ...thread, lastVisitedAt },
    );

    if (!classified) continue;

    entries.push({
      thread,
      dot: classified.dot,
      status: classified.status,
      activityMs: threadActivityMs(thread),
    });
  }

  return [...entries].sort(
    (left, right) =>
      DOT_WEIGHT[right.dot] - DOT_WEIGHT[left.dot] || right.activityMs - left.activityMs,
  );
}

export function mostUrgentThreadNotificationDot(
  entries: ReadonlyArray<Pick<ThreadNotificationEntry, "dot">>,
): ThreadNotificationDot | null {
  let most: ThreadNotificationDot | null = null;

  for (const entry of entries) {
    if (most === null || DOT_WEIGHT[entry.dot] > DOT_WEIGHT[most]) {
      most = entry.dot;
    }
  }

  return most;
}
