import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stdio from "effect/Stdio";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as CodexRpc from "./_generated/meta.gen.ts";
import * as CodexSchema from "./_generated/schema.gen.ts";
import * as CodexError from "./errors.ts";
import * as CodexProtocol from "./protocol.ts";
import {
  decodeNotificationPayload,
  decodeOptionalPayload,
  encodeOptionalPayload,
  runHandler,
} from "./_internal/shared.ts";
import { createChildStdio, createStderrTail, createTerminationError } from "./_internal/stdio.ts";

export interface CodexAppServerClientOptions {
  readonly logIncoming?: boolean;
  readonly logOutgoing?: boolean;
  readonly logger?: (
    event: CodexProtocol.CodexAppServerProtocolLogEvent,
  ) => Effect.Effect<void, never>;
}

interface CodexAppServerClientRaw {
  readonly notifications: CodexProtocol.CodexAppServerPatchedProtocol["incomingNotifications"];
  readonly requests: CodexProtocol.CodexAppServerPatchedProtocol["incomingRequests"];
  readonly request: CodexProtocol.CodexAppServerPatchedProtocol["request"];
  readonly notify: CodexProtocol.CodexAppServerPatchedProtocol["notify"];
  readonly respond: CodexProtocol.CodexAppServerPatchedProtocol["respond"];
  readonly respondError: CodexProtocol.CodexAppServerPatchedProtocol["respondError"];
}

export class CodexAppServerClient extends Context.Service<
  CodexAppServerClient,
  {
    readonly raw: CodexAppServerClientRaw;
    readonly awaitTermination: Effect.Effect<never, CodexError.CodexAppServerError>;
    readonly request: <M extends CodexRpc.ClientRequestMethod>(
      method: M,
      payload: CodexRpc.ClientRequestParamsByMethod[M],
    ) => Effect.Effect<CodexRpc.ClientRequestResponsesByMethod[M], CodexError.CodexAppServerError>;
    readonly notify: <M extends CodexRpc.ClientNotificationMethod>(
      method: M,
      payload: CodexRpc.ClientNotificationParamsByMethod[M],
    ) => Effect.Effect<void, CodexError.CodexAppServerError>;
    readonly handleServerRequest: <M extends CodexRpc.ServerRequestMethod>(
      method: M,
      handler: (
        payload: CodexRpc.ServerRequestParamsByMethod[M],
      ) => Effect.Effect<
        CodexRpc.ServerRequestResponsesByMethod[M],
        CodexError.CodexAppServerError
      >,
    ) => Effect.Effect<void>;
    readonly handleServerNotification: <M extends CodexRpc.ServerNotificationMethod>(
      method: M,
      handler: (
        payload: CodexRpc.ServerNotificationParamsByMethod[M],
      ) => Effect.Effect<void, CodexError.CodexAppServerError>,
    ) => Effect.Effect<void>;
    readonly handleUnknownServerRequest: (
      handler: (
        method: string,
        params: Schema.Json | undefined,
      ) => Effect.Effect<unknown, CodexError.CodexAppServerError>,
    ) => Effect.Effect<void>;
    readonly handleUnknownServerNotification: (
      handler: (
        method: string,
        params: Schema.Json | undefined,
      ) => Effect.Effect<void, CodexError.CodexAppServerError>,
    ) => Effect.Effect<void>;
  }
>()("effect-codex-app-server/client/CodexAppServerClient") {}

type AnyServerNotificationParams =
  CodexRpc.ServerNotificationParamsByMethod[CodexRpc.ServerNotificationMethod];

type ServerRequestHandler = (
  rawParams: Schema.Json | undefined,
) => Effect.Effect<unknown, CodexError.CodexAppServerError>;

type ServerNotificationHandler = (
  payload: AnyServerNotificationParams,
) => Effect.Effect<void, CodexError.CodexAppServerError>;

type UndecodableNotificationAnnotations = {
  operation: CodexError.CodexAppServerProtocolParseOperation;
  method?: string;
  issueCount?: number;
  issueKinds?: ReadonlyArray<string>;
  maximumPathDepth?: number;
};

