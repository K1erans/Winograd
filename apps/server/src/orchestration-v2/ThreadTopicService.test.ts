import { assert, describe, it, vi } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  type OrchestrationV2AppThread,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ScheduledTaskId,
  TextGenerationError,
  ThreadId,
  TopicId,
} from "@t3tools/contracts";
import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/composerContextReferences";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerActivation from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as ThreadTopic from "./ThreadTopicService.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const projectId = ProjectId.make("project:topics");

const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.1-codex",
} as const;

// SAFETY: topic grouping never opens a provider session.
const adapter = {
  instanceId: modelSelection.instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("provider execution is disabled in topic tests"),
} as ProviderAdapter.ProviderAdapterV2["Service"];

type GroupingInput = Parameters<
  TextGeneration.TextGeneration["Service"]["generateThreadTopics"]
>[0];

type GroupingReply = Effect.Success<
  ReturnType<TextGeneration.TextGeneration["Service"]["generateThreadTopics"]>
>;

const noGroups = { groups: [] } satisfies GroupingReply;

function makeHarness(
  generate: (input: GroupingInput) => Effect.Effect<GroupingReply, TextGenerationError> = () =>
    Effect.succeed(noGroups),
  activation: Effect.Effect<void> = Effect.never,
  settings: Parameters<typeof ServerSettings.layerTest>[0] = {},
) {
  const layerDatabase = SqlitePersistence.layerMemory;

  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    { name: "thread-topics" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  );

  const layerServerSettings = ServerSettings.layerTest(settings);

  const layerServerConfig = ServerConfig.layerTest(process.cwd(), {
    prefix: "thread-topics-",
  }).pipe(Layer.provide(NodeServices.layer));

  const layerThreadManagement = ThreadManagement.layer.pipe(
    Layer.provide(layerOrchestrator),
    Layer.provide(layerServerSettings),
    Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
  );

  const generateThreadTopics = vi.fn(generate);

  const layerTopics = ThreadTopic.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerThreadManagement,
        Layer.mock(TextGeneration.TextGeneration)({ generateThreadTopics }),
        layerServerSettings,
        layerServerConfig,
        NodeServices.layer,
        layerDatabase,
        Layer.succeed(ServerActivation.ServerActivation, activation),
      ),
    ),
  );

  return {
    layer: Layer.mergeAll(
      layerOrchestrator,
      layerThreadManagement,
      layerTopics,
      EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
      layerDatabase,
      layerServerConfig,
      NodeServices.layer,
    ),
    generateThreadTopics,
  };
}

const id = (name: string) => ThreadId.make(`thread:topics:${name}`);

function seedThread(
  name: string,
  overrides: Partial<OrchestrationV2AppThread> = {},
  firstMessage?: string,
) {
  return Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const threadId = id(name);

    yield* eventSink.write({
      events: [
        {
          id: EventId.make(`created:${threadId}`),
          type: "thread.created",
          threadId,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: now,
          payload: {
            createdBy: "user",
            creationSource: "web",
            id: threadId,
            projectId,
            title: `Title of ${name}`,
            providerInstanceId: modelSelection.instanceId,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
            ...overrides,
          },
        },
        ...(firstMessage === undefined
          ? []
          : [
              {
                id: EventId.make(`message:${threadId}`),
                type: "message.updated" as const,
                threadId,
                providerInstanceId: modelSelection.instanceId,
                occurredAt: now,
                payload: {
                  id: MessageId.make(`message:${threadId}`),
                  threadId,
                  runId: null,
                  nodeId: null,
                  role: "user" as const,
                  text: firstMessage,
                  attachments: [],
                  streaming: false,
                  createdBy: "user" as const,
                  creationSource: "web" as const,
                  createdAt: now,
                  updatedAt: now,
                },
              },
            ]),
      ],
    });

    return threadId;
  });
}

const shellOf = (threadId: ThreadId) =>
  Effect.flatMap(ThreadManagement.ThreadManagementService, (threads) =>
    threads.getThreadShell(threadId),
  );

const topicOf = (threadId: ThreadId) =>
  Effect.map(shellOf(threadId), (shell) => shell?.topic ?? null);

const namedTopic = (name: string, summary: string, threadIds: ReadonlyArray<ThreadId>) => ({
  topicId: null,
  name,
  summary,
  threadIds,
});

const failingModel = () =>
  Effect.fail(new TextGenerationError({ operation: "generateThreadTopics", detail: "offline" }));

const formTopic = (members: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const topics = yield* ThreadTopic.ThreadTopicService;
    const ids = yield* Effect.forEach(members, (member) => seedThread(member));
    yield* topics.assign({ threadId: ids[ids.length - 1] ?? id(members[0] ?? "") });

    return ids;
  });

const gatedModel = (reply: (input: GroupingInput) => GroupingReply) =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();

    const generate = (input: GroupingInput) =>
      Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Deferred.await(release)),
        Effect.as(reply(input)),
      );

    return { generate, started, release };
  });

const backfillMarked = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;

  return yield* fileSystem.exists(
    path.join(path.dirname(config.dbPath), "thread-topics-backfilled"),
  );
});

