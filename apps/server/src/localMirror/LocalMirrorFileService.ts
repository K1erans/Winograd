// oxlint-disable effecttsgo/node-builtin-import -- Needs O_NOFOLLOW/O_NONBLOCK file handles, streaming SHA-256, chmod, and atomic rename.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";

import * as C from "@t3tools/contracts/localMirror";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DictDelta from "@t3tools/shared/localMirrorDictDelta";
import * as Filter from "@t3tools/shared/localMirrorFilter";
import * as FsT from "@t3tools/shared/localMirrorFsTranslation";
import * as LmPath from "@t3tools/shared/localMirrorPath";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as S from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as KnownWorkspaces from "../workspace/KnownWorkspaces.ts";
import * as PackCache from "./LocalMirrorPackCache.ts";
import * as FilterResolver from "./LocalMirrorProjectFilterResolver.ts";
import * as Fence from "./LocalMirrorWorkspaceFence.ts";
import * as Scan from "./LocalMirrorWorkspaceScanner.ts";

const READ_CHUNK = 64 * 1024;
const INLINE_MAX = 1024 * 1024;
const RW_PERMITS = 1024;
const MAX_DELTA_PUTS = 4;
const HASH_CONC = 16;
const Str = S.String;
const Num = S.Number;

export class LocalMirrorFileTooLargeError extends S.TaggedError<LocalMirrorFileTooLargeError>()(
  "LocalMirrorFileTooLargeError",
  { workspaceRoot: Str, relativePath: Str, sizeBytes: Num, maxBytes: Num },
) {
  override get message() {
    return `Local Mirror file '${this.relativePath}' (${this.sizeBytes} bytes) exceeds limit of ${this.maxBytes} bytes.`;
  }
}

export class LocalMirrorConflictError extends S.TaggedError<LocalMirrorConflictError>()(
  "LocalMirrorConflictError",
  {
    workspaceRoot: Str,
    relativePath: Str,
    expectedSha256: C.LocalMirrorIfMatch,
    remote: S.NullOr(C.LocalMirrorFileMetadataSchema),
  },
) {
  override get message() {
    return `Local Mirror CAS conflict for '${this.relativePath}'.`;
  }
}

export class LocalMirrorFileIoError extends S.TaggedError<LocalMirrorFileIoError>()(
  "LocalMirrorFileIoError",
  {
    workspaceRoot: Str,
    relativePath: Str,
    operation: S.Literals([
      "mkdir",
      "rmdir",
      "readdir",
      "open",
      "read",
      "write",
      "stat",
      "chmod",
      "rename",
      "symlink",
      "unlink",
      "stream",
    ]),
    cause: S.Defect(),
  },
) {
  override get message() {
    return `Local Mirror file '${this.operation}' failed for '${this.relativePath}'.`;
  }
}

export class LocalMirrorInvalidDeltaError extends S.TaggedError<LocalMirrorInvalidDeltaError>()(
  "LocalMirrorInvalidDeltaError",
  { workspaceRoot: Str, relativePath: Str, reason: Str, cause: S.optional(S.Defect()) },
) {
  override get message() {
    return `Invalid Local Mirror delta for '${this.relativePath}': ${this.reason}.`;
  }
}

export type LocalMirrorFileServiceError =
  | Fence.LocalMirrorFenceError
  | LocalMirrorFileTooLargeError
  | LocalMirrorConflictError
  | LocalMirrorInvalidDeltaError
  | LocalMirrorFileIoError;

export type LocalMirrorReadBody = Data.TaggedEnum<{
  Bytes: { readonly bytes: Uint8Array };
  Stream: { readonly stream: Stream.Stream<Uint8Array, LocalMirrorFileIoError> };
}>;

const LocalMirrorReadBody = Data.taggedEnum<LocalMirrorReadBody>();

export interface LocalMirrorReadFileResult {
  readonly metadata: C.LocalMirrorFileMetadata;
  readonly body: LocalMirrorReadBody;
}

export interface LocalMirrorFileServiceOptions {
  readonly maxSingleFileBytes?: number;
}

export interface LocalMirrorManifestScanInput {
  readonly workspaceRoot: string;
  readonly maxBulkFileBytes?: number;
  readonly summaryOnly?: boolean;
  readonly filterOverrides?: C.LocalMirrorFilterOverrides;
  readonly safetyValveMaxFiles?: number;
  readonly safetyValveMaxBytes?: number;
}

