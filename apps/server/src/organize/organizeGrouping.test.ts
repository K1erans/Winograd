import { assert, describe, it } from "@effect/vitest";
import { PROJECT_ROUTE_MESSAGE_MAX_LENGTH, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import {
  type AskSameTopic,
  type Cluster,
  chatText,
  groupChats,
  type LooseChat,
  proposedClusters,
  sameTopicRequest,
  sweepScope,
} from "./organizeGrouping.ts";

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 7);

const chat = (name: string, activityAt = NOW): LooseChat => ({
  threadId: ThreadId.make(name),
  title: `Title ${name}`,
  text: `Text ${name}`,
  activityAt,
});

const ids = (chats: ReadonlyArray<LooseChat>) => chats.map((c) => c.threadId);

const memberNames = (clusters: ReadonlyArray<Cluster>) =>
  clusters.map((cluster) => cluster.members.map(String));

/** Answers with the score set for each (chat, representative) pair, and records every call. */
const fakeAsker = (scores: Readonly<Record<string, number>> = {}) => {
  const calls: Array<{ readonly chat: string; readonly reps: ReadonlyArray<string> }> = [];

  const ask: AskSameTopic<never, never> = (asked, reps) =>
    Effect.sync(() => {
      calls.push({ chat: asked.threadId, reps: reps.map((rep) => rep.threadId) });

      return new Map(
        reps.flatMap((rep) => {
          const score = scores[`${asked.threadId}~${rep.threadId}`];

          return score === undefined ? [] : [[rep.threadId, score] as const];
        }),
      );
    });

  return { ask, calls };
};

describe("sweepScope", () => {
  it("keeps chats active within the window, newest first, including one exactly at the edge", () => {
    const edge = chat("edge", NOW - 30 * DAY);
    const older = chat("older", NOW - 30 * DAY - 1);
    const recent = chat("recent", NOW - DAY);
    const newest = chat("newest", NOW);

    const scope = sweepScope([edge, older, recent, newest], { nowMs: NOW, lookbackDays: 30 });

    assert.deepEqual(ids(scope.inScope), ids([newest, recent, edge]));
    assert.equal(scope.leftOut, 0);
  });

  it("keeps the 200 most recent and counts the rest as left out", () => {
    const chats = Array.from({ length: 205 }, (_, index) => chat(`c${index}`, NOW - index * 1000));

    const scope = sweepScope(chats.toReversed(), { nowMs: NOW, lookbackDays: 30 });

    assert.lengthOf(scope.inScope, 200);
    assert.deepEqual(ids(scope.inScope), ids(chats.slice(0, 200)));
    assert.equal(scope.leftOut, 5);
  });

  it("honours a smaller cap", () => {
    const scope = sweepScope([chat("a"), chat("b", NOW - 1), chat("c", NOW - 2)], {
      nowMs: NOW,
      lookbackDays: 1,
      cap: 2,
    });

    assert.deepEqual(ids(scope.inScope), [ThreadId.make("a"), ThreadId.make("b")]);
    assert.equal(scope.leftOut, 1);
  });

  it("is empty for no chats", () => {
    assert.deepEqual(sweepScope([], { nowMs: NOW, lookbackDays: 30 }), { inScope: [], leftOut: 0 });
  });
});

describe("chatText", () => {
  it("reads the title and the first message, or the title alone", () => {
    assert.equal(chatText("Billing", "Fix the totals"), "Billing\n\nFix the totals");
    assert.equal(chatText("  Billing  ", null), "Billing");
  });

  it("is null when there is nothing to read, and cut to the routing limit", () => {
    assert.isNull(chatText("  ", null));
    assert.lengthOf(
      chatText("t", "x".repeat(PROJECT_ROUTE_MESSAGE_MAX_LENGTH)) ?? "",
      PROJECT_ROUTE_MESSAGE_MAX_LENGTH,
    );
  });
});

describe("sameTopicRequest", () => {
  it("puts the chat at `c` and asks one same-topic statement per representative", () => {
    const request = sameTopicRequest(chat("x"), [chat("a"), chat("b")]);
    const keys = request.statements.map((statement) => statement.key);

    assert.lengthOf(keys, 2);
    assert.notInclude(keys, "c");
    assert.deepEqual(request.value.chats["c"], { title: "Title x", message: "Text x" });

    for (const [index, key] of keys.entries()) {
      assert.equal(
        request.statements[index]?.instructions,
        `The chats in \`chats.c\` and \`chats.${key}\` are about the same topic.`,
      );
      assert.equal(request.repByKey.get(key), ThreadId.make(index === 0 ? "a" : "b"));
      assert.equal(request.value.chats[key]?.title, index === 0 ? "Title a" : "Title b");
    }
  });
});

