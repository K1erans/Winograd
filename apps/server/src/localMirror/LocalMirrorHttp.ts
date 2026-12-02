// @effect-diagnostics nodeBuiltinImport:off -- Uses NodeNet.Socket type for TCP backpressure on upgraded WS sockets.
import type * as NodeNet from "node:net";

import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import {
  AuthFilesystemWriteScope,
  EnvironmentAuthInvalidError,
  EnvironmentInternalError,
  EnvironmentScopeRequiredError,
  LOCAL_MIRROR_DEFAULT_WAVE1_SHARDS,
  LOCAL_MIRROR_DELTA_COUNT_HEADER,
  LOCAL_MIRROR_DELTA_ENCODING_HEADER,
  LOCAL_MIRROR_ENVIRONMENT_ID_HEADER,
  LOCAL_MIRROR_EXECUTABLE_HEADER,
  LOCAL_MIRROR_FILE_ROUTE,
  LOCAL_MIRROR_MANIFEST_ROUTE,
  LOCAL_MIRROR_MAX_SINGLE_FILE_BYTES,
  LOCAL_MIRROR_MTIME_HEADER,
  LOCAL_MIRROR_OPS_ROUTE,
  LOCAL_MIRROR_PACK_CACHE_HEADER,
  LOCAL_MIRROR_PACK_REVISION_HEADER,
  LOCAL_MIRROR_PACK_ROUTE,
  LOCAL_MIRROR_SAFETY_VALVE_MAX_BYTES,
  LOCAL_MIRROR_SAFETY_VALVE_MAX_FILES,
  LOCAL_MIRROR_SHA256_HEADER,
  LOCAL_MIRROR_SIZE_HEADER,
  LOCAL_MIRROR_WORKTREE_DELTA_ROUTE,
  LOCAL_MIRROR_WRITABLE_HEADER,
  LOCAL_MIRROR_WS_ROUTE,
  LOCAL_MIRROR_ZSTD_DICT_ENCODING,
  LocalMirrorIfMatch,
  LocalMirrorManifestRequestSchema,
  LocalMirrorOpsRequestSchema,
  LocalMirrorPackEncodingName,
  LocalMirrorPackWaveQuery,
  LocalMirrorWatchClientMessageSchema,
  LocalMirrorWorktreeDeltaRequestSchema,
  type LocalMirrorConflictResponse,
  type LocalMirrorManifestResponse,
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
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { requestUrl } from "../requestUrl.ts";
import * as LocalMirrorFileService from "./LocalMirrorFileService.ts";
import * as LocalMirrorPackCache from "./LocalMirrorPackCache.ts";
import * as LocalMirrorWorktreeDelta from "./LocalMirrorWorktreeDelta.ts";
import * as WorkspaceWatchService from "./WorkspaceWatchService.ts";

const SEND_HIGH_WATER_BYTES = 1024 * 1024;
const MAX_WAVE1_SHARDS = 16;
const textDecoder = new TextDecoder();

const decodeIfMatch = Schema.decodeUnknownOption(LocalMirrorIfMatch);
const decodeManifestRequest = Schema.decodeUnknownOption(LocalMirrorManifestRequestSchema);
const decodeOpsRequest = Schema.decodeUnknownOption(LocalMirrorOpsRequestSchema);
const decodePackEncoding = Schema.decodeUnknownOption(LocalMirrorPackEncodingName);
const decodePackWave = Schema.decodeUnknownOption(LocalMirrorPackWaveQuery);

const decodeWorktreeDeltaRequest = Schema.decodeUnknownOption(
  LocalMirrorWorktreeDeltaRequestSchema,
);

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
      LocalMirrorInvalidDeltaError: (err) =>
        HttpServerResponse.jsonUnsafe(
          { error: "invalid_request", message: err.message },
          { status: 400 },
        ),
      LocalMirrorFileIoError: (err) =>
        HttpServerResponse.jsonUnsafe({ error: "io_error", message: err.message }, { status: 500 }),
      LocalMirrorFenceOperationError: (err) =>
        HttpServerResponse.jsonUnsafe({ error: "io_error", message: err.message }, { status: 500 }),
    }),
  );
}

