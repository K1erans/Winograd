import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { act, render } from "../../../test/render";
import {
  closeProjectNestingDialog,
  openProjectNestingDialog,
  useCreateSubProject,
  useMoveProject,
  useProjectNestingSupported,
} from "../../projectNesting";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { useProject, useProjects, waitForProject } from "../../state/entities";
import type { Project } from "../../types";
import { ProjectNestingDialogHost } from "./ProjectNestingDialogs";

const navigate = vi.hoisted(() => vi.fn());

vi.mock(import("@tanstack/react-router"), async (original) => ({
  ...(await original()),
  // SAFETY: the dialogs only call `navigate` on the router.
  useRouter: (() => ({ navigate })) as never,
}));

vi.mock("../../projectNesting", { spy: true });

vi.mock("../../state/entities", { spy: true });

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

// College → CO510, and CO520 and Notes on their own.
const college = project("college", "College", null);
const co510 = project("co510", "CO510", "college");
const co520 = project("co520", "CO520", null);
const notes = project("notes", "Notes", null);
const projects = [college, co510, co520, notes];

async function renderHost() {
  navigate.mockReset();
  vi.mocked(useProjects).mockReturnValue(projects);
  vi.mocked(useProjectNestingSupported).mockReturnValue(true);
  vi.mocked(waitForProject).mockResolvedValue(co510);

  vi.mocked(useProject).mockImplementation(
    (ref) => projects.find((candidate) => candidate.id === ref?.projectId) ?? null,
  );

  onTestFinished(() => closeProjectNestingDialog());

  return render(
    <AppAtomRegistryProvider>
      <ProjectNestingDialogHost />
    </AppAtomRegistryProvider>,
  );
}

describe("project nesting dialogs", () => {
  it("creates a sub-project from New sub-project and opens its page", async () => {
    const create = vi.fn().mockResolvedValue(ProjectId.make("co530"));
    vi.mocked(useCreateSubProject).mockReturnValue(create);
    await using _screen = await renderHost();

    await act(() =>
      openProjectNestingDialog({
        kind: "new-sub-project",
        environmentId,
        projectId: college.id,
      }),
    );

    const dialog = page.getByRole("dialog", { name: "New sub-project" });
    await expect
      .element(dialog.getByText("Creates a project in a new folder inside College."))
      .toBeVisible();
    await expect.element(dialog.getByRole("button", { name: "Create" })).toBeDisabled();

    await userEvent.fill(dialog.getByRole("textbox", { name: "Project name" }), "CO530");
    await userEvent.click(dialog.getByRole("button", { name: "Create" }));

    expect(create).toHaveBeenCalledExactlyOnceWith(environmentId, college.id, "CO530");
    await vi.waitFor(() =>
      expect(navigate).toHaveBeenCalledWith({
        to: "/projects/$environmentId/$projectId",
        params: { environmentId, projectId: "co530" },
      }),
    );
    await expect.element(dialog).not.toBeInTheDocument();
  });

  it("moves a project into the parent picked by path in Move into…", async () => {
    const move = vi.fn().mockResolvedValue(true);
    vi.mocked(useMoveProject).mockReturnValue(move);
    await using _screen = await renderHost();

    await act(() =>
      openProjectNestingDialog({ kind: "move-into", environmentId, projectId: co510.id }),
    );

    const dialog = page.getByRole("dialog", { name: "Move into…" });
    await expect.element(dialog.getByRole("radio", { name: "Top level" })).toBeVisible();
    await expect.element(dialog.getByRole("radio", { name: "CO520" })).toBeVisible();
    await expect.element(dialog.getByRole("radio", { name: "Notes" })).toBeVisible();
    expect(dialog.getByRole("radio", { name: "College" }).query()).toBeNull();

    await userEvent.fill(dialog.getByRole("searchbox", { name: "Search projects" }), "520");
    expect(dialog.getByRole("radio", { name: "Notes" }).query()).toBeNull();

    await userEvent.click(dialog.getByRole("radio", { name: "CO520" }));
    await userEvent.click(dialog.getByRole("button", { name: "Move" }));

    expect(move).toHaveBeenCalledExactlyOnceWith(
      scopeProjectRef(environmentId, co510.id),
      co520.id,
    );
    await expect.element(dialog).not.toBeInTheDocument();
  });
});