describe("ThreadTopicService", () => {
  it.effect("forms a topic from two threads, sending the candidate's first message", () => {
    const harness = makeHarness((input) =>
      Effect.succeed({
        groups: [
          namedTopic(
            "Sidebar topics",
            "Group related threads",
            input.threads.map((t) => ThreadId.make(t.id)),
          ),
        ],
      }),
    );

    return Effect.gen(function* () {
      const topics = yield* ThreadTopic.ThreadTopicService;
      const first = yield* seedThread("a");
      const second = yield* seedThread("b", {}, "  Build the\n   sidebar   topics  ");
      yield* topics.assign({ threadId: second });

      const [a, b] = [yield* topicOf(first), yield* topicOf(second)];
      assert.isNotNull(a);
      assert.equal(a?.id, b?.id);
      assert.equal(a?.name, "Sidebar topics");
      assert.equal(a?.summary, "Group related threads");

      const call = harness.generateThreadTopics.mock.calls[0]?.[0];
      assert.deepEqual(call?.topics, []);
      assert.deepEqual(call?.threads, [
        { id: first, title: "Title of a" },
        { id: second, title: "Title of b", excerpt: "Build the sidebar topics" },
      ]);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("sends no excerpt for an attachment-only first message and caps long ones", () => {
    const harness = makeHarness();

    return Effect.gen(function* () {
      const topics = yield* ThreadTopic.ThreadTopicService;
      yield* seedThread("a");
      const attachmentOnly = yield* seedThread("b", {}, ATTACHMENT_ONLY_BOOTSTRAP_PROMPT);
      const long = yield* seedThread("c", {}, "word ".repeat(200));
      yield* topics.assign({ threadId: attachmentOnly });
      yield* topics.assign({ threadId: long });

      const [attachmentCall, longCall] = harness.generateThreadTopics.mock.calls.map(([input]) =>
        input.threads.at(-1),
      );

      assert.isUndefined(attachmentCall?.excerpt);
      assert.equal(longCall?.excerpt?.length, 280);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("skips the model when there is nothing to join and no one to group with", () => {
    const harness = makeHarness();

    return Effect.gen(function* () {
      const topics = yield* ThreadTopic.ThreadTopicService;
      yield* topics.assign({ threadId: yield* seedThread("alone") });
      assert.equal(harness.generateThreadTopics.mock.calls.length, 0);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("lets a third thread join and refreshes the members' copy", () => {
    const harness = makeHarness((input) =>
      Effect.succeed({
        groups:
          input.topics[0] === undefined
            ? [
                namedTopic(
                  "Sidebar topics",
                  "First summary",
                  input.threads.map((t) => ThreadId.make(t.id)),
                ),
              ]
            : [
                {
                  topicId: input.topics[0].id,
                  name: "Topic regrouped",
                  summary: "Second summary",
                  threadIds: [input.threads.at(-1)?.id ?? ""],
                },
              ],
      }),
    );

    return Effect.gen(function* () {
      const topics = yield* ThreadTopic.ThreadTopicService;
      const [a, b] = yield* formTopic(["a", "b"]);
      const c = yield* seedThread("c");
      yield* topics.assign({ threadId: c });

      const copies = yield* Effect.forEach([a, b, c], (threadId) => topicOf(threadId ?? c));
      assert.equal(new Set(copies.map((copy) => copy?.id)).size, 1);

      for (const copy of copies) {
        assert.equal(copy?.name, "Topic regrouped");
        assert.equal(copy?.summary, "Second summary");
      }

      assert.equal(harness.generateThreadTopics.mock.calls[1]?.[0].topics.length, 1);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("applies only the group that holds the candidate", () => {
    const harness = makeHarness((input) => {
      const ids = input.threads.map((t) => ThreadId.make(t.id));

      return Effect.succeed({
        groups: [
          namedTopic("Elsewhere", "Not this thread's", ids.slice(0, 2)),
          namedTopic("Candidate's", "This thread's", ids.slice(2)),
        ],
      });
    });

    return Effect.gen(function* () {
      const topics = yield* ThreadTopic.ThreadTopicService;
      const [a, b] = [yield* seedThread("a"), yield* seedThread("b")];
      const c = yield* seedThread("c");
      const candidate = yield* seedThread("d");
      yield* topics.assign({ threadId: candidate });

      assert.isNull(yield* topicOf(a));
      assert.isNull(yield* topicOf(b));
      assert.equal((yield* topicOf(candidate))?.name, "Candidate's");
      assert.equal((yield* topicOf(c))?.name, "Candidate's");
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("removing a thread excludes it and dissolves a two-member topic", () => {
    const harness = makeHarness((input) =>
      Effect.succeed({
        groups: [
          namedTopic(
            "Pair",
            "Two threads",
            input.threads.map((t) => ThreadId.make(t.id)),
          ),
        ],
      }),
    );

    return Effect.gen(function* () {
      const topics = yield* ThreadTopic.ThreadTopicService;
      const [a, b] = yield* formTopic(["a", "b"]);
      assert.isNotNull(yield* topicOf(a ?? id("a")));
      yield* topics.removeThread({ threadId: b ?? id("b") });

      const removed = yield* shellOf(b ?? id("b"));
      assert.isNull(removed?.topic ?? null);
      assert.isNotNull(removed?.topicExcludedAt ?? null);
      assert.isNull(yield* topicOf(a ?? id("a")));
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("keeps a removed thread out of later groups and away from the model", () => {
    const harness = makeHarness((input) =>
      Effect.succeed({
        groups: [
          namedTopic("Pair", "Two threads", [
            ...input.threads.map((t) => ThreadId.make(t.id)),
            id("removed"),
          ]),
        ],
      }),
    );

    return Effect.gen(function* () {
      const topics = yield* ThreadTopic.ThreadTopicService;
      const removed = yield* seedThread("removed");
      yield* topics.removeThread({ threadId: removed });
      const [other, candidate] = [yield* seedThread("other"), yield* seedThread("candidate")];
      yield* topics.assign({ threadId: candidate });

      for (const [input] of harness.generateThreadTopics.mock.calls) {
        assert.isFalse(input.threads.some((thread) => thread.id === removed));
      }

      assert.isNull(yield* topicOf(removed));
      assert.isNotNull(yield* topicOf(other));
      assert.isNotNull(yield* topicOf(candidate));

      yield* topics.assign({ threadId: removed });
      assert.isNull(yield* topicOf(removed));
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("keeps a user's rename when the model names the topic differently on a join", () => {
    const harness = makeHarness((input) =>
      Effect.succeed({
        groups:
          input.topics[0] === undefined
            ? [
                namedTopic(
                  "Model name",
                  "First summary",
                  input.threads.map((t) => ThreadId.make(t.id)),
                ),
              ]
            : [
                {
                  topicId: input.topics[0].id,
                  name: "A different model name",
                  summary: "Joined summary",
                  threadIds: [input.threads.at(-1)?.id ?? ""],
                },
              ],
      }),
    );

    return Effect.gen(function* () {
      const topics = yield* ThreadTopic.ThreadTopicService;
      const [a, b] = yield* formTopic(["a", "b"]);
      const topic = yield* topicOf(a ?? id("a"));
      assert.isNotNull(topic);
      yield* topics.rename({
        topicId: topic?.id ?? TopicId.make("topic:missing"),
        name: "My name",
      });

      const c = yield* seedThread("c");
      yield* topics.assign({ threadId: c });

      for (const threadId of [a, b, c]) {
        const topic = yield* topicOf(threadId ?? c);
        assert.equal(topic?.name, "My name");
        assert.equal(topic?.summary, "Joined summary");
        assert.isTrue(topic?.renamed);
      }
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("renaming a topic no thread carries is a no-op", () =>
    Effect.gen(function* () {
      const harness = makeHarness();
      yield* Effect.gen(function* () {
        const topics = yield* ThreadTopic.ThreadTopicService;
        yield* topics.rename({ topicId: TopicId.make("topic:gone"), name: "Anything" });
        assert.equal(harness.generateThreadTopics.mock.calls.length, 0);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("never sends ineligible threads to the model", () => {
    const harness = makeHarness();

    return Effect.gen(function* () {
      const topics = yield* ThreadTopic.ThreadTopicService;
      const keep = yield* seedThread("keep");

      const parent = yield* seedThread("parent");

      const ineligible = [
        yield* seedThread("subagent", {
          lineage: {
            parentThreadId: parent,
            relationshipToParent: "subagent",
            rootThreadId: parent,
          },
        }),
        yield* seedThread("delegated", {
          delegatedFrom: {
            environmentId: EnvironmentId.make("environment:remote"),
            threadId: ThreadId.make("thread:remote"),
            title: "Remote",
          },
        }),
        yield* seedThread("scheduled", { scheduledTaskId: ScheduledTaskId.make("task:nightly") }),
        yield* seedThread("archived", { archivedAt: yield* DateTime.now }),
        yield* seedThread("settled", {
          settledOverride: "settled",
          settledAt: yield* DateTime.now,
        }),
      ];

      const candidate = yield* seedThread("candidate");
      yield* topics.assign({ threadId: candidate });

      const sent = harness.generateThreadTopics.mock.calls.flatMap(([input]) =>
        input.threads.map((thread) => thread.id),
      );

      assert.sameMembers(sent, [keep, parent, candidate]);

      const callsBefore = harness.generateThreadTopics.mock.calls.length;

      for (const threadId of ineligible) yield* topics.assign({ threadId });

      assert.equal(harness.generateThreadTopics.mock.calls.length, callsBefore);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("drops invalid groups and keeps each thread in one group", () => {
    const harness = makeHarness();

    return Effect.gen(function* () {
      const topics = yield* ThreadTopic.ThreadTopicService;
      const [a, b, c] = [yield* seedThread("a"), yield* seedThread("b"), yield* seedThread("c")];
      const candidate = yield* seedThread("candidate");

      harness.generateThreadTopics.mockImplementation(() =>
        Effect.succeed({
          groups: [
            namedTopic("Ghost", "Unknown id leaves one thread", [a, id("unknown")]),
            namedTopic("   ", "Empty name", [a, b]),
            { topicId: "topic:unknown", name: "Unknown topic", summary: "", threadIds: [a] },
            namedTopic("Alone", "One thread", [candidate]),
            namedTopic("n".repeat(100), "s".repeat(300), [b, c, c]),
            namedTopic("Placed twice", "b is already placed", [b, a]),
          ],
        }),
      );

      yield* topics.assign({ threadId: b });
      assert.isNull(yield* topicOf(a));
      assert.isNull(yield* topicOf(candidate));

      const clamped = yield* topicOf(b);
      assert.equal(clamped?.name.length, 60);
      assert.equal(clamped?.summary.length, 160);
      assert.equal((yield* topicOf(c))?.id, clamped?.id);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("leaves threads ungrouped when text generation fails", () => {
    const harness = makeHarness(failingModel);

    return Effect.gen(function* () {
      const topics = yield* ThreadTopic.ThreadTopicService;
      const a = yield* seedThread("a");
      const b = yield* seedThread("b");
      yield* topics.assign({ threadId: b });

      assert.equal(harness.generateThreadTopics.mock.calls.length, 1);
      assert.isNull(yield* topicOf(a));
      assert.isNull(yield* topicOf(b));
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("backfills recent threads once and records the marker", () => {
    const harness = makeHarness((input) =>
      Effect.succeed({
        groups: [
          namedTopic(
            "Backfilled",
            "Recent work",
            input.threads.map((t) => ThreadId.make(t.id)),
          ),
        ],
      }),
    );

    return Effect.gen(function* () {
      const topics = yield* ThreadTopic.ThreadTopicService;
      const old = yield* seedThread("old");
      yield* TestClock.adjust(Duration.days(31));
      const [a, b] = [yield* seedThread("a"), yield* seedThread("b")];

      yield* topics.backfill();
      assert.equal(harness.generateThreadTopics.mock.calls.length, 1);
      assert.sameMembers(
        harness.generateThreadTopics.mock.calls[0]?.[0].threads.map((thread) => thread.id) ?? [],
        [a, b],
      );
      assert.equal((yield* topicOf(a))?.name, "Backfilled");
      assert.equal((yield* topicOf(a))?.id, (yield* topicOf(b))?.id);
      assert.isNull(yield* topicOf(old));
      assert.isTrue(yield* backfillMarked);

      yield* topics.backfill();
      assert.equal(harness.generateThreadTopics.mock.calls.length, 1);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("backfills in chunks of 50 and carries the topics formed so far", () => {
    const harness = makeHarness((input) =>
      Effect.succeed({
        groups: [
          input.topics[0] === undefined
            ? namedTopic(
                "First chunk",
                "Newest threads",
                input.threads.slice(0, 2).map((t) => ThreadId.make(t.id)),
              )
            : {
                topicId: input.topics[0].id,
                name: input.topics[0].name,
                summary: input.topics[0].summary,
                threadIds: input.threads.slice(0, 1).map((t) => t.id),
              },
        ],
      }),
    );

    return Effect.gen(function* () {
      const topics = yield* ThreadTopic.ThreadTopicService;
      yield* Effect.forEach(
        Array.from({ length: 120 }, (_, index) => `t${index}`),
        (name) => seedThread(name),
      );

      yield* topics.backfill();

      const calls = harness.generateThreadTopics.mock.calls.map(([input]) => input);
      assert.deepEqual(
        calls.map((input) => input.threads.length),
        [50, 50, 20],
      );
      assert.deepEqual(
        calls.map((input) => input.topics.length),
        [0, 1, 1],
      );
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("leaves the marker unset while every backfill call fails, then retries", () => {
    let offline = true;

    const harness = makeHarness((input) =>
      offline
        ? failingModel()
        : Effect.succeed({
            groups: [
              namedTopic(
                "Retried",
                "Back online",
                input.threads.map((t) => ThreadId.make(t.id)),
              ),
            ],
          }),
    );

    return Effect.gen(function* () {
      const topics = yield* ThreadTopic.ThreadTopicService;
      const [a, b] = [yield* seedThread("a"), yield* seedThread("b")];

      yield* topics.backfill();
      assert.isFalse(yield* backfillMarked);
      assert.isNull(yield* topicOf(a));

      offline = false;
      yield* topics.backfill();
      assert.isTrue(yield* backfillMarked);
      assert.equal((yield* topicOf(b))?.name, "Retried");
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("records the marker without a model call when nothing is eligible", () => {
    const harness = makeHarness();

    return Effect.gen(function* () {
      const topics = yield* ThreadTopic.ThreadTopicService;
      yield* seedThread("archived", { archivedAt: yield* DateTime.now });
      yield* topics.backfill();

      assert.equal(harness.generateThreadTopics.mock.calls.length, 0);
      assert.isTrue(yield* backfillMarked);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("builds the service without waiting for the startup backfill", () => {
    const harness = makeHarness();

    return Effect.gen(function* () {
      yield* seedThread("a");
      yield* seedThread("b");
      yield* ThreadTopic.ThreadTopicService;

      assert.equal(harness.generateThreadTopics.mock.calls.length, 0);
      assert.isFalse(yield* backfillMarked);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("enqueues a topic assignment when a generated title lands", () => {
    const harness = makeHarness();

    return Effect.gen(function* () {
      const threads = yield* ThreadManagement.ThreadManagementService;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const threadId = yield* seedThread("titled");

      for (const [key, title, assigns] of [
        ["unchanged", undefined, false],
        ["renamed", "A generated title", true],
      ] as const) {
        const requestId = CommandId.make(`request:${key}`);
        yield* threads.dispatch({
          type: "thread.metadata.update",
          commandId: requestId,
          threadId,
          regenerateTitle: true,
        });

        const completeId = CommandId.make(`request:${key}:complete`);

        const complete = {
          type: "thread.title.regeneration.complete",
          commandId: completeId,
          threadId,
          requestId,
        } as const;

        yield* threads.dispatch(title === undefined ? complete : { ...complete, title });

        const effects = yield* outbox.listByCommandId(completeId);
        assert.equal(
          effects.some((effect) => effect.request.type === "thread-topic.assign"),
          assigns,
          key,
        );
      }
    }).pipe(Effect.provide(harness.layer));
  });
  it.effect("cancels a pending assignment when its thread is deleted", () => {
    const harness = makeHarness();

    return Effect.gen(function* () {
      const threads = yield* ThreadManagement.ThreadManagementService;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const threadId = yield* seedThread("doomed");
      const requestId = CommandId.make("request:doomed");
      const completeId = CommandId.make("request:doomed:complete");

      yield* threads.dispatch({
        type: "thread.metadata.update",
        commandId: requestId,
        threadId,
        regenerateTitle: true,
      });

      yield* threads.dispatch({
        type: "thread.title.regeneration.complete",
        commandId: completeId,
        threadId,
        requestId,
        title: "A generated title",
      });

      yield* threads.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("archive:doomed"),
        threadId,
      });

      yield* threads.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("delete:doomed"),
        threadId,
      });

      const assignments = (yield* outbox.listByCommandId(completeId)).filter(
        (effect) => effect.request.type === "thread-topic.assign",
      );

      assert.deepEqual(
        assignments.map((effect) => effect.status),
        ["cancelled"],
      );
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("removes a thread while an assignment's model call is pending", () => {
    const harness = makeHarness();

    return Effect.gen(function* () {
      const topics = yield* ThreadTopic.ThreadTopicService;

      const model = yield* gatedModel((input) => ({
        groups: [
          namedTopic(
            "Pair",
            "Two",
            input.threads.map((t) => ThreadId.make(t.id)),
          ),
        ],
      }));

      harness.generateThreadTopics.mockImplementation(model.generate);

      const [a, b] = [yield* seedThread("a"), yield* seedThread("b")];
      const assigning = yield* Effect.forkChild(topics.assign({ threadId: b }));
      yield* Deferred.await(model.started);

      yield* topics.removeThread({ threadId: a });
      assert.isNotNull((yield* shellOf(a))?.topicExcludedAt ?? null);

      yield* Deferred.succeed(model.release, undefined);
      yield* Fiber.join(assigning);
      assert.isNull(yield* topicOf(a));
      assert.isNull(yield* topicOf(b));
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("keeps a rename made during a pending call when the join lands", () => {
    const harness = makeHarness((input) =>
      Effect.succeed({
        groups: [
          namedTopic(
            "Model name",
            "First",
            input.threads.map((t) => ThreadId.make(t.id)),
          ),
        ],
      }),
    );

    return Effect.gen(function* () {
      const topics = yield* ThreadTopic.ThreadTopicService;
      const [a, b] = yield* formTopic(["a", "b"]);
      const topic = yield* topicOf(a ?? id("a"));
      const topicId = topic?.id ?? TopicId.make("topic:missing");

      const model = yield* gatedModel((input) => ({
        groups: [
          {
            topicId,
            name: "Later model name",
            summary: "Joined",
            threadIds: [input.threads.at(-1)?.id ?? ""],
          },
        ],
      }));

      harness.generateThreadTopics.mockImplementation(model.generate);

      const c = yield* seedThread("c");
      const assigning = yield* Effect.forkChild(topics.assign({ threadId: c }));
      yield* Deferred.await(model.started);
      yield* topics.rename({ topicId, name: "My name" });
      yield* Deferred.succeed(model.release, undefined);
      yield* Fiber.join(assigning);

      for (const threadId of [a, b, c]) {
        const copy = yield* topicOf(threadId ?? c);
        assert.equal(copy?.name, "My name");
        assert.equal(copy?.summary, "Joined");
        assert.isTrue(copy?.renamed);
      }
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("does not place a thread removed during the pending call", () => {
    const harness = makeHarness();

    return Effect.gen(function* () {
      const topics = yield* ThreadTopic.ThreadTopicService;

      const model = yield* gatedModel((input) => ({
        groups: [
          namedTopic(
            "Trio",
            "Three",
            input.threads.map((t) => ThreadId.make(t.id)),
          ),
        ],
      }));

      harness.generateThreadTopics.mockImplementation(model.generate);

      const [a, b, c] = [yield* seedThread("a"), yield* seedThread("b"), yield* seedThread("c")];
      const assigning = yield* Effect.forkChild(topics.assign({ threadId: c }));
      yield* Deferred.await(model.started);
      yield* topics.removeThread({ threadId: b });
      yield* Deferred.succeed(model.release, undefined);
      yield* Fiber.join(assigning);

      assert.isNull(yield* topicOf(b));
      assert.isNotNull(yield* topicOf(a));
      assert.equal((yield* topicOf(a))?.id, (yield* topicOf(c))?.id);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("clamps names by UTF-16 length so a long emoji name still forms a topic", () => {
    const harness = makeHarness((input) =>
      Effect.succeed({
        groups: [
          namedTopic(
            "😀".repeat(60),
            "🙂".repeat(160),
            input.threads.map((t) => ThreadId.make(t.id)),
          ),
        ],
      }),
    );

    return Effect.gen(function* () {
      const [a, b] = yield* formTopic(["a", "b"]);
      const topic = yield* topicOf(a ?? id("a"));

      assert.isNotNull(topic);
      assert.equal(topic?.name.length, 60);
      assert.equal(topic?.summary.length, 160);
      assert.equal(Array.from(topic?.name ?? "").length, 30);
      assert.equal((yield* topicOf(b ?? id("b")))?.id, topic?.id);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect(
    "joins the topic that formed during a pending call instead of dropping the group",
    () => {
      const harness = makeHarness();

      return Effect.gen(function* () {
        const topics = yield* ThreadTopic.ThreadTopicService;
        const x = yield* seedThread("x");

        const everyone = (input: GroupingInput) => [
          namedTopic(
            "Overlap",
            "Everyone",
            input.threads.map((t) => ThreadId.make(t.id)),
          ),
        ];

        const first = yield* gatedModel((input) => ({ groups: everyone(input) }));
        harness.generateThreadTopics.mockImplementation(first.generate);
        const a = yield* seedThread("a");
        const assigningA = yield* Effect.forkChild(topics.assign({ threadId: a }));
        yield* Deferred.await(first.started);

        const second = yield* gatedModel((input) => ({ groups: everyone(input) }));
        harness.generateThreadTopics.mockImplementation(second.generate);
        const b = yield* seedThread("b");
        const assigningB = yield* Effect.forkChild(topics.assign({ threadId: b }));
        yield* Deferred.await(second.started);

        yield* Deferred.succeed(first.release, undefined);
        yield* Fiber.join(assigningA);
        yield* Deferred.succeed(second.release, undefined);
        yield* Fiber.join(assigningB);

        const copies = yield* Effect.forEach([x, a, b], topicOf);
        assert.isNotNull(copies[0]);
        assert.equal(new Set(copies.map((copy) => copy?.id)).size, 1);
        assert.equal(copies[2]?.name, "Overlap");
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect("joins the topic an assign formed while a backfill chunk was pending", () => {
    const harness = makeHarness();

    return Effect.gen(function* () {
      const topics = yield* ThreadTopic.ThreadTopicService;
      const [x, y] = [yield* seedThread("x"), yield* seedThread("y")];

      const chunk = yield* gatedModel((input) => ({
        groups: [
          namedTopic(
            "Backfill",
            "Chunk",
            input.threads.map((t) => ThreadId.make(t.id)),
          ),
        ],
      }));

      harness.generateThreadTopics.mockImplementation(chunk.generate);
      const backfilling = yield* Effect.forkChild(topics.backfill());
      yield* Deferred.await(chunk.started);

      harness.generateThreadTopics.mockImplementation((input) =>
        Effect.succeed({
          groups: [
            namedTopic(
              "Assigned",
              "New thread",
              input.threads.filter((t) => t.id !== y).map((t) => ThreadId.make(t.id)),
            ),
          ],
        }),
      );

      const n = yield* seedThread("n");
      yield* topics.assign({ threadId: n });
      yield* Deferred.succeed(chunk.release, undefined);
      yield* Fiber.join(backfilling);

      const copies = yield* Effect.forEach([x, y, n], topicOf);
      assert.isNotNull(copies[0]);
      assert.equal(new Set(copies.map((copy) => copy?.id)).size, 1);
      assert.equal(copies[1]?.name, "Assigned");
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("drops a group whose members joined two different topics during the call", () => {
    const harness = makeHarness();

    return Effect.gen(function* () {
      const topics = yield* ThreadTopic.ThreadTopicService;
      const [x, y] = [yield* seedThread("x"), yield* seedThread("y")];

      const pending = yield* gatedModel((input) => ({
        groups: [
          namedTopic(
            "Everyone",
            "All",
            input.threads.map((t) => ThreadId.make(t.id)),
          ),
        ],
      }));

      harness.generateThreadTopics.mockImplementation(pending.generate);
      const e = yield* seedThread("e");
      const assigning = yield* Effect.forkChild(topics.assign({ threadId: e }));
      yield* Deferred.await(pending.started);

      for (const [partner, member] of [
        [x, "p"],
        [y, "q"],
      ] as const) {
        harness.generateThreadTopics.mockImplementation(() =>
          Effect.succeed({
            groups: [namedTopic(`With ${member}`, "Pair", [partner, id(member)])],
          }),
        );

        yield* topics.assign({ threadId: yield* seedThread(member) });
      }

      yield* Deferred.succeed(pending.release, undefined);
      yield* Fiber.join(assigning);

      const [forX, forY] = [yield* topicOf(x), yield* topicOf(y)];
      assert.isNotNull(forX);
      assert.isNotNull(forY);
      assert.notEqual(forX?.id, forY?.id);
      assert.isNull(yield* topicOf(e));
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("offers the lone member of a dying topic as ungrouped", () => {
    const harness = makeHarness((input) =>
      Effect.succeed({
        groups: [
          namedTopic(
            "Regrouped",
            "Fresh start",
            input.threads.map((t) => ThreadId.make(t.id)),
          ),
        ],
      }),
    );

    return Effect.gen(function* () {
      const topics = yield* ThreadTopic.ThreadTopicService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      yield* formTopic(["a", "b"]);
      yield* threads.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("archive:b"),
        threadId: id("b"),
      });

      const c = yield* seedThread("c");
      harness.generateThreadTopics.mockClear();
      yield* topics.assign({ threadId: c });

      assert.equal(harness.generateThreadTopics.mock.calls.length, 1);
      assert.deepEqual(
        harness.generateThreadTopics.mock.calls[0]?.[0].threads.map((thread) => thread.id),
        [id("a"), c],
      );

      const [forA, forC] = [yield* topicOf(id("a")), yield* topicOf(c)];
      assert.equal(forA?.name, "Regrouped");
      assert.equal(forA?.id, forC?.id);
    }).pipe(Effect.provide(harness.layer));
  });

  describe("per-project text generation models", () => {
    const privateProjectId = ProjectId.make("project:private");
    const cloud = { instanceId: ProviderInstanceId.make("codex"), model: "cloud-model" } as const;

    const local = {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "local-private-model",
    } as const;

    const settings = {
      textGenerationModelSelection: cloud,
      projectSettingsOverrides: { [privateProjectId]: { textGenerationModelSelection: local } },
    };

    const everyone = (input: GroupingInput) =>
      Effect.succeed({
        groups: [
          namedTopic(
            "Everyone offered",
            "One topic per call",
            input.threads.map((t) => ThreadId.make(t.id)),
          ),
        ],
      });

    it.effect("sends a thread's text only to the model its project resolves to", () => {
      const harness = makeHarness(everyone, Effect.never, settings);

      return Effect.gen(function* () {
        const topics = yield* ThreadTopic.ThreadTopicService;
        const cloudA = yield* seedThread("cloud-a");

        const [localA, localB] = [
          yield* seedThread("local-a", { projectId: privateProjectId }),
          yield* seedThread("local-b", { projectId: privateProjectId }, "private notes"),
        ];

        yield* topics.assign({ threadId: localB });

        assert.equal(harness.generateThreadTopics.mock.calls.length, 1);
        const privateCall = harness.generateThreadTopics.mock.calls[0]?.[0];
        assert.equal(privateCall?.modelSelection.model, local.model);
        assert.deepEqual(privateCall?.threads.map((thread) => thread.id).toSorted(), [
          localA,
          localB,
        ]);
        assert.isNull(yield* topicOf(cloudA));

        const cloudB = yield* seedThread("cloud-b");
        yield* topics.assign({ threadId: cloudB });

        const cloudCall = harness.generateThreadTopics.mock.calls[1]?.[0];
        assert.equal(cloudCall?.modelSelection.model, cloud.model);
        assert.deepEqual(cloudCall?.threads.map((thread) => thread.id).toSorted(), [
          cloudA,
          cloudB,
        ]);
        assert.deepEqual(cloudCall?.topics, []);

        const [forLocal, forCloud] = [yield* topicOf(localA), yield* topicOf(cloudA)];
        assert.isNotNull(forLocal);
        assert.isNotNull(forCloud);
        assert.notEqual(forLocal?.id, forCloud?.id);
      }).pipe(Effect.provide(harness.layer));
    });

    it.effect("never lets a reply place a thread beside one on another model", () => {
      const harness = makeHarness(
        (input) =>
          Effect.succeed({
            groups: [
              namedTopic("Crossing", "Both models", [
                ...input.threads.map((t) => ThreadId.make(t.id)),
                id("cloud-a"),
              ]),
            ],
          }),
        Effect.never,
        settings,
      );

      return Effect.gen(function* () {
        const topics = yield* ThreadTopic.ThreadTopicService;
        const cloudA = yield* seedThread("cloud-a");

        yield* seedThread("local-a", { projectId: privateProjectId });
        yield* topics.assign({
          threadId: yield* seedThread("local-b", { projectId: privateProjectId }),
        });

        assert.isNull(yield* topicOf(cloudA));
        assert.equal((yield* topicOf(id("local-a")))?.id, (yield* topicOf(id("local-b")))?.id);
      }).pipe(Effect.provide(harness.layer));
    });

    it.effect("compares models by value across projects, options included", () => {
      const first = ProjectId.make("project:one");
      const second = ProjectId.make("project:two");
      const optioned = ProjectId.make("project:three");

      const harness = makeHarness(everyone, Effect.never, {
        textGenerationModelSelection: cloud,
        projectSettingsOverrides: {
          [first]: { textGenerationModelSelection: { ...local } },
          [second]: { textGenerationModelSelection: { ...local } },
          [optioned]: {
            textGenerationModelSelection: { ...local, options: [{ id: "effort", value: "high" }] },
          },
        },
      });

      return Effect.gen(function* () {
        const topics = yield* ThreadTopic.ThreadTopicService;
        yield* seedThread("one", { projectId: first });
        yield* seedThread("two", { projectId: second });
        yield* seedThread("three-a", { projectId: optioned });
        yield* seedThread("three-b", { projectId: optioned });
        yield* topics.backfill();

        const sent = harness.generateThreadTopics.mock.calls
          .map(([input]) => input.threads.map((thread) => thread.id).toSorted())
          .toSorted();

        assert.deepEqual(sent, [
          [id("one"), id("two")],
          [id("three-a"), id("three-b")],
        ]);
      }).pipe(Effect.provide(harness.layer));
    });

    it.effect("backfills one call per model, each carrying only its own threads", () => {
      const harness = makeHarness(everyone, Effect.never, settings);

      return Effect.gen(function* () {
        const topics = yield* ThreadTopic.ThreadTopicService;

        const cloudIds = [yield* seedThread("cloud-a"), yield* seedThread("cloud-b")];

        const localIds = [
          yield* seedThread("local-a", { projectId: privateProjectId }),
          yield* seedThread("local-b", { projectId: privateProjectId }),
        ];

        yield* topics.backfill();

        const calls = harness.generateThreadTopics.mock.calls.map(([input]) => input);
        assert.equal(calls.length, 2);

        const idsFor = (model: { readonly model: string }) =>
          calls
            .filter((call) => call.modelSelection.model === model.model)
            .flatMap((call) => call.threads.map((thread) => thread.id))
            .toSorted();

        assert.deepEqual(idsFor(cloud), cloudIds.toSorted());
        assert.deepEqual(idsFor(local), localIds.toSorted());
        assert.isTrue(yield* backfillMarked);

        const [forCloud, forLocal] = [
          yield* topicOf(cloudIds[0] ?? id("")),
          yield* topicOf(localIds[0] ?? id("")),
        ];

        assert.isNotNull(forCloud);
        assert.isNotNull(forLocal);
        assert.notEqual(forCloud?.id, forLocal?.id);
      }).pipe(Effect.provide(harness.layer));
    });
  });

  describe("manual placement", () => {
    const placementFailure = <E>(effect: Effect.Effect<void, E, ThreadTopic.ThreadTopicService>) =>
      Effect.flip(effect).pipe(
        Effect.map((error) => {
          assert.instanceOf(error, ThreadTopic.ThreadTopicPlacementError);

          return error;
        }),
      );

    const createTopic = (left: ThreadId, right: ThreadId, name = "Mine") =>
      Effect.flatMap(ThreadTopic.ThreadTopicService, (topics) =>
        topics.create({ threadIds: [left, right], name }),
      );

    const joinTopic = (threadId: ThreadId, topicId: TopicId) =>
      Effect.flatMap(ThreadTopic.ThreadTopicService, (topics) =>
        topics.join({ threadId, topicId }),
      );

    const topicIdOf = (threadId: ThreadId) =>
      Effect.map(topicOf(threadId), (topic) => topic?.id ?? TopicId.make("topic:missing"));

    it.effect("create puts both threads in one new renamed topic with the typed name", () =>
      Effect.gen(function* () {
        const [a, b] = [yield* seedThread("a"), yield* seedThread("b")];
        yield* createTopic(a, b, "Typed name");

        const [forA, forB] = [yield* topicOf(a), yield* topicOf(b)];
        assert.deepEqual(forA, forB);
        assert.equal(forA?.name, "Typed name");
        assert.equal(forA?.summary, "");
        assert.isTrue(forA?.renamed);
      }).pipe(Effect.provide(makeHarness().layer)),
    );

    it.effect("create moving a thread out of a two-member topic dissolves the old topic", () =>
      Effect.gen(function* () {
        const [a, b, c] = [yield* seedThread("a"), yield* seedThread("b"), yield* seedThread("c")];
        yield* createTopic(a, b, "Old");
        yield* createTopic(b, c, "New");

        assert.isNull(yield* topicOf(a));
        assert.equal((yield* topicOf(b))?.name, "New");
        assert.equal((yield* topicOf(c))?.name, "New");
      }).pipe(Effect.provide(makeHarness().layer)),
    );

    it.effect("join copies the topic, keeping a renamed name", () =>
      Effect.gen(function* () {
        const topics = yield* ThreadTopic.ThreadTopicService;
        const [a, b, c] = [yield* seedThread("a"), yield* seedThread("b"), yield* seedThread("c")];
        yield* createTopic(a, b, "First");
        const topicId = yield* topicIdOf(a);
        yield* topics.rename({ topicId, name: "Renamed" });
        yield* joinTopic(c, topicId);

        assert.deepEqual(yield* topicOf(c), yield* topicOf(a));
        assert.equal((yield* topicOf(c))?.name, "Renamed");
      }).pipe(Effect.provide(makeHarness().layer)),
    );

    it.effect("join moving a thread out of a two-member topic dissolves the old topic", () =>
      Effect.gen(function* () {
        const ids = yield* Effect.forEach(["a", "b", "c", "d"], (name) => seedThread(name));

        const [a, b, c, d] = [
          ids[0] ?? id("a"),
          ids[1] ?? id("b"),
          ids[2] ?? id("c"),
          ids[3] ?? id("d"),
        ];

        yield* createTopic(a, b, "X");
        yield* createTopic(c, d, "Y");
        const y = yield* topicIdOf(c);
        yield* joinTopic(b, y);

        assert.isNull(yield* topicOf(a));
        assert.equal((yield* topicOf(b))?.id, y);
      }).pipe(Effect.provide(makeHarness().layer)),
    );

    it.effect("join onto a thread whose topic-mate was archived regroups them", () =>
      Effect.gen(function* () {
        const threads = yield* ThreadManagement.ThreadManagementService;
        const [a, b, c] = [yield* seedThread("a"), yield* seedThread("b"), yield* seedThread("c")];
        yield* createTopic(a, b, "Kept");
        const topicId = yield* topicIdOf(a);
        yield* threads.dispatch({
          type: "thread.archive",
          commandId: CommandId.make("archive:b"),
          threadId: b,
        });
        yield* joinTopic(c, topicId);

        assert.equal((yield* topicOf(a))?.id, topicId);
        assert.equal((yield* topicOf(c))?.name, "Kept");
      }).pipe(Effect.provide(makeHarness().layer)),
    );

    it.effect("joining a thread's own topic changes nothing", () =>
      Effect.gen(function* () {
        const [a, b] = [yield* seedThread("a"), yield* seedThread("b")];
        yield* createTopic(a, b);
        const before = yield* topicOf(a);
        yield* joinTopic(a, before?.id ?? TopicId.make("topic:missing"));

        assert.deepEqual(yield* topicOf(a), before);
        assert.deepEqual(yield* topicOf(b), before);
      }).pipe(Effect.provide(makeHarness().layer)),
    );

    it.effect("places an excluded thread by hand and clears its exclusion", () =>
      Effect.gen(function* () {
        const topics = yield* ThreadTopic.ThreadTopicService;
        const threads = yield* ThreadManagement.ThreadManagementService;

        const [a, b, c, d] = [
          yield* seedThread("a"),
          yield* seedThread("b"),
          yield* seedThread("c"),
          yield* seedThread("d"),
        ];

        yield* topics.removeThread({ threadId: a });
        yield* topics.removeThread({ threadId: c });
        yield* topics.removeThread({ threadId: d });
        yield* createTopic(a, b);
        assert.isNotNull(yield* topicOf(a));
        assert.isNull((yield* shellOf(a))?.topicExcludedAt ?? null);

        yield* joinTopic(c, yield* topicIdOf(b));
        assert.equal((yield* topicOf(c))?.id, (yield* topicOf(b))?.id);
        assert.isNull((yield* shellOf(c))?.topicExcludedAt ?? null);

        yield* threads.dispatch({
          type: "thread.topic.set",
          commandId: CommandId.make("auto:d"),
          threadId: d,
          topic: (yield* topicOf(b)) ?? null,
        });
        assert.isNull(yield* topicOf(d));
      }).pipe(Effect.provide(makeHarness().layer)),
    );

    it.effect("rejects threads that can't be placed", () =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const a = yield* seedThread("a");
        const archived = yield* seedThread("archived", { archivedAt: now });
        const settled = yield* seedThread("settled", { settledOverride: "settled" });

        yield* placementFailure(createTopic(a, archived));
        yield* placementFailure(createTopic(settled, a));

        assert.equal(
          (yield* placementFailure(createTopic(a, id("missing")))).reason,
          "thread-not-found",
        );

        assert.equal((yield* placementFailure(createTopic(a, a))).reason, "same-thread");
        assert.isNull(yield* topicOf(a));
      }).pipe(Effect.provide(makeHarness().layer)),
    );

    it.effect("rejects joins onto missing or dissolved topics and by unplaceable threads", () =>
      Effect.gen(function* () {
        const topics = yield* ThreadTopic.ThreadTopicService;
        const now = yield* DateTime.now;
        const [a, b, c] = [yield* seedThread("a"), yield* seedThread("b"), yield* seedThread("c")];
        const settled = yield* seedThread("settled", { settledOverride: "settled" });
        const archived = yield* seedThread("archived", { archivedAt: now });
        yield* createTopic(a, b);
        const topicId = yield* topicIdOf(a);

        assert.equal(
          (yield* placementFailure(joinTopic(c, TopicId.make("topic:gone")))).reason,
          "topic-not-found",
        );

        assert.equal(
          (yield* placementFailure(joinTopic(settled, topicId))).reason,
          "thread-not-placeable",
        );
        yield* placementFailure(joinTopic(archived, topicId));
        assert.equal(
          (yield* placementFailure(joinTopic(id("missing"), topicId))).reason,
          "thread-not-found",
        );

        yield* topics.removeThread({ threadId: b });
        assert.equal((yield* placementFailure(joinTopic(c, topicId))).reason, "topic-not-found");
        assert.isNull(yield* topicOf(c));
      }).pipe(Effect.provide(makeHarness().layer)),
    );
  });
});
