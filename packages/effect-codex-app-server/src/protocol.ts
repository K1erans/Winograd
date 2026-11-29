import * as Cause from "effect/Cause";
import * as Data from "effect/Data";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FiberMap from "effect/FiberMap";
import type * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";

import * as CodexRpc from "./_generated/meta.gen.ts";
import * as CodexError from "./errors.ts";
import { JsonRpcId, JsonRpcResponseEnvelope } from "./_internal/shared.ts";
import { Predicate } from "effect";

const isJsonRpcId = Schema.is(JsonRpcId);
const isJsonRpcResponseEnvelope = Schema.is(JsonRpcResponseEnvelope);
const isCodexAppServerError = Schema.is(CodexError.CodexAppServerError);
const MAX_BUFFERED_RAW_MESSAGES = 32;

// Bound JSONL lines before joining and parsing; the LF delimiter is excluded.
const MAX_INCOMING_MESSAGE_BYTES = 128 * 1024 * 1024;
const EXIT_STATUS_GRACE = "250 millis";

export interface CodexAppServerProtocolLogEvent {
  readonly direction: "incoming" | "outgoing";
  readonly stage: "raw" | "decoded" | "decode_failed";
  readonly payload: unknown;
}

export interface CodexAppServerIncomingNotification {
  readonly method: string;
  readonly params?: Schema.Json;
}

export interface CodexAppServerIncomingRequest {
  readonly id: string | number;
  readonly method: string;
  readonly params?: Schema.Json;
}

export interface CodexAppServerPatchedProtocolOptions {
  readonly stdio: Stdio.Stdio;
  readonly terminationError?: Effect.Effect<CodexError.CodexAppServerError>;
  readonly logIncoming?: boolean;
  readonly logOutgoing?: boolean;
  // Test override; production uses MAX_INCOMING_MESSAGE_BYTES.
  readonly maxIncomingMessageBytes?: number;
  readonly logger?: (event: CodexAppServerProtocolLogEvent) => Effect.Effect<void, never>;
  readonly onNotification?: (
    notification: CodexAppServerIncomingNotification,
  ) => Effect.Effect<void, never>;
  readonly onRequest?: (
    request: CodexAppServerIncomingRequest,
  ) => Effect.Effect<unknown, CodexError.CodexAppServerError>;
  readonly onTermination?: (error: CodexError.CodexAppServerError) => Effect.Effect<void, never>;
}

export interface CodexAppServerPatchedProtocol {
  readonly incomingNotifications: Stream.Stream<CodexAppServerIncomingNotification>;
  readonly incomingRequests: Stream.Stream<CodexAppServerIncomingRequest>;
  readonly request: <Payload = never>(
    method: string,
    payload?: Payload,
  ) => Effect.Effect<unknown, CodexError.CodexAppServerError>;
  readonly notify: <Payload = never>(
    method: string,
    payload?: Payload,
  ) => Effect.Effect<void, CodexError.CodexAppServerError>;
  readonly respond: <Result>(
    requestId: string | number,
    result: Result,
  ) => Effect.Effect<void, CodexError.CodexAppServerError>;
  readonly respondError: (
    requestId: string | number,
    error: CodexError.CodexAppServerRequestError,
  ) => Effect.Effect<void, CodexError.CodexAppServerError>;
}

interface CodexAppServerPendingRequest {
  readonly deferred: Deferred.Deferred<unknown, CodexError.CodexAppServerError>;
  readonly method: string;
}

type ProtocolLifecycle = Data.TaggedEnum<{
  Active: { readonly signal: Deferred.Deferred<void> };
  Terminating: { readonly settled: Deferred.Deferred<CodexError.CodexAppServerError> };
  Terminated: { readonly error: CodexError.CodexAppServerError };
}>;

const ProtocolLifecycle = Data.taggedEnum<ProtocolLifecycle>();

interface CodexAppServerOutgoingRequestMessage {
  readonly id: number;
  readonly method: string;
  readonly params?: unknown;
}

