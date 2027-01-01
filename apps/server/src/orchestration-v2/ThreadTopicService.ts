import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import { isAttachmentOnlyBootstrapPrompt } from "@t3tools/shared/composerContextReferences";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { CommandId, ThreadId, TopicId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  isDelegatedAppThread,
  isListedThreadLineage,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import {
  TOPIC_NAME_MAX_LENGTH,
  TOPIC_SUMMARY_MAX_LENGTH,
  type ThreadTopic,
  type ThreadTopicCreateInput,
  type ThreadTopicJoinInput,
  type ThreadTopicRemoveThreadInput,
  type ThreadTopicRenameInput,
} from "@t3tools/contracts/threadTopics";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import type * as Orchestrator from "./Orchestrator.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

type ThreadTopicFailure =
  | Orchestrator.OrchestratorV2Error
  | ThreadManagementService.ThreadManagementProviderInstanceDisabledError;

const PLACEMENT_MESSAGES = {
  "thread-not-found": "That thread no longer exists.",
  "thread-not-placeable": "That thread can't be grouped.",
  "topic-not-found": "That group no longer exists.",
  "same-thread": "A thread can't be grouped with itself.",
} as const;

export class ThreadTopicPlacementError extends Schema.TaggedError<ThreadTopicPlacementError>()(
  "ThreadTopicPlacementError",
  {
    reason: Schema.Literals([
      "thread-not-found",
      "thread-not-placeable",
      "topic-not-found",
      "same-thread",
    ]),
    threadId: Schema.optional(ThreadId),
    topicId: Schema.optional(TopicId),
  },
) {
  override get message(): string {
    return PLACEMENT_MESSAGES[this.reason];
  }
}

type ThreadTopicPlacementFailure = ThreadTopicFailure | ThreadTopicPlacementError;

export class ThreadTopicService extends Context.Service<
  ThreadTopicService,
  {
    readonly assign: (input: { readonly threadId: ThreadId }) => Effect.Effect<void>;
    readonly rename: (input: ThreadTopicRenameInput) => Effect.Effect<void, ThreadTopicFailure>;
    readonly removeThread: (
      input: ThreadTopicRemoveThreadInput,
    ) => Effect.Effect<void, ThreadTopicFailure>;
    readonly create: (
      input: ThreadTopicCreateInput,
    ) => Effect.Effect<void, ThreadTopicPlacementFailure>;
    readonly join: (
      input: ThreadTopicJoinInput,
    ) => Effect.Effect<void, ThreadTopicPlacementFailure>;
    readonly backfill: () => Effect.Effect<void>;
  }
>()("wino/orchestration-v2/ThreadTopicService") {}

const BACKFILL_MARKER_FILE = "thread-topics-backfilled";
const RECENT_WINDOW = Duration.days(30);
const MAX_TOPICS_IN_CONTEXT = 30;
const MAX_THREADS_IN_CONTEXT = 30;
const MAX_EXCERPT_LENGTH = 280;
const BACKFILL_MAX_THREADS = 200;
const BACKFILL_CHUNK_SIZE = 50;

type Thread = OrchestrationV2ThreadShell;

interface KnownTopic {
  readonly topic: ThreadTopic;
  readonly members: ReadonlyArray<Thread>;
}

type ModelOf = (thread: Pick<Thread, "projectId">) => ModelSelection;

interface TopicSet {
  readonly threadId: ThreadId;
  readonly topic: ThreadTopic | null;
}

const isPlaceable = (thread: Thread) =>
  isListedThreadLineage(thread.lineage) &&
  !isDelegatedAppThread(thread) &&
  thread.scheduledTaskId == null &&
  thread.archivedAt === null &&
  thread.deletedAt === null &&
  thread.settledOverride !== "settled";

const isEligible = (thread: Thread) => isPlaceable(thread) && thread.topicExcludedAt == null;

const isUngroupedCandidate = (thread: Thread) => isEligible(thread) && thread.topic == null;

const updatedAtMillis = (thread: Thread) => DateTime.toEpochMillis(thread.updatedAt);

const newestFirst = (left: Thread, right: Thread) => updatedAtMillis(right) - updatedAtMillis(left);

const topicCarriers = (threads: ReadonlyArray<Thread>) => {
  const carriers = new Map<string, Thread[]>();

  for (const thread of threads.toSorted(newestFirst)) {
    if (thread.topic == null || thread.archivedAt !== null || thread.deletedAt !== null) continue;
    const members = carriers.get(thread.topic.id);

    if (members === undefined) carriers.set(thread.topic.id, [thread]);
    else members.push(thread);
  }

  return carriers;
};

const liveTopics = (threads: ReadonlyArray<Thread>): ReadonlyArray<KnownTopic> =>
  [...topicCarriers(threads).values()].flatMap((members) => {
    const topic = members[0]?.topic;

    return topic == null || members.length < 2 ? [] : [{ topic, members }];
  });

const dissolveSets = (threads: ReadonlyArray<Thread>): ReadonlyArray<TopicSet> =>
  [...topicCarriers(threads).values()].flatMap((members) =>
    members.length < 2 ? members.map((member) => ({ threadId: member.id, topic: null })) : [],
  );

const topicsOnModel = (view: ReadonlyArray<Thread>, modelOf: ModelOf, model: ModelSelection) =>
  liveTopics(view).filter(({ members }) =>
    members.every((member) => Equal.equals(modelOf(member), model)),
  );

const sameTopic = (left: ThreadTopic | null | undefined, right: ThreadTopic) =>
  left != null &&
  left.id === right.id &&
  left.name === right.name &&
  left.summary === right.summary &&
  (left.renamed === true) === (right.renamed === true);

const clamp = (text: string, maxLength: number) => {
  let clamped = "";

  for (const char of text.trim()) {
    if (clamped.length + char.length > maxLength) break;
    clamped += char;
  }

  return clamped.trim();
};

const warnUnlessInterrupted =
  <B>(message: string, fallback: B, annotations: { readonly threadId?: ThreadId } = {}) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning(message, { ...annotations, cause }).pipe(Effect.as(fallback)),
      ),
    );

