import { assert, describe, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrganizeBoard,
  OrganizeEditInput,
  OrganizeGroupId,
} from "@t3tools/contracts/organize";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";

import * as ThreadWorkspaceService from "../project/ThreadWorkspaceService.ts";
import {
  BREAD,
  CHATS,
  CO510,
  finishedTurn,
  GARDEN,
  groupFor,
  organizeWith,
  projectShell,
  ROOT,
  SEEDED,
  sentTitles,
} from "./testHarness.ts";

type Harness = Effect.Success<ReturnType<typeof organizeWith>>;

/** The accepting fiber interrupts itself, so the interrupt arrives while a step is in flight. */
const selfInterrupt = Effect.withFiber((fiber) => Effect.sync(() => fiber.interruptUnsafe()));

/** Accepts the group and interrupts it inside project creation, or inside its `move`th move. */
const interruptedAccept = Effect.fn("test.interruptedAccept")(function* (
  harness: Harness,
  groupId: OrganizeGroupId,
  at: "create" | number,
) {
  if (at === "create") harness.hooks.onCreate = selfInterrupt;
  else harness.hooks.onMove = (_, move) => (move === at ? selfInterrupt : Effect.void);

  const accepting = yield* Effect.forkChild(harness.organize.accept({ groupIds: [groupId] }));
  const exit = yield* Fiber.await(accepting);
  harness.hooks.onCreate = undefined;
  harness.hooks.onMove = undefined;

  assert.isTrue(Exit.hasInterrupts(exit), "the accept was not interrupted");
});

const FINISH_FIRST = "Finish accepting this group first.";

