import type * as NodeNet from "node:net";

import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import { AuthFilesystemWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentScopeRequiredError } from "@t3tools/contracts/environmentConnectHttp";
import type {
  EnvironmentAuthInvalidError,
  EnvironmentInternalError,
} from "@t3tools/contracts/environmentHttp";
import * as C from "@t3tools/contracts/localMirror";
import { clampLocalMirrorBulkFileBytes } from "@t3tools/shared/localMirrorFilter";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as S from "effect/Schema";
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
const decIfMatch = S.decodeUnknownOption(C.LocalMirrorIfMatch);
const decPackEnc = S.decodeUnknownOption(C.LocalMirrorPackEncodingName);
const decPackWave = S.decodeUnknownOption(C.LocalMirrorPackWaveQuery);
const decManifest = S.decodeUnknownOption(S.fromJsonString(C.LocalMirrorManifestRequestSchema));
const decOps = S.decodeUnknownOption(S.fromJsonString(C.LocalMirrorOpsRequestSchema));
const decDelta = S.decodeUnknownOption(S.fromJsonString(C.LocalMirrorWorktreeDeltaRequestSchema));
const decWatch = S.decodeUnknownOption(S.fromJsonString(C.LocalMirrorWatchClientMessageSchema));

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
    const done = () => (stop(), resume(Effect.void));
    conn.on("drain", done).on("close", done);

    return Effect.sync(stop);
  });

