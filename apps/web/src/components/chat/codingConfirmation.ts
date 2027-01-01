import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2CodingConfirmation,
  OrchestrationV2CodingConfirmationRoute,
} from "@t3tools/contracts/orchestrationV2";
import type {
  ProjectSettingsOverrides,
  ServerSettings,
  ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope } from "../../state/session";

type ProjectOverridesPatch = NonNullable<ServerSettingsPatch["projectSettingsOverrides"]>;

export function unconfirmedProjectIds(
  settings: Pick<ServerSettings, "projectSettingsOverrides"> | null,
  projectIds: ReadonlyArray<ProjectId>,
): ReadonlyArray<ProjectId> {
  return projectIds.filter(
    (projectId) => settings?.projectSettingsOverrides[projectId]?.codingConfirmed !== true,
  );
}

/** Whole-entry replacement drops keys it omits, so each entry carries what is stored. */
export function buildCodingConfirmedPatch(
  settings: Pick<ServerSettings, "projectSettingsOverrides">,
  projectIds: ReadonlyArray<ProjectId>,
): ProjectOverridesPatch {
  return Object.fromEntries(
    projectIds.map((projectId) => [
      projectId,
      { ...settings.projectSettingsOverrides[projectId], codingConfirmed: true },
    ]),
  );
}

/** The entry without the confirmation, or null when nothing else is stored. */
export function withoutCodingConfirmed(
  entry: ProjectSettingsOverrides | undefined,
): ProjectSettingsOverrides | null {
  if (entry === undefined) return null;
  const { codingConfirmed: _confirmed, ...rest } = entry;

  return Object.keys(rest).length === 0 ? null : rest;
}

/** Only the projects that hold a confirmation, so a reset never rewrites an entry it does not change. */
export function buildCodingConfirmationResetPatch(
  settings: Pick<ServerSettings, "projectSettingsOverrides">,
  projectIds: ReadonlyArray<ProjectId>,
): ProjectOverridesPatch {
  return Object.fromEntries(
    projectIds.flatMap((projectId) =>
      settings.projectSettingsOverrides[projectId]?.codingConfirmed === undefined
        ? []
        : [[projectId, withoutCodingConfirmed(settings.projectSettingsOverrides[projectId])]],
    ),
  );
}

/** The target with the hold a New chat's first message needs, only while its project is unconfirmed. */
export function withCodingConfirmation<
  T extends {
    readonly projectId: ProjectId;
    readonly route: OrchestrationV2CodingConfirmationRoute;
  },
>(
  settings: Pick<ServerSettings, "projectSettingsOverrides"> | null,
  target: T,
): T & { readonly codingConfirmation?: OrchestrationV2CodingConfirmation } {
  return unconfirmedProjectIds(settings, [target.projectId]).length === 0
    ? target
    : { ...target, codingConfirmation: { route: target.route } };
}

/** Not awaited by Start: the held turn runs on the server's answer, not on this write. */
export function saveCodingConfirmation(environmentId: EnvironmentId, projectId: ProjectId) {
  const settings = appAtomRegistry.get(serverEnvironment.settingsValueAtom(environmentId));

  // Without the scope the card asks again next time on this connection.
  if (settings === null || !readEnvironmentScope(environmentId, AuthSettingsWriteScope)) return;

  void runAtomCommand(
    appAtomRegistry,
    serverEnvironment.updateSettings,
    {
      environmentId,
      input: {
        patch: { projectSettingsOverrides: buildCodingConfirmedPatch(settings, [projectId]) },
      },
    },
    { label: "coding confirmation save" },
  );
}
