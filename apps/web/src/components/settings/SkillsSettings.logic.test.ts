import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderSkill } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import { describe, expect, it } from "vite-plus/test";

import {
  buildMachineSkillTogglesPatch,
  buildProjectSkillTogglesPatch,
  projectSkillChoice,
  skillRowsForInstance,
} from "./SkillsSettings.logic";

const projectId = ProjectId.make("project-a");
const siblingId = ProjectId.make("project-a-worktree");
const instanceId = ProviderInstanceId.make("codex");
const otherInstanceId = ProviderInstanceId.make("claudeAgent");

type Overrides = Pick<ServerSettings, "projectSettingsOverrides">;

describe("buildMachineSkillTogglesPatch", () => {
  it("turns a skill off with false and back on with null", () => {
    expect(buildMachineSkillTogglesPatch(instanceId, "pdf", false)).toEqual({
      skillToggles: { [instanceId]: { pdf: false } },
    });
    expect(buildMachineSkillTogglesPatch(instanceId, "pdf", true)).toEqual({
      skillToggles: { [instanceId]: { pdf: null } },
    });
  });
});

describe("buildProjectSkillTogglesPatch", () => {
  it.each([
    ["on", true],
    ["off", false],
    ["inherit", null],
  ] as const)(
    "sends only the %s choice for the skill and keeps the project's other overrides",
    (choice, value) => {
      const settings: Overrides = {
        projectSettingsOverrides: {
          [projectId]: {
            newWorktreesStartFromOrigin: true,
            providerInstances: { [instanceId]: { enabled: false } },
            skillToggles: { [otherInstanceId]: { docx: false } },
          },
        },
      };

      expect(
        buildProjectSkillTogglesPatch(settings, [projectId], instanceId, "pdf", choice),
      ).toEqual({
        [projectId]: {
          newWorktreesStartFromOrigin: true,
          providerInstances: { [instanceId]: { enabled: false } },
          skillToggles: { [instanceId]: { pdf: value } },
        },
      });
    },
  );

  it("never sends null for the whole entry, even when inheriting the last choice", () => {
    const settings: Overrides = {
      projectSettingsOverrides: {
        [projectId]: { skillToggles: { [instanceId]: { pdf: false } } },
      },
    };

    expect(
      buildProjectSkillTogglesPatch(settings, [projectId], instanceId, "pdf", "inherit"),
    ).toEqual({ [projectId]: { skillToggles: { [instanceId]: { pdf: null } } } });
  });

  it("writes each checkout of the project from its own entry", () => {
    const settings: Overrides = {
      projectSettingsOverrides: { [siblingId]: { newWorktreesStartFromOrigin: true } },
    };

    expect(
      buildProjectSkillTogglesPatch(settings, [projectId, siblingId], instanceId, "pdf", "off"),
    ).toEqual({
      [projectId]: { skillToggles: { [instanceId]: { pdf: false } } },
      [siblingId]: {
        newWorktreesStartFromOrigin: true,
        skillToggles: { [instanceId]: { pdf: false } },
      },
    });
  });

  it("keeps both choices when two clicks are built from the same stale snapshot", () => {
    const snapshot: ServerSettings = DEFAULT_SERVER_SETTINGS;

    const first = buildProjectSkillTogglesPatch(snapshot, [projectId], instanceId, "pdf", "off");
    const second = buildProjectSkillTogglesPatch(snapshot, [projectId], instanceId, "docx", "off");

    const applied = applyServerSettingsPatch(
      applyServerSettingsPatch(snapshot, { projectSettingsOverrides: first }),
      { projectSettingsOverrides: second },
    );

    expect(applied.projectSettingsOverrides[projectId]?.skillToggles).toEqual({
      [instanceId]: { pdf: false, docx: false },
    });
  });
});

describe("projectSkillChoice", () => {
  const settings: Overrides = {
    projectSettingsOverrides: {
      [projectId]: { skillToggles: { [instanceId]: { pdf: false, xlsx: true } } },
    },
  };

  it("reads inherit, on and off from the project's entry", () => {
    expect(projectSkillChoice(settings, projectId, instanceId, "docx")).toBe("inherit");
    expect(projectSkillChoice(settings, projectId, instanceId, "xlsx")).toBe("on");
    expect(projectSkillChoice(settings, projectId, instanceId, "pdf")).toBe("off");
    expect(projectSkillChoice(settings, projectId, otherInstanceId, "pdf")).toBe("inherit");
    expect(projectSkillChoice(settings, siblingId, instanceId, "pdf")).toBe("inherit");
  });
});

describe("skillRowsForInstance", () => {
  const skill = (name: string, displayName?: string): ServerProviderSkill => ({
    name,
    path: `/skills/${name}/SKILL.md`,
    enabled: true,
    displayName,
  });

  it("lists each name once, sorted by what the row shows", () => {
    expect(
      skillRowsForInstance([
        skill("b"),
        skill("a-skill", "Zeta"),
        skill("B"),
        skill("c", "Alpha"),
      ]).map((row) => row.name),
    ).toEqual(["c", "b", "a-skill"]);
  });
});
