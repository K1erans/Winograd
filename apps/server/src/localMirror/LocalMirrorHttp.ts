// @effect-diagnostics nodeBuiltinImport:off -- Uses NodeNet.Socket type for TCP backpressure on upgraded WS sockets.
import type * as NodeNet from "node:net";

import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import {
  EnvironmentAuthInvalidError,
  EnvironmentInternalError,
  EnvironmentScopeRequiredError,
  LOCAL_MIRROR_EXECUTABLE_HEADER,
  LOCAL_MIRROR_FILE_ROUTE,
  LOCAL_MIRROR_MAX_SINGLE_FILE_BYTES,
  LOCAL_MIRROR_MTIME_HEADER,
  LOCAL_MIRROR_SHA256_HEADER,
  LOCAL_MIRROR_SIZE_HEADER,
  LOCAL_MIRROR_WS_ROUTE,
  LocalMirrorIfMatch,
  LocalMirrorWatchClientMessageSchema,
  type LocalMirrorConflictResponse,
  type LocalMirrorWatchServerMessage,
} from "@t3tools/contracts";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import type * as Types from "effect/Types";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Socket from "effect/socket/Socket";

import * as AuthHttp from "../auth/http.ts";
import { requestUrl } from "../requestUrl.ts";
import * as LocalMirrorFileService from "./LocalMirrorFileService.ts";
import * as WorkspaceWatchService from "./WorkspaceWatchService.ts";

const SEND_HIGH_WATER_BYTES = 1024 * 1024;
const textDecoder = new TextDecoder();

const decodeIfMatch = Schema.decodeUnknownOption(LocalMirrorIfMatch);

const decodeWatchClientMessage = Schema.decodeUnknownOption(
  Schema.fromJsonString(LocalMirrorWatchClientMessageSchema),
);

const drained = (connection: NodeNet.Socket) =>
  Effect.callback<void>((resume) => {
    if (connection.writableLength <= SEND_HIGH_WATER_BYTES || connection.destroyed) {
      return resume(Effect.void);
    }

    const stopWaiting = () => connection.off("drain", done).off("close", done);

    const done = () => {
      stopWaiting();
      resume(Effect.void);
    };

    connection.on("drain", done).on("close", done);

    return Effect.sync(stopWaiting);
  });

type LocalMirrorAuthError =
  | EnvironmentAuthInvalidError
  | EnvironmentScopeRequiredError
  | EnvironmentInternalError;

function mapAuthFailureResponse(
  error: LocalMirrorAuthError,
): HttpServerResponse.HttpServerResponse {
  return Match.value(error).pipe(
    Match.tagsExhaustive({
      EnvironmentAuthInvalidError: (err) =>
        HttpServerResponse.jsonUnsafe(
          { error: "unauthorized", reason: err.reason },
          { status: 401 },
        ),
      EnvironmentScopeRequiredError: (err) =>
        HttpServerResponse.jsonUnsafe(
          { error: "forbidden", requiredPermission: err.requiredPermission },
          { status: 403 },
        ),
      EnvironmentInternalError: () =>
        HttpServerResponse.jsonUnsafe({ error: "internal_error" }, { status: 500 }),
    }),
  );
}

function mapFileServiceErrorResponse(
  error: LocalMirrorFileService.LocalMirrorFileServiceError,
): HttpServerResponse.HttpServerResponse {
  return Match.value(error).pipe(
    Match.tagsExhaustive({
      LocalMirrorWorkspaceUnauthorizedError: (err) =>
        HttpServerResponse.jsonUnsafe(
          { error: "forbidden", code: err._tag, message: err.message },
          { status: 403 },
        ),
      LocalMirrorPathBlockedError: (err) =>
        HttpServerResponse.jsonUnsafe(
          { error: "forbidden", code: err._tag, message: err.message },
          { status: 403 },
        ),
      LocalMirrorFileNotFoundError: (err) =>
        HttpServerResponse.jsonUnsafe(
          { error: "not_found", message: err.message },
          { status: 404 },
        ),
      LocalMirrorConflictError: (err) => {
        const payload: LocalMirrorConflictResponse = {
          error: "conflict",
          expectedSha256: err.expectedSha256,
          remote: err.remote,
        };

        return HttpServerResponse.jsonUnsafe(payload, { status: 409 });
      },
      LocalMirrorFileTooLargeError: (err) =>
        HttpServerResponse.jsonUnsafe(
          {
            error: "payload_too_large",
            sizeBytes: err.sizeBytes,
            maxBytes: err.maxBytes,
            message: err.message,
          },
          { status: 413 },
        ),
      LocalMirrorFileIoError: (err) =>
        HttpServerResponse.jsonUnsafe({ error: "io_error", message: err.message }, { status: 500 }),
      LocalMirrorFenceOperationError: (err) =>
        HttpServerResponse.jsonUnsafe({ error: "io_error", message: err.message }, { status: 500 }),
    }),
  );
}

