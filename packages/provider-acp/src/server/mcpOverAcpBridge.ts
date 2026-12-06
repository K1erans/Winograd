// @effect-diagnostics globalJsonInEffect:off
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import type * as AcpSchema from "effect-acp/compat";

import { responsePayloads } from "@t3tools/shared/mcpResponsePayloads";
import {
  MCP_TOOL_EXPOSURE_HEADER,
  type McpToolExposureMode,
} from "@t3tools/provider-core/server/mcpSession";

const MAX_CONNECTIONS = 16;
const MAX_MESSAGE_BYTES = 8 * 1024 * 1024;

// Runtime teardown waits on disconnect, so an endpoint that never answers must not hold it.
const DISCONNECT_TIMEOUT = "5 seconds";

interface JsonRpcEnvelope {
  readonly id?: unknown;
  readonly method?: unknown;
  readonly error?: unknown;
  readonly result?: unknown;
}

interface JsonRpcOutboundMessage {
  readonly jsonrpc: "2.0";
  readonly id?: number;
  readonly method: string;
  readonly params?: NonNullable<AcpSchema.MessageMcpRequest["params"]>;
}

interface Connection {
  readonly mutex: Semaphore.Semaphore;
  sessionId: string | null;
  protocolVersion: string | null;
  nextRequestId: number;
}

