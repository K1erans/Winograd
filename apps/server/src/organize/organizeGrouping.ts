import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { ORGANIZE_SWEEP_CAP } from "@t3tools/contracts/organize";
import { projectRouteMessage } from "@t3tools/shared/projectRouteMessage";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { JEV_MATCH_THRESHOLD, JEV_MAX_STATEMENTS } from "../project/Jev.ts";

const ORGANIZE_LINK_THRESHOLD = JEV_MATCH_THRESHOLD;
export const ORGANIZE_MIN_GROUP_SIZE = 3;

const DAY_MS = 24 * 60 * 60 * 1000;

export interface LooseChat {
  readonly threadId: ThreadId;
  readonly title: string;
  /** What Jev reads for the chat: see `chatText`. */
  readonly text: string;
  readonly activityAt: number;
}

/** Chats about one topic. Later chats are compared only with the representative. */
export interface Cluster {
  readonly representative: LooseChat;
  /** `members[0]` is the representative. */
  readonly members: ReadonlyArray<ThreadId>;
}

export interface Grouping<E> {
  readonly clusters: ReadonlyArray<Cluster>;
  /** Chats left unplaced because Jev failed: the one it failed on and every later one. */
  readonly unanswered: ReadonlyArray<ThreadId>;
  readonly error: E | undefined;
}

export type AskSameTopic<E, R> = (
  chat: LooseChat,
  reps: ReadonlyArray<LooseChat>,
) => Effect.Effect<ReadonlyMap<ThreadId, number>, E, R>;

/** What Jev reads for a chat: its title and first message, or null when there is nothing to read. */
export const chatText = (title: string, firstMessage: string | null) =>
  projectRouteMessage(firstMessage === null ? title : `${title}\n\n${firstMessage}`);

/** Chats active within the lookback window, newest first, at most `cap` of them. */
export const sweepScope = (
  chats: ReadonlyArray<LooseChat>,
  options: { readonly nowMs: number; readonly lookbackDays: number; readonly cap?: number },
) => {
  const since = options.nowMs - options.lookbackDays * DAY_MS;
  const cap = options.cap ?? ORGANIZE_SWEEP_CAP;

  const recent = chats
    .filter((chat) => chat.activityAt >= since)
    .toSorted((a, b) => b.activityAt - a.activityAt);

  return { inScope: recent.slice(0, cap), leftOut: Math.max(0, recent.length - cap) };
};

const SameTopicInput = Schema.Struct({
  chats: Schema.Record(
    Schema.String,
    Schema.Struct({ title: Schema.String, message: Schema.String }),
  ),
});

const CHAT_KEY = "c";

/** Same-topic request for one chat against up to JEV_MAX_STATEMENTS representatives. */
export const sameTopicRequest = (chat: LooseChat, reps: ReadonlyArray<LooseChat>) => {
  const keyed = reps.map((rep, index) => ({ key: `r${index}`, rep }));

  return {
    input: SameTopicInput,
    value: {
      chats: Object.fromEntries([
        [CHAT_KEY, { title: chat.title, message: chat.text }],
        ...keyed.map(({ key, rep }) => [key, { title: rep.title, message: rep.text }] as const),
      ]),
    },
    statements: keyed.map(({ key }) => ({
      key,
      instructions: `The chats in \`chats.${CHAT_KEY}\` and \`chats.${key}\` are about the same topic.`,
    })),
    repByKey: new Map(keyed.map(({ key, rep }) => [key, rep.threadId])),
  };
};

const batchesOf = <A>(items: ReadonlyArray<A>, size: number) =>
  Array.from({ length: Math.ceil(items.length / size) }, (_, index) =>
    items.slice(index * size, (index + 1) * size),
  );

/**
 * Greedy: each chat in order joins the representative it best matches at or above the
 * threshold, or starts a cluster. Representatives go in calls of at most JEV_MAX_STATEMENTS,
 * one after another. The first error stops the run.
 */
export const groupChats = Effect.fn("organize.groupChats")(function* <E, R>(
  chats: ReadonlyArray<LooseChat>,
  existing: ReadonlyArray<Cluster>,
  ask: AskSameTopic<E, R>,
  options: { readonly maxCallsPerChat?: number } = {},
) {
  const clusters = existing.map((cluster) => ({
    representative: cluster.representative,
    members: [...cluster.members],
  }));

  for (const [index, chat] of chats.entries()) {
    const batches = batchesOf(
      clusters.map((cluster) => cluster.representative),
      JEV_MAX_STATEMENTS,
    ).slice(0, options.maxCallsPerChat);

    let best: { readonly at: number; readonly score: number } | undefined;

    for (const batch of batches) {
      const answered = yield* Effect.result(ask(chat, batch));

      if (Result.isFailure(answered)) {
        const stopped: Grouping<E> = {
          clusters,
          unanswered: chats.slice(index).map((unanswered) => unanswered.threadId),
          error: answered.failure,
        };

        return stopped;
      }

      for (const [threadId, score] of answered.success) {
        const at = clusters.findIndex((cluster) => cluster.representative.threadId === threadId);

        const better =
          best === undefined || score > best.score || (score === best.score && at < best.at);

        if (at !== -1 && score >= ORGANIZE_LINK_THRESHOLD && better) best = { at, score };
      }
    }

    if (best === undefined) clusters.push({ representative: chat, members: [chat.threadId] });
    else clusters[best.at]!.members.push(chat.threadId);
  }

  const done: Grouping<E> = { clusters, unanswered: [], error: undefined };

  return done;
});

/** Clusters big enough to propose as a new project. */
export const proposedClusters = (clusters: ReadonlyArray<Cluster>) =>
  clusters.filter((cluster) => cluster.members.length >= ORGANIZE_MIN_GROUP_SIZE);
