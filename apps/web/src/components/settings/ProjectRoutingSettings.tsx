import type { EnvironmentId } from "@t3tools/contracts";
import { isSecretReference } from "@t3tools/contracts";
import { Predicate } from "effect";
import { useGT } from "gt-react";

import { ScopedSwitch } from "./ScopedSwitch";
import { SecretSourceInput, useSecretSources } from "./SecretSourceInput";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

function ProjectRoutingApiKeyInput({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const apiKey = useScopedSettings((settings) => settings.projectRouting.apiKey);
  const updateSettings = useUpdateScopedSettings();
  const sources = useSecretSources(environmentId);

  return (
    <div className="w-full @min-[32rem]/settings-row:w-72">
      <SecretSourceInput
        id="project-routing-api-key"
        size="sm"
        aria-label={gt("TypeSafe API key")}
        environmentId={environmentId}
        value={isSecretReference(apiKey) ? apiKey : ""}
        configured={Predicate.isString(apiKey) && apiKey !== ""}
        sources={sources}
        onCommit={(next) => updateSettings({ projectRouting: { apiKey: next.trim() } })}
        onSecretChange={(secret) => updateSettings({ projectRouting: { apiKey: secret ?? "" } })}
      />
    </div>
  );
}

export function ProjectRoutingSettings() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const { target } = useSettingsScope();
  const settings = useScopedSettings((all) => all.projectRouting);
  const updateSettings = useUpdateScopedSettings();
  const hasKey = isSecretReference(settings.apiKey) || settings.apiKey !== "";

  return (
    <SettingsSection id="chat-routing" title={gt("Chat routing")}>
      <SettingsRow
        serverScoped
        {...searchableSetting("project-routing")}
        settingKeys={["projectRouting"]}
        description={gt(
          "When you send a New chat, Jev, TypeSafe's decision model, picks the projects it is about and starts the thread there. Sends your message and a short description of each project (name, folder, recent thread titles and the start of its README) to TypeSafe.",
        )}
        control={
          <ScopedSwitch
            settingKeys={["projectRouting"]}
            checked={settings.enabled}
            onCheckedChange={(checked) =>
              updateSettings({ projectRouting: { enabled: Boolean(checked) } })
            }
            aria-label={gt("Route chats to projects")}
          />
        }
      />
      <SettingsRow
        serverScoped
        {...searchableSetting("project-routing-api-key")}
        settingKeys={["projectRouting"]}
        description={gt("Used to ask Jev. Stored on this server; it is never shown again.")}
        status={
          settings.enabled && !hasKey
            ? gt("Add a key to start routing. Until then New chats are sent as plain chats.")
            : undefined
        }
        control={
          target === null ? undefined : (
            <ProjectRoutingApiKeyInput environmentId={target.environmentId} />
          )
        }
      />
    </SettingsSection>
  );
}
