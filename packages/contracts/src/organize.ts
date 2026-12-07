import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ProjectRouteSkipReason } from "./project.ts";

export const OrganizeGroupId = TrimmedNonEmptyString.pipe(Schema.brand("OrganizeGroupId"));

export type OrganizeGroupId = typeof OrganizeGroupId.Type;

export const ORGANIZE_LOOKBACK_DAYS_DEFAULT = 30;
export const ORGANIZE_LOOKBACK_DAYS_MIN = 1;
export const ORGANIZE_LOOKBACK_DAYS_MAX = 365;

/** Most chats one sweep looks at; the rest are left out. */
export const ORGANIZE_SWEEP_CAP = 200;

export const OrganizeLookbackDays = Schema.Int.check(
  Schema.isBetween({ minimum: ORGANIZE_LOOKBACK_DAYS_MIN, maximum: ORGANIZE_LOOKBACK_DAYS_MAX }),
);

export type OrganizeLookbackDays = typeof OrganizeLookbackDays.Type;

/** "ready", or why Organize can't ask Jev (ProjectRouteSkipReason values). */
export const OrganizeReadiness = Schema.Literals([
  "ready",
  "disabled",
  "missingKey",
  "keyRejected",
  "unavailable",
]);

export type OrganizeReadiness = typeof OrganizeReadiness.Type;

const OrganizeGroupName = TrimmedNonEmptyString.check(Schema.isMaxLength(200));

export const OrganizeChat = Schema.Struct({
  threadId: ThreadId,
  title: Schema.String,
  /** proposed: waiting · moved: accept moved it · skipped: accept could not move it · returned: undo put it back */
  state: Schema.Literals(["proposed", "moved", "skipped", "returned"]),
  /** Server-authored English. On proposed: why it can't move right now (absent = movable). On skipped/returned: what happened. */
  note: Schema.optionalKey(Schema.String),
});

export type OrganizeChat = typeof OrganizeChat.Type;

export const OrganizeTarget = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("project"), projectId: ProjectId }),
  Schema.Struct({
    kind: Schema.Literal("new"),
    name: OrganizeGroupName,
    parentProjectId: Schema.NullOr(ProjectId),
  }),
]);

export type OrganizeTarget = typeof OrganizeTarget.Type;

export const OrganizeGroup = Schema.Struct({
  id: OrganizeGroupId,
  target: OrganizeTarget,
  status: Schema.Literals(["proposed", "accepted"]),
  /** Where accept moved the chats (the created project for a new group). Null while proposed. */
  acceptedProjectId: Schema.NullOr(ProjectId),
  /** From noticing, and not yet seen on the board or dismissed. Drives the sidebar notice. */
  unseen: Schema.Boolean,
  chats: Schema.Array(OrganizeChat),
  /** Accepted, and at least one moved chat is still where accept put it. */
  canUndo: Schema.Boolean,
});

export type OrganizeGroup = typeof OrganizeGroup.Type;

export const OrganizeSweepStatus = Schema.Struct({
  /** stopped: Jev failed partway or the key was rejected. */
  state: Schema.Literals(["running", "done", "stopped"]),
  startedAt: IsoDateTime,
  finishedAt: Schema.NullOr(IsoDateTime),
  lookbackDays: OrganizeLookbackDays,
  /** Chats in scope, after the cap. */
  total: NonNegativeInt,
  /** Chats fully answered so far. */
  checked: NonNegativeInt,
  /** Chats over the cap, not looked at. */
  leftOut: NonNegativeInt,
  /** Why it stopped. */
  skipped: Schema.optionalKey(ProjectRouteSkipReason),
});

export type OrganizeSweepStatus = typeof OrganizeSweepStatus.Type;

export const OrganizeBoard = Schema.Struct({
  sweep: Schema.NullOr(OrganizeSweepStatus),
  /** Proposed first (project groups, then new groups), then accepted ones that can still undo. */
  groups: Schema.Array(OrganizeGroup),
});

export type OrganizeBoard = typeof OrganizeBoard.Type;

export const OrganizePreview = Schema.Struct({
  /** Never "keyRejected": that is only known after a call. */
  readiness: OrganizeReadiness,
  lookbackDays: OrganizeLookbackDays,
  /** Loose chats in the window, after the cap. */
  chatCount: NonNegativeInt,
  leftOut: NonNegativeInt,
});

export type OrganizePreview = typeof OrganizePreview.Type;

export const OrganizeEditInput = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("moveChat"),
    threadId: ThreadId,
    /** Null leaves the chat in Chats. */
    toGroupId: Schema.NullOr(OrganizeGroupId),
  }),
  Schema.Struct({
    type: Schema.Literal("rename"),
    groupId: OrganizeGroupId,
    name: OrganizeGroupName,
  }),
  Schema.Struct({
    type: Schema.Literal("setParent"),
    groupId: OrganizeGroupId,
    parentProjectId: Schema.NullOr(ProjectId),
  }),
  Schema.Struct({ type: Schema.Literal("reject"), groupId: OrganizeGroupId }),
  Schema.Struct({ type: Schema.Literal("markSeen") }),
]);

export type OrganizeEditInput = typeof OrganizeEditInput.Type;

/** `started: false` asked Jev nothing; `readiness` says why. */
export const OrganizeSweepResult = Schema.Struct({
  started: Schema.Boolean,
  readiness: OrganizeReadiness,
});

export type OrganizeSweepResult = typeof OrganizeSweepResult.Type;

export const OrganizeAcceptInput = Schema.Struct({
  groupIds: Schema.Array(OrganizeGroupId).check(Schema.isMinLength(1)),
});

export type OrganizeAcceptInput = typeof OrganizeAcceptInput.Type;

export const OrganizeMoveSkip = Schema.Struct({ threadId: ThreadId, reason: Schema.String });

export type OrganizeMoveSkip = typeof OrganizeMoveSkip.Type;

export const OrganizeAcceptResult = Schema.Struct({
  results: Schema.Array(
    Schema.Struct({
      groupId: OrganizeGroupId,
      moved: NonNegativeInt,
      skipped: Schema.Array(OrganizeMoveSkip),
      error: Schema.optionalKey(Schema.String),
    }),
  ),
});

export type OrganizeAcceptResult = typeof OrganizeAcceptResult.Type;

export const OrganizeUndoInput = Schema.Struct({ groupId: OrganizeGroupId });

export type OrganizeUndoInput = typeof OrganizeUndoInput.Type;

export const OrganizeUndoResult = Schema.Struct({
  returned: NonNegativeInt,
  skipped: Schema.Array(OrganizeMoveSkip),
  /** One per returned chat that has a note, e.g. it went back to a new Chats folder. */
  notes: Schema.Array(OrganizeMoveSkip),
});

export type OrganizeUndoResult = typeof OrganizeUndoResult.Type;
