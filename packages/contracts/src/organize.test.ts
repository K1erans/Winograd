import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import {
  OrganizeAcceptInput,
  OrganizeAcceptResult,
  OrganizeBoard,
  OrganizeEditInput,
  OrganizeLookbackDays,
  OrganizePreview,
  OrganizeSweepResult,
  OrganizeTarget,
  OrganizeUndoResult,
} from "./organize.ts";

const decodeEdit = Schema.decodeUnknownSync(OrganizeEditInput);
const decodeTarget = Schema.decodeUnknownSync(OrganizeTarget);
const decodeDays = Schema.decodeUnknownSync(OrganizeLookbackDays);
const decodeBoard = Schema.decodeUnknownSync(OrganizeBoard);
const encodeBoard = Schema.encodeSync(OrganizeBoard);
const decodePreview = Schema.decodeUnknownSync(OrganizePreview);
const decodeSweepResult = Schema.decodeUnknownSync(OrganizeSweepResult);
const decodeAcceptInput = Schema.decodeUnknownSync(OrganizeAcceptInput);
const decodeAcceptResult = Schema.decodeSync(OrganizeAcceptResult);
const decodeUndoResult = Schema.decodeSync(OrganizeUndoResult);
const decodeUnknownUndoResult = Schema.decodeUnknownSync(OrganizeUndoResult);

describe("organize edits", () => {
  it.each([
    { type: "moveChat", threadId: "thread-1", toGroupId: "group-1" },
    { type: "moveChat", threadId: "thread-1", toGroupId: null },
    { type: "rename", groupId: "group-1", name: "Garden planning" },
    { type: "setParent", groupId: "group-1", parentProjectId: "project-1" },
    { type: "setParent", groupId: "group-1", parentProjectId: null },
    { type: "reject", groupId: "group-1" },
    { type: "markSeen" },
  ])("decodes a $type edit", (edit) => {
    expect(decodeEdit(edit)).toEqual(edit);
  });

  it("rejects an edit of an unknown type", () => {
    expect(() => decodeEdit({ type: "merge", groupId: "group-1" })).toThrow();
  });
});

describe("new group names", () => {
  const rename = (name: string) => decodeEdit({ type: "rename", groupId: "group-1", name });
  const newTarget = (name: string) => decodeTarget({ kind: "new", name, parentProjectId: null });

  it("accepts 200 characters and rejects 201", () => {
    expect(rename("a".repeat(200))).toMatchObject({ name: "a".repeat(200) });
    expect(newTarget("a".repeat(200))).toMatchObject({ name: "a".repeat(200) });
    expect(() => rename("a".repeat(201))).toThrow();
    expect(() => newTarget("a".repeat(201))).toThrow();
  });

  it("rejects empty and whitespace-only names", () => {
    for (const name of ["", "   "]) {
      expect(() => rename(name)).toThrow();
      expect(() => newTarget(name)).toThrow();
    }
  });

  it("trims a whitespace-padded name", () => {
    expect(rename("  Garden  ")).toMatchObject({ name: "Garden" });
    expect(newTarget("  Garden  ")).toMatchObject({ name: "Garden" });
  });
});

describe("lookback days", () => {
  it.each([1, 30, 365])("accepts %s", (days) => {
    expect(decodeDays(days)).toBe(days);
  });

  it.each([0, 366, 1.5])("rejects %s", (days) => {
    expect(() => decodeDays(days)).toThrow();
  });
});

describe("board", () => {
  const board = {
    sweep: {
      state: "stopped",
      startedAt: "2026-12-06T10:00:00.000Z",
      finishedAt: "2026-12-06T10:01:00.000Z",
      lookbackDays: 30,
      total: 12,
      checked: 7,
      leftOut: 3,
      skipped: "keyRejected",
    },
    groups: [
      {
        id: "group-project",
        target: { kind: "project", projectId: "project-1" },
        status: "proposed",
        acceptedProjectId: null,
        unseen: false,
        chats: [
          { threadId: "thread-1", title: "Fix the fence", state: "proposed" },
          {
            threadId: "thread-2",
            title: "Water the roses",
            state: "proposed",
            note: "The chat is busy.",
          },
        ],
        canUndo: false,
      },
      {
        id: "group-new",
        target: { kind: "new", name: "Garden", parentProjectId: "project-2" },
        status: "accepted",
        acceptedProjectId: "project-3",
        unseen: true,
        chats: [
          { threadId: "thread-3", title: "Garden", state: "moved" },
          { threadId: "thread-4", title: "Seeds", state: "skipped", note: "The chat is busy." },
          { threadId: "thread-5", title: "Soil", state: "returned" },
        ],
        canUndo: true,
      },
    ],
  };

  it("round-trips a board with every target, status and chat state", () => {
    expect(encodeBoard(decodeBoard(board))).toEqual(board);
  });

  it("decodes an empty board before the first sweep", () => {
    expect(decodeBoard({ sweep: null, groups: [] })).toEqual({ sweep: null, groups: [] });
  });

  it("rejects a sweep whose lookback is out of range", () => {
    expect(() => decodeBoard({ ...board, sweep: { ...board.sweep, lookbackDays: 0 } })).toThrow();
  });

  it("rejects an unknown chat state", () => {
    const [group] = board.groups;
    const chats = [{ threadId: "thread-1", title: "Fix", state: "lost" }];
    expect(() => decodeBoard({ sweep: null, groups: [{ ...group, chats }] })).toThrow();
  });
});

describe("requests and results", () => {
  it("decodes a preview and a sweep result", () => {
    const preview = { readiness: "missingKey", lookbackDays: 30, chatCount: 5, leftOut: 0 };
    expect(decodePreview(preview)).toEqual(preview);
    const result = { started: false, readiness: "disabled" };
    expect(decodeSweepResult(result)).toEqual(result);
  });

  it("requires at least one group to accept", () => {
    expect(decodeAcceptInput({ groupIds: ["group-1"] })).toEqual({ groupIds: ["group-1"] });
    expect(() => decodeAcceptInput({ groupIds: [] })).toThrow();
  });

  it("decodes accept and undo results with skipped chats", () => {
    const accepted = {
      results: [
        {
          groupId: "group-1",
          moved: 2,
          skipped: [{ threadId: "thread-3", reason: "The chat is busy." }],
        },
        { groupId: "group-2", moved: 0, skipped: [], error: "A project named Garden exists." },
      ],
    };

    expect(decodeAcceptResult(accepted)).toEqual(accepted);

    const undone = {
      returned: 1,
      skipped: [{ threadId: "thread-2", reason: "Moved since." }],
      notes: [{ threadId: "thread-1", reason: "Its folder was gone." }],
    };

    expect(decodeUndoResult(undone)).toEqual(undone);
    expect(() => decodeUnknownUndoResult({ returned: 0, skipped: [] })).toThrow();
  });
});