export interface LocalMirrorResolvedManifest {
  readonly manifest: C.LocalMirrorManifestResponse;
  readonly warmPackWave1Shards?: number;
}

export class LocalMirrorFileService extends Context.Service<
  LocalMirrorFileService,
  {
    readonly readFile: (input: {
      readonly workspaceRoot: string;
      readonly relativePath: string;
    }) => Effect.Effect<LocalMirrorReadFileResult, LocalMirrorFileServiceError>;
    readonly writeFile: <E>(input: {
      readonly workspaceRoot: string;
      readonly relativePath: string;
      readonly ifMatch: C.LocalMirrorIfMatch;
      readonly executable?: boolean;
      readonly deltaEncoding?: typeof C.LOCAL_MIRROR_ZSTD_DICT_ENCODING;
      readonly bodyStream: Stream.Stream<Uint8Array, E>;
    }) => Effect.Effect<C.LocalMirrorFileMetadata, LocalMirrorFileServiceError>;
    readonly deleteFile: (input: {
      readonly workspaceRoot: string;
      readonly relativePath: string;
      readonly ifMatch: C.LocalMirrorIfMatch;
    }) => Effect.Effect<C.LocalMirrorDeleteFileResponse, LocalMirrorFileServiceError>;
    readonly applyOp: (
      input: C.LocalMirrorOpsRequest,
    ) => Effect.Effect<C.LocalMirrorOpsResponse, LocalMirrorFileServiceError>;
    readonly scanManifest: (
      input: LocalMirrorManifestScanInput,
    ) => Effect.Effect<C.LocalMirrorManifestResponse, LocalMirrorFileServiceError>;
    readonly resolveManifest: (
      input: LocalMirrorManifestScanInput,
    ) => Effect.Effect<LocalMirrorResolvedManifest, LocalMirrorFileServiceError>;
  }
>()("wino/localMirror/LocalMirrorFileService") {}

type Svc = LocalMirrorFileService["Service"];

const blocked = (w: string, r: string, reason: Fence.LocalMirrorPathBlockedReason) =>
  new Fence.LocalMirrorPathBlockedError({ workspaceRoot: w, relativePath: r, reason });

const notFound = (w: string, r: string) =>
  new Fence.LocalMirrorFileNotFoundError({ workspaceRoot: w, relativePath: r });

const conflict = (
  w: string,
  r: string,
  expectedSha256: C.LocalMirrorIfMatch,
  remote: C.LocalMirrorFileMetadata | null,
) => new LocalMirrorConflictError({ workspaceRoot: w, relativePath: r, expectedSha256, remote });

const tooLarge = (w: string, r: string, sizeBytes: number, maxBytes: number) =>
  new LocalMirrorFileTooLargeError({ workspaceRoot: w, relativePath: r, sizeBytes, maxBytes });

const ioErr = (w: string, r: string, op: LocalMirrorFileIoError["operation"]) => (cause: unknown) =>
  new LocalMirrorFileIoError({ workspaceRoot: w, relativePath: r, operation: op, cause });

const io = <A>(
  w: string,
  r: string,
  op: LocalMirrorFileIoError["operation"],
  fn: () => Promise<A>,
) => Effect.tryPromise({ try: fn, catch: ioErr(w, r, op) });

const meta = (
  relativePath: string,
  sha256: string,
  sizeBytes: number,
  mtimeMs: number,
  executable: boolean,
): C.LocalMirrorFileMetadata => ({ relativePath, sha256, sizeBytes, mtimeMs, executable });

const STAGE_OPEN_FLAGS =
  NodeFS.constants.O_WRONLY |
  NodeFS.constants.O_CREAT |
  NodeFS.constants.O_EXCL |
  (NodeFS.constants.O_NOFOLLOW ?? 0);

const SYMLINK_REASON_MAP = {
  vcs_metadata: "vcs_metadata",
  invalid_target: "invalid_path",
  absolute_target: "symlink_escape",
  escapes_root: "symlink_escape",
} as const;

