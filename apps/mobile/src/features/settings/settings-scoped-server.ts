import {
  isManagedSettingPath,
  isNullableProjectSettingsOverride,
  PROJECT_SCOPED_SERVER_SETTING_KEYS,
  type EnvironmentId,
  type ProjectId,
  type ProjectScopedServerSettingKey,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import type { Types } from "effect";
import {
  clearProjectSettingsOverrides,
  resolveProjectSettings,
} from "@t3tools/shared/projectSettings";

import { msg } from "gt-react-native";

import { m, type MessageResolver } from "../../i18n/messages";
import type { SettingsTarget } from "./settings-environment-filter";

export interface ScopedMobileSettingsTarget {
  readonly environment: SettingsTarget;
  readonly projectId: ProjectId | null;
  readonly settings: ServerSettings;
  readonly sources: ReturnType<typeof resolveProjectSettings>["sources"];
}

/**
 * "Managed by <organization>." when any target's policy locks `path`: the server refuses the
 * whole write then, so the control is managed for the selection.
 */
export function managedSettingReason(
  targets: readonly ScopedMobileSettingsTarget[],
  paths: readonly string[],
  resolve: MessageResolver = m,
): string | undefined {
  const policy = targets
    .map((target) => target.environment.serverConfig.managedPolicy)
    .find((candidate) => paths.some((path) => isManagedSettingPath(candidate, path)));

  return policy === undefined
    ? undefined
    : resolve(msg("Managed by {organization}.", { organization: policy.organization }));
}

export function resolveMobileSettingsTargets(
  environments: readonly SettingsTarget[],
  members: readonly { readonly environmentId: EnvironmentId; readonly id: ProjectId }[] | null,
): readonly ScopedMobileSettingsTarget[] {
  if (members === null) {
    return environments.map((environment) => ({
      environment,
      projectId: null,
      ...resolveProjectSettings(environment.serverConfig.settings, null),
    }));
  }

  const byId = new Map(environments.map((environment) => [environment.environmentId, environment]));

  return members.flatMap((member) => {
    const environment = byId.get(member.environmentId);

    if (!environment) return [];

    return [
      {
        environment,
        projectId: member.id,
        ...resolveProjectSettings(environment.serverConfig.settings, member.id),
      },
    ];
  });
}

type ProjectOverridesPatch = Types.Mutable<
  NonNullable<ServerSettingsPatch["projectSettingsOverrides"]>
>;

function isProjectScopedKey(key: string): key is ProjectScopedServerSettingKey {
  return PROJECT_SCOPED_SERVER_SETTING_KEYS.some((scopedKey) => scopedKey === key);
}

export function planMobileScopedSettingsPatch(
  targets: readonly ScopedMobileSettingsTarget[],
  projectSelected: boolean,
  patch: ServerSettingsPatch,
) {
  if (!projectSelected) {
    return targets.map((target) => ({ environmentId: target.environment.environmentId, patch }));
  }

  const keys = Object.keys(patch);

  if (keys.some((key) => !isProjectScopedKey(key))) return [];
  const writes = new Map<EnvironmentId, ProjectOverridesPatch>();

  for (const target of targets) {
    if (target.projectId === null) continue;

    const current =
      target.environment.serverConfig.settings.projectSettingsOverrides[target.projectId] ?? {};

    const next = new Map<string, unknown>(Object.entries(current));

    for (const [key, value] of Object.entries(patch)) {
      if (value === null && isProjectScopedKey(key) && !isNullableProjectSettingsOverride(key)) {
        next.delete(key);
      } else {
        next.set(key, value);
      }
    }

    const overrides = writes.get(target.environment.environmentId) ?? {};
    // SAFETY: the project's stored overrides with only project-scoped patch values applied.
    overrides[target.projectId] = Object.fromEntries(next) as ProjectOverridesPatch[ProjectId];
    writes.set(target.environment.environmentId, overrides);
  }

  return [...writes].map(([environmentId, projectSettingsOverrides]) => {
    const patch: ServerSettingsPatch = { projectSettingsOverrides };

    return { environmentId, patch };
  });
}

export function uniformMobileSetting<K extends keyof ServerSettings>(
  targets: readonly Pick<ScopedMobileSettingsTarget, "settings">[],
  key: K,
): ServerSettings[K] | null {
  const reference = targets[0];

  if (!reference) return null;
  const value = reference.settings[key];

  return targets.every((target) => target.settings[key] === value) ? value : null;
}

export function planMobileScopedSettingsClear(
  targets: readonly ScopedMobileSettingsTarget[],
  keys: readonly ProjectScopedServerSettingKey[],
) {
  const writes = new Map<EnvironmentId, ProjectOverridesPatch>();

  for (const target of targets) {
    if (target.projectId === null) continue;
    const overrides = writes.get(target.environment.environmentId) ?? {};
    overrides[target.projectId] = clearProjectSettingsOverrides(
      target.environment.serverConfig.settings,
      target.projectId,
      keys,
    );
    writes.set(target.environment.environmentId, overrides);
  }

  return [...writes].map(([environmentId, projectSettingsOverrides]) => {
    const patch: ServerSettingsPatch = { projectSettingsOverrides };

    return { environmentId, patch };
  });
}