const withSets = (threads: ReadonlyArray<Thread>, sets: ReadonlyArray<TopicSet>) => {
  const topics = new Map(sets.map((set) => [set.threadId, set.topic]));

  return threads.map((thread) =>
    topics.has(thread.id) ? { ...thread, topic: topics.get(thread.id) } : thread,
  );
};

const mergeSets = (...groups: ReadonlyArray<ReadonlyArray<TopicSet>>) => [
  ...new Map(groups.flat().map((set) => [set.threadId, set] as const)).values(),
];

function planTopicSets(input: {
  readonly reply: TextGeneration.ThreadTopicGroupingResult;
  readonly topics: ReadonlyMap<string, KnownTopic>;
  readonly carried: ReadonlyMap<string, KnownTopic>;
  readonly threadIds: ReadonlyArray<ThreadId>;
  readonly idPrefix: string;
  readonly focus: ThreadId | undefined;
}): ReadonlyArray<TopicSet> {
  const candidates = new Map<string, ThreadId>(
    input.threadIds.map((id): [string, ThreadId] => [id, id]),
  );

  const placed = new Set<string>();
  const sets: TopicSet[] = [];

  input.reply.groups.forEach((group, index) => {
    const name = clamp(group.name, TOPIC_NAME_MAX_LENGTH);

    if (name === "") return;

    const carriedTopics =
      group.topicId === null
        ? new Map(
            group.threadIds.flatMap((id) => {
              const carrier = input.carried.get(id);

              return carrier === undefined ? [] : [[carrier.topic.id, carrier] as const];
            }),
          )
        : new Map<string, KnownTopic>();

    if (carriedTopics.size > 1) return;

    const adopted = [...carriedTopics.values()][0];
    const known = adopted ?? (group.topicId === null ? undefined : input.topics.get(group.topicId));

    if (group.topicId !== null && known === undefined) return;

    const added = [...new Set(group.threadIds)].flatMap((id) => {
      const threadId = candidates.get(id);

      return threadId === undefined || placed.has(id) ? [] : [threadId];
    });

    if (added.length < (known === undefined ? 2 : 1)) return;

    if (input.focus !== undefined && !added.includes(input.focus)) return;

    const summary = clamp(group.summary, TOPIC_SUMMARY_MAX_LENGTH);

    const topic: ThreadTopic =
      adopted !== undefined
        ? adopted.topic
        : known === undefined
          ? { id: TopicId.make(`${input.idPrefix}:${index}`), name, summary }
          : known.topic.renamed === true
            ? { id: known.topic.id, name: known.topic.name, summary, renamed: true }
            : { id: known.topic.id, name, summary };

    for (const threadId of added) placed.add(threadId);

    const stale = (known?.members ?? []).filter((member) => !sameTopic(member.topic, topic));
    sets.push(
      ...[...added, ...stale.map((member) => member.id)].map((threadId) => ({ threadId, topic })),
    );
  });

  return sets;
}