function mapPackCacheErrorResponse(
  error: LocalMirrorPackCache.LocalMirrorPackCacheError,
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
      LocalMirrorFenceOperationError: (err) =>
        HttpServerResponse.jsonUnsafe({ error: "io_error", message: err.message }, { status: 500 }),
      LocalMirrorPackCacheIoError: (err) =>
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

const buildIdentityAndAccessHeaders =
  /* Per-request response metadata helper inside HTTP route handlers. */
  Effect.fnUntraced(function* (session: { readonly scopes: ReadonlyArray<string> }) {
    const identity = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironmentIdentity);
    const environmentId = Option.isSome(identity) ? yield* identity.value.getEnvironmentId : null;
    const writable = session.scopes.includes(AuthFilesystemWriteScope) ? "1" : "0";

    if (environmentId !== null) {
      return {
        [LOCAL_MIRROR_WRITABLE_HEADER]: writable,
        [LOCAL_MIRROR_ENVIRONMENT_ID_HEADER]: environmentId,
      };
    }

    return {
      [LOCAL_MIRROR_WRITABLE_HEADER]: writable,
    };
  });

const handleGetFile = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;

  const authResult = yield* AuthHttp.authenticateLocalMirrorRequest("readFile").pipe(
    Effect.map((session) => ({ ok: true as const, session })),
    Effect.catch((error) =>
      Effect.succeed({ ok: false as const, response: mapAuthFailureResponse(error) }),
    ),
  );

  if (!authResult.ok) return authResult.response;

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

  const identityHeaders = yield* buildIdentityAndAccessHeaders(authResult.session);
  const fileService = yield* LocalMirrorFileService.LocalMirrorFileService;

  return yield* fileService.readFile(target).pipe(
    Effect.map(({ metadata, body }) => {
      const headers = {
        ...identityHeaders,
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

  const authResult = yield* AuthHttp.authenticateLocalMirrorRequest("writeFile").pipe(
    Effect.map((session) => ({ ok: true as const, session })),
    Effect.catch((error) =>
      Effect.succeed({ ok: false as const, response: mapAuthFailureResponse(error) }),
    ),
  );

  if (!authResult.ok) return authResult.response;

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

  const rawDeltaHeader = request.headers[LOCAL_MIRROR_DELTA_ENCODING_HEADER]?.trim().toLowerCase();
  const rawContentEncoding = request.headers["content-encoding"]?.trim().toLowerCase();

  let deltaEncoding: typeof LOCAL_MIRROR_ZSTD_DICT_ENCODING | undefined;

  if (rawDeltaHeader !== undefined && rawDeltaHeader.length > 0) {
    if (rawDeltaHeader !== LOCAL_MIRROR_ZSTD_DICT_ENCODING) {
      return HttpServerResponse.jsonUnsafe(
        { error: "invalid_request", message: "Unsupported X-Local-Mirror-Delta encoding." },
        { status: 400 },
      );
    }

    deltaEncoding = LOCAL_MIRROR_ZSTD_DICT_ENCODING;
  } else if (rawContentEncoding === LOCAL_MIRROR_ZSTD_DICT_ENCODING) {
    deltaEncoding = LOCAL_MIRROR_ZSTD_DICT_ENCODING;
  }

  const executable = parseExecutableHeader(request.headers[LOCAL_MIRROR_EXECUTABLE_HEADER]);
  const identityHeaders = yield* buildIdentityAndAccessHeaders(authResult.session);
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

  if (deltaEncoding !== undefined) {
    writeInput.deltaEncoding = deltaEncoding;
  }

  const packCache = yield* LocalMirrorPackCache.LocalMirrorPackCache;

  return yield* fileService.writeFile(writeInput).pipe(
    Effect.tap(() =>
      packCache.markDirty({
        workspaceRoot: target.workspaceRoot,
        paths: [target.relativePath],
        kind: "modified",
      }),
    ),
    Effect.map((metadata) =>
      HttpServerResponse.jsonUnsafe(metadata, {
        status: 200,
        headers: {
          ...identityHeaders,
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

          if (msg.supportsZstdDictDelta === true) {
            watchInput.supportsZstdDictDelta = true;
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

const handleDeleteFile = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;

  const authResult = yield* AuthHttp.authenticateLocalMirrorRequest("deleteFile").pipe(
    Effect.map((session) => ({ ok: true as const, session })),
    Effect.catch((error) =>
      Effect.succeed({ ok: false as const, response: mapAuthFailureResponse(error) }),
    ),
  );

  if (!authResult.ok) return authResult.response;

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

  const identityHeaders = yield* buildIdentityAndAccessHeaders(authResult.session);
  const fileService = yield* LocalMirrorFileService.LocalMirrorFileService;
  const packCache = yield* LocalMirrorPackCache.LocalMirrorPackCache;

  return yield* fileService
    .deleteFile({
      workspaceRoot: target.workspaceRoot,
      relativePath: target.relativePath,
      ifMatch: parsedIfMatch.value,
    })
    .pipe(
      Effect.tap(() =>
        packCache.markDirty({
          workspaceRoot: target.workspaceRoot,
          paths: [target.relativePath],
          kind: "deleted",
        }),
      ),
      Effect.map((result) =>
        HttpServerResponse.jsonUnsafe(result, {
          status: 200,
          headers: { ...identityHeaders, "Cache-Control": "no-store" },
        }),
      ),
      Effect.catch((error) => Effect.succeed(mapFileServiceErrorResponse(error))),
    );
});

const handlePostManifest = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;

  const authResult = yield* AuthHttp.authenticateLocalMirrorRequest("manifest").pipe(
    Effect.map((session) => ({ ok: true as const, session })),
    Effect.catch((error) =>
      Effect.succeed({ ok: false as const, response: mapAuthFailureResponse(error) }),
    ),
  );

  if (!authResult.ok) return authResult.response;

  const rawBody = yield* request.json.pipe(Effect.orElseSucceed(() => null));
  const parsed = decodeManifestRequest(rawBody);

  if (Option.isNone(parsed)) {
    return HttpServerResponse.jsonUnsafe(
      { error: "invalid_request", message: "Invalid Local Mirror manifest request body." },
      { status: 400 },
    );
  }

  const identityHeaders = yield* buildIdentityAndAccessHeaders(authResult.session);
  const fileService = yield* LocalMirrorFileService.LocalMirrorFileService;
  const packCache = yield* LocalMirrorPackCache.LocalMirrorPackCache;

  // Fast path: when preflight safety-valve summaryOnly is requested on a clean warm workspace
  // under the safety limits, serve directly from the warm pack metadata without re-walking disk.
  if (
    parsed.value.summaryOnly === true &&
    parsed.value.filterOverrides === undefined &&
    parsed.value.maxBulkFileBytes === undefined
  ) {
    const warmMeta = yield* packCache.getWarmPackMeta(parsed.value.workspaceRoot);
    const maxFiles = parsed.value.safetyValveMaxFiles ?? LOCAL_MIRROR_SAFETY_VALVE_MAX_FILES;
    const maxBytes = parsed.value.safetyValveMaxBytes ?? LOCAL_MIRROR_SAFETY_VALVE_MAX_BYTES;

    if (warmMeta !== null && warmMeta.totalFiles <= maxFiles && warmMeta.totalBytes <= maxBytes) {
      const manifestBody: Types.Mutable<LocalMirrorManifestResponse> = {
        workspaceRoot: parsed.value.workspaceRoot,
        entries: [],
        skippedLargeFiles: warmMeta.skippedLargeFiles,
        totalFiles: warmMeta.totalFiles,
        totalBytes: warmMeta.totalBytes,
        safetyValve: {
          exceeded: false,
          totalFiles: warmMeta.totalFiles,
          totalBytes: warmMeta.totalBytes,
          maxFiles,
          maxBytes,
          topDirectories: [],
        },
      };

      if (warmMeta.skippedSymlinks !== undefined) {
        manifestBody.skippedSymlinks = warmMeta.skippedSymlinks;
      }

      if (warmMeta.appliedFilter !== undefined) {
        manifestBody.appliedFilter = warmMeta.appliedFilter;
      }

      return HttpServerResponse.jsonUnsafe(manifestBody, {
        status: 200,
        headers: {
          ...identityHeaders,
          "Cache-Control": "no-store",
          [LOCAL_MIRROR_PACK_CACHE_HEADER]: "warm",
          "x-t3-local-mirror-wave1-shards": String(
            warmMeta.wave1Shards ?? LOCAL_MIRROR_DEFAULT_WAVE1_SHARDS,
          ),
        },
      });
    }
  }

  return yield* fileService.scanManifest(parsed.value).pipe(
    Effect.map((manifest) =>
      HttpServerResponse.jsonUnsafe(manifest, {
        status: 200,
        headers: { ...identityHeaders, "Cache-Control": "no-store" },
      }),
    ),
    Effect.catch((error) => Effect.succeed(mapFileServiceErrorResponse(error))),
  );
});

const handleGetPack = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;

  const authResult = yield* AuthHttp.authenticateLocalMirrorRequest("pack").pipe(
    Effect.map((session) => ({ ok: true as const, session })),
    Effect.catch((error) =>
      Effect.succeed({ ok: false as const, response: mapAuthFailureResponse(error) }),
    ),
  );

  if (!authResult.ok) return authResult.response;

  const parsedUrl = Option.getOrUndefined(requestUrl(request));
  const workspaceRoot = parsedUrl?.searchParams.get("workspaceRoot")?.trim() ?? "";

  if (workspaceRoot.length === 0) {
    return HttpServerResponse.jsonUnsafe(
      { error: "invalid_request", message: "Missing workspaceRoot query parameter." },
      { status: 400 },
    );
  }

  const rawEncoding = parsedUrl?.searchParams.get("encoding")?.trim().toLowerCase();

  const encodingOption = rawEncoding
    ? decodePackEncoding(rawEncoding)
    : Option.some("zstd" as const);

  if (Option.isNone(encodingOption)) {
    return HttpServerResponse.jsonUnsafe(
      { error: "invalid_request", message: "Unsupported pack encoding (expected zstd or gzip)." },
      { status: 400 },
    );
  }

  const rawWave = parsedUrl?.searchParams.get("wave")?.trim().toLowerCase();
  const waveOption = rawWave ? decodePackWave(rawWave) : Option.some("all" as const);

  if (Option.isNone(waveOption)) {
    return HttpServerResponse.jsonUnsafe(
      { error: "invalid_request", message: "Unsupported pack wave (expected 0, 1, 2, 3, or all)." },
      { status: 400 },
    );
  }

  const rawShards = parsedUrl?.searchParams.get("shards")?.trim();
  let shards = LOCAL_MIRROR_DEFAULT_WAVE1_SHARDS;

  if (rawShards !== undefined && rawShards.length > 0) {
    const parsedShards = /^\d+$/.test(rawShards) ? Number(rawShards) : Number.NaN;

    if (
      !Number.isSafeInteger(parsedShards) ||
      parsedShards < 1 ||
      parsedShards > MAX_WAVE1_SHARDS
    ) {
      return HttpServerResponse.jsonUnsafe(
        { error: "invalid_request", message: "Invalid shards query parameter (expected 1..16)." },
        { status: 400 },
      );
    }

    shards = parsedShards;
  }

  const rawShard = parsedUrl?.searchParams.get("shard")?.trim();
  let shard: number | undefined;

  if (rawShard !== undefined && rawShard.length > 0) {
    const parsedShard = /^\d+$/.test(rawShard) ? Number(rawShard) : Number.NaN;

    if (!Number.isSafeInteger(parsedShard) || parsedShard < 0 || parsedShard >= shards) {
      return HttpServerResponse.jsonUnsafe(
        {
          error: "invalid_request",
          message: `Invalid shard query parameter (expected 0..${shards - 1}).`,
        },
        { status: 400 },
      );
    }

    shard = parsedShard;
  }

  const rawMaxBytes = parsedUrl?.searchParams.get("maxBulkFileBytes")?.trim();

  const parsedMaxBytes =
    rawMaxBytes !== undefined && /^\d+$/.test(rawMaxBytes) ? Number(rawMaxBytes) : undefined;

  const includeGlobs = parsedUrl?.searchParams.getAll("includeGlob") ?? [];
  const excludeGlobs = parsedUrl?.searchParams.getAll("excludeGlob") ?? [];

  const includeWave0 = parsedUrl?.searchParams.get("includeWave0") === "1";

  const packInput: Types.Mutable<LocalMirrorPackCache.LocalMirrorPackStreamInput> = {
    workspaceRoot,
    encoding: encodingOption.value,
    wave: waveOption.value,
    shards,
  };

  if (includeWave0) {
    packInput.includeWave0 = true;
  }

  if (shard !== undefined) {
    packInput.shard = shard;
  }

  if (parsedMaxBytes !== undefined && Number.isSafeInteger(parsedMaxBytes) && parsedMaxBytes > 0) {
    packInput.maxBulkFileBytes = parsedMaxBytes;
  }

  if (includeGlobs.length > 0 || excludeGlobs.length > 0) {
    packInput.filterOverrides = { includeGlobs, excludeGlobs };
  }

  const identityHeaders = yield* buildIdentityAndAccessHeaders(authResult.session);
  const packCache = yield* LocalMirrorPackCache.LocalMirrorPackCache;

  return yield* packCache.streamPack(packInput).pipe(
    Effect.map(({ cacheStatus, revision, stream }) =>
      HttpServerResponse.stream(stream, {
        status: 200,
        headers: {
          ...identityHeaders,
          "Content-Type": "application/octet-stream",
          "Content-Encoding": "identity",
          "Cache-Control": "no-store",
          [LOCAL_MIRROR_PACK_CACHE_HEADER]: cacheStatus,
          [LOCAL_MIRROR_PACK_REVISION_HEADER]: String(revision),
        },
      }),
    ),
    Effect.catch((error) => Effect.succeed(mapPackCacheErrorResponse(error))),
  );
});

const handlePostOps = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;

  const authResult = yield* AuthHttp.authenticateLocalMirrorRequest("applyOps").pipe(
    Effect.map((session) => ({ ok: true as const, session })),
    Effect.catch((error) =>
      Effect.succeed({ ok: false as const, response: mapAuthFailureResponse(error) }),
    ),
  );

  if (!authResult.ok) return authResult.response;

  const rawBody = yield* request.json.pipe(Effect.orElseSucceed(() => null));
  const parsed = decodeOpsRequest(rawBody);

  if (Option.isNone(parsed)) {
    return HttpServerResponse.jsonUnsafe(
      { error: "invalid_request", message: "Invalid Local Mirror op request body." },
      { status: 400 },
    );
  }

  const identityHeaders = yield* buildIdentityAndAccessHeaders(authResult.session);
  const fileService = yield* LocalMirrorFileService.LocalMirrorFileService;
  const packCache = yield* LocalMirrorPackCache.LocalMirrorPackCache;
  const opInput = parsed.value;

  return yield* fileService.applyOp(opInput).pipe(
    Effect.tap(() => {
      if (opInput.op === "rename") {
        return packCache
          .markDirty({
            workspaceRoot: opInput.workspaceRoot,
            paths: [opInput.fromRelativePath],
            kind: "deleted",
          })
          .pipe(
            Effect.andThen(
              packCache.markDirty({
                workspaceRoot: opInput.workspaceRoot,
                paths: [opInput.toRelativePath],
                kind: "modified",
              }),
            ),
          );
      }

      return Effect.void;
    }),
    Effect.map((result) =>
      HttpServerResponse.jsonUnsafe(result, {
        status: 200,
        headers: { ...identityHeaders, "Cache-Control": "no-store" },
      }),
    ),
    Effect.catch((error) => Effect.succeed(mapFileServiceErrorResponse(error))),
  );
});

function mapWorktreeDeltaErrorResponse(
  error: LocalMirrorWorktreeDelta.LocalMirrorWorktreeDeltaError,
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
      LocalMirrorFenceOperationError: (err) =>
        HttpServerResponse.jsonUnsafe({ error: "io_error", message: err.message }, { status: 500 }),
      LocalMirrorWorktreeDeltaInvalidInputError: (err) =>
        HttpServerResponse.jsonUnsafe(
          { error: "invalid_request", message: err.message },
          { status: 400 },
        ),
      LocalMirrorWorktreeDeltaIoError: (err) =>
        HttpServerResponse.jsonUnsafe({ error: "io_error", message: err.message }, { status: 500 }),
    }),
  );
}

