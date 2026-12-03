// @effect-diagnostics nodeBuiltinImport:off -- Uses NodeNet.Socket type for TCP backpressure on upgraded WS sockets.
import type * as NodeNet from "node:net";

import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import * as C from "@t3tools/contracts";
import { clampLocalMirrorBulkFileBytes } from "@t3tools/shared/localMirrorFilter";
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
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Socket from "effect/socket/Socket";

import * as AuthHttp from "../auth/http.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { requestUrl } from "../requestUrl.ts";
import * as FileSvc from "./LocalMirrorFileService.ts";
import * as PackCache from "./LocalMirrorPackCache.ts";
import * as WtDelta from "./LocalMirrorWorktreeDelta.ts";
import * as WatchSvc from "./WorkspaceWatchService.ts";

const SEND_HW = 1024 * 1024;
const SMALL_JSON_CAP = 1024 * 1024;
const DELTA_JSON_CAP = 16 * 1024 * 1024;
const utf8 = new TextDecoder();

const decIfMatch = Schema.decodeUnknownOption(C.LocalMirrorIfMatch);

const decManifest = Schema.decodeUnknownOption(
  Schema.fromJsonString(C.LocalMirrorManifestRequestSchema),
);

const decOps = Schema.decodeUnknownOption(Schema.fromJsonString(C.LocalMirrorOpsRequestSchema));
const decPackEnc = Schema.decodeUnknownOption(C.LocalMirrorPackEncodingName);
const decPackWave = Schema.decodeUnknownOption(C.LocalMirrorPackWaveQuery);

const decDelta = Schema.decodeUnknownOption(
  Schema.fromJsonString(C.LocalMirrorWorktreeDeltaRequestSchema),
);

const decWatch = Schema.decodeUnknownOption(
  Schema.fromJsonString(C.LocalMirrorWatchClientMessageSchema),
);

const jsonRes = <T>(status: number, body: T, headers?: Record<string, string>) =>
  HttpServerResponse.jsonUnsafe(body, headers ? { status, headers } : { status });

const badReq = (message: string) => jsonRes(400, { error: "invalid_request", message });

const noStore = (id: Record<string, string>, extra?: Record<string, string>) => ({
  ...id,
  "Cache-Control": "no-store",
  ...extra,
});

const drained = (conn: NodeNet.Socket) =>
  Effect.callback<void>((resume) => {
    if (conn.writableLength <= SEND_HW || conn.destroyed) return resume(Effect.void);
    const stop = () => conn.off("drain", done).off("close", done);

    const done = () => {
      stop();
      resume(Effect.void);
    };

    conn.on("drain", done).on("close", done);

    return Effect.sync(stop);
  });

const mapAuth = (
  e: C.EnvironmentAuthInvalidError | C.EnvironmentScopeRequiredError | C.EnvironmentInternalError,
) =>
  Match.value(e).pipe(
    Match.tagsExhaustive({
      EnvironmentAuthInvalidError: (x) => jsonRes(401, { error: "unauthorized", reason: x.reason }),
      EnvironmentScopeRequiredError: (x) =>
        jsonRes(403, { error: "forbidden", requiredPermission: x.requiredPermission }),
      EnvironmentInternalError: () => jsonRes(500, { error: "internal_error" }),
    }),
  );

type MirrorErr =
  | FileSvc.LocalMirrorFileServiceError
  | PackCache.LocalMirrorPackCacheError
  | WtDelta.LocalMirrorWorktreeDeltaError;

