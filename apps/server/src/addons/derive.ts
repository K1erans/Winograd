// Pure derivations from loaded add-ons to what clients see: the snapshot, rows and settings.
import {
  type AddonAvailability,
  type AddonCatalogEntry,
  type AddonContributions,
  AddonIcon,
  type AddonId,
  type AddonLoadState,
  type AddonRow,
  type AddonRowResult,
  type AddonSettingField,
  type AddonSettingsForm,
  type AddonSnapshot,
  AddonTone,
} from "@t3tools/contracts";
import { themeCssLoadsRemoteFiles, themeCssWithoutDeclarations } from "@t3tools/shared/themeCss";
import * as Cause from "effect/Cause";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as Types from "effect/Types";

import type { AddonRenderInput, AddonSettingsValues } from "./authoring.ts";
import {
  type AddonDefinition,
  type AddonFunction,
  type AddonOpDefinition,
  isAddonFunction,
} from "./definition.ts";
import { callPure, isHttpUrl, toAddonEffect } from "./invoke.ts";

/** The budget for `row`, `props`, `css`, `input` and `onSuccess`. */
export const PURE_BUDGET_MS = 250;

export interface AddonProblem {
  readonly phase: "parse" | "load" | "runtime";
  readonly message: string;
  readonly line?: number;
}

/** One add-on as the host holds it, read-only, for deriving what clients see. */
export interface AddonView {
  readonly id: AddonId;
  readonly file: string;
  readonly enabled: boolean;
  readonly definition: AddonDefinition | undefined;
  readonly version: string | undefined;
  readonly problem: AddonProblem | undefined;
  readonly active: boolean;
  readonly css: string | undefined;
  readonly settings: AddonSettingsValues;
  readonly secretsSet: ReadonlySet<string>;
}

const fallbackValue = (field: Exclude<AddonSettingField, { kind: "secret" }>) => {
  switch (field.kind) {
    case "text":
      return field.default ?? "";
    case "number":
      return field.default ?? field.min ?? 0;
    case "boolean":
      return field.default ?? false;
    case "select":
      return field.default ?? field.options[0] ?? "";
  }
};

/** `value` as this field's value, or why it cannot be one. */
const parseSetting = (
  key: string,
  field: AddonSettingField,
  value: Schema.Json | undefined,
): Result.Result<string | number | boolean, string> => {
  switch (field.kind) {
    case "secret":
      return Result.fail(`${key} is a secret; set it through secrets.`);
    case "text":
      return Predicate.isString(value) ? Result.succeed(value) : Result.fail(`${key} takes text.`);
    case "boolean":
      return Predicate.isBoolean(value)
        ? Result.succeed(value)
        : Result.fail(`${key} takes true or false.`);
    case "select":
      return Predicate.isString(value) && field.options.includes(value)
        ? Result.succeed(value)
        : Result.fail(`${key} takes one of: ${field.options.join(", ")}.`);
    case "number":
      if (!Predicate.isNumber(value) || !Number.isFinite(value)) {
        return Result.fail(`${key} takes a number.`);
      }

      if (field.min !== undefined && value < field.min) {
        return Result.fail(`${key} is at least ${field.min}.`);
      }

      if (field.max !== undefined && value > field.max) {
        return Result.fail(`${key} is at most ${field.max}.`);
      }

      return Result.succeed(value);
  }
};

/** Why `value` cannot be this field's value, or undefined when it can. */
export const settingProblem = (
  key: string,
  field: AddonSettingField,
  value: Schema.Json | undefined,
): string | undefined =>
  Result.match(parseSetting(key, field, value), {
    onSuccess: () => undefined,
    onFailure: (problem) => problem,
  });

/** Every non-secret setting: the stored value when it still fits the field, else its default. */
export const settingsValues = (
  definition: AddonDefinition | undefined,
  stored: Readonly<Record<string, Schema.Json>>,
): AddonSettingsValues => {
  const values: Record<string, string | number | boolean> = {};

  for (const { key, field } of definition?.settings ?? []) {
    if (field.kind === "secret") continue;
    const parsed = parseSetting(key, field, stored[key]);

    values[key] = Result.isSuccess(parsed) ? parsed.success : fallbackValue(field);
  }

  return values;
};

const NOTHING: AddonContributions = {
  settings: 0,
  ops: 0,
  mcpTools: 0,
  rows: 0,
  views: 0,
  commands: 0,
  desktopMenu: 0,
  schedules: 0,
  hooks: [],
  providers: 0,
  css: false,
};

