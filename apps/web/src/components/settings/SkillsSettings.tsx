import { useAtomValue } from "@effect/atom-react";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderSkill } from "@t3tools/contracts/server";
import { resolveSkillEnabled } from "@t3tools/contracts/settings";
import type { UnifiedSettings } from "@t3tools/contracts/settings";
import {
  type ProviderSkillSourceKind,
  resolveProviderSkillSourceKind,
  resolveProviderSkillsForCwd,
} from "@t3tools/client-runtime/providerSkills";
import { msg, T, useGT, useMessages, type Msg } from "gt-react";

import { useEnvironmentSettings, useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { deriveProviderInstanceEntries, type ProviderInstanceEntry } from "../../providerInstances";
import type { EnvironmentPresentation } from "../../state/environments";
import { providersIgnoringCheckedAtAtom } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { useProviderWorkspaceSnapshotRefresh } from "../chat/useProviderWorkspaceSnapshotRefresh";
import { Badge } from "../ui/badge";
import { Switch } from "../ui/switch";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { useSettingsScope } from "./SettingsScopeContext";
import {
  buildMachineSkillTogglesPatch,
  buildProjectSkillTogglesPatch,
  projectSkillChoice,
  skillLabel,
  skillRowsForInstance,
  type SkillChoice,
} from "./SkillsSettings.logic";
import { SettingsPageContainer, SettingsSection } from "./settingsLayout";

const SKILL_SOURCE_LABELS: Readonly<Record<ProviderSkillSourceKind, string | Msg | null>> = {
  app: msg({ context: "where a skill comes from" })`Plugin`,
  repo: msg({ context: "where a skill comes from" })`Repository`,
  project: msg({ context: "where a skill comes from" })`Project`,
  personal: msg({ context: "where a skill comes from" })`Personal`,
  system: msg({ context: "where a skill comes from" })`Built in`,
  other: null,
};

interface ScopeProject {
  readonly id: ProjectId;
  readonly workspaceRoot: string;
}

const NO_PROJECTS: readonly ScopeProject[] = [];

export function SkillsSettingsPanel() {
  const gt = useGT();
  const { environment, scope } = useSettingsScope();

  if (!environment) {
    return (
      <SettingsPageContainer>
        <p className="px-3 text-sm text-muted-foreground sm:px-4">
          {gt`Connect an environment to manage its skills.`}
        </p>
      </SettingsPageContainer>
    );
  }

  const projects =
    scope.kind === "project" || scope.kind === "checkout"
      ? scope.members.filter((member) => member.environmentId === environment.environmentId)
      : NO_PROJECTS;

  return (
    <SettingsPageContainer>
      <EnvironmentSkillsSettings
        key={environment.environmentId}
        environment={environment}
        projects={projects}
      />
    </SettingsPageContainer>
  );
}

function SkillCatalogLoader({
  environmentId,
  instanceId,
  cwd,
}: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly cwd: string;
}) {
  useProviderWorkspaceSnapshotRefresh({ environmentId, gitCwd: cwd, instanceId });

  return null;
}

function EnvironmentSkillsSettings({
  environment,
  projects,
}: {
  readonly environment: EnvironmentPresentation;
  readonly projects: readonly ScopeProject[];
}) {
  const gt = useGT();
  const { environmentId } = environment;
  const settings = useEnvironmentSettings(environmentId);
  const providers = useAtomValue(providersIgnoringCheckedAtAtom(environmentId));
  const canWrite = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const updateSettings = useUpdateEnvironmentSettings(environmentId);

  if (environment.serverConfig?.environment.capabilities.skillToggles !== true) {
    return (
      <p className="px-3 text-sm text-muted-foreground sm:px-4">
        {gt`This server can't turn skills off yet. Update it to manage skills here.`}
      </p>
    );
  }

  const project = projects[0];
  const projectIds = projects.map((candidate) => candidate.id);
  const serverCwd = environment.serverConfig.cwd;
  const entries = deriveProviderInstanceEntries(providers).filter((entry) => entry.enabled);

  const groups = entries.flatMap((entry) => {
    const skills = resolveProviderSkillsForCwd(entry.snapshot, project?.workspaceRoot);
    const rows = skillRowsForInstance(skills);

    return rows.length > 0 ? [{ entry, rows }] : [];
  });

  return (
    <>
      <p className="max-w-2xl px-3 text-sm text-muted-foreground sm:px-4">
        <T>
          Skills you turn off disappear from the composer right away and are kept from the agent in
          sessions T3 starts. Agents in sessions that are already running keep their skills until
          the session restarts, and the provider's CLI used outside T3 is unaffected.
        </T>
      </p>
      {entries.map((entry) => {
        const { snapshot } = entry;

        // A catalog the client has not loaded yet arrives with the next workspace snapshot.
        const catalogCwd =
          snapshot.supportsSkillToggles !== true
            ? null
            : (project?.workspaceRoot ??
              (snapshot.catalogDigest !== undefined &&
              snapshot.loadedCatalogDigest !== snapshot.catalogDigest
                ? serverCwd
                : null));

        return catalogCwd === null ? null : (
          <SkillCatalogLoader
            key={entry.instanceId}
            environmentId={environmentId}
            instanceId={entry.instanceId}
            cwd={catalogCwd}
          />
        );
      })}
      {groups.length === 0 ? (
        <p className="px-3 text-sm text-muted-foreground sm:px-4">{gt`No skills found.`}</p>
      ) : null}
      {groups.map(({ entry, rows }) => (
        <SkillsInstanceGroup
          key={entry.instanceId}
          entry={entry}
          skills={rows}
          settings={settings}
          project={project}
          canWrite={canWrite}
          onMachineChange={(skillName, enabled) =>
            updateSettings(buildMachineSkillTogglesPatch(entry.instanceId, skillName, enabled))
          }
          onProjectChange={(skillName, choice) =>
            updateSettings({
              projectSettingsOverrides: buildProjectSkillTogglesPatch(
                settings,
                projectIds,
                entry.instanceId,
                skillName,
                choice,
              ),
            })
          }
        />
      ))}
    </>
  );
}

