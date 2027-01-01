import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { useUiStateStore } from "../../uiStateStore";

const state = vi.hoisted(() => {
  const projects: ReadonlyArray<EnvironmentProject> = [];

  return { create: vi.fn(), projects, nesting: true };
});

vi.mock("../../state/projects", () => ({ projectEnvironment: { createFromThread: {} } }));

vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => state.create }));

vi.mock(import("../../state/entities"), async (importOriginal) => ({
  ...(await importOriginal()),
  useProjects: () => state.projects,
}));

vi.mock("../../projectNesting", () => ({ useProjectNestingSupported: () => state.nesting }));

import { NoMatchProjectCard } from "./NoMatchProjectCard";

const environmentId = EnvironmentId.make("environment-card");
const threadId = ThreadId.make("thread-chat");
const threadRef = scopeThreadRef(environmentId, threadId);

const card = (props: { readonly title?: string; readonly busy?: boolean } = {}) => (
  <NoMatchProjectCard
    threadRef={threadRef}
    title={props.title ?? "Plan the garden"}
    busy={props.busy ?? false}
  />
);

function resetStubs() {
  state.create.mockReset();
  state.projects = [];
  state.nesting = true;
  useUiStateStore.setState({ noMatchProjectCardDismissedById: {} });
}

const project = (
  id: string,
  title: string,
  extra: {
    readonly parentProjectId?: string;
    readonly archivedAt?: string;
    readonly isScratch?: true;
    readonly environmentId?: EnvironmentId;
  } = {},
): EnvironmentProject => {
  const { parentProjectId, ...rest } = extra;

  // SAFETY: the card reads only these fields of a project.
  return {
    ...rest,
    environmentId: extra.environmentId ?? environmentId,
    id: ProjectId.make(id),
    title,
    workspaceRoot: `/work/${id}`,
    parentProjectId: parentProjectId === undefined ? undefined : ProjectId.make(parentProjectId),
  } as EnvironmentProject;
};

const collegeTree = () => [
  project("p-college", "College"),
  project("p-co510", "CO510", { parentProjectId: "p-college" }),
  project("p-garden", "Garden"),
  project("p-old", "Old", { archivedAt: "2026-01-01T00:00:00.000Z" }),
  project("p-scratch", "Chats", { isScratch: true }),
  project("p-other", "Elsewhere", { environmentId: EnvironmentId.make("environment-other") }),
];

it("tells the user no project matched and offers to create one or keep the chat", async () => {
  resetStubs();
  await using screen = await render(card());

  await expect.element(screen.getByText("No project matched")).toBeVisible();
  await expect
    .element(
      screen.getByText(
        "Jev didn't find a project for this chat. Make it a project to keep its files together.",
      ),
    )
    .toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Create project" })).toBeEnabled();
  await expect.element(screen.getByRole("button", { name: "Keep as chat" })).toBeEnabled();
});

it("disables Create project with its reason while the thread has unfinished work", async () => {
  resetStubs();
  await using screen = await render(card({ busy: true }));

  await expect.element(screen.getByRole("button", { name: "Create project" })).toBeDisabled();
  await expect.element(screen.getByText("Available when this turn finishes.")).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Keep as chat" })).toBeEnabled();
});

it("asks for a name prefilled from the thread title, and Cancel goes back", async () => {
  resetStubs();
  await using screen = await render(card());

  await screen.getByRole("button", { name: "Create project" }).click();

  const name = screen.getByRole("textbox", { name: "Project name" });
  await expect.element(name).toHaveValue("Plan the garden");
  await name.fill("Garden");
  await expect.element(name).toHaveValue("Garden");

  await screen.getByRole("button", { name: "Cancel" }).click();

  await expect.element(screen.getByRole("button", { name: "Create project" })).toBeVisible();
  await expect
    .element(screen.getByRole("textbox", { name: "Project name" }))
    .not.toBeInTheDocument();
  expect(state.create).not.toHaveBeenCalled();
});

it("cannot create a project with a blank name", async () => {
  resetStubs();
  await using screen = await render(card());

  await screen.getByRole("button", { name: "Create project" }).click();
  await screen.getByRole("textbox", { name: "Project name" }).fill("   ");

  await expect.element(screen.getByRole("button", { name: "Create" })).toBeDisabled();
  expect(state.create).not.toHaveBeenCalled();
});

