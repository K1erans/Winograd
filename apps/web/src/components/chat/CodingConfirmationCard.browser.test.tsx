import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

vi.mock(import("../../state/session"), async (importOriginal) => ({
  ...(await importOriginal()),
  readEnvironmentScope: () => false,
}));

import { render } from "../../../test/render";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { CodingConfirmationCard } from "./CodingConfirmationCard";
import { ensureCodingConfirmed } from "./codingConfirmation";

const ENV = EnvironmentId.make("environment-card");

const project = (id: string, title: string, runtimeMode: "approval-required" | "full-access") => ({
  projectId: ProjectId.make(id),
  title,
  runtimeMode,
});

it("names the projects and the level, and the buttons answer the held send", async () => {
  const routeKey = "route-card";

  await using screen = await render(
    <AppAtomRegistryProvider>
      <CodingConfirmationCard routeKey={routeKey} />
    </AppAtomRegistryProvider>,
  );

  expect(screen.container.textContent).toBe("");

  const first = ensureCodingConfirmed({
    environmentId: ENV,
    routeKey,
    projects: [project("p-api", "api", "approval-required")],
  });

  await expect
    .element(screen.getByText("Coding task in api? Agents will use Supervised."))
    .toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Keep as chat" }));
  await expect(first).resolves.toBe("chat");
  await expect.element(screen.getByRole("button", { name: "Start" })).not.toBeInTheDocument();

  const second = ensureCodingConfirmed({
    environmentId: ENV,
    routeKey,
    projects: [
      project("p-api", "api", "approval-required"),
      project("p-web", "web", "full-access"),
    ],
  });

  await expect.element(screen.getByText("Coding task in api and web?")).toBeVisible();
  await expect.element(screen.getByText("Agents will use Full access in web.")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Start" }));
  await expect(second).resolves.toBe("start");
});