function readQueryPaths(request: HttpServerRequest.HttpServerRequest): {
  readonly workspaceRoot: string;
  readonly relativePath: string;
} | null {
  const parsed = Option.getOrUndefined(requestUrl(request));

  if (parsed === undefined) return null;

  const workspaceRoot = parsed.searchParams.get("workspaceRoot")?.trim() ?? "";
  const relativePath = parsed.searchParams.get("relativePath") ?? "";

  if (workspaceRoot.length === 0 || relativePath.length === 0) return null;

  return { workspaceRoot, relativePath };
}

const handleGetFile = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;

  const authExit = yield* AuthHttp.authenticateLocalMirrorRequest("readFile").pipe(
    Effect.as(null),
    Effect.catch((error) => Effect.succeed(mapAuthFailureResponse(error))),
  );

  if (authExit !== null) return authExit;

  const target = readQueryPaths(request);

  if (target === null) {
    return HttpServerResponse.jsonUnsafe(
      {
        error: "invalid_request",
        message: "Missing workspaceRoot or relativePath query parameter.",
      },
      { status: 400 },
    );
  }

  const fileService = yield* LocalMirrorFileService.LocalMirrorFileService;

  return yield* fileService.readFile(target).pipe(
    Effect.map(({ metadata, body }) => {
      const headers = {
        "Content-Type": "application/octet-stream",
        "Cache-Control": "no-store",
        "Content-Length": String(metadata.sizeBytes),
        [LOCAL_MIRROR_SHA256_HEADER]: metadata.sha256,
        [LOCAL_MIRROR_EXECUTABLE_HEADER]: metadata.executable ? "1" : "0",
        [LOCAL_MIRROR_SIZE_HEADER]: String(metadata.sizeBytes),
        [LOCAL_MIRROR_MTIME_HEADER]: String(metadata.mtimeMs),
      };

      return Predicate.isTagged(body, "Bytes")
        ? HttpServerResponse.uint8Array(body.bytes, { status: 200, headers })
        : HttpServerResponse.stream(body.stream, { status: 200, headers });
    }),
    Effect.catch((error) => Effect.succeed(mapFileServiceErrorResponse(error))),
  );
});

function parseExecutableHeader(value: string | undefined): boolean | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();

  if (trimmed === "1" || trimmed.toLowerCase() === "true") return true;

  if (trimmed === "0" || trimmed.toLowerCase() === "false") return false;

  return undefined;
}

const handlePutFile = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;

  const authExit = yield* AuthHttp.authenticateLocalMirrorRequest("writeFile").pipe(
    Effect.as(null),
    Effect.catch((error) => Effect.succeed(mapAuthFailureResponse(error))),
  );

  if (authExit !== null) return authExit;

  const target = readQueryPaths(request);

  if (target === null) {
    return HttpServerResponse.jsonUnsafe(
      {
        error: "invalid_request",
        message: "Missing workspaceRoot or relativePath query parameter.",
      },
      { status: 400 },
    );
  }

  const rawIfMatch = request.headers["if-match"]?.trim().replace(/^"|"$/g, "");
  const parsedIfMatch = rawIfMatch !== undefined ? decodeIfMatch(rawIfMatch) : Option.none();

  if (Option.isNone(parsedIfMatch)) {
    return HttpServerResponse.jsonUnsafe(
      {
        error: "invalid_request",
        message: "Missing or invalid If-Match header (expected 64-char sha256 hex or NONE).",
      },
      { status: 400 },
    );
  }

  const executable = parseExecutableHeader(request.headers[LOCAL_MIRROR_EXECUTABLE_HEADER]);
  const fileService = yield* LocalMirrorFileService.LocalMirrorFileService;

  const writeInput: Types.Mutable<
    Parameters<LocalMirrorFileService.LocalMirrorFileService["Service"]["writeFile"]>[0]
  > = {
    workspaceRoot: target.workspaceRoot,
    relativePath: target.relativePath,
    ifMatch: parsedIfMatch.value,
    bodyStream: request.stream,
  };

  if (executable !== undefined) {
    writeInput.executable = executable;
  }

  return yield* fileService.writeFile(writeInput).pipe(
    Effect.map((metadata) =>
      HttpServerResponse.jsonUnsafe(metadata, {
        status: 200,
        headers: {
          "Cache-Control": "no-store",
          [LOCAL_MIRROR_SHA256_HEADER]: metadata.sha256,
          [LOCAL_MIRROR_EXECUTABLE_HEADER]: metadata.executable ? "1" : "0",
          [LOCAL_MIRROR_SIZE_HEADER]: String(metadata.sizeBytes),
          [LOCAL_MIRROR_MTIME_HEADER]: String(metadata.mtimeMs),
        },
      }),
    ),
    Effect.catch((error) => Effect.succeed(mapFileServiceErrorResponse(error))),
  );
}).pipe(
  Effect.provideService(
    HttpIncomingMessage.MaxBodySize,
    ByteSize.bytes(LOCAL_MIRROR_MAX_SINGLE_FILE_BYTES),
  ),
);

