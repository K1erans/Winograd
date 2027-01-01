import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";

import { scopedThreadKey } from "../environment/scoped.ts";
import { threadKey } from "./entities.ts";
import type { ThreadFamilyRead } from "./threadFamilies.ts";

// An async question outlives the subagent's run, but once that run ends the
// parent is no longer waiting on the answer, so it stops counting as input.
// The activity run stays set when a follow-up is queued behind a blocked run;
// older servers omit it, so fall back to the latest run's status.
export const isChildRunLive = (
  thread: Pick<OrchestrationV2ThreadShell, "activityRunStatus" | "status">,
) =>
  thread.activityRunStatus !== undefined
    ? thread.activityRunStatus !== null
    : thread.status === "preparing" ||
      thread.status === "starting" ||
      thread.status === "running" ||
      thread.status === "waiting";

export type SubagentActivity = "waiting" | "running" | "finished";

/** Keys are the sidebar's row keys (scopedThreadKey), so rows look the tree up directly. */
export interface SubagentTreeNode {
  readonly key: string;
  readonly ref: ScopedThreadRef;
  readonly activity: SubagentActivity;
  /** ISO time of the latest run's end or start, else creation; never a streaming field. */
  readonly lastActivityAt: string;
}

export interface SubagentTree {
  /** Children per parent key, ordered: waiting, running, finished; newest lastActivityAt first inside each. Only parents with children. */
  readonly childrenByParent: ReadonlyMap<string, ReadonlyArray<SubagentTreeNode>>;
  /** Parent key per nested child key. */
  readonly parentByChild: ReadonlyMap<string, string>;
  /** Activity tokens of every descendant (children, grandchildren, ...) per ancestor key. Only ancestors with at least one token. */
  readonly activeTokensByParent: ReadonlyMap<string, ReadonlyArray<string>>;
  /** The nested child a side chat or workflow step under it stands in for, when that child is open. */
  readonly anchorByThread: ReadonlyMap<string, string>;
  /** Every non-archived thread the server counts subagents for, loaded or not. */
  readonly countedParents: ReadonlyMap<string, ScopedThreadRef>;
}

export const EMPTY_SUBAGENT_TREE: SubagentTree = {
  childrenByParent: new Map(),
  parentByChild: new Map(),
  activeTokensByParent: new Map(),
  anchorByThread: new Map(),
  countedParents: new Map(),
};

const SUBAGENT_LIST_CAP = 5;

const ACTIVITY_ORDER: Record<SubagentActivity, number> = { waiting: 0, running: 1, finished: 2 };

function nestingParentKey(
  ref: ScopedThreadRef,
  thread: OrchestrationV2ThreadShell,
  delegatedUnderParent: ReadonlySet<string>,
): string | null {
  const { lineage } = thread;

  if (
    lineage.relationshipToParent === "subagent" &&
    lineage.sideChat !== true &&
    lineage.workflowStep !== true &&
    lineage.parentThreadId !== null
  ) {
    return scopedThreadKey({ environmentId: ref.environmentId, threadId: lineage.parentThreadId });
  }

  // delegatedUnderParent holds entity keys; the tree speaks the sidebar's row keys.
  return thread.delegatedFrom != null && delegatedUnderParent.has(threadKey(ref))
    ? scopedThreadKey({
        environmentId: thread.delegatedFrom.environmentId,
        threadId: thread.delegatedFrom.threadId,
      })
    : null;
}

const runIdOf = (thread: OrchestrationV2ThreadShell) =>
  thread.activeRunId ?? thread.latestRunId ?? "live";

/**
 * Provider-native subagents have no runs of their own; their parent lists the ones at work.
 * They can outlast a parent turn, so their token ignores the parent's run. An older server
 * sends only a count, so its parent is keyed under `countOnly` and opens as a whole.
 */
function runningNativeSubagents(
  threads: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly thread: OrchestrationV2ThreadShell;
  }>,
) {
  const running = new Set<string>();
  const countOnly = new Map<string, string>();

  for (const { environmentId, thread } of threads) {
    if (thread.archivedAt !== null || (thread.runningSubagentCount ?? 0) === 0) continue;
    const runId = runIdOf(thread);

    if (thread.runningSubagentThreadIds === undefined) {
      countOnly.set(scopedThreadKey({ environmentId, threadId: thread.id }), runId);
      continue;
    }

    for (const threadId of thread.runningSubagentThreadIds) {
      running.add(scopedThreadKey({ environmentId, threadId }));
    }
  }

  return { running, countOnly };
}

