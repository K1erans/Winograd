import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";
import { setCurrentProjectDrag, useMoveProject } from "../../projectNesting";
import { writeProjectDrag } from "../../projectNesting.logic";
import type { Project } from "../../types";
import { ProjectDropTarget } from "./ProjectDropTarget";

vi.mock("../../projectNesting", { spy: true });

vi.mock("../../hooks/useScratchProject", () => ({
  useScratchProject: () => ({ scratchWorkspaceRootFor: () => null }),
}));

const environmentId = EnvironmentId.make("local");

const project = (id: string, title: string, parentId: string | null): Project => ({
  id: ProjectId.make(id),
  environmentId,
  title,
  workspaceRoot: `/projects/${id}`,
  repositoryIdentity: null,
  defaultModelSelection: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  scripts: [],
  parentProjectId: parentId === null ? null : ProjectId.make(parentId),
});

// College → CO510, and CO520 on its own.
const college = project("college", "College", null);
const co510 = project("co510", "CO510", "college");
const co520 = project("co520", "CO520", null);
const projects = [college, co510, co520];

describe("project page drop target", () => {
  async function renderPage(target: Project) {
    const move = vi.fn().mockResolvedValue(true);
    vi.mocked(useMoveProject).mockReturnValue(move);
    onTestFinished(() => setCurrentProjectDrag(null));

    const screen = await render(
      <ProjectDropTarget project={target} projects={projects} enabled>
        <p>{target.title} page</p>
      </ProjectDropTarget>,
    );

    const zone = screen.getByTestId("project-page-drop-target").element();

    const drag = async (type: "dragover" | "drop", dragged: Project) => {
      const dataTransfer = new DataTransfer();
      writeProjectDrag(dataTransfer, { environmentId, projectId: dragged.id });
      const event = new DragEvent(type, { dataTransfer, bubbles: true, cancelable: true });
      await act(async () => zone.dispatchEvent(event));

      return event;
    };

    return { screen, move, drag, [Symbol.asyncDispose]: () => screen[Symbol.asyncDispose]() };
  }

  it("offers no drop for a project that cannot go there, once the sidebar names the drag", async () => {
    await using page = await renderPage(co510);

    setCurrentProjectDrag({ environmentId, projectId: college.id });
    const over = await page.drag("dragover", college);

    expect(over.defaultPrevented).toBe(false);
    expect(page.screen.getByText("Drop to move it into CO510").query()).toBeNull();
  });

  it("offers no drop on the page of the project's current parent", async () => {
    await using page = await renderPage(college);

    setCurrentProjectDrag({ environmentId, projectId: co510.id });
    const over = await page.drag("dragover", co510);

    expect(over.defaultPrevented).toBe(false);
    expect(page.screen.getByText("Drop to move it into College").query()).toBeNull();
  });

  it("lights up for a valid project and nests it on drop", async () => {
    await using page = await renderPage(co520);

    setCurrentProjectDrag({ environmentId, projectId: co510.id });
    const over = await page.drag("dragover", co510);

    expect(over.defaultPrevented).toBe(true);
    await expect.element(page.screen.getByText("Drop to move it into CO520")).toBeVisible();

    await page.drag("drop", co510);

    expect(page.move).toHaveBeenCalledExactlyOnceWith(
      scopeProjectRef(environmentId, co510.id),
      co520.id,
    );
  });

  it("still lights up for a drag it cannot read, and decides on drop", async () => {
    await using page = await renderPage(co510);

    const over = await page.drag("dragover", college);

    expect(over.defaultPrevented).toBe(true);
    await expect.element(page.screen.getByText("Drop to move it into CO510")).toBeVisible();
  });
});
