import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import {
  isListedThreadLineage,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type {
  OrganizeChat,
  OrganizeEditInput,
  OrganizeGroup,
  OrganizeGroupId,
  OrganizeSweepStatus,
  OrganizeTarget,
} from "@t3tools/contracts/organize";
import * as DateTime from "effect/DateTime";
import * as Result from "effect/Result";

import { JEV_MAX_STATEMENTS } from "../project/Jev.ts";
import {
  chatText,
  type Cluster,
  type LooseChat,
  ORGANIZE_MIN_GROUP_SIZE,
} from "./organizeGrouping.ts";

export interface OrganizeMember {
  readonly threadId: ThreadId;
  readonly state: OrganizeChat["state"];
  readonly note: string | null;
  /** The chat's Chats folder when accept moved it; undo puts it back there. */
  readonly originalFolder: string | null;
}

export interface OrganizeGroupRecord {
  readonly id: OrganizeGroupId;
  readonly target: OrganizeTarget;
  readonly status: "proposed" | "accepted";
  /** Where accept moves the chats. Set before the first move, so a retried accept reuses it. */
  readonly acceptedProjectId: ProjectId | null;
  readonly unseen: boolean;
  readonly members: ReadonlyArray<OrganizeMember>;
}

/** Everything Organize remembers between starts. */
export interface OrganizeState {
  readonly groups: ReadonlyArray<OrganizeGroupRecord>;
  /** Chats on one topic, too few to propose yet. */
  readonly clusters: ReadonlyArray<Cluster>;
  readonly rejectedPairs: ReadonlyArray<{
    readonly threadId: ThreadId;
    readonly projectId: ProjectId;
  }>;
  /** Chats kept out of new groups. */
  readonly excluded: ReadonlyArray<ThreadId>;
  /** The last sweep that finished or stopped. */
  readonly sweep: OrganizeSweepStatus | null;
}

export const EMPTY_STATE: OrganizeState = {
  groups: [],
  clusters: [],
  rejectedPairs: [],
  excluded: [],
  sweep: null,
};

export const NOT_ON_BOARD = "This group is no longer on the board.";
const FINISH_ACCEPT_FIRST = "Finish accepting this group first.";

const MAX_GROUP_NAME_LENGTH = 200;

type Shells = ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>;

/** A chat Organize may move: listed, in Chats, not archived, delegated or handed off. */
export const isLoose = (
  shell: OrchestrationV2ThreadShell | null | undefined,
  chatsProjectId: ProjectId | null,
): shell is OrchestrationV2ThreadShell =>
  shell != null &&
  shell.projectId === chatsProjectId &&
  isListedThreadLineage(shell.lineage) &&
  shell.delegatedFrom == null &&
  shell.archivedAt === null &&
  shell.deletedAt === null &&
  shell.handoff?.state !== "pending" &&
  shell.handoff?.state !== "departing" &&
  shell.handoff?.state !== "departed";

/** When the user last sent a message in the chat, or made it. Auto-settle and restarts move `updatedAt`. */
export const lastActivityAt = (shell: OrchestrationV2ThreadShell) =>
  DateTime.toEpochMillis(shell.latestUserMessageAt ?? shell.createdAt);

/** A new group's name from its representative's title, cut to the limit on a whole character. */
const groupName = (title: string) => {
  let name = title.trim().slice(0, MAX_GROUP_NAME_LENGTH);
  const last = name.charCodeAt(name.length - 1);

  // A cut between the halves of a surrogate pair would leave half a character.
  if (last >= 0xd800 && last <= 0xdbff) name = name.slice(0, -1);

  return name.trim() || "Untitled chats";
};

export const proposedMember = (threadId: ThreadId): OrganizeMember => ({
  threadId,
  state: "proposed",
  note: null,
  originalFolder: null,
});

export const proposedGroup = (state: OrganizeState, groupId: OrganizeGroupId) =>
  state.groups.find((group) => group.id === groupId && group.status === "proposed");

/** A proposed new group of a cluster's chats, named after its representative. */
export const newGroupRecord = (
  id: OrganizeGroupId,
  cluster: Cluster,
  unseen: boolean,
): OrganizeGroupRecord => ({
  id,
  target: { kind: "new", name: groupName(cluster.representative.title), parentProjectId: null },
  status: "proposed",
  acceptedProjectId: null,
  unseen,
  members: cluster.members.map(proposedMember),
});

export const withMember = (
  group: OrganizeGroupRecord,
  member: OrganizeMember,
): OrganizeGroupRecord => ({
  ...group,
  members: group.members.map((current) =>
    current.threadId === member.threadId ? member : current,
  ),
});

export const isPairRejected = (state: OrganizeState, threadId: ThreadId, projectId: ProjectId) =>
  state.rejectedPairs.some((pair) => pair.threadId === threadId && pair.projectId === projectId);

/** Whether undo can still put the chat back: accept moved it and it has not moved since. */
export const isInPlace = (member: OrganizeMember, group: OrganizeGroupRecord, shells: Shells) => {
  const shell = shells.get(member.threadId);

  return (
    member.state === "moved" &&
    shell !== undefined &&
    shell.projectId === group.acceptedProjectId &&
    shell.worktreePath === null &&
    shell.archivedAt === null &&
    shell.deletedAt === null
  );
};

export const canUndo = (group: OrganizeGroupRecord, shells: Shells) =>
  group.members.some((member) => isInPlace(member, group, shells));

/** A proposed group an interrupted accept already moved chats from; accepting again finishes it. */
export const isUnfinished = (group: OrganizeGroupRecord) =>
  group.status === "proposed" && group.members.some((member) => member.state === "moved");

/** A proposed new group a noticed chat can join: one no accept has started on. */
const isJoinable = (group: OrganizeGroupRecord) =>
  group.status === "proposed" && group.target.kind === "new" && !isUnfinished(group);

/** Groups still in play: proposed, or accepted with something left to undo. */
export const liveGroups = (state: OrganizeState, shells: Shells): OrganizeState => ({
  ...state,
  groups: state.groups.filter((group) => group.status === "proposed" || canUndo(group, shells)),
});

/** What a sweep keeps when it replaces the proposals: groups with moved chats it must not lose. */
export const keptBySweep = (groups: ReadonlyArray<OrganizeGroupRecord>, shells: Shells) =>
  groups.filter((group) =>
    group.status === "accepted" ? canUndo(group, shells) : isUnfinished(group),
  );

/**
 * Whether noticing leaves the chat alone: it is on the board, in a cluster, or kept out of new
 * groups. A turned-down project keeps only that project from being proposed for the chat.
 */
export const isPlaced = (state: OrganizeState, threadId: ThreadId) =>
  state.groups.some((group) => group.members.some((member) => member.threadId === threadId)) ||
  state.clusters.some((cluster) => cluster.members.includes(threadId)) ||
  state.excluded.includes(threadId);

const withoutEmptyProposals = (groups: ReadonlyArray<OrganizeGroupRecord>) =>
  groups.filter((group) => group.status === "accepted" || group.members.length > 0);

export const replaceGroup = (state: OrganizeState, next: OrganizeGroupRecord): OrganizeState => ({
  ...state,
  groups: state.groups.map((group) => (group.id === next.id ? next : group)),
});

/** Keeps the chats out of what the group proposed: the project for a project group, any group otherwise. */
const rejecting = (
  state: OrganizeState,
  group: OrganizeGroupRecord,
  members: ReadonlyArray<OrganizeMember>,
) => {
  const target = group.target;

  return target.kind === "project"
    ? {
        rejectedPairs: [
          ...state.rejectedPairs,
          ...members.map((member) => ({ threadId: member.threadId, projectId: target.projectId })),
        ],
      }
    : { excluded: [...state.excluded, ...members.map((member) => member.threadId)] };
};

/** The board after a user's edit, or why the edit is refused. */
export const applyEdit = (
  state: OrganizeState,
  input: OrganizeEditInput,
): Result.Result<OrganizeState, string> => {
  switch (input.type) {
    case "markSeen":
      return Result.succeed({
        ...state,
        groups: state.groups.map((group) => ({ ...group, unseen: false })),
      });
    case "rename":
    case "setParent": {
      const group = proposedGroup(state, input.groupId);

      if (group === undefined) return Result.fail(NOT_ON_BOARD);

      if (isUnfinished(group)) return Result.fail(FINISH_ACCEPT_FIRST);

      if (group.target.kind !== "new") {
        return Result.fail(
          input.type === "rename"
            ? "A project group keeps its project's name."
            : "A project group already has its place.",
        );
      }

      const target =
        input.type === "rename"
          ? { ...group.target, name: input.name }
          : { ...group.target, parentProjectId: input.parentProjectId };

      return Result.succeed(replaceGroup(state, { ...group, target }));
    }

    case "reject": {
      const group = proposedGroup(state, input.groupId);

      if (group === undefined) return Result.fail(NOT_ON_BOARD);

      // Rejecting it would drop the record undo needs for the chats already moved.
      if (isUnfinished(group)) return Result.fail(FINISH_ACCEPT_FIRST);

      return Result.succeed({
        ...state,
        groups: state.groups.filter((candidate) => candidate.id !== group.id),
        ...rejecting(state, group, group.members),
      });
    }

    case "moveChat": {
      const from = state.groups.find(
        (group) =>
          group.status === "proposed" &&
          group.members.some((member) => member.threadId === input.threadId),
      );

      const to = input.toGroupId === null ? null : proposedGroup(state, input.toGroupId);

      if (from === undefined) return Result.fail("This chat is no longer on the board.");

      if (to === undefined) return Result.fail(NOT_ON_BOARD);

      if (isUnfinished(from) || (to !== null && isUnfinished(to))) {
        return Result.fail(FINISH_ACCEPT_FIRST);
      }

      if (from.id === to?.id) return Result.succeed(state);

      const moving = from.members.filter((member) => member.threadId === input.threadId);

      const groups = state.groups.map((group) => {
        if (group.id === from.id) {
          return {
            ...group,
            members: group.members.filter((member) => member.threadId !== input.threadId),
          };
        }

        return group.id === to?.id ? { ...group, members: [...group.members, ...moving] } : group;
      });

      return Result.succeed({
        ...state,
        groups: withoutEmptyProposals(groups),
        ...(to === null ? rejecting(state, from, moving) : undefined),
      });
    }

    default: {
      const _exhaustive: never = input;

      return _exhaustive;
    }
  }
};

/**
 * The board after noticing that `chat` is on `representative`'s topic (its own, when it matched
 * none): a proposed new group gains the chat, or a cluster grows and at three becomes an unseen group.
 */
export const afterNotice = (
  state: OrganizeState,
  input: {
    readonly chat: LooseChat;
    readonly representative: ThreadId;
    readonly newGroupId: OrganizeGroupId;
  },
): OrganizeState => {
  const { chat, representative } = input;

  const group = state.groups.find(
    (candidate) => isJoinable(candidate) && candidate.members[0]?.threadId === representative,
  );

  if (group !== undefined && representative !== chat.threadId) {
    return replaceGroup(state, {
      ...group,
      unseen: true,
      members: [...group.members, proposedMember(chat.threadId)],
    });
  }

  const cluster = state.clusters.find(
    (candidate) => candidate.representative.threadId === representative,
  );

  const grown: Cluster =
    cluster === undefined
      ? { representative: chat, members: [chat.threadId] }
      : { ...cluster, members: [...cluster.members, chat.threadId] };

  if (grown.members.length >= ORGANIZE_MIN_GROUP_SIZE) {
    return {
      ...state,
      groups: [...state.groups, newGroupRecord(input.newGroupId, grown, true)],
      clusters: state.clusters.filter((candidate) => candidate !== cluster),
    };
  }

  return {
    ...state,
    clusters:
      cluster === undefined
        ? [...state.clusters, grown]
        : state.clusters.map((candidate) => (candidate === cluster ? grown : candidate)),
  };
};

export const isAvailable = (
  projects: ReadonlyArray<OrchestrationProjectShell>,
  projectId: ProjectId,
) => projects.some((project) => project.id === projectId && project.archivedAt === null);

export const memberIds = (groups: ReadonlyArray<OrganizeGroupRecord>) => [
  ...new Set(groups.flatMap((group) => group.members.map((member) => member.threadId))),
];

export const chatView = (
  member: OrganizeMember,
  shells: Shells,
  note: string | null,
): OrganizeChat => ({
  threadId: member.threadId,
  title: shells.get(member.threadId)?.title ?? "",
  state: member.state,
  ...(note === null ? undefined : { note }),
});

export const groupView = (
  group: OrganizeGroupRecord,
  chats: ReadonlyArray<OrganizeChat>,
  undoable: boolean,
): OrganizeGroup => ({
  id: group.id,
  target: group.target,
  status: group.status,
  acceptedProjectId: group.status === "accepted" ? group.acceptedProjectId : null,
  unseen: group.unseen,
  chats,
  canUndo: undoable,
});

export const projectGroupRecord = (
  id: OrganizeGroupId,
  projectId: ProjectId,
  threadIds: ReadonlyArray<ThreadId>,
): OrganizeGroupRecord => ({
  id,
  target: { kind: "project", projectId },
  status: "proposed",
  acceptedProjectId: null,
  unseen: false,
  members: threadIds.map(proposedMember),
});

/** A sweep's clusters without excluded chats: those big enough to propose, and the rest to keep. */
export const splitClusters = (
  clusters: ReadonlyArray<Cluster>,
  excluded: ReadonlyArray<ThreadId>,
) => {
  const kept = clusters.flatMap((cluster) => {
    const members = cluster.members.filter((threadId) => !excluded.includes(threadId));

    return members.includes(cluster.representative.threadId) ? [{ ...cluster, members }] : [];
  });

  return {
    ready: kept.filter((cluster) => cluster.members.length >= ORGANIZE_MIN_GROUP_SIZE),
    pending: kept.filter((cluster) => cluster.members.length < ORGANIZE_MIN_GROUP_SIZE),
  };
};

/** Each joinable new group's representative: a noticed chat can join its topic too. */
export const newGroupRepresentatives = (state: OrganizeState) =>
  state.groups.flatMap((group) =>
    isJoinable(group) && group.members[0] !== undefined ? [group.members[0].threadId] : [],
  );

/**
 * Up to one call's worth of topics a new chat can join, most recently active first: pending
 * clusters and proposed new groups whose representative is still a loose chat.
 */
export const topicsToCompare = (
  state: OrganizeState,
  input: {
    /** The representatives' shells. */
    readonly shells: Shells;
    /** The first messages of the new groups' representatives. */
    readonly firstMessages: ReadonlyMap<ThreadId, string>;
    readonly chatsProjectId: ProjectId | null;
  },
): ReadonlyArray<Cluster> => {
  const groupTopics = newGroupRepresentatives(state).flatMap((threadId): ReadonlyArray<Cluster> => {
    const rep = input.shells.get(threadId);

    const text =
      rep === undefined ? null : chatText(rep.title, input.firstMessages.get(threadId) ?? null);

    return rep === undefined || text === null
      ? []
      : [
          {
            representative: {
              threadId,
              title: rep.title,
              text,
              activityAt: lastActivityAt(rep),
            },
            members: [threadId],
          },
        ];
  });

  return [...state.clusters, ...groupTopics]
    .flatMap((cluster) => {
      const rep = input.shells.get(cluster.representative.threadId);

      return isLoose(rep, input.chatsProjectId) ? [{ cluster, activity: lastActivityAt(rep) }] : [];
    })
    .toSorted((a, b) => b.activity - a.activity)
    .slice(0, JEV_MAX_STATEMENTS)
    .map(({ cluster }) => cluster);
};
