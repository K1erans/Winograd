import {
  EnvironmentId,
  ProjectId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2CodingConfirmationRoute } from "@t3tools/contracts/orchestrationV2";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";

const state = vi.hoisted(() => ({ answer: vi.fn(), save: vi.fn() }));

vi.mock("../../state/threads", () => ({ threadEnvironment: { answerCodingConfirmation: {} } }));

vi.mock("../../state/entities", () => ({ useProjects: () => [] }));

vi.mock("../../state/use-orchestration-command", () => ({
  useOrchestrationCommand: () => state.answer,
}));

vi.mock("./codingConfirmation", () => ({ saveCodingConfirmation: state.save }));

import { CodingConfirmationCard } from "./CodingConfirmationCard";

const environmentId = EnvironmentId.make("environment-card");
const projectId = ProjectId.make("project-api");
const threadId = ThreadId.make("thread-held");
const requestId = RuntimeRequestId.make("coding-confirmation:run-1");

const card = (route: OrchestrationV2CodingConfirmationRoute) => (
  <CodingConfirmationCard
    environmentId={environmentId}
    threadId={threadId}
    requestId={requestId}
    projectId={projectId}
    projectTitle="api"
    runtimeMode="approval-required"
    route={route}
  />
);

function resetStubs() {
  state.answer.mockReset();
  state.save.mockReset();
}

it.each([
  [{ kind: "jev", score: 0.97 }, "Routed by Jev · 97% match · Asked once for each project"],
  [{ kind: "last_used" }, "Last-used project · Asked once for each project"],
  [{ kind: "picked" }, "Picked by you · Asked once for each project"],
] as const)("names the project and level and says why for the %j route", async (route, reason) => {
  resetStubs();
  await using screen = await render(card(route));

  await expect
    .element(screen.getByText("Coding task in api? Agents will use Supervised."))
    .toBeVisible();
  await expect.element(screen.getByText(reason)).toBeVisible();
  await expect.element(screen.getByText("Waiting for you before the agent starts")).toBeVisible();
});

it("Start saves the confirmation and answers start, locking both buttons meanwhile", async () => {
  resetStubs();
  state.answer.mockReturnValue(new Promise(() => {}));
  await using screen = await render(card({ kind: "picked" }));

  await screen.getByRole("button", { name: "Start" }).click();

  expect(state.save).toHaveBeenCalledWith(environmentId, projectId);
  expect(state.answer).toHaveBeenCalledWith({
    environmentId,
    input: { threadId, requestId, answer: "start" },
  });
  await expect.element(screen.getByRole("button", { name: "Start" })).toBeDisabled();
  await expect.element(screen.getByRole("button", { name: "Keep as chat" })).toBeDisabled();
});

it("Keep as chat answers chat without saving, and a failed answer can be retried", async () => {
  resetStubs();
  state.answer.mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("offline"))));
  await using screen = await render(card({ kind: "last_used" }));

  await screen.getByRole("button", { name: "Keep as chat" }).click();

  expect(state.answer).toHaveBeenCalledWith({
    environmentId,
    input: { threadId, requestId, answer: "chat" },
  });
  expect(state.save).not.toHaveBeenCalled();
  await expect.element(screen.getByRole("button", { name: "Keep as chat" })).toBeEnabled();
});
