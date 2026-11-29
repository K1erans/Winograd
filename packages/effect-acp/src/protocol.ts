import type * as AcpCompat from "./compat.ts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Exit from "effect/Exit";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Stdio from "effect/Stdio";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcClientError from "effect/rpc/RpcClientError";
import * as RpcMessage from "effect/rpc/RpcMessage";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as RpcServer from "effect/rpc/RpcServer";

import * as AcpSchema from "./schema.ts";
import * as AcpSchemaV1 from "./_generated/schema-v1.gen.ts";
import { CLIENT_METHODS } from "./_generated/meta.gen.ts";
import * as AcpError from "./errors.ts";
import { isolateNotificationHandler } from "./_internal/shared.ts";

const isAcpError = Schema.is(AcpError.AcpError);

const RpcFromClientEncoded = Data.taggedEnum<RpcMessage.FromClientEncoded>();
const RpcFromServerEncoded = Data.taggedEnum<RpcMessage.FromServerEncoded>();
const RpcExitEncoded = Data.taggedEnum<RpcMessage.ResponseExitEncoded["exit"]>();

type RpcCauseReasonEncoded = Extract<
  RpcMessage.ResponseExitEncoded["exit"],
  { readonly _tag: "Failure" }
>["cause"][number];

const RpcCauseReasonEncoded = Data.taggedEnum<RpcCauseReasonEncoded>();

const OutgoingNotificationLog =
  Data.taggedEnum<
    Data.TaggedEnum<{ Notification: { readonly tag: string; readonly payload: unknown } }>
  >();

const wirePayload = (message: RpcMessage.RequestEncoded): Schema.Json | undefined =>
  // SAFETY: JSON-RPC wire messages come from JSON.parse, so params are JSON or omitted.
  message.payload as Schema.Json | undefined;

export interface AcpProtocolLogEvent {
  readonly direction: "incoming" | "outgoing";
  readonly stage: "raw" | "decoded" | "decode_failed";
  readonly payload: unknown;
}

export interface AcpRequestContext {
  readonly requestId: string;
  readonly method: string;
}

export function acpRequestIdentity(requestId: AcpError.AcpRequestId): string {
  const prefix = "$t3:jsonrpc:";

  if (Predicate.isNumber(requestId)) return `${prefix}number:${requestId}`;

  return requestId.startsWith(prefix) ? `${prefix}string:${requestId}` : requestId;
}

export type AcpRequestHandler<Request, Response> = (
  request: Request,
  context: AcpRequestContext,
) => Effect.Effect<Response, AcpError.AcpError>;

export type AcpIncomingNotification = Data.TaggedEnum<{
  SessionUpdate: {
    readonly method: typeof CLIENT_METHODS.session_update;
    readonly params:
      | AcpSchema.UpdateSessionNotification
      | AcpSchemaV1.SessionNotification
      | AcpCompat.SessionNotification;
  };
  ElicitationComplete: {
    readonly method: typeof CLIENT_METHODS.elicitation_complete | "session/elicitation/complete";
    readonly params: AcpSchema.CompleteElicitationNotification;
  };
  ExtNotification: {
    readonly method: string;
    readonly params: Schema.Json | undefined;
  };
}>;

export const AcpIncomingNotification = Data.taggedEnum<AcpIncomingNotification>();

export interface AcpStdio extends Omit<Stdio.Stdio, "stdin"> {
  readonly stdin: Stream.Stream<Uint8Array, PlatformError.PlatformError | AcpError.AcpError>;
}

export interface AcpPatchedProtocolOptions {
  readonly stdio: AcpStdio;
  readonly terminationError?: Effect.Effect<AcpError.AcpError>;
  readonly serverRequestMethods: ReadonlySet<string>;
  readonly logIncoming?: boolean;
  readonly logOutgoing?: boolean;
  readonly logger?: (event: AcpProtocolLogEvent) => Effect.Effect<void, never>;
  readonly onIncomingRequest?: (
    requestId: string,
    method: string,
    payload: Schema.Json | undefined,
  ) => Effect.Effect<void, never>;

  readonly transformSessionUpdate?: (
    notification:
      | AcpSchema.UpdateSessionNotification
      | AcpSchemaV1.SessionNotification
      | AcpCompat.SessionNotification,
  ) =>
    | AcpSchema.UpdateSessionNotification
    | AcpSchemaV1.SessionNotification
    | AcpCompat.SessionNotification;
  readonly onNotification?: (
    notification: AcpIncomingNotification,
  ) => Effect.Effect<void, AcpError.AcpError, never>;
  /**
   * Runs with the payload, as received, of a notification that failed to decode and is dropped.
   * It finishes before the next message is read; a failure in it does not stop the reader.
   */
  readonly onUndecodableNotification?: (
    method: string,
    payload: Schema.Json | undefined,
  ) => Effect.Effect<void, AcpError.AcpError, never>;
  readonly onExtRequest?: (
    method: string,
    params: Schema.Json | undefined,
    context: AcpRequestContext,
  ) => Effect.Effect<unknown, AcpError.AcpError, never>;
  readonly onTermination?: (error: AcpError.AcpError) => Effect.Effect<void, never, never>;
  readonly onOutgoingResponseFailure?: (
    requestId: string,
    error: AcpError.AcpError,
  ) => Effect.Effect<void, never>;
  readonly onOutgoingResponse?: (requestId: string) => Effect.Effect<void, never>;
  readonly testHooks?: {
    readonly onOutgoingWriteAdmitted?: () => Effect.Effect<void>;
    readonly onOutgoingWriterExit?: (input: {
      readonly intentionalEnd: boolean;
    }) => Effect.Effect<void>;
  };
}

/**
 * Provided to a request call, settles once that request is queued for writing. Messages queued
 * later are written after it; the call itself returns only with the reply.
 */