function SkillsInstanceGroup({
  entry,
  skills,
  settings,
  project,
  canWrite,
  onMachineChange,
  onProjectChange,
}: {
  readonly entry: ProviderInstanceEntry;
  readonly skills: ReadonlyArray<ServerProviderSkill>;
  readonly settings: UnifiedSettings;
  readonly project: ScopeProject | undefined;
  readonly canWrite: boolean;
  readonly onMachineChange: (skillName: string, enabled: boolean) => void;
  readonly onProjectChange: (skillName: string, choice: SkillChoice) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { instanceId, displayName } = entry;
  const supportsToggles = entry.snapshot.supportsSkillToggles === true;

  return (
    <SettingsSection
      title={displayName}
      icon={
        <ProviderInstanceIcon
          driverKind={entry.driverKind}
          displayName={displayName}
          accentColor={entry.accentColor}
          acpRegistryIconUrl={entry.acpRegistryIconUrl}
          showBadge={Boolean(entry.accentColor)}
          className="size-5"
          iconClassName="size-4 text-foreground/80"
        />
      }
    >
      {!supportsToggles ? (
        <p className="px-3 py-3 text-xs text-muted-foreground sm:px-4">
          {gt`Skills can't be turned off for ${{ provider: displayName }} here.`}
        </p>
      ) : (
        skills.map((skill) => {
          const label = skillLabel(skill);
          const description = skill.shortDescription ?? skill.description;
          const sourceLabel = SKILL_SOURCE_LABELS[resolveProviderSkillSourceKind(skill)];
          const inherited = resolveSkillEnabled(settings, null, instanceId, skill.name);

          const control = !skill.enabled ? null : project ? (
            <ToggleGroup
              aria-label={label}
              disabled={!canWrite}
              value={[projectSkillChoice(settings, project.id, instanceId, skill.name)]}
              onValueChange={(next) => {
                const [choice] = next;

                if (choice === "inherit" || choice === "on" || choice === "off") {
                  onProjectChange(skill.name, choice);
                }
              }}
            >
              <Toggle value="inherit">{inherited ? gt`Inherit (on)` : gt`Inherit (off)`}</Toggle>
              <Toggle value="on">{gt({ context: "skill setting" })`On`}</Toggle>
              <Toggle value="off">{gt({ context: "skill setting" })`Off`}</Toggle>
            </ToggleGroup>
          ) : (
            <Switch
              aria-label={label}
              disabled={!canWrite}
              checked={inherited}
              onCheckedChange={(checked) => onMachineChange(skill.name, checked)}
            />
          );

          return (
            <div
              key={skill.name}
              data-slot="settings-row"
              className="flex items-center justify-between gap-4 px-3 py-3 sm:px-4"
            >
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex min-h-5 items-center gap-2">
                  <h3
                    className={cn(
                      "truncate text-sm font-medium",
                      skill.enabled ? "text-foreground" : "text-muted-foreground",
                    )}
                  >
                    {label}
                  </h3>
                  {sourceLabel === null ? null : (
                    <Badge variant="outline" size="sm">
                      {m(sourceLabel)}
                    </Badge>
                  )}
                </div>
                {description === undefined ? null : (
                  <p className="line-clamp-2 max-w-2xl text-xs leading-normal text-muted-foreground">
                    {description}
                  </p>
                )}
                {skill.enabled ? null : (
                  <p className="text-xs text-muted-foreground">
                    {gt`Turned off in the provider's own settings.`}
                  </p>
                )}
              </div>
              {control === null ? null : <div className="shrink-0">{control}</div>}
            </div>
          );
        })
      )}
    </SettingsSection>
  );
}
