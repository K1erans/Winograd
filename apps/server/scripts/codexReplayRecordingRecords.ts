import { Predicate } from "effect";

const REPLAY_WORKSPACE_PLACEHOLDER = "<workspace>";
const REPLAY_HOME = "/home/replay-user";
const REPLAY_CHECKOUT = "/home/replay-user/t3code";
const REPLAY_HOSTNAME = "replay-host";

const REPLAY_VALUES_BY_KEY = {
  installationId: "00000000-0000-4000-8000-000000000000",
  planType: "unknown",
} satisfies Readonly<Record<string, string>>;

/** A logged JSON-RPC payload; outgoing payloads may still hold undefined fields. */
export type CodexRecordedValue =
  | string
  | number
  | boolean
  | null
  | undefined
  | ReadonlyArray<CodexRecordedValue>
  | CodexRecordedObject;

export interface CodexRecordedObject {
  readonly [key: string]: CodexRecordedValue;
}

export interface CodexReplayRecord {
  readonly type: "expect_outbound" | "emit_inbound" | "runtime_exit";
  readonly label?: string;
  readonly frame?: CodexRecordedValue;
  readonly status?: "success";
}

interface CodexReplayRecordingMachine {
  readonly home: string;
  readonly hostname: string;
  readonly checkout: string;
}

function isCodexRecordedArray(
  value: CodexRecordedValue,
): value is ReadonlyArray<CodexRecordedValue> {
  return Array.isArray(value);
}

export function isCodexRecordedObject(value: CodexRecordedValue): value is CodexRecordedObject {
  return Predicate.isObjectOrArray(value) && !Array.isArray(value);
}

function replayValueForKey(key: string | undefined): string | undefined {
  if (key === "installationId" || key === "planType") return REPLAY_VALUES_BY_KEY[key];

  return undefined;
}

function withWorkspacePlaceholder(
  value: CodexRecordedValue,
  workspace: string,
): CodexRecordedValue {
  if (value === workspace) {
    return REPLAY_WORKSPACE_PLACEHOLDER;
  }

  if (isCodexRecordedArray(value)) {
    return value.map((entry) => withWorkspacePlaceholder(entry, workspace));
  }

  if (!isCodexRecordedObject(value)) {
    return value;
  }

  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [key, withWorkspacePlaceholder(entry, workspace)]),
  );
}

function withoutMachineIdentity(
  value: CodexRecordedValue,
  machine: CodexReplayRecordingMachine,
  key?: string,
): CodexRecordedValue {
  if (Predicate.isString(value)) {
    const replacement = replayValueForKey(key);

    if (replacement !== undefined) return replacement;

    return value === machine.hostname
      ? REPLAY_HOSTNAME
      : value.replaceAll(machine.checkout, REPLAY_CHECKOUT).replaceAll(machine.home, REPLAY_HOME);
  }

  if (isCodexRecordedArray(value)) {
    return value.map((entry) => withoutMachineIdentity(entry, machine));
  }

  if (!isCodexRecordedObject(value)) {
    return value;
  }

  return Object.fromEntries(
    Object.entries(value).map(([entryKey, entry]) => [
      entryKey,
      withoutMachineIdentity(entry, machine, entryKey),
    ]),
  );
}

export function codexReplayRecordingOutputRecords(
  records: ReadonlyArray<CodexReplayRecord>,
  options: {
    readonly workspace: string;
    readonly machine?: CodexReplayRecordingMachine;
  },
): ReadonlyArray<CodexReplayRecord> {
  return records.map((record) => {
    const named =
      record.type === "expect_outbound"
        ? { ...record, frame: withWorkspacePlaceholder(record.frame, options.workspace) }
        : record;

    return options.machine === undefined || !("frame" in named)
      ? named
      : { ...named, frame: withoutMachineIdentity(named.frame, options.machine) };
  });
}