export class AcpMcpOverAcpError extends Schema.TaggedError<AcpMcpOverAcpError>()(
  "AcpMcpOverAcpError",
  { message: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {}

const isAcpMcpOverAcpError = Schema.is(AcpMcpOverAcpError);

const bridgeError = (cause: unknown): AcpMcpOverAcpError =>
  isAcpMcpOverAcpError(cause)
    ? cause
    : new AcpMcpOverAcpError({
        message: cause instanceof Error ? cause.message : String(cause),
        cause,
      });

const asEnvelope = <T>(value: T): JsonRpcEnvelope | null => {
  const input: unknown = value;

  return Predicate.isObject(input) ? input : null;
};

function protocolVersionOf<T>(payload: T): string | null {
  const result = asEnvelope(payload)?.result;

  if (!Predicate.isObject(result)) return null;
  const protocolVersion = result.protocolVersion;

  return Predicate.isString(protocolVersion) && protocolVersion.length > 0 ? protocolVersion : null;
}

function errorMessage<E>(error: E): string {
  const input: unknown = error;

  if (!Predicate.isObject(input)) {
    return "The MCP server returned an error.";
  }

  const message = input.message;

  return Predicate.isString(message) && message.length > 0
    ? message
    : "The MCP server returned an error.";
}

function outboundMessage(
  base: Omit<JsonRpcOutboundMessage, "params">,
  params: AcpSchema.MessageMcpRequest["params"],
): JsonRpcOutboundMessage {
  return params == null ? base : { ...base, params };
}

export interface AcpMcpOverAcpBridgeOptions {
  readonly endpoint: string;
  readonly authorization: string;
  readonly toolExposure?: McpToolExposureMode | undefined;
  readonly allocateConnectionId: Effect.Effect<string>;
  readonly fetchImplementation?: (url: string, init?: RequestInit) => Promise<Response>;
}

export interface AcpMcpOverAcpBridge {
  readonly connect: (
    request: AcpSchema.ConnectMcpRequest,
  ) => Effect.Effect<AcpSchema.ConnectMcpResponse, AcpMcpOverAcpError>;
  readonly message: (
    request: AcpSchema.MessageMcpRequest,
  ) => Effect.Effect<AcpSchema.MessageMcpResponse, AcpMcpOverAcpError>;
  readonly notification: (
    request: AcpSchema.MessageMcpNotification,
  ) => Effect.Effect<void, AcpMcpOverAcpError>;
  readonly disconnect: (
    request: AcpSchema.DisconnectMcpRequest,
  ) => Effect.Effect<AcpSchema.DisconnectMcpResponse, AcpMcpOverAcpError>;
  /** Fails every call in flight, so Stop releases their HTTP responses. */
  readonly stopCalls: Effect.Effect<void>;
  readonly dispose: Effect.Effect<void>;
}

export const createAcpMcpOverAcpBridge = Effect.fn("AcpMcpOverAcpBridge.make")(function* (
  options: AcpMcpOverAcpBridgeOptions,
): Effect.fn.Return<AcpMcpOverAcpBridge> {
  const fetchImplementation = options.fetchImplementation ?? fetch;
  const connections = yield* Effect.sync(() => new Map<string, Connection>());
  let callsStopped = yield* Deferred.make<void>();

  const connectionFor = (connectionId: string): Effect.Effect<Connection, AcpMcpOverAcpError> =>
    Effect.suspend(() => {
      const connection = connections.get(connectionId);

      return connection === undefined
        ? Effect.fail(
            new AcpMcpOverAcpError({
              message: `Unknown MCP-over-ACP connection "${connectionId}".`,
            }),
          )
        : Effect.succeed(connection);
    });

  // Only initialization needs ordering; negotiated calls may wait independently.
  const untilNegotiated = <A, E>(connection: Connection, effect: Effect.Effect<A, E>) =>
    Effect.suspend(() =>
      connection.protocolVersion === null ? connection.mutex.withPermits(1)(effect) : effect,
    );

  const sendNow = (
    connection: Connection,
    message: JsonRpcOutboundMessage,
  ): Effect.Effect<ReadonlyArray<unknown>, AcpMcpOverAcpError> =>
    untilNegotiated(
      connection,
      Effect.gen(function* () {
        const body = JSON.stringify(message);

        if (Buffer.byteLength(body) > MAX_MESSAGE_BYTES) {
          return yield* new AcpMcpOverAcpError({ message: "MCP-over-ACP message exceeds 8 MiB." });
        }

        const headers = new Headers({
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: options.authorization,
        });

        if (options.toolExposure !== undefined) {
          headers.set(MCP_TOOL_EXPOSURE_HEADER, options.toolExposure);
        }

        if (connection.sessionId !== null) headers.set("mcp-session-id", connection.sessionId);

        if (connection.protocolVersion !== null) {
          headers.set("mcp-protocol-version", connection.protocolVersion);
        }

        const response = yield* Effect.tryPromise({
          try: (signal) =>
            fetchImplementation(options.endpoint, {
              method: "POST",
              signal,
              headers,
              body,
            }),
          catch: bridgeError,
        });

        connection.sessionId = response.headers.get("mcp-session-id") ?? connection.sessionId;

        if (!response.ok) {
          yield* Effect.promise(
            () => response.body?.cancel().catch(() => undefined) ?? Promise.resolve(),
          );

          return yield* new AcpMcpOverAcpError({
            message: `Winograd MCP endpoint responded with HTTP ${response.status}.`,
          });
        }

        const payloads = [...(yield* Stream.runCollect(responsePayloads(response, bridgeError)))];

        for (const payload of payloads) {
          connection.protocolVersion = protocolVersionOf(payload) ?? connection.protocolVersion;
        }

        return payloads;
      }).pipe(Effect.mapError(bridgeError)),
    );

  const send = (
    connection: Connection,
    message: JsonRpcOutboundMessage,
  ): Effect.Effect<ReadonlyArray<unknown>, AcpMcpOverAcpError> =>
    Effect.suspend(() =>
      Effect.raceFirst(
        sendNow(connection, message),
        Deferred.await(callsStopped).pipe(
          Effect.andThen(
            Effect.fail(new AcpMcpOverAcpError({ message: "The MCP call was stopped." })),
          ),
        ),
      ),
    );

  const disconnect = Effect.fn("mcpOverAcpBridge.disconnect")(function* (
    request: AcpSchema.DisconnectMcpRequest,
  ): Effect.fn.Return<AcpSchema.DisconnectMcpResponse, AcpMcpOverAcpError> {
    const connection = yield* connectionFor(request.connectionId);
    connections.delete(request.connectionId);
    yield* Effect.gen(function* () {
      // An in-flight initialize may still issue the session ID, so read it after negotiation.
      const sessionId = connection.sessionId;

      if (sessionId === null) return;

      const headers = new Headers({
        authorization: options.authorization,
        "mcp-session-id": sessionId,
      });

      if (connection.protocolVersion !== null) {
        headers.set("mcp-protocol-version", connection.protocolVersion);
      }

      const response = yield* Effect.tryPromise({
        try: (signal) =>
          fetchImplementation(options.endpoint, {
            method: "DELETE",
            signal,
            headers,
          }),
        catch: bridgeError,
      });

      if (!response.ok && response.status !== 404) {
        return yield* new AcpMcpOverAcpError({
          message: `Winograd MCP endpoint rejected disconnect with HTTP ${response.status}.`,
        });
      }

      yield* Effect.promise(
        () => response.body?.cancel().catch(() => undefined) ?? Promise.resolve(),
      );
    }).pipe(
      (close) => untilNegotiated(connection, close),
      Effect.timeoutOrElse({
        duration: DISCONNECT_TIMEOUT,
        orElse: () =>
          Effect.fail(
            new AcpMcpOverAcpError({
              message: "Winograd MCP endpoint did not answer disconnect.",
            }),
          ),
      }),
      // Restore a session that failed to close, so a retry or dispose can close it.
      Effect.onError(() => Effect.sync(() => connections.set(request.connectionId, connection))),
    );

    return {};
  });

  return {
    connect: Effect.fn("mcpOverAcpBridge.connect")(function* (request) {
      if (request.serverId !== "t3-code") {
        return yield* new AcpMcpOverAcpError({
          message: `Unknown ACP MCP server "${request.serverId}".`,
        });
      }

      if (connections.size >= MAX_CONNECTIONS) {
        return yield* new AcpMcpOverAcpError({ message: "Too many MCP-over-ACP connections." });
      }

      const connectionId = yield* options.allocateConnectionId;
      connections.set(connectionId, {
        mutex: yield* Semaphore.make(1),
        sessionId: null,
        protocolVersion: null,
        nextRequestId: 0,
      });

      return { connectionId };
    }),
    message: Effect.fn("mcpOverAcpBridge.message")(function* (request) {
      const connection = yield* connectionFor(request.connectionId);
      const id = ++connection.nextRequestId;

      const payloads = yield* send(
        connection,
        outboundMessage({ jsonrpc: "2.0", id, method: request.method }, request.params),
      );

      const response = payloads.find((payload) => asEnvelope(payload)?.id === id);
      const envelope = asEnvelope(response);

      if (envelope === null) {
        return yield* new AcpMcpOverAcpError({
          message: "MCP server did not return a matching response.",
        });
      }

      if (envelope.error !== undefined) {
        return yield* new AcpMcpOverAcpError({ message: errorMessage(envelope.error) });
      }

      // SAFETY: the envelope was parsed from the endpoint's JSON body, so its result is a JSON value.
      return (envelope.result ?? null) as AcpSchema.MessageMcpResponse;
    }),
    notification: Effect.fn("mcpOverAcpBridge.notification")(function* (request) {
      const connection = yield* connectionFor(request.connectionId);
      yield* send(
        connection,
        outboundMessage({ jsonrpc: "2.0", method: request.method }, request.params),
      );
    }),
    disconnect,
    stopCalls: Effect.suspend(() => {
      const stopped = callsStopped;
      callsStopped = Deferred.makeUnsafe();

      return Deferred.succeed(stopped, undefined);
    }).pipe(Effect.asVoid),
    dispose: Effect.suspend(() =>
      Effect.forEach(
        [...connections.keys()],
        (connectionId) => disconnect({ connectionId }).pipe(Effect.ignore),
        { concurrency: "unbounded", discard: true },
      ),
    ),
  };
});
