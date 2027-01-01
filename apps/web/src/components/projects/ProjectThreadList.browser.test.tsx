import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { makeThreadFixture } from "../../test-fixtures";
import { ProjectThreadList } from "./ProjectThreadList";

const environmentId = EnvironmentId.make("local");
const web = ProjectId.make("web");
const docs = ProjectId.make("docs");
const NOW_MS = Date.parse("2026-01-01T00:00:00.000Z");

const storageKey = (projectId: ProjectId) =>
  `t3code:project:${environmentId}:${projectId}:thread-kind`;

function thread(title: string, hasChangedFiles: boolean): EnvironmentThreadShell {
  return makeThreadFixture({
    environmentId,
    id: ThreadId.make(title),
    projectId: web,
    title,
    hasChangedFiles,
  });
}

const fixtureThreads = [thread("Fix the build", true), thread("Ask about the build", false)];

function list(
  projectId: ProjectId,
  threads: ReadonlyArray<EnvironmentThreadShell>,
  isChat = false,
) {
  return (
    <ProjectThreadList
      environmentId={environmentId}
      projectId={projectId}
      threads={threads.map((thread) => ({ thread, path: null, workspaceKey: "local" }))}
      isChat={isChat}
      nowMs={NOW_MS}
    />
  );
}

function clearStoredFilters() {
  window.localStorage.removeItem(storageKey(web));
  window.localStorage.removeItem(storageKey(docs));
}

describe("ProjectThreadList", () => {
  it("shows each thread's kind and narrows the list with the filter", async () => {
    onTestFinished(clearStoredFilters);
    await using screen = await render(list(web, fixtureThreads));

    await expect.element(screen.getByRole("img", { name: "Work thread" })).toBeVisible();
    await expect.element(screen.getByRole("img", { name: "Discussion" })).toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: "Work" }));
    await expect.element(screen.getByText("Fix the build")).toBeVisible();
    await expect.element(screen.getByText("Ask about the build")).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Discussion" }));
    await expect.element(screen.getByText("Ask about the build")).toBeVisible();
    await expect.element(screen.getByText("Fix the build")).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "All" }));
    await expect.element(screen.getByText("Fix the build")).toBeVisible();
    await expect.element(screen.getByText("Ask about the build")).toBeVisible();
  });

  it("offers a way back to All when the filter matches nothing", async () => {
    onTestFinished(clearStoredFilters);
    await using screen = await render(list(web, [thread("Ask about the build", false)]));

    await userEvent.click(screen.getByRole("button", { name: "Work" }));
    await expect.element(screen.getByText("No threads match this filter.")).toBeVisible();
    await expect.element(screen.getByText("Ask about the build")).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Show all" }));
    await expect.element(screen.getByText("Ask about the build")).toBeVisible();
    expect(screen.getByText("No threads match this filter.").query()).toBeNull();
  });

  it("remembers the filter per project", async () => {
    onTestFinished(clearStoredFilters);
    await using screen = await render(list(web, fixtureThreads));

    await userEvent.click(screen.getByRole("button", { name: "Work" }));
    await expect.element(screen.getByText("Ask about the build")).not.toBeInTheDocument();

    await screen.rerender(list(docs, fixtureThreads));
    await expect.element(screen.getByText("Ask about the build")).toBeVisible();
    await expect.element(screen.getByText("Fix the build")).toBeVisible();

    await screen.rerender(list(web, fixtureThreads));
    await expect.element(screen.getByText("Fix the build")).toBeVisible();
    await expect.element(screen.getByText("Ask about the build")).not.toBeInTheDocument();
  });

  it("shows a Chat project's threads with no filter and no kind icons", async () => {
    onTestFinished(clearStoredFilters);
    window.localStorage.setItem(storageKey(web), JSON.stringify("work"));
    await using screen = await render(list(web, fixtureThreads, true));

    await expect.element(screen.getByText("Fix the build")).toBeVisible();
    await expect.element(screen.getByText("Ask about the build")).toBeVisible();
    expect(screen.getByRole("button", { name: "Work" }).query()).toBeNull();
    expect(document.querySelectorAll('[data-testid^="thread-kind-"]')).toHaveLength(0);
  });
});
