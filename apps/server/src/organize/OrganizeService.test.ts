import { assert, describe, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrganizeGroupId } from "@t3tools/contracts/organize";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";

import {
  BREAD,
  BUSY,
  type Chat,
  CO510,
  finishedTurn,
  GARDEN,
  groupFor,
  KEY,
  organizeWith,
  SEEDED,
  sentTitles,
  summary,
  SWEEP_RUNNING,
  VAULT_KEY,
} from "./testHarness.ts";

describe("OrganizeService", () => {
  it.live(
    "proposes projects and new groups, and asks Jev only about loose chats in the window",
    () =>
      Effect.gen(function* () {
        const harness = yield* organizeWith({ chats: SEEDED });
        const board = yield* harness.sweep;

        assert.deepEqual(summary(board), [
          {
            target: CO510,
            status: "proposed",
            chats: ["CO510 lecture notes", "CO510 essay draft"],
          },
          { target: GARDEN, status: "proposed", chats: ["Tomato blight"] },
          {
            target: "new: Sourdough starter",
            status: "proposed",
            chats: ["Sourdough starter", "Rye loaf ratios", "Oven spring trouble"],
          },
        ]);
        assert.deepInclude(board.sweep!, { state: "done", total: 7, checked: 7, leftOut: 0 });

        const titles = sentTitles(harness.sent);

        for (const hidden of ["Ancient", "Archived", "Subagent", "Delegated", "Garden bed plan"]) {
          assert.isFalse(
            titles.some((title) => title.includes(hidden)),
            `${hidden} reached Jev`,
          );
        }

        assert.isTrue(titles.includes("CO510 lecture notes\n\nweek 3 slides"));
        assert.isTrue(harness.sent.every((request) => Object.keys(request.questions).length <= 24));
        assert.equal(harness.maxInFlight(), 1);

        const paths = harness.sent.flatMap((request) =>
          "projects" in request.state
            ? Object.values(request.state.projects).flatMap((project) => project.path ?? [])
            : [],
        );

        assert.include(paths, "College / CO510");
      }).pipe(Effect.scoped),
  );

  it.live.each([
    { name: "routing is off", routing: { enabled: false, apiKey: KEY }, readiness: "disabled" },
    { name: "there is no key", routing: { enabled: true, apiKey: "" }, readiness: "missingKey" },
    {
      name: "the key is blank",
      routing: { enabled: true, apiKey: "   " },
      readiness: "missingKey",
    },
  ] as const)("starts nothing and sends nothing when $name", ({ routing, readiness }) =>
    Effect.gen(function* () {
      const harness = yield* organizeWith({ chats: SEEDED, routing });

      assert.deepEqual(yield* harness.organize.sweep, { started: false, readiness });
      assert.equal((yield* harness.organize.preview).readiness, readiness);
      assert.lengthOf(harness.sent, 0);
      assert.deepEqual(yield* harness.board, { sweep: null, groups: [] });
    }).pipe(Effect.scoped),
  );

  it.live("stops on a rejected key and keeps what it found", () =>
    Effect.gen(function* () {
      const harness = yield* organizeWith({
        chats: SEEDED,
        failFrom: { call: 2, status: 401 },
      });

      const board = yield* harness.sweep;

      assert.deepInclude(board.sweep!, { state: "stopped", skipped: "keyRejected", checked: 2 });
      assert.deepEqual(summary(board), [
        { target: CO510, status: "proposed", chats: ["CO510 lecture notes", "CO510 essay draft"] },
      ]);
    }).pipe(Effect.scoped),
  );

  it.live("stops when Jev fails partway and proposes only answered chats", () =>
    Effect.gen(function* () {
      // Seven project calls, then the first grouping call answers.
      const harness = yield* organizeWith({
        chats: SEEDED,
        failFrom: { call: 8, status: 500 },
      });

      const board = yield* harness.sweep;

      assert.deepInclude(board.sweep!, { state: "stopped", skipped: "unavailable" });
      assert.deepEqual(
        summary(board).map((group) => group.target),
        [CO510, GARDEN],
      );
    }).pipe(Effect.scoped),
  );

  it.live("looks at the newest 200 chats and says how many it left out", () =>
    Effect.gen(function* () {
      const many = Array.from({ length: 203 }, (_, index): Chat => ({
        id: `many-${index}`,
        title: `Knitting pattern ${String(index).padStart(3, "0")}`,
        topic: "knitting",
        daysAgo: 1 + index / 1000,
      }));

      const harness = yield* organizeWith({ chats: many });

      assert.deepEqual(yield* harness.organize.preview, {
        readiness: "ready",
        lookbackDays: 30,
        chatCount: 200,
        leftOut: 3,
      });

      const board = yield* harness.sweep;

      assert.deepInclude(board.sweep!, { state: "done", total: 200, leftOut: 3 });
      assert.lengthOf(board.groups[0]!.chats, 200);
      assert.isFalse(sentTitles(harness.sent).some((title) => title.endsWith("202")));
    }).pipe(Effect.scoped),
  );

  it.live("edits the board and remembers what the user turned down", () =>
    Effect.gen(function* () {
      const harness = yield* organizeWith({ chats: SEEDED });
      const { organize } = harness;
      const first = yield* harness.sweep;
      const co510 = groupFor(first, CO510);
      const garden = groupFor(first, GARDEN);
      const bread = groupFor(first, "new: Sourdough starter");
      const tomato = ThreadId.make("tomato");

      yield* organize.edit({ type: "moveChat", threadId: tomato, toGroupId: co510.id });
      yield* organize.edit({ type: "moveChat", threadId: tomato, toGroupId: bread.id });
      yield* organize.edit({ type: "rename", groupId: bread.id, name: "Baking" });
      yield* organize.edit({ type: "setParent", groupId: bread.id, parentProjectId: GARDEN });

      const refused = yield* organize
        .edit({ type: "rename", groupId: co510.id, name: "Elsewhere" })
        .pipe(Effect.flip);

      assert.equal(refused.message, "A project group keeps its project's name.");

      const misplaced = yield* organize
        .edit({ type: "setParent", groupId: co510.id, parentProjectId: GARDEN })
        .pipe(Effect.flip);

      assert.equal(misplaced.message, "A project group already has its place.");

      const edited = yield* harness.board;

      assert.deepEqual(summary(edited), [
        { target: CO510, status: "proposed", chats: ["CO510 lecture notes", "CO510 essay draft"] },
        {
          target: "new: Baking",
          status: "proposed",
          chats: ["Sourdough starter", "Rye loaf ratios", "Oven spring trouble", "Tomato blight"],
        },
      ]);
      assert.deepInclude(groupFor(edited, "new: Baking").target, { parentProjectId: GARDEN });
      assert.isFalse(edited.groups.some((group) => group.id === garden.id));

      yield* organize.edit({
        type: "moveChat",
        threadId: ThreadId.make("co510-essay"),
        toGroupId: null,
      });
      yield* organize.edit({ type: "reject", groupId: bread.id });

      const second = yield* harness.sweep;

      // A chat kept out of a new group can still go to a project it matches.
      assert.deepEqual(summary(second), [
        { target: CO510, status: "proposed", chats: ["CO510 lecture notes"] },
        { target: GARDEN, status: "proposed", chats: ["Tomato blight"] },
      ]);

      const gone = yield* organize.edit({ type: "reject", groupId: bread.id }).pipe(Effect.flip);

      assert.equal(gone.message, "This group is no longer on the board.");
    }).pipe(Effect.scoped),
  );

  it.live("keeps the board across a restart", () =>
    Effect.gen(function* () {
      const harness = yield* organizeWith({ chats: SEEDED });
      const before = yield* harness.sweep;
      const restarted = yield* harness.start;

      assert.deepEqual(yield* harness.boardWhere(restarted, () => true), before);
    }).pipe(Effect.scoped),
  );

  it.live("proposes a group once a third chat on one topic finishes its first turn", () =>
    Effect.gen(function* () {
      const harness = yield* organizeWith({
        chats: SEEDED.filter((chat) => chat.topic === "bread" || chat.id === "tax"),
      });

      const { organize } = harness;

      yield* organize.handle(finishedTurn("tax"));
      yield* organize.handle(finishedTurn("bread-1"));
      yield* organize.handle(finishedTurn("bread-2"));
      assert.deepEqual((yield* harness.board).groups, []);

      yield* organize.handle(finishedTurn("bread-3"));

      const board = yield* harness.board;

      assert.deepEqual(summary(board), [
        {
          target: "new: Sourdough starter",
          status: "proposed",
          chats: ["Sourdough starter", "Rye loaf ratios", "Oven spring trouble"],
        },
      ]);
      assert.isTrue(board.groups[0]!.unseen);
      // The first chat had nothing to compare with; each later one made one call.
      assert.lengthOf(harness.sent, 3);
      assert.isTrue(harness.sent.every((request) => Object.keys(request.questions).length <= 24));

      yield* organize.handle(finishedTurn("bread-3"));
      assert.lengthOf(harness.sent, 3);

      yield* organize.edit({ type: "markSeen" });
      assert.isFalse((yield* harness.board).groups[0]!.unseen);
    }).pipe(Effect.scoped),
  );

  it.live("notices nothing while routing is off, or for a chat the user kept out", () =>
    Effect.gen(function* () {
      const off = yield* organizeWith({
        chats: SEEDED.filter((chat) => chat.topic === "bread"),
        routing: { enabled: false, apiKey: KEY },
      });

      for (const id of ["bread-1", "bread-2", "bread-3"])
        yield* off.organize.handle(finishedTurn(id));
      assert.lengthOf(off.sent, 0);
      assert.deepEqual((yield* off.board).groups, []);

      const kept = yield* organizeWith({ chats: SEEDED });
      const board = yield* kept.sweep;
      const requests = kept.sent.length;

      yield* kept.organize.edit({
        type: "reject",
        groupId: groupFor(board, "new: Sourdough starter").id,
      });

      for (const id of ["bread-1", "bread-2", "bread-3", "co510-notes"]) {
        yield* kept.organize.handle(finishedTurn(id));
      }

      assert.equal(kept.sent.length, requests);
    }).pipe(Effect.scoped),
  );

  it.live("marks chats that can't move right now with the reason", () =>
    Effect.gen(function* () {
      const harness = yield* organizeWith({ chats: SEEDED, busy: ["co510-essay"] });
      const board = yield* harness.sweep;

      assert.deepEqual(
        groupFor(board, CO510).chats.map((chat) => chat.note ?? null),
        [null, BUSY],
      );
    }).pipe(Effect.scoped),
  );

  it.live("covers what the lookback setting says on the next sweep", () =>
    Effect.gen(function* () {
      const harness = yield* organizeWith({ chats: SEEDED });

      assert.equal((yield* harness.organize.preview).chatCount, 7);
      yield* harness.settings.updateSettings({ projectRouting: { lookbackDays: 60 } });
      assert.equal((yield* harness.organize.preview).chatCount, 8);

      const board = yield* harness.sweep;

      assert.deepInclude(board.sweep!, { lookbackDays: 60, total: 8 });
      assert.isTrue(sentTitles(harness.sent).includes("Ancient CO510 question"));
    }).pipe(Effect.scoped),
  );

  it.live("measures the window from the last message the user sent, not the last update", () =>
    Effect.gen(function* () {
      // Auto-settle and a server restart touch chats, so these three look updated just now.
      const harness = yield* organizeWith({
        chats: [
          ...SEEDED,
          {
            id: "settled",
            title: "Settled CO510 question",
            topic: "co510",
            daysAgo: 45,
            updatedDaysAgo: 0,
          },
          {
            id: "unsent-old",
            title: "Unsent CO510 draft",
            topic: "co510",
            daysAgo: 45,
            updatedDaysAgo: 0,
            neverSent: true,
          },
          {
            id: "unsent-new",
            title: "Unsent bread idea",
            topic: "bread",
            daysAgo: 10,
            updatedDaysAgo: 0,
            neverSent: true,
          },
        ],
      });

      assert.equal((yield* harness.organize.preview).chatCount, 8);

      const board = yield* harness.sweep;
      const titles = sentTitles(harness.sent);

      assert.deepInclude(board.sweep!, { total: 8 });
      assert.isFalse(titles.some((title) => title.startsWith("Settled")));
      assert.isFalse(titles.some((title) => title.startsWith("Unsent CO510")));
      assert.deepInclude(summary(board), {
        target: BREAD,
        status: "proposed",
        chats: ["Sourdough starter", "Rye loaf ratios", "Oven spring trouble", "Unsent bread idea"],
      });
    }).pipe(Effect.scoped),
  );

  it.live("refuses a move to a group that is gone", () =>
    Effect.gen(function* () {
      const harness = yield* organizeWith({ chats: SEEDED });
      yield* harness.sweep;

      const error = yield* harness.organize
        .edit({
          type: "moveChat",
          threadId: ThreadId.make("tomato"),
          toGroupId: OrganizeGroupId.make("missing"),
        })
        .pipe(Effect.flip);

      assert.equal(error.message, "This group is no longer on the board.");
    }).pipe(Effect.scoped),
  );
});

