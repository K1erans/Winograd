import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  OrganizeGroupId,
  type OrganizeBoard,
  type OrganizeChat,
  type OrganizeGroup,
  type OrganizePreview,
  type OrganizeSweepStatus,
} from "@t3tools/contracts/organize";
import { describe, expect, it } from "vite-plus/test";

import {
  acceptInterrupted,
  acceptOutcomes,
  groupLabel,
  moveTargets,
  organizeBlocker,
  organizeEntry,
  organizeEnvironmentChoice,
  organizePhase,
  organizeSearchFromUrl,
  organizeSections,
  orphanOutcomes,
  parentOptions,
  sweepReport,
  undoOutcome,
  type OrganizeProject,
} from "./organizePage.logic";

const environmentId = EnvironmentId.make("env-1");

const chat = (id: string, title: string, note?: string) =>
  note === undefined
    ? { threadId: ThreadId.make(id), title, state: "proposed" as const }
    : { threadId: ThreadId.make(id), title, state: "proposed" as const, note };

const projectGroup = (
  id: string,
  projectId: string,
  chats: ReadonlyArray<OrganizeChat> = [chat(`${id}-c`, "A chat")],
) =>
  ({
    id: OrganizeGroupId.make(id),
    target: { kind: "project", projectId: ProjectId.make(projectId) },
    status: "proposed",
    acceptedProjectId: null,
    unseen: false,
    chats,
    canUndo: false,
  }) satisfies OrganizeGroup;

const newGroup = (
  id: string,
  name: string,
  chats: ReadonlyArray<OrganizeChat> = [chat(`${id}-c`, "A chat")],
) =>
  ({
    id: OrganizeGroupId.make(id),
    target: { kind: "new", name, parentProjectId: null },
    status: "proposed",
    acceptedProjectId: null,
    unseen: false,
    chats,
    canUndo: false,
  }) satisfies OrganizeGroup;

const accepted = (group: OrganizeGroup, canUndo: boolean, acceptedProjectId: string) =>
  ({
    ...group,
    status: "accepted",
    acceptedProjectId: ProjectId.make(acceptedProjectId),
    canUndo,
  }) satisfies OrganizeGroup;

const sweep = (
  state: OrganizeSweepStatus["state"],
  extra: Partial<OrganizeSweepStatus> = {},
): OrganizeSweepStatus => ({
  state,
  startedAt: "2026-12-07T10:00:00.000Z",
  finishedAt: state === "running" ? null : "2026-12-07T10:01:00.000Z",
  lookbackDays: 30,
  total: 12,
  checked: 12,
  leftOut: 0,
  ...extra,
});

const preview = (readiness: OrganizePreview["readiness"] = "ready"): OrganizePreview => ({
  readiness,
  lookbackDays: 30,
  chatCount: 12,
  leftOut: 0,
});

const project = (
  id: string,
  title: string,
  extra: { parentProjectId?: string; archivedAt?: string; env?: string } = {},
): OrganizeProject => ({
  environmentId: EnvironmentId.make(extra.env ?? "env-1"),
  id: ProjectId.make(id),
  title,
  parentProjectId:
    extra.parentProjectId === undefined ? null : ProjectId.make(extra.parentProjectId),
  archivedAt: extra.archivedAt ?? null,
});

const chats: OrganizeProject = { ...project("p-scratch", "Chats"), isScratch: true };

const collegeTree = [
  project("p-college", "College"),
  project("p-co510", "CO510", { parentProjectId: "p-college" }),
  project("p-garden", "Garden"),
  project("p-old", "Old", { archivedAt: "2026-01-01T00:00:00.000Z" }),
  chats,
  project("p-elsewhere", "Elsewhere", { env: "env-2" }),
];

describe("organizeSearchFromUrl", () => {
  it("keeps a trimmed environment id and drops anything else", () => {
    expect(organizeSearchFromUrl({ environment: " env-2 " })).toEqual({ environment: "env-2" });
    expect(organizeSearchFromUrl({ environment: "  " })).toEqual({ environment: undefined });
    expect(organizeSearchFromUrl({ environment: 42 })).toEqual({ environment: undefined });
    expect(organizeSearchFromUrl({})).toEqual({ environment: undefined });
  });
});