const mapErr = (e: MirrorErr) =>
  Match.value(e).pipe(
    Match.tagsExhaustive({
      LocalMirrorWorkspaceUnauthorizedError: (x) =>
        jsonRes(403, { error: "forbidden", code: x._tag, message: x.message }),
      LocalMirrorPathBlockedError: (x) =>
        jsonRes(403, { error: "forbidden", code: x._tag, message: x.message }),
      LocalMirrorFileNotFoundError: (x) => jsonRes(404, { error: "not_found", message: x.message }),
      LocalMirrorConflictError: (x) =>
        jsonRes(409, {
          error: "conflict",
          expectedSha256: x.expectedSha256,
          remote: x.remote,
        } satisfies C.LocalMirrorConflictResponse),
      LocalMirrorPackRevisionMismatchError: (x) =>
        jsonRes(409, {
          error: "revision_mismatch",
          expectedRevision: x.expectedRevision,
          currentRevision: x.currentRevision,
          message: x.message,
        }),
      LocalMirrorFileTooLargeError: (x) =>
        jsonRes(413, {
          error: "payload_too_large",
          sizeBytes: x.sizeBytes,
          maxBytes: x.maxBytes,
          message: x.message,
        }),
      LocalMirrorPackTooLargeError: (x) =>
        jsonRes(413, {
          error: "payload_too_large",
          totalFiles: x.totalFiles,
          totalBytes: x.totalBytes,
          maxFiles: x.maxFiles,
          maxBytes: x.maxBytes,
          message: x.message,
        }),
      LocalMirrorInvalidDeltaError: (x) => badReq(x.message),
      LocalMirrorWorktreeDeltaInvalidInputError: (x) => badReq(x.message),
      LocalMirrorFenceOperationError: (x) =>
        jsonRes(500, { error: "io_error", message: x.message }),
      LocalMirrorFileIoError: (x) => jsonRes(500, { error: "io_error", message: x.message }),
      LocalMirrorPackCacheIoError: (x) => jsonRes(500, { error: "io_error", message: x.message }),
      LocalMirrorWorktreeDeltaIoError: (x) =>
        jsonRes(500, { error: "io_error", message: x.message }),
    }),
  );

const metaHeaders = (
  id: Record<string, string>,
  m: C.LocalMirrorFileMetadata,
  extra?: Record<string, string>,
) =>
  noStore(id, {
    [C.LOCAL_MIRROR_SHA256_HEADER]: m.sha256,
    [C.LOCAL_MIRROR_EXECUTABLE_HEADER]: m.executable ? "1" : "0",
    [C.LOCAL_MIRROR_SIZE_HEADER]: String(m.sizeBytes),
    [C.LOCAL_MIRROR_MTIME_HEADER]: String(m.mtimeMs),
    ...extra,
  });

const readPaths = (req: HttpServerRequest.HttpServerRequest) => {
  const sp = Option.getOrUndefined(requestUrl(req))?.searchParams;
  const workspaceRoot = sp?.get("workspaceRoot")?.trim() ?? "";
  const relativePath = sp?.get("relativePath") ?? "";

  return workspaceRoot && relativePath ? { workspaceRoot, relativePath } : null;
};

const readIfMatch = (req: HttpServerRequest.HttpServerRequest) => {
  const raw = req.headers["if-match"]?.trim().replace(/^"|"$/g, "");

  return raw !== undefined ? decIfMatch(raw) : Option.none();
};

const parseIntOpt = (
  raw: string | null | undefined,
  min: number,
  max: number,
): number | "invalid" | undefined => {
  const t = raw?.trim();

  if (!t) return undefined;
  const n = /^\d+$/.test(t) ? Number(t) : Number.NaN;

  return Number.isSafeInteger(n) && n >= min && n <= max ? n : "invalid";
};

