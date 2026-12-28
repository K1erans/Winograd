// What `T3.addon({...})` was handed, checked once at load into a form the host can trust.
import { AddonId, AddonSettingField } from "@t3tools/contracts";
import * as Cron from "effect/Cron";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Exit from "effect/Exit";
import * as JsonSchema from "effect/JsonSchema";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SchemaRepresentation from "effect/SchemaRepresentation";

import { toJson } from "./invoke.ts";

/** A function from the add-on file. Its arguments and result are checked where it is called. */
// oxlint-disable-next-line anti-slop/no-unknown-returns -- the author's own function; what it gives back is checked where it is called.
export type AddonFunction = (...args: ReadonlyArray<unknown>) => unknown;

export const isAddonFunction = (value: unknown): value is AddonFunction =>
  Predicate.isFunction(value);

const AuthoredFunction = Schema.declare(isAddonFunction, { expected: "a function" });

const AuthoredInputSchema = Schema.declare(
  (value): value is Schema.Top | Schema.JsonObject =>
    Schema.isSchema(value) ||
    (Predicate.isObject(value) &&
      Object.getPrototypeOf(value) === Object.prototype &&
      Result.isSuccess(toJson(value))),
  { expected: "an Effect Schema or a JSON Schema object" },
);

const LocalId = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/));
const OpName = Schema.String.check(Schema.isPattern(/^[A-Za-z][A-Za-z0-9_]{0,63}$/));
const Label = Schema.String.check(Schema.isNonEmpty());
const Scope = Schema.Literals(["thread", "global"]);

const triggerFields = {
  id: LocalId,
  scope: Scope,
  op: Schema.String,
  input: Schema.optionalKey(AuthoredFunction),
  onSuccess: Schema.optionalKey(AuthoredFunction),
};

const AuthoredAddon = Schema.Struct({
  id: Schema.String,
  name: Label,
  description: Schema.optionalKey(Schema.String),
  settings: Schema.optionalKey(Schema.Record(LocalId, AddonSettingField)),
  ops: Schema.optionalKey(
    Schema.Record(
      OpName,
      Schema.Struct({
        access: Schema.Literals(["read", "write"]),
        mcp: Schema.optionalKey(Schema.Struct({ description: Label })),
        input: Schema.optionalKey(AuthoredInputSchema),
        run: AuthoredFunction,
      }),
    ),
  ),
  ui: Schema.optionalKey(
    Schema.Struct({
      settingsPage: Schema.optionalKey(
        Schema.Union([
          Schema.Struct({ kind: Schema.Literal("form") }),
          Schema.Struct({ kind: Schema.Literal("iframe"), html: Label }),
        ]),
      ),
      css: Schema.optionalKey(AuthoredFunction),
      threadDetails: Schema.optionalKey(
        Schema.Array(Schema.Struct({ id: LocalId, label: Label, row: AuthoredFunction })),
      ),
      views: Schema.optionalKey(
        Schema.Array(
          Schema.Struct({
            id: LocalId,
            title: Label,
            scope: Scope,
            slot: Schema.Literals(["right-panel", "page"]),
            props: Schema.optionalKey(AuthoredFunction),
            html: Label,
          }),
        ),
      ),
      commands: Schema.optionalKey(Schema.Array(Schema.Struct({ ...triggerFields, title: Label }))),
      desktopMenu: Schema.optionalKey(
        Schema.Array(Schema.Struct({ ...triggerFields, label: Label })),
      ),
    }),
  ),
  triggers: Schema.optionalKey(
    Schema.Struct({
      schedules: Schema.optionalKey(
        Schema.Array(
          Schema.Struct({
            id: LocalId,
            when: Schema.Struct({
              every: Schema.optionalKey(Schema.String),
              cron: Schema.optionalKey(Schema.String),
            }),
            overlap: Schema.optionalKey(Schema.Literals(["skip", "queue"])),
            timeout: Schema.optionalKey(Schema.String),
            run: AuthoredFunction,
          }),
        ),
      ),
      hooks: Schema.optionalKey(
        Schema.Struct({
          onEvent: Schema.optionalKey(AuthoredFunction),
          beforeTurnSend: Schema.optionalKey(
            Schema.Struct({
              timeout: Schema.optionalKey(Schema.String),
              onTimeout: Schema.optionalKey(Schema.Literals(["allow", "block"])),
              run: AuthoredFunction,
            }),
          ),
        }),
      ),
      providers: Schema.optionalKey(
        Schema.Array(
          Schema.Struct({
            id: LocalId,
            label: Label,
            runtimeEnforcement: Schema.Literals(["native", "client-boundary"]),
            createAdapter: AuthoredFunction,
          }),
        ),
      ),
    }),
  ),
});