const handleWatchWs = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;

  if (request.headers.upgrade?.toLowerCase() !== "websocket") {
    return HttpServerResponse.text("WebSocket upgrade required", { status: 400 });
  }

  const sessionResult = yield* AuthHttp.authenticateLocalMirrorRequest("watch").pipe(
    Effect.map((session) => ({ ok: true as const, session })),
    Effect.catch((error) =>
      Effect.succeed({ ok: false as const, response: mapAuthFailureResponse(error) }),
    ),
  );

  if (!sessionResult.ok) return sessionResult.response;

  const session = sessionResult.session;
  const watchService = yield* WorkspaceWatchService.WorkspaceWatchService;
  const connection = NodeHttpServerRequest.toIncomingMessage(request).socket;

  return yield* Effect.gen(function* () {
    const client = yield* request.upgrade;
    const reader = yield* client.reader;
    const writer = yield* client.writer;
    const writeLock = Semaphore.makeUnsafe(1);
    const activeSubscriptions = new Map<string, Fiber.Fiber<void, never>>();

    const sendJson = (message: LocalMirrorWatchServerMessage) =>
      writeLock.withPermits(1)(
        writer
          .write(JSON.stringify(message))
          .pipe(Effect.andThen(drained(connection)), Effect.ignoreCause),
      );

    const stopWatch =
      /* Teardown helper inside the upgraded WS connection lifecycle. */
      Effect.fnUntraced(function* (watchId: string) {
        const existing = activeSubscriptions.get(watchId);

        if (existing !== undefined) {
          activeSubscriptions.delete(watchId);
          yield* Fiber.interrupt(existing);
        }
      });

    yield* Effect.addFinalizer(() =>
      Effect.forEach([...activeSubscriptions.values()], (fiber) => Fiber.interrupt(fiber), {
        discard: true,
      }),
    );

    const readLoop = Effect.forever(
      Effect.gen(function* () {
        const chunks = yield* reader.pull;

        for (const chunk of chunks) {
          const text = Predicate.isString(chunk) ? chunk : textDecoder.decode(chunk);
          const decoded = decodeWatchClientMessage(text);

          if (Option.isNone(decoded)) {
            yield* sendJson({
              type: "error",
              code: "invalid_message",
              message: "Invalid Local Mirror watch protocol message.",
            });
            continue;
          }

          const msg = decoded.value;

          if (msg.type === "ping") {
            yield* sendJson({ type: "pong" });
            continue;
          }

          if (msg.type === "unsubscribe") {
            yield* stopWatch(msg.watchId);
            yield* sendJson({ type: "unsubscribed", watchId: msg.watchId });
            continue;
          }

          yield* stopWatch(msg.watchId);

          const watchInput: Types.Mutable<WorkspaceWatchService.WorkspaceWatchInput> = {
            watchId: msg.watchId,
            workspaceRoot: msg.workspaceRoot,
          };

          if (msg.paths !== undefined) {
            watchInput.paths = msg.paths;
          }

          const watchFiber = yield* Effect.scoped(
            Effect.gen(function* () {
              const stream = yield* watchService.watch(watchInput);

              yield* sendJson({ type: "subscribed", watchId: msg.watchId });
              yield* Stream.runForEach(stream, sendJson);
            }),
          ).pipe(
            Effect.catch((error) =>
              sendJson({
                type: "error",
                watchId: msg.watchId,
                code: error._tag,
                message: error.message,
              }),
            ),
            Effect.forkScoped,
          );

          activeSubscriptions.set(msg.watchId, watchFiber);
        }
      }),
    );

    yield* AuthHttp.runUntilSessionInvalidated(
      session,
      readLoop.pipe(Effect.ignoreCause),
      writer.write(new Socket.CloseEvent(4401, "Session invalidated")).pipe(Effect.ignoreCause),
    ).pipe(Effect.ignoreCause);

    return HttpServerResponse.empty();
  }).pipe(
    Effect.scoped,
    Effect.orElseSucceed(() => HttpServerResponse.empty({ status: 500 })),
  );
});

export const routeLayer = Layer.mergeAll(
  HttpRouter.add("GET", LOCAL_MIRROR_FILE_ROUTE, handleGetFile),
  HttpRouter.add("PUT", LOCAL_MIRROR_FILE_ROUTE, handlePutFile),
  HttpRouter.add("GET", LOCAL_MIRROR_WS_ROUTE, handleWatchWs),
);
