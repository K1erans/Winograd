import {
  CUSTOM_OPEN_PROFILE_MAX_ARGS,
  CUSTOM_OPEN_PROFILE_MAX_COUNT,
  CUSTOM_OPEN_PROFILE_NAME_MAX_LENGTH,
  dedupeCustomOpenProfiles,
  type CustomOpenProfile,
  type CustomOpenProfileId,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  PencilIcon,
  PlusIcon,
  TerminalIcon,
  Trash2Icon,
} from "lucide-react";
import { useId, useState } from "react";

import { persistClientSettingsUpdate, useClientSettings } from "~/hooks/useSettings";
import { randomUUID } from "~/lib/utils";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Textarea } from "../ui/textarea";
import {
  CUSTOM_OPEN_PROFILE_PRESETS,
  addCustomOpenProfile,
  deleteCustomOpenProfile,
  formatProfileArgsLines,
  formatProfileCommandPreview,
  moveCustomOpenProfile,
  parseProfileArgsLines,
  updateCustomOpenProfile,
  validateCustomOpenProfileDraft,
  type CustomOpenProfileDraft,
  type CustomOpenProfilePreset,
  type CustomOpenProfileValidationError,
} from "./CustomOpenProfilesSettings.logic";
import { SettingsRow, SettingsSection } from "./settingsLayout";

const EMPTY_DRAFT: CustomOpenProfileDraft = {
  name: "",
  command: "",
  argsText: "",
};

type EditorMode =
  | { readonly kind: "closed" }
  | { readonly kind: "add" }
  | { readonly kind: "edit"; readonly profileId: CustomOpenProfileId };

function draftFromProfile(profile: CustomOpenProfile): CustomOpenProfileDraft {
  return {
    name: profile.name,
    command: profile.command,
    argsText: formatProfileArgsLines(profile.args),
  };
}

function draftFromPreset(preset: CustomOpenProfilePreset): CustomOpenProfileDraft {
  return {
    name: preset.name,
    command: preset.command,
    argsText: formatProfileArgsLines(preset.args),
  };
}

function validationErrorMessage(
  error: CustomOpenProfileValidationError,
  gt: ReturnType<typeof useGT>,
): string {
  switch (error) {
    case "empty-name":
      return gt("Enter a profile name.");
    case "name-too-long":
      return gt("Profile names must be {max} characters or fewer.", {
        max: CUSTOM_OPEN_PROFILE_NAME_MAX_LENGTH,
      });
    case "empty-command":
      return gt("Enter an executable name or path.");
    case "command-invalid":
      return gt("Command cannot contain line breaks or control characters.");
    case "too-many-args":
      return gt("Profiles can include at most {max} arguments.", {
        max: CUSTOM_OPEN_PROFILE_MAX_ARGS,
      });
    case "arg-invalid":
      return gt("Arguments cannot contain null bytes or exceed the maximum length.");
  }
}