export const AcpOutgoingQueued = Context.Reference<Deferred.Deferred<void> | undefined>(
  "effect-acp/protocol/AcpOutgoingQueued",
  { defaultValue: () => undefined },
);

export interface AcpPatchedProtocol {
  readonly clientProtocol: RpcClient.Protocol["Service"];
  readonly serverProtocol: RpcServer.Protocol["Service"];
  readonly incoming: Stream.Stream<AcpIncomingNotification>;
  readonly request: <Payload>(
    method: string,
    payload: Payload,
  ) => Effect.Effect<unknown, AcpError.AcpError>;
  readonly notify: <Payload>(
    method: string,
    payload: Payload,
  ) => Effect.Effect<void, AcpError.AcpError>;
}

interface AcpPendingRequest {
  readonly deferred: Deferred.Deferred<unknown, AcpError.AcpError>;
  readonly method: string;
}

/** A decoded wire message and the length of the JSON line it arrived on. */
interface AcpDecodedWireMessage {
  readonly message: RpcMessage.FromClientEncoded | RpcMessage.FromServerEncoded;
  readonly lineLength: number;
}

interface AcpBufferedRawNotification {
  readonly notification: AcpIncomingNotification;
  readonly lineLength: number;
}

interface AcpOutgoingWrite {
  readonly acknowledgement?: Deferred.Deferred<void, AcpError.AcpError>;
  readonly payload: string | Uint8Array;
}

interface AcpOutgoingWriterState {
  readonly outstandingAcknowledgements: ReadonlySet<Deferred.Deferred<void, AcpError.AcpError>>;
  readonly intentionalEnd: boolean;
  readonly terminalError?: AcpError.AcpError;
}

type ProtocolLifecycle = Data.TaggedEnum<{
  Active: {};
  Terminating: {
    readonly settled: Deferred.Deferred<AcpError.AcpError>;
  };
  Terminated: {
    readonly error: AcpError.AcpError;
  };
}>;

const ProtocolLifecycle = Data.taggedEnum<ProtocolLifecycle>();

const decodeSessionUpdate = Schema.decodeUnknownEffect(
  Schema.Union([
    // Claude ACP v2 reports prompt failures on idle; alpha.3 omits that field.
    Schema.Struct({
      ...AcpSchema.UpdateSessionNotification.fields,
      update: Schema.Struct({
        sessionUpdate: Schema.Literal("state_update"),
        state: Schema.Literal("idle"),
        stopReason: Schema.optionalKey(Schema.NullOr(AcpSchema.StopReason)),
        usage: Schema.optionalKey(Schema.NullOr(AcpSchema.Usage)),
        error: Schema.optionalKey(Schema.NullOr(AcpSchema.Error)),
        _meta: AcpSchema.UpdateSessionNotification.fields._meta,
      }),
    }),
    // fx reports command cancellation outside ACP's standard tool fields.
    Schema.Struct({
      ...AcpSchemaV1.SessionNotification.fields,
      update: Schema.Struct({
        ...AcpSchemaV1.ToolCallUpdate.fields,
        sessionUpdate: Schema.Literals(["tool_call", "tool_call_update"]),
        command_result: Schema.Json,
      }),
    }),
    AcpSchema.UpdateSessionNotification,
    AcpSchemaV1.SessionNotification,
  ]),
);

const decodeElicitationComplete = Schema.decodeUnknownEffect(
  AcpSchema.CompleteElicitationNotification,
);

const parserFactory = RpcSerialization.ndJsonRpc();

const decodeJsonFrame = Schema.decodeSync(Schema.fromJsonString(Schema.Json));

// ndJsonRpc skips lines that are not JSON. A malformed agent line has to end the
// session, so frames are split here and each nonblank one goes through the strict codec.
const makeStrictNdJsonRpcParser = () => {
  const codec = RpcSerialization.jsonRpc().makeUnsafe();
  const decoder = new TextDecoder();
  let buffer = "";

  const decodeLine = (line: string): ReadonlyArray<AcpDecodedWireMessage> =>
    codec.decode(line).map((message) => ({
      message: normalizeAcpJsonRpcError(
        // SAFETY: JSON-RPC codec decodes either a client or server RPC frame.
        message as RpcMessage.FromClientEncoded | RpcMessage.FromServerEncoded,
      ),
      lineLength: line.length,
    }));

  return {
    // Every message in a batch line is charged the whole line.
    decode: (bytes: Uint8Array | string): ReadonlyArray<AcpDecodedWireMessage> => {
      const chunk = Predicate.isString(bytes) ? bytes : decoder.decode(bytes, { stream: true });
      const lastNewline = chunk.lastIndexOf("\n");

      // Splitting the whole buffer per chunk is quadratic for multi-megabyte lines.
      if (lastNewline === -1) {
        buffer += chunk;

        return [];
      }

      const lines = (buffer + chunk.slice(0, lastNewline)).split("\n");
      buffer = chunk.slice(lastNewline + 1);

      return lines.flatMap((line) => (line.trim() === "" ? [] : decodeLine(line)));
    },
    // A truncated final line is left to the exit status, which explains a crash better.
    end: (): ReadonlyArray<AcpDecodedWireMessage> => {
      const line = buffer + decoder.decode();
      buffer = "";

      try {
        return line.trim() === "" ? [] : decodeLine(line);
      } catch {
        return [];
      }
    },
    encode: (response: Parameters<typeof codec.encode>[0]) => {
      const encoded = codec.encode(response);

      if (encoded === undefined) return undefined;
      const json = Predicate.isString(encoded) ? encoded : new TextDecoder().decode(encoded);

      if (!json.includes('"_tag":"Cause"')) return `${json}\n`;

      return `${JSON.stringify(normalizeOutgoingFrame(decodeJsonFrame(json)))}\n`;
    },
  };
};

