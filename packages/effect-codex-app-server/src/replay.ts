import { pipe } from "effect/Function";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";

import * as CodexClient from "./client.ts";
import * as CodexError from "./errors.ts";
import { Predicate } from "effect";

export const CodexAppServerReplayEntry = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("expect_outbound"),
    label: Schema.optional(Schema.String),
    frame: Schema.Unknown,
  }),
  Schema.Struct({
    type: Schema.Literal("emit_inbound"),
    label: Schema.optional(Schema.String),
    frame: Schema.Unknown,
    afterMs: Schema.optional(Schema.Number),
  }),
  Schema.Struct({
    type: Schema.Literal("runtime_exit"),
    status: Schema.Literals(["success", "error", "cancelled"]),
    error: Schema.optional(Schema.Unknown),
  }),
]);

export type CodexAppServerReplayEntry = typeof CodexAppServerReplayEntry.Type;

export const CodexAppServerReplayTranscript = Schema.Struct({
  provider: Schema.Literal("codex"),
  protocol: Schema.Literal("codex.app-server"),
  version: Schema.String,
  scenario: Schema.String,
  metadata: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  entries: Schema.Array(CodexAppServerReplayEntry),
});

export type CodexAppServerReplayTranscript = typeof CodexAppServerReplayTranscript.Type;

const decodeOutboundJsonFrame = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json));
const decodeJsonOption = Schema.decodeUnknownOption(Schema.Json);

type ReplayFrameEntry = Extract<
  CodexAppServerReplayEntry,
  { readonly type: "expect_outbound" | "emit_inbound" }
>;

const decodeReplayEntryFrame = (entry: ReplayFrameEntry): Schema.Json =>
  Option.getOrElse(decodeJsonOption(entry.frame), () => {
    const serialized = JSON.stringify(entry.frame);

    return serialized === undefined ? null : decodeOutboundJsonFrame(serialized);
  });

const isJsonObject = (value: Schema.Json | undefined): value is Schema.JsonObject =>
  Predicate.isObject(value);

