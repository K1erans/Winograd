import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { ThreadId, TopicId, TrimmedNonEmptyString, TrimmedString } from "./baseSchemas.ts";

export const TOPIC_NAME_MAX_LENGTH = 60;

export const TOPIC_SUMMARY_MAX_LENGTH = 160;

export const TopicName = TrimmedNonEmptyString.check(Schema.isMaxLength(TOPIC_NAME_MAX_LENGTH));

export type TopicName = typeof TopicName.Type;

export const TopicSummary = TrimmedString.check(Schema.isMaxLength(TOPIC_SUMMARY_MAX_LENGTH));

export type TopicSummary = typeof TopicSummary.Type;

export const ThreadTopic = Schema.Struct({
  id: TopicId,
  name: TopicName,
  summary: TopicSummary,
  /** Set once the user renames the topic; later model results keep the name. Absent reads false. */
  renamed: Schema.optional(Schema.Boolean),
});

export type ThreadTopic = typeof ThreadTopic.Type;

/** A topic read back from storage or a peer. Lenient so a later topic rule never fails a whole thread. */
export const StoredThreadTopic = Schema.NullOr(ThreadTopic).pipe(
  Schema.catchDecoding(() => Effect.succeedSome(null)),
);

export const ThreadTopicRenameInput = Schema.Struct({
  topicId: TopicId,
  name: TopicName,
});

export type ThreadTopicRenameInput = typeof ThreadTopicRenameInput.Type;

export const ThreadTopicRemoveThreadInput = Schema.Struct({
  threadId: ThreadId,
});

export type ThreadTopicRemoveThreadInput = typeof ThreadTopicRemoveThreadInput.Type;

export const ThreadTopicCreateInput = Schema.Struct({
  /** The dragged thread first, then the thread it was dropped on. */
  threadIds: Schema.Tuple([ThreadId, ThreadId]),
  name: TopicName,
});

export type ThreadTopicCreateInput = typeof ThreadTopicCreateInput.Type;

export const ThreadTopicJoinInput = Schema.Struct({
  threadId: ThreadId,
  topicId: TopicId,
});

export type ThreadTopicJoinInput = typeof ThreadTopicJoinInput.Type;
