import type { OpencodeClient } from "@opencode-ai/sdk/v2";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderReplayEntry, type ProviderReplayTranscript } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Duration from "effect/Duration";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { OpenCodeAdapterV2Driver } from "@t3tools/provider-opencode/server";
import * as OpenCodeRuntime from "@t3tools/provider-opencode/server/OpenCodeRuntime";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { ProviderAdapterDriverCreateError } from "@t3tools/provider-core/server/adapterDriver";
import * as ProviderAdapterRegistry from "../ProviderAdapterRegistry.ts";
import { type OrchestratorV2ProviderReplayHarness } from "../testkit/ProviderReplayHarness.ts";
import {
  OPENCODE_DEFAULT_INSTANCE_ID,
  OPENCODE_PROVIDER,
  OPENCODE_SDK_PROTOCOL,
} from "@t3tools/provider-opencode/testing";
import { Predicate } from "effect";

const OPENCODE_SDK_REPLAY_PROTOCOL = OPENCODE_SDK_PROTOCOL;

const OpenCodeSdkReplayTranscript = Schema.Struct({
  provider: Schema.Literal(OPENCODE_PROVIDER),
  protocol: Schema.Literal(OPENCODE_SDK_REPLAY_PROTOCOL),
  version: Schema.String,
  scenario: Schema.String,
  metadata: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  entries: Schema.Array(ProviderReplayEntry),
});

export type OpenCodeSdkReplayTranscript = typeof OpenCodeSdkReplayTranscript.Type;

const decodeOpenCodeSdkReplayTranscript = Schema.decodeUnknownEffect(OpenCodeSdkReplayTranscript);

