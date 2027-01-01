import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { buildSidebarProjectSnapshots } from "../../sidebarProjectGrouping";
import { useEnvironments } from "../../state/environments";
import type { Project } from "../../types";
import { useOptionalSettingsScope } from "./SettingsScopeContext";
import { SettingsScopeSentence } from "./SettingsScopeSentence";

vi.mock("./SettingsScopeContext", { spy: true });

vi.mock("../../state/environments", { spy: true });

vi.mock("./useRenderedSettingsPathname", () => ({
  useRenderedSettingsPathname: () => "/settings/providers",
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

// Two courses, each with a CO510 inside.
const groups = buildSidebarProjectSnapshots({
  projects: [
    project("college", "College", null),
    project("co510", "CO510", "college"),
    project("other", "Other", null),
    project("other-co510", "CO510", "other"),
  ],
  settings: { sidebarProjectGroupingMode: "separate", sidebarProjectGroupingOverrides: {} },
  primaryEnvironmentId: environmentId,
  resolveEnvironmentLabel: () => null,
});

describe("settings project scope", () => {
  it("names sub-projects by their path", async () => {
    const chosen = groups.find((group) => group.id === "co510")!;

    // SAFETY: the sentence reads only these members of the scope context.
    vi.mocked(useOptionalSettingsScope).mockReturnValue({
      search: { project: chosen.projectKey },
      singleEnvironment: true,
      groups,
      selectScope: vi.fn(),
      scope: { kind: "project" },
    } as never);
    // SAFETY: one environment-less list; the sentence maps over it and reads nothing else.
    vi.mocked(useEnvironments).mockReturnValue({ environments: [] } as never);

    await using screen = await render(<SettingsScopeSentence />);

    const trigger = screen.getByRole("button", { name: "Project scope: College / CO510" });
    await expect.element(trigger).toBeVisible();

    await userEvent.click(trigger);
    await expect
      .element(page.getByRole("menuitemradio", { name: "College / CO510" }))
      .toBeVisible();
    await expect.element(page.getByRole("menuitemradio", { name: "Other / CO510" })).toBeVisible();
  });
});