type AuthoredAddon = typeof AuthoredAddon.Type;

export interface AddonOpInput {
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- the decoder is the boundary: it checks whatever the caller sent.
  readonly decode: (input: unknown) => Result.Result<unknown, string>;
  readonly jsonSchema: Schema.JsonObject;
}

export interface AddonOpDefinition {
  readonly name: string;
  readonly access: "read" | "write";
  readonly mcp: { readonly description: string } | undefined;
  readonly input: AddonOpInput;
  readonly run: AddonFunction;
}

export type AddonViewDefinition = {
  readonly id: string;
  readonly title: string;
  readonly html: string;
  readonly props: AddonFunction | undefined;
} & (
  | { readonly scope: "thread"; readonly slot: "right-panel" }
  | { readonly scope: "global"; readonly slot: "page" }
);

/** A command palette entry or a desktop menu item: both run an op. */
export interface AddonTriggerDefinition {
  readonly id: string;
  readonly title: string;
  readonly scope: "thread" | "global";
  readonly op: AddonOpDefinition;
  readonly input: AddonFunction | undefined;
  readonly onSuccess: AddonFunction | undefined;
}

export interface AddonScheduleDefinition {
  readonly id: string;
  readonly when:
    | { readonly kind: "every"; readonly every: Duration.Duration }
    | { readonly kind: "cron"; readonly cron: Cron.Cron };
  readonly overlap: "skip" | "queue";
  readonly timeout: Duration.Duration;
  readonly run: AddonFunction;
}

export interface AddonDefinition {
  readonly id: AddonId;
  readonly name: string;
  readonly description: string | undefined;
  readonly settings: ReadonlyArray<{ readonly key: string; readonly field: AddonSettingField }>;
  readonly ops: ReadonlyMap<string, AddonOpDefinition>;
  readonly settingsPage:
    | { readonly kind: "form" }
    | { readonly kind: "iframe"; readonly html: string }
    | null;
  readonly css: AddonFunction | undefined;
  readonly rows: ReadonlyArray<{
    readonly id: string;
    readonly label: string;
    readonly row: AddonFunction;
  }>;
  readonly views: ReadonlyArray<AddonViewDefinition>;
  readonly commands: ReadonlyArray<AddonTriggerDefinition>;
  readonly desktopMenu: ReadonlyArray<AddonTriggerDefinition>;
  readonly schedules: ReadonlyArray<AddonScheduleDefinition>;
  readonly onEvent: AddonFunction | undefined;
  readonly beforeTurnSend:
    | {
        readonly timeout: Duration.Duration;
        readonly onTimeout: "allow" | "block";
        readonly run: AddonFunction;
      }
    | undefined;
  readonly providers: ReadonlyArray<{
    readonly id: string;
    readonly label: string;
    readonly runtimeEnforcement: "native" | "client-boundary";
    readonly createAdapter: AddonFunction;
  }>;
  /** Problems that leave the add-on running without the part they name, logged at load. */
  readonly warnings: ReadonlyArray<string>;
}

const MAX_TOOL_NAME = 64;

/** `addon_<id with - as _>_<op>`. */
export const addonToolName = (addonId: string, op: string) =>
  `addon_${addonId.replaceAll("-", "_")}_${op}`;

class Invalid {
  readonly message: string;

  constructor(message: string) {
    this.message = message;
  }
}

const reject = (message: string): never => {
  throw new Invalid(message);
};

const SHORT_DURATION = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)$/;

