import { PROVIDER_DISPLAY_NAMES, type ProviderDriverKind } from "@t3tools/contracts";
import * as Predicate from "effect/Predicate";
import * as SqlError from "effect/sql/SqlError";

const GENERIC_ERROR_PREFIXES = [
  "Failed to dispatch orchestration V2 command",
  "Failed to dispatch orchestration command ",
  "Provider adapter failed while dispatching orchestration command ",
];

const SQLITE_RECOVERY_MESSAGES = new Map<number, string>([
  [
    5,
    "The Winograd server database is busy (SQLITE_BUSY). Wait a moment, then retry. If this keeps happening, check for another Winograd process using the same data directory on the server.",
  ],
  [
    6,
    "The Winograd server database is locked (SQLITE_LOCKED). Wait a moment, then retry. If this keeps happening, check the server logs for the process holding the database lock.",
  ],
  [
    8,
    "The Winograd server database is read-only (SQLITE_READONLY). On the machine running the server, check that its data directory is writable and its disk is mounted read-write, then retry.",
  ],
  [
    10,
    "The Winograd server could not read or write its database (SQLITE_IOERR). On the machine running the server, check free disk space and disk health, then retry. If it still fails, check the server logs.",
  ],
  [
    11,
    "The Winograd server database appears damaged (SQLITE_CORRUPT). Preserve the server data directory and check the server logs before restoring a database backup.",
  ],
  [
    13,
    "The Winograd server could not save this change because its database or disk is full (SQLITE_FULL). Free space on the machine running the server, then retry. If space is available, check the server logs for a database size limit.",
  ],
  [
    14,
    "The Winograd server could not open a database file (SQLITE_CANTOPEN). On the machine running the server, check free disk space and that its data and temporary directories exist and are writable, then retry. If it still fails, check the server logs.",
  ],
  [
    26,
    "The Winograd server could not read its database file (SQLITE_NOTADB). Preserve the server data directory and check the configured database path and server logs before restoring a database backup.",
  ],
]);

function databaseErrorMessage(cause: unknown): string | undefined {
  if (!SqlError.isSqlError(cause)) return undefined;

  let inner: unknown = cause.cause;
  const seen = new Set<unknown>();

  while (Predicate.isObject(inner) && !seen.has(inner)) {
    seen.add(inner);

    // node:sqlite uses extended result codes; their low byte is the primary code.
    if (Predicate.isNumber(inner.errcode) && Number.isInteger(inner.errcode) && inner.errcode > 0) {
      const message = SQLITE_RECOVERY_MESSAGES.get(inner.errcode & 0xff);

      if (message !== undefined) return message;
    }

    inner = inner.cause;
  }

  return "The Winograd server could not complete this database request. Retry once; if it still fails, check the server logs for the database error.";
}

export function userFacingDatabaseErrorMessage(cause: unknown): string | undefined {
  const seen = new Set<unknown>();
  let value = cause;

  while (Predicate.isObject(value) && !seen.has(value)) {
    seen.add(value);
    const message = databaseErrorMessage(value);

    if (message !== undefined) return message;
    value = value.cause;
  }

  return undefined;
}

const CAPABILITY_REJECTION_MESSAGES = new Map<string, (provider: string) => string>([
  ["queued_messages", (p) => `${p} cannot queue messages behind an active run.`],
  [
    "active_steering",
    (p) => `${p} cannot redirect an active run. Stop it first, then send the message.`,
  ],
  [
    "interrupt_restart_steering",
    (p) => `${p} cannot redirect an active run. Stop it first, then send the message.`,
  ],
  ["interrupt", (p) => `${p} cannot stop a run once it has started.`],
  ["native_fork", (p) => `${p} cannot fork this thread natively.`],
  ["fork_from_turn", (p) => `${p} cannot fork from an earlier point in this thread.`],
  [
    "rollback",
    (p) =>
      `${p} cannot rewind its conversation, so this checkpoint cannot be restored on this thread.`,
  ],
  [
    "rollback_snapshot",
    (p) =>
      `${p} did not report its rewound conversation state, so the checkpoint was not restored.`,
  ],
  ["context_handoff", (p) => `${p} cannot receive the context handoff needed for this switch.`],
  [
    "strong_terminal_status",
    (p) => `${p} cannot confirm when its runs finish reliably enough for this.`,
  ],
]);

function providerDisplayName(instanceId: string): string {
  // SAFETY: Unknown instance ids index to undefined, which the next line handles.
  const known = PROVIDER_DISPLAY_NAMES[instanceId as ProviderDriverKind];

  if (known !== undefined) return known;
  const trimmed = instanceId.replace(/Agent$/i, "").trim();

  if (trimmed.length === 0) return instanceId;

  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

function policyRejectionMessage(cause: unknown): string | undefined {
  if (!Predicate.isObject(cause) || !Predicate.isString(cause.providerInstanceId)) return undefined;
  const provider = providerDisplayName(cause.providerInstanceId);

  const capability = Predicate.isString(cause.capability) ? cause.capability : "";

  if (Predicate.isTagged(cause, "CommandPolicyCapabilityUnsupportedError")) {
    return CAPABILITY_REJECTION_MESSAGES.get(capability)?.(provider);
  }

  return undefined;
}

function textValue(text: string): string | undefined {
  return text.trim().length > 0 ? text.trim() : undefined;
}

function messageFrom(cause: unknown): string | undefined {
  if (Predicate.isString(cause)) {
    return textValue(cause);
  }

  const friendly = policyRejectionMessage(cause);

  if (friendly !== undefined) {
    return friendly;
  }

  if (cause instanceof Error) {
    return Predicate.isString(cause.message) ? textValue(cause.message) : undefined;
  }

  if (!Predicate.isObject(cause)) {
    return undefined;
  }

  const detail = Predicate.isString(cause.detail) ? textValue(cause.detail) : undefined;

  return detail ?? (Predicate.isString(cause.message) ? textValue(cause.message) : undefined);
}

function isGenericErrorMessage(message: string): boolean {
  return GENERIC_ERROR_PREFIXES.some((prefix) => message.startsWith(prefix));
}

function collectErrorMessages(cause: unknown, seen: Set<unknown>): ReadonlyArray<string> {
  if (cause === undefined || cause === null || seen.has(cause)) {
    return [];
  }

  seen.add(cause);

  if (Array.isArray(cause)) {
    return cause.flatMap((item) => collectErrorMessages(item, seen));
  }

  const databaseMessage = databaseErrorMessage(cause);

  if (databaseMessage !== undefined) return [databaseMessage];

  const message = messageFrom(cause);

  if (!Predicate.isObject(cause)) {
    return message === undefined ? [] : [message];
  }

  const nested = [
    ...collectErrorMessages(cause.cause, seen),
    ...collectErrorMessages(cause.error, seen),
    ...collectErrorMessages(cause.errors, seen),
  ];

  return message === undefined ? nested : [message, ...nested];
}

export function userFacingDispatchErrorMessage(cause: unknown): string | undefined {
  const messages = collectErrorMessages(cause, new Set()).filter(
    (message, index, allMessages) =>
      !isGenericErrorMessage(message) && allMessages.indexOf(message) === index,
  );

  return messages.at(-1);
}
