import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import {
  isProjectDrag,
  nestTargetRejection,
  PROJECT_DRAG_TYPE,
  projectPathLabel,
  readProjectDrag,
  writeProjectDrag,
  type NestableProject,
} from "./projectNesting.logic";

const local = EnvironmentId.make("local");
const remote = EnvironmentId.make("remote");

interface FakeDataTransfer extends Pick<DataTransfer, "getData" | "setData" | "effectAllowed"> {
  readonly types: ReadonlyArray<string>;
}

function fakeDataTransfer(initial: Record<string, string> = {}): FakeDataTransfer {
  const data = new Map(Object.entries(initial));

  return {
    effectAllowed: "uninitialized",
    get types() {
      return [...data.keys()];
    },
    getData: (format: string) => data.get(format) ?? "",
    setData: (format: string, value: string) => {
      data.set(format, value);
    },
  };
}

describe("project drag payload", () => {
  it("round-trips the dragged project", () => {
    const transfer = fakeDataTransfer();
    const payload = { environmentId: local, projectId: ProjectId.make("co510") };

    writeProjectDrag(transfer, payload);

    expect(transfer.types).toEqual([PROJECT_DRAG_TYPE]);
    expect(PROJECT_DRAG_TYPE).toBe("application/x-t3code-project");
    expect(transfer.effectAllowed).toBe("move");
    expect(isProjectDrag(transfer)).toBe(true);
    expect(readProjectDrag(transfer)).toEqual(payload);
  });

  it.each([
    ["no payload", {}],
    ["files", { Files: "" }],
    ["not JSON", { [PROJECT_DRAG_TYPE]: "co510" }],
    ["a missing project", { [PROJECT_DRAG_TYPE]: JSON.stringify({ environmentId: "local" }) }],
    [
      "a non-string id",
      { [PROJECT_DRAG_TYPE]: JSON.stringify({ environmentId: "local", projectId: 7 }) },
    ],
    ["an array", { [PROJECT_DRAG_TYPE]: "[]" }],
  ])("reads nothing from %s", (_name, data) => {
    expect(readProjectDrag(fakeDataTransfer(data))).toBeNull();
  });

  it("tells a project drag from a file drag by type alone", () => {
    expect(isProjectDrag(fakeDataTransfer({ Files: "" }))).toBe(false);
    expect(isProjectDrag(fakeDataTransfer({ [PROJECT_DRAG_TYPE]: "" }))).toBe(true);
  });
});

describe("nestTargetRejection", () => {
  const project = (
    id: string,
    title: string,
    parentId: string | null,
    overrides: Partial<NestableProject> = {},
  ): NestableProject => ({
    environmentId: local,
    id: ProjectId.make(id),
    title,
    workspaceRoot: `/work/${id}`,
    parentProjectId: parentId === null ? null : ProjectId.make(parentId),
    archivedAt: null,
    ...overrides,
  });

  const college = project("college", "College", null);
  const co510 = project("co510", "CO510", "college");
  const assignment2 = project("assignment-2", "Assignment 2", "co510");
  const co520 = project("co520", "CO520", "college");
  const chats = project("chats", "Chats", null, { isScratch: true });
  const archived = project("old", "Old", null, { archivedAt: "2026-01-01T00:00:00.000Z" });
  const elsewhere = project("remote-college", "College", null, { environmentId: remote });
  const projects = [college, co510, assignment2, co520, chats, archived, elsewhere];

  const rejection = (
    moving: NestableProject,
    target: NestableProject | null,
    overrides: { nestingSupported?: boolean; scratchWorkspaceRoot?: string | null } = {},
  ) =>
    nestTargetRejection({
      project: moving,
      target,
      projects,
      nestingSupported: overrides.nestingSupported ?? true,
      scratchWorkspaceRoot: overrides.scratchWorkspaceRoot ?? null,
    });

  it("accepts a move into a sibling's subtree or to the top level", () => {
    expect(rejection(co520, co510)).toBeNull();
    expect(rejection(co520, assignment2)).toBeNull();
    expect(rejection(assignment2, null)).toBeNull();
    expect(rejection(archived, college)).toBeNull();
  });

  it("rejects a project's own place in the tree", () => {
    expect(rejection(co510, co510)).toBe("self");
    expect(rejection(college, assignment2)).toBe("descendant");
    expect(rejection(co510, project("gone", "Gone", null))).toBe("unknown-parent");
  });

  it("rejects targets outside the project's environment, Chats and archived projects", () => {
    expect(rejection(co520, elsewhere)).toBe("other-environment");
    expect(rejection(co520, chats)).toBe("chats");
    expect(rejection(chats, college)).toBe("chats");
    expect(rejection(chats, null)).toBe("chats");
    expect(
      rejection(co520, project("scratch", "Chats", null), {
        scratchWorkspaceRoot: "/work/scratch",
      }),
    ).toBe("chats");
    expect(rejection(co520, archived)).toBe("archived-target");
  });

  it("rejects every move on an environment without nesting", () => {
    expect(rejection(co520, co510, { nestingSupported: false })).toBe("unsupported");
    expect(rejection(co510, null, { nestingSupported: false })).toBe("unsupported");
  });

  it("names a project by its path in its own environment, and a top-level one by its title", () => {
    expect(projectPathLabel(projects, local, assignment2.id, "Assignment 2")).toBe(
      "College / CO510 / Assignment 2",
    );
    expect(projectPathLabel(projects, local, college.id, "College")).toBe("College");
    expect(projectPathLabel(projects, remote, co510.id, "CO510")).toBe("CO510");
  });
});