const SHORT_UNITS: ReadonlyMap<string, string> = new Map([
  ["ms", "millis"],
  ["s", "seconds"],
  ["m", "minutes"],
  ["h", "hours"],
  ["d", "days"],
]);

/** "250ms", "30s", "5m", "1h", "2d", or anything effect's Duration reads, such as "5 minutes". */
export const parseDuration = (text: string): Option.Option<Duration.Duration> => {
  const trimmed = text.trim();
  const short = SHORT_DURATION.exec(trimmed);
  const unit = SHORT_UNITS.get(short?.[2] ?? "");

  const input = short && unit ? `${short[1]} ${unit}` : trimmed;

  // SAFETY: Duration.fromInput checks the text and gives back None when it is not a duration.
  return Duration.fromInput(input as Duration.Input).pipe(
    Option.filter((duration) => Duration.isFinite(duration) && Duration.toMillis(duration) > 0),
  );
};

const durationAt = (
  where: string,
  text: string | undefined,
  bounds: {
    readonly fallback: Duration.Input;
    readonly min?: Duration.Input;
    readonly max?: Duration.Input;
  },
) => {
  if (text === undefined) return Duration.fromInputUnsafe(bounds.fallback);

  const duration = Option.getOrElse(parseDuration(text), () =>
    reject(`${where}: ${JSON.stringify(text)} is not a duration. Write it like "30s" or "5m".`),
  );

  if (
    bounds.min !== undefined &&
    Duration.isLessThan(duration, Duration.fromInputUnsafe(bounds.min))
  ) {
    reject(
      `${where}: ${JSON.stringify(text)} is too short; the minimum is ${Duration.format(Duration.fromInputUnsafe(bounds.min))}.`,
    );
  }

  if (
    bounds.max !== undefined &&
    Duration.isGreaterThan(duration, Duration.fromInputUnsafe(bounds.max))
  ) {
    reject(
      `${where}: ${JSON.stringify(text)} is too long; the maximum is ${Duration.format(Duration.fromInputUnsafe(bounds.max))}.`,
    );
  }

  return duration;
};

const uniqueIds = (where: string, items: ReadonlyArray<{ readonly id: string }> | undefined) => {
  const seen = new Set<string>();

  for (const { id } of items ?? []) {
    if (seen.has(id)) reject(`${where}: the id "${id}" is used twice.`);
    seen.add(id);
  }
};

const compileJsonSchema = (where: string, schema: Schema.JsonObject) =>
  Result.getOrElse(
    Result.try(
      () =>
        // SAFETY: a schema built from JSON Schema needs no services, which its `Schema.Top` type cannot say.
        SchemaRepresentation.fromJsonSchemaDocument(
          // SAFETY: a plain object handed in as JSON Schema; the import checks what it reads.
          JsonSchema.fromSchemaDraft2020_12(schema as JsonSchema.JsonSchema),
        ) as Schema.Codec<unknown>,
    ),
    (cause) =>
      reject(
        `${where}: not a usable JSON Schema (${cause instanceof Error ? cause.message : String(cause)}).`,
      ),
  );

const DEFINITION_REF = /^#\/\$defs\/(.+)$/;

/** An identified schema (an annotated Struct, a Class) comes back as a `$ref`; MCP wants the object at the top. */
const jsonSchemaOf = (schema: Schema.Top): Schema.JsonObject => {
  const document = Schema.toJsonSchemaDocument(schema);
  const { $ref, ...rest } = document.schema;
  const name = Predicate.isString($ref) ? DEFINITION_REF.exec($ref)?.[1] : undefined;
  const referenced = name === undefined ? undefined : document.definitions[name];
  const top = referenced === undefined ? document.schema : { ...referenced, ...rest };
  const definitions = Object.keys(document.definitions).length > 0;

  // SAFETY: a JSON Schema document is made of JSON values only.
  return (definitions ? { ...top, $defs: document.definitions } : top) as Schema.JsonObject;
};

const issueText = (error: Schema.SchemaError) => error.message.replace(/\s*\n\s*/g, " ");

