import type {
  AddonContributions,
  AddonId,
  AddonLoadState,
  AddonLogLine,
  AddonSetSettingsInput,
  AddonSettingValue,
} from "@t3tools/contracts";
import { Predicate } from "effect";
import { msg, part, plural } from "gt-react";

import { m, type MessageResolver } from "~/i18n/messages";

export type SettingJson = AddonSettingValue["value"];

export interface AddonStateView {
  readonly label: string;
  readonly variant: "success" | "outline" | "error";
  /** An error's message, with its line when the add-on's file says where. */
  readonly detail: string | null;
  /** The file on disk is broken, but the last version that loaded is still running. */
  readonly runningLastGood: boolean;
}

/** A failure's message, with the line of the file it points at when there is one. */
export function addonProblemText(
  message: string,
  line: number | undefined,
  resolve: MessageResolver = m,
): string {
  return line === undefined ? message : resolve(msg`Line ${{ line }}: ${{ message }}`);
}

export function addonStateView(
  state: AddonLoadState,
  resolve: MessageResolver = m,
): AddonStateView {
  switch (state.status) {
    case "active":
      return {
        label: resolve(msg("Active")),
        variant: "success",
        detail: null,
        runningLastGood: false,
      };
    case "disabled":
      return {
        label: resolve(msg("Disabled")),
        variant: "outline",
        detail: null,
        runningLastGood: false,
      };
    case "error":
      return {
        label: resolve(msg("Error")),
        variant: "error",
        detail: addonProblemText(state.message, state.line, resolve),
        runningLastGood: state.activeVersion !== undefined,
      };
  }
}

/** What an add-on contributes, one phrase each, for the parts it has. */
export function addonContributionSummary(
  contributes: AddonContributions,
  resolve: MessageResolver = m,
): string[] {
  const { settings, ops, mcpTools, rows, views, commands, desktopMenu, schedules, providers } =
    contributes;

  const parts = [
    settings > 0
      ? resolve(
          msg`${plural(
            { count: settings },
            {
              one: part`${{ count: settings }} setting`,
              other: part`${{ count: settings }} settings`,
            },
          )}`,
        )
      : null,
    ops > 0
      ? resolve(
          msg`${plural({ count: ops }, { one: part`${{ count: ops }} op`, other: part`${{ count: ops }} ops` })}`,
        )
      : null,
    mcpTools > 0
      ? resolve(
          msg`${plural(
            { count: mcpTools },
            {
              one: part`${{ count: mcpTools }} MCP tool`,
              other: part`${{ count: mcpTools }} MCP tools`,
            },
          )}`,
        )
      : null,
    rows > 0
      ? resolve(
          msg`${plural({ count: rows }, { one: part`${{ count: rows }} row`, other: part`${{ count: rows }} rows` })}`,
        )
      : null,
    views > 0
      ? resolve(
          msg`${plural({ count: views }, { one: part`${{ count: views }} view`, other: part`${{ count: views }} views` })}`,
        )
      : null,
    commands > 0
      ? resolve(
          msg`${plural(
            { count: commands },
            {
              one: part`${{ count: commands }} command`,
              other: part`${{ count: commands }} commands`,
            },
          )}`,
        )
      : null,
    desktopMenu > 0
      ? resolve(
          msg`${plural(
            { count: desktopMenu },
            {
              one: part`${{ count: desktopMenu }} menu item`,
              other: part`${{ count: desktopMenu }} menu items`,
            },
          )}`,
        )
      : null,
    schedules > 0
      ? resolve(
          msg`${plural(
            { count: schedules },
            {
              one: part`${{ count: schedules }} schedule`,
              other: part`${{ count: schedules }} schedules`,
            },
          )}`,
        )
      : null,
    providers > 0
      ? resolve(
          msg`${plural(
            { count: providers },
            {
              one: part`${{ count: providers }} provider`,
              other: part`${{ count: providers }} providers`,
            },
          )}`,
        )
      : null,
    contributes.hooks.length > 0
      ? resolve(msg`Hooks: ${{ hooks: contributes.hooks.join(", ") }}`)
      : null,
    contributes.css ? resolve(msg("CSS")) : null,
  ];

  return parts.filter((entry): entry is string => entry !== null);
}

/** The value a setting's control shows: what is stored, else its default, else empty. */
export function settingValue(setting: AddonSettingValue): SettingJson {
  const { field } = setting;

  if (field.kind === "secret") return null;

  if (setting.value !== null) return setting.value;

  switch (field.kind) {
    case "text":
      return field.default ?? "";
    case "boolean":
      return field.default ?? false;
    case "number":
    case "select":
      return field.default ?? null;
  }
}

/** The patch that saves one control's new value, or null when there is nothing to save. */
export function settingChange(
  id: AddonId,
  setting: AddonSettingValue,
  next: SettingJson,
): AddonSetSettingsInput | null {
  if (next === null || (Predicate.isNumber(next) && !Number.isFinite(next))) return null;

  if (next === settingValue(setting)) return null;

  return { id, values: { [setting.key]: next } };
}

/** An empty box means "no change", so a stray blur never wipes a stored secret. */
export function secretReplacement(
  id: AddonId,
  key: string,
  typed: string,
): AddonSetSettingsInput | null {
  return typed === "" ? null : { id, values: {}, secrets: { [key]: typed } };
}

export function secretClear(id: AddonId, key: string): AddonSetSettingsInput {
  return { id, values: {}, secrets: { [key]: null } };
}

/** Oldest first, so the newest line is last. Each carries a key that is unique within the list. */
export function sortedLogLines(
  lines: ReadonlyArray<AddonLogLine>,
): Array<AddonLogLine & { readonly key: string }> {
  const seen = new Map<string, number>();

  return lines
    .toSorted((left, right) => left.at.localeCompare(right.at))
    .map((line) => {
      const count = seen.get(line.at) ?? 0;
      seen.set(line.at, count + 1);

      return { ...line, key: `${line.at}#${count}` };
    });
}

export function stringValue(setting: AddonSettingValue): string {
  const value = settingValue(setting);

  return Predicate.isString(value) ? value : "";
}

export function numberValue(setting: AddonSettingValue): number | null {
  const value = settingValue(setting);

  return Predicate.isNumber(value) ? value : null;
}

export function booleanValue(setting: AddonSettingValue): boolean {
  return settingValue(setting) === true;
}