describe("OrganizeService sweeps and noticing", () => {
  it.live("notices only a loose chat's first finished turn, and reads the key only then", () =>
    Effect.gen(function* () {
      const harness = yield* organizeWith({
        chats: SEEDED,
        routing: { enabled: true, apiKey: VAULT_KEY },
      });

      for (const id of ["in-garden", "archived", "subagent", "delegated"]) {
        yield* harness.organize.handle(finishedTurn(id));
      }

      yield* harness.organize.handle(finishedTurn("co510-notes", 2));
      assert.equal(harness.secretReads(), 0);

      yield* harness.organize.handle(finishedTurn("co510-notes"));
      assert.isAbove(harness.secretReads(), 0);
      assert.lengthOf(harness.sent, 0);
    }).pipe(Effect.scoped),
  );

  it.live.each([
    { name: "routing is turned off", change: { enabled: false }, skipped: "disabled" },
    { name: "the key is removed", change: { apiKey: "" }, skipped: "missingKey" },
  ] as const)("stops when $name mid-sweep and keeps what Jev answered", ({ change, skipped }) =>
    Effect.gen(function* () {
      const harness = yield* organizeWith({ chats: SEEDED });

      harness.hooks.onCall = (call) =>
        call === 1
          ? harness.settings.updateSettings({ projectRouting: change }).pipe(Effect.orDie)
          : Effect.void;

      const board = yield* harness.sweep;

      assert.deepInclude(board.sweep!, { state: "stopped", skipped, checked: 2 });
      assert.lengthOf(harness.sent, 2);
      assert.deepEqual(summary(board), [
        { target: CO510, status: "proposed", chats: ["CO510 lecture notes", "CO510 essay draft"] },
      ]);
    }).pipe(Effect.scoped),
  );

  it.live("keeps the board when a sweep stops before Jev answers anything", () =>
    Effect.gen(function* () {
      const harness = yield* organizeWith({ chats: SEEDED });
      const before = yield* harness.sweep;

      harness.hooks.failFrom = { call: harness.sent.length, status: 401 };

      const after = yield* harness.sweep;

      assert.deepInclude(after.sweep!, { state: "stopped", skipped: "keyRejected", checked: 0 });
      assert.deepEqual(after.groups, before.groups);
    }).pipe(Effect.scoped),
  );

  it.live("refuses edits and accepts while a sweep runs", () =>
    Effect.gen(function* () {
      const harness = yield* organizeWith({ chats: SEEDED });
      const bread = groupFor(yield* harness.sweep, BREAD);
      const gate = yield* Deferred.make<void>();
      harness.hooks.onCall = () => Deferred.await(gate);
      assert.isTrue((yield* harness.organize.sweep).started);

      const renamed = yield* harness.organize
        .edit({ type: "rename", groupId: bread.id, name: "Baking" })
        .pipe(Effect.flip);

      const accepted = yield* harness.organize.accept({ groupIds: [bread.id] }).pipe(Effect.flip);

      assert.deepEqual([renamed.message, accepted.message], [SWEEP_RUNNING, SWEEP_RUNNING]);
      yield* Deferred.succeed(gate, undefined);

      const done = yield* harness.boardWhere(
        harness.organize,
        (next) => next.sweep?.state === "done",
      );

      assert.equal(groupFor(done, BREAD).chats.length, 3);
      assert.deepEqual(harness.created, []);
    }).pipe(Effect.scoped),
  );

  it.live("names a new group within the limit without splitting a character", () =>
    Effect.gen(function* () {
      const long = `a${"🍞".repeat(150)}`;

      const harness = yield* organizeWith({
        chats: [
          { id: "loaf-1", title: long, topic: "bread" },
          { id: "loaf-2", title: "Rye loaf ratios", topic: "bread", daysAgo: 2 },
          { id: "loaf-3", title: "Oven spring trouble", topic: "bread", daysAgo: 3 },
        ],
      });

      const [group] = (yield* harness.sweep).groups;

      assert.deepEqual(group?.target, {
        kind: "new",
        name: `a${"🍞".repeat(99)}`,
        parentProjectId: null,
      });
    }).pipe(Effect.scoped),
  );

  it.live("counts every chat Jev answered when a sweep stops in its first step", () =>
    Effect.gen(function* () {
      // Three chats match projects, the fourth matches none, the fifth call fails.
      const harness = yield* organizeWith({ chats: SEEDED, failFrom: { call: 4, status: 500 } });
      const board = yield* harness.sweep;

      assert.deepInclude(board.sweep!, { state: "stopped", skipped: "unavailable", checked: 4 });
    }).pipe(Effect.scoped),
  );

  it.live("adds a chat that finishes its first turn to a proposed group on its topic", () =>
    Effect.gen(function* () {
      const harness = yield* organizeWith({ chats: SEEDED });
      yield* harness.sweep;
      harness.chats.push({ id: "bread-4", title: "Bread flour types", topic: "bread", daysAgo: 0 });
      const requests = harness.sent.length;

      yield* harness.organize.handle(finishedTurn("bread-4"));

      const bread = groupFor(yield* harness.board, BREAD);

      assert.deepEqual(
        bread.chats.map((chat) => chat.title),
        ["Sourdough starter", "Rye loaf ratios", "Oven spring trouble", "Bread flour types"],
      );
      assert.isTrue(bread.unseen);
      assert.equal(harness.sent.length, requests + 1);
    }).pipe(Effect.scoped),
  );

  it.live("publishes sweep progress without checking every chat on the board again", () =>
    Effect.gen(function* () {
      const harness = yield* organizeWith({ chats: SEEDED });
      const first = yield* harness.sweep;
      const onBoard = first.groups.flatMap((group) => group.chats).length;
      const before = harness.refusalChecks();

      yield* harness.sweep;

      // Once when the board is read, once when the sweep replaces the proposals.
      assert.isAtMost(harness.refusalChecks() - before, 2 * onBoard);
    }).pipe(Effect.scoped),
  );

  it.live("still groups chats the user kept out of a project, just not into that project", () =>
    Effect.gen(function* () {
      const co510Chats: ReadonlyArray<Chat> = [
        ...SEEDED.filter((chat) => chat.id.startsWith("co510-")),
        { id: "co510-quiz", title: "CO510 quiz prep", topic: "co510", daysAgo: 3 },
      ];

      const harness = yield* organizeWith({ chats: co510Chats });
      const first = yield* harness.sweep;

      assert.deepEqual(
        summary(first).map((group) => group.target),
        [CO510],
      );
      yield* harness.organize.edit({ type: "reject", groupId: groupFor(first, CO510).id });
      const requests = harness.sent.length;

      for (const chat of co510Chats) yield* harness.organize.handle(finishedTurn(chat.id));

      const noticed = "new: CO510 lecture notes";
      const allThree = ["CO510 lecture notes", "CO510 essay draft", "CO510 quiz prep"];

      assert.deepEqual(summary(yield* harness.board), [
        { target: noticed, status: "proposed", chats: allThree },
      ]);
      assert.equal(harness.sent.length, requests + 2);

      const swept = summary(yield* harness.sweep);

      assert.deepEqual(
        swept.map((group) => group.target),
        [noticed],
      );
      assert.sameMembers(swept[0]!.chats, allThree);
    }).pipe(Effect.scoped),
  );

  it.live("starts with an empty board when the stored one can't be read", () =>
    Effect.gen(function* () {
      const harness = yield* organizeWith({ chats: SEEDED });
      yield* harness.sweep;
      yield* harness.sql`UPDATE organize_group_chats SET state = 'unknown'`;

      const restarted = yield* harness.start;

      assert.deepEqual(yield* harness.boardWhere(restarted, () => true), {
        sweep: null,
        groups: [],
      });
    }).pipe(Effect.scoped),
  );

  it.live("drops a chat archived while notice is waiting on Jev without flipping unseen", () =>
    Effect.gen(function* () {
      const harness = yield* organizeWith({ chats: SEEDED });
      yield* harness.sweep;
      harness.chats.push({ id: "bread-4", title: "Bread flour types", topic: "bread", daysAgo: 0 });
      harness.hooks.onCall = () =>
        Effect.sync(() => {
          harness.chat("bread-4").archived = true;
        });

      yield* harness.organize.handle(finishedTurn("bread-4"));

      const bread = groupFor(yield* harness.board, BREAD);
      assert.deepEqual(
        bread.chats.map((chat) => chat.title),
        ["Sourdough starter", "Rye loaf ratios", "Oven spring trouble"],
      );
      assert.isFalse(bread.unseen);
    }).pipe(Effect.scoped),
  );

  it.live(
    "rechecks pending cluster members under the lock so archived cluster chats do not trigger a new group",
    () =>
      Effect.gen(function* () {
        const harness = yield* organizeWith({
          chats: [
            { id: "tax-1", title: "Tax return question", topic: "tax", daysAgo: 2 },
            { id: "tax-2", title: "Tax deduction receipt", topic: "tax", daysAgo: 1 },
          ],
        });

        yield* harness.organize.handle(finishedTurn("tax-1"));
        yield* harness.organize.handle(finishedTurn("tax-2"));
        assert.deepEqual((yield* harness.board).groups, []);

        harness.chats.push({
          id: "tax-3",
          title: "Quarterly tax filing",
          topic: "tax",
          daysAgo: 0,
        });
        harness.hooks.onCall = () =>
          Effect.sync(() => {
            harness.chat("tax-1").archived = true;
            harness.chat("tax-2").archived = true;
          });

        yield* harness.organize.handle(finishedTurn("tax-3"));

        assert.deepEqual((yield* harness.board).groups, []);
      }).pipe(Effect.scoped),
  );
});
