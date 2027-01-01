import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const ENV = EnvironmentId.make("environment-chip");

const projects = vi.hoisted(() => {
  const current: ReadonlyArray<EnvironmentProject> = [];

  return { current };
});

vi.mock(import("../../state/entities"), async (importOriginal) => ({
  ...(await importOriginal()),
  useProjects: () => projects.current,
  readProjects: () => projects.current,
}));

import { render } from "../../../test/render";
import { appAtomRegistry, AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { draftProjectChoiceAtom } from "./chatViewSend";
import { ComposerProjectChip } from "./ComposerProjectChip";

const project = (
  id: string,
  title: string,
  extra: { isScratch?: true; archivedAt?: string; parentProjectId?: string } = {},
): EnvironmentProject => {
  const { parentProjectId, ...rest } = extra;

  // SAFETY: the chip reads only these fields of a project.
  return {
    environmentId: ENV,
    id: ProjectId.make(id),
    title,
    workspaceRoot: `/work/${id}`,
    ...rest,
    parentProjectId: parentProjectId === undefined ? undefined : ProjectId.make(parentProjectId),
  } as EnvironmentProject;
};

it("picks where the first message goes and hides without a real project", async () => {
  const routeKey = "route-chip";

  projects.current = [
    project("scratch", "Scratch", { isScratch: true }),
    project("p-api", "api"),
    project("p-old", "old", { archivedAt: "2026-01-01T00:00:00.000Z" }),
  ];

  appAtomRegistry.set(draftProjectChoiceAtom(routeKey), { kind: "auto" });

  await using screen = await render(
    <AppAtomRegistryProvider>
      <ComposerProjectChip environmentId={ENV} routeKey={routeKey} />
    </AppAtomRegistryProvider>,
  );

  const trigger = screen.getByRole("button", { name: "Project: Auto" });
  await expect.element(trigger).toBeVisible();

  await userEvent.click(trigger);
  await expect.element(screen.getByRole("menuitemradio", { name: "Chats" })).toBeVisible();
  await expect.element(screen.getByRole("menuitemradio", { name: "api" })).toBeVisible();
  await expect.element(screen.getByRole("menuitemradio", { name: "old" })).not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("menuitemradio", { name: "Scratch" }))
    .not.toBeInTheDocument();

  await userEvent.click(screen.getByRole("menuitemradio", { name: "api" }));
  expect(appAtomRegistry.get(draftProjectChoiceAtom(routeKey))).toEqual({
    kind: "project",
    projectId: ProjectId.make("p-api"),
  });
  await expect.element(screen.getByRole("button", { name: "Project: api" })).toBeVisible();

  await userEvent.click(screen.getByRole("button", { name: "Project: api" }));
  await userEvent.click(screen.getByRole("menuitemradio", { name: "Chats" }));
  expect(appAtomRegistry.get(draftProjectChoiceAtom(routeKey))).toEqual({ kind: "chat" });
  await expect.element(screen.getByRole("button", { name: "Project: Chats" })).toBeVisible();

  await userEvent.hover(screen.getByRole("button", { name: "Project: Chats" }));
  await expect
    .element(page.getByText("Sends as a chat, without a project.", { exact: true }))
    .toBeVisible();
});

it("shows a nested project by its path in the chip, the menu and the tooltip", async () => {
  const routeKey = "route-chip-nested";

  projects.current = [
    project("p-college", "College"),
    project("p-co510", "CO510", { parentProjectId: "p-college" }),
    project("p-a2", "Assignment 2", { parentProjectId: "p-co510" }),
    project("p-co520", "CO520", { parentProjectId: "p-college" }),
    project("p-garden", "Garden"),
  ];

  appAtomRegistry.set(draftProjectChoiceAtom(routeKey), {
    kind: "project",
    projectId: ProjectId.make("p-co510"),
  });

  await using screen = await render(
    <AppAtomRegistryProvider>
      <ComposerProjectChip environmentId={ENV} routeKey={routeKey} />
    </AppAtomRegistryProvider>,
  );

  const trigger = screen.getByRole("button", { name: "Project: College / CO510" });
  await expect.element(trigger).toBeVisible();
  await expect.element(trigger).toHaveTextContent("College / CO510");

  await userEvent.hover(trigger);
  await expect.element(page.getByText("Starts in College / CO510.")).toBeVisible();

  await userEvent.click(trigger);
  await expect
    .element(screen.getByRole("menuitemradio", { name: "College / CO510 / Assignment 2" }))
    .toBeVisible();
  await expect
    .element(screen.getByRole("menuitemradio", { name: "College / CO520" }))
    .toBeVisible();
  await expect.element(screen.getByRole("menuitemradio", { name: "Garden" })).toBeVisible();
  await expect
    .element(screen.getByRole("menuitemradio", { name: "College", exact: true }))
    .toBeVisible();
});

it("labels a project by its title when it has no parent", async () => {
  const routeKey = "route-chip-flat";

  projects.current = [project("p-api", "api"), project("p-web", "web")];

  appAtomRegistry.set(draftProjectChoiceAtom(routeKey), {
    kind: "project",
    projectId: ProjectId.make("p-web"),
  });

  await using screen = await render(
    <AppAtomRegistryProvider>
      <ComposerProjectChip environmentId={ENV} routeKey={routeKey} />
    </AppAtomRegistryProvider>,
  );

  await expect.element(screen.getByRole("button", { name: "Project: web" })).toBeVisible();

  await userEvent.click(screen.getByRole("button", { name: "Project: web" }));
  await expect.element(screen.getByRole("menuitemradio", { name: "api" })).toBeVisible();
  await expect.element(screen.getByRole("menuitemradio", { name: "web" })).toBeVisible();
});

it("renders nothing when the environment has no real project", async () => {
  projects.current = [project("scratch", "Scratch", { isScratch: true })];

  await using screen = await render(
    <AppAtomRegistryProvider>
      <ComposerProjectChip environmentId={ENV} routeKey="route-chip-empty" />
    </AppAtomRegistryProvider>,
  );

  expect(screen.container.textContent).toBe("");
});
