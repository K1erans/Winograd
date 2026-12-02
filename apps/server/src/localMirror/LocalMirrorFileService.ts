// @effect-diagnostics nodeBuiltinImport:off -- Needs O_NOFOLLOW/O_NONBLOCK file handles, streaming SHA-256, chmod, and atomic rename.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";

import {
  DEFAULT_LOCAL_MIRROR_FILTER_OVERRIDES,
  LOCAL_MIRROR_DEFAULT_BULK_FILE_BYTES,
  LOCAL_MIRROR_DEFAULT_WAVE1_SHARDS,
  LOCAL_MIRROR_IF_MATCH_NONE,
  LOCAL_MIRROR_MAX_SINGLE_FILE_BYTES,
  LOCAL_MIRROR_SAFETY_VALVE_MAX_BYTES,
  LOCAL_MIRROR_SAFETY_VALVE_MAX_FILES,
  LOCAL_MIRROR_ZSTD_DICT_ENCODING,
  LocalMirrorFileMetadataSchema,
  LocalMirrorIfMatch,
  type LocalMirrorDeleteFileResponse,
  type LocalMirrorFileMetadata,
  type LocalMirrorFilterOverrides,
  type LocalMirrorManifestEntry,
  type LocalMirrorManifestResponse,
  type LocalMirrorOpsRequest,
  type LocalMirrorOpsResponse,
  type LocalMirrorSkippedLargeFile,
  type LocalMirrorSkippedSymlink,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { decompressZstdWithDictionary } from "@t3tools/shared/localMirrorDictDelta";
import {
  computeLocalMirrorSafetyValve,
  isExcludedLocalMirrorDirectory,
  isExcludedLocalMirrorPath,
  normalizeLocalMirrorFilterOverrides,
} from "@t3tools/shared/localMirrorFilter";
import {
  canonicalizeLocalMirrorPath,
  hasExecutableBit,
  isCaseOnlyRename,
  modeForExecutableBit,
  renameCaseOnlyTwoStep,
  renameWithRetry,
  validatePortableSymlinkTarget,
} from "@t3tools/shared/localMirrorFsTranslation";
import { errnoCode, validateUntrustedRelativePath } from "@t3tools/shared/localMirrorPath";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import type * as Types from "effect/Types";

import * as ServerConfig from "../config.ts";
import * as KnownWorkspaces from "../workspace/KnownWorkspaces.ts";
import * as LocalMirrorPackCache from "./LocalMirrorPackCache.ts";
import * as LocalMirrorProjectFilterResolver from "./LocalMirrorProjectFilterResolver.ts";
import * as LocalMirrorWorkspaceFence from "./LocalMirrorWorkspaceFence.ts";

const READ_CHUNK_BYTES = 64 * 1024;
const INLINE_BUFFER_THRESHOLD_BYTES = 1024 * 1024;

export class LocalMirrorFileTooLargeError extends Schema.TaggedError<LocalMirrorFileTooLargeError>()(
  "LocalMirrorFileTooLargeError",
  {
    workspaceRoot: Schema.String,
    relativePath: Schema.String,
    sizeBytes: Schema.Number,
    maxBytes: Schema.Number,
  },
) {
  override get message(): string {
    return `Local Mirror file '${this.relativePath}' (${this.sizeBytes} bytes) exceeds limit of ${this.maxBytes} bytes.`;
  }
}

export class LocalMirrorConflictError extends Schema.TaggedError<LocalMirrorConflictError>()(
  "LocalMirrorConflictError",
  {
    workspaceRoot: Schema.String,
    relativePath: Schema.String,
    expectedSha256: LocalMirrorIfMatch,
    remote: Schema.NullOr(LocalMirrorFileMetadataSchema),
  },
) {
  override get message(): string {
    return `Local Mirror CAS conflict for '${this.relativePath}'.`;
  }
}

export class LocalMirrorFileIoError extends Schema.TaggedError<LocalMirrorFileIoError>()(
  "LocalMirrorFileIoError",
  {
    workspaceRoot: Schema.String,
    relativePath: Schema.String,
    operation: Schema.Literals([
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
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Local Mirror file '${this.operation}' failed for '${this.relativePath}'.`;
  }
}

export class LocalMirrorInvalidDeltaError extends Schema.TaggedError<LocalMirrorInvalidDeltaError>()(
  "LocalMirrorInvalidDeltaError",
  {
    workspaceRoot: Schema.String,
    relativePath: Schema.String,
    reason: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Invalid Local Mirror delta for '${this.relativePath}': ${this.reason}.`;
  }
}

export type LocalMirrorFileServiceError =
  | LocalMirrorWorkspaceFence.LocalMirrorFenceError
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
  readonly metadata: LocalMirrorFileMetadata;
  readonly body: LocalMirrorReadBody;
}

export interface LocalMirrorFileServiceOptions {
  readonly maxSingleFileBytes?: number;
}

export interface LocalMirrorManifestScanInput {
  readonly workspaceRoot: string;
  readonly maxBulkFileBytes?: number;
  readonly summaryOnly?: boolean;
  readonly filterOverrides?: LocalMirrorFilterOverrides;
  readonly safetyValveMaxFiles?: number;
  readonly safetyValveMaxBytes?: number;
}

export interface LocalMirrorResolvedManifest {
  readonly manifest: LocalMirrorManifestResponse;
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
      readonly ifMatch: LocalMirrorIfMatch;
      readonly executable?: boolean;
      readonly deltaEncoding?: typeof LOCAL_MIRROR_ZSTD_DICT_ENCODING;
      readonly bodyStream: Stream.Stream<Uint8Array, E>;
    }) => Effect.Effect<LocalMirrorFileMetadata, LocalMirrorFileServiceError>;
    readonly deleteFile: (input: {
      readonly workspaceRoot: string;
      readonly relativePath: string;
      readonly ifMatch: LocalMirrorIfMatch;
    }) => Effect.Effect<LocalMirrorDeleteFileResponse, LocalMirrorFileServiceError>;
    readonly applyOp: (
      input: LocalMirrorOpsRequest,
    ) => Effect.Effect<LocalMirrorOpsResponse, LocalMirrorFileServiceError>;
    readonly scanManifest: (
      input: LocalMirrorManifestScanInput,
    ) => Effect.Effect<LocalMirrorManifestResponse, LocalMirrorFileServiceError>;
    readonly resolveManifest: (
      input: LocalMirrorManifestScanInput,
    ) => Effect.Effect<LocalMirrorResolvedManifest, LocalMirrorFileServiceError>;
  }
>()("wino/localMirror/LocalMirrorFileService") {}