const isCauseResponse = Schema.is(
  Schema.Struct({
    error: Schema.TaggedStruct("Cause", { data: Schema.Array(Schema.Unknown) }),
  }),
);

const isProtocolFailure = Schema.is(Schema.TaggedStruct("Fail", { error: AcpSchema.Error }));
const isInterruptReason = Schema.is(Schema.TaggedStruct("Interrupt", {}));

const isJsonRecord = (value: Schema.Json): value is { readonly [key: string]: Schema.Json } =>
  Predicate.isObject(value) && !Array.isArray(value);

// Normalize only Effect's error envelope after the codec has completed batch tracking.
function normalizeOutgoingFrame(frame: Schema.Json): Schema.Json {
  if (Array.isArray(frame)) return frame.map(normalizeOutgoingFrame);

  if (!isJsonRecord(frame) || !isCauseResponse(frame)) return frame;
  const reasons = frame.error.data.filter((reason) => !isInterruptReason(reason));
  const [failure] = reasons;

  const error =
    reasons.length === 1 && isProtocolFailure(failure)
      ? failure.error
      : AcpError.AcpRequestError.internalError().toProtocolError();

  return {
    ...frame,
    error:
      error.data === undefined
        ? { code: error.code, message: error.message }
        : { code: error.code, message: error.message, data: error.data },
  };
}

// Unread raw notifications are best-effort. The newest is always kept; older
// ones are dropped once the backlog passes either limit. The length limit counts
// JSON line characters (UTF-16 code units), not bytes or heap size.
const MAX_BUFFERED_RAW_NOTIFICATIONS = 32;
const MAX_BUFFERED_RAW_NOTIFICATION_JSON_LENGTH = 16 * 1024 * 1024;

type AcpDecodeFailureDiagnostics = {
  operation: AcpError.AcpProtocolParseOperation;
  method?: string;
  requestId?: AcpError.AcpRequestId;
  issueCount?: number;
  issueKinds?: ReadonlyArray<string>;
  maximumPathDepth?: number;
  issueSummary?: string;
};

const decodeFailureDiagnostics = (
  error: AcpError.AcpProtocolParseError,
): AcpDecodeFailureDiagnostics => {
  const diagnostics: AcpDecodeFailureDiagnostics = {
    operation: error.operation,
  };

  if (error.method !== undefined) diagnostics.method = error.method;

  if (error.requestId !== undefined) diagnostics.requestId = error.requestId;

  if (error.issueCount !== undefined) diagnostics.issueCount = error.issueCount;

  if (error.issueKinds !== undefined) diagnostics.issueKinds = error.issueKinds;

  if (error.maximumPathDepth !== undefined) diagnostics.maximumPathDepth = error.maximumPathDepth;

  if (error.issueSummary !== undefined) diagnostics.issueSummary = error.issueSummary;

  return diagnostics;
};

const encodeJsonRpcNotification = Schema.encodeUnknownExit(
  Schema.fromJsonString(
    Schema.Struct({
      jsonrpc: Schema.Literal("2.0"),
      method: Schema.String,
      params: Schema.Unknown,
    }),
  ),
);

/**
 * First id for typed Effect RPC requests. Starts within signed int32 for SDKs that reject
 * larger numeric ids (e.g. the Kotlin ACP SDK decodes ids as `Int`), while staying far
 * above extension ids, which count up from 1.
 */
export const RPC_REQUEST_ID_START = 2 ** 30;

const isEffectRpcRequestId = (requestId: AcpError.AcpRequestId): boolean =>
  Predicate.isNumber(requestId) && Number.isSafeInteger(requestId);

/**
 * Effect RPC's JSON-RPC codec treats a standard JSON-RPC error object as a
 * defect unless it carries Effect's private `_tag: "Cause"` envelope.
 */
function normalizeAcpJsonRpcError(
  message: RpcMessage.FromClientEncoded | RpcMessage.FromServerEncoded,
): RpcMessage.FromClientEncoded | RpcMessage.FromServerEncoded {
  if (!Predicate.isTagged(message, "Exit") || !Predicate.isTagged(message.exit, "Failure"))
    return message;
  const [failure] = message.exit.cause;

  if (
    message.exit.cause.length !== 1 ||
    failure?._tag !== "Die" ||
    !isProtocolError(failure.defect)
  ) {
    return message;
  }

  return {
    ...message,
    exit: RpcExitEncoded.Failure({
      cause: [RpcCauseReasonEncoded.Fail({ error: failure.defect })],
    }),
  };
}

