import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { familyThreads, projectFamily } from "./projectFamily.logic";

const environmentId = EnvironmentId.make("env-1");
const otherEnvironmentId = EnvironmentId.make("env-2");

const project = (
  id: string,
  title: string,
  parentProjectId: string | null = null,
  archivedAt: string | null = null,
  environment = environmentId,
) => ({
  environmentId: environment,
  id: ProjectId.make(id),
  title,
  parentProjectId: parentProjectId === null ? null : ProjectId.make(parentProjectId),
  archivedAt,
});

const college = project("college", "College");
const co510 = project("co510", "CO510", "college");
const assignment = project("a2", "Assignment 2", "co510");
const co520 = project("co520", "CO520", "college");
const projects = [college, co510, assignment, co520, project("solo", "Solo")];

const thread = (
  id: string,
  projectId: string,
  updatedAt: string,
  archivedAt: string | null = null,
  environment = environmentId,
) => ({
  environmentId: environment,
  id: ThreadId.make(id),
  projectId: ProjectId.make(projectId),
  updatedAt,
  archivedAt,
});

describe("projectFamily", () => {
  it("gives a parent its sub-projects and their paths relative to it", () => {
    const family = projectFamily(projects, environmentId, college.id);

    expect(family.ancestors).toEqual([]);
    expect(family.children.map((child) => child.title)).toEqual(["CO510", "CO520"]);
    expect([...family.subProjectPaths.values()]).toEqual([
      "CO510",
      "CO510 / Assignment 2",
      "CO520",
    ]);
  });

  it("gives a sub-project its ancestors outermost first", () => {
    const family = projectFamily(projects, environmentId, assignment.id);

    expect(family.ancestors.map((ancestor) => ancestor.title)).toEqual(["College", "CO510"]);
    expect(family.subProjectPaths.size).toBe(0);
  });

  it("leaves archived sub-projects and other machines' projects out", () => {
    const family = projectFamily(
      [
        ...projects,
        project("old", "Old", "college", "2026-11-01T00:00:00.000Z"),
        project("college", "College", null, null, otherEnvironmentId),
        project("elsewhere", "Elsewhere", "college", null, otherEnvironmentId),
      ],
      environmentId,
      college.id,
    );

    expect(family.children.map((child) => child.title)).toEqual(["CO510", "CO520"]);
    expect(family.subProjectPaths.has(ProjectId.make("old"))).toBe(false);
    expect(family.subProjectPaths.has(ProjectId.make("elsewhere"))).toBe(false);
  });

  it("finds no family for a project with no parent links", () => {
    const family = projectFamily(projects, environmentId, ProjectId.make("solo"));

    expect(family.ancestors).toEqual([]);
    expect(family.children).toEqual([]);
    expect(family.subProjectPaths.size).toBe(0);
  });
});

describe("familyThreads", () => {
  it("takes the project's and its sub-projects' live threads, newest first", () => {
    const family = projectFamily(projects, environmentId, college.id);

    const threads = familyThreads(
      [
        thread("own", "college", "2026-11-01T00:00:00.000Z"),
        thread("deep", "a2", "2026-11-03T00:00:00.000Z"),
        thread("sibling", "co520", "2026-11-02T00:00:00.000Z"),
        thread("archived", "co510", "2026-11-04T00:00:00.000Z", "2026-11-05T00:00:00.000Z"),
        thread("solo", "solo", "2026-11-06T00:00:00.000Z"),
        thread("remote", "college", "2026-11-07T00:00:00.000Z", null, otherEnvironmentId),
      ],
      [
        {
          environmentId,
          projectId: college.id,
          subProjectPaths: family.subProjectPaths,
          workspaceKey: "local",
        },
      ],
    );

    expect(threads.map((entry) => entry.thread.id)).toEqual(["deep", "sibling", "own"]);
  });

  it("keeps machine and path with each thread when two checkouts reuse ids", () => {
    const local = projectFamily(projects, environmentId, college.id);

    const rows = familyThreads(
      [
        thread("same", "a2", "2026-11-03T00:00:00.000Z"),
        thread("same", "a2", "2026-11-04T00:00:00.000Z", null, otherEnvironmentId),
        thread("unrelated", "co510", "2026-11-05T00:00:00.000Z", null, otherEnvironmentId),
        thread("root", "college", "2026-11-02T00:00:00.000Z"),
      ],
      [
        {
          environmentId,
          projectId: college.id,
          subProjectPaths: local.subProjectPaths,
          workspaceKey: "local",
        },
        {
          environmentId: otherEnvironmentId,
          projectId: college.id,
          subProjectPaths: new Map([[assignment.id, "Other"]]),
          workspaceKey: "remote",
        },
      ],
    );

    expect(rows.map(({ thread, workspaceKey, path }) => [thread.id, workspaceKey, path])).toEqual([
      ["same", "remote", "Other"],
      ["same", "local", "CO510 / Assignment 2"],
      ["root", "local", null],
    ]);
  });
});