export class OpenCodeReplayTranscriptDecodeError extends Schema.TaggedError<OpenCodeReplayTranscriptDecodeError>()(
  "OpenCodeReplayTranscriptDecodeError",
  {
    driver: Schema.optional(Schema.String),
    protocol: Schema.optional(Schema.String),
    scenario: Schema.optional(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to decode OpenCode replay transcript for scenario ${this.scenario ?? "<unknown>"}.`;
  }
}

export class OpenCodeReplayMismatchError extends Schema.TaggedError<OpenCodeReplayMismatchError>()(
  "OpenCodeReplayMismatchError",
  {
    scenario: Schema.String,
    cursor: Schema.Number,
    expected: Schema.Unknown,
    actual: Schema.Unknown,
  },
) {
  override get message(): string {
    return `OpenCode replay frame mismatch at cursor ${this.cursor} in scenario ${this.scenario}.`;
  }
}

export class OpenCodeReplayIncompleteError extends Schema.TaggedError<OpenCodeReplayIncompleteError>()(
  "OpenCodeReplayIncompleteError",
  {
    scenario: Schema.String,
    cursor: Schema.Number,
    remaining: Schema.Number,
  },
) {
  override get message(): string {
    return `OpenCode replay ended with ${this.remaining} unconsumed entries in scenario ${this.scenario}.`;
  }
}

export const OpenCodeReplayError = Schema.Union([
  OpenCodeReplayTranscriptDecodeError,
  OpenCodeReplayMismatchError,
  OpenCodeReplayIncompleteError,
]);

export type OpenCodeReplayError = typeof OpenCodeReplayError.Type;

export const OpenCodeOrchestratorReplayHarnessError = Schema.Union([
  OpenCodeReplayError,
  ProviderAdapterDriverCreateError,
]);

export type OpenCodeOrchestratorReplayHarnessError =
  typeof OpenCodeOrchestratorReplayHarnessError.Type;

/** A recorded or outbound replay value: JSON, plus `undefined` for fields the SDK omits. */
export type ReplayValue =
  | string
  | number
  | boolean
  | null
  | undefined
  | ReadonlyArray<ReplayValue>
  | ReplayFields;

export interface ReplayFields {
  readonly [key: string]: ReplayValue;
}

// Replay frames come from JSON transcripts, so only the outer layer is checked; nested values are checked as they are read.
function isReplayValue(value: unknown): value is ReplayValue {
  return (
    value === null ||
    value === undefined ||
    Predicate.isString(value) ||
    Predicate.isNumber(value) ||
    Predicate.isBoolean(value) ||
    Predicate.isObjectOrArray(value)
  );
}

export function isReplayFields(value: ReplayValue): value is ReplayFields {
  return Predicate.isObject(value);
}

function replayValueMatches(expected: ReplayValue, actual: ReplayValue): boolean {
  if (expected === "<any>" || expected === "<workspace>") return true;

  if (expected === "<string>") return Predicate.isString(actual) && actual.length > 0;

  if (Array.isArray(expected)) {
    return (
      Array.isArray(actual) &&
      expected.length === actual.length &&
      expected.every((entry, index) => replayValueMatches(entry, actual[index]))
    );
  }

  if (isReplayFields(expected)) {
    if (!isReplayFields(actual)) return false;

    return Object.entries(expected).every(([key, value]) => replayValueMatches(value, actual[key]));
  }

  return Object.is(expected, actual);
}

function frameRecord(frame: ReplayValue): ReplayFields | null {
  return isReplayFields(frame) ? frame : null;
}

function entryFrame(
  entry: Exclude<ProviderReplayEntry, { readonly type: "runtime_exit" }>,
): ReplayValue {
  return isReplayValue(entry.frame) ? entry.frame : undefined;
}

function materializeMessageIds(
  value: ReplayValue,
  messageIds: ReadonlyMap<string, string>,
): ReplayValue {
  if (Array.isArray(value)) return value.map((entry) => materializeMessageIds(entry, messageIds));
  const record = frameRecord(value);

  if (record === null) return value;

  return Object.fromEntries(
    Object.entries(record).map(([key, entry]) => [
      key,
      Predicate.isString(entry) &&
      (key === "id" ||
        key === "messageID" ||
        key === "parentID" ||
        key === "inboxID" ||
        key === "before")
        ? (messageIds.get(entry) ?? entry)
        : materializeMessageIds(entry, messageIds),
    ]),
  );
}

export class OpenCodeReplayController {
  private cursor = 0;
  exited = false;

  get finished(): boolean {
    return this.cursor >= this.transcript.entries.length;
  }
  private readonly waiters = new Set<() => void>();
  private failure: { readonly cause: unknown } | null = null;
  private readonly transcript: ProviderReplayTranscript;
  private messageIds = new Map<string, string>();

  constructor(transcript: ProviderReplayTranscript) {
    this.transcript = transcript;
  }

  async expectOutbound(actual: ReplayValue): Promise<void> {
    try {
      const entry = this.transcript.entries[this.cursor];

      const expectedFrame =
        entry?.type === "expect_outbound" ? frameRecord(entryFrame(entry)) : null;

      const actualFrame = frameRecord(actual);
      const messageIds = new Map(this.messageIds);
      let conflictingMessageId = false;
      const idKey = expectedFrame?.type === "session.promptAsync" ? "messageID" : "id";

      if (
        (expectedFrame?.type === "session.promptAsync" ||
          expectedFrame?.type === "session.prompt") &&
        actualFrame?.type === expectedFrame.type
      ) {
        const recordedId = frameRecord(expectedFrame.input)?.[idKey];
        const actualId = frameRecord(actualFrame.input)?.[idKey];

        if (
          Predicate.isString(recordedId) &&
          Predicate.isString(actualId) &&
          recordedId !== "<any>" &&
          recordedId !== "<workspace>" &&
          !messageIds.has(recordedId)
        ) {
          conflictingMessageId = [...messageIds.values()].includes(actualId);

          if (!conflictingMessageId) messageIds.set(recordedId, actualId);
        }
      }

      const expected =
        entry?.type === "expect_outbound"
          ? materializeMessageIds(entryFrame(entry), messageIds)
          : undefined;

      if (
        conflictingMessageId ||
        entry?.type !== "expect_outbound" ||
        !replayValueMatches(expected, actual)
      ) {
        throw new OpenCodeReplayMismatchError({
          scenario: this.transcript.scenario,
          cursor: this.cursor,
          expected: entry?.type === "expect_outbound" ? expected : (entry ?? null),
          actual,
        });
      }

      this.messageIds = messageIds;
      this.advance();
    } catch (cause) {
      this.fail(cause);
      throw cause;
    }
  }

  async response(operation: string): Promise<ReplayValue> {
    while (true) {
      this.throwFailure();
      const entry = this.transcript.entries[this.cursor];

      if (entry?.type === "emit_inbound") {
        const frame = frameRecord(entryFrame(entry));

        if (frame?.type === "sdk.response" && frame.operation === operation) {
          if (entry.afterMs !== undefined && entry.afterMs > 0) {
            await Effect.runPromise(Effect.sleep(Duration.millis(entry.afterMs)));
          }

          const data = materializeMessageIds(frame.data, this.messageIds);
          this.advance();

          return data;
        }
      }

      if (entry?.type === "runtime_exit") {
        const mismatch = new OpenCodeReplayMismatchError({
          scenario: this.transcript.scenario,
          cursor: this.cursor,
          expected: { type: "sdk.response", operation },
          actual: entry,
        });

        this.fail(mismatch);
        throw mismatch;
      }

      await this.changed();
    }
  }

  async untilEventsDelivered(): Promise<void> {
    while (true) {
      this.throwFailure();
      const entry = this.transcript.entries[this.cursor];

      if (entry?.type !== "emit_inbound" || frameRecord(entryFrame(entry))?.type !== "sdk.event")
        return;
      await this.changed();
    }
  }

  /** Waits for events and responses to be consumed so concurrent HTTP requests cannot match earlier answers. */
  async untilInboundDelivered(): Promise<void> {
    while (true) {
      this.throwFailure();

      if (this.transcript.entries[this.cursor]?.type !== "emit_inbound") return;
      await this.changed();
    }
  }

  async *events(
    signal?: AbortSignal,
    beforeEmit?: (label: string | undefined) => Promise<void>,
  ): AsyncIterable<ReplayValue> {
    while (true) {
      if (signal?.aborted === true) return;
      this.throwFailure();
      const entry = this.transcript.entries[this.cursor];

      if (entry?.type === "emit_inbound") {
        const frame = frameRecord(entryFrame(entry));

        if (frame?.type === "sdk.event") {
          if (beforeEmit !== undefined) await beforeEmit(entry.label);

          if (entry.afterMs !== undefined && entry.afterMs > 0) {
            await Effect.runPromise(Effect.sleep(Duration.millis(entry.afterMs)));
          }

          const event = materializeMessageIds(frame.event, this.messageIds);
          this.advance();
          yield event;
          continue;
        }
      }

      if (entry?.type === "runtime_exit") {
        this.advance();

        if (entry.status === "success") {
          this.exited = true;

          return;
        }

        const mismatch = new OpenCodeReplayMismatchError({
          scenario: this.transcript.scenario,
          cursor: this.cursor - 1,
          expected: { status: "success" },
          actual: entry,
        });

        this.fail(mismatch);
        throw mismatch;
      }

      await this.changed(signal);
    }
  }

  assertComplete(): void {
    while (this.transcript.entries[this.cursor]?.type === "runtime_exit") {
      const exit = this.transcript.entries[this.cursor];

      if (exit?.type !== "runtime_exit" || exit.status !== "success") break;
      this.cursor += 1;
    }

    this.throwFailure();

    if (this.cursor !== this.transcript.entries.length) {
      throw new OpenCodeReplayIncompleteError({
        scenario: this.transcript.scenario,
        cursor: this.cursor,
        remaining: this.transcript.entries.length - this.cursor,
      });
    }
  }

  private advance(): void {
    this.cursor += 1;

    for (const waiter of this.waiters) waiter();
    this.waiters.clear();
  }

  private fail(cause: unknown): void {
    this.failure = { cause };

    for (const waiter of this.waiters) waiter();
    this.waiters.clear();
  }

  private throwFailure(): void {
    if (this.failure !== null) throw this.failure.cause;
  }

  private changed(signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      let settled = false;

      const done = () => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", done);
        this.waiters.delete(done);
        resolve();
      };

      this.waiters.add(done);
      signal?.addEventListener("abort", done, { once: true });

      if (signal?.aborted === true) done();
    });
  }
}

/** The SDK methods the replay client implements; the adapter reaches only these. */
type ReplaySdkClient = {
  readonly [Group in keyof OpencodeClient]?: {
    readonly [Member in keyof OpencodeClient[Group]]?: OpencodeClient[Group][Member] extends (
      ...args: never
    ) => Promise<object>
      ? (...args: never) => Promise<object>
      : OpencodeClient[Group][Member];
  };
};

function makeReplayClient(controller: OpenCodeReplayController): OpencodeClient {
  const request = async (operation: string, input: ReplayFields) => {
    await controller.expectOutbound({ type: operation, input });

    return { data: await controller.response(operation) };
  };

  const client: ReplaySdkClient = {
    event: {
      subscribe: async (_input?: ReplayFields, options?: { readonly signal?: AbortSignal }) => {
        await controller.expectOutbound({ type: "event.subscribe" });

        return { stream: controller.events(options?.signal) };
      },
    },
    session: {
      create: (input: ReplayFields) => request("session.create", input),
      get: (input: ReplayFields) => request("session.get", input),
      children: (input: ReplayFields) => request("session.children", input),
      update: (input: ReplayFields) => request("session.update", input),
      messages: (input: ReplayFields) => request("session.messages", input),
      promptAsync: (input: ReplayFields) => request("session.promptAsync", input),
      abort: (input: ReplayFields) => request("session.abort", input),
      revert: (input: ReplayFields) => request("session.revert", input),
      unrevert: (input: ReplayFields) => request("session.unrevert", input),
      fork: (input: ReplayFields) => request("session.fork", input),
    },
    permission: {
      reply: (input: ReplayFields) => request("permission.reply", input),
    },
    question: {
      reply: (input: ReplayFields) => request("question.reply", input),
    },
    mcp: {
      status: () => request("mcp.status", {}),
      add: (input: ReplayFields) => request("mcp.add", input),
    },
  };

  // SAFETY: the adapter calls only these SDK methods, always with plain JSON request objects, and reads only `data` and `stream`.
  return client as OpencodeClient;
}

function layerOpenCodeReplayRuntime(transcript: OpenCodeSdkReplayTranscript) {
  return Layer.effect(
    OpenCodeRuntime.OpenCodeRuntime,
    Effect.gen(function* () {
      const controller = new OpenCodeReplayController(transcript);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          controller.assertComplete();
        }),
      );
      const client = makeReplayClient(controller);

      return OpenCodeRuntime.OpenCodeRuntime.of({
        startOpenCodeServerProcess: () =>
          Effect.fail(
            new OpenCodeRuntime.OpenCodeRuntimeError({
              operation: "startOpenCodeServerProcess",
              detail: "OpenCode replay uses an external in-memory SDK boundary.",
            }),
          ),
        connectToOpenCodeServer: () =>
          Effect.succeed({
            url: "replay://opencode",
            version: "0.0.0-replay",
            exitCode: null,
            external: true,
          }),
        runOpenCodeCommand: () =>
          Effect.fail(
            new OpenCodeRuntime.OpenCodeRuntimeError({
              operation: "runOpenCodeCommand",
              detail: "OpenCode replay does not execute commands.",
            }),
          ),
        createOpenCodeSdkClient: () => client,
        loadOpenCodeInventory: () =>
          Effect.fail(
            new OpenCodeRuntime.OpenCodeRuntimeError({
              operation: "loadOpenCodeInventory",
              detail: "OpenCode replay does not load inventory.",
            }),
          ),
        loadOpenCodeSkills: () =>
          Effect.fail(
            new OpenCodeRuntime.OpenCodeRuntimeError({
              operation: "loadOpenCodeSkills",
              detail: "OpenCode replay does not load skills.",
            }),
          ),
      } satisfies OpenCodeRuntime.OpenCodeRuntime["Service"]);
    }),
  );
}

function layerOpenCodeProviderAdapterRegistryReplay(transcript: OpenCodeSdkReplayTranscript) {
  return ProviderAdapterRegistry.layerFromAdaptersEffect(
    OpenCodeAdapterV2Driver.create({
      instanceId: OPENCODE_DEFAULT_INSTANCE_ID,
      environment: [],
      displayName: undefined,
      enabled: true,
      config: { ...OpenCodeAdapterV2Driver.defaultConfig(), serverUrl: "replay://opencode" },
    }).pipe(Effect.map((adapter) => [adapter])),
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        layerOpenCodeReplayRuntime(transcript),
        TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
        NodeServices.layer,
        IdAllocator.layer,
        Layer.succeed(
          ProviderEventLoggers.ProviderEventLoggers,
          ProviderEventLoggers.NoOpProviderEventLoggers,
        ),
      ),
    ),
  );
}

function transcriptMetadata(transcript: ProviderReplayTranscript) {
  return {
    provider: transcript.provider,
    protocol: transcript.protocol,
    scenario: transcript.scenario,
  };
}

export const OpenCodeOrchestratorReplayHarness: OrchestratorV2ProviderReplayHarness<
  OpenCodeSdkReplayTranscript,
  OpenCodeOrchestratorReplayHarnessError
> = {
  driver: OPENCODE_PROVIDER,
  decodeTranscript: (transcript) =>
    decodeOpenCodeSdkReplayTranscript(transcript).pipe(
      Effect.mapError(
        (cause) =>
          new OpenCodeReplayTranscriptDecodeError({
            ...transcriptMetadata(transcript),
            cause,
          }),
      ),
    ),
  makeProviderAdapterRegistryLayer: layerOpenCodeProviderAdapterRegistryReplay,
};