export function buildSubagentTree(
  threads: Iterable<{
    readonly environmentId: EnvironmentId;
    readonly thread: OrchestrationV2ThreadShell;
    /** Cached from an environment that is not connected, so its runs can't be trusted as live. */
    readonly stale?: boolean;
  }>,
  delegatedUnderParent: ReadonlySet<string>,
): SubagentTree {
  const entries = [...threads];
  const native = runningNativeSubagents(entries);

  const candidates = new Map<
    string,
    { readonly parent: string; readonly node: SubagentTreeNode; readonly tokens: string[] }
  >();

  const archived = new Set<string>();
  const lineageParentByThread = new Map<string, string>();
  const countedParents = new Map<string, ScopedThreadRef>();

  for (const { environmentId, thread, stale } of entries) {
    const ref = { environmentId, threadId: thread.id };
    const key = scopedThreadKey(ref);

    if (thread.archivedAt !== null) {
      archived.add(key);
      continue;
    }

    if ((thread.subagentCount ?? 0) > 0) countedParents.set(key, ref);

    const parent = nestingParentKey(ref, thread, delegatedUnderParent);

    if (parent === null) {
      if (
        thread.lineage.parentThreadId !== null &&
        (thread.lineage.sideChat === true || thread.lineage.workflowStep === true)
      ) {
        lineageParentByThread.set(
          key,
          scopedThreadKey({ environmentId, threadId: thread.lineage.parentThreadId }),
        );
      }

      continue;
    }

    const ownRunLive = isChildRunLive(thread);
    const nativeRunning = !ownRunLive && native.running.has(key);
    const request = thread.pendingRuntimeRequest;

    const activity: SubagentActivity =
      stale === true || (!ownRunLive && !nativeRunning)
        ? "finished"
        : request === null
          ? "running"
          : "waiting";

    const run = `${key}:run:${nativeRunning ? "native" : runIdOf(thread)}`;

    candidates.set(key, {
      parent,
      tokens:
        activity === "finished"
          ? []
          : request === null
            ? [run]
            : [run, `${key}:request:${request.id}`],
      node: {
        key,
        ref,
        activity,
        lastActivityAt: DateTime.formatIso(
          thread.latestRunCompletedAt ?? thread.latestRunStartedAt ?? thread.createdAt,
        ),
      },
    });
  }

  // A child shows only under a rendered parent: drop chains through an archived thread or a cycle.
  const included = new Map<string, boolean>();

  const isIncluded = (key: string): boolean => {
    const known = included.get(key);

    if (known !== undefined) return known;
    included.set(key, false);

    const parent = candidates.get(key)?.parent;

    const result =
      parent !== undefined && (candidates.has(parent) ? isIncluded(parent) : !archived.has(parent));

    included.set(key, result);

    return result;
  };

  const childrenByParent = new Map<string, SubagentTreeNode[]>();
  const parentByChild = new Map<string, string>();

  for (const [key, { parent, node }] of candidates) {
    if (!isIncluded(key)) continue;
    parentByChild.set(key, parent);
    const siblings = childrenByParent.get(parent);

    if (siblings === undefined) childrenByParent.set(parent, [node]);
    else siblings.push(node);
  }

  if (parentByChild.size === 0 && countedParents.size === 0) return EMPTY_SUBAGENT_TREE;

  for (const siblings of childrenByParent.values()) {
    siblings.sort(
      (left, right) =>
        ACTIVITY_ORDER[left.activity] - ACTIVITY_ORDER[right.activity] ||
        (left.lastActivityAt < right.lastActivityAt
          ? 1
          : left.lastActivityAt > right.lastActivityAt
            ? -1
            : 0),
    );
  }

  const activeTokensByParent = new Map<string, string[]>();

  const addTokens = (ancestors: ReadonlyArray<string>, tokens: ReadonlyArray<string>) => {
    for (const ancestor of ancestors) {
      const existing = activeTokensByParent.get(ancestor);

      if (existing === undefined) activeTokensByParent.set(ancestor, [...tokens]);
      else existing.push(...tokens);
    }
  };

  for (const key of parentByChild.keys()) {
    const tokens = candidates.get(key)?.tokens ?? [];

    if (tokens.length > 0) addTokens(subagentAncestorKeys(key, parentByChild), tokens);
  }

  for (const [parentKey, runId] of native.countOnly) {
    if (!childrenByParent.has(parentKey)) continue;
    addTokens(
      [parentKey, ...subagentAncestorKeys(parentKey, parentByChild)],
      [`${parentKey}:subagents:${runId}`],
    );
  }

  const anchorByThread = new Map<string, string>();

  for (const key of lineageParentByThread.keys()) {
    const seen = new Set([key]);
    let parent = lineageParentByThread.get(key);

    while (parent !== undefined && !parentByChild.has(parent) && !seen.has(parent)) {
      seen.add(parent);
      parent = lineageParentByThread.get(parent);
    }

    if (parent !== undefined && parentByChild.has(parent)) anchorByThread.set(key, parent);
  }

  return { childrenByParent, parentByChild, activeTokensByParent, anchorByThread, countedParents };
}

