import * as Schema from "effect/Schema";

import { IsoDateTime, ThreadId } from "./baseSchemas.ts";

/** A file name and a tool-name part: lowercase, digits and dashes, at most 63 characters. */
export const AddonId = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,62}$/)).pipe(
  Schema.brand("AddonId"),
);

export type AddonId = typeof AddonId.Type;

export const AddonLoadState = Schema.Union([
  Schema.Struct({ status: Schema.Literal("active") }),
  Schema.Struct({ status: Schema.Literal("disabled") }),
  Schema.Struct({
    status: Schema.Literal("error"),
    phase: Schema.Literals(["parse", "load", "runtime"]),
    message: Schema.String,
    line: Schema.optionalKey(Schema.Number),
    /** Short hash of the last good source, which keeps running while the file on disk is broken. */
    activeVersion: Schema.optionalKey(Schema.String),
  }),
]);

export type AddonLoadState = typeof AddonLoadState.Type;

export const AddonAvailability = Schema.Literals(["on", "off-by-setting", "off-by-flag"]);

export type AddonAvailability = typeof AddonAvailability.Type;

export const AddonHookName = Schema.Literals(["onEvent", "beforeTurnSend"]);

export const AddonContributions = Schema.Struct({
  settings: Schema.Number,
  ops: Schema.Number,
  mcpTools: Schema.Number,
  rows: Schema.Number,
  views: Schema.Number,
  commands: Schema.Number,
  desktopMenu: Schema.Number,
  schedules: Schema.Number,
  hooks: Schema.Array(AddonHookName),
  providers: Schema.Number,
  css: Schema.Boolean,
});

export type AddonContributions = typeof AddonContributions.Type;

export const AddonCatalogEntry = Schema.Struct({
  id: AddonId,
  name: Schema.String,
  description: Schema.optionalKey(Schema.String),
  file: Schema.String,
  state: AddonLoadState,
  enabled: Schema.Boolean,
  contributes: AddonContributions,
  settingsPage: Schema.NullOr(Schema.Literals(["form", "iframe"])),
});

export type AddonCatalogEntry = typeof AddonCatalogEntry.Type;

export const AddonSettingField = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("text"),
    label: Schema.String,
    description: Schema.optionalKey(Schema.String),
    placeholder: Schema.optionalKey(Schema.String),
    multiline: Schema.optionalKey(Schema.Boolean),
    default: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    kind: Schema.Literal("number"),
    label: Schema.String,
    description: Schema.optionalKey(Schema.String),
    min: Schema.optionalKey(Schema.Number),
    max: Schema.optionalKey(Schema.Number),
    step: Schema.optionalKey(Schema.Number),
    default: Schema.optionalKey(Schema.Number),
  }),
  Schema.Struct({
    kind: Schema.Literal("boolean"),
    label: Schema.String,
    description: Schema.optionalKey(Schema.String),
    default: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({
    kind: Schema.Literal("select"),
    label: Schema.String,
    description: Schema.optionalKey(Schema.String),
    options: Schema.Array(Schema.String),
    default: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    kind: Schema.Literal("secret"),
    label: Schema.String,
    description: Schema.optionalKey(Schema.String),
  }),
]);

export type AddonSettingField = typeof AddonSettingField.Type;

/** A secret's `value` is always null; `isSet` says whether one is stored. */
export const AddonSettingValue = Schema.Struct({
  key: Schema.String,
  field: AddonSettingField,
  value: Schema.NullOr(Schema.Json),
  isSet: Schema.optionalKey(Schema.Boolean),
});

export type AddonSettingValue = typeof AddonSettingValue.Type;

export const AddonSettingsForm = Schema.Struct({
  addonId: AddonId,
  values: Schema.Array(AddonSettingValue),
});

export type AddonSettingsForm = typeof AddonSettingsForm.Type;

export const AddonViewScope = Schema.Literals(["thread", "global"]);

export type AddonViewScope = typeof AddonViewScope.Type;

/** "settings" is only the iframe settings page, the view with id ":settings". */
export const AddonViewSlot = Schema.Literals(["right-panel", "page", "settings"]);