function makeLockPool(max: number) {
  const pool = new Map<string, { readonly sem: Semaphore.Semaphore; n: number }>();

  return <A, E, R>(key: string, permits: number, eff: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        const e =
          pool.get(key) ?? pool.set(key, { sem: Semaphore.makeUnsafe(max), n: 0 }).get(key)!;

        e.n++;

        return e;
      }),
      (e) => e.sem.withPermits(permits)(eff),
      (e) => Effect.sync(() => void (--e.n <= 0 && pool.get(key) === e && pool.delete(key))),
    );
}

const make = Effect.fnUntraced(function* (options?: LocalMirrorFileServiceOptions) {
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const config = yield* ServerConfig.ServerConfig;
  const fence = yield* Fence.LocalMirrorWorkspaceFence;
  const filterRes = yield* Effect.serviceOption(FilterResolver.LocalMirrorProjectFilterResolver);
  const packCache = yield* Effect.serviceOption(PackCache.LocalMirrorPackCache);
  const random = yield* SecureRandom.SecureRandom;
  const maxSingle = options?.maxSingleFileBytes ?? C.LOCAL_MIRROR_MAX_SINGLE_FILE_BYTES;
  const stagingDir = path.join(config.baseDir, "caches", "local-mirror-stage");

  // Workspace RW lock serializes structural ops against PUT/DELETE to prevent TOCTOU (Audit 1 H2).
  const wsLock = makeLockPool(RW_PERMITS);
  const pathLock = makeLockPool(1);
  const deltaSem = Semaphore.makeUnsafe(MAX_DELTA_PUTS);

  const resolve = (w: string, r: string, mode: Fence.LocalMirrorResolveMode) =>
    fence.resolvePath({ workspaceRoot: w, relativePath: r, mode });

  const markDirty = (
    w: string,
    paths: readonly string[],
    kind: "modified" | "deleted",
    isDirectory = false,
  ) =>
    Option.isSome(packCache)
      ? packCache.value.markDirty({ workspaceRoot: w, paths, kind, isDirectory })
      : Effect.void;

  const inspect = (w: string, r: string, readBytes = false) =>
    fence.openFile({ workspaceRoot: w, relativePath: r, mode: "read" }).pipe(
      Effect.flatMap((o) =>
        Effect.gen(function* () {
          if (readBytes && o.stat.size > maxSingle)
            return yield* tooLarge(w, r, o.stat.size, maxSingle);

          const bytes = readBytes
            ? yield* io(w, r, "read", () => Scan.readHandleAllBytes(o.handle, o.stat.size))
            : null;

          const sha256 = bytes
            ? Scan.sha256Hex(bytes)
            : yield* io(w, r, "read", () => Scan.hashFileHandle(o.handle));

          return {
            bytes,
            metadata: meta(
              r,
              sha256,
              bytes?.byteLength ?? o.stat.size,
              o.stat.mtimeMs,
              FsT.hasExecutableBit(o.stat.mode),
            ),
          };
        }),
      ),
      Effect.scoped,
      Effect.catchTags({ LocalMirrorFileNotFoundError: () => Effect.succeed(null) }),
    );

  const commitStaged = Effect.fnUntraced(function* (
    w: string,
    r: string,
    stagePath: string,
    tok: string,
    sha256: string,
    sizeBytes: number,
    exec: boolean,
  ) {
    const res = yield* resolve(w, r, "write");
    yield* io(w, r, "mkdir", () => NodeFSP.mkdir(path.dirname(res.realPath), { recursive: true }));
    const re = yield* resolve(w, r, "write");

    if (platform !== "win32")
      yield* io(w, r, "chmod", () => NodeFSP.chmod(stagePath, FsT.modeForExecutableBit(exec)));
    yield* io(w, r, "rename", async () => {
      try {
        await FsT.renameWithRetry(stagePath, re.realPath, { platform });
      } catch (err) {
        if (LmPath.errnoCode(err) !== "EXDEV") throw err;
        const local = path.join(path.dirname(re.realPath), `.wino-stage-${tok}`);

        try {
          await NodeFSP.copyFile(stagePath, local, NodeFS.constants.COPYFILE_EXCL);

          if (platform !== "win32") await NodeFSP.chmod(local, FsT.modeForExecutableBit(exec));
          await FsT.renameWithRetry(local, re.realPath, { platform });
        } catch (inner) {
          await NodeFSP.unlink(local).catch(() => undefined);
          throw inner;
        } finally {
          await NodeFSP.unlink(stagePath).catch(() => undefined);
        }
      }
    });
    const st = yield* io(w, r, "stat", () => NodeFSP.lstat(re.realPath));
    yield* markDirty(w, [r], "modified");

    return meta(
      r,
      sha256,
      sizeBytes,
      st.mtimeMs,
      platform === "win32" ? exec : FsT.hasExecutableBit(st.mode),
    );
  });

  const readFile: Svc["readFile"] = Effect.fn("LocalMirrorFileService.readFile")(function* ({
    workspaceRoot: w,
    relativePath: r,
  }) {
    const res = yield* resolve(w, r, "read");

    if (res.isSymlink) return yield* blocked(w, r, "symlink_not_allowed");

    const h = yield* Effect.tryPromise({
      try: () => NodeFSP.open(res.realPath, Fence.NOFOLLOW_READ_FLAGS),
      catch: (c): LocalMirrorFileServiceError =>
        Fence.mapOpenNoFollowCode(w, r, LmPath.errnoCode(c)) ?? ioErr(w, r, "open")(c),
    });

    const close = Effect.promise(() => h.close().catch(() => undefined));
    const st = yield* io(w, r, "stat", () => h.stat()).pipe(Effect.onError(() => close));

    if (!st.isFile() || st.size > maxSingle) {
      yield* close;

      return yield* !st.isFile()
        ? blocked(w, r, "not_regular_file")
        : tooLarge(w, r, st.size, maxSingle);
    }

    const exec = FsT.hasExecutableBit(st.mode);

    if (st.size <= INLINE_MAX) {
      const bytes = yield* io(w, r, "read", () => Scan.readHandleAllBytes(h, st.size)).pipe(
        Effect.ensuring(close),
      );

      return {
        metadata: meta(r, Scan.sha256Hex(bytes), bytes.byteLength, st.mtimeMs, exec),
        body: LocalMirrorReadBody.Bytes({ bytes }),
      };
    }

    const sha256 = yield* io(w, r, "read", () => Scan.hashFileHandle(h)).pipe(
      Effect.onError(() => close),
    );

    const stream = Stream.unfold(0, (pos) =>
      io(w, r, "read", async () => {
        const b = Buffer.allocUnsafe(READ_CHUNK);
        const { bytesRead } = await h.read(b, 0, b.length, pos);

        return bytesRead === 0
          ? undefined
          : ([new Uint8Array(b.subarray(0, bytesRead)), pos + bytesRead] as const);
      }),
    ).pipe(Stream.ensuring(close));

    return {
      metadata: meta(r, sha256, st.size, st.mtimeMs, exec),
      body: LocalMirrorReadBody.Stream({ stream }),
    };
  });

  const writeFile: Svc["writeFile"] = Effect.fn("LocalMirrorFileService.writeFile")(function* ({
    workspaceRoot: w,
    relativePath: r,
    ifMatch,
    executable,
    deltaEncoding,
    bodyStream,
  }) {
    const isDelta = deltaEncoding === C.LOCAL_MIRROR_ZSTD_DICT_ENCODING;

    if (isDelta && ifMatch === C.LOCAL_MIRROR_IF_MATCH_NONE)
      return yield* new LocalMirrorInvalidDeltaError({
        workspaceRoot: w,
        relativePath: r,
        reason: "zstd-dict delta requires a sha256 If-Match ancestor",
      });
    const initRes = yield* resolve(w, r, "write");
    yield* io(w, r, "mkdir", () => NodeFSP.mkdir(stagingDir, { recursive: true, mode: 0o700 }));
    const tok = yield* random.uuidV4();
    const stagePath = path.join(stagingDir, `.wino-stage-${tok}`);
    const cleanup = Effect.promise(() => NodeFSP.unlink(stagePath).catch(() => undefined));
    const stream = bodyStream.pipe(Stream.mapError(ioErr(w, r, "stream")));

    const commit = (deltaBuf: Buffer | null, full: { sha: string; total: number } | null) =>
      wsLock(
        initRes.realWorkspaceRoot,
        1,
        resolve(w, r, "write").pipe(
          Effect.flatMap((l) =>
            pathLock(
              l.realPath,
              1,
              Effect.gen(function* () {
                const ex = yield* inspect(w, r, deltaBuf !== null);
                const cur = ex?.metadata ?? null;

                if (
                  deltaBuf
                    ? !ex?.bytes || cur?.sha256 !== ifMatch
                    : cur
                      ? cur.sha256 !== ifMatch
                      : ifMatch !== C.LOCAL_MIRROR_IF_MATCH_NONE
                )
                  return yield* conflict(w, r, ifMatch, cur);

                let out = full;

                if (deltaBuf) {
                  const dec = yield* Effect.tryPromise({
                    try: () =>
                      DictDelta.decompressZstdWithDictionary(deltaBuf, ex!.bytes!, {
                        maxOutputLength: maxSingle,
                      }),
                    catch: (cause): LocalMirrorFileServiceError =>
                      LmPath.errnoCode(cause) === "ERR_BUFFER_TOO_LARGE"
                        ? tooLarge(w, r, maxSingle + 1, maxSingle)
                        : new LocalMirrorInvalidDeltaError({
                            workspaceRoot: w,
                            relativePath: r,
                            reason: "failed to decode zstd-dict delta against base file",
                            cause,
                          }),
                  });

                  yield* io(w, r, "write", () =>
                    NodeFSP.writeFile(stagePath, dec, { mode: 0o600 }),
                  );
                  out = { sha: Scan.sha256Hex(dec), total: dec.byteLength };
                }

                return yield* commitStaged(
                  w,
                  r,
                  stagePath,
                  tok,
                  out!.sha,
                  out!.total,
                  executable ?? cur?.executable ?? false,
                );
              }),
            ),
          ),
        ),
      );

    const run = isDelta
      ? deltaSem.withPermits(1)(
          Effect.gen(function* () {
            const chunks: Buffer[] = [];
            let len = 0;
            yield* Stream.runForEach(stream, (c) =>
              (len += c.byteLength) > maxSingle
                ? Effect.fail(tooLarge(w, r, len, maxSingle))
                : Effect.sync(
                    () => void chunks.push(Buffer.from(c.buffer, c.byteOffset, c.byteLength)),
                  ),
            );

            return yield* commit(Buffer.concat(chunks), null);
          }),
        )
      : Effect.gen(function* () {
          const hash = NodeCrypto.createHash("sha256");
          let total = 0;

          const h = yield* Effect.acquireRelease(
            io(w, r, "open", () => NodeFSP.open(stagePath, STAGE_OPEN_FLAGS, 0o600)),
            (f) => Effect.promise(() => f.close().catch(() => undefined)),
          );

          yield* Stream.runForEach(stream, (c) =>
            Effect.gen(function* () {
              if ((total += c.byteLength) > maxSingle)
                return yield* tooLarge(w, r, total, maxSingle);
              hash.update(c);
              yield* io(w, r, "write", () => h.write(c));
            }),
          );
          yield* Effect.promise(() => h.close().catch(() => undefined));

          return yield* commit(null, { sha: hash.digest("hex"), total });
        }).pipe(Effect.scoped);

    return yield* run.pipe(Effect.ensuring(cleanup));
  });

  const deleteFile: Svc["deleteFile"] = Effect.fn("LocalMirrorFileService.deleteFile")(function* ({
    workspaceRoot: w,
    relativePath: r,
    ifMatch,
  }) {
    const auth = yield* fence.authorizeWorkspaceRoot(w);

    return yield* wsLock(
      auth.realWorkspaceRoot,
      1,
      Effect.gen(function* () {
        const res = yield* resolve(
          w,
          r,
          ifMatch === C.LOCAL_MIRROR_IF_MATCH_NONE ? "stat" : "write",
        );

        // Lock realPath for regular files (matches PUT/rename); absolutePath only when unlinking a symlink itself (M1).
        return yield* pathLock(
          res.isSymlink ? res.absolutePath : res.realPath,
          1,
          Effect.gen(function* () {
            const unlink = (t: string) =>
              Effect.tryPromise({
                try: () => NodeFSP.unlink(t),
                catch: (c): LocalMirrorFileServiceError =>
                  LmPath.errnoCode(c) === "ENOENT" ? notFound(w, r) : ioErr(w, r, "unlink")(c),
              });

            if (res.isSymlink) {
              if (ifMatch !== C.LOCAL_MIRROR_IF_MATCH_NONE)
                return yield* blocked(w, r, "symlink_not_allowed");
              yield* unlink(res.absolutePath);
            } else {
              const cur = (yield* inspect(w, r))?.metadata ?? null;

              if (!cur) return yield* notFound(w, r);

              if (cur.sha256 !== ifMatch) return yield* conflict(w, r, ifMatch, cur);
              yield* unlink((yield* resolve(w, r, "write")).realPath);
            }

            yield* markDirty(w, [r], "deleted");

            return { deleted: true, relativePath: r } satisfies C.LocalMirrorDeleteFileResponse;
          }),
        );
      }),
    );
  });

  const execSymlink = Effect.fnUntraced(function* (
    w: string,
    realRoot: string,
    r: string,
    target: string,
  ) {
    const vp = LmPath.validateUntrustedRelativePath(r);

    if (!vp.ok)
      return yield* blocked(
        w,
        r,
        vp.reason === "vcs_metadata" || vp.reason === "path_traversal" ? vp.reason : "invalid_path",
      );

    const vt = FsT.validatePortableSymlinkTarget({
      linkRelativePath: vp.normalized,
      rawTarget: target,
    });

    if (!vt.ok) return yield* blocked(w, r, SYMLINK_REASON_MAP[vt.reason]);
    const pSegs = vp.segments.slice(0, -1);

    if (pSegs.length) {
      const pr = yield* resolve(w, pSegs.join("/"), "write");
      yield* io(w, r, "mkdir", () => NodeFSP.mkdir(pr.realPath, { recursive: true }));
    }

    const linkAbs = path.join(realRoot, ...vp.segments);

    if (yield* fence.isServerInternalPath(linkAbs))
      return yield* blocked(w, r, "server_internal_path");
    const parentReal = yield* io(w, r, "symlink", () => NodeFSP.realpath(path.dirname(linkAbs)));

    if (parentReal !== realRoot && !KnownWorkspaces.isWithinRoot(path, parentReal, realRoot))
      return yield* blocked(w, r, "symlink_escape");
    // Validate symlink target on disk following intermediate symlinks (Audit 1 H1).
    const runP = Effect.runPromiseWith(yield* Effect.context<never>());

    const disk = yield* Effect.promise(() =>
      Scan.validateSymlinkTargetOnDisk(path, realRoot, parentReal, vt.portableTarget, (a) =>
        runP(fence.isServerInternalPath(a)),
      ),
    );

    if (disk !== "ok")
      return yield* blocked(w, r, disk === "escapes_root" ? "symlink_escape" : disk);
    const finalAbs = path.join(parentReal, vp.segments.at(-1)!);
    const tmpAbs = path.join(parentReal, `.wino-stage-${yield* random.uuidV4()}`);
    yield* io(w, r, "symlink", async () => {
      await NodeFSP.symlink(vt.portableTarget, tmpAbs);

      try {
        await FsT.renameWithRetry(tmpAbs, finalAbs, { platform });
      } catch (e) {
        await NodeFSP.unlink(tmpAbs).catch(() => undefined);
        throw e;
      }
    });
    yield* markDirty(w, [vp.normalized], "modified");

    return { ok: true, op: "symlink" } satisfies C.LocalMirrorOpsResponse;
  });

  const execRename = Effect.fnUntraced(function* (
    input: Extract<C.LocalMirrorOpsRequest, { readonly op: "rename" }>,
  ) {
    const { workspaceRoot: w, fromRelativePath: fromR, toRelativePath: toR } = input;
    const fromRes = yield* resolve(w, fromR, "stat");

    if (fromRes.isSymlink) return yield* blocked(w, fromR, "symlink_not_allowed");
    const toRes = yield* resolve(w, toR, "write");

    const srcStat = yield* Effect.tryPromise({
      try: () => NodeFSP.lstat(fromRes.realPath),
      catch: (c): LocalMirrorFileServiceError =>
        LmPath.errnoCode(c) === "ENOENT" ? notFound(w, fromR) : ioErr(w, fromR, "stat")(c),
    });

    if (srcStat.isSymbolicLink()) return yield* blocked(w, fromR, "symlink_not_allowed");

    if (input.expectedFromSha256 !== undefined && srcStat.isFile()) {
      const cur = (yield* inspect(w, fromR))?.metadata ?? null;

      if (!cur || cur.sha256 !== input.expectedFromSha256)
        return yield* conflict(w, fromR, input.expectedFromSha256, cur);
    }

    if (input.expectedToSha256 !== undefined) {
      const dStat = yield* Effect.promise(() => NodeFSP.lstat(toRes.realPath).catch(() => null));
      const dMeta = dStat?.isFile() ? ((yield* inspect(w, toR))?.metadata ?? null) : null;

      if (
        input.expectedToSha256 === C.LOCAL_MIRROR_IF_MATCH_NONE
          ? dStat !== null
          : !dMeta || dMeta.sha256 !== input.expectedToSha256
      )
        return yield* conflict(w, toR, input.expectedToSha256, dMeta);
    }

    yield* io(w, toR, "mkdir", () =>
      NodeFSP.mkdir(path.dirname(toRes.realPath), { recursive: true }),
    );
    const re = yield* resolve(w, toR, "write");
    const tok = FsT.isCaseOnlyRename(fromRes.realPath, re.realPath) ? yield* random.uuidV4() : "";
    yield* io(w, toR, "rename", () =>
      FsT.renameCaseOnlyTwoStep(fromRes.realPath, re.realPath, {
        platform,
        createTempToken: () => tok,
      }),
    );
    const isDir = srcStat.isDirectory();
    yield* markDirty(w, [fromR], "deleted", isDir);
    yield* markDirty(w, [toR], "modified", isDir);

    return { ok: true, op: "rename" } satisfies C.LocalMirrorOpsResponse;
  });

  const applyOp: Svc["applyOp"] = Effect.fn("LocalMirrorFileService.applyOp")(function* (input) {
    const w = input.workspaceRoot;
    const auth = yield* fence.authorizeWorkspaceRoot(w);

    return yield* wsLock(
      auth.realWorkspaceRoot,
      RW_PERMITS,
      Effect.gen(function* () {
        if (input.op === "symlink")
          return yield* execSymlink(w, auth.realWorkspaceRoot, input.relativePath, input.target);

        if (input.op === "rename") return yield* execRename(input);
        const r = input.relativePath;
        const res = yield* resolve(w, r, "write");

        if (input.op === "mkdir") {
          yield* io(w, r, "mkdir", () => NodeFSP.mkdir(res.realPath, { recursive: true }));
          yield* markDirty(w, [r], "modified", true);
        } else {
          yield* Effect.tryPromise({
            try: () =>
              NodeFSP.rmdir(res.realPath).catch((e) =>
                LmPath.errnoCode(e) === "ENOENT" ? undefined : Promise.reject(e),
              ),
            catch: (c): LocalMirrorFileServiceError =>
              LmPath.errnoCode(c) === "ENOTEMPTY" || LmPath.errnoCode(c) === "EEXIST"
                ? conflict(w, r, C.LOCAL_MIRROR_IF_MATCH_NONE, null)
                : ioErr(w, r, "rmdir")(c),
          });
          yield* markDirty(w, [r], "deleted", true);
        }

        return { ok: true, op: input.op } satisfies C.LocalMirrorOpsResponse;
      }),
    );
  });

  const scanManifest: Svc["scanManifest"] = Effect.fn("LocalMirrorFileService.scanManifest")(
    function* (input) {
      const limit = Filter.clampLocalMirrorBulkFileBytes(input.maxBulkFileBytes);

      const filter = yield* FilterResolver.resolveOptionalFilter(
        filterRes,
        input.workspaceRoot,
        input.filterOverrides,
      );

      const auth = yield* fence.authorizeWorkspaceRoot(input.workspaceRoot);

      const s = yield* Scan.scanFencedWorkspace({
        path,
        fence,
        realWorkspaceRoot: auth.realWorkspaceRoot,
        filter,
        maxBulkFileBytes: limit,
      }).pipe(Effect.mapError(ioErr(input.workspaceRoot, ".", "readdir")));

      const limits = {
        ...(input.safetyValveMaxFiles !== undefined && { maxFiles: input.safetyValveMaxFiles }),
        ...(input.safetyValveMaxBytes !== undefined && { maxBytes: input.safetyValveMaxBytes }),
      };

      let entries: C.LocalMirrorManifestEntry[] = [];
      let sv: C.LocalMirrorSafetyValveSummary;

      if (input.summaryOnly === true) {
        sv = Filter.computeLocalMirrorSafetyValve(s.files, limits);
      } else {
        const hashed = yield* io(input.workspaceRoot, ".", "read", () =>
          Scan.runWithConcurrency(s.files, HASH_CONC, async (f) => {
            const r = await Scan.withRegularFileNoFollow(
              f.absolutePath,
              limit,
              Scan.hashFileHandle,
            );

            return r.kind === "ok"
              ? {
                  kind: "file" as const,
                  ...meta(f.relativePath, r.value, r.sizeBytes, r.mtimeMs, r.executable),
                }
              : null;
          }),
        );

        const fileEntries = hashed.filter((x): x is NonNullable<typeof x> => x !== null);
        entries = [
          ...s.dirs.map((d) => ({
            kind: "dir" as const,
            relativePath: d.relativePath,
            mtimeMs: d.mtimeMs,
          })),
          ...s.symlinks.map((l) => ({
            kind: "symlink" as const,
            relativePath: l.relativePath,
            target: l.target,
            mtimeMs: l.mtimeMs,
          })),
          ...fileEntries,
        ];
        sv = Filter.computeLocalMirrorSafetyValve(fileEntries, limits);
      }

      return {
        workspaceRoot: input.workspaceRoot,
        entries,
        skippedLargeFiles: [...s.skippedLargeFiles],
        totalFiles: sv.totalFiles,
        totalBytes: sv.totalBytes,
        safetyValve: sv,
        appliedFilter: filter,
        ...(s.skippedSymlinks.length && { skippedSymlinks: [...s.skippedSymlinks] }),
      };
    },
  );

  const resolveManifest: Svc["resolveManifest"] = Effect.fn(
    "LocalMirrorFileService.resolveManifest",
  )(function* (input) {
    if (Option.isSome(packCache) && input.summaryOnly === true) {
      const filter = yield* FilterResolver.resolveOptionalFilter(
        filterRes,
        input.workspaceRoot,
        input.filterOverrides,
      );

      const maxFiles = input.safetyValveMaxFiles ?? C.LOCAL_MIRROR_SAFETY_VALVE_MAX_FILES;
      const maxBytes = input.safetyValveMaxBytes ?? C.LOCAL_MIRROR_SAFETY_VALVE_MAX_BYTES;

      const warm = yield* packCache.value.getWarmPackMeta(input.workspaceRoot, {
        maxBulkFileBytes: Filter.clampLocalMirrorBulkFileBytes(input.maxBulkFileBytes),
        filterOverrides: filter,
        allowBoundedDirty: { maxFiles, maxBytes },
      });

      if (warm && warm.totalFiles <= maxFiles && warm.totalBytes <= maxBytes)
        return {
          manifest: {
            workspaceRoot: input.workspaceRoot,
            entries: [],
            skippedLargeFiles: warm.skippedLargeFiles,
            totalFiles: warm.totalFiles,
            totalBytes: warm.totalBytes,
            safetyValve: {
              exceeded: false,
              totalFiles: warm.totalFiles,
              totalBytes: warm.totalBytes,
              maxFiles,
              maxBytes,
              topDirectories: [],
            },
            ...(warm.skippedSymlinks && { skippedSymlinks: warm.skippedSymlinks }),
            ...(warm.appliedFilter && { appliedFilter: warm.appliedFilter }),
          },
          warmPackWave1Shards: warm.wave1Shards ?? C.LOCAL_MIRROR_DEFAULT_WAVE1_SHARDS,
        };
    }

    const manifest = yield* scanManifest(input);

    if (Option.isSome(packCache) && input.summaryOnly === true) {
      const stats = yield* packCache.value.getCacheStats(input.workspaceRoot);

      if (stats?.isWarm) return { manifest, warmPackWave1Shards: stats.wave1Shards };
    }

    return { manifest };
  });

  return LocalMirrorFileService.of({
    readFile,
    writeFile,
    deleteFile,
    applyOp,
    scanManifest,
    resolveManifest,
  });
});

export const layer = (options?: LocalMirrorFileServiceOptions) =>
  Layer.effect(LocalMirrorFileService, make(options));
