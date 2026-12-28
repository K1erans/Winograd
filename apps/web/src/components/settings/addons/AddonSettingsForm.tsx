import type {
  AddonId,
  AddonSetSettingsInput,
  AddonSettingsForm as AddonSettingsFormValues,
  AddonSettingValue,
  EnvironmentId,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { Predicate } from "effect";
import { useId, useState } from "react";

import { useSetAddonSettings } from "../../../addons/hooks";
import { formatEnvironmentQueryError } from "../../../state/query";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import { DraftInput } from "../../ui/draft-input";
import { Input } from "../../ui/input";
import { NumberField, NumberFieldGroup, NumberFieldInput } from "../../ui/number-field";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../../ui/select";
import { Switch } from "../../ui/switch";
import { Textarea } from "../../ui/textarea";
import { commitNumberFieldOnEnter } from "../commitNumberFieldOnEnter";
import { SettingsGroup } from "../SettingsGroup";
import { SettingsRow } from "../settingsLayout";
import {
  secretClear,
  secretReplacement,
  settingChange,
  numberValue,
  stringValue,
  booleanValue,
  type SettingJson,
} from "./addons.logic";

const NO_GROUPING: Intl.NumberFormatOptions = { useGrouping: false };

/** One native control per declared setting. Each saves on its own, so the app reflects it at once. */
export function AddonSettingsForm({
  environmentId,
  form,
  canEdit,
}: {
  readonly environmentId: EnvironmentId;
  readonly form: AddonSettingsFormValues;
  readonly canEdit: boolean;
}) {
  return (
    <SettingsGroup className="my-2">
      {form.values.map((setting) => (
        <SettingField
          key={setting.key}
          environmentId={environmentId}
          addonId={form.addonId}
          setting={setting}
          canEdit={canEdit}
        />
      ))}
    </SettingsGroup>
  );
}

function useSettingSaver(environmentId: EnvironmentId) {
  const m = useMessages();
  const save = useSetAddonSettings();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  /** Resolves true when it saved, or when there was nothing to save. */
  const commit = async (patch: AddonSetSettingsInput | null) => {
    if (patch === null) return true;
    setSaving(true);
    setError(null);
    const result = await save({ environmentId, input: patch });
    setSaving(false);

    if (Predicate.isTagged(result, "Failure")) {
      setError(formatEnvironmentQueryError(result.cause, m));

      return false;
    }

    if (!result.value.ok) {
      setError(result.value.message);

      return false;
    }

    return true;
  };

  return { saving, error, commit };
}

function SettingField({
  environmentId,
  addonId,
  setting,
  canEdit,
}: {
  readonly environmentId: EnvironmentId;
  readonly addonId: AddonId;
  readonly setting: AddonSettingValue;
  readonly canEdit: boolean;
}) {
  const { saving, error, commit } = useSettingSaver(environmentId);
  const { field } = setting;
  const disabled = !canEdit || saving;

  const control =
    field.kind === "secret" ? (
      <SecretControl addonId={addonId} setting={setting} disabled={disabled} commit={commit} />
    ) : (
      <ValueControl addonId={addonId} setting={setting} disabled={disabled} commit={commit} />
    );

  return (
    <SettingsRow
      title={field.label}
      description={field.description}
      status={
        error === null ? undefined : (
          <span role="alert" className="text-destructive-foreground">
            {error}
          </span>
        )
      }
      control={control}
    />
  );
}

interface ControlProps {
  readonly addonId: AddonId;
  readonly setting: AddonSettingValue;
  readonly disabled: boolean;
  readonly commit: (patch: AddonSetSettingsInput | null) => Promise<boolean>;
}

function ValueControl({ addonId, setting, disabled, commit }: ControlProps) {
  const gt = useGT();
  const { field } = setting;
  const save = (next: SettingJson) => void commit(settingChange(addonId, setting, next));

  const selected = field.kind === "select" ? stringValue(setting) || null : null;

  switch (field.kind) {
    case "boolean":
      return (
        <Switch
          checked={booleanValue(setting)}
          disabled={disabled}
          aria-label={field.label}
          onCheckedChange={(checked) => save(checked)}
        />
      );
    case "select":
      return (
        <Select
          value={selected}
          disabled={disabled}
          onValueChange={(next) => {
            if (next !== null) save(next);
          }}
        >
          <SelectTrigger size="sm" className="w-full sm:w-40" aria-label={field.label}>
            <SelectValue>{(selected: string | null) => selected ?? gt`Choose…`}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {field.options.map((option) => (
              <SelectItem key={option} hideIndicator value={option}>
                {option}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      );
    case "number":
      return (
        <div className="w-28">
          <NumberField
            value={numberValue(setting)}
            disabled={disabled}
            format={NO_GROUPING}
            size="sm"
            {...(field.min === undefined ? {} : { min: field.min })}
            {...(field.max === undefined ? {} : { max: field.max })}
            {...(field.step === undefined ? {} : { step: field.step })}
            onValueCommitted={(next) => save(next)}
          >
            <NumberFieldGroup>
              <NumberFieldInput aria-label={field.label} onKeyDown={commitNumberFieldOnEnter} />
            </NumberFieldGroup>
          </NumberField>
        </div>
      );
    case "text":
      return field.multiline === true ? (
        <MultilineText
          value={stringValue(setting)}
          label={field.label}
          placeholder={field.placeholder}
          disabled={disabled}
          onCommit={save}
        />
      ) : (
        <DraftInput
          className="w-full sm:w-64"
          size="sm"
          value={stringValue(setting)}
          disabled={disabled}
          spellCheck={false}
          autoComplete="off"
          aria-label={field.label}
          {...(field.placeholder === undefined ? {} : { placeholder: field.placeholder })}
          onCommit={save}
        />
      );
    case "secret":
      return null;
  }
}

function MultilineText({
  value,
  label,
  placeholder,
  disabled,
  onCommit,
}: {
  readonly value: string;
  readonly label: string;
  readonly placeholder: string | undefined;
  readonly disabled: boolean;
  readonly onCommit: (next: string) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);

  return (
    <Textarea
      className="w-full sm:w-72"
      rows={3}
      value={draft ?? value}
      disabled={disabled}
      spellCheck={false}
      aria-label={label}
      {...(placeholder === undefined ? {} : { placeholder })}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={() => {
        const next = draft;
        setDraft(null);

        if (next !== null && next !== value) onCommit(next);
      }}
    />
  );
}

/** The value never reaches the client: only whether one is stored, replaced or cleared here. */
function SecretControl({ addonId, setting, disabled, commit }: ControlProps) {
  const gt = useGT();
  const inputId = useId();
  const [typed, setTyped] = useState("");
  const isSet = setting.isSet === true;
  const replacement = secretReplacement(addonId, setting.key, typed);

  return (
    <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto sm:justify-end">
      <Badge variant={isSet ? "success" : "outline"}>{isSet ? gt`Set` : gt`Not set`}</Badge>
      <Input
        id={inputId}
        type="password"
        size="sm"
        className="w-full sm:w-48"
        value={typed}
        disabled={disabled}
        autoComplete="new-password"
        spellCheck={false}
        aria-label={setting.field.label}
        placeholder={isSet ? gt`Type to replace` : gt`Type to set`}
        onChange={(event) => setTyped(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || replacement === null) return;
          event.preventDefault();
          void commit(replacement).then((saved) => saved && setTyped(""));
        }}
      />
      <Button
        size="sm"
        variant="outline"
        disabled={disabled || replacement === null}
        onClick={() => void commit(replacement).then((saved) => saved && setTyped(""))}
      >
        {isSet ? <T>Replace</T> : <T>Save</T>}
      </Button>
      {isSet ? (
        <Button
          size="sm"
          variant="ghost"
          disabled={disabled}
          onClick={() => void commit(secretClear(addonId, setting.key))}
        >
          <T>Clear</T>
        </Button>
      ) : null}
    </div>
  );
}