describe("organizeEnvironmentChoice", () => {
  const env2 = EnvironmentId.make("env-2");
  const env3 = EnvironmentId.make("env-3");

  it("opens the environment the address names when the app knows it", () => {
    expect(
      organizeEnvironmentChoice({
        requested: "env-2",
        primary: environmentId,
        known: [environmentId, env2],
        supported: [environmentId],
      }),
    ).toBe(env2);
  });

  it("waits on a named environment until the app has listed its environments", () => {
    expect(
      organizeEnvironmentChoice({ requested: "env-2", primary: null, known: null, supported: [] }),
    ).toBe(env2);
  });

  it("falls back to the default for an environment the app does not know", () => {
    expect(
      organizeEnvironmentChoice({
        requested: "bogus",
        primary: environmentId,
        known: [environmentId, env2],
        supported: [environmentId, env2],
      }),
    ).toBe(environmentId);
  });

  it("defaults to the primary when it supports Organize, else the first that does", () => {
    const choose = (primary: EnvironmentId | null, supported: ReadonlyArray<EnvironmentId>) =>
      organizeEnvironmentChoice({
        requested: undefined,
        primary,
        known: [environmentId, env2, env3],
        supported,
      });

    expect(choose(environmentId, [env2, environmentId])).toBe(environmentId);
    expect(choose(environmentId, [env2, env3])).toBe(env2);
    expect(choose(null, [env3])).toBe(env3);
    expect(choose(environmentId, [])).toBe(environmentId);
    expect(choose(null, [])).toBeNull();
  });
});

describe("organizeEntry", () => {
  const env2 = EnvironmentId.make("env-2");
  const env3 = EnvironmentId.make("env-3");

  it("is offered when any environment supports Organize, not only the primary", () => {
    expect(organizeEntry({ filtered: null, primary: environmentId, supported: [env2] })).toEqual({
      environment: undefined,
    });
    expect(organizeEntry({ filtered: null, primary: environmentId, supported: [] })).toBeNull();
  });

  it("names the filtered environment only when the page would not pick it anyway", () => {
    const entry = (filtered: string | null) =>
      organizeEntry({ filtered, primary: environmentId, supported: [environmentId, env2] });

    expect(entry("env-2")).toEqual({ environment: env2 });
    expect(entry("env-1")).toEqual({ environment: undefined });
    expect(entry(null)).toEqual({ environment: undefined });
    expect(entry(env3)).toEqual({ environment: undefined });
  });
});

describe("acceptInterrupted", () => {
  it("is true for a proposed group that already holds a moved chat", () => {
    const moved = { ...chat("t-1", "Soil"), state: "moved" as const };

    expect(acceptInterrupted(newGroup("g-1", "Beds", [moved, chat("t-2", "Seeds")]))).toBe(true);
    expect(acceptInterrupted(newGroup("g-2", "Beds"))).toBe(false);
    expect(acceptInterrupted(accepted(newGroup("g-3", "Beds", [moved]), true, "p-beds"))).toBe(
      false,
    );
  });
});

describe("organizeSections", () => {
  it("lists proposed project groups before new groups, and only accepted groups that can undo as done", () => {
    const board: OrganizeBoard = {
      sweep: null,
      groups: [
        newGroup("g-new", "Garden beds"),
        accepted(projectGroup("g-old", "p-garden"), false, "p-garden"),
        projectGroup("g-project", "p-co510"),
        accepted(newGroup("g-done", "Recipes"), true, "p-recipes"),
      ],
    };

    const sections = organizeSections(board);

    expect(sections.proposed.map((group) => group.id)).toEqual(["g-project", "g-new"]);
    expect(sections.done.map((group) => group.id)).toEqual(["g-done"]);
  });
});

describe("organizePhase", () => {
  it("waits for the board", () => {
    expect(organizePhase(null)).toEqual({ kind: "loading" });
  });

  it("shows progress while a sweep runs, even with groups from before", () => {
    expect(
      organizePhase({
        sweep: sweep("running", { checked: 3, total: 12 }),
        groups: [projectGroup("g", "p-garden")],
      }),
    ).toEqual({ kind: "running", checked: 3, total: 12 });
  });

  it("reviews proposed groups, and introduces a sweep when there are none", () => {
    expect(
      organizePhase({ sweep: sweep("done"), groups: [projectGroup("g", "p-garden")] }),
    ).toEqual({ kind: "review" });
    expect(
      organizePhase({
        sweep: sweep("done"),
        groups: [accepted(projectGroup("g", "p-garden"), true, "p-garden")],
      }),
    ).toEqual({ kind: "intro" });
    expect(organizePhase({ sweep: null, groups: [] })).toEqual({ kind: "intro" });
  });
});

