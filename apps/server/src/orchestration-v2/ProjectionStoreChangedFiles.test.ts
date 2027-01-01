import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  type OrchestrationV2Checkpoint,
  OrchestrationV2ThreadShellJson,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Tracer from "effect/Tracer";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const layerTest = Layer.mergeAll(
  ProjectionStore.layer.pipe(
    Layer.provide(NodeCrypto.layerDigest),
    Layer.provideMerge(SqlitePersistence.layerMemory),
  ),
  SqlitePersistence.layerMemory,
);

const providerInstanceId = ProviderInstanceId.make("codex");
const at = DateTime.makeUnsafe(Date.UTC(2026, 11, 5));
const changedFile = { path: "src/main.ts", kind: "modified" as const, additions: 3, deletions: 1 };
const encodeShell = Schema.encodeSync(OrchestrationV2ThreadShellJson);

const scopeOf = (threadId: ThreadId) => CheckpointScopeId.make(`scope:${threadId}`);

const runOf = (threadId: ThreadId, ordinal: number) => RunId.make(`run:${threadId}:${ordinal}`);

const createThread = (
  threadId: ThreadId,
  parent: {
    readonly parentThreadId: ThreadId;
    readonly relationshipToParent: "subagent" | "fork";
  } | null = null,
) =>
  Effect.flatMap(ProjectionStore.ProjectionStoreV2, (store) =>
    store.apply({
      id: EventId.make(`event:${threadId}:created`),
      type: "thread.created",
      threadId,
      occurredAt: at,
      payload: {
        createdBy: parent?.relationshipToParent === "subagent" ? "agent" : "user",
        creationSource: parent?.relationshipToParent === "subagent" ? "mcp" : "web",
        id: threadId,
        projectId: ProjectId.make("project:changed-files"),
        title: threadId,
        providerInstanceId,
        modelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        lineage:
          parent === null
            ? { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId }
            : { ...parent, rootThreadId: parent.parentThreadId },
        forkedFrom:
          parent?.relationshipToParent === "fork"
            ? {
                type: "run",
                threadId: parent.parentThreadId,
                runId: runOf(parent.parentThreadId, 1),
              }
            : null,
        createdAt: at,
        updatedAt: at,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      },
    }),
  );

const checkpoint = (
  threadId: ThreadId,
  ordinal: number,
  files: OrchestrationV2Checkpoint["files"],
  scopeId = scopeOf(threadId),
): OrchestrationV2Checkpoint => ({
  id: CheckpointId.make(`checkpoint:${scopeId}:${ordinal}`),
  threadId,
  scopeId,
  runId: runOf(threadId, ordinal),
  nodeId: NodeId.make(`node:${threadId}`),
  parentCheckpointId: null,
  ordinalWithinScope: ordinal,
  appRunOrdinal: ordinal,
  ref: CheckpointRef.make(`refs/t3/${scopeId}/${ordinal}`),
  status: "ready",
  files,
  capturedAt: at,
});

const capture = (payload: OrchestrationV2Checkpoint) =>
  Effect.flatMap(ProjectionStore.ProjectionStoreV2, (store) =>
    store.apply({
      id: EventId.make(`event:${payload.id}:${payload.status}:${payload.files.length}`),
      type: "checkpoint.captured",
      threadId: payload.threadId,
      nodeId: payload.nodeId,
      occurredAt: at,
      payload,
    }),
  );

/** A turn's capture: its checkpoint and the checkpoint item CheckpointCaptureService records. */
const captureTurn = (
  threadId: ThreadId,
  ordinal: number,
  files: OrchestrationV2Checkpoint["files"],
) =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const payload = checkpoint(threadId, ordinal, files);
    yield* capture(payload);
    yield* store.apply({
      id: EventId.make(`event:${payload.id}:item`),
      type: "turn-item.updated",
      threadId,
      runId: payload.runId ?? undefined,
      occurredAt: at,
      payload: {
        id: TurnItemId.make(`turn-item:${payload.id}`),
        threadId,
        runId: payload.runId,
        nodeId: payload.nodeId,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: ordinal * 100 + 99,
        status: "completed",
        title: null,
        startedAt: at,
        completedAt: at,
        updatedAt: at,
        type: "checkpoint",
        checkpointId: payload.id,
        scopeId: payload.scopeId,
        files,
      },
    });

    return payload;
  });

/** Every shell path: the SQL snapshot, the single-thread read, the thread-batch read and the full projection. */
const changedFilesOnEveryPath = Effect.fn("changedFilesOnEveryPath")(function* (
  threadId: ThreadId,
) {
  const store = yield* ProjectionStore.ProjectionStoreV2;

  const shells = [
    (yield* store.getShellSnapshot()).threads.find((thread) => thread.id === threadId),
    yield* store.getThreadShell(threadId),
    (yield* store.getShellSnapshot({ threadIds: [threadId] })).threads[0],
    ProjectionStore.threadShellFromProjection(yield* store.getThreadProjection(threadId)),
  ];

  return shells.map((shell) => {
    assert.isDefined(shell);
    assert.isNotNull(shell);
    const wire = encodeShell(shell);

    return "hasChangedFiles" in wire ? wire.hasChangedFiles : "absent";
  });
});

const everyPath = <const A>(value: A) => [value, value, value, value];

