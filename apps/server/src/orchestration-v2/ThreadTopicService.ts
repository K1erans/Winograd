import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import { isAttachmentOnlyBootstrapPrompt } from "@t3tools/shared/composerContextReferences";
import {
  CommandId,
  isDelegatedAppThread,
  isListedThreadLineage,
  type OrchestrationV2ThreadShell,
  TOPIC_NAME_MAX_LENGTH,
  TOPIC_SUMMARY_MAX_LENGTH,
  type ThreadId,
  type ThreadTopic,
  type ThreadTopicRemoveThreadInput,
  type ThreadTopicRenameInput,
  TopicId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import type * as Orchestrator from "./Orchestrator.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

type ThreadTopicFailure =
  | Orchestrator.OrchestratorV2Error
  | ThreadManagementService.ThreadManagementProviderInstanceDisabledError;

export class ThreadTopicService extends Context.Service<
  ThreadTopicService,
  {
    /** Outbox handler: places one thread after its generated title lands. Never fails the effect. */
    readonly assign: (input: { readonly threadId: ThreadId }) => Effect.Effect<void>;
    /** Renaming a topic no thread carries any more succeeds without doing anything. */
    readonly rename: (input: ThreadTopicRenameInput) => Effect.Effect<void, ThreadTopicFailure>;
    readonly removeThread: (
      input: ThreadTopicRemoveThreadInput,
    ) => Effect.Effect<void, ThreadTopicFailure>;
    /** Groups recent threads once per environment; a durable marker makes later calls no-ops. */
    readonly backfill: () => Effect.Effect<void>;
  }
>()("wino/orchestration-v2/ThreadTopicService") {}

const BACKFILL_MARKER = "thread-topics-backfill";
const RECENT_WINDOW = Duration.days(30);
const MAX_TOPICS_IN_CONTEXT = 30;
const MAX_THREADS_IN_CONTEXT = 30;
const MAX_EXCERPT_LENGTH = 280;
const BACKFILL_MAX_THREADS = 200;
const BACKFILL_CHUNK_SIZE = 50;

type Thread = OrchestrationV2ThreadShell;

interface KnownTopic {
  readonly topic: ThreadTopic;
  readonly members: ReadonlyArray<Pick<Thread, "id" | "topic">>;
}

interface TopicSet {
  readonly threadId: ThreadId;
  readonly topic: ThreadTopic | null;
}

interface GroupingReply {
  readonly groups: ReadonlyArray<{
    readonly topicId: string | null;
    readonly name: string;
    readonly summary: string;
    readonly threadIds: ReadonlyArray<string>;
  }>;
}

/** Ineligible threads are never sent to the model and never join a topic. */
const isEligible = (thread: Thread) =>
  isListedThreadLineage(thread.lineage) &&
  !isDelegatedAppThread(thread) &&
  thread.scheduledTaskId == null &&
  thread.archivedAt === null &&
  thread.deletedAt === null &&
  thread.settledOverride !== "settled" &&
  thread.topicExcludedAt == null;

const isUngroupedCandidate = (thread: Thread) => isEligible(thread) && thread.topic == null;

const updatedAtMillis = (thread: Thread) => DateTime.toEpochMillis(thread.updatedAt);

const newestFirst = (left: Thread, right: Thread) => updatedAtMillis(right) - updatedAtMillis(left);

/** Settled members still count; archived and deleted ones do not. */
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

/** Topics with two live members, the one with the newest member first. */
const liveTopics = (threads: ReadonlyArray<Thread>): ReadonlyArray<KnownTopic> =>
  [...topicCarriers(threads).values()].flatMap((members) => {
    const topic = members[0]?.topic;

    return topic == null || members.length < 2 ? [] : [{ topic, members }];
  });

/** A topic with fewer than two live members dissolves, on every thread still carrying it. */
const dissolveSets = (threads: ReadonlyArray<Thread>): ReadonlyArray<TopicSet> =>
  [...topicCarriers(threads).values()].flatMap((members) =>
    members.length < 2 ? members.map((member) => ({ threadId: member.id, topic: null })) : [],
  );

const sameTopic = (left: ThreadTopic | null | undefined, right: ThreadTopic) =>
  left != null &&
  left.id === right.id &&
  left.name === right.name &&
  left.summary === right.summary &&
  (left.renamed === true) === (right.renamed === true);

/** The contract schemas count UTF-16 units, so cut there without splitting a surrogate pair. */
const clamp = (text: string, maxLength: number) => {
  let clamped = "";

  for (const char of text.trim()) {
    if (clamped.length + char.length > maxLength) break;
    clamped += char;
  }

  return clamped.trim();
};

/** The threads as they will be once the sets are written, so a sweep needs no second read. */
const withSets = (threads: ReadonlyArray<Thread>, sets: ReadonlyArray<TopicSet>) => {
  const topics = new Map(sets.map((set) => [set.threadId, set.topic]));

  return threads.map((thread) =>
    topics.has(thread.id) ? { ...thread, topic: topics.get(thread.id) } : thread,
  );
};

/**
 * Turns a model reply into the topic copies to write. A thread is placed once, a new topic needs
 * two threads and a join one, and a renamed topic keeps its name. With a focus thread, only the
 * group that places it applies.
 */
function planTopicSets(input: {
  readonly reply: GroupingReply;
  readonly topics: ReadonlyMap<string, KnownTopic>;
  readonly threadIds: ReadonlyArray<ThreadId>;
  /** Names the new topics of this reply, so the plan stays pure. */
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
    const known = group.topicId === null ? undefined : input.topics.get(group.topicId);

    if (name === "" || (group.topicId !== null && known === undefined)) return;

    const added = [...new Set(group.threadIds)].flatMap((id) => {
      const threadId = candidates.get(id);

      return threadId === undefined || placed.has(id) ? [] : [threadId];
    });

    if (added.length < (known === undefined ? 2 : 1)) return;

    if (input.focus !== undefined && !added.includes(input.focus)) return;

    const summary = clamp(group.summary, TOPIC_SUMMARY_MAX_LENGTH);

    const topic: ThreadTopic =
      known === undefined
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
  const sql = yield* SqlClient.SqlClient;
  const singleWriter = yield* Semaphore.make(1);

  const readThreads = threads
    .getShellSnapshot({ location: "active" })
    .pipe(Effect.map((snapshot) => snapshot.threads));

  const dispatchSets = Effect.fn("ThreadTopicService.dispatchSets")(function* (
    sets: ReadonlyArray<TopicSet>,
  ) {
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

  const sweep = Effect.fn("ThreadTopicService.sweep")(function* () {
    yield* singleWriter.withPermits(1)(dispatchSets(dissolveSets(yield* readThreads)));
  });

  const sweepLocked = Effect.fn("ThreadTopicService.sweepLocked")(function* () {
    yield* dispatchSets(dissolveSets(yield* readThreads));
  });

  /** The model call, made without the write lock. A failed or unavailable call returns null. */
  const ask = Effect.fn("ThreadTopicService.ask")(function* (input: {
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
        const settings = yield* serverSettings.getSettings;

        return yield* textGeneration.generateThreadTopics({
          cwd,
          modelSelection: settings.textGenerationModelSelection,
          topics: input.topics.map(({ topic }) => ({
            id: topic.id,
            name: topic.name,
            summary: topic.summary,
          })),
          threads: input.threads,
        });
      }),
    ).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("Thread topic grouping failed", { cause }).pipe(Effect.as(null)),
      ),
    );
  });

  /** Plans a reply against the state at write time, so edits made during the call still win. */
  const commit = Effect.fn("ThreadTopicService.commit")(function* (input: {
    readonly reply: GroupingReply;
    readonly topics: ReadonlyArray<KnownTopic>;
    readonly threadIds: ReadonlyArray<ThreadId>;
    readonly focus: ThreadId | undefined;
  }) {
    const idPrefix = `topic:${yield* randomUuidV4}`;

    yield* singleWriter.withPermits(1)(
      Effect.gen(function* () {
        const fresh = yield* readThreads;
        const byId = new Map(fresh.map((thread) => [thread.id, thread]));
        const offered = new Set(input.topics.map(({ topic }) => topic.id));

        const sets = planTopicSets({
          reply: input.reply,
          topics: new Map(
            liveTopics(fresh)
              .filter(({ topic }) => offered.has(topic.id))
              .map((known) => [known.topic.id, known]),
          ),
          threadIds: input.threadIds.filter((threadId) => {
            const thread = byId.get(threadId);

            return thread !== undefined && isUngroupedCandidate(thread);
          }),
          idPrefix,
          focus: input.focus,
        });

        yield* dispatchSets(sets);
        yield* dispatchSets(dissolveSets(withSets(fresh, sets)));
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

    const all = yield* readThreads;
    const cutoff = yield* recentCutoff;
    const topics = liveTopics(all).slice(0, MAX_TOPICS_IN_CONTEXT);

    const others = all
      .filter(
        (thread) =>
          thread.id !== threadId &&
          isUngroupedCandidate(thread) &&
          updatedAtMillis(thread) >= cutoff,
      )
      .toSorted(newestFirst)
      .slice(0, MAX_THREADS_IN_CONTEXT);

    // Nothing to join and no one to form a topic with.
    if (topics.length === 0 && others.length === 0) {
      yield* sweep();

      return;
    }

    const excerpt = yield* firstMessageExcerpt(threadId);

    const offered = [
      ...others.map(({ id, title }) => ({ id, title })),
      { id: threadId, title: candidate.title, excerpt: excerpt === "" ? undefined : excerpt },
    ];

    const reply = yield* ask({ topics, threads: offered });

    if (reply === null) return yield* sweep();

    yield* commit({
      reply,
      topics,
      threadIds: offered.map(({ id }) => id),
      focus: threadId,
    });
  });

  const assign: ThreadTopicService["Service"]["assign"] = Effect.fn("ThreadTopicService.assign")(
    function* (input) {
      yield* Effect.annotateCurrentSpan({ threadId: input.threadId });
      yield* assignUnlocked(input.threadId).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("Thread topic assignment failed", {
                threadId: input.threadId,
                cause,
              }),
        ),
      );
    },
  );

  const rename: ThreadTopicService["Service"]["rename"] = Effect.fn("ThreadTopicService.rename")(
    function* (input) {
      yield* singleWriter.withPermits(1)(
        Effect.gen(function* () {
          const members = topicCarriers(yield* readThreads).get(input.topicId) ?? [];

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

  const markBackfilled = Effect.gen(function* () {
    const completedAt = DateTime.formatIso(yield* DateTime.now);

    yield* sql`
      INSERT INTO run_once_markers (name, completed_at)
      VALUES (${BACKFILL_MARKER}, ${completedAt})
      ON CONFLICT(name) DO NOTHING
    `;
  });

  const backfillUnlocked = Effect.fn("ThreadTopicService.backfillUnlocked")(function* () {
    const done = yield* sql`SELECT 1 FROM run_once_markers WHERE name = ${BACKFILL_MARKER}`;

    if (done.length > 0) return;

    const cutoff = yield* recentCutoff;

    const queue = (yield* readThreads)
      .filter((thread) => isUngroupedCandidate(thread) && updatedAtMillis(thread) >= cutoff)
      .toSorted(newestFirst)
      .slice(0, BACKFILL_MAX_THREADS);

    let attempts = 0;
    let replies = 0;

    for (let start = 0; start < queue.length; start += BACKFILL_CHUNK_SIZE) {
      // Read again so each chunk sees the topics the earlier ones formed.
      const current = yield* readThreads;
      const byId = new Map(current.map((thread) => [thread.id, thread]));

      const chunk = queue.slice(start, start + BACKFILL_CHUNK_SIZE).flatMap(({ id }) => {
        const thread = byId.get(id);

        return thread !== undefined && isUngroupedCandidate(thread)
          ? [{ id, title: thread.title }]
          : [];
      });

      const topics = liveTopics(current).slice(0, MAX_TOPICS_IN_CONTEXT);

      if (chunk.length < (topics.length > 0 ? 1 : 2)) continue;
      attempts += 1;

      const reply = yield* ask({ topics, threads: chunk });

      if (reply === null) continue;
      replies += 1;
      yield* commit({
        reply,
        topics,
        threadIds: chunk.map(({ id }) => id),
        focus: undefined,
      });
    }

    if (attempts === 0 || replies > 0) yield* markBackfilled;

    yield* sweep();
  });

  const backfill: ThreadTopicService["Service"]["backfill"] = Effect.fn(
    "ThreadTopicService.backfill",
  )(function* () {
    yield* backfillUnlocked().pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("Thread topic backfill failed", { cause }),
      ),
    );
  });

  return ThreadTopicService.of({ assign, rename, removeThread, backfill });
});

export const layer = Layer.effect(
  ThreadTopicService,
  Effect.gen(function* () {
    const service = yield* make;
    yield* forkParked(service.backfill());

    return service;
  }),
);