const contributions = (definition: AddonDefinition | undefined): AddonContributions =>
  definition === undefined
    ? NOTHING
    : {
        settings: definition.settings.length,
        ops: definition.ops.size,
        mcpTools: [...definition.ops.values()].filter((op) => op.mcp !== undefined).length,
        rows: definition.rows.length,
        views: definition.views.length,
        commands: definition.commands.length,
        desktopMenu: definition.desktopMenu.length,
        schedules: definition.schedules.length,
        hooks: [
          ...(definition.onEvent ? (["onEvent"] as const) : []),
          ...(definition.beforeTurnSend ? (["beforeTurnSend"] as const) : []),
        ],
        providers: definition.providers.length,
        css: definition.css !== undefined,
      };

export const loadState = (addon: AddonView): AddonLoadState => {
  if (!addon.enabled) return { status: "disabled" };

  if (addon.problem === undefined) {
    return addon.active
      ? { status: "active" }
      : { status: "error", phase: "load", message: "It has not loaded yet." };
  }

  const { phase, message, line } = addon.problem;
  const failure = { status: "error", phase, message } as const;
  const located = line === undefined ? failure : { ...failure, line };

  return addon.active && addon.version !== undefined
    ? { ...located, activeVersion: addon.version }
    : located;
};

const catalogEntry = (addon: AddonView): AddonCatalogEntry => {
  const description = addon.definition?.description;

  const entry = {
    id: addon.id,
    name: addon.definition?.name ?? addon.id,
    file: addon.file,
    state: loadState(addon),
    enabled: addon.enabled,
    contributes: contributions(addon.definition),
    settingsPage: addon.definition?.settingsPage?.kind ?? null,
  };

  return description === undefined ? entry : { ...entry, description };
};

const settingsForm = (addon: AddonView): AddonSettingsForm => ({
  addonId: addon.id,
  values: (addon.definition?.settings ?? []).map(({ key, field }) =>
    field.kind === "secret"
      ? { key, field, value: null, isSet: addon.secretsSet.has(key) }
      : { key, field, value: addon.settings[key] ?? null },
  ),
});

export const EMPTY_SNAPSHOT = (availability: AddonAvailability): AddonSnapshot => ({
  availability,
  addons: [],
  styles: [],
  settings: [],
  rows: [],
  views: [],
  commands: [],
  desktopMenu: [],
});

/** The settings page that is an iframe is the view with this id. */
export const SETTINGS_VIEW_ID = ":settings";

export const deriveSnapshot = (
  availability: AddonAvailability,
  addons: ReadonlyArray<AddonView>,
): AddonSnapshot => {
  const active = addons.flatMap((addon) =>
    addon.active && addon.definition ? [{ ...addon, definition: addon.definition }] : [],
  );

  return {
    availability,
    addons: addons.map(catalogEntry),
    styles: active.flatMap(({ id, css }) => (css ? [{ addonId: id, css }] : [])),
    settings: addons.flatMap((addon) =>
      (addon.definition?.settings.length ?? 0) > 0 ? [settingsForm(addon)] : [],
    ),
    rows: active.flatMap(({ id, definition }) =>
      definition.rows.map((row) => ({ addonId: id, rowId: row.id, label: row.label })),
    ),
    views: active.flatMap(({ id, definition }) => [
      ...definition.views.map((view) => ({
        addonId: id,
        viewId: view.id,
        title: view.title,
        scope: view.scope,
        slot: view.slot,
      })),
      ...(definition.settingsPage?.kind === "iframe"
        ? [
            {
              addonId: id,
              viewId: SETTINGS_VIEW_ID,
              title: definition.name,
              scope: "global" as const,
              slot: "settings" as const,
            },
          ]
        : []),
    ]),
    commands: active.flatMap(({ id, definition }) =>
      definition.commands.map((command) => ({
        addonId: id,
        commandId: command.id,
        title: command.title,
        scope: command.scope,
        access: command.op.access,
        conditional: command.input !== undefined,
      })),
    ),
    desktopMenu: active.flatMap(({ id, definition }) =>
      definition.desktopMenu.map((item) => ({
        addonId: id,
        itemId: item.id,
        label: item.title,
        scope: item.scope,
        access: item.op.access,
        conditional: item.input !== undefined,
      })),
    ),
  };
};

const AuthoredRow = Schema.Struct({
  value: Schema.Union([Schema.String, Schema.Number]),
  subtext: Schema.optional(Schema.String),
  icon: Schema.optional(AddonIcon),
  tone: Schema.optional(AddonTone),
  link: Schema.optional(Schema.String),
  actions: Schema.optional(
    Schema.Array(
      Schema.Union([
        Schema.Struct({ label: Schema.String, effect: Schema.Unknown }),
        Schema.Struct({
          label: Schema.String,
          op: Schema.String,
          input: Schema.optional(Schema.Unknown),
          onSuccess: Schema.optional(Schema.declare(isAddonFunction, { expected: "a function" })),
        }),
      ]),
    ),
  ),
});