interface MutablePatchedProtocolOptions {
  stdio: Stdio.Stdio;
  terminationError?: Effect.Effect<CodexError.CodexAppServerError>;
  logIncoming?: boolean;
  logOutgoing?: boolean;
  logger?: (event: CodexProtocol.CodexAppServerProtocolLogEvent) => Effect.Effect<void, never>;
  onNotification: (
    notification: CodexProtocol.CodexAppServerIncomingNotification,
  ) => Effect.Effect<void, never>;
  onRequest: (
    request: CodexProtocol.CodexAppServerIncomingRequest,
  ) => Effect.Effect<unknown, CodexError.CodexAppServerError>;
  onTermination: (error: CodexError.CodexAppServerError) => Effect.Effect<void, never>;
}

const isServerNotificationMethod = (method: string): method is CodexRpc.ServerNotificationMethod =>
  Object.hasOwn(CodexRpc.SERVER_NOTIFICATION_PARAMS, method);

const isServerRequestMethod = (method: string): method is CodexRpc.ServerRequestMethod =>
  Object.hasOwn(CodexRpc.SERVER_REQUEST_PARAMS, method);

/** The generated `turn/start` schema omits these fields; this is what the wire accepts. */
export const V2TurnStartParams = CodexSchema.V2TurnStartParams.pipe(
  Schema.fieldsAssign({
    collaborationMode: Schema.optionalKey(CodexSchema.ClientRequest__CollaborationMode),
    additionalContext: Schema.optionalKey(
      Schema.Record(Schema.String, CodexSchema.V2TurnStartParams__AdditionalContextEntry),
    ),
    cyberAccessProgram: Schema.optionalKey(CodexSchema.V2TurnStartParams__CyberAccessProgram),
  }),
);