const decoderOf = (schema: Schema.Top) => {
  // SAFETY: add-on schemas are built from the injected Schema module and need no services.
  const decode = Schema.decodeUnknownExit(schema as Schema.Codec<unknown>);

  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- the decoder is the boundary: it checks whatever the caller sent.
  return (input: unknown): Result.Result<unknown, string> => {
    const exit = decode(input);

    if (Exit.isSuccess(exit)) return Result.succeed(exit.value);

    return Result.fail(
      Option.match(Cause.findErrorOption(exit.cause), {
        onNone: () => "The input does not match the op's schema.",
        onSome: issueText,
      }),
    );
  };
};

const NO_INPUT: AddonOpInput = {
  decode: () => Result.succeed(undefined),
  jsonSchema: { type: "object", properties: {} },
};

const opInput = (
  where: string,
  input: Schema.Top | Schema.JsonObject | undefined,
  mcp: boolean,
): AddonOpInput => {
  if (input === undefined) return NO_INPUT;

  const parsed: AddonOpInput = Schema.isSchema(input)
    ? { decode: decoderOf(input), jsonSchema: jsonSchemaOf(input) }
    : {
        decode: decoderOf(compileJsonSchema(where, input)),
        jsonSchema: input,
      };

  if (mcp && parsed.jsonSchema.type !== "object") {
    reject(`${where}: an op exposed through MCP takes an object as input.`);
  }

  return parsed;
};

const settingDefaults = (key: string, field: AddonSettingField) => {
  const where = `settings.${key}`;

  if (field.kind === "select") {
    if (field.options.length === 0) reject(`${where}: a select needs at least one option.`);

    if (field.default !== undefined && !field.options.includes(field.default)) {
      reject(`${where}: the default "${field.default}" is not one of its options.`);
    }
  }

  if (field.kind === "number" && field.default !== undefined) {
    const { min, max } = field;

    if ((min !== undefined && field.default < min) || (max !== undefined && field.default > max)) {
      reject(`${where}: the default ${field.default} is outside its min and max.`);
    }
  }
};

const isAddonId = Schema.is(AddonId);