type AuthoredRow = typeof AuthoredRow.Type;

export type AuthoredRowAction = NonNullable<AuthoredRow["actions"]>[number];

const decodeRow = Schema.decodeUnknownExit(AuthoredRow);

/** A row's own output, checked: its op actions must name ops the add-on has. */
const parseRow = (
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- the parser: it checks what the add-on's `row` gave back.
  output: unknown,
  ops: ReadonlyMap<string, AddonOpDefinition>,
): Result.Result<
  { readonly row: AddonRow; readonly actions: ReadonlyArray<AuthoredRowAction> },
  string
> => {
  const decoded = decodeRow(output);

  if (Exit.isFailure(decoded)) {
    const reason = Option.match(Cause.findErrorOption(decoded.cause), {
      onNone: () => "unknown shape",
      onSome: (error) => error.message.replace(/\s*\n\s*/g, " "),
    });

    return Result.fail(`It returned something that is not a row: ${reason}.`);
  }

  const authored = decoded.value;
  const actions: Array<AddonRow["actions"][number]> = [];

  for (const action of authored.actions ?? []) {
    if ("op" in action) {
      const op = ops.get(action.op);

      if (op === undefined)
        return Result.fail(`An action names "${action.op}", which is not an op.`);
      actions.push({ kind: "op", label: action.label, access: op.access });
      continue;
    }

    const effect = toAddonEffect(action.effect);

    if (Result.isFailure(effect)) return Result.fail(`Action "${action.label}": ${effect.failure}`);
    actions.push({ kind: "effect", label: action.label, effect: effect.success });
  }

  const row: Types.Mutable<AddonRow> = {
    value: String(authored.value),
    tone: authored.tone ?? "default",
    actions,
  };

  if (authored.subtext !== undefined) row.subtext = authored.subtext;

  if (authored.icon !== undefined) row.icon = authored.icon;

  if (authored.link !== undefined && isHttpUrl(authored.link)) row.link = authored.link;

  return Result.succeed({ row, actions: authored.actions ?? [] });
};

export type RowOutcome =
  | {
      readonly status: "shown";
      readonly row: AddonRow;
      readonly actions: ReadonlyArray<AuthoredRowAction>;
    }
  | { readonly status: "hidden" }
  | { readonly status: "error"; readonly message: string };

export const runRow = (
  definition: AddonDefinition,
  row: AddonDefinition["rows"][number],
  input: AddonRenderInput,
): RowOutcome => {
  const output = callPure(row.row, [input], PURE_BUDGET_MS);

  if (Result.isFailure(output)) return { status: "error", message: output.failure };

  if (output.success === null || output.success === undefined) return { status: "hidden" };

  const parsed = parseRow(output.success, definition.ops);

  return Result.isFailure(parsed)
    ? { status: "error", message: parsed.failure }
    : { status: "shown", ...parsed.success };
};

export const rowResult = (addonId: AddonId, rowId: string, outcome: RowOutcome): AddonRowResult => {
  switch (outcome.status) {
    case "shown":
      return { addonId, rowId, status: "shown", row: outcome.row };
    case "hidden":
      return { addonId, rowId, status: "hidden" };
    case "error":
      return { addonId, rowId, status: "error", message: outcome.message };
  }
};

const MAX_CSS_CHARS = 64_000;

export type CssOutcome =
  | { readonly kind: "css"; readonly css: string; readonly trimmed: boolean }
  | { readonly kind: "dropped"; readonly reason: string };

/** The stylesheet with every declaration that could fetch left out; all of it when unsure. */
export const deriveCss = (css: AddonFunction, input: AddonRenderInput): CssOutcome => {
  const output = callPure(css, [input], PURE_BUDGET_MS);

  if (Result.isFailure(output)) return { kind: "dropped", reason: output.failure };

  const text = output.success;

  if (!Predicate.isString(text))
    return { kind: "dropped", reason: "It must return a string of CSS." };

  if (text.length > MAX_CSS_CHARS) {
    return { kind: "dropped", reason: `It returned more than ${MAX_CSS_CHARS} characters.` };
  }

  const kept = themeCssWithoutDeclarations(text, () => true);

  return themeCssLoadsRemoteFiles(kept)
    ? { kind: "dropped", reason: "It loads files from elsewhere." }
    : { kind: "css", css: kept, trimmed: kept !== text };
};
