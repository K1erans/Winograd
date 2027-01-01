import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider, ServerProviderSkill } from "@t3tools/contracts/server";
import { DEFAULT_UNIFIED_SETTINGS, type UnifiedSettings } from "@t3tools/contracts/settings";
import type * as Atom from "effect/reactivity/Atom";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../../test/render";

// SAFETY: hoisted placeholders widen their initial null; the mock factories and setup() assign them.
const state = vi.hoisted(() => ({
  providers: null as Atom.Writable<ReadonlyArray<ServerProvider>> | null,
  settings: null as UnifiedSettings | null,
  scope: null as object | null,
  updateSettings: vi.fn(),
}));

vi.mock(import("../../state/server"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  const providers = Atom.make<ReadonlyArray<ServerProvider>>([]).pipe(Atom.keepAlive);
  state.providers = providers;

  // SAFETY: partial test double; `never` lets the stub stand in for the real export's wider type.
  return { ...(await original()), providersIgnoringCheckedAtAtom: (() => providers) as never };
});

// SAFETY: partial test double; `never` lets the stub stand in for the real export's wider type.
vi.mock(import("../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  useEnvironmentSettings: (() => state.settings) as never,
  useUpdateEnvironmentSettings: (() => state.updateSettings) as never,
}));

// SAFETY: partial test double; `never` lets the stub stand in for the real export's wider type.
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: (() => true) as never,
}));

// SAFETY: partial test double; `never` lets the stub stand in for the real export's wider type.
vi.mock(import("./SettingsScopeContext"), async (original) => ({
  ...(await original()),
  useSettingsScope: (() => state.scope) as never,
}));

vi.mock(import("../chat/useProviderWorkspaceSnapshotRefresh"), () => ({
  useProviderWorkspaceSnapshotRefresh: () => ({ refresh: () => {}, scanning: false }),
}));

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { SkillsSettingsPanel } from "./SkillsSettings";

const environmentId = EnvironmentId.make("skills-device");
const projectId = ProjectId.make("skills-project");
const codexId = ProviderInstanceId.make("codex");
const claudeId = ProviderInstanceId.make("claudeAgent");

const skill = (name: string, fields: Partial<ServerProviderSkill> = {}): ServerProviderSkill => ({
  name,
  path: `/skills/${name}/SKILL.md`,
  enabled: true,
  ...fields,
});

function provider(
  instanceId: ProviderInstanceId,
  driver: string,
  skills: ReadonlyArray<ServerProviderSkill>,
  supportsSkillToggles: true | undefined,
): ServerProvider {
  return {
    instanceId,
    driver: ProviderDriverKind.make(driver),
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-07-24T12:00:00.000Z",
    models: [],
    slashCommands: [],
    skills,
    supportsSkillToggles,
  };
}

const environment = {
  environmentId,
  serverConfig: { cwd: "/ws/app", environment: { capabilities: { skillToggles: true } } },
};

async function setup(scope: "machine" | "project", settings: Partial<UnifiedSettings> = {}) {
  await page.viewport(1280, 900);
  state.settings = { ...DEFAULT_UNIFIED_SETTINGS, ...settings };
  state.updateSettings.mockReset();

  state.scope = {
    environment,
    scope:
      scope === "project"
        ? { kind: "project", members: [{ id: projectId, environmentId, workspaceRoot: "/ws/app" }] }
        : { kind: "environment", members: [] },
  };

  await act(async () => {
    appAtomRegistry.set(state.providers!, [
      provider(
        codexId,
        "codex",
        [skill("pdf", { displayName: "PDF" }), skill("docx"), skill("legacy", { enabled: false })],
        true,
      ),
      provider(claudeId, "claudeAgent", [skill("notes")], undefined),
    ]);
  });
}

const panel = (
  <RegistryContext.Provider value={appAtomRegistry}>
    <SkillsSettingsPanel />
  </RegistryContext.Provider>
);

it("switches a skill off and back on for the machine, and offers no switch where it cannot be enforced", async () => {
  await setup("machine", { skillToggles: { [codexId]: { docx: false } } });
  await using _screen = await render(panel);

  const pdf = page.getByRole("switch", { name: "PDF" });
  const docx = page.getByRole("switch", { name: "docx" });
  await expect.element(pdf).toBeChecked();
  await expect.element(docx).not.toBeChecked();
  await expect.element(page.getByText("Turned off in the provider's own settings.")).toBeVisible();
  await expect.element(page.getByText("Skills can't be turned off for Claude here.")).toBeVisible();
  expect(page.getByRole("switch").elements()).toHaveLength(2);

  await userEvent.click(pdf);
  expect(state.updateSettings).toHaveBeenLastCalledWith({
    skillToggles: { [codexId]: { pdf: false } },
  });

  await userEvent.click(docx);
  expect(state.updateSettings).toHaveBeenLastCalledWith({
    skillToggles: { [codexId]: { docx: null } },
  });
});

it("shows inherit, on and off for a project, and inherit sends null for that skill", async () => {
  await setup("project", {
    skillToggles: { [codexId]: { docx: false } },
    projectSettingsOverrides: { [projectId]: { skillToggles: { [codexId]: { pdf: false } } } },
  });

  await using _screen = await render(panel);

  const pdf = page.getByRole("group", { name: "PDF" });
  const docx = page.getByRole("group", { name: "docx" });
  await expect
    .element(pdf.getByRole("button", { name: "Off" }))
    .toHaveAttribute("aria-pressed", "true");
  await expect.element(pdf.getByRole("button", { name: "Inherit (on)" })).toBeVisible();
  await expect
    .element(docx.getByRole("button", { name: "Inherit (off)" }))
    .toHaveAttribute("aria-pressed", "true");

  await userEvent.click(pdf.getByRole("button", { name: "Inherit (on)" }));
  expect(state.updateSettings).toHaveBeenLastCalledWith({
    projectSettingsOverrides: { [projectId]: { skillToggles: { [codexId]: { pdf: null } } } },
  });

  await userEvent.click(docx.getByRole("button", { name: "On" }));
  expect(state.updateSettings).toHaveBeenLastCalledWith({
    projectSettingsOverrides: {
      [projectId]: { skillToggles: { [codexId]: { docx: true } } },
    },
  });
});
