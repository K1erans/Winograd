import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";
import { makeThreadFixture } from "../../test-fixtures";
import { familyThreads, projectFamily } from "./projectFamily.logic";
import { InstructionsScope, ProjectBreadcrumbs, SubProjectCards } from "./ProjectFamilySections";
import { projectTreeStats } from "./projectsPage.logic";
import { ProjectThreadList } from "./ProjectThreadList";

const environmentId = EnvironmentId.make("local");
const NOW_MS = Date.parse("2026-01-01T00:00:00.000Z");

const project = (id: string, title: string, parentProjectId: string | null) => ({
  environmentId,
  id: ProjectId.make(id),
  title,
  parentProjectId: parentProjectId === null ? null : ProjectId.make(parentProjectId),
  workspaceRoot: `/home/me/${id}`,
  faviconPath: null,
  projectIcon: { kind: "monogram" as const, text: title.slice(0, 2), color: "blue" as const },
  createdAt: "2025-12-01T00:00:00.000Z",
  updatedAt: "2025-12-01T00:00:00.000Z",
  archivedAt: null,
});

const projects = [
  project("college", "College", null),
  project("co510", "CO510", "college"),
  project("a2", "Assignment 2", "co510"),
  project("co520", "CO520", "college"),
];

const thread = (title: string, projectId: string): EnvironmentThreadShell =>
  makeThreadFixture({
    environmentId,
    id: ThreadId.make(title),
    projectId: ProjectId.make(projectId),
    title,
  });

const threads = [
  thread("Plan the term", "college"),
  thread("Read the brief", "co510"),
  thread("Write the report", "a2"),
  thread("Revise lecture 3", "co520"),
];

function familySections(projectId: string) {
  const id = ProjectId.make(projectId);
  const family = projectFamily(projects, environmentId, id);
  const title = projects.find((candidate) => candidate.id === id)?.title ?? "";

  return (
    <>
      <ProjectBreadcrumbs ancestors={family.ancestors} title={title} />
      <SubProjectCards subProjects={family.children} stats={projectTreeStats(projects, threads)} />
      <ProjectThreadList
        environmentId={environmentId}
        projectId={id}
        threads={familyThreads(threads, [
          {
            workspaceKey: "local",
            environmentId,
            projectId: id,
            subProjectPaths: family.subProjectPaths,
          },
        ])}
        hasSubProjects={family.subProjectPaths.size > 0}
        isChat={false}
        nowMs={NOW_MS}
      />
    </>
  );
}

describe("project page family sections", () => {
  it("shows a parent's sub-projects and their threads, and a sub-project's path", async () => {
    onTestFinished(() => {
      window.localStorage.removeItem(
        `t3code:project:${environmentId}:college:include-sub-projects`,
      );
    });
    await using screen = await render(familySections("college"));

    const cards = screen.getByTestId("projects-page-card");
    await expect.element(cards.nth(0).getByText("CO510", { exact: true })).toBeVisible();
    await expect.element(cards.nth(0).getByText("2 threads")).toBeVisible();
    await expect.element(cards.nth(1).getByText("CO520", { exact: true })).toBeVisible();
    await expect.element(cards.nth(1).getByText("1 thread")).toBeVisible();

    await expect.element(screen.getByText("Plan the term")).toBeVisible();
    await expect
      .element(
        screen
          .getByRole("link", { name: /Write the report/ })
          .getByText("CO510 / Assignment 2", { exact: true }),
      )
      .toBeVisible();

    await expect
      .element(screen.getByRole("switch", { name: "Include sub-projects" }))
      .toBeChecked();
    await userEvent.click(screen.getByText("Include sub-projects"));
    await expect
      .element(screen.getByRole("switch", { name: "Include sub-projects" }))
      .not.toBeChecked();
    await expect.element(screen.getByText("Write the report")).not.toBeInTheDocument();
    await expect.element(screen.getByText("Revise lecture 3")).not.toBeInTheDocument();
    await expect.element(screen.getByText("Plan the term")).toBeVisible();

    await screen.rerender(familySections("co510"));
    await expect
      .element(
        screen
          .getByRole("navigation", { name: "Project path" })
          .getByRole("link", { name: "College" }),
      )
      .toHaveAttribute("href", "/projects/local/college");
  });

  it("keeps a project with no sub-projects as it was: no cards, tags or toggle", async () => {
    await using screen = await render(
      <>
        <SubProjectCards subProjects={[]} stats={projectTreeStats(projects, threads)} />
        <ProjectThreadList
          environmentId={environmentId}
          projectId={ProjectId.make("co520")}
          threads={[
            { thread: thread("Revise lecture 3", "co520"), path: null, workspaceKey: "local" },
          ]}
          isChat={false}
          nowMs={NOW_MS}
        />
      </>,
    );

    await expect.element(screen.getByText("Revise lecture 3")).toBeVisible();
    expect(screen.getByTestId("projects-page-card").query()).toBeNull();
    expect(screen.getByTestId("project-thread-path").query()).toBeNull();
    expect(screen.getByRole("switch").query()).toBeNull();
  });

  it("says which threads the instructions reach only for a project in a tree", async () => {
    const scope = (projectId: string, title: string) => {
      const family = projectFamily(projects, environmentId, ProjectId.make(projectId));

      return (
        <InstructionsScope
          title={title}
          hasParent={family.ancestors.length > 0}
          hasSubProjects={family.subProjectPaths.size > 0}
        />
      );
    };

    await using screen = await render(
      <>
        {scope("college", "College")}
        {scope("co520", "CO520")}
        {scope("solo", "Solo")}
      </>,
    );

    await expect
      .element(screen.getByText("Applies to every thread in College and its sub-projects."))
      .toBeVisible();
    await expect.element(screen.getByText("Applies to every thread in CO520.")).toBeVisible();
    expect(screen.getByText(/Solo/).query()).toBeNull();
  });
});