export class CodexAppServerReplayJsonParseError extends Schema.TaggedError<CodexAppServerReplayJsonParseError>()(
  "CodexAppServerReplayJsonParseError",
  {
    scenario: Schema.String,
    line: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to parse outbound Codex app-server replay frame for scenario ${this.scenario}.`;
  }
}

export class CodexAppServerReplayExhaustedError extends Schema.TaggedError<CodexAppServerReplayExhaustedError>()(
  "CodexAppServerReplayExhaustedError",
  {
    scenario: Schema.String,
    cursor: Schema.Number,
    actual: Schema.Unknown,
  },
) {
  override get message(): string {
    return `Codex app-server replay transcript exhausted before outbound frame ${this.cursor} in scenario ${this.scenario}.`;
  }
}

export class CodexAppServerReplayUnexpectedOutboundError extends Schema.TaggedError<CodexAppServerReplayUnexpectedOutboundError>()(
  "CodexAppServerReplayUnexpectedOutboundError",
  {
    scenario: Schema.String,
    cursor: Schema.Number,
    expectedType: Schema.String,
    actual: Schema.Unknown,
  },
) {
  override get message(): string {
    return `Unexpected outbound Codex app-server frame at replay cursor ${this.cursor} in scenario ${this.scenario}.`;
  }
}

export class CodexAppServerReplayFrameMismatchError extends Schema.TaggedError<CodexAppServerReplayFrameMismatchError>()(
  "CodexAppServerReplayFrameMismatchError",
  {
    scenario: Schema.String,
    cursor: Schema.Number,
    label: Schema.optional(Schema.String),
    expected: Schema.Unknown,
    actual: Schema.Unknown,
  },
) {
  override get message(): string {
    return `Outbound Codex app-server frame did not match replay cursor ${this.cursor} in scenario ${this.scenario}. Expected ${JSON.stringify(this.expected)}, received ${JSON.stringify(this.actual)}.`;
  }
}

export class CodexAppServerReplayRuntimeExitError extends Schema.TaggedError<CodexAppServerReplayRuntimeExitError>()(
  "CodexAppServerReplayRuntimeExitError",
  {
    scenario: Schema.String,
    cursor: Schema.Number,
    status: Schema.Literals(["error", "cancelled"]),
    error: Schema.optional(Schema.Unknown),
  },
) {
  override get message(): string {
    return `Codex app-server replay exited with status ${this.status} at cursor ${this.cursor} in scenario ${this.scenario}.`;
  }
}

export const CodexAppServerReplayError = Schema.Union([
  CodexAppServerReplayJsonParseError,
  CodexAppServerReplayExhaustedError,
  CodexAppServerReplayUnexpectedOutboundError,
  CodexAppServerReplayFrameMismatchError,
  CodexAppServerReplayRuntimeExitError,
]);

export type CodexAppServerReplayError = typeof CodexAppServerReplayError.Type;

export interface CodexAppServerReplayState {
  readonly cursor: number;
  readonly failure: CodexAppServerReplayError | null;
}

export interface CodexAppServerReplayDriver {
  readonly transcript: CodexAppServerReplayTranscript;
  readonly state: Ref.Ref<CodexAppServerReplayState>;
  readonly beforeEmitInbound?: (
    entry: Extract<CodexAppServerReplayEntry, { readonly type: "emit_inbound" }>,
  ) => Effect.Effect<void>;
}

const encoder = new TextEncoder();

function stableStringify(value: Schema.Json | undefined): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }

  if (isJsonObject(value)) {
    return `{${Object.keys(value)
      .toSorted()
      .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`)
      .join(",")}}`;
  }

  return JSON.stringify(value);
}

function normalizeContextHandoffText(value: string): string {
  if (!value.startsWith("Context handoff (")) {
    return value;
  }

  const userMessageMarker = "\n\nUser message:\n";
  const userMessageIndex = value.indexOf(userMessageMarker);
  const headerEndIndex = value.indexOf(":\n");

  if (headerEndIndex === -1 || userMessageIndex === -1 || headerEndIndex >= userMessageIndex) {
    return value;
  }

  return `${value.slice(0, headerEndIndex + 2)}<dynamic-summary>${value.slice(userMessageIndex)}`;
}

function normalizeReplayFrame(value: Schema.Json): Schema.Json {
  if (Predicate.isString(value)) {
    return normalizeContextHandoffText(value);
  }

  if (Array.isArray(value)) {
    return value.map(normalizeReplayFrame);
  }

  if (!isJsonObject(value)) {
    return value;
  }

  const normalized: Record<string, Schema.Json> = {};

  for (const [key, entry] of Object.entries(value)) {
    normalized[key] = normalizeReplayFrame(entry);
  }

  if (normalized.method === "initialize" && isJsonObject(normalized.params)) {
    const params = normalized.params;

    // Recordings predate the app's rename, so the client's branding is not compared.
    if (isJsonObject(params.clientInfo)) {
      normalized.params = {
        ...params,
        clientInfo: {
          ...params.clientInfo,
          name: "<ignored>",
          title: "<ignored>",
          version: "<ignored>",
        },
      };
    }
  }

  if (normalized.method === "turn/start" && isJsonObject(normalized.params)) {
    const params = { ...normalized.params };

    // Older recordings used `never` for full access, before MCP prompts were kept interactive.
    if (
      params.approvalPolicy === "never" ||
      stableStringify(params.approvalPolicy) ===
        stableStringify({
          granular: {
            mcp_elicitations: true,
            request_permissions: false,
            rules: false,
            sandbox_approval: false,
            skill_approval: false,
          },
        })
    ) {
      delete params.approvalPolicy;
    }

    if (isJsonObject(params.sandboxPolicy) && params.sandboxPolicy.type === "dangerFullAccess") {
      delete params.sandboxPolicy;
    }

    if (isJsonObject(params.collaborationMode)) {
      const collaborationMode = { ...params.collaborationMode };

      if (isJsonObject(collaborationMode.settings)) {
        collaborationMode.settings = {
          ...collaborationMode.settings,
          developer_instructions: "<ignored>",
        };
      }

      params.collaborationMode = collaborationMode;
    }

    normalized.params = params;
  }

  return normalized;
}

function recorderThreadConfigKeys(transcript: CodexAppServerReplayTranscript): ReadonlySet<string> {
  const keys = transcript.metadata?.recorderThreadConfigKeys;

  return new Set(Array.isArray(keys) ? keys.filter((key) => Predicate.isString(key)) : []);
}

/**
 * `cwd`, `model`, host-supplied MCP servers (machine-local URLs, short-lived
 * authorization headers) and the T3 thread id vary per machine or run, and
 * recorder-only keys are not the client's. The config read before a thread
 * request carries the same `cwd`.
 */
function normalizeThreadRequest(
  frame: Schema.Json,
  ignoredConfigKeys: ReadonlySet<string>,
): Schema.Json {
  if (!isJsonObject(frame)) return frame;

  if (frame.method === "config/read" && isJsonObject(frame.params)) {
    const { cwd: _cwd, ...params } = frame.params;

    return { ...frame, params };
  }

  if (
    (frame.method !== "thread/start" &&
      frame.method !== "thread/resume" &&
      frame.method !== "thread/fork") ||
    !isJsonObject(frame.params)
  ) {
    return frame;
  }

  const { cwd: _cwd, model: _model, config, ...params } = frame.params;

  // Older recordings omitted the source for ordinary threads.
  const normalizedParams =
    frame.method === "thread/start" && params.threadSource === "user"
      ? Object.fromEntries(Object.entries(params).filter(([key]) => key !== "threadSource"))
      : params;

  if (!isJsonObject(config)) return { ...frame, params: normalizedParams };

  const owned: Record<string, Schema.Json> = {};

  for (const [key, entry] of Object.entries(config)) {
    if (
      key !== "mcp_servers" &&
      !key.startsWith("mcp_servers.") &&
      key !== "shell_environment_policy.set.T3CODE_THREAD_ID" &&
      !ignoredConfigKeys.has(key)
    ) {
      owned[key] = entry;
    }
  }

  return { ...frame, params: { ...normalizedParams, config: owned } };
}

function sameFrame(
  left: Schema.Json,
  right: Schema.Json,
  ignoredConfigKeys: ReadonlySet<string> = new Set(),
): boolean {
  const normalize = (frame: Schema.Json) =>
    pipe(
      normalizeReplayFrame(frame),
      (request) => normalizeThreadRequest(request, ignoredConfigKeys),
      stableStringify,
    );

  return normalize(left) === normalize(right);
}

function normalizeLegacyInboundFrame(value: Schema.Json): Schema.Json {
  if (Array.isArray(value)) {
    return value.map(normalizeLegacyInboundFrame);
  }

  if (!isJsonObject(value)) {
    return value;
  }

  const normalized: Record<string, Schema.Json> = {};

  for (const [key, entry] of Object.entries(value)) {
    normalized[key] = normalizeLegacyInboundFrame(entry);
  }

  if (
    Predicate.isString(normalized.id) &&
    "modelProvider" in normalized &&
    "status" in normalized
  ) {
    if (normalized.sessionId === undefined) normalized.sessionId = normalized.id;

    if (normalized.projectId === undefined) normalized.projectId = null;
  }

  if (
    (normalized.method === "item/started" || normalized.method === "item/completed") &&
    isJsonObject(normalized.params)
  ) {
    const params = { ...normalized.params };

    if (normalized.method === "item/started" && params.startedAtMs === undefined) {
      params.startedAtMs = 0;
    }

    if (normalized.method === "item/completed" && params.completedAtMs === undefined) {
      params.completedAtMs = 0;
    }

    normalized.params = params;
  }

  if (
    Predicate.isString(normalized.method) &&
    normalized.method.endsWith("/requestApproval") &&
    isJsonObject(normalized.params)
  ) {
    const params = { ...normalized.params };

    if (params.startedAtMs === undefined) {
      params.startedAtMs = 0;
    }

    normalized.params = params;
  }

  if (normalized.method === "item/tool/requestUserInput" && isJsonObject(normalized.params)) {
    const params = { ...normalized.params };

    // Codex treats a legacy request without `isBlocking` as blocking.
    if (params.isBlocking === undefined) {
      params.isBlocking = true;
    }

    normalized.params = params;
  }

  return normalized;
}

function encodeInboundFrame(frame: Schema.Json): Uint8Array {
  return encoder.encode(`${JSON.stringify(normalizeLegacyInboundFrame(frame))}\n`);
}

function replayTransportError(
  error: CodexAppServerReplayError,
): CodexError.CodexAppServerTransportError {
  return new CodexError.CodexAppServerTransportError({
    operation: "read-input-stream",
    cause: error,
  });
}

export function layerReplay(
  transcript: CodexAppServerReplayTranscript,
): Layer.Layer<CodexClient.CodexAppServerClient, CodexAppServerReplayError> {
  return Layer.effect(CodexClient.CodexAppServerClient, makeReplayClient(transcript));
}

export const makeReplayDriver = Effect.fn("effect-codex-app-server/replay.makeReplayDriver")(
  function* (
    transcript: CodexAppServerReplayTranscript,
    options: Pick<CodexAppServerReplayDriver, "beforeEmitInbound"> = {},
  ) {
    return {
      transcript,
      state: yield* Ref.make<CodexAppServerReplayState>({ cursor: 0, failure: null }),
      ...options,
    } satisfies CodexAppServerReplayDriver;
  },
);

export function layerReplayWithDriver(
  driver: CodexAppServerReplayDriver,
): Layer.Layer<CodexClient.CodexAppServerClient, CodexAppServerReplayError> {
  return Layer.effect(CodexClient.CodexAppServerClient, makeReplayClientWithState(driver));
}

const makeReplayClient = Effect.fn("effect-codex-app-server/replay.makeReplayClient")(function* (
  transcript: CodexAppServerReplayTranscript,
  options: CodexClient.CodexAppServerClientOptions = {},
) {
  const driver = yield* makeReplayDriver(transcript);

  return yield* makeReplayClientWithState(driver, options);
});

const makeReplayClientWithState = Effect.fn(
  "effect-codex-app-server/replay.makeReplayClientWithState",
)(function* (
  driver: CodexAppServerReplayDriver,
  options: CodexClient.CodexAppServerClientOptions = {},
) {
  const transcript = driver.transcript;
  const ignoredThreadConfigKeys = recorderThreadConfigKeys(transcript);
  const input = yield* Queue.unbounded<Uint8Array, Cause.Done<void>>();
  const state = driver.state;
  const outboundRemainder = yield* Ref.make("");
  const decoder = new TextDecoder();

  const failReplay = (error: CodexAppServerReplayError) =>
    Ref.update(state, (current) => ({
      ...current,
      failure: current.failure ?? error,
    })).pipe(Effect.andThen(Queue.end(input)));

  const drainInbound = Effect.fn("effect-codex-app-server/replay.drainInbound")(function* () {
    while (true) {
      const current = yield* Ref.get(state);

      if (current.failure) {
        return;
      }

      const entry = transcript.entries[current.cursor];

      if (!entry) {
        return;
      }

      if (entry.type === "emit_inbound") {
        if (driver.beforeEmitInbound !== undefined) {
          yield* driver.beforeEmitInbound(entry);
        }

        if (entry.afterMs !== undefined && entry.afterMs > 0) {
          yield* Effect.sleep(Duration.millis(entry.afterMs));
        }

        yield* Queue.offer(input, encodeInboundFrame(decodeReplayEntryFrame(entry)));
        yield* Ref.update(state, (latest) => ({ ...latest, cursor: latest.cursor + 1 }));
        continue;
      }

      if (entry.type === "runtime_exit") {
        yield* Ref.update(state, (latest) => ({ ...latest, cursor: latest.cursor + 1 }));

        if (entry.status === "success") {
          yield* Queue.end(input);

          return;
        }

        yield* failReplay(
          new CodexAppServerReplayRuntimeExitError(
            entry.error === undefined
              ? { scenario: transcript.scenario, cursor: current.cursor, status: entry.status }
              : {
                  scenario: transcript.scenario,
                  cursor: current.cursor,
                  status: entry.status,
                  error: entry.error,
                },
          ),
        );

        return;
      }

      return;
    }
  });

  const processOutboundFrame = (actual: Schema.Json) =>
    drainInbound().pipe(
      Effect.andThen(
        Effect.gen(function* () {
          const current = yield* Ref.get(state);

          if (current.failure) {
            return;
          }

          const entry = transcript.entries[current.cursor];

          if (!entry) {
            yield* failReplay(
              new CodexAppServerReplayExhaustedError({
                scenario: transcript.scenario,
                cursor: current.cursor,
                actual,
              }),
            );

            return;
          }

          if (entry.type !== "expect_outbound") {
            yield* failReplay(
              new CodexAppServerReplayUnexpectedOutboundError({
                scenario: transcript.scenario,
                cursor: current.cursor,
                expectedType: entry.type,
                actual,
              }),
            );

            return;
          }

          if (!sameFrame(decodeReplayEntryFrame(entry), actual, ignoredThreadConfigKeys)) {
            yield* failReplay(
              new CodexAppServerReplayFrameMismatchError(
                entry.label === undefined
                  ? {
                      scenario: transcript.scenario,
                      cursor: current.cursor,
                      expected: entry.frame,
                      actual,
                    }
                  : {
                      scenario: transcript.scenario,
                      cursor: current.cursor,
                      label: entry.label,
                      expected: entry.frame,
                      actual,
                    },
              ),
            );

            return;
          }

          yield* Ref.update(state, (latest) => ({ ...latest, cursor: latest.cursor + 1 }));
          yield* drainInbound();
        }),
      ),
    );

  const processOutboundLine = (line: string) => {
    const trimmed = line.trim();

    if (trimmed.length === 0) {
      return Effect.void;
    }

    return Effect.try({
      try: () => decodeOutboundJsonFrame(trimmed),
      catch: (cause) =>
        new CodexAppServerReplayJsonParseError({
          scenario: transcript.scenario,
          line: trimmed,
          cause,
        }),
    }).pipe(
      Effect.matchEffect({
        onFailure: failReplay,
        onSuccess: processOutboundFrame,
      }),
    );
  };

  const processOutboundChunk = (chunk: string | Uint8Array) =>
    Ref.modify(outboundRemainder, (current) => {
      const text = Predicate.isString(chunk) ? chunk : decoder.decode(chunk, { stream: true });
      const combined = current + text;
      const lines = combined.split("\n");
      const nextRemainder = lines.pop() ?? "";

      return [lines.map((line) => line.replace(/\r$/, "")), nextRemainder] as const;
    }).pipe(
      Effect.flatMap((lines) => Effect.forEach(lines, processOutboundLine, { discard: true })),
    );

  const terminationError: Effect.Effect<CodexError.CodexAppServerError> = Ref.get(state).pipe(
    Effect.map((current) =>
      current.failure
        ? replayTransportError(current.failure)
        : new CodexError.CodexAppServerProcessExitedError({ code: 0 }),
    ),
  );

  const stdio = Stdio.make({
    args: Effect.succeed([]),
    stdin: Stream.fromQueue(input),
    stdout: () => Sink.forEach(processOutboundChunk),
    stderr: () => Sink.drain,
  });

  yield* drainInbound();

  return yield* CodexClient.make(stdio, options, terminationError);
});