export type AddonViewSlot = typeof AddonViewSlot.Type;

export const AddonViewDescriptor = Schema.Struct({
  addonId: AddonId,
  viewId: Schema.String,
  title: Schema.String,
  scope: AddonViewScope,
  slot: AddonViewSlot,
});

export type AddonViewDescriptor = typeof AddonViewDescriptor.Type;

/** Its thread-details item id is `addon:<addonId>:<rowId>`. */
export const AddonRowDescriptor = Schema.Struct({
  addonId: AddonId,
  rowId: Schema.String,
  label: Schema.String,
});

export type AddonRowDescriptor = typeof AddonRowDescriptor.Type;

export const AddonOpAccess = Schema.Literals(["read", "write"]);

export type AddonOpAccess = typeof AddonOpAccess.Type;

/** `conditional`: its `input` function can return null, so it is not offered everywhere. */
export const AddonCommandDescriptor = Schema.Struct({
  addonId: AddonId,
  commandId: Schema.String,
  title: Schema.String,
  scope: AddonViewScope,
  access: AddonOpAccess,
  conditional: Schema.Boolean,
});

export type AddonCommandDescriptor = typeof AddonCommandDescriptor.Type;

export const AddonDesktopMenuDescriptor = Schema.Struct({
  addonId: AddonId,
  itemId: Schema.String,
  label: Schema.String,
  scope: AddonViewScope,
  access: AddonOpAccess,
  conditional: Schema.Boolean,
});

export type AddonDesktopMenuDescriptor = typeof AddonDesktopMenuDescriptor.Type;

export const AddonSnapshot = Schema.Struct({
  availability: AddonAvailability,
  addons: Schema.Array(AddonCatalogEntry),
  /** Already sanitized, for active add-ons only. */
  styles: Schema.Array(Schema.Struct({ addonId: AddonId, css: Schema.String })),
  settings: Schema.Array(AddonSettingsForm),
  rows: Schema.Array(AddonRowDescriptor),
  views: Schema.Array(AddonViewDescriptor),
  commands: Schema.Array(AddonCommandDescriptor),
  desktopMenu: Schema.Array(AddonDesktopMenuDescriptor),
});

export type AddonSnapshot = typeof AddonSnapshot.Type;

export const AddonIcon = Schema.Literals([
  "activity",
  "alert-triangle",
  "check",
  "clock",
  "cpu",
  "database",
  "eye",
  "git-branch",
  "git-pull-request",
  "globe",
  "hash",
  "info",
  "link",
  "rocket",
  "star",
  "tag",
  "terminal",
  "user",
  "x",
  "zap",
]);

export type AddonIcon = typeof AddonIcon.Type;

export const AddonTone = Schema.Literals(["default", "muted", "success", "warning", "danger"]);

export type AddonTone = typeof AddonTone.Type;

export const AddonEffect = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("copy"), text: Schema.String }),
  Schema.Struct({
    kind: Schema.Literal("toast"),
    message: Schema.String,
    tone: Schema.optionalKey(Schema.Literals(["info", "success", "error"])),
  }),
  Schema.Struct({ kind: Schema.Literal("openView"), viewId: Schema.String }),
  /** http(s) only; the server and the client each check. */
  Schema.Struct({ kind: Schema.Literal("openExternal"), url: Schema.String }),
]);

export type AddonEffect = typeof AddonEffect.Type;

export const AddonRowAction = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("effect"), label: Schema.String, effect: AddonEffect }),
  /** Clicking runs `addons.runAction` with the action's index. */
  Schema.Struct({ kind: Schema.Literal("op"), label: Schema.String, access: AddonOpAccess }),
]);

export type AddonRowAction = typeof AddonRowAction.Type;

export const AddonRow = Schema.Struct({
  value: Schema.String,
  subtext: Schema.optionalKey(Schema.String),
  icon: Schema.optionalKey(AddonIcon),
  tone: AddonTone,
  link: Schema.optionalKey(Schema.String),
  actions: Schema.Array(AddonRowAction),
});

export type AddonRow = typeof AddonRow.Type;