export const make = Effect.fn("effect-codex-app-server/CodexAppServerClient.make")(function* (
  stdio: Stdio.Stdio,
  options: CodexAppServerClientOptions = {},
  terminationError?: Effect.Effect<CodexError.CodexAppServerError>,
): Effect.fn.Return<CodexAppServerClient["Service"], never, Scope.Scope> {
  const requestHandlers = new Map<string, ServerRequestHandler>();
  const termination = yield* Deferred.make<never, CodexError.CodexAppServerError>();
  const notificationHandlers = new Map<string, Array<ServerNotificationHandler>>();

  let unknownRequestHandler:
    | ((
        method: string,
        params: Schema.Json | undefined,
      ) => Effect.Effect<unknown, CodexError.CodexAppServerError>)
    | undefined;

  let unknownNotificationHandler:
    | ((
        method: string,
        params: Schema.Json | undefined,
      ) => Effect.Effect<void, CodexError.CodexAppServerError>)
    | undefined;

  const getServerRequestParamSchema = <M extends CodexRpc.ServerRequestMethod>(
    method: M,
  ):
    | Schema.Codec<CodexRpc.ServerRequestParamsByMethod[M], CodexRpc.ServerRequestParamsByMethod[M]>
    | undefined => {
    // SAFETY: Generated schema map entries match ServerRequestParamsByMethod for each method key.
    return CodexRpc.SERVER_REQUEST_PARAMS[method] as never;
  };

  const getServerRequestResponseSchema = <M extends CodexRpc.ServerRequestMethod>(
    method: M,
  ):
    | Schema.Codec<
        CodexRpc.ServerRequestResponsesByMethod[M],
        CodexRpc.ServerRequestResponsesByMethod[M]
      >
    | undefined => {
    // SAFETY: Generated schema map entries match ServerRequestResponsesByMethod for each key.
    return CodexRpc.SERVER_REQUEST_RESPONSES[method] as never;
  };

  const getClientRequestParamSchema = <M extends CodexRpc.ClientRequestMethod>(
    method: M,
  ):
    | Schema.Codec<CodexRpc.ClientRequestParamsByMethod[M], CodexRpc.ClientRequestParamsByMethod[M]>
    | undefined => {
    if (method === "turn/start") {
      // SAFETY: V2TurnStartParams extends the generated schema for the turn/start request method.
      return V2TurnStartParams as never;
    }

    // SAFETY: Generated schema map entries match ClientRequestParamsByMethod for each method key.
    return CodexRpc.CLIENT_REQUEST_PARAMS[method] as never;
  };

  const getClientRequestResponseSchema = <M extends CodexRpc.ClientRequestMethod>(
    method: M,
  ):
    | Schema.Codec<
        CodexRpc.ClientRequestResponsesByMethod[M],
        CodexRpc.ClientRequestResponsesByMethod[M]
      >
    | undefined => {
    // SAFETY: Generated schema map entries match ClientRequestResponsesByMethod for each key.
    return CodexRpc.CLIENT_REQUEST_RESPONSES[method] as never;
  };

  const getClientNotificationParamSchema = <M extends CodexRpc.ClientNotificationMethod>(
    method: M,
  ):
    | Schema.Codec<
        CodexRpc.ClientNotificationParamsByMethod[M],
        CodexRpc.ClientNotificationParamsByMethod[M]
      >
    | undefined => {
    // SAFETY: Generated schema map entries match ClientNotificationParamsByMethod for each key.
    return CodexRpc.CLIENT_NOTIFICATION_PARAMS[method] as never;
  };

  // A notification the schema rejects has no reply to fail, so it is dropped.
  // A Codex build that drifted from the generated schema repeats the bad shape
  // on every frame, so each distinct failure is warned about once per client.
  const warnedDecodeFailures = new Set<string>();

  const warnUndecodableNotification = Effect.fnUntraced(function* (
    error: CodexError.CodexAppServerProtocolParseError,
  ) {
    const key = `${error.method}\n${error.issueKinds?.join(",")}`;

    if (warnedDecodeFailures.has(key)) {
      return;
    }

    warnedDecodeFailures.add(key);

    const annotations: UndecodableNotificationAnnotations = { operation: error.operation };

    if (error.method !== undefined) annotations.method = error.method;

    if (error.issueCount !== undefined) annotations.issueCount = error.issueCount;

    if (error.issueKinds !== undefined) annotations.issueKinds = error.issueKinds;

    if (error.maximumPathDepth !== undefined) {
      annotations.maximumPathDepth = error.maximumPathDepth;
    }

    yield* Effect.logWarning("Dropped a Codex App Server notification that failed to decode").pipe(
      Effect.annotateLogs(annotations),
    );
  });

  const dispatchNotification = (
    notification: CodexProtocol.CodexAppServerIncomingNotification,
  ): Effect.Effect<void, never> => {
    const schema = isServerNotificationMethod(notification.method)
      ? CodexRpc.SERVER_NOTIFICATION_PARAMS[notification.method]
      : undefined;

    const handlers = notificationHandlers.get(notification.method) ?? [];

    if (schema) {
      return decodeNotificationPayload(notification.method, schema, notification.params).pipe(
        Effect.tapError(warnUndecodableNotification),
        Effect.flatMap((decoded) =>
          Effect.forEach(handlers, (handler) => handler(decoded), { discard: true }),
        ),
        Effect.ignore,
      );
    }

    return unknownNotificationHandler
      ? unknownNotificationHandler(notification.method, notification.params).pipe(Effect.ignore)
      : Effect.void;
  };

  const dispatchRequest = (
    request: CodexProtocol.CodexAppServerIncomingRequest,
  ): Effect.Effect<unknown, CodexError.CodexAppServerError> => {
    if (isServerRequestMethod(request.method)) {
      const method = request.method;
      const handler = requestHandlers.get(method);

      if (handler) {
        return handler(request.params);
      }

      const payloadSchema = getServerRequestParamSchema(method);

      return decodeOptionalPayload(method, payloadSchema, request.params).pipe(
        Effect.flatMap(() => CodexError.CodexAppServerRequestError.methodNotFound(method)),
      );
    }

    return unknownRequestHandler
      ? unknownRequestHandler(request.method, request.params)
      : Effect.fail(CodexError.CodexAppServerRequestError.methodNotFound(request.method));
  };

  const protocolOptions: MutablePatchedProtocolOptions = {
    stdio,
    onNotification: dispatchNotification,
    onRequest: dispatchRequest,
    onTermination: (error) => Deferred.fail(termination, error).pipe(Effect.asVoid),
  };

  if (terminationError !== undefined) protocolOptions.terminationError = terminationError;

  if (options.logIncoming !== undefined) protocolOptions.logIncoming = options.logIncoming;

  if (options.logOutgoing !== undefined) protocolOptions.logOutgoing = options.logOutgoing;

  if (options.logger !== undefined) protocolOptions.logger = options.logger;

  const transport = yield* CodexProtocol.makeCodexAppServerPatchedProtocol(protocolOptions);

  const request = <M extends CodexRpc.ClientRequestMethod>(
    method: M,
    payload: CodexRpc.ClientRequestParamsByMethod[M],
  ): Effect.Effect<CodexRpc.ClientRequestResponsesByMethod[M], CodexError.CodexAppServerError> =>
    encodeOptionalPayload(method, getClientRequestParamSchema(method), payload).pipe(
      Effect.flatMap((encoded) => transport.request(method, encoded)),
      Effect.flatMap(
        (
          raw,
        ): Effect.Effect<
          CodexRpc.ClientRequestResponsesByMethod[M],
          CodexError.CodexAppServerError
        > => decodeOptionalPayload(method, getClientRequestResponseSchema(method), raw),
      ),
    );

  const notify = <M extends CodexRpc.ClientNotificationMethod>(
    method: M,
    payload: CodexRpc.ClientNotificationParamsByMethod[M],
  ) =>
    encodeOptionalPayload(method, getClientNotificationParamSchema(method), payload).pipe(
      Effect.flatMap((encoded) => transport.notify(method, encoded)),
    );

  return CodexAppServerClient.of({
    awaitTermination: Deferred.await(termination),
    raw: {
      notifications: transport.incomingNotifications,
      requests: transport.incomingRequests,
      request: transport.request,
      notify: transport.notify,
      respond: transport.respond,
      respondError: transport.respondError,
    },
    request,
    notify,
    handleServerRequest: Effect.fn("CodexAppServerClient.handleServerRequest")(
      function (method, handler) {
        return Effect.sync(() => {
          const payloadSchema = getServerRequestParamSchema(method);
          const responseSchema = getServerRequestResponseSchema(method);

          requestHandlers.set(method, (rawParams) =>
            decodeOptionalPayload(method, payloadSchema, rawParams).pipe(
              Effect.flatMap((decoded) => runHandler(handler, decoded, method)),
              Effect.flatMap((result) => encodeOptionalPayload(method, responseSchema, result)),
            ),
          );
        });
      },
    ),
    handleServerNotification: Effect.fn("CodexAppServerClient.handleServerNotification")(
      function (method, handler) {
        return Effect.sync(() => {
          const current = notificationHandlers.get(method) ?? [];
          // SAFETY: Dispatch decodes notification params with method's schema before calling handlers.
          current.push(handler as ServerNotificationHandler);
          notificationHandlers.set(method, current);
        });
      },
    ),
    handleUnknownServerRequest: Effect.fn("CodexAppServerClient.handleUnknownServerRequest")(
      function (handler) {
        return Effect.sync(() => {
          unknownRequestHandler = handler;
        });
      },
    ),
    handleUnknownServerNotification: Effect.fn(
      "CodexAppServerClient.handleUnknownServerNotification",
    )(function (handler) {
      return Effect.sync(() => {
        unknownNotificationHandler = handler;
      });
    }),
  });
});

export const layerChildProcess = (
  handle: ChildProcessSpawner.ChildProcessHandle,
  options: CodexAppServerClientOptions = {},
): Layer.Layer<CodexAppServerClient> =>
  Layer.effect(CodexAppServerClient, makeChildProcessClient(handle, options));

const makeChildProcessClient = Effect.fn(
  "effect-codex-app-server/CodexAppServerClient.makeChildProcessClient",
)(function* (handle: ChildProcessSpawner.ChildProcessHandle, options: CodexAppServerClientOptions) {
  const stderrTail = yield* createStderrTail(handle.stderr);

  return yield* make(
    createChildStdio(handle, stderrTail.awaitDrained),
    options,
    createTerminationError(handle, stderrTail.read),
  );
});
