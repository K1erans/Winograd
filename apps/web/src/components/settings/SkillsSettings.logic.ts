import { dedupeProviderSkillsByName } from "@t3tools/client-runtime/providerSkills";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderSkill } from "@t3tools/contracts/server";
import type { ServerSettings, ServerSettingsPatch } from "@t3tools/contracts/settings";

export type SkillChoice = "inherit" | "on" | "off";

type ProjectSettingsOverridesPatch = NonNullable<
  NonNullable<ServerSettingsPatch["projectSettingsOverrides"]>[ProjectId]
>;

export function skillLabel(skill: Pick<ServerProviderSkill, "name" | "displayName">): string {
  return skill.displayName ?? skill.name;
}

/** One row per skill name, in reading order. */
export function skillRowsForInstance(
  skills: ReadonlyArray<ServerProviderSkill>,
): ReadonlyArray<ServerProviderSkill> {
  return dedupeProviderSkillsByName(skills).toSorted((left, right) =>
    skillLabel(left).localeCompare(skillLabel(right)),
  );
}

/** Off writes `false`; back on removes the stored choice. */
export function buildMachineSkillTogglesPatch(
  instanceId: ProviderInstanceId,
  skillName: string,
  enabled: boolean,
): ServerSettingsPatch {
  return { skillToggles: { [instanceId]: { [skillName]: enabled ? null : false } } };
}

export function projectSkillChoice(
  settings: Pick<ServerSettings, "projectSettingsOverrides">,
  projectId: ProjectId,
  instanceId: ProviderInstanceId,
  skillName: string,
): SkillChoice {
  const stored = settings.projectSettingsOverrides[projectId]?.skillToggles?.[instanceId];

  if (stored === undefined || !Object.hasOwn(stored, skillName)) return "inherit";

  return stored[skillName] === false ? "off" : "on";
}

/**
 * Per project, sends the entry's other keys unchanged and only the one skill under `skillToggles`:
 * the server merges skill choices per skill, so a stale snapshot cannot drop another click's choice.
 * `null` returns the skill to inherit; the server drops entries left empty.
 */
export function buildProjectSkillTogglesPatch(
  settings: Pick<ServerSettings, "projectSettingsOverrides">,
  projectIds: readonly ProjectId[],
  instanceId: ProviderInstanceId,
  skillName: string,
  choice: SkillChoice,
): Record<ProjectId, ProjectSettingsOverridesPatch> {
  const patch: Record<ProjectId, ProjectSettingsOverridesPatch> = {};

  for (const projectId of projectIds) {
    const { skillToggles: _stored, ...rest } = settings.projectSettingsOverrides[projectId] ?? {};

    patch[projectId] = {
      ...rest,
      skillToggles: {
        [instanceId]: { [skillName]: choice === "inherit" ? null : choice === "on" },
      },
    };
  }

  return patch;
}