const handlePostWorktreeDelta = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;

  const authResult = yield* AuthHttp.authenticateLocalMirrorRequest("worktreeDelta").pipe(
    Effect.map((session) => ({ ok: true as const, session })),
    Effect.catch((error) =>
      Effect.succeed({ ok: false as const, response: mapAuthFailureResponse(error) }),
    ),
  );

  if (!authResult.ok) return authResult.response;

  const rawBody = yield* request.json.pipe(Effect.orElseSucceed(() => null));
  const parsed = decodeWorktreeDeltaRequest(rawBody);

  if (Option.isNone(parsed)) {
    return HttpServerResponse.jsonUnsafe(
      { error: "invalid_request", message: "Invalid Local Mirror worktree-delta request body." },
      { status: 400 },
    );
  }

  const identityHeaders = yield* buildIdentityAndAccessHeaders(authResult.session);
  const worktreeDelta = yield* LocalMirrorWorktreeDelta.LocalMirrorWorktreeDelta;

  return yield* worktreeDelta.computeDeltaStream(parsed.value).pipe(
    Effect.map(({ deltaCount, stream }) =>
      HttpServerResponse.stream(stream, {
        status: 200,
        headers: {
          ...identityHeaders,
          "Content-Type": "application/octet-stream",
          "Content-Encoding": "identity",
          "Cache-Control": "no-store",
          [LOCAL_MIRROR_DELTA_COUNT_HEADER]: String(deltaCount),
        },
      }),
    ),
    Effect.catch((error) => Effect.succeed(mapWorktreeDeltaErrorResponse(error))),
  );
});

export const routeLayer = Layer.mergeAll(
  HttpRouter.add("GET", LOCAL_MIRROR_FILE_ROUTE, handleGetFile),
  HttpRouter.add("PUT", LOCAL_MIRROR_FILE_ROUTE, handlePutFile),
  HttpRouter.add("DELETE", LOCAL_MIRROR_FILE_ROUTE, handleDeleteFile),
  HttpRouter.add("POST", LOCAL_MIRROR_MANIFEST_ROUTE, handlePostManifest),
  HttpRouter.add("GET", LOCAL_MIRROR_PACK_ROUTE, handleGetPack),
  HttpRouter.add("POST", LOCAL_MIRROR_WORKTREE_DELTA_ROUTE, handlePostWorktreeDelta),
  HttpRouter.add("POST", LOCAL_MIRROR_OPS_ROUTE, handlePostOps),
  HttpRouter.add("GET", LOCAL_MIRROR_WS_ROUTE, handleWatchWs),
);
