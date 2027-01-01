import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  ORGANIZE_LOOKBACK_DAYS_DEFAULT,
  ORGANIZE_LOOKBACK_DAYS_MAX,
  ORGANIZE_LOOKBACK_DAYS_MIN,
} from "@t3tools/contracts/organize";
import { isSecretReference } from "@t3tools/contracts/settingsSecretValue";
import * as Predicate from "effect/Predicate";
import { useGT } from "gt-react";
import { useState } from "react";

import { Input } from "../ui/input";
import { ScopedSwitch } from "./ScopedSwitch";
import {
  cancelDaysField,
  commitDaysField,
  daysField,
  type DaysRange,
  editDaysField,
  failDaysField,
  syncDaysField,
} from "./SettingsPanels.logic";
import { SecretSourceInput, useSecretSources } from "./SecretSourceInput";
import { SettingResetButton, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

/** A whole number of days in `range`, saved when the edit ends (blur or Enter). */
export function DaysInput({
  value,
  range,
  ariaLabel,
  onCommit,
}: {
  readonly value: number;
  readonly range: DaysRange;
  readonly ariaLabel: string;
  readonly onCommit: (days: number, options: { onFailed: () => void }) => void;
}) {
  const [stored, setField] = useState(() => daysField(value));
  const field = syncDaysField(stored, value);

  if (field !== stored) setField(field);

  const commit = () => {
    const next = commitDaysField(field, range);
    setField(next.field);

    if (next.submit === null) return;
    const { revision } = next.field;
    onCommit(next.submit, {
      onFailed: () => setField((current) => failDaysField(current, revision)),
    });
  };

  return (
    <Input
      size="sm"
      type="number"
      min={range.min}
      max={range.max}
      className="w-full sm:w-24"
      value={field.draft}
      onChange={(event) => setField(editDaysField(field, event.target.value))}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) return;

        if (event.key === "Enter") commit();

        if (event.key === "Escape" && field.dirty) {
          // An unhandled Escape closes the settings page, and the blur that follows would save.
          event.preventDefault();
          event.stopPropagation();
          setField(cancelDaysField(field));
        }
      }}
      aria-label={ariaLabel}
    />
  );
}

const LOOKBACK_RANGE = { min: ORGANIZE_LOOKBACK_DAYS_MIN, max: ORGANIZE_LOOKBACK_DAYS_MAX };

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
        aria-label={gt`TypeSafe API key`}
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
    <SettingsSection id="chat-routing" title={gt`Chat routing`}>
      <SettingsRow
        serverScoped
        {...searchableSetting("project-routing")}
        settingKeys={["projectRouting"]}
        description={gt`When you send a New chat, Jev, TypeSafe's decision model, picks the project it is about and starts the thread there. Sends your message and a short description of each project (name, folder, recent thread titles and the start of its README) to TypeSafe.`}
        control={
          <ScopedSwitch
            settingKeys={["projectRouting"]}
            checked={settings.enabled}
            onCheckedChange={(checked) =>
              updateSettings({ projectRouting: { enabled: Boolean(checked) } })
            }
            aria-label={gt`Route chats to projects`}
          />
        }
      />
      <SettingsRow
        serverScoped
        {...searchableSetting("project-routing-api-key")}
        settingKeys={["projectRouting"]}
        description={gt`Used to ask Jev. Stored on this server; it is never shown again.`}
        status={
          settings.enabled && !hasKey
            ? gt`Add a key to start routing. Until then New chats are sent as plain chats.`
            : undefined
        }
        control={
          target === null ? undefined : (
            <ProjectRoutingApiKeyInput environmentId={target.environmentId} />
          )
        }
      />
      <SettingsRow
        serverScoped
        {...searchableSetting("organize-lookback")}
        settingKeys={["projectRouting"]}
        description={gt`Organize reads chats with activity in this many days when it looks for projects they could move to.`}
        resetAction={
          settings.lookbackDays !== ORGANIZE_LOOKBACK_DAYS_DEFAULT ? (
            <SettingResetButton
              ariaLabel={gt`Reset Organize lookback to default`}
              onClick={() =>
                updateSettings({ projectRouting: { lookbackDays: ORGANIZE_LOOKBACK_DAYS_DEFAULT } })
              }
            />
          ) : null
        }
        control={
          <DaysInput
            value={settings.lookbackDays}
            range={LOOKBACK_RANGE}
            ariaLabel={gt`Days Organize looks back`}
            onCommit={(days, options) =>
              updateSettings({ projectRouting: { lookbackDays: days } }, options)
            }
          />
        }
      />
    </SettingsSection>
  );
}