describe("organizeBlocker", () => {
  const empty: OrganizeBoard = { sweep: null, groups: [] };

  it.each(["disabled", "missingKey", "unavailable"] as const)(
    "explains a preview that is %s",
    (readiness) => {
      expect(organizeBlocker(empty, preview(readiness))).toBe(readiness);
    },
  );

  it("explains why the last sweep stopped, until Organize can't ask Jev at all", () => {
    const stopped = { sweep: sweep("stopped", { skipped: "keyRejected" }), groups: [] };

    expect(organizeBlocker(stopped, preview())).toBe("keyRejected");
    expect(organizeBlocker(stopped, null)).toBe("keyRejected");
    expect(organizeBlocker(stopped, preview("disabled"))).toBe("disabled");
  });

  it("has nothing to explain when Jev is ready and the last sweep finished", () => {
    expect(organizeBlocker(empty, preview())).toBeNull();
    expect(organizeBlocker({ sweep: sweep("done"), groups: [] }, preview())).toBeNull();
    expect(organizeBlocker(empty, null)).toBeNull();
  });

  it("says nothing about a stop while a new sweep runs", () => {
    expect(organizeBlocker({ sweep: sweep("running"), groups: [] }, preview("ready"))).toBeNull();
  });
});

describe("sweepReport", () => {
  it("says how far a stopped sweep got and how many chats it left out", () => {
    expect(sweepReport(sweep("stopped", { checked: 4, total: 12, leftOut: 30 }))).toEqual({
      stopped: { checked: 4, total: 12 },
      leftOut: 30,
    });
  });

  it("reports only what a finished sweep left out", () => {
    expect(sweepReport(sweep("done", { leftOut: 8 }))).toEqual({ stopped: null, leftOut: 8 });
    expect(sweepReport(sweep("done"))).toEqual({ stopped: null, leftOut: 0 });
  });

  it("has nothing to report before a sweep or while one runs", () => {
    expect(sweepReport(null)).toBeNull();
    expect(sweepReport(sweep("running", { leftOut: 8 }))).toBeNull();
  });
});

describe("groupLabel", () => {
  const label = (group: OrganizeGroup, projects: ReadonlyArray<OrganizeProject>) =>
    groupLabel(group, projects, environmentId);

  it("names a project group by the project's path and a new group by its name", () => {
    expect(label(projectGroup("g", "p-co510"), collegeTree)).toBe("College / CO510");
    expect(label(projectGroup("g", "p-garden"), collegeTree)).toBe("Garden");
    expect(label(newGroup("g", "Garden beds"), collegeTree)).toBe("Garden beds");
  });

  it("names an accepted new group by the project accept created, once the list has it", () => {
    const created = [...collegeTree, project("p-beds", "Beds", { parentProjectId: "p-garden" })];

    expect(label(accepted(newGroup("g", "Beds"), true, "p-beds"), created)).toBe("Garden / Beds");
    expect(label(accepted(newGroup("g", "Beds"), true, "p-beds"), collegeTree)).toBe("Beds");
  });

  it("reads paths from the board's environment only", () => {
    const shared = [
      ...collegeTree,
      project("p-shared", "Mine"),
      project("p-shared", "Theirs", { env: "env-2", parentProjectId: "p-elsewhere" }),
    ];

    expect(label(projectGroup("g", "p-shared"), shared)).toBe("Mine");
    expect(label(projectGroup("g", "p-elsewhere"), shared)).toBeNull();
  });

  it("has no label for a project the list does not hold", () => {
    expect(label(projectGroup("g", "p-gone"), collegeTree)).toBeNull();
  });
});

describe("parentOptions", () => {
  it("lists this environment's open projects by path, without Chats", () => {
    expect(parentOptions(collegeTree, environmentId)).toEqual([
      { id: ProjectId.make("p-college"), label: "College" },
      { id: ProjectId.make("p-co510"), label: "College / CO510" },
      { id: ProjectId.make("p-garden"), label: "Garden" },
    ]);
  });
});