const build = (authored: AuthoredAddon, expectedId: string | undefined): AddonDefinition => {
  if (!isAddonId(authored.id)) {
    reject(
      `id: "${authored.id}" is not an add-on id. Use lowercase letters, digits and dashes, starting with a letter or digit.`,
    );
  }

  if (expectedId !== undefined && authored.id !== expectedId) {
    reject(`id: "${authored.id}" does not match the file name "${expectedId}.ts".`);
  }

  const id = AddonId.make(authored.id);
  const { ui, triggers } = authored;

  for (const [key, field] of Object.entries(authored.settings ?? {})) settingDefaults(key, field);

  const warnings: Array<string> = [];

  const ops = new Map(
    Object.entries(authored.ops ?? {}).map(([name, op]) => {
      const toolName = addonToolName(id, name);
      const tooLong = op.mcp !== undefined && toolName.length > MAX_TOOL_NAME;

      if (tooLong) {
        warnings.push(
          `The MCP tool ${toolName} is longer than ${MAX_TOOL_NAME} characters, so it is left out. Shorten the add-on id or the op name.`,
        );
      }

      return [
        name,
        {
          name,
          access: op.access,
          mcp: tooLong ? undefined : op.mcp,
          input: opInput(`ops.${name}.input`, op.input, op.mcp !== undefined),
          run: op.run,
        },
      ];
    }),
  );

  uniqueIds("ui.threadDetails", ui?.threadDetails);
  uniqueIds("ui.views", ui?.views);
  uniqueIds("ui.commands", ui?.commands);
  uniqueIds("ui.desktopMenu", ui?.desktopMenu);
  uniqueIds("triggers.schedules", triggers?.schedules);
  uniqueIds("triggers.providers", triggers?.providers);

  const views = (ui?.views ?? []).map((view): AddonViewDefinition => {
    const base = { id: view.id, title: view.title, html: view.html, props: view.props };

    if (view.scope === "thread" && view.slot === "right-panel") {
      return { ...base, scope: "thread", slot: "right-panel" };
    }

    if (view.scope === "global" && view.slot === "page") {
      return { ...base, scope: "global", slot: "page" };
    }

    return reject(
      `ui.views.${view.id}: a ${view.scope} view cannot go in the ${view.slot} slot. Thread views go in "right-panel", global views in "page".`,
    );
  });

  const trigger =
    (section: string) =>
    (item: {
      readonly id: string;
      readonly title?: string;
      readonly label?: string;
      readonly scope: "thread" | "global";
      readonly op: string;
      readonly input?: AddonFunction;
      readonly onSuccess?: AddonFunction;
    }): AddonTriggerDefinition => ({
      id: item.id,
      title: item.title ?? item.label ?? item.id,
      scope: item.scope,
      op:
        ops.get(item.op) ??
        reject(`${section}.${item.id}: there is no op named "${item.op}" in ops.`),
      input: item.input,
      onSuccess: item.onSuccess,
    });

  const schedules = (triggers?.schedules ?? []).map((schedule): AddonScheduleDefinition => {
    const where = `triggers.schedules.${schedule.id}`;
    const { every, cron } = schedule.when;

    if ((every === undefined) === (cron === undefined)) {
      reject(`${where}: "when" takes either every or cron, exactly one of them.`);
    }

    const when: AddonScheduleDefinition["when"] =
      every !== undefined
        ? {
            kind: "every",
            every: durationAt(`${where}.when.every`, every, {
              fallback: "10 seconds",
              min: "10 seconds",
            }),
          }
        : {
            kind: "cron",
            cron: Result.getOrElse(Cron.parse(cron ?? ""), (error) =>
              reject(`${where}.when.cron: ${error.message}.`),
            ),
          };

    return {
      id: schedule.id,
      when,
      overlap: schedule.overlap ?? "skip",
      timeout: durationAt(`${where}.timeout`, schedule.timeout, {
        fallback: "60 seconds",
        max: "5 minutes",
      }),
      run: schedule.run,
    };
  });

  const beforeTurnSend = triggers?.hooks?.beforeTurnSend;

  return {
    id,
    name: authored.name,
    description: authored.description,
    settings: Object.entries(authored.settings ?? {}).map(([key, field]) => ({ key, field })),
    ops,
    // Settings with no page of their own get the form, so their secrets can be set.
    settingsPage:
      ui?.settingsPage ??
      (Object.keys(authored.settings ?? {}).length > 0 ? { kind: "form" } : null),
    css: ui?.css,
    rows: ui?.threadDetails ?? [],
    views,
    commands: (ui?.commands ?? []).map(trigger("ui.commands")),
    desktopMenu: (ui?.desktopMenu ?? []).map(trigger("ui.desktopMenu")),
    schedules,
    onEvent: triggers?.hooks?.onEvent,
    beforeTurnSend: beforeTurnSend && {
      timeout: durationAt("triggers.hooks.beforeTurnSend.timeout", beforeTurnSend.timeout, {
        fallback: "3 seconds",
        max: "30 seconds",
      }),
      onTimeout: beforeTurnSend.onTimeout ?? "allow",
      run: beforeTurnSend.run,
    },
    providers: triggers?.providers ?? [],
    warnings,
  };
};

const decodeAuthored = Schema.decodeUnknownExit(AuthoredAddon, { onExcessProperty: "error" });

/**
 * The add-on a file's default export defines, or why it is not one. `id` is the file's name, which
 * the add-on's id must match; undefined when the file is not in place yet (an install).
 */
export const parseAddonDefinition = (
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- the parser: it checks what the add-on file exported.
  exported: unknown,
  id: string | undefined,
): Result.Result<AddonDefinition, string> => {
  const decoded = decodeAuthored(exported);

  if (Exit.isFailure(decoded)) {
    return Result.fail(
      Option.match(Cause.findErrorOption(decoded.cause), {
        onNone: () => "The add-on definition is not valid.",
        onSome: issueText,
      }),
    );
  }

  try {
    return Result.succeed(build(decoded.value, id));
  } catch (error) {
    if (error instanceof Invalid) return Result.fail(error.message);
    throw error;
  }
};