const mapAuth = (
  e: EnvironmentAuthInvalidError | EnvironmentScopeRequiredError | EnvironmentInternalError,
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

const mapErr = (e: MirrorErr) => {
  const forbidden = (x: { readonly _tag: string; readonly message: string }) =>
    jsonRes(403, { error: "forbidden", code: x._tag, message: x.message });

  const io500 = (x: { readonly message: string }) =>
    jsonRes(500, { error: "io_error", message: x.message });

  return Match.value(e).pipe(
    Match.tagsExhaustive({
      LocalMirrorWorkspaceUnauthorizedError: forbidden,
      LocalMirrorPathBlockedError: forbidden,
      LocalMirrorFileNotFoundError: (x) => jsonRes(404, { error: "not_found", message: x.message }),
      LocalMirrorConflictError: ({ expectedSha256, remote }) =>
        jsonRes(409, {
          error: "conflict",
          expectedSha256,
          remote,
        } satisfies C.LocalMirrorConflictResponse),
      LocalMirrorPackRevisionMismatchError: ({ expectedRevision, currentRevision, message }) =>
        jsonRes(409, { error: "revision_mismatch", expectedRevision, currentRevision, message }),
      LocalMirrorFileTooLargeError: ({ sizeBytes, maxBytes, message }) =>
        jsonRes(413, { error: "payload_too_large", sizeBytes, maxBytes, message }),
      LocalMirrorPackTooLargeError: ({ totalFiles, totalBytes, maxFiles, maxBytes, message }) =>
        jsonRes(413, {
          error: "payload_too_large",
          totalFiles,
          totalBytes,
          maxFiles,
          maxBytes,
          message,
        }),
      LocalMirrorInvalidDeltaError: (x) => badReq(x.message),
      LocalMirrorWorktreeDeltaInvalidInputError: (x) => badReq(x.message),
      LocalMirrorFenceOperationError: io500,
      LocalMirrorFileIoError: io500,
      LocalMirrorPackCacheIoError: io500,
      LocalMirrorWorktreeDeltaIoError: io500,
    }),
  );
};

const runMirror = <A, R>(
  eff: Effect.Effect<A, MirrorErr, R>,
  onOk: (a: A) => HttpServerResponse.HttpServerResponse,
) =>
  eff.pipe(
    Effect.map(onOk),
    Effect.catch((e) => Effect.succeed(mapErr(e))),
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

type AuthAction = Parameters<typeof AuthHttp.authenticateLocalMirrorRequest>[0];

const withAuth = Effect.fnUntraced(function* <R>(
  action: AuthAction,
  run: (
    req: HttpServerRequest.HttpServerRequest,
    id: Record<string, string>,
    session: Effect.Success<ReturnType<typeof AuthHttp.authenticateLocalMirrorRequest>>,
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
  const writable = auth.s.scopes.includes(AuthFilesystemWriteScope) ? "1" : "0";

  return yield* run(
    req,
    envId
      ? {
          [C.LOCAL_MIRROR_WRITABLE_HEADER]: writable,
          [C.LOCAL_MIRROR_ENVIRONMENT_ID_HEADER]: envId,
        }
      : { [C.LOCAL_MIRROR_WRITABLE_HEADER]: writable },
    auth.s,
  );
});

const withFileTarget = <R>(
  action: AuthAction,
  run: (
    req: HttpServerRequest.HttpServerRequest,
    id: Record<string, string>,
    target: { readonly workspaceRoot: string; readonly relativePath: string },
    svc: FileSvc.LocalMirrorFileService["Service"],
  ) => Effect.Effect<HttpServerResponse.HttpServerResponse, never, R>,
) =>
  withAuth(action, (req, id) =>
    Effect.gen(function* () {
      const sp = Option.getOrUndefined(requestUrl(req))?.searchParams;
      const workspaceRoot = sp?.get("workspaceRoot")?.trim() ?? "";
      const relativePath = sp?.get("relativePath") ?? "";

      return !workspaceRoot || !relativePath
        ? badReq("Missing workspaceRoot or relativePath query parameter.")
        : yield* run(
            req,
            id,
            { workspaceRoot, relativePath },
            yield* FileSvc.LocalMirrorFileService,
          );
    }),
  );

const withIfMatch = <R>(
  action: AuthAction,
  run: (
    req: HttpServerRequest.HttpServerRequest,
    id: Record<string, string>,
    target: {
      readonly workspaceRoot: string;
      readonly relativePath: string;
      readonly ifMatch: C.LocalMirrorIfMatch;
    },
    svc: FileSvc.LocalMirrorFileService["Service"],
  ) => Effect.Effect<HttpServerResponse.HttpServerResponse, never, R>,
) =>
  withFileTarget(action, (req, id, target, svc) => {
    const raw = req.headers["if-match"]?.trim().replace(/^"|"$/g, "");
    const m = raw !== undefined ? decIfMatch(raw) : Option.none();

    return Option.isNone(m)
      ? Effect.succeed(
          badReq("Missing or invalid If-Match header (expected 64-char sha256 hex or NONE)."),
        )
      : run(req, id, { ...target, ifMatch: m.value }, svc);
  });

const jsonPost = <T, R>(
  action: AuthAction,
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

const handleGetFile = withFileTarget("readFile", (_req, id, target, svc) =>
  runMirror(svc.readFile(target), ({ metadata, body }) => {
    const headers = metaHeaders(id, metadata, {
      "Content-Type": "application/octet-stream",
      "Content-Length": String(metadata.sizeBytes),
    });

    return Predicate.isTagged(body, "Bytes")
      ? HttpServerResponse.uint8Array(body.bytes, { status: 200, headers })
      : HttpServerResponse.stream(body.stream, { status: 200, headers });
  }),
);

const handlePutFile = withIfMatch("writeFile", (req, id, target, svc) => {
  const rawDelta = req.headers[C.LOCAL_MIRROR_DELTA_ENCODING_HEADER]?.trim().toLowerCase();
  const rawEnc = req.headers["content-encoding"]?.trim().toLowerCase();

  if (rawDelta && rawDelta !== C.LOCAL_MIRROR_ZSTD_DICT_ENCODING)
    return Effect.succeed(badReq("Unsupported X-Local-Mirror-Delta encoding."));

  const deltaEncoding =
    rawDelta || rawEnc === C.LOCAL_MIRROR_ZSTD_DICT_ENCODING
      ? C.LOCAL_MIRROR_ZSTD_DICT_ENCODING
      : undefined;

  const ex = req.headers[C.LOCAL_MIRROR_EXECUTABLE_HEADER]?.trim().toLowerCase();

  const executable =
    ex === "1" || ex === "true" ? true : ex === "0" || ex === "false" ? false : undefined;

  return runMirror(
    svc.writeFile({
      ...target,
      bodyStream: req.stream,
      ...(executable !== undefined && { executable }),
      ...(deltaEncoding && { deltaEncoding }),
    }),
    (m) => jsonRes(200, m, metaHeaders(id, m)),
  );
}).pipe(
  Effect.provideService(
    HttpIncomingMessage.MaxBodySize,
    ByteSize.bytes(C.LOCAL_MIRROR_MAX_SINGLE_FILE_BYTES),
  ),
);

const handleDeleteFile = withIfMatch("deleteFile", (_req, id, target, svc) =>
  runMirror(svc.deleteFile(target), (r) => jsonRes(200, r, noStore(id))),
);

const streamBin = <E>(
  stream: Stream.Stream<Uint8Array, E>,
  id: Record<string, string>,
  extra: Record<string, string>,
) =>
  HttpServerResponse.stream(stream, {
    status: 200,
    headers: noStore(id, {
      "Content-Type": "application/octet-stream",
      "Content-Encoding": "identity",
      ...extra,
    }),
  });

const handlePostManifest = jsonPost(
  "manifest",
  SMALL_JSON_CAP,
  decManifest,
  "Invalid Local Mirror manifest request body.",
  (body, id) =>
    Effect.flatMap(FileSvc.LocalMirrorFileService, (svc) =>
      runMirror(svc.resolveManifest(body), ({ manifest, warmPackWave1Shards: s }) =>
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
    ),
);

const handlePostOps = jsonPost(
  "applyOps",
  SMALL_JSON_CAP,
  decOps,
  "Invalid Local Mirror op request body.",
  (body, id) =>
    Effect.flatMap(FileSvc.LocalMirrorFileService, (svc) =>
      runMirror(svc.applyOp(body), (r) => jsonRes(200, r, noStore(id))),
    ),
);

const handlePostDelta = jsonPost(
  "worktreeDelta",
  DELTA_JSON_CAP,
  decDelta,
  "Invalid Local Mirror worktree-delta request body.",
  (body, id) =>
    Effect.flatMap(WtDelta.LocalMirrorWorktreeDelta, (svc) =>
      runMirror(svc.computeDeltaStream(body), ({ deltaCount, stream }) =>
        streamBin(stream, id, { [C.LOCAL_MIRROR_DELTA_COUNT_HEADER]: String(deltaCount) }),
      ),
    ),
);

const parseEnumOpt = <T>(
  raw: string | null | undefined,
  dec: (v: string) => Option.Option<T>,
  def: T,
) => (raw?.trim() ? Option.getOrUndefined(dec(raw.trim().toLowerCase())) : def);

const handleGetPack = withAuth("pack", (req, id) =>
  Effect.gen(function* () {
    const sp = Option.getOrUndefined(requestUrl(req))?.searchParams;
    const workspaceRoot = sp?.get("workspaceRoot")?.trim() ?? "";
    const enc = parseEnumOpt(sp?.get("encoding"), decPackEnc, "zstd" as const);
    const wave = parseEnumOpt(sp?.get("wave"), decPackWave, "all" as const);
    const pShards = parseIntOpt(sp?.get("shards"), 1, 16);
    const shards = Predicate.isNumber(pShards) ? pShards : C.LOCAL_MIRROR_DEFAULT_WAVE1_SHARDS;
    const shard = parseIntOpt(sp?.get("shard"), 0, shards - 1);
    const rev = parseIntOpt(sp?.get("revision"), 0, Number.MAX_SAFE_INTEGER);
    const maxBytes = parseIntOpt(sp?.get("maxBulkFileBytes"), 1, Number.MAX_SAFE_INTEGER);

    if (!workspaceRoot) return badReq("Missing workspaceRoot query parameter.");

    if (!enc) return badReq("Unsupported pack encoding (expected zstd or gzip).");

    if (!wave) return badReq("Unsupported pack wave (expected 0, 1, 2, 3, or all).");

    const err =
      pShards === "invalid"
        ? "Invalid shards query parameter (expected 1..16)."
        : shard === "invalid"
          ? `Invalid shard query parameter (expected 0..${shards - 1}).`
          : rev === "invalid"
            ? "Invalid revision query parameter."
            : null;

    if (err) return badReq(err);
    const includeGlobs = sp?.getAll("includeGlob") ?? [];
    const excludeGlobs = sp?.getAll("excludeGlob") ?? [];
    const cache = yield* PackCache.LocalMirrorPackCache;

    return yield* runMirror(
      cache.streamPack({
        workspaceRoot,
        encoding: enc,
        wave,
        shards,
        ...(sp?.get("includeWave0") === "1" && { includeWave0: true }),
        ...(sp?.get("proceed") === "1" && { allowOverSafetyValve: true }),
        ...(Predicate.isNumber(shard) && { shard }),
        ...(Predicate.isNumber(rev) && { expectedRevision: rev }),
        ...(Predicate.isNumber(maxBytes) && {
          maxBulkFileBytes: clampLocalMirrorBulkFileBytes(maxBytes),
        }),
        ...((includeGlobs.length || excludeGlobs.length) && {
          filterOverrides: { includeGlobs, excludeGlobs },
        }),
      }),
      ({ cacheStatus, revision, stream }) =>
        streamBin(stream, id, {
          [C.LOCAL_MIRROR_PACK_CACHE_HEADER]: cacheStatus,
          [C.LOCAL_MIRROR_PACK_REVISION_HEADER]: String(revision),
        }),
    );
  }),
);

const handleWatchWs = Effect.gen(function* () {
  const req = yield* HttpServerRequest.HttpServerRequest;

  if (req.headers.upgrade?.toLowerCase() !== "websocket")
    return HttpServerResponse.text("WebSocket upgrade required", { status: 400 });

  return yield* withAuth("watch", (req, _id, session) =>
    Effect.gen(function* () {
      const watchSvc = yield* WatchSvc.WorkspaceWatchService;
      const conn = NodeHttpServerRequest.toIncomingMessage(req).socket;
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

        return f ? (subs.delete(id), Fiber.interrupt(f)) : Effect.void;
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

            if (m.type === "ping") yield* send({ type: "pong" });
            else if (m.type === "unsubscribe") {
              yield* stop(m.watchId);
              yield* send({ type: "unsubscribed", watchId: m.watchId });
            } else {
              yield* stop(m.watchId);
              subs.set(
                m.watchId,
                yield* Effect.scoped(
                  Effect.gen(function* () {
                    const stream = yield* watchSvc.watch({
                      watchId: m.watchId,
                      workspaceRoot: m.workspaceRoot,
                      ...(m.paths && { paths: m.paths }),
                      ...(m.supportsZstdDictDelta && { supportsZstdDictDelta: true }),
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
          }
        }),
      );

      yield* AuthHttp.runUntilSessionInvalidated(
        session,
        loop.pipe(Effect.ignoreCause),
        writer.write(new Socket.CloseEvent(4401, "Session invalidated")).pipe(Effect.ignoreCause),
      ).pipe(Effect.ignoreCause);

      return HttpServerResponse.empty();
    }).pipe(
      Effect.scoped,
      Effect.orElseSucceed(() => HttpServerResponse.empty({ status: 500 })),
    ),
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