const withAuth = Effect.fnUntraced(function* <R>(
  action: Parameters<typeof AuthHttp.authenticateLocalMirrorRequest>[0],
  run: (
    req: HttpServerRequest.HttpServerRequest,
    id: Record<string, string>,
  ) => Effect.Effect<HttpServerResponse.HttpServerResponse, never, R>,
) {
  const req = yield* HttpServerRequest.HttpServerRequest;

  const auth = yield* AuthHttp.authenticateLocalMirrorRequest(action).pipe(
    Effect.map((s) => ({ ok: true as const, s })),
    Effect.catch((e) => Effect.succeed({ ok: false as const, res: mapAuth(e) })),
  );

  if (!auth.ok) return auth.res;
  const idOpt = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironmentIdentity);
  const envId = Option.isSome(idOpt) ? yield* idOpt.value.getEnvironmentId : null;
  const writable = auth.s.scopes.includes(C.AuthFilesystemWriteScope) ? "1" : "0";

  return yield* run(
    req,
    envId
      ? {
          [C.LOCAL_MIRROR_WRITABLE_HEADER]: writable,
          [C.LOCAL_MIRROR_ENVIRONMENT_ID_HEADER]: envId,
        }
      : { [C.LOCAL_MIRROR_WRITABLE_HEADER]: writable },
  );
});

const jsonPost = <T, R>(
  action: Parameters<typeof AuthHttp.authenticateLocalMirrorRequest>[0],
  maxBytes: number,
  decode: (raw: string) => Option.Option<T>,
  invalidMsg: string,
  run: (
    body: T,
    id: Record<string, string>,
  ) => Effect.Effect<HttpServerResponse.HttpServerResponse, never, R>,
) =>
  withAuth(action, (req, id) =>
    Effect.gen(function* () {
      const tooBig = () =>
        jsonRes(413, {
          error: "payload_too_large",
          maxBytes,
          message: `JSON request body exceeds ${maxBytes} bytes.`,
        });

      if (Number(req.headers["content-length"] ?? "0") > maxBytes) return tooBig();

      const raw = yield* req.text.pipe(
        Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(maxBytes)),
        Effect.map((body) => ({ ok: true as const, body })),
        Effect.catch((e) =>
          Effect.succeed({
            ok: false as const,
            res: /MaxBodySize|exceeds the maximum/.test(`${e.message} ${String(e.cause ?? "")}`)
              ? tooBig()
              : badReq("Invalid JSON request body."),
          }),
        ),
      );

      if (!raw.ok) return raw.res;
      const parsed = decode(raw.body);

      return Option.isNone(parsed) ? badReq(invalidMsg) : yield* run(parsed.value, id);
    }),
  );

const handleGetFile = withAuth("readFile", (req, id) =>
  Effect.gen(function* () {
    const target = readPaths(req);

    if (!target) return badReq("Missing workspaceRoot or relativePath query parameter.");
    const svc = yield* FileSvc.LocalMirrorFileService;

    return yield* svc.readFile(target).pipe(
      Effect.map(({ metadata, body }) => {
        const headers = metaHeaders(id, metadata, {
          "Content-Type": "application/octet-stream",
          "Content-Length": String(metadata.sizeBytes),
        });

        return Predicate.isTagged(body, "Bytes")
          ? HttpServerResponse.uint8Array(body.bytes, { status: 200, headers })
          : HttpServerResponse.stream(body.stream, { status: 200, headers });
      }),
      Effect.catch((e) => Effect.succeed(mapErr(e))),
    );
  }),
);

