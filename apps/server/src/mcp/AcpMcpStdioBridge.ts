// Relay JSON-RPC verbatim; schema decoding would reject foreign payloads.
// @effect-diagnostics globalJsonInEffect:off
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { discardResponseBody, responsePayloads } from "@t3tools/shared/mcpResponsePayloads";

import {
  MCP_TOOL_EXPOSURE_HEADER,
  type McpToolExposureMode,
  parseMcpToolExposureMode,
} from "@t3tools/provider-core/server/mcpSession";
import { Predicate } from "effect";

/** ACP mandates stdio MCP support; HTTP/SSE support varies. */

const JsonRpcError = Schema.Struct({ code: Schema.Number, message: Schema.String });

export class AcpMcpBridgeError extends Schema.TaggedError<AcpMcpBridgeError>()(
  "AcpMcpBridgeError",
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
    /** The JSON-RPC error the server answered with, when it answered. */
    rpcError: Schema.optional(JsonRpcError),
  },
) {}

const decodeRpcError = Schema.decodeUnknownOption(JsonRpcError);

const isAcpMcpBridgeError = Schema.is(AcpMcpBridgeError);

const bridgeError = (cause: unknown): AcpMcpBridgeError =>
  isAcpMcpBridgeError(cause)
    ? cause
    : new AcpMcpBridgeError({
        message: cause instanceof Error ? cause.message : String(cause),
        cause,
      });

const decodeJsonLine = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

type Json = Schema.Json;

interface JsonRpcEnvelope {
  readonly id?: unknown;
  readonly method?: unknown;
  readonly error?: unknown;
  readonly result?: unknown;
}

interface JsonRpcMessage extends JsonRpcEnvelope {
  readonly jsonrpc: "2.0";
  readonly params?: unknown;
}

// A type literal, unlike an interface, is assignable to fetch's `Record<string, string>` headers.
type McpRequestHeaders = {
  accept: string;
  authorization: string;
  "content-type"?: string;
  [MCP_TOOL_EXPOSURE_HEADER]?: McpToolExposureMode;
  "mcp-session-id"?: string;
  "mcp-protocol-version"?: string;
};

const jsonPayloads = (response: Response): Stream.Stream<Json, AcpMcpBridgeError> =>
  // SAFETY: responsePayloads yields JSON.parse results, which are always JSON values.
  responsePayloads(response, bridgeError) as Stream.Stream<Json, AcpMcpBridgeError>;

const MCP_PROTOCOL_VERSION = "2025-06-18";

export interface AcpMcpStdioBridgeOptions {
  readonly endpoint: string;
  readonly authorization: string;
  readonly toolExposure?: McpToolExposureMode | undefined;
  readonly input: NodeJS.ReadableStream;
  readonly output: { write(chunk: string): void };
  readonly fetchImplementation?: (url: string, init?: RequestInit) => Promise<Response>;
}

function asEnvelope(value: Json | undefined): JsonRpcEnvelope | null {
  // SAFETY: every JsonRpcEnvelope field is optional and opaque, so any JSON object or array reads as one.
  return Predicate.isObjectOrArray(value) ? (value as JsonRpcEnvelope) : null;
}

function protocolVersionOf(entry: Json): string | null {
  const result = asEnvelope(entry)?.result;

  const version =
    Predicate.isObjectOrArray(result) && "protocolVersion" in result
      ? result.protocolVersion
      : undefined;

  return Predicate.isString(version) && version.length > 0 ? version : null;
}

function replyToServerRequest(envelope: JsonRpcEnvelope): JsonRpcMessage {
  return envelope.method === "ping"
    ? { jsonrpc: "2.0", id: envelope.id, result: {} }
    : { jsonrpc: "2.0", id: envelope.id, error: { code: -32601, message: "Method not found" } };
}

export interface McpToolSessionOptions {
  readonly endpoint: string;
  readonly authorization: string;
  readonly clientName: string;
  readonly fetchImplementation?: (url: string, init?: RequestInit) => Promise<Response>;
}

export interface McpToolSession {
  /** Resolves to the JSON-RPC `result` of `tools/call`, a `CallToolResult`. */
  readonly call: (
    tool: string,
    args: Readonly<Record<string, unknown>>,
  ) => Effect.Effect<unknown, AcpMcpBridgeError>;
}

/**
 * One initialized MCP session over Winograd's HTTP endpoint, terminated when
 * the scope closes. Used by the ACP terminal fallback and `wino thread`.
 */
