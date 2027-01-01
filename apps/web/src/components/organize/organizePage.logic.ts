import { EnvironmentId, type ProjectId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrganizeAcceptResult,
  OrganizeBoard,
  OrganizeGroup,
  OrganizeGroupId,
  OrganizePreview,
  OrganizeReadiness,
  OrganizeSweepStatus,
  OrganizeUndoResult,
} from "@t3tools/contracts/organize";
import { buildProjectTree } from "@t3tools/shared/projectTree";
import * as Predicate from "effect/Predicate";

export interface OrganizeSearch {
  readonly environment?: string | undefined;
}

export function organizeSearchFromUrl(raw: { readonly environment?: unknown }): OrganizeSearch {
  const environment = Predicate.isString(raw.environment) ? raw.environment.trim() : "";

  // Always set, so a bad value cannot fall through from the parent route's unvalidated search.
  return { environment: environment === "" ? undefined : environment.slice(0, 200) };
}

/**
 * The environment the address names, once the app knows it; else the primary when it supports
 * Organize, else the first that does. `known` is null until the app has listed its environments.
 */
export function organizeEnvironmentChoice(input: {
  readonly requested: string | undefined;
  readonly primary: EnvironmentId | null;
  readonly known: ReadonlyArray<EnvironmentId> | null;
  readonly supported: ReadonlyArray<EnvironmentId>;
}): EnvironmentId | null {
  const { requested, primary, known, supported } = input;

  if (requested !== undefined) {
    const named = known === null ? requested : known.find((id) => id === requested);

    if (named !== undefined) return EnvironmentId.make(named);
  }

  if (primary !== null && supported.includes(primary)) return primary;

  return supported[0] ?? primary;
}

/**
 * The Chats-view entry to Organize: null when no environment supports it. It names the Machine
 * filter's environment only when the page would not open that one by default.
 */
export function organizeEntry(input: {
  readonly filtered: string | null;
  readonly primary: EnvironmentId | null;
  readonly supported: ReadonlyArray<EnvironmentId>;
}): { readonly environment: EnvironmentId | undefined } | null {
  const { filtered, primary, supported } = input;

  if (supported.length === 0) return null;

  const fallback = organizeEnvironmentChoice({
    requested: undefined,
    primary,
    known: null,
    supported,
  });

  return { environment: supported.find((id) => id === filtered && id !== fallback) };
}

/** A proposed group whose accept stopped partway: the server takes only a retry of the accept. */
export function acceptInterrupted(group: OrganizeGroup) {
  return group.status === "proposed" && group.chats.some((chat) => chat.state === "moved");
}

const proposedOrder = (group: OrganizeGroup) => (group.target.kind === "project" ? 0 : 1);

export function organizeSections(board: OrganizeBoard) {
  return {
    proposed: board.groups
      .filter((group) => group.status === "proposed")
      .toSorted((left, right) => proposedOrder(left) - proposedOrder(right)),
    done: board.groups.filter((group) => group.status === "accepted" && group.canUndo),
  };
}

export type OrganizePhase =
  | { readonly kind: "loading" }
  | { readonly kind: "running"; readonly checked: number; readonly total: number }
  | { readonly kind: "review" }
  | { readonly kind: "intro" };

export function organizePhase(board: OrganizeBoard | null): OrganizePhase {
  if (board === null) return { kind: "loading" };

  if (board.sweep?.state === "running") {
    return { kind: "running", checked: board.sweep.checked, total: board.sweep.total };
  }

  return board.groups.some((group) => group.status === "proposed")
    ? { kind: "review" }
    : { kind: "intro" };
}

export type OrganizeBlocker = Exclude<OrganizeReadiness, "ready">;

/** Why Organize can't ask Jev now, else why the last sweep stopped; null when neither applies. */
export function organizeBlocker(
  board: OrganizeBoard,
  preview: OrganizePreview | null,
): OrganizeBlocker | null {
  if (preview !== null && preview.readiness !== "ready") return preview.readiness;

  return board.sweep?.state === "stopped" ? (board.sweep.skipped ?? null) : null;
}

/** What the last finished sweep could not cover: where it stopped, and chats over the cap. */
export function sweepReport(sweep: OrganizeSweepStatus | null) {
  if (sweep === null || sweep.state === "running") return null;

  return {
    stopped: sweep.state === "stopped" ? { checked: sweep.checked, total: sweep.total } : null,
    leftOut: sweep.leftOut,
  };
}

