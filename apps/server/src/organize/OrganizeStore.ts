import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  OrganizeChat,
  OrganizeGroupId,
  OrganizeSweepStatus,
  type OrganizeTarget,
} from "@t3tools/contracts/organize";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";

import type { OrganizeGroupRecord, OrganizeState } from "./organizeBoard.ts";

export class OrganizeStoreError extends Schema.TaggedError<OrganizeStoreError>()(
  "OrganizeStoreError",
  { operation: Schema.Literals(["load", "save", "read-messages"]), cause: Schema.Defect() },
) {
  override get message(): string {
    return this.operation === "save"
      ? "Could not save the Organize board."
      : "Could not read chats.";
  }
}

export class OrganizeStore extends Context.Service<
  OrganizeStore,
  {
    readonly load: Effect.Effect<OrganizeState, OrganizeStoreError>;
    /** Replaces everything stored, in one transaction. */
    readonly save: (state: OrganizeState) => Effect.Effect<void, OrganizeStoreError>;
    /** Each chat's first message from the user, leaving out wakes and delegated results. */
    readonly firstUserMessages: (
      threadIds: ReadonlyArray<ThreadId>,
    ) => Effect.Effect<ReadonlyMap<ThreadId, string>, OrganizeStoreError>;
  }
>()("wino/organize/OrganizeStore") {}

const GroupRow = Schema.Struct({
  groupId: OrganizeGroupId,
  kind: Schema.Literals(["project", "new"]),
  projectId: Schema.NullOr(ProjectId),
  name: Schema.NullOr(Schema.String),
  parentProjectId: Schema.NullOr(ProjectId),
  status: Schema.Literals(["proposed", "accepted"]),
  acceptedProjectId: Schema.NullOr(ProjectId),
  unseen: Schema.BooleanFromBit,
});

const MemberRow = Schema.Struct({
  groupId: OrganizeGroupId,
  threadId: ThreadId,
  state: OrganizeChat.fields.state,
  note: Schema.NullOr(Schema.String),
  originalFolder: Schema.NullOr(Schema.String),
});

const ClusterRow = Schema.Struct({
  representativeId: ThreadId,
  title: Schema.String,
  text: Schema.String,
  activityAt: Schema.Number,
  memberIds: Schema.fromJsonString(Schema.Array(ThreadId)),
});

const RejectedPairRow = Schema.Struct({ threadId: ThreadId, projectId: ProjectId });

const ExcludedRow = Schema.Struct({ threadId: ThreadId });

const SweepRow = Schema.Struct({ status: Schema.fromJsonString(OrganizeSweepStatus) });

const MessageRow = Schema.Struct({ threadId: ThreadId, text: Schema.NullOr(Schema.String) });

const encodeMemberIds = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(ThreadId)));

const encodeSweep = Schema.encodeEffect(Schema.fromJsonString(OrganizeSweepStatus));