export const mcpToolSession = (
  options: McpToolSessionOptions,
): Effect.Effect<McpToolSession, AcpMcpBridgeError, Scope.Scope> => {
  const fetchImplementation = options.fetchImplementation ?? fetch;
  let sessionId: string | null = null;
  let protocolVersion: string | null = null;
  let nextId = 0;

  const headers = () => {
    const values: McpRequestHeaders = {
      accept: "application/json, text/event-stream",
      authorization: options.authorization,
    };

    if (sessionId !== null) values["mcp-session-id"] = sessionId;

    if (protocolVersion !== null) values["mcp-protocol-version"] = protocolVersion;

    return values;
  };

  const send = Effect.fn("AcpMcpStdioBridge.send")(function* (
    message: JsonRpcMessage,
  ): Effect.fn.Return<ReadonlyArray<Json>, AcpMcpBridgeError> {
    const response = yield* Effect.tryPromise({
      try: (signal) =>
        fetchImplementation(options.endpoint, {
          method: "POST",
          headers: { "content-type": "application/json", ...headers() },
          body: JSON.stringify(message),
          signal,
        }),
      catch: bridgeError,
    });

    sessionId = response.headers.get("mcp-session-id") ?? sessionId;

    if (!response.ok) {
      yield* discardResponseBody(response);

      return yield* new AcpMcpBridgeError({
        message: `Winograd MCP endpoint responded with HTTP ${response.status}.`,
      });
    }

    const payloads: Array<Json> = [];
    yield* Stream.runForEach(jsonPayloads(response), (payload) => {
      protocolVersion = protocolVersionOf(payload) ?? protocolVersion;
      const envelope = asEnvelope(payload);

      if (envelope?.id !== undefined && Predicate.isString(envelope.method)) {
        return send(replyToServerRequest(envelope)).pipe(Effect.asVoid);
      }

      payloads.push(payload);

      return Effect.void;
    });

    return payloads;
  });

  const request = Effect.fn("AcpMcpStdioBridge.request")(function* (
    method: string,
    params: JsonRpcMessage["params"],
  ): Effect.fn.Return<JsonRpcEnvelope, AcpMcpBridgeError> {
    const id = `t3-cli-${nextId++}`;
    const responses = yield* send({ jsonrpc: "2.0", id, method, params });
    const envelope = asEnvelope(responses.find((entry) => asEnvelope(entry)?.id === id));

    if (envelope === null || envelope.error !== undefined) {
      const rpcError = Option.getOrUndefined(decodeRpcError(envelope?.error));

      return yield* new AcpMcpBridgeError(
        rpcError === undefined
          ? {
              message: `Winograd MCP ${method} failed${envelope?.error === undefined ? "." : `: ${JSON.stringify(envelope.error)}`}`,
            }
          : {
              message: `Winograd MCP ${method} failed${envelope?.error === undefined ? "." : `: ${JSON.stringify(envelope.error)}`}`,
              rpcError,
            },
      );
    }

    return envelope;
  });

  const terminate = Effect.suspend(() =>
    sessionId === null
      ? Effect.void
      : Effect.tryPromise({
          try: () =>
            fetchImplementation(options.endpoint, { method: "DELETE", headers: headers() }),
          catch: bridgeError,
        }).pipe(Effect.flatMap(discardResponseBody), Effect.ignore),
  );

  // Registered before the handshake so a session the server opened is ended
  // even when the handshake fails, and the handshake stays interruptible.
  return Effect.gen(function* () {
    yield* Effect.addFinalizer(() => terminate);
    yield* request("initialize", {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: options.clientName, version: "0.0.0" },
    });
    yield* send({ jsonrpc: "2.0", method: "notifications/initialized" });

    return {
      call: (tool, args) =>
        request("tools/call", { name: tool, arguments: args }).pipe(
          Effect.map((envelope) => envelope.result),
        ),
    } satisfies McpToolSession;
  });
};

/**
 * This is the terminal fallback for ACP agents that accept `mcpServers` in
 * `session/new` but fail to expose those tools to their model. Compliant ACP
 * agents continue to use the stdio bridge above.
 */
function callAcpMcpTool(options: {
  readonly endpoint: string;
  readonly authorization: string;
  readonly tool: string;
  readonly arguments: Schema.JsonObject;
}): Effect.Effect<unknown, AcpMcpBridgeError> {
  return mcpToolSession({ ...options, clientName: "t3-code-acp-cli" }).pipe(
    Effect.flatMap((session) => session.call(options.tool, options.arguments)),
    Effect.scoped,
  );
}

