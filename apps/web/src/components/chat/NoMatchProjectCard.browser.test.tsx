import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { useUiStateStore } from "../../uiStateStore";

const state = vi.hoisted(() => ({ create: vi.fn() }));

vi.mock("../../state/projects", () => ({ projectEnvironment: { createFromThread: {} } }));

vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => state.create }));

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
  useUiStateStore.setState({ noMatchProjectCardDismissedById: {} });
}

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

it("Keep as chat dismisses the card for this thread for good", async () => {
  resetStubs();
  await using screen = await render(card());

  await screen.getByRole("button", { name: "Keep as chat" }).click();

  expect(useUiStateStore.getState().noMatchProjectCardDismissedById).toEqual({
    [scopedThreadKey(threadRef)]: true,
  });
});