it.effect("a thread without file changes leaves hasChangedFiles off the wire", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:discussion");
    yield* createThread(threadId);
    assert.deepEqual(yield* changedFilesOnEveryPath(threadId), everyPath("absent"));

    yield* capture({ ...checkpoint(threadId, 0, []), runId: null, appRunOrdinal: null });
    yield* captureTurn(threadId, 1, []);
    assert.deepEqual(yield* changedFilesOnEveryPath(threadId), everyPath("absent"));
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a turn that changed files flags the thread for good", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:work");
    yield* createThread(threadId);
    const changed = yield* captureTurn(threadId, 1, [changedFile]);
    assert.deepEqual(yield* changedFilesOnEveryPath(threadId), everyPath(true));

    // A rewind stales the checkpoint, then the next turn rebaselines it with no files.
    yield* capture({ ...changed, status: "stale" });
    yield* capture({ ...changed, runId: null, appRunOrdinal: null, files: [] });
    yield* captureTurn(threadId, 2, []);
    assert.deepEqual(yield* changedFilesOnEveryPath(threadId), everyPath(true));
  }).pipe(Effect.provide(layerTest)),
);

it.effect("changed files in a tracked repository flag the thread", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:repository-work");
    const repositoryScopeId = CheckpointScopeId.make(`scope:${threadId}:api`);
    yield* createThread(threadId);
    yield* captureTurn(threadId, 1, []);
    yield* store.apply({
      id: EventId.make(`event:${repositoryScopeId}`),
      type: "checkpoint-scope.created",
      threadId,
      occurredAt: at,
      payload: {
        id: repositoryScopeId,
        threadId,
        runId: runOf(threadId, 1),
        nodeId: NodeId.make(`node:${threadId}`),
        parentScopeId: scopeOf(threadId),
        providerThreadId: null,
        kind: "manual",
        ordinalWithinParent: 1,
        advancesAppRunCount: false,
        cwd: "/repo/api",
        label: "api",
        repositoryPath: "/repo/api",
        createdAt: at,
      },
    });
    yield* capture(checkpoint(threadId, 1, [], repositoryScopeId));
    assert.deepEqual(yield* changedFilesOnEveryPath(threadId), everyPath("absent"));

    yield* capture(checkpoint(threadId, 2, [changedFile], repositoryScopeId));
    assert.deepEqual(yield* changedFilesOnEveryPath(threadId), everyPath(true));
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a delegated child's file changes flag the child, not its parent", () =>
  Effect.gen(function* () {
    const parentId = ThreadId.make("thread:parent");
    const childId = ThreadId.make("thread:child");
    yield* createThread(parentId);
    yield* createThread(childId, { parentThreadId: parentId, relationshipToParent: "subagent" });
    yield* captureTurn(childId, 1, [changedFile]);

    assert.deepEqual(yield* changedFilesOnEveryPath(parentId), everyPath("absent"));
    assert.deepEqual(yield* changedFilesOnEveryPath(childId), everyPath(true));
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a fork does not inherit its source's changed files", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const sourceId = ThreadId.make("thread:fork-source");
    const forkId = ThreadId.make("thread:fork");
    yield* createThread(sourceId);
    yield* store.apply({
      id: EventId.make(`event:${sourceId}:run`),
      type: "run.updated",
      threadId: sourceId,
      runId: runOf(sourceId, 1),
      occurredAt: at,
      payload: {
        id: runOf(sourceId, 1),
        threadId: sourceId,
        ordinal: 1,
        providerInstanceId,
        modelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
        providerThreadId: null,
        userMessageId: MessageId.make(`message:${sourceId}:1`),
        rootNodeId: NodeId.make(`node:${sourceId}`),
        activeAttemptId: null,
        status: "completed",
        requestedAt: at,
        startedAt: at,
        completedAt: at,
        checkpointId: null,
        contextHandoffId: null,
      },
    });
    yield* captureTurn(sourceId, 1, [changedFile]);
    yield* createThread(forkId, { parentThreadId: sourceId, relationshipToParent: "fork" });

    assert.deepEqual(yield* changedFilesOnEveryPath(sourceId), everyPath(true));
    assert.deepEqual(yield* changedFilesOnEveryPath(forkId), everyPath("absent"));
  }).pipe(Effect.provide(layerTest)),
);

it.effect("the shell's changed-files lookup seeks the turn item type index", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const statements: Array<string> = [];

    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options);
        const end = span.end.bind(span);
        span.end = (endTime, exit) => {
          end(endTime, exit);
          const text = span.attributes.get("db.query.text");

          if (Predicate.isString(text)) statements.push(text);
        };

        return span;
      },
    });

    const threadId = ThreadId.make("thread:plan");
    yield* createThread(threadId);
    yield* captureTurn(threadId, 1, []);

    yield* store.getShellSnapshot().pipe(Effect.withTracer(tracer));
    const shellQuery = statements.find((statement) => statement.includes("AS has_changed_files"));
    assert.isDefined(shellQuery);

    const plan = (yield* sql.unsafe<{ readonly detail: string }>(
      `EXPLAIN QUERY PLAN ${shellQuery}`,
    )).map((row) => row.detail);

    assert.isDefined(
      plan.find(
        (detail) =>
          detail.startsWith("SEARCH changed ") &&
          detail.includes(
            "orchestration_v2_projection_turn_items_thread_type_idx (thread_id=? AND type=?)",
          ),
      ),
      plan.join("\n"),
    );
  }).pipe(Effect.provide(layerTest)),
);