export function runAcpMcpStdioBridge(options: AcpMcpStdioBridgeOptions): Effect.Effect<void> {
  const fetchImplementation = options.fetchImplementation ?? fetch;

  return Effect.gen(function* () {
    let sessionId: string | null = null;
    let protocolVersion: string | null = null;
    const running = new Set<Fiber.Fiber<void>>();

    const writeMessage = (message: Json | JsonRpcMessage): Effect.Effect<void> =>
      Effect.sync(() => {
        options.output.write(`${JSON.stringify(message)}\n`);
      });

    const handleServerPayload = Effect.fn("AcpMcpStdioBridge.handleServerPayload")(function* (
      payload: Json,
    ): Effect.fn.Return<void> {
      for (const entry of Array.isArray(payload) ? payload : [payload]) {
        protocolVersion = protocolVersionOf(entry) ?? protocolVersion;
        yield* writeMessage(entry);
      }
    });

    const respondWithError = (
      requestId: JsonRpcEnvelope["id"],
      message: string,
      code = -32603,
    ): Effect.Effect<void> =>
      writeMessage({
        jsonrpc: "2.0",
        id: requestId ?? null,
        error: { code, message },
      });

    const forwardHeaders = () => {
      const headers: McpRequestHeaders = {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: options.authorization,
      };

      if (options.toolExposure !== undefined) {
        headers[MCP_TOOL_EXPOSURE_HEADER] = options.toolExposure;
      }

      if (sessionId !== null) headers["mcp-session-id"] = sessionId;

      if (protocolVersion !== null) headers["mcp-protocol-version"] = protocolVersion;

      return headers;
    };

    const forward: (line: string, envelope: JsonRpcEnvelope) => Effect.Effect<void> = Effect.fn(
      "AcpMcpStdioBridge.forward",
    )(
      function* (line: string, envelope: JsonRpcEnvelope) {
        const response = yield* Effect.tryPromise({
          try: (signal) =>
            fetchImplementation(options.endpoint, {
              method: "POST",
              headers: forwardHeaders(),
              body: line,
              signal,
            }),
          catch: bridgeError,
        });

        sessionId = response.headers.get("mcp-session-id") ?? sessionId;

        if (!response.ok) {
          if (envelope.id !== undefined) {
            yield* respondWithError(
              envelope.id,
              `Winograd MCP endpoint responded with HTTP ${response.status}.`,
            );
          }

          return yield* discardResponseBody(response);
        }

        yield* Stream.runForEach(jsonPayloads(response), handleServerPayload);
      },
      (effect, _line, envelope) =>
        effect.pipe(
          Effect.catchCause((cause) => {
            if (envelope.id === undefined) return Effect.void;
            const error = Cause.squash(cause);

            return respondWithError(
              envelope.id,
              `Winograd MCP bridge request failed: ${error instanceof Error ? error.message : String(error)}`,
            );
          }),
        ),
    );

    // Order only session establishment; SSE responses must bypass it to avoid deadlock. Calls remain concurrent after initialization.
    let sessionBarrier: Effect.Effect<void> = Effect.void;
    let sessionBarrierPending = false;

    const launch = Effect.fn("AcpMcpStdioBridge.launch")(function* (
      task: Effect.Effect<void>,
    ): Effect.fn.Return<void> {
      const fiber = yield* Effect.forkChild(task);
      running.add(fiber);
      yield* Effect.forkChild(
        Fiber.await(fiber).pipe(
          Effect.andThen(
            Effect.sync(() => {
              running.delete(fiber);
            }),
          ),
        ),
      );
    });

    const dispatch = Effect.fn("AcpMcpStdioBridge.dispatch")(function* (
      line: string,
    ): Effect.fn.Return<void> {
      if (line.trim().length === 0) return;
      const parsed = decodeJsonLine(line);

      if (Option.isNone(parsed)) {
        return yield* respondWithError(null, "Parse error", -32700);
      }

      // SAFETY: fromJsonString(Schema.Unknown) yields JSON.parse output, which is a JSON value.
      const envelope = asEnvelope(parsed.value as Json);

      if (envelope === null) return;
      const isResponse = envelope.id !== undefined && ("result" in envelope || "error" in envelope);

      const isSessionHandshake =
        envelope.method === "initialize" || envelope.method === "notifications/initialized";

      if (isResponse) {
        return yield* launch(forward(line, envelope));
      }

      if (isSessionHandshake) {
        const prior = sessionBarrier;
        const fiber = yield* Effect.forkChild(prior.pipe(Effect.andThen(forward(line, envelope))));
        running.add(fiber);
        const barrier = Fiber.await(fiber).pipe(Effect.asVoid);
        sessionBarrier = barrier;
        sessionBarrierPending = true;
        yield* Effect.forkChild(
          Fiber.await(fiber).pipe(
            Effect.andThen(
              Effect.sync(() => {
                running.delete(fiber);

                if (sessionBarrier === barrier) sessionBarrierPending = false;
              }),
            ),
          ),
        );

        return;
      }

      const task = sessionBarrierPending
        ? sessionBarrier.pipe(Effect.andThen(forward(line, envelope)))
        : forward(line, envelope);

      return yield* launch(task);
    });

    // node:readline also splits on U+2028/U+2029, which JSON.stringify leaves raw inside strings.
    yield* Stream.fromAsyncIterable(options.input, bridgeError).pipe(
      Stream.map((chunk) => (Predicate.isString(chunk) ? Buffer.from(chunk) : chunk)),
      Stream.decodeText(),
      Stream.splitLines,
      Stream.runForEach(dispatch),
      Effect.ignoreCause,
    );
    yield* Fiber.awaitAll(running);
  });
}