export interface OrganizeProject {
  readonly environmentId: EnvironmentId;
  readonly id: ProjectId;
  readonly title: string;
  readonly parentProjectId?: ProjectId | null | undefined;
  readonly archivedAt?: string | null | undefined;
  readonly isScratch?: true;
}

/**
 * A project group's project path, or a new group's name (its created project's path once
 * accepted). Null when the environment's projects do not hold the group's project.
 */
export function groupLabel(
  group: OrganizeGroup,
  projects: ReadonlyArray<OrganizeProject>,
  environmentId: EnvironmentId,
): string | null {
  const tree = buildProjectTree(
    projects.filter((project) => project.environmentId === environmentId),
  );

  const pathOf = (projectId: ProjectId) =>
    tree.get(projectId) === undefined ? null : tree.pathLabel(projectId);

  if (group.target.kind === "project") return pathOf(group.target.projectId);

  const created = group.acceptedProjectId === null ? null : pathOf(group.acceptedProjectId);

  return created ?? group.target.name;
}

/** Open projects of the environment a new group can land in, by path. */
export function parentOptions(
  projects: ReadonlyArray<OrganizeProject>,
  environmentId: EnvironmentId,
) {
  const members = projects.filter((project) => project.environmentId === environmentId);
  const tree = buildProjectTree(members);

  return members
    .flatMap((project) =>
      project.isScratch !== true && project.archivedAt == null
        ? [{ id: project.id, label: tree.pathLabel(project.id) }]
        : [],
    )
    .toSorted((left, right) => left.label.localeCompare(right.label));
}

export interface MoveTarget {
  readonly id: OrganizeGroupId;
  readonly label: string;
  /** Set when another group has the same label, to tell the two apart. */
  readonly firstChat: string | null;
}

/** The other proposed groups a chat can move to: not one whose accept was interrupted. */
export function moveTargets(
  proposed: ReadonlyArray<OrganizeGroup>,
  fromGroupId: OrganizeGroupId,
  labelOf: (group: OrganizeGroup) => string,
): ReadonlyArray<MoveTarget> {
  const labeled = proposed.map((group) => ({ group, label: labelOf(group) }));

  return labeled.flatMap(({ group, label }) => {
    if (group.id === fromGroupId || acceptInterrupted(group)) return [];
    const shared = labeled.filter((other) => other.label === label).length > 1;

    return [{ id: group.id, label, firstChat: shared ? (group.chats[0]?.title ?? null) : null }];
  });
}

/** What an accept or undo did to one group, kept beside the group it was taken from. */
export interface OrganizeOutcome {
  readonly action: "accept" | "undo";
  readonly group: OrganizeGroup;
  /** Chats moved by accept, or returned to Chats by undo. */
  readonly count: number;
  readonly skipped: ReadonlyArray<OrganizeChatReason>;
  /** Chats undo returned with something to say, such as a new Chats folder. */
  readonly notes: ReadonlyArray<OrganizeChatReason>;
  readonly error: string | null;
}

export interface OrganizeChatReason {
  readonly threadId: ThreadId;
  readonly title: string | null;
  readonly reason: string;
}

const named = (
  group: OrganizeGroup,
  entries: ReadonlyArray<{ readonly threadId: ThreadId; readonly reason: string }>,
): ReadonlyArray<OrganizeChatReason> =>
  entries.map(({ threadId, reason }) => ({
    threadId,
    title: group.chats.find((chat) => chat.threadId === threadId)?.title ?? null,
    reason,
  }));

export function acceptOutcomes(
  result: OrganizeAcceptResult,
  groups: ReadonlyArray<OrganizeGroup>,
): ReadonlyArray<OrganizeOutcome> {
  return result.results.flatMap((entry) => {
    const group = groups.find((candidate) => candidate.id === entry.groupId);

    return group === undefined
      ? []
      : [
          {
            action: "accept" as const,
            group,
            count: entry.moved,
            skipped: named(group, entry.skipped),
            notes: [],
            error: entry.error ?? null,
          },
        ];
  });
}

export function undoOutcome(group: OrganizeGroup, result: OrganizeUndoResult): OrganizeOutcome {
  return {
    action: "undo",
    group,
    count: result.returned,
    skipped: named(group, result.skipped),
    notes: named(group, result.notes),
    error: null,
  };
}

/** Outcomes whose group the board no longer lists, such as one where nothing moved. */
export function orphanOutcomes(outcomes: Iterable<OrganizeOutcome>, board: OrganizeBoard) {
  const listed = new Set(board.groups.map((group) => group.id));

  return [...outcomes].filter((outcome) => !listed.has(outcome.group.id));
}