export const makeAcpPatchedProtocol = Effect.fn("makeAcpPatchedProtocol")(function* (
  options: AcpPatchedProtocolOptions,
): Effect.fn.Return<AcpPatchedProtocol, never, Scope.Scope> {
  const parser = makeStrictNdJsonRpcParser();
  const serverQueue = yield* Queue.unbounded<RpcMessage.FromClientEncoded>();
  const clientQueue = yield* Queue.unbounded<RpcMessage.FromServerEncoded>();
  const rawNotifications = yield* Queue.unbounded<AcpBufferedRawNotification, Cause.Done<void>>();
  // JSON length of the notifications still in the queue. `incoming` takes one
  // at a time, so a slow reader holds at most one outside this budget.
  let rawNotificationsJsonLength = 0;
  // Raw readers finish with the connection: termination ends the queue, and so
  // does closing the scope, which interrupts the reader before it terminates.
  yield* Effect.addFinalizer(() => Queue.end(rawNotifications));
  const disconnects = yield* Queue.unbounded<number>();
  const outgoing = yield* Queue.unbounded<AcpOutgoingWrite, AcpError.AcpError | Cause.Done<void>>();

  const outgoingWriterState = yield* Ref.make<AcpOutgoingWriterState>({
    intentionalEnd: false,
    outstandingAcknowledgements: new Set(),
  });

  const nextRequestId = yield* Ref.make(1);
  const warnedDecodeFailures = new Set<string>();
  const lifecycle = yield* Ref.make<ProtocolLifecycle>(ProtocolLifecycle.Active());
  const extPending = yield* Ref.make(new Map<string, AcpPendingRequest>());

  const ensureActive: Effect.Effect<void, AcpError.AcpError> = Ref.get(lifecycle).pipe(
    Effect.flatMap((state) =>
      Match.value(state).pipe(
        Match.tagsExhaustive({
          Active: () => Effect.void,
          Terminating: ({ settled }) => Deferred.await(settled).pipe(Effect.flatMap(Effect.fail)),
          Terminated: ({ error }) => Effect.fail(error),
        }),
      ),
    ),
  );

  const logProtocol = (event: AcpProtocolLogEvent) => {
    if (event.direction === "incoming" && !options.logIncoming) {
      return Effect.void;
    }

    if (event.direction === "outgoing" && !options.logOutgoing) {
      return Effect.void;
    }

    return (
      options.logger?.(event) ??
      Effect.logDebug("ACP protocol event").pipe(Effect.annotateLogs({ event }))
    );
  };

  const offerOutgoing = Effect.fn("offerOutgoing")(function* (
    message: RpcMessage.FromClientEncoded | RpcMessage.FromServerEncoded,
  ) {
    // RpcClient emits `@effect/rpc/Interrupt` when a pending request's fiber is interrupted.
    // ACP has no such method; agents log it as an error and cannot act on it, so drop it.
    if (Predicate.isTagged(message, "Interrupt")) {
      return;
    }

    yield* ensureActive;
    yield* logProtocol({
      direction: "outgoing",
      stage: "decoded",
      payload: message,
    });

    const method = Predicate.isTagged(message, "Request") ? message.tag : undefined;

    const encodedRequestId = Predicate.isTagged(message, "Request")
      ? message.id
      : "requestId" in message
        ? message.requestId
        : undefined;

    const requestId = encodedRequestId === "" ? undefined : encodedRequestId;

    const encoded = yield* Effect.try({
      try: () => parser.encode(message),
      catch: (cause) => AcpError.AcpProtocolParseError.fromEncodingError(method, requestId, cause),
    });

    if (encoded) {
      yield* logProtocol({
        direction: "outgoing",
        stage: "raw",
        payload: Predicate.isString(encoded) ? encoded : new TextDecoder().decode(encoded),
      });

      yield* ensureActive;

      const acknowledgement = Predicate.isTagged(message, "Exit")
        ? yield* Deferred.make<void, AcpError.AcpError>()
        : undefined;

      const admissionError = yield* Ref.modify(outgoingWriterState, (state) => {
        if (state.terminalError !== undefined) {
          return [state.terminalError, state] as const;
        }

        if (acknowledgement === undefined) {
          return [undefined, state] as const;
        }

        return [
          undefined,
          {
            ...state,
            outstandingAcknowledgements: new Set(state.outstandingAcknowledgements).add(
              acknowledgement,
            ),
          },
        ] as const;
      });

      if (admissionError !== undefined) {
        return yield* admissionError;
      }

      if (options.testHooks?.onOutgoingWriteAdmitted !== undefined) {
        yield* options.testHooks.onOutgoingWriteAdmitted();
      }

      yield* Queue.offer(
        outgoing,
        acknowledgement === undefined
          ? { payload: encoded }
          : { payload: encoded, acknowledgement },
      ).pipe(
        Effect.mapError(
          (cause) =>
            new AcpError.AcpTransportError({
              detail: "Failed to queue an outgoing ACP message",
              cause,
            }),
        ),
        Effect.filterOrFail(
          (accepted) => accepted,
          () =>
            new AcpError.AcpTransportError({
              detail: "The ACP output queue was closed before accepting a message",
              cause: "Output queue closed",
            }),
        ),
        Effect.tapError((error) =>
          acknowledgement === undefined
            ? Effect.void
            : Ref.update(outgoingWriterState, (state) => {
                const updated = new Set(state.outstandingAcknowledgements);
                updated.delete(acknowledgement);

                return { ...state, outstandingAcknowledgements: updated };
              }).pipe(Effect.andThen(Deferred.fail(acknowledgement, error)), Effect.asVoid),
        ),
      );
      const queued = yield* AcpOutgoingQueued;

      if (queued !== undefined) {
        yield* Deferred.succeed(queued, undefined);
      }

      if (acknowledgement !== undefined) {
        yield* Deferred.await(acknowledgement);
      }

      if (Predicate.isTagged(message, "Exit") && options.onOutgoingResponse !== undefined) {
        yield* options.onOutgoingResponse(acpRequestIdentity(message.requestId));
      }
    }
  });

  const resolveExtPending = (
    requestId: AcpError.AcpRequestId,
    onFound: (pendingRequest: AcpPendingRequest) => Effect.Effect<void>,
  ) =>
    Ref.modify(extPending, (pending) => {
      const pendingKey = acpRequestIdentity(requestId);
      const pendingRequest = pending.get(pendingKey);

      if (!pendingRequest) {
        return [Effect.void, pending] as const;
      }

      const next = new Map(pending);
      next.delete(pendingKey);

      return [onFound(pendingRequest), next] as const;
    }).pipe(Effect.flatten);

  const removeExtPending = (requestId: AcpError.AcpRequestId) =>
    Ref.update(extPending, (pending) => {
      const pendingKey = acpRequestIdentity(requestId);

      if (!pending.has(pendingKey)) {
        return pending;
      }

      const next = new Map(pending);
      next.delete(pendingKey);

      return next;
    });

  const completeExtPendingFailure = (requestId: AcpError.AcpRequestId, error: AcpError.AcpError) =>
    resolveExtPending(requestId, ({ deferred }) => Deferred.fail(deferred, error));

  const completeExtPendingSuccess = <Value>(requestId: AcpError.AcpRequestId, value: Value) =>
    resolveExtPending(requestId, ({ deferred }) => Deferred.succeed(deferred, value));

  const failAllExtPending = (error: AcpError.AcpError) =>
    Ref.getAndSet(extPending, new Map()).pipe(
      Effect.flatMap((pending) =>
        Effect.forEach([...pending.values()], ({ deferred }) => Deferred.fail(deferred, error), {
          discard: true,
        }),
      ),
    );

  // Offer first so an ended queue rejects the notification without evicting the
  // backlog readers are still draining. Offer and eviction share one sync block,
  // so readers never see more than the limits allow.
  const bufferRawNotification = (notification: AcpIncomingNotification, lineLength: number) =>
    Effect.sync(() => {
      if (!Queue.offerUnsafe(rawNotifications, { notification, lineLength })) return;
      rawNotificationsJsonLength += lineLength;

      while (
        Queue.sizeUnsafe(rawNotifications) > MAX_BUFFERED_RAW_NOTIFICATIONS ||
        (Queue.sizeUnsafe(rawNotifications) > 1 &&
          rawNotificationsJsonLength > MAX_BUFFERED_RAW_NOTIFICATION_JSON_LENGTH)
      ) {
        const dropped = Queue.takeUnsafe(rawNotifications);

        if (dropped === undefined || Exit.isFailure(dropped)) break;
        rawNotificationsJsonLength -= dropped.value.lineLength;
      }
    });

  const dispatchNotification = (notification: AcpIncomingNotification, lineLength: number) =>
    bufferRawNotification(notification, lineLength).pipe(
      Effect.andThen(
        // A failing or dying handler must not stop the reader, or every later
        // message on the connection goes unanswered.
        options.onNotification
          ? isolateNotificationHandler(options.onNotification(notification))
          : Effect.void,
      ),
      Effect.asVoid,
    );

  const emitClientProtocolError = (error: AcpError.AcpError) =>
    Queue.offer(
      clientQueue,
      RpcFromServerEncoded.ClientProtocolError({
        error: new RpcClientError.RpcClientError({
          reason: new RpcClientError.RpcClientDefect({
            message: "ACP protocol terminated.",
            cause: error,
          }),
        }),
      }),
    ).pipe(Effect.asVoid);

  const handleTermination = (classify: () => Effect.Effect<AcpError.AcpError>) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const settled = yield* Deferred.make<AcpError.AcpError>();

        const claimed = yield* Ref.modify(lifecycle, (state) => {
          if (!Predicate.isTagged(state, "Active")) {
            return [false, state] as const;
          }

          return [true, ProtocolLifecycle.Terminating({ settled })] as const;
        });

        if (!claimed) {
          return;
        }

        yield* Queue.offer(disconnects, 0);
        yield* Queue.end(rawNotifications);

        const classifiedExit = yield* Effect.exit(restore(classify()));

        const error: AcpError.AcpError = Exit.isSuccess(classifiedExit)
          ? classifiedExit.value
          : new AcpError.AcpTransportError({
              detail: "ACP protocol termination was interrupted.",
              cause: Cause.squash(classifiedExit.cause),
            });

        yield* Ref.set(lifecycle, ProtocolLifecycle.Terminated({ error }));
        yield* Deferred.succeed(settled, error);
        yield* failAllExtPending(error);
        yield* emitClientProtocolError(error);

        if (Exit.isFailure(classifiedExit) && Cause.hasInterruptsOnly(classifiedExit.cause)) {
          return yield* Effect.failCause(classifiedExit.cause);
        }

        if (options.onTermination) {
          yield* restore(options.onTermination(error));
        }
      }),
    );

  const respondWithSuccess = <Value>(requestId: AcpError.AcpRequestId, value: Value) =>
    offerOutgoing(
      RpcFromServerEncoded.Exit({
        requestId,
        exit: RpcExitEncoded.Success({ value }),
      }),
    );

  const respondWithError = (requestId: AcpError.AcpRequestId, error: AcpError.AcpRequestError) =>
    offerOutgoing(
      RpcFromServerEncoded.Exit({
        requestId,
        exit: RpcExitEncoded.Failure({
          cause: [RpcCauseReasonEncoded.Fail({ error: error.toProtocolError() })],
        }),
      }),
    );

  const handleExtRequest = (message: RpcMessage.RequestEncoded) => {
    if (!options.onExtRequest) {
      return respondWithError(message.id, AcpError.AcpRequestError.methodNotFound(message.tag));
    }

    return options
      .onExtRequest(message.tag, wirePayload(message), {
        requestId: acpRequestIdentity(message.id),
        method: message.tag,
      })
      .pipe(
        Effect.matchCauseEffect({
          onFailure: (cause) => {
            const failure = Cause.hasDies(cause) ? Option.none() : Cause.findErrorOption(cause);

            if (Option.isSome(failure)) {
              return respondWithError(
                message.id,
                AcpError.AcpRequestError.fromExtensionHandlerError(failure.value, message.tag),
              );
            }

            return Effect.logError(
              `ACP extension request handler failed for '${message.tag}'`,
              cause,
            ).pipe(
              Effect.andThen(
                respondWithError(
                  message.id,
                  AcpError.AcpRequestError.internalError(
                    `ACP extension request handler failed for method '${message.tag}'`,
                    undefined,
                    {
                      method: message.tag,
                      operation: "handle-extension-request",
                      cause: Cause.squash(cause),
                    },
                  ),
                ),
              ),
            );
          },
          onSuccess: (value) => respondWithSuccess(message.id, value),
        }),
      );
  };

  // Drop undecodable notifications without ending working sessions; newer specs may add unknown shapes.
  // Warn once per distinct failure per connection because agents repeat bad payloads.
  const dropUndecodableNotification =
    (method: string, payload: Schema.Json | undefined) => (cause: Schema.SchemaError) => {
      const error = AcpError.AcpProtocolParseError.fromSchemaError(
        "decode-notification-payload",
        method,
        cause,
      );

      const diagnostics = decodeFailureDiagnostics(error);
      const key = `${method}\n${error.issueSummary}`;
      const firstOfItsKind = !warnedDecodeFailures.has(key);
      warnedDecodeFailures.add(key);

      return logProtocol({
        direction: "incoming",
        stage: "decode_failed",
        payload: diagnostics,
      }).pipe(
        Effect.andThen(
          firstOfItsKind
            ? Effect.logWarning("Dropped an ACP notification that failed to decode").pipe(
                Effect.annotateLogs(diagnostics),
              )
            : Effect.void,
        ),
        Effect.andThen(
          options.onUndecodableNotification
            ? isolateNotificationHandler(options.onUndecodableNotification(method, payload))
            : Effect.void,
        ),
      );
    };

  const handleRequestEncoded = (message: RpcMessage.RequestEncoded, lineLength: number) => {
    const payload = wirePayload(message);

    if (message.id === "") {
      if (message.tag === CLIENT_METHODS.session_update) {
        return decodeSessionUpdate(payload).pipe(
          Effect.matchEffect({
            onFailure: dropUndecodableNotification(CLIENT_METHODS.session_update, payload),
            onSuccess: (params) =>
              dispatchNotification(
                AcpIncomingNotification.SessionUpdate({
                  method: CLIENT_METHODS.session_update,
                  params: options.transformSessionUpdate?.(params) ?? params,
                }),
                lineLength,
              ),
          }),
        );
      }

      if (
        message.tag === CLIENT_METHODS.elicitation_complete ||
        message.tag === "session/elicitation/complete"
      ) {
        const method = message.tag;

        return decodeElicitationComplete(payload).pipe(
          Effect.matchEffect({
            onFailure: dropUndecodableNotification(method, payload),
            onSuccess: (params) =>
              dispatchNotification(
                AcpIncomingNotification.ElicitationComplete({ method, params }),
                lineLength,
              ),
          }),
        );
      }

      return dispatchNotification(
        AcpIncomingNotification.ExtNotification({ method: message.tag, params: payload }),
        lineLength,
      );
    }

    const observeIncoming =
      options.onIncomingRequest?.(acpRequestIdentity(message.id), message.tag, payload) ??
      Effect.void;

    if (!options.serverRequestMethods.has(message.tag)) {
      return observeIncoming.pipe(
        Effect.andThen(handleExtRequest(message)),
        Effect.catchTags({
          AcpProtocolParseError: (error) =>
            Effect.logWarning(error).pipe(
              Effect.annotateLogs({
                method: message.tag,
                requestId: message.id,
                operation: error.operation,
              }),
              Effect.andThen(
                respondWithError(
                  message.id,
                  AcpError.AcpRequestError.fromExtensionResponseEncodingError(
                    message.tag,
                    message.id,
                    error,
                  ),
                ),
              ),
            ),
        }),
        Effect.asVoid,
      );
    }

    return observeIncoming.pipe(Effect.andThen(Queue.offer(serverQueue, message)), Effect.asVoid);
  };

  const forwardToRpcClient = (
    message: RpcMessage.ResponseChunkEncoded | RpcMessage.ResponseExitEncoded,
  ) =>
    isEffectRpcRequestId(message.requestId)
      ? Queue.offer(clientQueue, message).pipe(Effect.asVoid)
      : Effect.void;

  const handleExitEncoded = (message: RpcMessage.ResponseExitEncoded) =>
    Ref.get(extPending).pipe(
      Effect.flatMap((pending) => {
        const pendingRequest = pending.get(acpRequestIdentity(message.requestId));

        if (!pendingRequest) {
          return forwardToRpcClient(message);
        }

        if (Predicate.isTagged(message.exit, "Success")) {
          return completeExtPendingSuccess(message.requestId, message.exit.value);
        }

        const failure = message.exit.cause.find((entry) => Predicate.isTagged(entry, "Fail"));

        if (failure && isProtocolError(failure.error)) {
          return completeExtPendingFailure(
            message.requestId,
            AcpError.AcpRequestError.fromProtocolError(failure.error, {
              method: pendingRequest.method,
              requestId: message.requestId,
              cause: message.exit.cause,
            }),
          );
        }

        return completeExtPendingFailure(
          message.requestId,
          AcpError.AcpRequestError.fromExtensionResponseFailure(
            pendingRequest.method,
            message.requestId,
            message.exit.cause,
          ),
        );
      }),
    );

  const routeDecodedMessage = ({
    message,
    lineLength,
  }: AcpDecodedWireMessage): Effect.Effect<void, AcpError.AcpError> =>
    Match.value(message).pipe(
      Match.tagsExhaustive({
        Request: (request) => handleRequestEncoded(request, lineLength),
        Exit: (exit) => handleExitEncoded(exit),
        Chunk: (chunk) =>
          Ref.get(extPending).pipe(
            Effect.flatMap((pending) => {
              const pendingRequest = pending.get(acpRequestIdentity(chunk.requestId));

              return pendingRequest
                ? completeExtPendingFailure(
                    chunk.requestId,
                    AcpError.AcpRequestError.unsupportedStreamingResponse(
                      pendingRequest.method,
                      chunk.requestId,
                    ),
                  )
                : forwardToRpcClient(chunk);
            }),
          ),
        Defect: (defect) => Queue.offer(clientQueue, defect).pipe(Effect.asVoid),
        ClientProtocolError: (protocolError) =>
          Queue.offer(clientQueue, protocolError).pipe(Effect.asVoid),
        Pong: (pong) => Queue.offer(clientQueue, pong).pipe(Effect.asVoid),
        Ack: (ack) => Queue.offer(serverQueue, ack).pipe(Effect.asVoid),
        Interrupt: (interrupt) => Queue.offer(serverQueue, interrupt).pipe(Effect.asVoid),
        Ping: (ping) => Queue.offer(serverQueue, ping).pipe(Effect.asVoid),
        Eof: (eof) => Queue.offer(serverQueue, eof).pipe(Effect.asVoid),
      }),
    );

  // A child that exits closes stdout and stdin's pipe together, so either side can notice first.
  // Prefer the process exit (and its stderr) over the pipe symptom; use a live-clock grace period
  // because a pipe can also close without the process exiting.
  const classifyWithProcessExit = (fallback: AcpError.AcpError) =>
    options.terminationError === undefined
      ? Effect.succeed(fallback)
      : options.terminationError.pipe(
          Effect.timeoutOption("250 millis"),
          Effect.provideService(Clock.Clock, Clock.Clock.defaultValue()),
          Effect.map(Option.getOrElse(() => fallback)),
        );

  yield* options.stdio.stdin.pipe(
    Stream.runForEach((data) =>
      (options.logIncoming
        ? logProtocol({
            direction: "incoming",
            stage: "raw",
            payload: Predicate.isString(data) ? data : new TextDecoder().decode(data),
          })
        : Effect.void
      ).pipe(
        Effect.flatMap(() =>
          Effect.try({
            try: () => parser.decode(data),
            catch: (cause) =>
              new AcpError.AcpProtocolParseError({
                operation: "decode-wire-message",
                cause,
              }),
          }),
        ),
        Effect.tap((decoded) =>
          options.logIncoming
            ? logProtocol({
                direction: "incoming",
                stage: "decoded",
                payload: decoded.map(({ message }) => message),
              })
            : Effect.void,
        ),
        Effect.tapErrorTag("AcpProtocolParseError", (error) =>
          logProtocol({
            direction: "incoming",
            stage: "decode_failed",
            payload: decodeFailureDiagnostics(error),
          }),
        ),
        Effect.flatMap((decoded) =>
          Effect.forEach(decoded, routeDecodedMessage, {
            discard: true,
          }),
        ),
      ),
    ),
    Effect.andThen(
      Effect.suspend(() => Effect.forEach(parser.end(), routeDecodedMessage, { discard: true })),
    ),
    // Anything that ends the reader, including a defect in a callback it runs,
    // terminates the connection so pending requests fail instead of hanging.
    Effect.matchCauseEffect({
      onFailure: (cause) => {
        const failure = Cause.findErrorOption(cause);
        const error = Option.isSome(failure) ? failure.value : Cause.squash(cause);

        const normalized: AcpError.AcpError = isAcpError(error)
          ? error
          : new AcpError.AcpTransportError({
              operation: "read-input-stream",
              cause: error,
            });

        return handleTermination(() => Effect.succeed(normalized));
      },
      onSuccess: () =>
        handleTermination(() => classifyWithProcessExit(new AcpError.AcpInputStreamEndedError({}))),
    }),
    Effect.forkScoped,
  );

  const failOutgoingWrites = (error: AcpError.AcpError) =>
    Ref.modify(outgoingWriterState, (state) => {
      const terminalError = state.terminalError ?? error;

      return [
        [terminalError, state.outstandingAcknowledgements] as const,
        {
          ...state,
          terminalError,
          outstandingAcknowledgements: new Set<Deferred.Deferred<void, AcpError.AcpError>>(),
        },
      ] as const;
    }).pipe(
      Effect.flatMap((acknowledgements) =>
        Effect.forEach(
          acknowledgements[1],
          (acknowledgement) => Deferred.fail(acknowledgement, acknowledgements[0]),
          { concurrency: "unbounded", discard: true },
        ),
      ),
      Effect.andThen(Queue.fail(outgoing, error)),
      Effect.asVoid,
    );

  const completeOutgoingWrites = () =>
    Ref.modify(outgoingWriterState, (state) => {
      return [
        state.outstandingAcknowledgements,
        {
          ...state,
          outstandingAcknowledgements: new Set<Deferred.Deferred<void, AcpError.AcpError>>(),
        },
      ] as const;
    }).pipe(
      Effect.flatMap((acknowledgements) =>
        Effect.forEach(
          acknowledgements,
          (acknowledgement) => Deferred.succeed(acknowledgement, undefined),
          { concurrency: "unbounded", discard: true },
        ),
      ),
      Effect.asVoid,
    );

  const acknowledgeOutgoingWrite = (acknowledgement: Deferred.Deferred<void, AcpError.AcpError>) =>
    Ref.update(outgoingWriterState, (state) => {
      const updated = new Set(state.outstandingAcknowledgements);
      updated.delete(acknowledgement);

      return { ...state, outstandingAcknowledgements: updated };
    }).pipe(Effect.andThen(Deferred.succeed(acknowledgement, undefined)), Effect.asVoid);

  yield* Stream.fromQueue(outgoing).pipe(
    Stream.flatMap((write) => {
      const acknowledgement = write.acknowledgement;

      const completion =
        acknowledgement === undefined
          ? Stream.empty
          : Stream.fromEffect(acknowledgeOutgoingWrite(acknowledgement)).pipe(Stream.drain);

      return Stream.make(write.payload).pipe(Stream.concat(completion));
    }),
    Stream.run(options.stdio.stdout()),
    Effect.onExit((exit) =>
      Exit.match(exit, {
        onFailure: (cause) => {
          const error = new AcpError.AcpTransportError({
            detail: Cause.hasInterruptsOnly(cause)
              ? "The ACP output writer was interrupted while closing"
              : "Failed to write an outgoing ACP message",
            cause,
          });

          return failOutgoingWrites(error).pipe(
            Effect.andThen(
              Cause.hasInterruptsOnly(cause)
                ? Effect.void
                : handleTermination(() => classifyWithProcessExit(error)),
            ),
          );
        },
        onSuccess: () =>
          Ref.get(outgoingWriterState).pipe(
            Effect.flatMap((state) => {
              const handled = state.intentionalEnd
                ? completeOutgoingWrites()
                : (() => {
                    const error = new AcpError.AcpTransportError({
                      detail: "ACP output writer ended before the protocol closed",
                      cause: "Output writer ended",
                    });

                    return failOutgoingWrites(error).pipe(
                      Effect.andThen(handleTermination(() => Effect.succeed(error))),
                    );
                  })();

              return handled.pipe(
                Effect.andThen(
                  options.testHooks?.onOutgoingWriterExit === undefined
                    ? Effect.void
                    : options.testHooks.onOutgoingWriterExit({
                        intentionalEnd: state.intentionalEnd,
                      }),
                ),
              );
            }),
          ),
      }),
    ),
    Effect.forkScoped,
  );

  // Protocol loops and per-message sends share the caller's operation span.
  const clientProtocol = RpcClient.Protocol.of({
    run: Effect.fnUntraced(function* (_clientId, f) {
      return yield* Stream.fromQueue(clientQueue).pipe(
        Stream.runForEach((message) => f(message)),
        Effect.forever,
      );
    }),
    send: Effect.fnUntraced(function* (_clientId, request) {
      return yield* offerOutgoing(request).pipe(
        Effect.mapError(
          (error) =>
            new RpcClientError.RpcClientError({
              reason: new RpcClientError.RpcClientDefect({
                message: "Failed to send ACP protocol message.",
                cause: error,
              }),
            }),
        ),
      );
    }),
    supportsAck: true,
    supportsTransferables: false,
    codecFor: parserFactory.codecFor,
  });

  const serverProtocol = RpcServer.Protocol.of({
    run: Effect.fnUntraced(function* (f) {
      return yield* Stream.fromQueue(serverQueue).pipe(
        Stream.runForEach((message) => f(0, message)),
        Effect.forever,
      );
    }),
    disconnects,
    send: Effect.fnUntraced(function* (_clientId, response) {
      return yield* offerOutgoing(response).pipe(
        Effect.tapError((error) =>
          Predicate.isTagged(response, "Exit") && options.onOutgoingResponseFailure !== undefined
            ? options.onOutgoingResponseFailure(acpRequestIdentity(response.requestId), error)
            : Effect.void,
        ),
        Effect.orDie,
      );
    }),
    end: Effect.fn("RpcServer.Protocol.end")(function (_clientId) {
      return Ref.update(outgoingWriterState, (state) => ({ ...state, intentionalEnd: true })).pipe(
        Effect.andThen(Queue.end(outgoing)),
      );
    }),
    clientIds: Effect.succeed(new Set([0])),
    initialMessage: Effect.succeedNone,
    supportsAck: true,
    supportsTransferables: false,
    codecFor: parserFactory.codecFor,
    supportsSpanPropagation: true,
    supportsNotifications: true,
  });

  // JSON-RPC notifications carry no `id`. Encoding a Request without `isNotification`
  // emits an `id`, which real agents (Grok CLI) parse as a malformed request and silently drop.
  const sendNotification = Effect.fn("sendNotification")(function* <Payload>(
    method: string,
    payload: Payload,
  ) {
    yield* ensureActive;
    yield* logProtocol({
      direction: "outgoing",
      stage: "decoded",
      payload: OutgoingNotificationLog.Notification({ tag: method, payload }),
    });
    const exit = encodeJsonRpcNotification({ jsonrpc: "2.0", method, params: payload });

    if (Exit.isFailure(exit)) {
      return yield* AcpError.AcpProtocolParseError.fromEncodingError(
        method,
        undefined,
        Cause.squash(exit.cause),
      );
    }

    const encoded = `${exit.value}\n`;
    yield* logProtocol({ direction: "outgoing", stage: "raw", payload: encoded });
    yield* ensureActive;
    // FIFO queue admission preserves wire ordering against later requests
    // (a session/prompt sent after session/cancel cannot overtake it).
    yield* Queue.offer(outgoing, { payload: encoded }).pipe(
      Effect.mapError(
        (cause) =>
          new AcpError.AcpTransportError({
            detail: "Failed to queue an outgoing ACP notification",
            cause,
          }),
      ),
      Effect.filterOrFail(
        (accepted) => accepted,
        () =>
          new AcpError.AcpTransportError({
            detail: "The ACP output queue was closed before accepting a notification",
            cause: "Output queue closed",
          }),
      ),
    );
  });

  const sendRequest = Effect.fn("sendRequest")(function* <Payload>(
    method: string,
    payload: Payload,
  ) {
    yield* ensureActive;

    const requestId = yield* Ref.modify(
      nextRequestId,
      (current) => [current, current + 1] as const,
    );

    const deferred = yield* Deferred.make<unknown, AcpError.AcpError>();
    yield* Ref.update(extPending, (pending) =>
      new Map(pending).set(acpRequestIdentity(requestId), { deferred, method }),
    );
    yield* offerOutgoing(
      RpcFromClientEncoded.Request({
        id: requestId,
        tag: method,
        payload,
        headers: [],
      }),
    ).pipe(Effect.tapError(() => removeExtPending(requestId)));

    return yield* Deferred.await(deferred).pipe(
      Effect.onInterrupt(() => removeExtPending(requestId)),
    );
  });

  return {
    clientProtocol,
    serverProtocol,
    get incoming() {
      return Stream.fromPull(
        Effect.succeed(
          Queue.take(rawNotifications).pipe(
            Effect.map(({ notification, lineLength }) => {
              rawNotificationsJsonLength -= lineLength;

              return [notification] as const;
            }),
          ),
        ),
      );
    },
    request: sendRequest,
    notify: sendNotification,
  } satisfies AcpPatchedProtocol;
});

const isProtocolError = Schema.is(AcpSchema.Error);