it("creates the project from the edited name, trimmed, and locks the card meanwhile", async () => {
  resetStubs();
  state.create.mockReturnValue(new Promise(() => {}));
  await using screen = await render(card());

  await screen.getByRole("button", { name: "Create project" }).click();
  await screen.getByRole("textbox", { name: "Project name" }).fill("  Garden beds  ");
  await screen.getByRole("button", { name: "Create" }).click();

  expect(state.create).toHaveBeenCalledWith({
    environmentId,
    input: { threadId, title: "Garden beds" },
  });
  await expect.element(screen.getByRole("button", { name: "Create" })).toBeDisabled();
  await expect.element(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
});

it("shows the server's error on the card, which stays usable and can retry", async () => {
  resetStubs();
  state.create
    .mockResolvedValueOnce(
      AsyncResult.failure(Cause.fail(new Error("A project named Garden already exists."))),
    )
    .mockReturnValueOnce(new Promise(() => {}));
  await using screen = await render(card());

  await screen.getByRole("button", { name: "Create project" }).click();
  await screen.getByRole("textbox", { name: "Project name" }).fill("Garden");
  await screen.getByRole("button", { name: "Create" }).click();

  await expect
    .element(screen.getByRole("alert"))
    .toHaveTextContent("A project named Garden already exists.");
  await expect.element(screen.getByRole("button", { name: "Create" })).toBeEnabled();
  await expect.element(screen.getByRole("textbox", { name: "Project name" })).toHaveValue("Garden");

  await screen.getByRole("textbox", { name: "Project name" }).fill("Garden beds");
  await screen.getByRole("button", { name: "Create" }).click();

  expect(state.create).toHaveBeenCalledTimes(2);
  expect(state.create).toHaveBeenLastCalledWith({
    environmentId,
    input: { threadId, title: "Garden beds" },
  });
  await expect.element(screen.getByRole("alert")).not.toBeInTheDocument();
});

it("offers no parent picker when the environment has no project to nest under", async () => {
  resetStubs();
  state.projects = [project("p-scratch", "Chats", { isScratch: true })];
  await using screen = await render(card());

  await screen.getByRole("button", { name: "Create project" }).click();

  await expect
    .element(screen.getByRole("combobox", { name: "Parent project" }))
    .not.toBeInTheDocument();
});

it("offers no parent picker when the environment does not support nesting", async () => {
  resetStubs();
  state.projects = collegeTree();
  state.nesting = false;
  await using screen = await render(card());

  await screen.getByRole("button", { name: "Create project" }).click();

  await expect
    .element(screen.getByRole("combobox", { name: "Parent project" }))
    .not.toBeInTheDocument();
});

it("creates at the top level by default and sends no parent", async () => {
  resetStubs();
  state.projects = collegeTree();
  state.create.mockReturnValue(new Promise(() => {}));
  await using screen = await render(card());

  await screen.getByRole("button", { name: "Create project" }).click();

  const parent = screen.getByRole("combobox", { name: "Parent project" });
  await expect.element(parent).toHaveTextContent("Top level");

  await screen.getByRole("button", { name: "Create", exact: true }).click();

  expect(state.create).toHaveBeenCalledWith({
    environmentId,
    input: { threadId, title: "Plan the garden" },
  });
  expect(state.create.mock.calls[0]?.[0].input).not.toHaveProperty("parentProjectId");
});

it("lists this environment's open projects by path and sends the chosen parent", async () => {
  resetStubs();
  state.projects = collegeTree();
  state.create.mockReturnValue(new Promise(() => {}));
  await using screen = await render(card());

  await screen.getByRole("button", { name: "Create project" }).click();
  await screen.getByRole("combobox", { name: "Parent project" }).click();

  await expect.element(screen.getByRole("option", { name: "Top level" })).toBeVisible();
  await expect.element(screen.getByRole("option", { name: "College / CO510" })).toBeVisible();
  await expect.element(screen.getByRole("option", { name: "Garden" })).toBeVisible();
  await expect.element(screen.getByRole("option", { name: "Old" })).not.toBeInTheDocument();
  await expect.element(screen.getByRole("option", { name: "Chats" })).not.toBeInTheDocument();
  await expect.element(screen.getByRole("option", { name: "Elsewhere" })).not.toBeInTheDocument();

  await screen.getByRole("option", { name: "College", exact: true }).click();
  await expect
    .element(screen.getByRole("combobox", { name: "Parent project" }))
    .toHaveTextContent("College");

  await screen.getByRole("button", { name: "Create", exact: true }).click();

  expect(state.create).toHaveBeenCalledWith({
    environmentId,
    input: { threadId, title: "Plan the garden", parentProjectId: ProjectId.make("p-college") },
  });
});

it("shows the server's refusal for the chosen parent and keeps the choice for a retry", async () => {
  resetStubs();
  state.projects = collegeTree();
  state.create
    .mockResolvedValueOnce(
      AsyncResult.failure(Cause.fail(new Error("College is archived. Unarchive it first."))),
    )
    .mockReturnValueOnce(new Promise(() => {}));
  await using screen = await render(card());

  await screen.getByRole("button", { name: "Create project" }).click();
  await screen.getByRole("combobox", { name: "Parent project" }).click();
  await screen.getByRole("option", { name: "College / CO510" }).click();
  await screen.getByRole("button", { name: "Create", exact: true }).click();

  await expect
    .element(screen.getByRole("alert"))
    .toHaveTextContent("College is archived. Unarchive it first.");
  await expect
    .element(screen.getByRole("combobox", { name: "Parent project" }))
    .toHaveTextContent("College / CO510");

  await screen.getByRole("button", { name: "Create", exact: true }).click();

  expect(state.create).toHaveBeenLastCalledWith({
    environmentId,
    input: { threadId, title: "Plan the garden", parentProjectId: ProjectId.make("p-co510") },
  });
});

it("Keep as chat dismisses the card for this thread for good", async () => {
  resetStubs();
  await using screen = await render(card());

  await screen.getByRole("button", { name: "Keep as chat" }).click();

  expect(useUiStateStore.getState().noMatchProjectCardDismissedById).toEqual({
    [scopedThreadKey(threadRef)]: true,
  });
});