describe("groupChats", () => {
  it.effect("links at exactly the threshold and not just below it", () =>
    Effect.gen(function* () {
      const { ask } = fakeAsker({ "b~a": 0.7, "c~a": 0.69, "c~b": 0.2 });

      const result = yield* groupChats([chat("a"), chat("b"), chat("c")], [], ask);

      assert.deepEqual(memberNames(result.clusters), [["a", "b"], ["c"]]);
      assert.deepEqual(result.unanswered, []);
      assert.isUndefined(result.error);
    }),
  );

  it.effect("joins the best representative, not the first one over the threshold", () =>
    Effect.gen(function* () {
      const { ask } = fakeAsker({ "c~a": 0.75, "c~b": 0.9 });

      const result = yield* groupChats([chat("a"), chat("b"), chat("c")], [], ask);

      assert.deepEqual(memberNames(result.clusters), [["a"], ["b", "c"]]);
      assert.equal(result.clusters[1]?.representative.threadId, ThreadId.make("b"));
    }),
  );

  it.effect("compares a chat only with representatives, never with other members", () =>
    Effect.gen(function* () {
      const { ask, calls } = fakeAsker({ "b~a": 0.9, "c~a": 0.1, "c~b": 0.99 });

      const result = yield* groupChats([chat("a"), chat("b"), chat("c")], [], ask);

      assert.deepEqual(calls, [
        { chat: "b", reps: ["a"] },
        { chat: "c", reps: ["a"] },
      ]);
      assert.deepEqual(memberNames(result.clusters), [["a", "b"], ["c"]]);
    }),
  );

  it.effect("joins existing clusters and starts new ones after them", () =>
    Effect.gen(function* () {
      const existing: Cluster = {
        representative: chat("old"),
        members: [ThreadId.make("old"), ThreadId.make("old-2")],
      };

      const { ask } = fakeAsker({ "x~old": 0.8 });

      const result = yield* groupChats([chat("x"), chat("y")], [existing], ask);

      assert.deepEqual(memberNames(result.clusters), [["old", "old-2", "x"], ["y"]]);
    }),
  );

  const manyClusters = (count: number) =>
    Array.from({ length: count }, (_, index): Cluster => {
      const rep = chat(`r${index}`);

      return { representative: rep, members: [rep.threadId] };
    });

  it.effect("asks about 25 or more representatives in sequential calls of at most 24", () =>
    Effect.gen(function* () {
      const { ask, calls } = fakeAsker({ "x~r30": 0.8, "x~r3": 0.75 });
      let inFlight = 0;
      let maxInFlight = 0;

      const tracked: AskSameTopic<never, never> = (asked, reps) =>
        Effect.sync(() => {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
        }).pipe(
          Effect.andThen(Effect.yieldNow),
          Effect.andThen(ask(asked, reps)),
          Effect.ensuring(Effect.sync(() => (inFlight -= 1))),
        );

      const result = yield* groupChats([chat("x")], manyClusters(50), tracked);

      assert.deepEqual(
        calls.map((call) => call.reps.length),
        [24, 24, 2],
      );
      assert.deepEqual(calls[1]?.reps[0], "r24");
      assert.equal(maxInFlight, 1);
      assert.deepEqual(result.clusters[30]?.members.map(String), ["r30", "x"]);
    }),
  );

  it.effect("asks only the first batch with one call per chat", () =>
    Effect.gen(function* () {
      const { ask, calls } = fakeAsker({ "x~r30": 0.9 });

      const result = yield* groupChats([chat("x")], manyClusters(30), ask, { maxCallsPerChat: 1 });

      assert.deepEqual(
        calls.map((call) => call.reps.length),
        [24],
      );
      assert.lengthOf(result.clusters, 31);
      assert.deepEqual(result.clusters[30]?.members.map(String), ["x"]);
    }),
  );

  it.effect(
    "stops at the first error, keeping the clusters so far and listing every unanswered chat",
    () =>
      Effect.gen(function* () {
        const failOn = ThreadId.make("c");
        const { ask } = fakeAsker({ "b~a": 0.9 });

        const failing: AskSameTopic<string, never> = (asked, reps) =>
          asked.threadId === failOn ? Effect.fail("jev down") : ask(asked, reps);

        const result = yield* groupChats([chat("a"), chat("b"), chat("c"), chat("d")], [], failing);

        assert.deepEqual(memberNames(result.clusters), [["a", "b"]]);
        assert.deepEqual(result.unanswered.map(String), ["c", "d"]);
        assert.equal(result.error, "jev down");
      }),
  );

  it.effect("starts the first cluster without asking anyone", () =>
    Effect.gen(function* () {
      const { ask, calls } = fakeAsker();

      const result = yield* groupChats([chat("a")], [], ask);

      assert.lengthOf(calls, 0);
      assert.deepEqual(memberNames(result.clusters), [["a"]]);
      assert.deepEqual(yield* groupChats([], [], ask), {
        clusters: [],
        unanswered: [],
        error: undefined,
      });
    }),
  );
});

describe("proposedClusters", () => {
  it("keeps clusters of three or more", () => {
    const cluster = (size: number): Cluster => ({
      representative: chat(`s${size}`),
      members: Array.from({ length: size }, (_, index) => ThreadId.make(`s${size}-${index}`)),
    });

    assert.deepEqual(
      proposedClusters([cluster(1), cluster(2), cluster(3), cluster(4)]).map(
        (c) => c.members.length,
      ),
      [3, 4],
    );
  });
});