async function hashFileHandle(handle: NodeFSP.FileHandle): Promise<string> {
  const hash = NodeCrypto.createHash("sha256");
  const buffer = Buffer.allocUnsafe(READ_CHUNK_BYTES);
  let position = 0;

  while (true) {
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);

    if (bytesRead === 0) break;
    hash.update(buffer.subarray(0, bytesRead));
    position += bytesRead;
  }

  return hash.digest("hex");
}

async function readHandleAllBytes(handle: NodeFSP.FileHandle, size: number): Promise<Uint8Array> {
  if (size === 0) return new Uint8Array(0);
  const buffer = Buffer.allocUnsafe(size);
  let offset = 0;

  while (offset < size) {
    const { bytesRead } = await handle.read(buffer, offset, size - offset, offset);

    if (bytesRead === 0) break;
    offset += bytesRead;
  }

  return buffer.subarray(0, offset);
}

function streamFromFileHandle(
  handle: NodeFSP.FileHandle,
  workspaceRoot: string,
  relativePath: string,
): Stream.Stream<Uint8Array, LocalMirrorFileIoError> {
  return Stream.unfold(0, (position) =>
    Effect.tryPromise({
      try: async (): Promise<readonly [Uint8Array, number] | undefined> => {
        const buffer = Buffer.allocUnsafe(READ_CHUNK_BYTES);
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);

        if (bytesRead === 0) return undefined;

        return [new Uint8Array(buffer.subarray(0, bytesRead)), position + bytesRead] as const;
      },
      catch: (cause) =>
        new LocalMirrorFileIoError({
          workspaceRoot,
          relativePath,
          operation: "read",
          cause,
        }),
    }),
  ).pipe(Stream.ensuring(Effect.promise(() => handle.close().catch(() => undefined))));
}