describe("moveTargets", () => {
  const label = (group: OrganizeGroup) =>
    group.target.kind === "new" ? group.target.name : group.target.projectId;

  it("offers every other proposed group by its label", () => {
    const groups = [projectGroup("g-1", "p-garden"), newGroup("g-2", "Beds"), newGroup("g-3", "X")];

    expect(moveTargets(groups, OrganizeGroupId.make("g-2"), label)).toEqual([
      { id: "g-1", label: "p-garden", firstChat: null },
      { id: "g-3", label: "X", firstChat: null },
    ]);
  });

  it("leaves out a group whose accept was interrupted", () => {
    const interrupted = newGroup("g-2", "Beds", [
      { ...chat("t-1", "Soil"), state: "moved" as const },
    ]);

    const groups = [projectGroup("g-1", "p-garden"), interrupted, newGroup("g-3", "X")];

    expect(moveTargets(groups, OrganizeGroupId.make("g-3"), label)).toEqual([
      { id: "g-1", label: "p-garden", firstChat: null },
    ]);
  });

  it("tells groups with the same label apart by their first chat", () => {
    const groups = [
      newGroup("g-1", "Beds", [chat("t-1", "Soil mix")]),
      newGroup("g-2", "Beds", [chat("t-2", "Seed order")]),
      newGroup("g-3", "Recipes"),
    ];

    expect(moveTargets(groups, OrganizeGroupId.make("g-3"), label)).toEqual([
      { id: "g-1", label: "Beds", firstChat: "Soil mix" },
      { id: "g-2", label: "Beds", firstChat: "Seed order" },
    ]);
  });
});

describe("outcomes", () => {
  const beds = newGroup("g-beds", "Beds", [chat("t-1", "Soil"), chat("t-2", "Seeds", "Busy.")]);
  const garden = projectGroup("g-garden", "p-garden", [chat("t-3", "Weeds")]);

  it("keeps each accepted group's moved count and names its skipped chats", () => {
    const outcomes = acceptOutcomes(
      {
        results: [
          {
            groupId: beds.id,
            moved: 1,
            skipped: [{ threadId: ThreadId.make("t-2"), reason: "Busy." }],
          },
          { groupId: garden.id, moved: 0, skipped: [], error: "Garden is archived." },
        ],
      },
      [beds, garden],
    );

    expect(outcomes).toEqual([
      {
        action: "accept",
        group: beds,
        count: 1,
        skipped: [{ threadId: "t-2", title: "Seeds", reason: "Busy." }],
        notes: [],
        error: null,
      },
      {
        action: "accept",
        group: garden,
        count: 0,
        skipped: [],
        notes: [],
        error: "Garden is archived.",
      },
    ]);
  });

  it("keeps an undo's returned count, with no title for a chat the group no longer lists", () => {
    expect(
      undoOutcome(beds, {
        returned: 1,
        skipped: [{ threadId: ThreadId.make("t-9"), reason: "Moved since Organize put it here." }],
        notes: [],
      }),
    ).toEqual({
      action: "undo",
      group: beds,
      count: 1,
      skipped: [{ threadId: "t-9", title: null, reason: "Moved since Organize put it here." }],
      notes: [],
      error: null,
    });
  });

  it("names the chats an undo returned with a note", () => {
    const folderGone = "Its folder was gone, so it went back to a new Chats folder.";

    expect(
      undoOutcome(beds, {
        returned: 2,
        skipped: [],
        notes: [{ threadId: ThreadId.make("t-1"), reason: folderGone }],
      }).notes,
    ).toEqual([{ threadId: "t-1", title: "Soil", reason: folderGone }]);
  });

  it("finds outcomes whose group has left the board", () => {
    const outcomes = acceptOutcomes(
      {
        results: [
          { groupId: beds.id, moved: 2, skipped: [] },
          { groupId: garden.id, moved: 0, skipped: [] },
        ],
      },
      [beds, garden],
    );

    const board: OrganizeBoard = { sweep: null, groups: [accepted(beds, true, "p-beds")] };

    expect(orphanOutcomes(outcomes, board).map((outcome) => outcome.group.id)).toEqual([
      "g-garden",
    ]);
  });
});
