import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { buildSidebarProjectSnapshots } from "../../sidebarProjectGrouping";
import {
  latestThreadActivity,
  projectGroupCard,
  projectCountKey,
  projectDateLabel,
  projectTreeStats,
  threadCountByProject,
  visibleProjectCards,
} from "./projectsPage.logic";

const environmentId = EnvironmentId.make("env-1");

const project = (
  id: string,
  title: string,
  createdAt: string,
  archivedAt: string | null = null,
) => ({
  environmentId,
  id: ProjectId.make(id),
  title,
  createdAt,
  updatedAt: createdAt,
  archivedAt,
});

describe("visibleProjectCards", () => {
  const projects = [
    project("a", "Dissertation", "2026-10-01T00:00:00.000Z"),
    project("b", "Coding", "2026-11-01T00:00:00.000Z"),
    project("c", "Old", "2026-09-01T00:00:00.000Z", "2026-11-02T00:00:00.000Z"),
  ];

  // Dissertation has the newest thread, so it leads by activity despite being older.
  const activity = latestThreadActivity([
    { environmentId, projectId: ProjectId.make("a"), updatedAt: "2026-11-24T00:00:00.000Z" },
  ]);

  const titles = (sort: "activity" | "name" | "created", query = "") =>
    visibleProjectCards(projects, { query, sort, activity, isHidden: () => false }).map(
      (card) => card.project.title,
    );

  it("orders by thread activity, name or creation, leaving archived projects out", () => {
    expect(titles("activity")).toEqual(["Dissertation", "Coding"]);
    expect(titles("name")).toEqual(["Coding", "Dissertation"]);
    expect(titles("created")).toEqual(["Coding", "Dissertation"]);
  });

  it("filters by title", () => {
    expect(titles("activity", "CODI")).toEqual(["Coding"]);
  });
});

it("combines live checkouts by repository and keeps each machine's count when searching by alias", () => {
  const checkout = (
    machine: string,
    title: string,
    repo: string,
    archivedAt: string | null = null,
  ) => ({
    ...project("same-id", title, "2026-10-01", archivedAt),
    environmentId: EnvironmentId.make(machine),
    workspaceRoot: `/${machine}/work`,
    repositoryIdentity: {
      canonicalKey: `github.com/team/${repo}`,
      locator: {
        source: "git-remote" as const,
        remoteName: "origin",
        remoteUrl: `https://github.com/team/${repo}.git`,
      },
      name: repo,
      rootPath: `/${machine}/work`,
    },
    scripts: [],
    defaultModelSelection: null,
  });

  const projects = [
    checkout("local", "Desktop", "app"),
    checkout("linux", "Laptop clone", "app"),
    checkout("old", "Old", "app", "2026-10-02"),
    checkout("other", "Desktop", "another-repo"),
  ];

  const groups = buildSidebarProjectSnapshots({
    projects,
    settings: { sidebarProjectGroupingMode: "repository", sidebarProjectGroupingOverrides: {} },
    primaryEnvironmentId: EnvironmentId.make("local"),
    resolveEnvironmentLabel: (id) => id,
  });

  const stats = projectTreeStats(
    projects,
    ["local", "linux", "linux", "old", "other"].map((machine, index) => ({
      environmentId: EnvironmentId.make(machine),
      projectId: ProjectId.make("same-id"),
      updatedAt: `2026-10-0${index + 2}`,
    })),
  );

  const cards = groups.map((group) => projectGroupCard(group, stats));
  expect(cards).toHaveLength(2);

  const results = visibleProjectCards(cards, {
    query: "Laptop clone",
    sort: "activity",
    activity: stats.activity,
    isHidden: () => false,
  });

  expect(results).toHaveLength(1);
  expect(results[0]?.lastActivity).toBe("2026-10-04");
  expect(results[0]?.project.threadCount).toBe(3);
  expect(
    results[0]?.project.workspaces.map(({ label, threadCount }) => [label, threadCount]),
  ).toEqual([
    ["local", 1],
    ["linux", 2],
  ]);
});

describe("projectDateLabel", () => {
  it("adds the year only for other years", () => {
    const now = new Date("2026-12-03T12:00:00.000Z");

    expect(projectDateLabel("2026-11-24T12:00:00.000Z", "en-GB", now)).toBe("24 Nov");
    expect(projectDateLabel("2025-11-24T12:00:00.000Z", "en-GB", now)).toBe("24 Nov 2025");
  });
});

describe("threadCountByProject", () => {
  it("counts threads per project", () => {
    const thread = (projectId: string) => ({
      environmentId,
      projectId: ProjectId.make(projectId),
      updatedAt: "2026-11-01T00:00:00.000Z",
    });

    const counts = threadCountByProject([thread("a"), thread("a"), thread("b")]);

    expect(counts.get(projectCountKey({ environmentId, id: ProjectId.make("a") }))).toBe(2);
    expect(counts.get(projectCountKey({ environmentId, id: ProjectId.make("c") }))).toBeUndefined();
  });
});

describe("projectTreeStats", () => {
  const nested = (id: string, title: string, parentProjectId: string | null) => ({
    ...project(id, title, "2026-10-01T00:00:00.000Z"),
    parentProjectId: parentProjectId === null ? null : ProjectId.make(parentProjectId),
  });

  const projects = [
    nested("college", "College", null),
    nested("co510", "CO510", "college"),
    nested("a2", "Assignment 2", "co510"),
    nested("co520", "CO520", "college"),
  ];

  const thread = (projectId: string, updatedAt: string) => ({
    environmentId,
    projectId: ProjectId.make(projectId),
    updatedAt,
  });

  const stats = projectTreeStats(projects, [
    thread("co510", "2026-11-01T00:00:00.000Z"),
    thread("a2", "2026-11-05T00:00:00.000Z"),
    thread("co520", "2026-11-02T00:00:00.000Z"),
  ]);

  const key = (id: string) => projectCountKey({ environmentId, id: ProjectId.make(id) });

  it("counts a project's threads with its sub-projects' and takes their newest activity", () => {
    expect(stats.threadCounts.get(key("college"))).toBe(3);
    expect(stats.threadCounts.get(key("co510"))).toBe(2);
    expect(stats.threadCounts.get(key("co520"))).toBe(1);
    expect(stats.activity.get(key("college"))).toBe("2026-11-05T00:00:00.000Z");
    expect(stats.activity.get(key("co520"))).toBe("2026-11-02T00:00:00.000Z");
  });

  it("labels sub-projects with their path and leaves top-level ones out", () => {
    expect(stats.pathLabels.get(key("a2"))).toBe("College / CO510 / Assignment 2");
    expect(stats.pathLabels.has(key("college"))).toBe(false);
  });

  it("matches the flat counts when no project has a parent", () => {
    const flat = [
      project("a", "A", "2026-10-01T00:00:00.000Z"),
      project("b", "B", "2026-10-01T00:00:00.000Z"),
    ];

    const threads = [
      thread("a", "2026-11-01T00:00:00.000Z"),
      thread("a", "2026-11-03T00:00:00.000Z"),
    ];

    const flatStats = projectTreeStats(flat, threads);

    expect(flatStats.threadCounts).toEqual(threadCountByProject(threads));
    expect(flatStats.activity).toEqual(latestThreadActivity(threads));
    expect(flatStats.pathLabels.size).toBe(0);
  });
});