export function CustomOpenProfilesSettings() {
  const gt = useGT();
  const fieldIdPrefix = useId();
  const rawProfiles = useClientSettings((settings) => settings.customOpenProfiles);
  const profiles = dedupeCustomOpenProfiles(rawProfiles);

  const [mode, setMode] = useState<EditorMode>({ kind: "closed" });
  const [draft, setDraft] = useState<CustomOpenProfileDraft>(EMPTY_DRAFT);
  const [error, setError] = useState<CustomOpenProfileValidationError | null>(null);

  const canAddMore = profiles.length < CUSTOM_OPEN_PROFILE_MAX_COUNT;
  const previewArgs = parseProfileArgsLines(draft.argsText);

  const previewArgItems = (() => {
    const counts = new Map<string, number>();

    return previewArgs.map((arg) => {
      const nextCount = (counts.get(arg) ?? 0) + 1;
      counts.set(arg, nextCount);

      return { key: `${arg}\u0000${nextCount}`, arg };
    });
  })();

  const trimmedCommand = draft.command.trim();

  const openAddForm = () => {
    setMode({ kind: "add" });
    setDraft(EMPTY_DRAFT);
    setError(null);
  };

  const openEditForm = (profile: CustomOpenProfile) => {
    setMode({ kind: "edit", profileId: profile.id });
    setDraft(draftFromProfile(profile));
    setError(null);
  };

  const closeForm = () => {
    setMode({ kind: "closed" });
    setDraft(EMPTY_DRAFT);
    setError(null);
  };

  const applyPreset = (preset: CustomOpenProfilePreset) => {
    setDraft(draftFromPreset(preset));
    setError(null);
  };

  const handleSubmit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();

    const targetId = mode.kind === "edit" ? mode.profileId : `profile-${randomUUID()}`;
    const validated = validateCustomOpenProfileDraft(draft, targetId);

    if (!validated.ok) {
      setError(validated.error);

      return;
    }

    const nextProfile = validated.profile;

    void persistClientSettingsUpdate((current) => ({
      ...current,
      customOpenProfiles: [
        ...(mode.kind === "edit"
          ? updateCustomOpenProfile(
              dedupeCustomOpenProfiles(current.customOpenProfiles),
              nextProfile,
            )
          : addCustomOpenProfile(
              dedupeCustomOpenProfiles(current.customOpenProfiles),
              nextProfile,
            )),
      ],
    }));

    closeForm();
  };

  const handleMove = (id: CustomOpenProfileId, direction: "up" | "down") => {
    void persistClientSettingsUpdate((current) => ({
      ...current,
      customOpenProfiles: [
        ...moveCustomOpenProfile(
          dedupeCustomOpenProfiles(current.customOpenProfiles),
          id,
          direction,
        ),
      ],
    }));
  };

  const handleDelete = (id: CustomOpenProfileId) => {
    if (mode.kind === "edit" && mode.profileId === id) {
      closeForm();
    }

    void persistClientSettingsUpdate((current) => ({
      ...current,
      customOpenProfiles: [
        ...deleteCustomOpenProfile(dedupeCustomOpenProfiles(current.customOpenProfiles), id),
      ],
    }));
  };

  const nameInputId = `${fieldIdPrefix}-name`;
  const commandInputId = `${fieldIdPrefix}-command`;
  const argsInputId = `${fieldIdPrefix}-args`;

  return (
    <SettingsSection
      id="custom-open-profiles"
      title={gt("Custom terminals & editors")}
      headerAction={
        mode.kind === "closed" ? (
          <Button size="sm" variant="outline" disabled={!canAddMore} onClick={openAddForm}>
            <PlusIcon className="size-3.5" aria-hidden="true" />
            <T>Add profile</T>
          </Button>
        ) : null
      }
    >
      <SettingsRow
        title={<T>Local launch profiles</T>}
        devicePreference
        description={
          <T>
            Launch local folders and mirrors in terminal editors or shells. Stored on this device
            only and run without a shell using{" "}
            <code className="font-mono text-foreground">{"{path}"}</code> and{" "}
            <code className="font-mono text-foreground">{"{dir}"}</code>.
          </T>
        }
      >
        <div className="space-y-3 pt-2 pb-2">
          {profiles.length === 0 && mode.kind === "closed" ? (
            <p className="text-xs text-muted-foreground">
              <T>
                No custom profiles yet. Add one for Emacs, Neovim, Helix, or a custom shell to show
                it in the Open in menu and file context menus.
              </T>
            </p>
          ) : null}

          {profiles.length > 0 ? (
            <ul className="divide-y divide-border/60 rounded-lg border border-border/70">
              {profiles.map((profile, index) => (
                <li
                  key={profile.id}
                  className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5"
                >
                  <div className="flex min-w-0 flex-1 items-start gap-2.5">
                    <TerminalIcon
                      aria-hidden="true"
                      className="mt-0.5 size-4 shrink-0 text-muted-foreground"
                    />
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="truncate text-sm font-medium text-foreground">
                        {profile.name}
                      </div>
                      <div className="truncate font-mono text-xs text-muted-foreground">
                        {formatProfileCommandPreview(profile)}
                      </div>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <Button
                      size="icon-xs"
                      variant="ghost-muted"
                      aria-label={gt("Move {name} up", { name: profile.name })}
                      disabled={index === 0}
                      onClick={() => handleMove(profile.id, "up")}
                    >
                      <ArrowUpIcon aria-hidden="true" />
                    </Button>
                    <Button
                      size="icon-xs"
                      variant="ghost-muted"
                      aria-label={gt("Move {name} down", { name: profile.name })}
                      disabled={index === profiles.length - 1}
                      onClick={() => handleMove(profile.id, "down")}
                    >
                      <ArrowDownIcon aria-hidden="true" />
                    </Button>
                    <Button
                      size="icon-xs"
                      variant="ghost-muted"
                      aria-label={gt("Edit {name}", { name: profile.name })}
                      onClick={() => openEditForm(profile)}
                    >
                      <PencilIcon aria-hidden="true" />
                    </Button>
                    <Button
                      size="icon-xs"
                      variant="ghost-destructive"
                      aria-label={gt("Delete {name}", { name: profile.name })}
                      onClick={() => handleDelete(profile.id)}
                    >
                      <Trash2Icon aria-hidden="true" />
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
          ) : null}

          {mode.kind !== "closed" ? (
            <form
              onSubmit={handleSubmit}
              className="space-y-3 rounded-lg border border-border/70 bg-muted/20 p-3"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h4 className="text-xs font-medium text-foreground">
                  {mode.kind === "edit" ? <T>Edit profile</T> : <T>New profile</T>}
                </h4>
                {mode.kind === "add" ? (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-xs text-muted-foreground">
                      <T>Examples:</T>
                    </span>
                    {CUSTOM_OPEN_PROFILE_PRESETS.map((preset) => (
                      <Button
                        key={preset.name}
                        size="xs"
                        variant="outline"
                        onClick={() => applyPreset(preset)}
                      >
                        {preset.name}
                      </Button>
                    ))}
                  </div>
                ) : null}
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor={nameInputId}>
                    <T>Profile name</T>
                  </Label>
                  <Input
                    id={nameInputId}
                    size="sm"
                    value={draft.name}
                    placeholder={
                      // oxlint-disable-next-line t3code/no-untranslated-copy -- editor product name used as an example placeholder
                      "Emacs"
                    }
                    onChange={(event) => {
                      setDraft({ ...draft, name: event.target.value });
                      setError(null);
                    }}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor={commandInputId}>
                    <T>Command</T>
                  </Label>
                  <Input
                    id={commandInputId}
                    size="sm"
                    font="mono"
                    value={draft.command}
                    placeholder="ghostty"
                    onChange={(event) => {
                      setDraft({ ...draft, command: event.target.value });
                      setError(null);
                    }}
                  />
                </div>
              </div>

              <div className="space-y-1.5">
                <Label htmlFor={argsInputId}>
                  <T>Arguments</T>
                </Label>
                <Textarea
                  id={argsInputId}
                  size="sm"
                  rows={4}
                  value={draft.argsText}
                  placeholder={
                    // oxlint-disable-next-line t3code/no-untranslated-copy -- CLI arguments template example
                    "-e\nemacs\n-nw\n{path}"
                  }
                  onChange={(event) => {
                    setDraft({ ...draft, argsText: event.target.value });
                    setError(null);
                  }}
                />
                <p className="text-xs text-muted-foreground">
                  <T>
                    One argument per line. Use <code className="font-mono">{"{path}"}</code> for the
                    target file or folder, or <code className="font-mono">{"{dir}"}</code> for its
                    folder.
                  </T>
                </p>
              </div>

              {trimmedCommand.length > 0 ? (
                <div className="space-y-1">
                  <div className="text-xs text-muted-foreground">
                    {gt(
                      "{count, plural, one {Argv preview ({count} arg)} other {Argv preview ({count} args)}}",
                      { count: previewArgs.length },
                    )}
                  </div>
                  <div className="flex flex-wrap gap-1 font-mono text-xs">
                    <span className="rounded bg-muted px-1.5 py-0.5 text-foreground">
                      {trimmedCommand}
                    </span>
                    {previewArgItems.map((item) => (
                      <span
                        key={item.key}
                        className="rounded bg-muted px-1.5 py-0.5 text-muted-foreground"
                      >
                        {item.arg}
                      </span>
                    ))}
                  </div>
                </div>
              ) : null}

              {error !== null ? (
                <p role="alert" className="text-xs text-destructive">
                  {validationErrorMessage(error, gt)}
                </p>
              ) : null}

              <div className="flex items-center justify-end gap-2">
                <Button size="sm" variant="ghost" onClick={closeForm}>
                  <T>Cancel</T>
                </Button>
                <Button size="sm" type="submit">
                  {mode.kind === "edit" ? <T>Save changes</T> : <T>Save profile</T>}
                </Button>
              </div>
            </form>
          ) : null}
        </div>
      </SettingsRow>
    </SettingsSection>
  );
}