export const layer = (options?: LocalMirrorFileServiceOptions) =>
  Layer.effect(
    LocalMirrorFileService,
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const platform = yield* HostProcess.Platform;
      const config = yield* ServerConfig.ServerConfig;
      const fence = yield* LocalMirrorWorkspaceFence.LocalMirrorWorkspaceFence;

      const projectFilterResolver = yield* Effect.serviceOption(
        LocalMirrorProjectFilterResolver.LocalMirrorProjectFilterResolver,
      );

      const packCache = yield* Effect.serviceOption(LocalMirrorPackCache.LocalMirrorPackCache);

      const markPackDirty = (
        workspaceRoot: string,
        paths: readonly string[],
        kind: "modified" | "deleted",
      ) =>
        Option.isSome(packCache)
          ? packCache.value.markDirty({ workspaceRoot, paths, kind })
          : Effect.void;

      const random = yield* SecureRandom.SecureRandom;
      const maxSingleFileBytes = options?.maxSingleFileBytes ?? LOCAL_MIRROR_MAX_SINGLE_FILE_BYTES;
      const stagingDir = path.join(config.baseDir, "caches", "local-mirror-stage");

      const pathLocks = new Map<
        string,
        { readonly semaphore: Semaphore.Semaphore; waiters: number }
      >();

      const withPathLock = <A, E, R>(
        lockKey: string,
        effect: Effect.Effect<A, E, R>,
      ): Effect.Effect<A, E, R> =>
        Effect.acquireUseRelease(
          Effect.sync(() => {
            let entry = pathLocks.get(lockKey);

            if (!entry) {
              entry = { semaphore: Semaphore.makeUnsafe(1), waiters: 0 };
              pathLocks.set(lockKey, entry);
            }

            entry.waiters += 1;

            return entry;
          }),
          (entry) => entry.semaphore.withPermits(1)(effect),
          (entry) =>
            Effect.sync(() => {
              entry.waiters -= 1;

              if (entry.waiters <= 0 && pathLocks.get(lockKey) === entry) {
                pathLocks.delete(lockKey);
              }
            }),
        );

      const readFile: LocalMirrorFileService["Service"]["readFile"] = Effect.fn(
        "LocalMirrorFileService.readFile",
      )(function* ({ workspaceRoot, relativePath }) {
        const resolved = yield* fence.resolvePath({ workspaceRoot, relativePath, mode: "read" });

        if (resolved.isSymlink) {
          return yield* new LocalMirrorWorkspaceFence.LocalMirrorPathBlockedError({
            workspaceRoot,
            relativePath,
            reason: "symlink_not_allowed",
          });
        }

        const openFlags =
          NodeFS.constants.O_RDONLY |
          (NodeFS.constants.O_NOFOLLOW ?? 0) |
          (NodeFS.constants.O_NONBLOCK ?? 0);

        const handle = yield* Effect.tryPromise({
          try: () => NodeFSP.open(resolved.realPath, openFlags),
          catch: (cause): LocalMirrorFileServiceError => {
            const code = errnoCode(cause);

            if (code === "ELOOP" || code === "EMLINK") {
              return new LocalMirrorWorkspaceFence.LocalMirrorPathBlockedError({
                workspaceRoot,
                relativePath,
                reason: "symlink_not_allowed",
              });
            }

            if (code === "ENOENT") {
              return new LocalMirrorWorkspaceFence.LocalMirrorFileNotFoundError({
                workspaceRoot,
                relativePath,
              });
            }

            if (code === "EISDIR") {
              return new LocalMirrorWorkspaceFence.LocalMirrorPathBlockedError({
                workspaceRoot,
                relativePath,
                reason: "not_regular_file",
              });
            }

            return new LocalMirrorFileIoError({
              workspaceRoot,
              relativePath,
              operation: "open",
              cause,
            });
          },
        });

        const closeHandle = Effect.promise(() => handle.close().catch(() => undefined));

        const stat = yield* Effect.tryPromise({
          try: () => handle.stat(),
          catch: (cause) =>
            new LocalMirrorFileIoError({
              workspaceRoot,
              relativePath,
              operation: "stat",
              cause,
            }),
        }).pipe(Effect.onError(() => closeHandle));

        if (!stat.isFile()) {
          yield* closeHandle;

          return yield* new LocalMirrorWorkspaceFence.LocalMirrorPathBlockedError({
            workspaceRoot,
            relativePath,
            reason: "not_regular_file",
          });
        }

        if (stat.size > maxSingleFileBytes) {
          yield* closeHandle;

          return yield* new LocalMirrorFileTooLargeError({
            workspaceRoot,
            relativePath,
            sizeBytes: stat.size,
            maxBytes: maxSingleFileBytes,
          });
        }

        const executable = hasExecutableBit(stat.mode);

        if (stat.size <= INLINE_BUFFER_THRESHOLD_BYTES) {
          const bytes = yield* Effect.tryPromise({
            try: () => readHandleAllBytes(handle, stat.size),
            catch: (cause) =>
              new LocalMirrorFileIoError({
                workspaceRoot,
                relativePath,
                operation: "read",
                cause,
              }),
          }).pipe(Effect.ensuring(closeHandle));

          const sha256 = NodeCrypto.createHash("sha256").update(bytes).digest("hex");

          return {
            metadata: {
              relativePath,
              sha256,
              sizeBytes: bytes.byteLength,
              mtimeMs: stat.mtimeMs,
              executable,
            },
            body: LocalMirrorReadBody.Bytes({ bytes }),
          };
        }

        const sha256 = yield* Effect.tryPromise({
          try: () => hashFileHandle(handle),
          catch: (cause) =>
            new LocalMirrorFileIoError({
              workspaceRoot,
              relativePath,
              operation: "read",
              cause,
            }),
        }).pipe(Effect.onError(() => closeHandle));

        return {
          metadata: {
            relativePath,
            sha256,
            sizeBytes: stat.size,
            mtimeMs: stat.mtimeMs,
            executable,
          },
          body: LocalMirrorReadBody.Stream({
            stream: streamFromFileHandle(handle, workspaceRoot, relativePath),
          }),
        };
      });

      const inspectExistingForCas =
        /* Shares the caller's LocalMirrorFileService.writeFile span. */
        Effect.fnUntraced(function* (workspaceRoot: string, relativePath: string) {
          return yield* fence.openFile({ workspaceRoot, relativePath, mode: "read" }).pipe(
            Effect.flatMap((opened) =>
              Effect.tryPromise({
                try: () => hashFileHandle(opened.handle),
                catch: (cause) =>
                  new LocalMirrorFileIoError({
                    workspaceRoot,
                    relativePath,
                    operation: "read",
                    cause,
                  }),
              }).pipe(
                Effect.map((sha256): LocalMirrorFileMetadata => ({
                  relativePath,
                  sha256,
                  sizeBytes: opened.stat.size,
                  mtimeMs: opened.stat.mtimeMs,
                  executable: hasExecutableBit(opened.stat.mode),
                })),
              ),
            ),
            Effect.scoped,
            Effect.catchTags({
              LocalMirrorFileNotFoundError: () => Effect.succeed(null),
            }),
          );
        });

      const readExistingForDeltaCas =
        /* Shares the caller's LocalMirrorFileService.writeFile span. */
        Effect.fnUntraced(function* (workspaceRoot: string, relativePath: string) {
          return yield* fence.openFile({ workspaceRoot, relativePath, mode: "read" }).pipe(
            Effect.flatMap((opened) =>
              Effect.gen(function* () {
                if (opened.stat.size > maxSingleFileBytes) {
                  return yield* new LocalMirrorFileTooLargeError({
                    workspaceRoot,
                    relativePath,
                    sizeBytes: opened.stat.size,
                    maxBytes: maxSingleFileBytes,
                  });
                }

                const bytes = yield* Effect.tryPromise({
                  try: () => readHandleAllBytes(opened.handle, opened.stat.size),
                  catch: (cause) =>
                    new LocalMirrorFileIoError({
                      workspaceRoot,
                      relativePath,
                      operation: "read",
                      cause,
                    }),
                });

                const sha256 = NodeCrypto.createHash("sha256").update(bytes).digest("hex");

                return {
                  bytes,
                  metadata: {
                    relativePath,
                    sha256,
                    sizeBytes: bytes.byteLength,
                    mtimeMs: opened.stat.mtimeMs,
                    executable: (opened.stat.mode & 0o111) !== 0,
                  } satisfies LocalMirrorFileMetadata,
                };
              }),
            ),
            Effect.scoped,
            Effect.catchTags({
              LocalMirrorFileNotFoundError: () => Effect.succeed(null),
            }),
          );
        });

      const writeFile: LocalMirrorFileService["Service"]["writeFile"] = Effect.fn(
        "LocalMirrorFileService.writeFile",
      )(function* ({
        workspaceRoot,
        relativePath,
        ifMatch,
        executable,
        deltaEncoding,
        bodyStream,
      }) {
        if (
          deltaEncoding === LOCAL_MIRROR_ZSTD_DICT_ENCODING &&
          ifMatch === LOCAL_MIRROR_IF_MATCH_NONE
        ) {
          return yield* new LocalMirrorInvalidDeltaError({
            workspaceRoot,
            relativePath,
            reason: "zstd-dict delta requires a sha256 If-Match ancestor",
          });
        }

        const initialResolved = yield* fence.resolvePath({
          workspaceRoot,
          relativePath,
          mode: "write",
        });

        yield* Effect.tryPromise({
          try: () => NodeFSP.mkdir(stagingDir, { recursive: true, mode: 0o700 }),
          catch: (cause) =>
            new LocalMirrorFileIoError({
              workspaceRoot,
              relativePath,
              operation: "mkdir",
              cause,
            }),
        });

        const stageToken = yield* random.uuidV4();
        const stagePath = path.join(stagingDir, `.wino-stage-${stageToken}`);

        const removePathQuietly = (target: string) =>
          Effect.promise(() => NodeFSP.unlink(target).catch(() => undefined));

        const typedBodyStream = bodyStream.pipe(
          Stream.mapError(
            (cause) =>
              new LocalMirrorFileIoError({
                workspaceRoot,
                relativePath,
                operation: "stream",
                cause,
              }),
          ),
        );

        if (deltaEncoding === LOCAL_MIRROR_ZSTD_DICT_ENCODING) {
          const deltaChunks: Buffer[] = [];
          let compressedBytes = 0;

          yield* Stream.runForEach(typedBodyStream, (chunk) =>
            Effect.gen(function* () {
              compressedBytes += chunk.byteLength;

              if (compressedBytes > maxSingleFileBytes) {
                return yield* new LocalMirrorFileTooLargeError({
                  workspaceRoot,
                  relativePath,
                  sizeBytes: compressedBytes,
                  maxBytes: maxSingleFileBytes,
                });
              }

              deltaChunks.push(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength));
            }),
          );

          const deltaBuffer = Buffer.concat(deltaChunks);

          return yield* withPathLock(
            initialResolved.realPath,
            Effect.gen(function* () {
              const existing = yield* readExistingForDeltaCas(workspaceRoot, relativePath);

              if (existing === null) {
                return yield* new LocalMirrorConflictError({
                  workspaceRoot,
                  relativePath,
                  expectedSha256: ifMatch,
                  remote: null,
                });
              }

              if (existing.metadata.sha256 !== ifMatch) {
                return yield* new LocalMirrorConflictError({
                  workspaceRoot,
                  relativePath,
                  expectedSha256: ifMatch,
                  remote: existing.metadata,
                });
              }

              const decodedBytes = yield* Effect.tryPromise({
                try: () =>
                  decompressZstdWithDictionary(deltaBuffer, existing.bytes, {
                    maxOutputLength: maxSingleFileBytes,
                  }),
                catch: (cause): LocalMirrorFileServiceError => {
                  const code = errnoCode(cause);

                  if (code === "ERR_BUFFER_TOO_LARGE") {
                    return new LocalMirrorFileTooLargeError({
                      workspaceRoot,
                      relativePath,
                      sizeBytes: maxSingleFileBytes + 1,
                      maxBytes: maxSingleFileBytes,
                    });
                  }

                  return new LocalMirrorInvalidDeltaError({
                    workspaceRoot,
                    relativePath,
                    reason: "failed to decode zstd-dict delta against base file",
                    cause,
                  });
                },
              });

              const writtenSha256 = NodeCrypto.createHash("sha256")
                .update(decodedBytes)
                .digest("hex");

              const effectiveExecutable = executable ?? existing.metadata.executable;

              yield* Effect.tryPromise({
                try: () => NodeFSP.writeFile(stagePath, decodedBytes, { mode: 0o600 }),
                catch: (cause) =>
                  new LocalMirrorFileIoError({
                    workspaceRoot,
                    relativePath,
                    operation: "write",
                    cause,
                  }),
              });

              const resolved = yield* fence.resolvePath({
                workspaceRoot,
                relativePath,
                mode: "write",
              });

              const parentDir = path.dirname(resolved.realPath);
              yield* Effect.tryPromise({
                try: () => NodeFSP.mkdir(parentDir, { recursive: true }),
                catch: (cause) =>
                  new LocalMirrorFileIoError({
                    workspaceRoot,
                    relativePath,
                    operation: "mkdir",
                    cause,
                  }),
              });

              const rechecked = yield* fence.resolvePath({
                workspaceRoot,
                relativePath,
                mode: "write",
              });

              if (platform !== "win32") {
                yield* Effect.tryPromise({
                  try: () => NodeFSP.chmod(stagePath, effectiveExecutable ? 0o755 : 0o644),
                  catch: (cause) =>
                    new LocalMirrorFileIoError({
                      workspaceRoot,
                      relativePath,
                      operation: "chmod",
                      cause,
                    }),
                });
              }

              yield* Effect.tryPromise({
                try: async () => {
                  try {
                    await NodeFSP.rename(stagePath, rechecked.realPath);
                  } catch (error) {
                    if (errnoCode(error) !== "EXDEV") throw error;

                    const localStage = path.join(
                      path.dirname(rechecked.realPath),
                      `.wino-stage-${stageToken}`,
                    );

                    try {
                      await NodeFSP.copyFile(stagePath, localStage, NodeFS.constants.COPYFILE_EXCL);

                      if (platform !== "win32") {
                        await NodeFSP.chmod(localStage, effectiveExecutable ? 0o755 : 0o644);
                      }

                      await NodeFSP.rename(localStage, rechecked.realPath);
                    } catch (innerError) {
                      await NodeFSP.unlink(localStage).catch(() => undefined);
                      throw innerError;
                    } finally {
                      await NodeFSP.unlink(stagePath).catch(() => undefined);
                    }
                  }
                },
                catch: (cause) =>
                  new LocalMirrorFileIoError({
                    workspaceRoot,
                    relativePath,
                    operation: "rename",
                    cause,
                  }),
              });

              const finalStat = yield* Effect.tryPromise({
                try: () => NodeFSP.lstat(rechecked.realPath),
                catch: (cause) =>
                  new LocalMirrorFileIoError({
                    workspaceRoot,
                    relativePath,
                    operation: "stat",
                    cause,
                  }),
              });

              return {
                relativePath,
                sha256: writtenSha256,
                sizeBytes: decodedBytes.byteLength,
                mtimeMs: finalStat.mtimeMs,
                executable:
                  platform === "win32" ? effectiveExecutable : (finalStat.mode & 0o111) !== 0,
              } satisfies LocalMirrorFileMetadata;
            }),
          ).pipe(Effect.ensuring(removePathQuietly(stagePath)));
        }

        return yield* Effect.gen(function* () {
          const hash = NodeCrypto.createHash("sha256");
          let totalBytes = 0;

          const stageHandle = yield* Effect.acquireRelease(
            Effect.tryPromise({
              try: () =>
                NodeFSP.open(
                  stagePath,
                  NodeFS.constants.O_WRONLY |
                    NodeFS.constants.O_CREAT |
                    NodeFS.constants.O_EXCL |
                    (NodeFS.constants.O_NOFOLLOW ?? 0),
                  0o600,
                ),
              catch: (cause) =>
                new LocalMirrorFileIoError({
                  workspaceRoot,
                  relativePath,
                  operation: "open",
                  cause,
                }),
            }),
            (handle) => Effect.promise(() => handle.close().catch(() => undefined)),
          );

          yield* Stream.runForEach(typedBodyStream, (chunk) =>
            Effect.gen(function* () {
              totalBytes += chunk.byteLength;

              if (totalBytes > maxSingleFileBytes) {
                return yield* new LocalMirrorFileTooLargeError({
                  workspaceRoot,
                  relativePath,
                  sizeBytes: totalBytes,
                  maxBytes: maxSingleFileBytes,
                });
              }

              hash.update(chunk);
              yield* Effect.tryPromise({
                try: () => stageHandle.write(chunk),
                catch: (cause) =>
                  new LocalMirrorFileIoError({
                    workspaceRoot,
                    relativePath,
                    operation: "write",
                    cause,
                  }),
              });
            }),
          );

          yield* Effect.promise(() => stageHandle.close().catch(() => undefined));

          const writtenSha256 = hash.digest("hex");

          return yield* withPathLock(
            initialResolved.realPath,
            Effect.gen(function* () {
              const current = yield* inspectExistingForCas(workspaceRoot, relativePath);

              if (current === null) {
                if (ifMatch !== LOCAL_MIRROR_IF_MATCH_NONE) {
                  return yield* new LocalMirrorConflictError({
                    workspaceRoot,
                    relativePath,
                    expectedSha256: ifMatch,
                    remote: null,
                  });
                }
              } else if (current.sha256 !== ifMatch) {
                return yield* new LocalMirrorConflictError({
                  workspaceRoot,
                  relativePath,
                  expectedSha256: ifMatch,
                  remote: current,
                });
              }

              const effectiveExecutable = executable ?? current?.executable ?? false;

              const resolved = yield* fence.resolvePath({
                workspaceRoot,
                relativePath,
                mode: "write",
              });

              const parentDir = path.dirname(resolved.realPath);
              yield* Effect.tryPromise({
                try: () => NodeFSP.mkdir(parentDir, { recursive: true }),
                catch: (cause) =>
                  new LocalMirrorFileIoError({
                    workspaceRoot,
                    relativePath,
                    operation: "mkdir",
                    cause,
                  }),
              });

              const rechecked = yield* fence.resolvePath({
                workspaceRoot,
                relativePath,
                mode: "write",
              });

              if (platform !== "win32") {
                yield* Effect.tryPromise({
                  try: () => NodeFSP.chmod(stagePath, modeForExecutableBit(effectiveExecutable)),
                  catch: (cause) =>
                    new LocalMirrorFileIoError({
                      workspaceRoot,
                      relativePath,
                      operation: "chmod",
                      cause,
                    }),
                });
              }

              // Try atomic rename from off-tree staging dir; fall back to same-dir staging only on EXDEV.
              yield* Effect.tryPromise({
                try: async () => {
                  try {
                    await renameWithRetry(stagePath, rechecked.realPath, { platform });
                  } catch (error) {
                    if (errnoCode(error) !== "EXDEV") throw error;

                    const localStage = path.join(
                      path.dirname(rechecked.realPath),
                      `.wino-stage-${stageToken}`,
                    );

                    try {
                      await NodeFSP.copyFile(stagePath, localStage, NodeFS.constants.COPYFILE_EXCL);

                      if (platform !== "win32") {
                        await NodeFSP.chmod(localStage, modeForExecutableBit(effectiveExecutable));
                      }

                      await renameWithRetry(localStage, rechecked.realPath, { platform });
                    } catch (innerError) {
                      await NodeFSP.unlink(localStage).catch(() => undefined);
                      throw innerError;
                    } finally {
                      await NodeFSP.unlink(stagePath).catch(() => undefined);
                    }
                  }
                },
                catch: (cause) =>
                  new LocalMirrorFileIoError({
                    workspaceRoot,
                    relativePath,
                    operation: "rename",
                    cause,
                  }),
              });

              const finalStat = yield* Effect.tryPromise({
                try: () => NodeFSP.lstat(rechecked.realPath),
                catch: (cause) =>
                  new LocalMirrorFileIoError({
                    workspaceRoot,
                    relativePath,
                    operation: "stat",
                    cause,
                  }),
              });

              yield* markPackDirty(workspaceRoot, [relativePath], "modified");

              return {
                relativePath,
                sha256: writtenSha256,
                sizeBytes: totalBytes,
                mtimeMs: finalStat.mtimeMs,
                executable:
                  platform === "win32" ? effectiveExecutable : hasExecutableBit(finalStat.mode),
              } satisfies LocalMirrorFileMetadata;
            }),
          );
        }).pipe(Effect.scoped, Effect.ensuring(removePathQuietly(stagePath)));
      });

      const deleteFile: LocalMirrorFileService["Service"]["deleteFile"] = Effect.fn(
        "LocalMirrorFileService.deleteFile",
      )(function* ({ workspaceRoot, relativePath, ifMatch }) {
        const resolved = yield* fence.resolvePath({
          workspaceRoot,
          relativePath,
          mode: ifMatch === LOCAL_MIRROR_IF_MATCH_NONE ? "stat" : "write",
        });

        return yield* withPathLock(
          resolved.absolutePath,
          Effect.gen(function* () {
            if (resolved.isSymlink) {
              if (ifMatch !== LOCAL_MIRROR_IF_MATCH_NONE) {
                return yield* new LocalMirrorWorkspaceFence.LocalMirrorPathBlockedError({
                  workspaceRoot,
                  relativePath,
                  reason: "symlink_not_allowed",
                });
              }

              yield* Effect.tryPromise({
                try: () => NodeFSP.unlink(resolved.absolutePath),
                catch: (cause): LocalMirrorFileServiceError =>
                  errnoCode(cause) === "ENOENT"
                    ? new LocalMirrorWorkspaceFence.LocalMirrorFileNotFoundError({
                        workspaceRoot,
                        relativePath,
                      })
                    : new LocalMirrorFileIoError({
                        workspaceRoot,
                        relativePath,
                        operation: "unlink",
                        cause,
                      }),
              });

              return {
                deleted: true,
                relativePath,
              } satisfies LocalMirrorDeleteFileResponse;
            }

            const current = yield* inspectExistingForCas(workspaceRoot, relativePath);

            if (current === null) {
              return yield* new LocalMirrorWorkspaceFence.LocalMirrorFileNotFoundError({
                workspaceRoot,
                relativePath,
              });
            }

            if (current.sha256 !== ifMatch) {
              return yield* new LocalMirrorConflictError({
                workspaceRoot,
                relativePath,
                expectedSha256: ifMatch,
                remote: current,
              });
            }

            const rechecked = yield* fence.resolvePath({
              workspaceRoot,
              relativePath,
              mode: "write",
            });

            yield* Effect.tryPromise({
              try: () => NodeFSP.unlink(rechecked.realPath),
              catch: (cause): LocalMirrorFileServiceError =>
                errnoCode(cause) === "ENOENT"
                  ? new LocalMirrorWorkspaceFence.LocalMirrorFileNotFoundError({
                      workspaceRoot,
                      relativePath,
                    })
                  : new LocalMirrorFileIoError({
                      workspaceRoot,
                      relativePath,
                      operation: "unlink",
                      cause,
                    }),
            });

            yield* markPackDirty(workspaceRoot, [relativePath], "deleted");

            return {
              deleted: true,
              relativePath,
            } satisfies LocalMirrorDeleteFileResponse;
          }),
        );
      });

      const applyOp: LocalMirrorFileService["Service"]["applyOp"] = Effect.fn(
        "LocalMirrorFileService.applyOp",
      )(function* (input) {
        if (input.op === "mkdir") {
          const resolved = yield* fence.resolvePath({
            workspaceRoot: input.workspaceRoot,
            relativePath: input.relativePath,
            mode: "write",
          });

          yield* Effect.tryPromise({
            try: () => NodeFSP.mkdir(resolved.realPath, { recursive: true }),
            catch: (cause) =>
              new LocalMirrorFileIoError({
                workspaceRoot: input.workspaceRoot,
                relativePath: input.relativePath,
                operation: "mkdir",
                cause,
              }),
          });

          return { ok: true, op: "mkdir" } satisfies LocalMirrorOpsResponse;
        }

        if (input.op === "rmdir") {
          const resolved = yield* fence.resolvePath({
            workspaceRoot: input.workspaceRoot,
            relativePath: input.relativePath,
            mode: "write",
          });

          yield* Effect.tryPromise({
            try: async () => {
              try {
                await NodeFSP.rmdir(resolved.realPath);
              } catch (error) {
                if (errnoCode(error) === "ENOENT") return;
                throw error;
              }
            },
            catch: (cause): LocalMirrorFileServiceError => {
              const code = errnoCode(cause);

              if (code === "ENOTEMPTY" || code === "EEXIST") {
                return new LocalMirrorConflictError({
                  workspaceRoot: input.workspaceRoot,
                  relativePath: input.relativePath,
                  expectedSha256: LOCAL_MIRROR_IF_MATCH_NONE,
                  remote: null,
                });
              }

              return new LocalMirrorFileIoError({
                workspaceRoot: input.workspaceRoot,
                relativePath: input.relativePath,
                operation: "rmdir",
                cause,
              });
            },
          });

          return { ok: true, op: "rmdir" } satisfies LocalMirrorOpsResponse;
        }

        if (input.op === "symlink") {
          const authorized = yield* fence.authorizeWorkspaceRoot(input.workspaceRoot);
          const validatedPath = validateUntrustedRelativePath(input.relativePath);

          if (!validatedPath.ok) {
            const pathReason = Match.value(validatedPath.reason).pipe(
              Match.when("vcs_metadata", () => "vcs_metadata" as const),
              Match.when("path_traversal", () => "path_traversal" as const),
              Match.orElse(() => "invalid_path" as const),
            );

            return yield* new LocalMirrorWorkspaceFence.LocalMirrorPathBlockedError({
              workspaceRoot: input.workspaceRoot,
              relativePath: input.relativePath,
              reason: pathReason,
            });
          }

          const validatedTarget = validatePortableSymlinkTarget({
            linkRelativePath: validatedPath.normalized,
            rawTarget: input.target,
          });

          if (!validatedTarget.ok) {
            const targetReason = Match.value(validatedTarget.reason).pipe(
              Match.when("vcs_metadata", () => "vcs_metadata" as const),
              Match.when("invalid_target", () => "invalid_path" as const),
              Match.orElse(() => "symlink_escape" as const),
            );

            return yield* new LocalMirrorWorkspaceFence.LocalMirrorPathBlockedError({
              workspaceRoot: input.workspaceRoot,
              relativePath: input.relativePath,
              reason: targetReason,
            });
          }

          const parentSegments = validatedPath.segments.slice(0, -1);

          if (parentSegments.length > 0) {
            const parentRel = parentSegments.join("/");

            const parentResolved = yield* fence.resolvePath({
              workspaceRoot: input.workspaceRoot,
              relativePath: parentRel,
              mode: "write",
            });

            yield* Effect.tryPromise({
              try: () => NodeFSP.mkdir(parentResolved.realPath, { recursive: true }),
              catch: (cause) =>
                new LocalMirrorFileIoError({
                  workspaceRoot: input.workspaceRoot,
                  relativePath: input.relativePath,
                  operation: "mkdir",
                  cause,
                }),
            });
          }

          const linkAbs = path.join(authorized.realWorkspaceRoot, ...validatedPath.segments);
          const linkParentAbs = path.dirname(linkAbs);
          const linkToken = yield* random.uuidV4();
          const tempLinkAbs = path.join(linkParentAbs, `.wino-stage-${linkToken}`);

          const parentReal = yield* Effect.tryPromise({
            try: () => NodeFSP.realpath(linkParentAbs),
            catch: (cause) =>
              new LocalMirrorFileIoError({
                workspaceRoot: input.workspaceRoot,
                relativePath: input.relativePath,
                operation: "symlink",
                cause,
              }),
          });

          if (
            parentReal !== authorized.realWorkspaceRoot &&
            !KnownWorkspaces.isWithinRoot(path, parentReal, authorized.realWorkspaceRoot)
          ) {
            return yield* new LocalMirrorWorkspaceFence.LocalMirrorPathBlockedError({
              workspaceRoot: input.workspaceRoot,
              relativePath: input.relativePath,
              reason: "symlink_escape",
            });
          }

          yield* Effect.tryPromise({
            try: async () => {
              await NodeFSP.symlink(validatedTarget.portableTarget, tempLinkAbs);

              try {
                await renameWithRetry(tempLinkAbs, linkAbs, { platform });
              } catch (error) {
                await NodeFSP.unlink(tempLinkAbs).catch(() => undefined);
                throw error;
              }
            },
            catch: (cause) =>
              new LocalMirrorFileIoError({
                workspaceRoot: input.workspaceRoot,
                relativePath: input.relativePath,
                operation: "symlink",
                cause,
              }),
          });

          return { ok: true, op: "symlink" } satisfies LocalMirrorOpsResponse;
        }

        // Intra-workspace rename: fence both source and destination.
        const fromResolved = yield* fence.resolvePath({
          workspaceRoot: input.workspaceRoot,
          relativePath: input.fromRelativePath,
          mode: "stat",
        });

        if (fromResolved.isSymlink) {
          return yield* new LocalMirrorWorkspaceFence.LocalMirrorPathBlockedError({
            workspaceRoot: input.workspaceRoot,
            relativePath: input.fromRelativePath,
            reason: "symlink_not_allowed",
          });
        }

        const toResolved = yield* fence.resolvePath({
          workspaceRoot: input.workspaceRoot,
          relativePath: input.toRelativePath,
          mode: "write",
        });

        const [firstLock, secondLock] =
          fromResolved.realPath <= toResolved.realPath
            ? [fromResolved.realPath, toResolved.realPath]
            : [toResolved.realPath, fromResolved.realPath];

        const runRename = Effect.gen(function* () {
          const sourceStat = yield* Effect.tryPromise({
            try: () => NodeFSP.lstat(fromResolved.realPath),
            catch: (cause): LocalMirrorFileServiceError =>
              errnoCode(cause) === "ENOENT"
                ? new LocalMirrorWorkspaceFence.LocalMirrorFileNotFoundError({
                    workspaceRoot: input.workspaceRoot,
                    relativePath: input.fromRelativePath,
                  })
                : new LocalMirrorFileIoError({
                    workspaceRoot: input.workspaceRoot,
                    relativePath: input.fromRelativePath,
                    operation: "stat",
                    cause,
                  }),
          });

          if (sourceStat.isSymbolicLink()) {
            return yield* new LocalMirrorWorkspaceFence.LocalMirrorPathBlockedError({
              workspaceRoot: input.workspaceRoot,
              relativePath: input.fromRelativePath,
              reason: "symlink_not_allowed",
            });
          }

          if (input.expectedFromSha256 !== undefined && sourceStat.isFile()) {
            const current = yield* inspectExistingForCas(
              input.workspaceRoot,
              input.fromRelativePath,
            );

            if (current === null || current.sha256 !== input.expectedFromSha256) {
              return yield* new LocalMirrorConflictError({
                workspaceRoot: input.workspaceRoot,
                relativePath: input.fromRelativePath,
                expectedSha256: input.expectedFromSha256,
                remote: current,
              });
            }
          }

          const toParent = path.dirname(toResolved.realPath);
          yield* Effect.tryPromise({
            try: () => NodeFSP.mkdir(toParent, { recursive: true }),
            catch: (cause) =>
              new LocalMirrorFileIoError({
                workspaceRoot: input.workspaceRoot,
                relativePath: input.toRelativePath,
                operation: "mkdir",
                cause,
              }),
          });

          const recheckedDest = yield* fence.resolvePath({
            workspaceRoot: input.workspaceRoot,
            relativePath: input.toRelativePath,
            mode: "write",
          });

          const needsCaseStep = isCaseOnlyRename(fromResolved.realPath, recheckedDest.realPath);
          const tempToken = needsCaseStep ? yield* random.uuidV4() : "";

          yield* Effect.tryPromise({
            try: () =>
              renameCaseOnlyTwoStep(fromResolved.realPath, recheckedDest.realPath, {
                platform,
                createTempToken: () => tempToken,
              }),
            catch: (cause) =>
              new LocalMirrorFileIoError({
                workspaceRoot: input.workspaceRoot,
                relativePath: input.toRelativePath,
                operation: "rename",
                cause,
              }),
          });

          yield* markPackDirty(input.workspaceRoot, [input.fromRelativePath], "deleted");
          yield* markPackDirty(input.workspaceRoot, [input.toRelativePath], "modified");

          return { ok: true, op: "rename" } satisfies LocalMirrorOpsResponse;
        });

        if (firstLock === secondLock) {
          return yield* withPathLock(firstLock, runRename);
        }

        return yield* withPathLock(firstLock, withPathLock(secondLock, runRename));
      });

      const resolveEffectiveFilter =
        /* Shares the caller's manifest or pack span. */
        Effect.fnUntraced(function* (
          workspaceRoot: string,
          explicit?: LocalMirrorFilterOverrides,
        ): Effect.fn.Return<LocalMirrorFilterOverrides> {
          if (explicit !== undefined) {
            return normalizeLocalMirrorFilterOverrides(explicit);
          }

          if (Option.isSome(projectFilterResolver)) {
            return yield* projectFilterResolver.value.resolveForWorkspace(workspaceRoot);
          }

          return DEFAULT_LOCAL_MIRROR_FILTER_OVERRIDES;
        });

      const walkFilteredWorkspace =
        /* Shares the caller's manifest or pack span. */
        Effect.fnUntraced(function* (input: {
          readonly workspaceRoot: string;
          readonly maxBulkFileBytes: number;
          readonly filter: LocalMirrorFilterOverrides;
        }) {
          const authorized = yield* fence.authorizeWorkspaceRoot(input.workspaceRoot);

          interface ScannedFile {
            readonly relativePath: string;
            readonly absolutePath: string;
            readonly sizeBytes: number;
            readonly mtimeMs: number;
            readonly executable: boolean;
          }

          const dirs: Array<{ readonly relativePath: string; readonly mtimeMs: number }> = [];
          const files: ScannedFile[] = [];

          const symlinks: Array<{
            readonly relativePath: string;
            readonly target: string;
            readonly mtimeMs: number;
          }> = [];

          const skippedLargeFiles: LocalMirrorSkippedLargeFile[] = [];
          const skippedSymlinks: LocalMirrorSkippedSymlink[] = [];
          const seenCanonicalPaths = new Set<string>();

          yield* Effect.tryPromise({
            try: async () => {
              const stack: Array<{ readonly absDir: string; readonly relDir: string }> = [
                { absDir: authorized.realWorkspaceRoot, relDir: "" },
              ];

              while (stack.length > 0) {
                const current = stack.pop()!;
                let dirents: NodeFS.Dirent[];

                try {
                  dirents = await NodeFSP.readdir(current.absDir, { withFileTypes: true });
                } catch (error) {
                  if (errnoCode(error) === "ENOENT" || errnoCode(error) === "EACCES") continue;
                  throw error;
                }

                dirents.sort((a, b) => a.name.localeCompare(b.name));

                for (const dirent of dirents) {
                  const name = canonicalizeLocalMirrorPath(dirent.name);
                  const rel = current.relDir.length === 0 ? name : `${current.relDir}/${name}`;
                  const abs = path.join(current.absDir, dirent.name);

                  if (seenCanonicalPaths.has(rel)) continue;

                  if (dirent.isSymbolicLink()) {
                    if (isExcludedLocalMirrorPath(rel, input.filter)) continue;

                    let rawTarget: string;
                    let linkStat: NodeFS.Stats;

                    try {
                      [rawTarget, linkStat] = await Promise.all([
                        NodeFSP.readlink(abs),
                        NodeFSP.lstat(abs),
                      ]);
                    } catch {
                      continue;
                    }

                    if (!linkStat.isSymbolicLink()) continue;

                    const validated = validatePortableSymlinkTarget({
                      linkRelativePath: rel,
                      rawTarget,
                    });

                    if (!validated.ok) {
                      skippedSymlinks.push({ relativePath: rel, reason: validated.reason });
                      seenCanonicalPaths.add(rel);
                      continue;
                    }

                    // Verify chained symlinks cannot escape workspace root on disk.
                    let realEscapes = false;

                    try {
                      const targetReal = await NodeFSP.realpath(abs);

                      if (
                        !KnownWorkspaces.isWithinRoot(
                          path,
                          targetReal,
                          authorized.realWorkspaceRoot,
                        )
                      ) {
                        realEscapes = true;
                      }
                    } catch (error) {
                      const code = errnoCode(error);

                      if (code === "ELOOP") {
                        realEscapes = true;
                      }
                    }

                    if (realEscapes) {
                      skippedSymlinks.push({ relativePath: rel, reason: "escapes_root" });
                      seenCanonicalPaths.add(rel);
                      continue;
                    }

                    seenCanonicalPaths.add(rel);
                    symlinks.push({
                      relativePath: rel,
                      target: validated.portableTarget,
                      mtimeMs: linkStat.mtimeMs,
                    });
                    continue;
                  }

                  if (dirent.isDirectory()) {
                    if (isExcludedLocalMirrorDirectory(rel, input.filter)) continue;

                    let dirStat: NodeFS.Stats;

                    try {
                      dirStat = await NodeFSP.lstat(abs);
                    } catch {
                      continue;
                    }

                    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) continue;

                    seenCanonicalPaths.add(rel);
                    dirs.push({ relativePath: rel, mtimeMs: dirStat.mtimeMs });
                    stack.push({ absDir: abs, relDir: rel });
                    continue;
                  }

                  if (!dirent.isFile()) continue;

                  if (isExcludedLocalMirrorPath(rel, input.filter)) continue;

                  let fileStat: NodeFS.Stats;

                  try {
                    fileStat = await NodeFSP.lstat(abs);
                  } catch {
                    continue;
                  }

                  if (!fileStat.isFile() || fileStat.isSymbolicLink()) continue;

                  seenCanonicalPaths.add(rel);

                  if (fileStat.size > input.maxBulkFileBytes) {
                    skippedLargeFiles.push({
                      relativePath: rel,
                      sizeBytes: fileStat.size,
                      mtimeMs: fileStat.mtimeMs,
                    });
                    continue;
                  }

                  files.push({
                    relativePath: rel,
                    absolutePath: abs,
                    sizeBytes: fileStat.size,
                    mtimeMs: fileStat.mtimeMs,
                    executable: hasExecutableBit(fileStat.mode),
                  });
                }
              }
            },
            catch: (cause) =>
              new LocalMirrorFileIoError({
                workspaceRoot: input.workspaceRoot,
                relativePath: ".",
                operation: "readdir",
                cause,
              }),
          });

          dirs.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
          files.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
          symlinks.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
          skippedLargeFiles.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
          skippedSymlinks.sort((a, b) => a.relativePath.localeCompare(b.relativePath));

          return { authorized, dirs, files, symlinks, skippedLargeFiles, skippedSymlinks };
        });

      const scanManifest: LocalMirrorFileService["Service"]["scanManifest"] = Effect.fn(
        "LocalMirrorFileService.scanManifest",
      )(function* ({
        workspaceRoot,
        maxBulkFileBytes,
        summaryOnly,
        filterOverrides,
        safetyValveMaxFiles,
        safetyValveMaxBytes,
      }) {
        const limit = maxBulkFileBytes ?? LOCAL_MIRROR_DEFAULT_BULK_FILE_BYTES;
        const filter = yield* resolveEffectiveFilter(workspaceRoot, filterOverrides);

        const scanned = yield* walkFilteredWorkspace({
          workspaceRoot,
          maxBulkFileBytes: limit,
          filter,
        });

        const safetyLimits: Types.Mutable<
          NonNullable<Parameters<typeof computeLocalMirrorSafetyValve>[1]>
        > = {};

        if (safetyValveMaxFiles !== undefined) safetyLimits.maxFiles = safetyValveMaxFiles;

        if (safetyValveMaxBytes !== undefined) safetyLimits.maxBytes = safetyValveMaxBytes;

        if (summaryOnly === true) {
          const safetyValve = computeLocalMirrorSafetyValve(scanned.files, safetyLimits);

          const response: Types.Mutable<LocalMirrorManifestResponse> = {
            workspaceRoot,
            entries: [],
            skippedLargeFiles: scanned.skippedLargeFiles,
            totalFiles: safetyValve.totalFiles,
            totalBytes: safetyValve.totalBytes,
            safetyValve,
            appliedFilter: filter,
          };

          if (scanned.skippedSymlinks.length > 0) {
            response.skippedSymlinks = scanned.skippedSymlinks;
          }

          return response;
        }

        const entries: LocalMirrorManifestEntry[] = [
          ...scanned.dirs.map((dir) => ({
            kind: "dir" as const,
            relativePath: dir.relativePath,
            mtimeMs: dir.mtimeMs,
          })),
          ...scanned.symlinks.map((link) => ({
            kind: "symlink" as const,
            relativePath: link.relativePath,
            target: link.target,
            mtimeMs: link.mtimeMs,
          })),
        ];

        const hashedFiles: Array<{ readonly relativePath: string; readonly sizeBytes: number }> =
          [];

        let totalFiles = 0;
        let totalBytes = 0;

        const openFlags =
          NodeFS.constants.O_RDONLY |
          (NodeFS.constants.O_NOFOLLOW ?? 0) |
          (NodeFS.constants.O_NONBLOCK ?? 0);

        for (const file of scanned.files) {
          const hashed = yield* Effect.tryPromise({
            try: async () => {
              const handle = await NodeFSP.open(file.absolutePath, openFlags);

              try {
                const stat = await handle.stat();

                if (!stat.isFile() || stat.size > limit) return null;

                const sha256 = await hashFileHandle(handle);

                return {
                  kind: "file" as const,
                  relativePath: file.relativePath,
                  sha256,
                  sizeBytes: stat.size,
                  mtimeMs: stat.mtimeMs,
                  executable: hasExecutableBit(stat.mode),
                };
              } finally {
                await handle.close().catch(() => undefined);
              }
            },
            catch: (cause) =>
              errnoCode(cause) === "ENOENT" || errnoCode(cause) === "ELOOP"
                ? null
                : new LocalMirrorFileIoError({
                    workspaceRoot,
                    relativePath: file.relativePath,
                    operation: "read",
                    cause,
                  }),
          }).pipe(
            Effect.catchIf(
              (err): err is null => err === null,
              () => Effect.succeed(null),
            ),
          );

          if (hashed !== null) {
            entries.push(hashed);
            hashedFiles.push({ relativePath: hashed.relativePath, sizeBytes: hashed.sizeBytes });
            totalFiles += 1;
            totalBytes += hashed.sizeBytes;
          }
        }

        const safetyValve = computeLocalMirrorSafetyValve(hashedFiles, safetyLimits);

        const response: Types.Mutable<LocalMirrorManifestResponse> = {
          workspaceRoot,
          entries,
          skippedLargeFiles: scanned.skippedLargeFiles,
          totalFiles,
          totalBytes,
          safetyValve,
          appliedFilter: filter,
        };

        if (scanned.skippedSymlinks.length > 0) {
          response.skippedSymlinks = scanned.skippedSymlinks;
        }

        return response;
      });

      const resolveManifest: LocalMirrorFileService["Service"]["resolveManifest"] = Effect.fn(
        "LocalMirrorFileService.resolveManifest",
      )(function* (input) {
        // Fast path: when preflight safety-valve summaryOnly is requested on a clean warm workspace
        // under the safety limits, serve directly from warm pack metadata without re-walking disk.
        if (
          Option.isSome(packCache) &&
          input.summaryOnly === true &&
          input.filterOverrides === undefined &&
          input.maxBulkFileBytes === undefined
        ) {
          const warmMeta = yield* packCache.value.getWarmPackMeta(input.workspaceRoot);
          const maxFiles = input.safetyValveMaxFiles ?? LOCAL_MIRROR_SAFETY_VALVE_MAX_FILES;
          const maxBytes = input.safetyValveMaxBytes ?? LOCAL_MIRROR_SAFETY_VALVE_MAX_BYTES;

          if (
            warmMeta !== null &&
            warmMeta.totalFiles <= maxFiles &&
            warmMeta.totalBytes <= maxBytes
          ) {
            const manifestBody: Types.Mutable<LocalMirrorManifestResponse> = {
              workspaceRoot: input.workspaceRoot,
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

            return {
              manifest: manifestBody,
              warmPackWave1Shards: warmMeta.wave1Shards ?? LOCAL_MIRROR_DEFAULT_WAVE1_SHARDS,
            };
          }
        }

        const manifest = yield* scanManifest(input);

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
    }),
  );
