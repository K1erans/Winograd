import { DEFAULT_THREAD_LIST_FILTER } from "@t3tools/client-runtime/state/thread-list-filter";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { SidebarProvider } from "../ui/sidebar";
import { SidebarHiddenByFiltersRow, SidebarViewFilterMenu } from "./SidebarViewFilterMenu";

const state = vi.hoisted(() => ({ supported: new Array<string>() }));

vi.mock("../../state/organize", () => ({
  useOrganizeEnvironmentIds: () => state.supported,
}));

const local = EnvironmentId.make("local");
const remote = EnvironmentId.make("remote");

vi.mock(import("../../state/environments"), async (importOriginal) => ({
  ...(await importOriginal()),
  usePrimaryEnvironmentId: () => local,
}));

async function openMenu(
  show: "everything" | "chats" | "projects",
  supportedEnvironments: string[],
  machine: string | null = null,
) {
  state.supported = supportedEnvironments;
  const onOrganize = vi.fn();

  const screen = await render(
    <SidebarProvider defaultOpen>
      <SidebarViewFilterMenu
        filter={{ ...DEFAULT_THREAD_LIST_FILTER, show, environmentId: machine }}
        onFilterChange={() => {}}
        environments={[
          { environmentId: local, label: "Local" },
          { environmentId: remote, label: "Remote" },
        ]}
        active={false}
        onReset={() => {}}
        groupBy="topic"
        onGroupByChange={() => {}}
        onOrganize={onOrganize}
      />
    </SidebarProvider>,
  );

  await screen.getByRole("button", { name: "Filter threads" }).click();

  return { screen, onOrganize };
}

describe("SidebarHiddenByFiltersRow", () => {
  it("keeps Reset on the count's line at the narrowest sidebar width", async () => {
    await page.viewport(208, 600);

    await using screen = await render(
      <ul style={{ width: 208 }}>
        <SidebarHiddenByFiltersRow count={128} onReset={() => {}} />
      </ul>,
    );

    const label = screen.getByText("128 threads hidden by filters").element();
    const reset = screen.getByRole("button", { name: "Reset" }).element();

    const labelBox = label.getBoundingClientRect();
    const resetBox = reset.getBoundingClientRect();

    expect(resetBox.top).toBeLessThan(labelBox.bottom);
    expect(resetBox.left).toBeGreaterThan(labelBox.left);
  });
});

describe("SidebarViewFilterMenu Organize entry", () => {
  it("opens Organize on the page's default server from the Chats view", async () => {
    const { screen, onOrganize } = await openMenu("chats", ["local"]);
    await using _screen = screen;

    await page.getByRole("menuitem", { name: "Organize" }).click();

    expect(onOrganize).toHaveBeenCalledExactlyOnceWith(undefined);
  });

  it("is offered when only a server other than the primary has Organize", async () => {
    const { screen, onOrganize } = await openMenu("chats", ["remote"]);
    await using _screen = screen;

    await page.getByRole("menuitem", { name: "Organize" }).click();

    expect(onOrganize).toHaveBeenCalledExactlyOnceWith(undefined);
  });

  it("opens the server the Machine filter picks when it has Organize", async () => {
    const { screen, onOrganize } = await openMenu("chats", ["local", "remote"], "remote");
    await using _screen = screen;

    await page.getByRole("menuitem", { name: "Organize" }).click();

    expect(onOrganize).toHaveBeenCalledExactlyOnceWith(remote);
  });

  it("is not offered outside the Chats view", async () => {
    for (const show of ["everything", "projects"] as const) {
      const { screen } = await openMenu(show, ["local"]);
      await using _screen = screen;

      await expect.element(page.getByRole("menuitem", { name: "Reset to defaults" })).toBeVisible();
      await expect
        .element(page.getByRole("menuitem", { name: "Organize" }))
        .not.toBeInTheDocument();
    }
  });

  it("is not offered when no server has Organize", async () => {
    const { screen } = await openMenu("chats", []);
    await using _screen = screen;

    await expect.element(page.getByRole("menuitem", { name: "Reset to defaults" })).toBeVisible();
    await expect.element(page.getByRole("menuitem", { name: "Organize" })).not.toBeInTheDocument();
  });
});