const handlePutFile = withAuth("writeFile", (req, id) =>
  Effect.gen(function* () {
    const target = readPaths(req);

    if (!target) return badReq("Missing workspaceRoot or relativePath query parameter.");
    const ifMatch = readIfMatch(req);

    if (Option.isNone(ifMatch))
      return badReq("Missing or invalid If-Match header (expected 64-char sha256 hex or NONE).");
    const rawDelta = req.headers[C.LOCAL_MIRROR_DELTA_ENCODING_HEADER]?.trim().toLowerCase();
    const rawEnc = req.headers["content-encoding"]?.trim().toLowerCase();

    if (rawDelta && rawDelta !== C.LOCAL_MIRROR_ZSTD_DICT_ENCODING)
      return badReq("Unsupported X-Local-Mirror-Delta encoding.");

    const deltaEncoding =
      rawDelta || rawEnc === C.LOCAL_MIRROR_ZSTD_DICT_ENCODING
        ? C.LOCAL_MIRROR_ZSTD_DICT_ENCODING
        : undefined;

    const ex = req.headers[C.LOCAL_MIRROR_EXECUTABLE_HEADER]?.trim().toLowerCase();

    const executable =
      ex === "1" || ex === "true" ? true : ex === "0" || ex === "false" ? false : undefined;

    const svc = yield* FileSvc.LocalMirrorFileService;

    return yield* svc
      .writeFile({
        ...target,
        ifMatch: ifMatch.value,
        bodyStream: req.stream,
        ...(executable !== undefined ? { executable } : undefined),
        ...(deltaEncoding ? { deltaEncoding } : undefined),
      })
      .pipe(
        Effect.map((m) => jsonRes(200, m, metaHeaders(id, m))),
        Effect.catch((e) => Effect.succeed(mapErr(e))),
      );
  }),
).pipe(
  Effect.provideService(
    HttpIncomingMessage.MaxBodySize,
    ByteSize.bytes(C.LOCAL_MIRROR_MAX_SINGLE_FILE_BYTES),
  ),
);

const handleDeleteFile = withAuth("deleteFile", (req, id) =>
  Effect.gen(function* () {
    const target = readPaths(req);

    if (!target) return badReq("Missing workspaceRoot or relativePath query parameter.");
    const ifMatch = readIfMatch(req);

    if (Option.isNone(ifMatch))
      return badReq("Missing or invalid If-Match header (expected 64-char sha256 hex or NONE).");
    const svc = yield* FileSvc.LocalMirrorFileService;

    return yield* svc.deleteFile({ ...target, ifMatch: ifMatch.value }).pipe(
      Effect.map((r) => jsonRes(200, r, noStore(id))),
      Effect.catch((e) => Effect.succeed(mapErr(e))),
    );
  }),
);

const handlePostManifest = jsonPost(
  "manifest",
  SMALL_JSON_CAP,
  decManifest,
  "Invalid Local Mirror manifest request body.",
  (body, id) =>
    Effect.flatMap(FileSvc.LocalMirrorFileService, (svc) =>
      svc.resolveManifest(body).pipe(
        Effect.map(({ manifest, warmPackWave1Shards: s }) =>
          jsonRes(
            200,
            manifest,
            noStore(
              id,
              s !== undefined
                ? {
                    [C.LOCAL_MIRROR_PACK_CACHE_HEADER]: "warm",
                    "x-t3-local-mirror-wave1-shards": String(s),
                  }
                : undefined,
            ),
          ),
        ),
        Effect.catch((e) => Effect.succeed(mapErr(e))),
      ),
    ),
);

const handlePostOps = jsonPost(
  "applyOps",
  SMALL_JSON_CAP,
  decOps,
  "Invalid Local Mirror op request body.",
  (body, id) =>
    Effect.flatMap(FileSvc.LocalMirrorFileService, (svc) =>
      svc.applyOp(body).pipe(
        Effect.map((r) => jsonRes(200, r, noStore(id))),
        Effect.catch((e) => Effect.succeed(mapErr(e))),
      ),
    ),
);

const handlePostDelta = jsonPost(
  "worktreeDelta",
  DELTA_JSON_CAP,
  decDelta,
  "Invalid Local Mirror worktree-delta request body.",
  (body, id) =>
    Effect.flatMap(WtDelta.LocalMirrorWorktreeDelta, (svc) =>
      svc.computeDeltaStream(body).pipe(
        Effect.map(({ deltaCount, stream }) =>
          HttpServerResponse.stream(stream, {
            status: 200,
            headers: noStore(id, {
              "Content-Type": "application/octet-stream",
              "Content-Encoding": "identity",
              [C.LOCAL_MIRROR_DELTA_COUNT_HEADER]: String(deltaCount),
            }),
          }),
        ),
        Effect.catch((e) => Effect.succeed(mapErr(e))),
      ),
    ),
);