export const AddonRowResult = Schema.Union([
  Schema.Struct({
    addonId: AddonId,
    rowId: Schema.String,
    status: Schema.Literal("shown"),
    row: AddonRow,
  }),
  Schema.Struct({ addonId: AddonId, rowId: Schema.String, status: Schema.Literal("hidden") }),
  Schema.Struct({
    addonId: AddonId,
    rowId: Schema.String,
    status: Schema.Literal("error"),
    message: Schema.String,
  }),
]);

export type AddonRowResult = typeof AddonRowResult.Type;

export const AddonTurnNotice = Schema.Struct({
  addonId: AddonId,
  addonName: Schema.String,
  kind: Schema.Literals(["blocked", "rewritten", "timed-out"]),
  reason: Schema.optionalKey(Schema.String),
  at: IsoDateTime,
});

export type AddonTurnNotice = typeof AddonTurnNotice.Type;

export const AddonThreadProjection = Schema.Struct({
  threadId: ThreadId,
  rows: Schema.Array(AddonRowResult),
  /** Thread-scoped commands and menu items whose input is non-null here; unconditional ones are always listed. */
  available: Schema.Array(
    Schema.Struct({
      addonId: AddonId,
      kind: Schema.Literals(["command", "menu"]),
      id: Schema.String,
    }),
  ),
  /** Most recent first, at most 5 per thread, kept in memory. */
  notices: Schema.Array(AddonTurnNotice),
});

export type AddonThreadProjection = typeof AddonThreadProjection.Type;

export const AddonViewUpdate = Schema.Union([
  /** The first event, and again after a reload changes the html. */
  Schema.Struct({ type: Schema.Literal("document"), html: Schema.String }),
  Schema.Struct({ type: Schema.Literal("props"), props: Schema.Json }),
]);

export type AddonViewUpdate = typeof AddonViewUpdate.Type;

export const AddonDesktopRequest = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("notify"),
    addonId: AddonId,
    title: Schema.String,
    body: Schema.optionalKey(Schema.String),
    threadId: Schema.optionalKey(ThreadId),
  }),
  Schema.Struct({
    kind: Schema.Literal("setTrayBadge"),
    addonId: AddonId,
    count: Schema.NullOr(Schema.Number),
  }),
  Schema.Struct({
    kind: Schema.Literal("openWindow"),
    addonId: AddonId,
    threadId: Schema.optionalKey(ThreadId),
    viewId: Schema.optionalKey(Schema.String),
  }),
]);

export type AddonDesktopRequest = typeof AddonDesktopRequest.Type;

export const AddonStreamEvent = Schema.Union([
  Schema.Struct({ type: Schema.Literal("snapshot"), snapshot: AddonSnapshot }),
  Schema.Struct({ type: Schema.Literal("desktop"), request: AddonDesktopRequest }),
]);

export type AddonStreamEvent = typeof AddonStreamEvent.Type;

export const AddonActionSource = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("row"),
    threadId: ThreadId,
    rowId: Schema.String,
    actionIndex: Schema.Int,
  }),
  Schema.Struct({
    kind: Schema.Literal("command"),
    commandId: Schema.String,
    threadId: Schema.optionalKey(ThreadId),
  }),
  Schema.Struct({
    kind: Schema.Literal("menu"),
    itemId: Schema.String,
    threadId: Schema.optionalKey(ThreadId),
  }),
]);

export type AddonActionSource = typeof AddonActionSource.Type;

export const AddonActionResult = Schema.Struct({
  data: Schema.Json,
  effect: Schema.optionalKey(AddonEffect),
});

export type AddonActionResult = typeof AddonActionResult.Type;

export const AddonChangeResult = Schema.Union([
  Schema.Struct({ ok: Schema.Literal(true), id: AddonId, state: AddonLoadState }),
  Schema.Struct({
    ok: Schema.Literal(false),
    message: Schema.String,
    line: Schema.optionalKey(Schema.Number),
  }),
]);

export type AddonChangeResult = typeof AddonChangeResult.Type;

export const AddonLogLine = Schema.Struct({
  at: IsoDateTime,
  level: Schema.Literals(["info", "warn", "error"]),
  message: Schema.String,
  /** Where it came from: "op:recheck", "row:deploy", "schedule:poll", "load". */
  source: Schema.String,
});

