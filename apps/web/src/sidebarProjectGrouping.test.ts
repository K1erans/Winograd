import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import {
  buildSidebarProjectPickerEntries,
  buildSidebarProjectSnapshots,
} from "./sidebarProjectGrouping";
import type { Project } from "./types";

const local = EnvironmentId.make("local");
const remote = EnvironmentId.make("remote");

const collegeIdentity = {
  canonicalKey: "github.com/student/college",
  locator: {
    source: "git-remote" as const,
    remoteName: "origin",
    remoteUrl: "https://github.com/student/college.git",
  },
  name: "college",
};

function project(
  id: string,
  title: string,
  workspaceRoot: string,
  overrides: Partial<Project> = {},
): Project {
  return {
    id: ProjectId.make(id),
    environmentId: local,
    title,
    workspaceRoot,
    repositoryIdentity: { ...collegeIdentity, rootPath: "/work/college" },
    defaultModelSelection: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
    ...overrides,
  };
}

const projects = [
  project("college", "College", "/work/college"),
  project("co510", "CO510", "/work/college/co510", { parentProjectId: ProjectId.make("college") }),
  project("assignment-2", "Assignment 2", "/work/college/co510/assignment-2", {
    parentProjectId: ProjectId.make("co510"),
  }),
  project("co520", "CO520", "/work/college/co520", { parentProjectId: ProjectId.make("college") }),
  project("remote-college", "College", "/srv/college", {
    environmentId: remote,
    repositoryIdentity: { ...collegeIdentity, rootPath: "/srv/college" },
  }),
];

const snapshotsOf = (input: ReadonlyArray<Project>) =>
  buildSidebarProjectSnapshots({
    projects: input,
    settings: { sidebarProjectGroupingMode: "repository", sidebarProjectGroupingOverrides: {} },
    primaryEnvironmentId: local,
    resolveEnvironmentLabel: (environmentId) => environmentId,
  });

describe("sidebar project picker entries", () => {
  it("labels a sub-project with its path and a top-level project with its name", () => {
    const groups = snapshotsOf(projects);
    const entries = buildSidebarProjectPickerEntries({ groups, preferredProjectRef: null });

    expect(entries.map((entry) => entry.label)).toEqual([
      "College",
      "College / CO510",
      "College / CO510 / Assignment 2",
      "College / CO520",
    ]);
    expect(entries.map((entry) => entry.group.displayName)).toEqual([
      "College",
      "CO510",
      "Assignment 2",
      "CO520",
    ]);
    expect(groups.map((group) => group.parentProjectKey ?? null)).toEqual([
      null,
      groups[0]!.projectKey,
      groups[1]!.projectKey,
      groups[0]!.projectKey,
    ]);
    expect(groups[0]?.memberProjects.map((member) => member.id)).toEqual([
      "college",
      "remote-college",
    ]);
  });

  it("leaves groups and entries as they were when no project has a parent", () => {
    const flat = projects.map(({ parentProjectId: _parent, ...rest }) => rest);
    const groups = snapshotsOf(flat);
    const entries = buildSidebarProjectPickerEntries({ groups, preferredProjectRef: null });

    expect(groups).toHaveLength(1);
    expect(Object.keys(groups[0]!)).not.toContain("parentProjectKey");
    expect(Object.keys(groups[0]!)).not.toContain("pathLabel");
    expect(entries.map((entry) => [entry.label, entry.targetProject.id])).toEqual([
      [groups[0]!.displayName, "college"],
    ]);
  });
});