/**
 * Whether a parent row gets a chevron. A counted parent keeps it until a settled family read
 * finds no children, which means the count went stale (a subagent archived elsewhere).
 */
export const hasSubagents = (
  tree: SubagentTree,
  key: string,
  familyRead: ThreadFamilyRead | undefined,
) => tree.childrenByParent.has(key) || (tree.countedParents.has(key) && familyRead !== "settled");

/** The tree row the open route stands under: itself when nested, else the nested child it hangs off. */
export function subagentRouteKey(routeKey: string | null, tree: SubagentTree): string | null {
  return routeKey === null ? null : (tree.anchorByThread.get(routeKey) ?? routeKey);
}

/** Nesting ancestors of a key, nearest first; cycle-safe. */
export function subagentAncestorKeys(
  key: string,
  parentByChild: SubagentTree["parentByChild"],
): string[] {
  const ancestors: string[] = [];
  const seen = new Set([key]);
  let parent = parentByChild.get(key);

  while (parent !== undefined && !seen.has(parent)) {
    ancestors.push(parent);
    seen.add(parent);
    parent = parentByChild.get(parent);
  }

  return ancestors;
}

/** Tokens the open route adds: `${routeKey}:route` for each of the route thread's nesting ancestors (keyed by ancestor). */
export function routeActiveTokens(
  routeKey: string | null,
  tree: SubagentTree,
): ReadonlyMap<string, string> {
  if (routeKey === null) return new Map();
  const token = `${routeKey}:route`;

  return new Map(
    subagentAncestorKeys(routeKey, tree.parentByChild).map((ancestor) => [ancestor, token]),
  );
}

/** Open = hand-opened on this device, or some current token was not active when the user last folded it. */
export function isSubagentParentOpen(input: {
  readonly handOpen: boolean;
  /** Descendants' tokens plus the route token, if any. */
  readonly activeTokens: ReadonlyArray<string>;
  readonly foldedTokens: ReadonlySet<string> | undefined;
}): boolean {
  return (
    input.handOpen || input.activeTokens.some((token) => input.foldedTokens?.has(token) !== true)
  );
}

export interface SubagentFoldState {
  /** Hand-opened parent keys, persisted per device. */
  readonly expanded: ReadonlyArray<string>;
  /** Session only: the tokens active when each parent was folded by hand. */
  readonly folded: ReadonlyMap<string, ReadonlySet<string>>;
}

/** Chevron click. Open → drop from expanded, remember current tokens as folded. Closed → add to expanded, forget folded. */
export function toggleSubagentParent(
  state: SubagentFoldState,
  parentKey: string,
  activeTokens: ReadonlyArray<string>,
  open: boolean,
): SubagentFoldState {
  const folded = new Map(state.folded);
  const expanded = state.expanded.filter((key) => key !== parentKey);

  if (open) {
    folded.set(parentKey, new Set(activeTokens));

    return { expanded, folded };
  }

  folded.delete(parentKey);

  return { expanded: [...expanded, parentKey], folded };
}

/** First SUBAGENT_LIST_CAP children (all when showAll), plus `keepKey`'s child if it sits past the cap; hiddenCount = the rest. */
export function shownSubagentChildren(
  children: ReadonlyArray<SubagentTreeNode>,
  input: { readonly showAll: boolean; readonly keepKey: string | null },
) {
  if (input.showAll || children.length <= SUBAGENT_LIST_CAP) {
    return { shown: children, hiddenCount: 0 };
  }

  const shown = children.slice(0, SUBAGENT_LIST_CAP);
  const kept = children.slice(SUBAGENT_LIST_CAP).find((child) => child.key === input.keepKey);

  if (kept !== undefined) shown.push(kept);

  return { shown, hiddenCount: children.length - shown.length };
}

/**
 * The row that shows the open route: the route thread's own nested row when it hangs under
 * listedRowKey (the stand-in from resolveListedAncestorThreadRef). Folded parents keep that row,
 * so folding never moves the highlight. A route thread that is not in the tree returns listedRowKey.
 */
export function resolveNestedRouteRowKey(
  routeKey: string | null,
  listedRowKey: string | null,
  tree: SubagentTree,
): string | null {
  if (routeKey === null || listedRowKey === null) return listedRowKey;

  return subagentAncestorKeys(routeKey, tree.parentByChild).includes(listedRowKey)
    ? routeKey
    : listedRowKey;
}