interface CodexAppServerOutgoingNotificationMessage {
  readonly method: string;
  readonly params?: unknown;
}

interface CodexAppServerOutgoingResponseMessage {
  id: string | number;
  result?: unknown;
  error?: CodexError.CodexAppServerProtocolErrorPayload;
}

type CodexAppServerOutgoingMessage =
  | CodexAppServerOutgoingRequestMessage
  | CodexAppServerOutgoingNotificationMessage
  | CodexAppServerOutgoingResponseMessage;

interface ProtocolParseErrorContext {
  method?: string;
  requestId?: string;
}

interface DecodeFailedLogPayload {
  operation: CodexError.CodexAppServerProtocolParseOperation;
  method?: string;
  requestId?: string;
  issueCount?: number;
  issueKinds?: ReadonlyArray<string>;
  maximumPathDepth?: number;
}

function isJsonObject(value: Schema.Json | undefined): value is Schema.JsonObject {
  return Predicate.isObject(value);
}

function parseIncomingRequest(value: Schema.Json): CodexAppServerIncomingRequest | undefined {
  if (!isJsonObject(value) || !Predicate.isString(value.method) || !isJsonRpcId(value.id)) {
    return undefined;
  }

  return value.params === undefined
    ? { id: value.id, method: value.method }
    : { id: value.id, method: value.method, params: value.params };
}

function parseIncomingNotification(
  value: Schema.Json,
): CodexAppServerIncomingNotification | undefined {
  if (!isJsonObject(value) || !Predicate.isString(value.method) || "id" in value) {
    return undefined;
  }

  return value.params === undefined
    ? { method: value.method }
    : { method: value.method, params: value.params };
}

function parseIncomingResponse(
  value: Schema.Json,
): typeof JsonRpcResponseEnvelope.Type | undefined {
  return isJsonRpcResponseEnvelope(value) ? value : undefined;
}

const encodeJsonString = Schema.encodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const decodeJsonString = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json));

const encodeWireMessage = (
  message: CodexAppServerOutgoingMessage,
): Effect.Effect<string, CodexError.CodexAppServerProtocolParseError> =>
  encodeJsonString(message).pipe(
    Effect.map((encoded) => `${encoded}\n`),
    Effect.mapError((cause) => {
      const context: ProtocolParseErrorContext = {};

      if ("method" in message) context.method = message.method;

      if ("id" in message) context.requestId = String(message.id);

      return CodexError.CodexAppServerProtocolParseError.fromSchemaError(
        "encode-wire-message",
        cause,
        context,
      );
    }),
  );

const decodeWireMessage = (
  line: string,
): Effect.Effect<Schema.Json, CodexError.CodexAppServerProtocolParseError> =>
  decodeJsonString(line).pipe(
    Effect.mapError((cause) =>
      CodexError.CodexAppServerProtocolParseError.fromSchemaError("decode-wire-message", cause),
    ),
  );

const normalizeIncomingError = (
  error: PlatformError.PlatformError | CodexError.CodexAppServerError,
  operation: CodexError.CodexAppServerTransportOperation,
): CodexError.CodexAppServerError =>
  isCodexAppServerError(error)
    ? error
    : new CodexError.CodexAppServerTransportError({
        operation,
        cause: error,
      });

const toProtocolMessage = (
  requestId: string | number,
  fields: {
    readonly result?: unknown;
    readonly error?: CodexError.CodexAppServerProtocolErrorPayload;
  },
): CodexAppServerOutgoingResponseMessage => {
  const message: CodexAppServerOutgoingResponseMessage = { id: requestId };

  if (fields.result !== undefined) message.result = fields.result;

  if (fields.error !== undefined) message.error = fields.error;

  return message;
};