const excerptOf = (text: string) =>
  isAttachmentOnlyBootstrapPrompt(text)
    ? ""
    : Array.from(text.replace(/\s+/gu, " ").trim()).slice(0, MAX_EXCERPT_LENGTH).join("");

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const singleWriter = yield* Semaphore.make(1);
  const backfillMarkerPath = path.join(path.dirname(config.dbPath), BACKFILL_MARKER_FILE);

  const readView = Effect.fn("ThreadTopicService.readView")(function* () {
    const snapshot = (yield* threads.getShellSnapshot({ location: "active" })).threads;
    const dissolve = dissolveSets(snapshot);

    return { view: withSets(snapshot, dissolve), dissolve };
  });

  const readState = Effect.fn("ThreadTopicService.readState")(function* () {
    const { view, dissolve } = yield* readView();
    const settings = yield* serverSettings.getSettings;

    const modelOf: ModelOf = (thread) =>
      resolveProjectSettings(settings, thread.projectId).settings.textGenerationModelSelection;

    return { view, dissolve, modelOf };
  });

  const dispatchSets = Effect.fn("ThreadTopicService.dispatchSets")(function* (
    sets: ReadonlyArray<TopicSet>,
  ) {
    if (sets.length === 0) return;
    const batchId = yield* randomUuidV4;

    yield* Effect.forEach(
      sets,
      (set, index) =>
        threads.dispatch({
          type: "thread.topic.set",
          commandId: CommandId.make(`thread-topic:${batchId}:${index}`),
          threadId: set.threadId,
          topic: set.topic,
        }),
      { concurrency: 4, discard: true },
    );
  });

  const sweepLocked = Effect.fn("ThreadTopicService.sweepLocked")(function* () {
    yield* dispatchSets((yield* readView()).dissolve);
  });

  const sweep = Effect.fn("ThreadTopicService.sweep")(function* () {
    yield* singleWriter.withPermits(1)(sweepLocked());
  });

  const placeableThread = Effect.fn("ThreadTopicService.placeableThread")(function* (
    view: ReadonlyArray<Thread>,
    threadId: ThreadId,
  ) {
    const thread = view.find((candidate) => candidate.id === threadId);

    if (thread === undefined) {
      return yield* new ThreadTopicPlacementError({ reason: "thread-not-found", threadId });
    }

    if (!isPlaceable(thread)) {
      return yield* new ThreadTopicPlacementError({ reason: "thread-not-placeable", threadId });
    }

    return thread;
  });

  const placeLocked = Effect.fn("ThreadTopicService.placeLocked")(function* (
    threadIds: ReadonlyArray<ThreadId>,
    topic: ThreadTopic,
  ) {
    const batchId = yield* randomUuidV4;

    yield* Effect.forEach(
      threadIds,
      (threadId, index) =>
        threads.dispatch({
          type: "thread.topic.set",
          commandId: CommandId.make(`thread-topic-place:${batchId}:${index}`),
          threadId,
          topic,
          manual: true,
        }),
      { discard: true },
    );
    yield* sweepLocked();
  });

  const ask = Effect.fn("ThreadTopicService.ask")(function* (input: {
    readonly model: ModelSelection;
    readonly topics: ReadonlyArray<KnownTopic>;
    readonly threads: ReadonlyArray<{
      readonly id: ThreadId;
      readonly title: string;
      readonly excerpt?: string | undefined;
    }>;
  }) {
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "wino-topics-" });

        return yield* textGeneration.generateThreadTopics({
          cwd,
          modelSelection: input.model,
          topics: input.topics.map(({ topic }) => ({
            id: topic.id,
            name: topic.name,
            summary: topic.summary,
          })),
          threads: input.threads,
        });
      }),
    ).pipe(warnUnlessInterrupted("Thread topic grouping failed", null));
  });

  const commit = Effect.fn("ThreadTopicService.commit")(function* (input: {
    readonly reply: TextGeneration.ThreadTopicGroupingResult;
    readonly model: ModelSelection;
    readonly topics: ReadonlyArray<KnownTopic>;
    readonly threadIds: ReadonlyArray<ThreadId>;
    readonly focus: ThreadId | undefined;
  }) {
    const idPrefix = `topic:${yield* randomUuidV4}`;

    yield* singleWriter.withPermits(1)(
      Effect.gen(function* () {
        const { view, dissolve, modelOf } = yield* readState();
        const byId = new Map(view.map((thread) => [thread.id, thread]));
        const offered = new Set(input.topics.map(({ topic }) => topic.id));
        const live = topicsOnModel(view, modelOf, input.model);
        const asked = new Set<string>(input.threadIds);

        const plan = planTopicSets({
          reply: input.reply,
          topics: new Map(
            live
              .filter(({ topic }) => offered.has(topic.id))
              .map((known) => [known.topic.id, known]),
          ),
          carried: new Map(
            live.flatMap((known) =>
              known.members.filter(({ id }) => asked.has(id)).map(({ id }) => [id, known] as const),
            ),
          ),
          threadIds: input.threadIds.filter((threadId) => {
            const thread = byId.get(threadId);

            return (
              thread !== undefined &&
              isUngroupedCandidate(thread) &&
              Equal.equals(modelOf(thread), input.model)
            );
          }),
          idPrefix,
          focus: input.focus,
        });

        yield* dispatchSets(mergeSets(dissolve, plan));
      }),
    );
  });

  const firstMessageExcerpt = Effect.fn("ThreadTopicService.firstMessageExcerpt")(function* (
    threadId: ThreadId,
  ) {
    const { messages } = yield* threads.getThreadRecords(threadId, ["messages"], {
      messageRoles: ["user"],
    });

    const first = messages
      .filter((message) => !message.streaming)
      .toSorted(
        (left, right) =>
          DateTime.toEpochMillis(left.createdAt) - DateTime.toEpochMillis(right.createdAt),
      )[0];

    return first === undefined ? "" : excerptOf(first.text);
  });

  const recentCutoff = Effect.map(
    Clock.currentTimeMillis,
    (now) => now - Duration.toMillis(RECENT_WINDOW),
  );

  const assignUnlocked = Effect.fn("ThreadTopicService.assignUnlocked")(function* (
    threadId: ThreadId,
  ) {
    const candidate = yield* threads.getThreadShell(threadId);

    if (candidate === null || !isUngroupedCandidate(candidate)) return;

    const { view, modelOf } = yield* readState();
    const cutoff = yield* recentCutoff;
    const model = modelOf(candidate);
    const topics = topicsOnModel(view, modelOf, model).slice(0, MAX_TOPICS_IN_CONTEXT);

    const others = view
      .filter(
        (thread) =>
          thread.id !== threadId &&
          isUngroupedCandidate(thread) &&
          updatedAtMillis(thread) >= cutoff &&
          Equal.equals(modelOf(thread), model),
      )
      .toSorted(newestFirst)
      .slice(0, MAX_THREADS_IN_CONTEXT);

    if (topics.length === 0 && others.length === 0) {
      yield* sweep();

      return;
    }

    const excerpt = yield* firstMessageExcerpt(threadId);

    const offered = [
      ...others.map(({ id, title }) => ({ id, title })),
      { id: threadId, title: candidate.title, excerpt: excerpt === "" ? undefined : excerpt },
    ];

    const reply = yield* ask({ model, topics, threads: offered });

    if (reply === null) return yield* sweep();

    yield* commit({
      reply,
      model,
      topics,
      threadIds: offered.map(({ id }) => id),
      focus: threadId,
    });
  });

  const assign: ThreadTopicService["Service"]["assign"] = Effect.fn("ThreadTopicService.assign")(
    function* (input) {
      yield* Effect.annotateCurrentSpan({ threadId: input.threadId });
      yield* assignUnlocked(input.threadId).pipe(
        warnUnlessInterrupted("Thread topic assignment failed", undefined, {
          threadId: input.threadId,
        }),
      );
    },
  );

  const rename: ThreadTopicService["Service"]["rename"] = Effect.fn("ThreadTopicService.rename")(
    function* (input) {
      yield* singleWriter.withPermits(1)(
        Effect.gen(function* () {
          const members = topicCarriers((yield* readView()).view).get(input.topicId) ?? [];

          yield* dispatchSets(
            members.flatMap((member) =>
              member.topic == null
                ? []
                : [
                    {
                      threadId: member.id,
                      topic: { ...member.topic, name: input.name, renamed: true },
                    },
                  ],
            ),
          );
        }),
      );
    },
  );

  const removeThread: ThreadTopicService["Service"]["removeThread"] = Effect.fn(
    "ThreadTopicService.removeThread",
  )(function* (input) {
    yield* singleWriter.withPermits(1)(
      Effect.gen(function* () {
        const commandId = CommandId.make(`thread-topic-exclude:${yield* randomUuidV4}`);
        yield* threads.dispatch({
          type: "thread.topic.exclude",
          commandId,
          threadId: input.threadId,
        });
        yield* sweepLocked();
      }),
    );
  });

  const create: ThreadTopicService["Service"]["create"] = Effect.fn("ThreadTopicService.create")(
    function* (input) {
      const [dragged, target] = input.threadIds;

      if (dragged === target) {
        return yield* new ThreadTopicPlacementError({ reason: "same-thread", threadId: dragged });
      }

      yield* singleWriter.withPermits(1)(
        Effect.gen(function* () {
          const { view } = yield* readView();
          yield* placeableThread(view, dragged);
          yield* placeableThread(view, target);

          const topicId = TopicId.make(`topic:${yield* randomUuidV4}:0`);
          yield* placeLocked(input.threadIds, {
            id: topicId,
            name: input.name,
            summary: "",
            renamed: true,
          });
        }),
      );
    },
  );

  const join: ThreadTopicService["Service"]["join"] = Effect.fn("ThreadTopicService.join")(
    function* (input) {
      yield* singleWriter.withPermits(1)(
        Effect.gen(function* () {
          // Read before the dissolve: a lone carrier left by an archived mate is still a target.
          const snapshot = (yield* threads.getShellSnapshot({ location: "active" })).threads;
          const thread = yield* placeableThread(snapshot, input.threadId);

          const topic = topicCarriers(snapshot)
            .get(input.topicId)
            ?.find((member) => member.id !== thread.id)?.topic;

          if (topic == null) {
            yield* sweepLocked();

            return yield* new ThreadTopicPlacementError({
              reason: "topic-not-found",
              topicId: input.topicId,
            });
          }

          if (thread.topic?.id === topic.id) return;

          yield* placeLocked([thread.id], topic);
        }),
      );
    },
  );

  const markBackfilled = Effect.gen(function* () {
    yield* fileSystem.writeFileString(backfillMarkerPath, DateTime.formatIso(yield* DateTime.now));
  });

  const backfillUnlocked = Effect.fn("ThreadTopicService.backfillUnlocked")(function* () {
    if (yield* fileSystem.exists(backfillMarkerPath)) return;

    const cutoff = yield* recentCutoff;
    const start = yield* readState();

    const queue = start.view
      .filter((thread) => isUngroupedCandidate(thread) && updatedAtMillis(thread) >= cutoff)
      .toSorted(newestFirst)
      .slice(0, BACKFILL_MAX_THREADS);

    const partitions: Array<{ readonly model: ModelSelection; readonly queue: Thread[] }> = [];

    for (const thread of queue) {
      const model = start.modelOf(thread);
      const partition = partitions.find((entry) => Equal.equals(entry.model, model));

      if (partition === undefined) partitions.push({ model, queue: [thread] });
      else partition.queue.push(thread);
    }

    let attempts = 0;
    let replies = 0;

    for (const partition of partitions) {
      for (let first = 0; first < partition.queue.length; first += BACKFILL_CHUNK_SIZE) {
        const { view, modelOf } = yield* readState();
        const byId = new Map(view.map((thread) => [thread.id, thread]));

        const chunk = partition.queue
          .slice(first, first + BACKFILL_CHUNK_SIZE)
          .flatMap(({ id }) => {
            const thread = byId.get(id);

            return thread !== undefined &&
              isUngroupedCandidate(thread) &&
              Equal.equals(modelOf(thread), partition.model)
              ? [{ id, title: thread.title }]
              : [];
          });

        const topics = topicsOnModel(view, modelOf, partition.model).slice(
          0,
          MAX_TOPICS_IN_CONTEXT,
        );

        if (chunk.length < (topics.length > 0 ? 1 : 2)) continue;
        attempts += 1;

        const reply = yield* ask({ model: partition.model, topics, threads: chunk });

        if (reply === null) continue;
        replies += 1;
        yield* commit({
          reply,
          model: partition.model,
          topics,
          threadIds: chunk.map(({ id }) => id),
          focus: undefined,
        });
      }
    }

    yield* sweep();

    if (attempts === 0 || replies > 0) yield* markBackfilled;
  });

  const backfill: ThreadTopicService["Service"]["backfill"] = Effect.fn(
    "ThreadTopicService.backfill",
  )(function* () {
    yield* backfillUnlocked().pipe(
      warnUnlessInterrupted("Thread topic backfill failed", undefined),
    );
  });

  return ThreadTopicService.of({
    assign,
    rename,
    removeThread,
    create,
    join,
    backfill,
  });
});

export const layer = Layer.effect(
  ThreadTopicService,
  Effect.gen(function* () {
    const service = yield* make;
    yield* forkParked(service.backfill());

    return service;
  }),
);
