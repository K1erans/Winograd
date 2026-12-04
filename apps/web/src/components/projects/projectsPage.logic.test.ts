import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  latestThreadActivity,
  projectCountKey,
  projectDateLabel,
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