export const makeCodexAppServerPatchedProtocol = Effect.fn("makeCodexAppServerPatchedProtocol")(
  function* (
    options: CodexAppServerPatchedProtocolOptions,
  ): Effect.fn.Return<CodexAppServerPatchedProtocol, never, Scope.Scope> {
    const protocolScope = yield* Scope.Scope;
    const requestHandlerScope = yield* Scope.fork(protocolScope, "parallel");
    const outgoing = yield* Queue.unbounded<string, Cause.Done<void>>();

    const incomingNotifications =
      yield* Queue.sliding<CodexAppServerIncomingNotification>(MAX_BUFFERED_RAW_MESSAGES);

    const incomingRequests =
      yield* Queue.sliding<CodexAppServerIncomingRequest>(MAX_BUFFERED_RAW_MESSAGES);

    const pending = yield* Ref.make(new Map<string, CodexAppServerPendingRequest>());
    const nextRequestId = yield* Ref.make(1);
    const maxIncomingMessageBytes = options.maxIncomingMessageBytes ?? MAX_INCOMING_MESSAGE_BYTES;
    const remainder: Array<string> = [];
    let remainderBytes = 0;
    const terminationSignal = yield* Deferred.make<void>();

    const lifecycle = yield* Ref.make<ProtocolLifecycle>(
      ProtocolLifecycle.Active({ signal: terminationSignal }),
    );

    const activeRequestHandlers = yield* Ref.make(0);

    const ensureActive: Effect.Effect<void, CodexError.CodexAppServerError> = Ref.get(
      lifecycle,
    ).pipe(
      Effect.flatMap(
        ProtocolLifecycle.$match({
          Active: () => Effect.void,
          Terminating: ({ settled }) => Deferred.await(settled).pipe(Effect.flatMap(Effect.fail)),
          Terminated: ({ error }) => Effect.fail(error),
        }),
      ),
    );

    const requestHandlers = yield* FiberMap.make<string | number>().pipe(
      Scope.provide(requestHandlerScope),
    );

    const logProtocol = (event: CodexAppServerProtocolLogEvent) => {
      if (event.direction === "incoming" && !options.logIncoming) {
        return Effect.void;
      }

      if (event.direction === "outgoing" && !options.logOutgoing) {
        return Effect.void;
      }

      return (
        options.logger?.(event) ??
        Effect.logDebug("Codex App Server protocol event").pipe(Effect.annotateLogs({ event }))
      );
    };

    const failAllPending = (error: CodexError.CodexAppServerError) =>
      Ref.get(pending).pipe(
        Effect.flatMap((current) =>
          Effect.forEach([...current.values()], ({ deferred }) => Deferred.fail(deferred, error), {
            discard: true,
          }),
        ),
        Effect.andThen(Ref.set(pending, new Map())),
      );

    const handleTermination = (classify: () => Effect.Effect<CodexError.CodexAppServerError>) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const settled = yield* Deferred.make<CodexError.CodexAppServerError>();

          const signal = yield* Ref.modify(lifecycle, (state) => {
            if (!ProtocolLifecycle.$is("Active")(state)) {
              return [undefined, state] as const;
            }

            return [state.signal, ProtocolLifecycle.Terminating({ settled })] as const;
          });

          if (signal === undefined) {
            return;
          }

          const classifiedExit = yield* Effect.exit(restore(classify()));

          const error: CodexError.CodexAppServerError = Exit.isSuccess(classifiedExit)
            ? classifiedExit.value
            : new CodexError.CodexAppServerTransportError({
                operation: "read-input-stream",
                cause: Cause.squash(classifiedExit.cause),
              });

          yield* Ref.set(lifecycle, ProtocolLifecycle.Terminated({ error }));
          yield* Deferred.succeed(settled, error);
          yield* failAllPending(error);
          yield* Queue.end(outgoing);
          yield* Deferred.succeed(signal, undefined);
          yield* Scope.close(requestHandlerScope, Exit.void).pipe(
            Effect.forkIn(protocolScope, { startImmediately: true }),
            Effect.asVoid,
          );

          if (Exit.isFailure(classifiedExit) && Cause.hasInterruptsOnly(classifiedExit.cause)) {
            return yield* Effect.failCause(classifiedExit.cause);
          }

          if (options.onTermination) {
            yield* restore(options.onTermination(error));
          }
        }),
      );

    // Node ends stdout before it reports the exit of a crashed process, so wait briefly
    // for the exit status. Pipes can also close while the process keeps running, so the
    // wait must not hang pending requests.
    const exitStatusOr = (
      fallback: CodexError.CodexAppServerError,
      operation: "read-input-stream" | "write-output-stream",
    ) =>
      options.terminationError === undefined
        ? Effect.succeed(fallback)
        : options.terminationError.pipe(
            Effect.timeoutOrElse({
              duration: EXIT_STATUS_GRACE,
              orElse: () => Effect.succeed(fallback),
            }),
            Effect.catchDefect((cause) =>
              Effect.succeed(new CodexError.CodexAppServerTransportError({ operation, cause })),
            ),
          );

    const offerOutgoing =
      /* Every protocol write reaches this helper; request spans cover the operation. */
      Effect.fnUntraced(function* (message: CodexAppServerOutgoingMessage) {
        yield* ensureActive;

        yield* logProtocol({
          direction: "outgoing",
          stage: "decoded",
          payload: message,
        });
        const encoded = yield* encodeWireMessage(message);
        yield* logProtocol({
          direction: "outgoing",
          stage: "raw",
          payload: encoded,
        });
        yield* ensureActive;
        const accepted = yield* Queue.offer(outgoing, encoded);

        if (!accepted) {
          yield* ensureActive;

          return yield* new CodexError.CodexAppServerInputStreamEndedError({});
        }
      });

    const removePending = (requestId: string) =>
      Ref.update(pending, (current) => {
        if (!current.has(requestId)) {
          return current;
        }

        const next = new Map(current);
        next.delete(requestId);

        return next;
      });

    const resolvePending = (
      requestId: string,
      handler: (pendingRequest: CodexAppServerPendingRequest) => Effect.Effect<void>,
    ) =>
      Ref.modify(pending, (current) => {
        const pendingRequest = current.get(requestId);

        if (!pendingRequest) {
          return [Effect.void, current] as const;
        }

        const next = new Map(current);
        next.delete(requestId);

        return [handler(pendingRequest), next] as const;
      }).pipe(Effect.flatten);

    const respond = <Result>(requestId: string | number, result: Result) =>
      offerOutgoing(toProtocolMessage(requestId, { result }));

    const respondError = (
      requestId: string | number,
      error: CodexError.CodexAppServerRequestError,
    ) => offerOutgoing(toProtocolMessage(requestId, { error: error.toProtocolError() }));

    const handleResponse = (response: typeof JsonRpcResponseEnvelope.Type) => {
      const requestId = String(response.id);
      const protocolError = response.error;

      if (protocolError !== undefined) {
        return resolvePending(requestId, ({ deferred, method }) =>
          Deferred.fail(
            deferred,
            CodexError.CodexAppServerRequestError.fromProtocolError(
              protocolError,
              method,
              requestId,
            ),
          ),
        );
      }

      return resolvePending(requestId, ({ deferred }) =>
        Deferred.succeed(deferred, response.result),
      );
    };

    const handleRequest = (request: CodexAppServerIncomingRequest) =>
      Queue.offer(incomingRequests, request).pipe(
        Effect.flatMap(() => {
          const handler = options.onRequest;

          if (!handler) return Effect.void;

          return Ref.modify(activeRequestHandlers, (count) =>
            count >= MAX_BUFFERED_RAW_MESSAGES ? [false, count] : [true, count + 1],
          ).pipe(
            Effect.flatMap((accepted) => {
              if (!accepted) {
                return respondError(
                  request.id,
                  CodexError.CodexAppServerRequestError.overloaded(
                    "Too many Codex requests are already active.",
                  ),
                );
              }

              return Effect.suspend(() => handler(request)).pipe(
                // Adapter handlers end in Effect.orDie; Codex waits for an answer regardless.
                Effect.catchDefect(() =>
                  Effect.logError("Codex request handler failed").pipe(
                    Effect.annotateLogs({
                      method:
                        request.method in CodexRpc.SERVER_REQUEST_PARAMS
                          ? request.method
                          : "unknown",
                    }),
                    Effect.andThen(
                      Effect.fail(CodexError.CodexAppServerRequestError.internalError()),
                    ),
                  ),
                ),
                Effect.matchEffect({
                  onFailure: (error) =>
                    respondError(
                      request.id,
                      CodexError.CodexAppServerRequestError.fromAppServerError(
                        error,
                        request.method,
                      ),
                    ),
                  onSuccess: (result) => respond(request.id, result),
                }),
                Effect.ensuring(
                  Ref.update(activeRequestHandlers, (count) => Math.max(0, count - 1)),
                ),
                Effect.catch((error) =>
                  handleTermination(() => Effect.succeed(error)).pipe(
                    Effect.forkIn(protocolScope),
                    Effect.asVoid,
                  ),
                ),
                FiberMap.run(requestHandlers, request.id),
                Effect.asVoid,
              );
            }),
          );
        }),
        Effect.asVoid,
      );

    // Codex settles requests itself when their turn ends; a handler still waiting would hold its slot.
    const releaseResolvedRequest = (notification: CodexAppServerIncomingNotification) =>
      notification.method === "serverRequest/resolved" &&
      isJsonObject(notification.params) &&
      isJsonRpcId(notification.params.requestId)
        ? FiberMap.remove(requestHandlers, notification.params.requestId)
        : Effect.void;

    const handleNotification = (notification: CodexAppServerIncomingNotification) =>
      releaseResolvedRequest(notification).pipe(
        Effect.andThen(Queue.offer(incomingNotifications, notification)),
        Effect.andThen(options.onNotification ? options.onNotification(notification) : Effect.void),
        Effect.asVoid,
      );

    const routeMessage = Effect.fnUntraced(function* (message: Schema.Json) {
      if (!ProtocolLifecycle.$is("Active")(yield* Ref.get(lifecycle))) return;

      const incomingRequest = parseIncomingRequest(message);

      if (incomingRequest !== undefined) return yield* handleRequest(incomingRequest);

      const incomingNotification = parseIncomingNotification(message);

      if (incomingNotification !== undefined)
        return yield* handleNotification(incomingNotification);

      const incomingResponse = parseIncomingResponse(message);

      if (incomingResponse !== undefined) return yield* handleResponse(incomingResponse);

      return yield* CodexError.CodexAppServerProtocolParseError.fromUnroutableMessage(message);
    });

    const handleLine = (line: string): Effect.Effect<void, CodexError.CodexAppServerError> => {
      if (line.trim().length === 0) {
        return Effect.void;
      }

      return logProtocol({
        direction: "incoming",
        stage: "raw",
        payload: line,
      }).pipe(
        Effect.flatMap(() => decodeWireMessage(line)),
        Effect.tap((decoded) =>
          logProtocol({
            direction: "incoming",
            stage: "decoded",
            payload: decoded,
          }),
        ),
        Effect.tapErrorTag("CodexAppServerProtocolParseError", (error) => {
          const payload: DecodeFailedLogPayload = { operation: error.operation };

          if (error.method !== undefined) payload.method = error.method;

          if (error.requestId !== undefined) payload.requestId = error.requestId;

          if (error.issueCount !== undefined) payload.issueCount = error.issueCount;

          if (error.issueKinds !== undefined) payload.issueKinds = error.issueKinds;

          if (error.maximumPathDepth !== undefined) {
            payload.maximumPathDepth = error.maximumPathDepth;
          }

          return logProtocol({
            direction: "incoming",
            stage: "decode_failed",
            payload,
          });
        }),
        Effect.flatMap(routeMessage),
      );
    };

    yield* options.stdio.stdin.pipe(
      Stream.interruptWhen(Deferred.await(terminationSignal)),
      Stream.decodeText(),
      Stream.runForEach(
        Effect.fnUntraced(function* (chunk) {
          let start = 0;

          while (start < chunk.length) {
            const newline = chunk.indexOf("\n", start);
            const fragment = chunk.slice(start, newline === -1 ? chunk.length : newline);
            // decodeText holds back split UTF-8 sequences, so fragment byte sums are exact.
            remainderBytes += Buffer.byteLength(fragment, "utf8");

            if (remainderBytes > maxIncomingMessageBytes) {
              remainder.length = 0;

              return yield* new CodexError.CodexAppServerTransportError({
                operation: "read-input-stream",
                cause: new Error(`Incoming message exceeded ${maxIncomingMessageBytes} bytes.`),
              });
            }

            remainder.push(fragment);

            if (newline === -1) break;
            const line = remainder.join("").replace(/\r$/, "");
            remainder.length = 0;
            remainderBytes = 0;
            yield* handleLine(line);
            start = newline + 1;
          }
        }),
      ),
      Effect.matchEffect({
        onFailure: (error) =>
          handleTermination(() =>
            Effect.succeed(normalizeIncomingError(error, "read-input-stream")),
          ),
        onSuccess: () =>
          Effect.sync(() => {
            const line = remainder.join("");
            remainder.length = 0;

            return line;
          }).pipe(
            Effect.flatMap(handleLine),
            Effect.matchEffect({
              onFailure: (error) => handleTermination(() => Effect.succeed(error)),
              onSuccess: () =>
                handleTermination(() =>
                  exitStatusOr(
                    new CodexError.CodexAppServerInputStreamEndedError({}),
                    "read-input-stream",
                  ),
                ),
            }),
          ),
      }),
      Effect.catchCause((cause) =>
        handleTermination(() =>
          Effect.succeed(
            new CodexError.CodexAppServerTransportError({
              operation: "read-input-stream",
              cause: Cause.squash(cause),
            }),
          ),
        ),
      ),
      Effect.forkScoped,
    );

    yield* Stream.fromQueue(outgoing).pipe(
      Stream.run(options.stdio.stdout()),
      Effect.catchCause((cause) =>
        handleTermination(() =>
          // Writing to a process that already exited fails with EPIPE; report the exit.
          exitStatusOr(
            new CodexError.CodexAppServerTransportError({
              operation: "write-output-stream",
              cause: Cause.squash(cause),
            }),
            "write-output-stream",
          ),
        ),
      ),
      Effect.forkScoped,
    );

    const request = Effect.fn("CodexAppServerProtocol.request")(function* <Payload = never>(
      method: string,
      payload?: Payload,
    ) {
      const requestId = yield* Ref.modify(
        nextRequestId,
        (current) => [current, current + 1] as const,
      );

      const attributes = {
        "rpc.system": "jsonrpc",
        "rpc.method": method,
        "rpc.request_id": requestId,
      };

      yield* Effect.annotateCurrentSpan(attributes);
      const deferred = yield* Deferred.make<unknown, CodexError.CodexAppServerError>();

      return yield* Effect.acquireUseRelease(
        Ref.update(pending, (current) =>
          new Map(current).set(String(requestId), { deferred, method }),
        ),
        () =>
          Effect.gen(function* () {
            yield* offerOutgoing(
              payload !== undefined
                ? { id: requestId, method, params: payload }
                : { id: requestId, method },
            ).pipe(Effect.withSpan("CodexAppServerProtocol.request.enqueue", { attributes }));

            // Includes queue/stdin delivery, Codex work and response routing, not just T3 CPU.
            return yield* Deferred.await(deferred).pipe(
              Effect.withSpan("CodexAppServerProtocol.request.awaitResponse", { attributes }),
            );
          }),
        () => removePending(String(requestId)),
      );
    });

    const notify = <Payload = never>(method: string, payload?: Payload) =>
      offerOutgoing(payload !== undefined ? { method, params: payload } : { method });

    return {
      incomingNotifications: Stream.fromQueue(incomingNotifications),
      incomingRequests: Stream.fromQueue(incomingRequests),
      request,
      notify,
      respond,
      respondError,
    } satisfies CodexAppServerPatchedProtocol;
  },
);