const handleGetPack = withAuth("pack", (req, id) =>
  Effect.gen(function* () {
    const sp = Option.getOrUndefined(requestUrl(req))?.searchParams;
    const workspaceRoot = sp?.get("workspaceRoot")?.trim() ?? "";

    if (!workspaceRoot) return badReq("Missing workspaceRoot query parameter.");

    const encOpt = sp?.get("encoding")?.trim()
      ? decPackEnc(sp.get("encoding")!.trim().toLowerCase())
      : Option.some("zstd" as const);

    if (Option.isNone(encOpt)) return badReq("Unsupported pack encoding (expected zstd or gzip).");

    const waveOpt = sp?.get("wave")?.trim()
      ? decPackWave(sp.get("wave")!.trim().toLowerCase())
      : Option.some("all" as const);

    if (Option.isNone(waveOpt))
      return badReq("Unsupported pack wave (expected 0, 1, 2, 3, or all).");
    const pShards = parseIntOpt(sp?.get("shards"), 1, 16);

    if (pShards === "invalid") return badReq("Invalid shards query parameter (expected 1..16).");
    const shards = pShards ?? C.LOCAL_MIRROR_DEFAULT_WAVE1_SHARDS;
    const shard = parseIntOpt(sp?.get("shard"), 0, shards - 1);

    if (shard === "invalid")
      return badReq(`Invalid shard query parameter (expected 0..${shards - 1}).`);
    const rev = parseIntOpt(sp?.get("revision"), 0, Number.MAX_SAFE_INTEGER);

    if (rev === "invalid") return badReq("Invalid revision query parameter.");
    const maxBytes = parseIntOpt(sp?.get("maxBulkFileBytes"), 1, Number.MAX_SAFE_INTEGER);
    const includeGlobs = sp?.getAll("includeGlob") ?? [];
    const excludeGlobs = sp?.getAll("excludeGlob") ?? [];
    const cache = yield* PackCache.LocalMirrorPackCache;

    return yield* cache
      .streamPack({
        workspaceRoot,
        encoding: encOpt.value,
        wave: waveOpt.value,
        shards,
        ...(sp?.get("includeWave0") === "1" ? { includeWave0: true } : undefined),
        ...(sp?.get("proceed") === "1" ? { allowOverSafetyValve: true } : undefined),
        ...(shard !== undefined ? { shard } : undefined),
        ...(rev !== undefined ? { expectedRevision: rev } : undefined),
        ...(Predicate.isNumber(maxBytes)
          ? { maxBulkFileBytes: clampLocalMirrorBulkFileBytes(maxBytes) }
          : undefined),
        ...(includeGlobs.length || excludeGlobs.length
          ? { filterOverrides: { includeGlobs, excludeGlobs } }
          : undefined),
      })
      .pipe(
        Effect.map(({ cacheStatus, revision, stream }) =>
          HttpServerResponse.stream(stream, {
            status: 200,
            headers: noStore(id, {
              "Content-Type": "application/octet-stream",
              "Content-Encoding": "identity",
              [C.LOCAL_MIRROR_PACK_CACHE_HEADER]: cacheStatus,
              [C.LOCAL_MIRROR_PACK_REVISION_HEADER]: String(revision),
            }),
          }),
        ),
        Effect.catch((e) => Effect.succeed(mapErr(e))),
      );
  }),
);