describe("OrganizeService accept and undo", () => {
  const ids = (board: OrganizeBoard, target: string) =>
    groupFor(board, target).chats.map((chat) => chat.threadId);

  it.live.each([
    { when: "while it creates the project", at: "create" },
    { when: "during its second move", at: 2 },
  ] as const)(
    "finishes an accept interrupted $when, with one project and every move undoable",
    ({ at }) =>
      Effect.gen(function* () {
        const harness = yield* organizeWith({ chats: SEEDED });
        const swept = yield* harness.sweep;
        const bread = groupFor(swept, BREAD);

        yield* interruptedAccept(harness, bread.id, at);

        const restarted = yield* harness.start;

        // The board still offers the group, so the user can accept it again.
        assert.lengthOf(groupFor(yield* harness.boardWhere(restarted, () => true), BREAD).chats, 3);

        assert.deepEqual(yield* restarted.accept({ groupIds: [bread.id] }), {
          results: [{ groupId: bread.id, moved: 3, skipped: [] }],
        });
        assert.deepEqual(harness.created, [ProjectId.make("created-1")]);
        assert.deepEqual(yield* restarted.undo({ groupId: bread.id }), {
          returned: 3,
          skipped: [],
          notes: [],
        });

        for (const threadId of ids(swept, BREAD)) {
          assert.equal(harness.chat(threadId).projectId, CHATS);
        }
      }).pipe(Effect.scoped),
  );

  it.live("skips a chat moved out of Chats while accept runs", () =>
    Effect.gen(function* () {
      const harness = yield* organizeWith({ chats: SEEDED });
      const bread = groupFor(yield* harness.sweep, BREAD);

      harness.hooks.onMove = (_, move) =>
        Effect.sync(() => {
          if (move === 1) harness.chat("bread-2").projectId = GARDEN;
        });

      assert.deepEqual(yield* harness.organize.accept({ groupIds: [bread.id] }), {
        results: [
          {
            groupId: bread.id,
            moved: 2,
            skipped: [
              { threadId: ThreadId.make("bread-2"), reason: "This chat is no longer in Chats." },
            ],
          },
        ],
      });
      assert.equal(harness.chat("bread-2").projectId, GARDEN);
    }).pipe(Effect.scoped),
  );

  it.live("records a chat whose move failed after it moved, so undo returns it", () =>
    Effect.gen(function* () {
      const harness = yield* organizeWith({ chats: SEEDED });
      const bread = groupFor(yield* harness.sweep, BREAD);

      harness.hooks.onMove = (threadId) =>
        threadId === ThreadId.make("bread-2")
          ? Effect.fail(
              new ThreadWorkspaceService.ThreadWorkspaceError({
                reason:
                  "The thread moved, but its scheduled tasks could not be updated. Retry the move.",
              }),
            )
          : Effect.void;

      assert.deepEqual(yield* harness.organize.accept({ groupIds: [bread.id] }), {
        results: [{ groupId: bread.id, moved: 3, skipped: [] }],
      });
      assert.deepEqual(yield* harness.organize.undo({ groupId: bread.id }), {
        returned: 3,
        skipped: [],
        notes: [],
      });
    }).pipe(Effect.scoped),
  );

  it.live("keeps the created project on undo when it holds a sub-project", () =>
    Effect.gen(function* () {
      const harness = yield* organizeWith({ chats: SEEDED });
      const bread = groupFor(yield* harness.sweep, BREAD);
      yield* harness.organize.accept({ groupIds: [bread.id] });
      const [created] = harness.created;
      harness.projects.push(
        projectShell({ id: ProjectId.make("beds"), title: "Beds", parent: created }),
      );

      assert.deepEqual(yield* harness.organize.undo({ groupId: bread.id }), {
        returned: 3,
        skipped: [],
        notes: [],
      });
      assert.deepEqual(harness.archived, []);
    }).pipe(Effect.scoped),
  );

  it.live("says when the destination is gone, and when undo finds a chat archived", () =>
    Effect.gen(function* () {
      const harness = yield* organizeWith({ chats: SEEDED });
      const swept = yield* harness.sweep;
      harness.archiveProject(GARDEN);

      assert.deepEqual(
        groupFor(yield* harness.board, GARDEN).chats.map((chat) => chat.note),
        ["The destination project is unavailable."],
      );

      const co510 = groupFor(swept, CO510);
      yield* harness.organize.accept({ groupIds: [co510.id] });
      harness.chat("co510-notes").archived = true;

      assert.deepEqual(yield* harness.organize.undo({ groupId: co510.id }), {
        returned: 1,
        skipped: [
          { threadId: ThreadId.make("co510-notes"), reason: "This chat is no longer available." },
        ],
        notes: [],
      });
    }).pipe(Effect.scoped),
  );

  it.live(
    "drops an accepted group from the board and from noticing once nothing can be undone",
    () =>
      Effect.gen(function* () {
        const harness = yield* organizeWith({ chats: SEEDED });
        const swept = yield* harness.sweep;
        const co510 = groupFor(swept, CO510);
        const garden = groupFor(swept, GARDEN);

        yield* harness.organize.accept({ groupIds: [co510.id, garden.id] });
        harness.chat("co510-notes").projectId = GARDEN;

        assert.deepEqual(yield* harness.organize.undo({ groupId: co510.id }), {
          returned: 1,
          skipped: [
            { threadId: ThreadId.make("co510-notes"), reason: "Moved since Organize put it here." },
          ],
          notes: [],
        });
        assert.isFalse((yield* harness.board).groups.some((group) => group.id === co510.id));

        // Moved back to Chats by hand, the garden chat can no longer be undone.
        Object.assign(harness.chat("tomato"), { projectId: CHATS, folder: `${ROOT}/chats/tomato` });
        const requests = harness.sent.length;
        yield* harness.organize.handle(finishedTurn("tomato"));

        assert.isFalse((yield* harness.board).groups.some((group) => group.id === garden.id));
        assert.equal(harness.sent.length, requests + 1);
      }).pipe(Effect.scoped),
  );

  it.live("says which chats went back to a new Chats folder because theirs was gone", () =>
    Effect.gen(function* () {
      const harness = yield* organizeWith({ chats: SEEDED });
      const bread = groupFor(yield* harness.sweep, BREAD);
      yield* harness.organize.accept({ groupIds: [bread.id] });
      harness.hooks.missingFolders.add(`${ROOT}/chats/bread-2`);

      assert.deepEqual(yield* harness.organize.undo({ groupId: bread.id }), {
        returned: 3,
        skipped: [],
        notes: [
          {
            threadId: ThreadId.make("bread-2"),
            reason: "Its folder was gone, so it went back to a new Chats folder.",
          },
        ],
      });
      // Nothing is left to undo, so the board can't carry the note any more.
      assert.isFalse((yield* harness.board).groups.some((group) => group.id === bread.id));
    }).pipe(Effect.scoped),
  );

  it.live("holds a group whose accept was interrupted until accept finishes it", () =>
    Effect.gen(function* () {
      const harness = yield* organizeWith({ chats: SEEDED });
      const swept = yield* harness.sweep;
      const bread = groupFor(swept, BREAD);
      const co510 = groupFor(swept, CO510);

      yield* interruptedAccept(harness, bread.id, 1);

      const edits: ReadonlyArray<OrganizeEditInput> = [
        { type: "moveChat", threadId: ThreadId.make("bread-1"), toGroupId: co510.id },
        { type: "moveChat", threadId: ThreadId.make("bread-2"), toGroupId: null },
        { type: "moveChat", threadId: ThreadId.make("tomato"), toGroupId: bread.id },
        { type: "rename", groupId: bread.id, name: "Baking" },
        { type: "setParent", groupId: bread.id, parentProjectId: GARDEN },
        { type: "reject", groupId: bread.id },
      ];

      const refusals = yield* Effect.forEach(edits, (edit) =>
        harness.organize.edit(edit).pipe(
          Effect.flip,
          Effect.map((error) => error.message),
        ),
      );

      assert.deepEqual(
        refusals,
        edits.map(() => FINISH_FIRST),
      );

      const requests = harness.sent.length;
      const again = groupFor(yield* harness.sweep, BREAD);

      // The sweep keeps the group as it was and leaves its chats alone.
      assert.equal(again.id, bread.id);
      assert.deepEqual(
        again.chats.map((chat) => [chat.threadId, chat.state]),
        [
          ["bread-1", "moved"],
          ["bread-2", "proposed"],
          ["bread-3", "proposed"],
        ],
      );
      assert.isFalse(
        sentTitles(harness.sent.slice(requests)).some(
          (title) => title.startsWith("Rye loaf") || title.startsWith("Oven spring"),
        ),
      );

      assert.deepEqual(yield* harness.organize.accept({ groupIds: [bread.id] }), {
        results: [{ groupId: bread.id, moved: 3, skipped: [] }],
      });
      assert.deepEqual(harness.created, [ProjectId.make("created-1")]);
      assert.deepEqual(yield* harness.organize.undo({ groupId: bread.id }), {
        returned: 3,
        skipped: [],
        notes: [],
      });
    }).pipe(Effect.scoped),
  );
});