const targetOf = (row: typeof GroupRow.Type): OrganizeTarget | null => {
  if (row.kind === "project") {
    return row.projectId === null ? null : { kind: "project", projectId: row.projectId };
  }

  return row.name === null
    ? null
    : { kind: "new", name: row.name, parentProjectId: row.parentProjectId };
};

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const readAll = <Res extends Schema.Constraint, E>(
    Result: Res,
    execute: () => Effect.Effect<ReadonlyArray<unknown>, E>,
  ) => SqlSchema.findAll({ Request: Schema.Void, Result, execute })(undefined);

  const load: OrganizeStore["Service"]["load"] = Effect.gen(function* () {
    const groups = yield* readAll(
      GroupRow,
      () => sql`
        SELECT
          group_id AS "groupId", kind, project_id AS "projectId", name,
          parent_project_id AS "parentProjectId", status,
          accepted_project_id AS "acceptedProjectId", unseen
        FROM organize_groups ORDER BY position
      `,
    );

    const members = yield* readAll(
      MemberRow,
      () => sql`
        SELECT
          group_id AS "groupId", thread_id AS "threadId", state, note,
          original_folder AS "originalFolder"
        FROM organize_group_chats ORDER BY group_id, position
      `,
    );

    const clusters = yield* readAll(
      ClusterRow,
      () => sql`
        SELECT
          representative_id AS "representativeId", title, text, activity_at AS "activityAt",
          member_ids_json AS "memberIds"
        FROM organize_clusters ORDER BY position
      `,
    );

    const rejectedPairs = yield* readAll(
      RejectedPairRow,
      () => sql`
        SELECT thread_id AS "threadId", project_id AS "projectId" FROM organize_rejected_pairs
      `,
    );

    const excluded = yield* readAll(
      ExcludedRow,
      () => sql`SELECT thread_id AS "threadId" FROM organize_excluded_chats`,
    );

    const sweep = yield* readAll(
      SweepRow,
      () => sql`SELECT status_json AS "status" FROM organize_last_sweep WHERE id = 1`,
    );

    return {
      groups: groups.flatMap((row): ReadonlyArray<OrganizeGroupRecord> => {
        const target = targetOf(row);

        return target === null
          ? []
          : [
              {
                id: row.groupId,
                target,
                status: row.status,
                acceptedProjectId: row.acceptedProjectId,
                unseen: row.unseen,
                members: members
                  .filter((member) => member.groupId === row.groupId)
                  .map(({ groupId: _, ...member }) => member),
              },
            ];
      }),
      clusters: clusters.map((row) => ({
        representative: {
          threadId: row.representativeId,
          title: row.title,
          text: row.text,
          activityAt: row.activityAt,
        },
        members: row.memberIds,
      })),
      rejectedPairs,
      excluded: excluded.map((row) => row.threadId),
      sweep: sweep[0]?.status ?? null,
    } satisfies OrganizeState;
  }).pipe(
    Effect.mapError((cause) => new OrganizeStoreError({ operation: "load", cause })),
    Effect.withSpan("OrganizeStore.load"),
  );

  const save: OrganizeStore["Service"]["save"] = Effect.fn("OrganizeStore.save")(
    function* (state) {
      const clusters = yield* Effect.forEach(state.clusters, (cluster) =>
        encodeMemberIds(cluster.members).pipe(Effect.map((memberIds) => ({ cluster, memberIds }))),
      );

      const sweep = state.sweep === null ? null : yield* encodeSweep(state.sweep);

      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`DELETE FROM organize_group_chats`;
          yield* sql`DELETE FROM organize_groups`;
          yield* sql`DELETE FROM organize_clusters`;
          yield* sql`DELETE FROM organize_rejected_pairs`;
          yield* sql`DELETE FROM organize_excluded_chats`;
          yield* sql`DELETE FROM organize_last_sweep`;

          for (const [position, group] of state.groups.entries()) {
            const target = group.target;
            yield* sql`
            INSERT INTO organize_groups ${sql.insert({
              group_id: group.id,
              position,
              kind: target.kind,
              project_id: target.kind === "project" ? target.projectId : null,
              name: target.kind === "new" ? target.name : null,
              parent_project_id: target.kind === "new" ? target.parentProjectId : null,
              status: group.status,
              accepted_project_id: group.acceptedProjectId,
              unseen: group.unseen ? 1 : 0,
            })}
          `;

            for (const [memberPosition, member] of group.members.entries()) {
              yield* sql`
              INSERT INTO organize_group_chats ${sql.insert({
                group_id: group.id,
                position: memberPosition,
                thread_id: member.threadId,
                state: member.state,
                note: member.note,
                original_folder: member.originalFolder,
              })}
            `;
            }
          }

          for (const [position, { cluster, memberIds }] of clusters.entries()) {
            yield* sql`
              INSERT INTO organize_clusters ${sql.insert({
                representative_id: cluster.representative.threadId,
                position,
                title: cluster.representative.title,
                text: cluster.representative.text,
                activity_at: cluster.representative.activityAt,
                member_ids_json: memberIds,
              })}
            `;
          }

          for (const pair of state.rejectedPairs) {
            yield* sql`
              INSERT OR IGNORE INTO organize_rejected_pairs (thread_id, project_id)
              VALUES (${pair.threadId}, ${pair.projectId})
            `;
          }

          for (const threadId of state.excluded) {
            yield* sql`
              INSERT OR IGNORE INTO organize_excluded_chats (thread_id) VALUES (${threadId})
            `;
          }

          if (sweep !== null) {
            yield* sql`
              INSERT INTO organize_last_sweep (id, status_json) VALUES (1, ${sweep})
            `;
          }
        }),
      );
    },
    Effect.mapError((cause) => new OrganizeStoreError({ operation: "save", cause })),
  );

  const findFirstMessages = SqlSchema.findAll({
    Request: Schema.String,
    Result: MessageRow,
    execute: (ids) => sql`
      SELECT
        requested.value AS "threadId",
        json_extract(m.payload_json, '$.text') AS text
      FROM json_each(${ids}) AS requested
      CROSS JOIN orchestration_v2_projection_messages AS m
        ON m.message_id = (
          SELECT message_id FROM orchestration_v2_projection_messages
          WHERE thread_id = requested.value
            AND role = 'user'
            AND json_extract(payload_json, '$.notification') IS NULL
            AND json_extract(payload_json, '$.delegatedCompletion') IS NULL
          ORDER BY created_at, message_id
          LIMIT 1
        )
    `,
  });

  const firstUserMessages: OrganizeStore["Service"]["firstUserMessages"] = Effect.fn(
    "OrganizeStore.firstUserMessages",
  )(
    function* (threadIds) {
      if (threadIds.length === 0) return new Map();
      const rows = yield* findFirstMessages(yield* encodeMemberIds(threadIds));

      return new Map(
        rows.flatMap((row) => (row.text === null ? [] : [[row.threadId, row.text] as const])),
      );
    },
    Effect.mapError((cause) => new OrganizeStoreError({ operation: "read-messages", cause })),
  );

  return OrganizeStore.of({ load, save, firstUserMessages });
});

export const layer = Layer.effect(OrganizeStore, make);