const handleWatchWs = Effect.gen(function* () {
  const req = yield* HttpServerRequest.HttpServerRequest;

  if (req.headers.upgrade?.toLowerCase() !== "websocket")
    return HttpServerResponse.text("WebSocket upgrade required", { status: 400 });

  const auth = yield* AuthHttp.authenticateLocalMirrorRequest("watch").pipe(
    Effect.map((s) => ({ ok: true as const, s })),
    Effect.catch((e) => Effect.succeed({ ok: false as const, res: mapAuth(e) })),
  );

  if (!auth.ok) return auth.res;
  const watchSvc = yield* WatchSvc.WorkspaceWatchService;
  const conn = NodeHttpServerRequest.toIncomingMessage(req).socket;

  return yield* Effect.gen(function* () {
    const client = yield* req.upgrade;
    const reader = yield* client.reader;
    const writer = yield* client.writer;
    const lock = Semaphore.makeUnsafe(1);
    const subs = new Map<string, Fiber.Fiber<void, never>>();

    const send = (m: C.LocalMirrorWatchServerMessage) =>
      lock.withPermits(1)(
        writer.write(JSON.stringify(m)).pipe(Effect.andThen(drained(conn)), Effect.ignoreCause),
      );

    const stop = (id: string) => {
      const f = subs.get(id);

      if (!f) return Effect.void;
      subs.delete(id);

      return Fiber.interrupt(f);
    };

    yield* Effect.addFinalizer(() =>
      Effect.forEach([...subs.values()], Fiber.interrupt, { discard: true }),
    );

    const loop = Effect.forever(
      Effect.gen(function* () {
        for (const chunk of yield* reader.pull) {
          const dec = decWatch(Predicate.isString(chunk) ? chunk : utf8.decode(chunk));

          if (Option.isNone(dec)) {
            yield* send({
              type: "error",
              code: "invalid_message",
              message: "Invalid Local Mirror watch protocol message.",
            });
            continue;
          }

          const m = dec.value;

          if (m.type === "ping") {
            yield* send({ type: "pong" });
            continue;
          }

          if (m.type === "unsubscribe") {
            yield* stop(m.watchId);
            yield* send({ type: "unsubscribed", watchId: m.watchId });
            continue;
          }

          yield* stop(m.watchId);
          subs.set(
            m.watchId,
            yield* Effect.scoped(
              Effect.gen(function* () {
                const stream = yield* watchSvc.watch({
                  watchId: m.watchId,
                  workspaceRoot: m.workspaceRoot,
                  ...(m.paths ? { paths: m.paths } : undefined),
                  ...(m.supportsZstdDictDelta ? { supportsZstdDictDelta: true } : undefined),
                });

                yield* send({ type: "subscribed", watchId: m.watchId });
                yield* Stream.runForEach(stream, send);
              }),
            ).pipe(
              Effect.catch((e) =>
                send({ type: "error", watchId: m.watchId, code: e._tag, message: e.message }),
              ),
              Effect.forkScoped,
            ),
          );
        }
      }),
    );

    yield* AuthHttp.runUntilSessionInvalidated(
      auth.s,
      loop.pipe(Effect.ignoreCause),
      writer.write(new Socket.CloseEvent(4401, "Session invalidated")).pipe(Effect.ignoreCause),
    ).pipe(Effect.ignoreCause);

    return HttpServerResponse.empty();
  }).pipe(
    Effect.scoped,
    Effect.orElseSucceed(() => HttpServerResponse.empty({ status: 500 })),
  );
});

export const routeLayer = Layer.mergeAll(
  HttpRouter.add("GET", C.LOCAL_MIRROR_FILE_ROUTE, handleGetFile),
  HttpRouter.add("PUT", C.LOCAL_MIRROR_FILE_ROUTE, handlePutFile),
  HttpRouter.add("DELETE", C.LOCAL_MIRROR_FILE_ROUTE, handleDeleteFile),
  HttpRouter.add("POST", C.LOCAL_MIRROR_MANIFEST_ROUTE, handlePostManifest),
  HttpRouter.add("GET", C.LOCAL_MIRROR_PACK_ROUTE, handleGetPack),
  HttpRouter.add("POST", C.LOCAL_MIRROR_WORKTREE_DELTA_ROUTE, handlePostDelta),
  HttpRouter.add("POST", C.LOCAL_MIRROR_OPS_ROUTE, handlePostOps),
  HttpRouter.add("GET", C.LOCAL_MIRROR_WS_ROUTE, handleWatchWs),
);
