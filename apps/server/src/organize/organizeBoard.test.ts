import { assert, describe, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { OrganizeGroupId } from "@t3tools/contracts/organize";
import type { DeepPartial } from "@t3tools/shared/Struct";
import * as DateTime from "effect/DateTime";

import {
  EMPTY_STATE,
  keptBySweep,
  type OrganizeGroupRecord,
  proposedMember,
  splitClusters,
  topicsToCompare,
} from "./organizeBoard.ts";
import type { Cluster } from "./organizeGrouping.ts";

const PROJECT = ProjectId.make("project");
const CHAT = ThreadId.make("chat");

const group = (
  id: string,
  status: OrganizeGroupRecord["status"],
  state: "proposed" | "moved",
): OrganizeGroupRecord => ({
  id: OrganizeGroupId.make(id),
  target: { kind: "new", name: id, parentProjectId: null },
  status,
  acceptedProjectId: PROJECT,
  unseen: false,
  members: [{ ...proposedMember(CHAT), state }],
});

const inProject: DeepPartial<OrchestrationV2ThreadShell> = {
  projectId: PROJECT,
  worktreePath: null,
  archivedAt: null,
  deletedAt: null,
};

const shells = (inPlace: boolean) =>
  new Map<ThreadId, OrchestrationV2ThreadShell>(
    // SAFETY: only the fields `isInPlace` reads.
    inPlace ? [[CHAT, inProject as OrchestrationV2ThreadShell]] : [],
  );

describe("keptBySweep", () => {
  it("keeps what holds moved chats: an unfinished accept, and an accepted group it can undo", () => {
    const groups = [
      group("plain", "proposed", "proposed"),
      group("unfinished", "proposed", "moved"),
      group("accepted", "accepted", "moved"),
    ];

    assert.deepEqual(
      keptBySweep(groups, shells(true)).map((kept) => kept.id),
      ["unfinished", "accepted"],
    );
    assert.deepEqual(
      keptBySweep(groups, shells(false)).map((kept) => kept.id),
      ["unfinished"],
    );
  });
});

describe("topicsToCompare", () => {
  const DAY_MS = 24 * 60 * 60 * 1000;
  const now = Date.UTC(2026, 11, 7);

  const looseChat = (id: string, sentDaysAgo: number) => {
    const threadId = ThreadId.make(id);

    const shell: DeepPartial<OrchestrationV2ThreadShell> = {
      id: threadId,
      projectId: PROJECT,
      title: id,
      lineage: { relationshipToParent: null },
      archivedAt: null,
      deletedAt: null,
      createdAt: DateTime.makeUnsafe(now - 60 * DAY_MS),
      latestUserMessageAt: DateTime.makeUnsafe(now - sentDaysAgo * DAY_MS),
      // Auto-settle and restarts stamp every chat.
      updatedAt: DateTime.makeUnsafe(now),
    };

    const cluster: Cluster = {
      representative: { threadId, title: id, text: id, activityAt: 0 },
      members: [threadId],
    };

    // SAFETY: only the fields `isLoose` and the ordering read.
    return { shell: shell as OrchestrationV2ThreadShell, cluster };
  };

  it("puts the topic the user wrote in most recently first", () => {
    const older = looseChat("older", 40);
    const newer = looseChat("newer", 5);

    const topics = topicsToCompare(
      { ...EMPTY_STATE, clusters: [older.cluster, newer.cluster] },
      {
        shells: new Map([
          [older.shell.id, older.shell],
          [newer.shell.id, newer.shell],
        ]),
        firstMessages: new Map(),
        chatsProjectId: PROJECT,
      },
    );

    assert.deepEqual(
      topics.map((topic) => topic.representative.threadId),
      ["newer", "older"],
    );
  });
});

describe("splitClusters", () => {
  it("drops clusters whose representative was excluded even when three other members remain", () => {
    const rep = ThreadId.make("rep");
    const m1 = ThreadId.make("m1");
    const m2 = ThreadId.make("m2");
    const m3 = ThreadId.make("m3");

    const cluster: Cluster = {
      representative: { threadId: rep, title: "Excluded rep", text: "Excluded rep", activityAt: 1 },
      members: [rep, m1, m2, m3],
    };

    const { ready, pending } = splitClusters([cluster], [rep]);
    assert.deepEqual(ready, []);
    assert.deepEqual(pending, []);
  });
});
