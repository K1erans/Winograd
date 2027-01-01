import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { EnvironmentThreadShell } from "./models.ts";

/** How a device narrows its thread list. A key missing from a stored value reads as its default. */
export const ThreadListFilter = Schema.Struct({
  show: Schema.Literals(["everything", "chats", "projects"]).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed("everything" as const)),
  ),
  status: Schema.Literals(["active", "needs-you", "working", "settled", "all"]).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed("active" as const)),
  ),
  lastActivity: Schema.Literals(["any", "1d", "7d", "30d"]).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed("any" as const)),
  ),
  /** One environment's threads, or every environment's while null. */
  environmentId: Schema.NullOr(Schema.String).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(null)),
  ),
  scheduledRuns: Schema.Literals(["shown", "hidden"]).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed("shown" as const)),
  ),
});

export type ThreadListFilter = typeof ThreadListFilter.Type;

export const DEFAULT_THREAD_LIST_FILTER: ThreadListFilter = Object.freeze({
  show: "everything",
  status: "active",
  lastActivity: "any",
  environmentId: null,
  scheduledRuns: "shown",
});

const DAY_MS = 24 * 60 * 60 * 1000;

const ACTIVITY_WINDOW_MS: Record<ThreadListFilter["lastActivity"], number> = {
  any: Number.POSITIVE_INFINITY,
  "1d": DAY_MS,
  "7d": 7 * DAY_MS,
  "30d": 30 * DAY_MS,
};

export function isDefaultThreadListFilter(filter: ThreadListFilter): boolean {
  return (
    filter.show === DEFAULT_THREAD_LIST_FILTER.show &&
    filter.status === DEFAULT_THREAD_LIST_FILTER.status &&
    filter.lastActivity === DEFAULT_THREAD_LIST_FILTER.lastActivity &&
    filter.environmentId === DEFAULT_THREAD_LIST_FILTER.environmentId &&
    filter.scheduledRuns === DEFAULT_THREAD_LIST_FILTER.scheduledRuns
  );
}

/**
 * Whether the filter can hide a settled thread. Then settled threads not loaded yet can't be
 * counted, since they can't be matched.
 */
export function threadListFilterNarrowsSettled(filter: ThreadListFilter): boolean {
  return (
    filter.status === "needs-you" ||
    filter.status === "working" ||
    !isDefaultThreadListFilter({ ...filter, status: DEFAULT_THREAD_LIST_FILTER.status })
  );
}

/**
 * The filter as it applies now. A machine filter needs a choice of machines, so it
 * reads as every machine once fewer than two are present or its machine is gone.
 */
export function effectiveThreadListFilter(
  filter: ThreadListFilter,
  environmentIds: ReadonlyArray<string>,
): ThreadListFilter {
  if (
    filter.environmentId === null ||
    (environmentIds.length > 1 && environmentIds.includes(filter.environmentId))
  ) {
    return filter;
  }

  return { ...filter, environmentId: null };
}

export type ThreadActivityInput = Pick<
  EnvironmentThreadShell,
  "createdAt" | "latestRun" | "latestUserAuthoredMessageAt"
>;

function timestampMs(value: string | null | undefined): number {
  if (!value) return 0;
  const ms = Date.parse(value);

  return Number.isNaN(ms) ? 0 : ms;
}

/** When the thread last moved: created, last sent to, or last finished a run. */
export function threadActivityMs(thread: ThreadActivityInput): number {
  return Math.max(
    timestampMs(thread.createdAt),
    timestampMs(thread.latestUserAuthoredMessageAt ?? thread.latestRun?.requestedAt),
    timestampMs(thread.latestRun?.completedAt),
  );
}

export type ThreadListFilterThread = ThreadActivityInput &
  Pick<EnvironmentThreadShell, "environmentId"> & {
    readonly source: Pick<OrchestrationV2ThreadShell, "scheduledTaskId">;
  };

/** What the list already knows about a thread, from its own section and status logic. */
export interface ThreadListFilterFacts {
  /** The thread lives in the scratch (Chats) project. */
  readonly isChat: boolean;
  readonly settled: boolean;
  /** Waiting on the user: an approval, a question, a guest message, or a usage limit. */
  readonly needsYou: boolean;
  readonly working: boolean;
}

export function threadMatchesListFilter(
  thread: ThreadListFilterThread,
  filter: ThreadListFilter,
  facts: ThreadListFilterFacts,
  nowMs: number,
): boolean {
  if (filter.show === "chats" && !facts.isChat) return false;

  if (filter.show === "projects" && facts.isChat) return false;

  if (filter.environmentId !== null && thread.environmentId !== filter.environmentId) return false;

  if (filter.scheduledRuns === "hidden" && thread.source.scheduledTaskId !== undefined) {
    return false;
  }

  if (nowMs - threadActivityMs(thread) > ACTIVITY_WINDOW_MS[filter.lastActivity]) return false;

  switch (filter.status) {
    case "needs-you":
      return facts.needsYou;
    case "working":
      return facts.working;
    case "settled":
      return facts.settled;
    case "active":
    case "all":
      return true;
  }
}