async function readStdin(): Promise<string> {
  const chunks: Array<Buffer> = [];

  for await (const chunk of process.stdin) {
    chunks.push(Predicate.isString(chunk) ? Buffer.from(chunk) : chunk);
  }

  return Buffer.concat(chunks).toString("utf8");
}

/** Avoid heavy imports on the ACP first-message path. */
export async function runAcpMcpCliFastPath(
  command: "acp-mcp-bridge" | "acp-mcp-call",
  args: ReadonlyArray<string>,
): Promise<void> {
  const endpoint = process.env.T3_ACP_MCP_ENDPOINT;
  const authorization = process.env.T3_ACP_MCP_AUTHORIZATION;

  if (endpoint === undefined || authorization === undefined) {
    process.stderr.write(`${command} requires T3_ACP_MCP_ENDPOINT and T3_ACP_MCP_AUTHORIZATION.\n`);
    process.exitCode = 2;

    return;
  }

  if (command === "acp-mcp-bridge") {
    const toolExposure = parseMcpToolExposureMode(process.env.T3_ACP_MCP_TOOL_EXPOSURE);
    await Effect.runPromise(
      runAcpMcpStdioBridge(
        toolExposure === undefined
          ? { endpoint, authorization, input: process.stdin, output: process.stdout }
          : { endpoint, authorization, toolExposure, input: process.stdin, output: process.stdout },
      ),
    );

    return;
  }

  const [tool, argumentsArg] = args;

  if (tool === undefined || argumentsArg === undefined) {
    process.stderr.write(
      "acp-mcp-call requires <tool> and <arguments-json>, or - to read it from stdin.\n",
    );
    process.exitCode = 2;

    return;
  }

  // Windows PowerShell 5.1 strips the quotes from JSON passed as an argument; stdin keeps them.
  const argumentsJson = argumentsArg === "-" ? await readStdin() : argumentsArg;
  let parsed: unknown;

  try {
    parsed = JSON.parse(argumentsJson);
  } catch {
    process.stderr.write("acp-mcp-call arguments must be valid JSON.\n");
    process.exitCode = 2;

    return;
  }

  if (!Predicate.isObject(parsed)) {
    process.stderr.write("acp-mcp-call arguments must be a JSON object.\n");
    process.exitCode = 2;

    return;
  }

  let result = await Effect.runPromise(
    callAcpMcpTool({
      endpoint,
      authorization,
      tool,
      // SAFETY: JSON.parse produced `parsed`, and isObject ruled out arrays and primitives.
      arguments: parsed as Schema.JsonObject,
    }),
  );

  // Terminal callers see both fields, unlike native MCP clients that choose one.
  if (
    Predicate.isObjectOrArray(result) &&
    "structuredContent" in result &&
    result.structuredContent !== undefined &&
    "content" in result &&
    Array.isArray(result.content)
  ) {
    const encoded = JSON.stringify(result.structuredContent);
    result = {
      ...result,
      content: result.content.filter(
        (part: Json) =>
          !(
            Predicate.isObjectOrArray(part) &&
            "type" in part &&
            part.type === "text" &&
            "text" in part &&
            part.text === encoded
          ),
      ),
    };
  }

  process.stdout.write(`${JSON.stringify(result)}\n`);
}