export type AddonLogLine = typeof AddonLogLine.Type;

/** `message` is built by the host from add-on output or its own text, and is safe to send. */
export class AddonRequestError extends Schema.TaggedError<AddonRequestError>()(
  "AddonRequestError",
  {
    reason: Schema.Literals([
      "off",
      "not-found",
      "inactive",
      "invalid-input",
      "forbidden",
      "failed",
      "timeout",
    ]),
    message: Schema.String,
  },
) {}

/** A `beforeTurnSend` hook refused a message before it was dispatched. */
export class AddonTurnBlockedError extends Schema.TaggedError<AddonTurnBlockedError>()(
  "AddonTurnBlockedError",
  {
    addonId: AddonId,
    addonName: Schema.String,
    reason: Schema.optionalKey(Schema.String),
  },
) {
  override get message(): string {
    return `The add-on "${this.addonName}" blocked this message${this.reason ? `: ${this.reason}` : "."}`;
  }
}

export const AddonSubscribeInput = Schema.Struct({
  /** Counts this client as a desktop host while subscribed, so `ctx.desktop` requests reach it. */
  desktop: Schema.optionalKey(Schema.Boolean),
});

export type AddonSubscribeInput = typeof AddonSubscribeInput.Type;

export const AddonSubscribeThreadInput = Schema.Struct({ threadId: ThreadId });

export type AddonSubscribeThreadInput = typeof AddonSubscribeThreadInput.Type;

export const AddonSubscribeViewInput = Schema.Struct({
  addonId: AddonId,
  viewId: Schema.String,
  threadId: Schema.optionalKey(ThreadId),
});

export type AddonSubscribeViewInput = typeof AddonSubscribeViewInput.Type;

export const AddonCallOpInput = Schema.Struct({
  addonId: AddonId,
  op: Schema.String,
  input: Schema.optionalKey(Schema.Json),
  threadId: Schema.optionalKey(ThreadId),
});

export type AddonCallOpInput = typeof AddonCallOpInput.Type;

export const AddonCallOpResult = Schema.Struct({ data: Schema.Json });

export type AddonCallOpResult = typeof AddonCallOpResult.Type;

export const AddonRunActionInput = Schema.Struct({
  addonId: AddonId,
  source: AddonActionSource,
});

export type AddonRunActionInput = typeof AddonRunActionInput.Type;

export const AddonInstallInput = Schema.Struct({ source: Schema.String });

export type AddonInstallInput = typeof AddonInstallInput.Type;

export const AddonUpdateInput = Schema.Struct({ id: AddonId, source: Schema.String });

export type AddonUpdateInput = typeof AddonUpdateInput.Type;

export const AddonRemoveInput = Schema.Struct({ id: AddonId, deleteData: Schema.Boolean });

export type AddonRemoveInput = typeof AddonRemoveInput.Type;

export const AddonSetEnabledInput = Schema.Struct({ id: AddonId, enabled: Schema.Boolean });

export type AddonSetEnabledInput = typeof AddonSetEnabledInput.Type;

export const AddonSetSettingsInput = Schema.Struct({
  id: AddonId,
  values: Schema.Record(Schema.String, Schema.Json),
  /** A string stores the secret, null clears it; a key left out keeps its stored value. */
  secrets: Schema.optionalKey(Schema.Record(Schema.String, Schema.NullOr(Schema.String))),
});

export type AddonSetSettingsInput = typeof AddonSetSettingsInput.Type;

export const AddonGetSourceInput = Schema.Struct({ id: AddonId });

export type AddonGetSourceInput = typeof AddonGetSourceInput.Type;

export const AddonSource = Schema.Struct({ source: Schema.String });

export type AddonSource = typeof AddonSource.Type;

export const AddonGetLogsInput = Schema.Struct({ id: AddonId });

export type AddonGetLogsInput = typeof AddonGetLogsInput.Type;

export const AddonLogs = Schema.Struct({ lines: Schema.Array(AddonLogLine) });

export type AddonLogs = typeof AddonLogs.Type;
