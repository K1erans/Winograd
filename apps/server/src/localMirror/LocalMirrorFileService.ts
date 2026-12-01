// @effect-diagnostics nodeBuiltinImport:off -- Needs O_NOFOLLOW/O_NONBLOCK file handles, streaming SHA-256, chmod, and atomic rename.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";

import {
  LOCAL_MIRROR_IF_MATCH_NONE,
  LOCAL_MIRROR_MAX_SINGLE_FILE_BYTES,
  LocalMirrorFileMetadataSchema,
  LocalMirrorIfMatch,
  type LocalMirrorFileMetadata,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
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
      "open",
      "read",
      "write",
      "stat",
      "chmod",
      "rename",
      "stream",
    ]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Local Mirror file '${this.operation}' failed for '${this.relativePath}'.`;
  }
}

export type LocalMirrorFileServiceError =
  | LocalMirrorWorkspaceFence.LocalMirrorFenceError
  | LocalMirrorFileTooLargeError
  | LocalMirrorConflictError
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
      readonly bodyStream: Stream.Stream<Uint8Array, E>;
    }) => Effect.Effect<LocalMirrorFileMetadata, LocalMirrorFileServiceError>;
  }
>()("wino/localMirror/LocalMirrorFileService") {}

function errnoCode(cause: unknown): string | undefined {
  return Predicate.isObject(cause) && "code" in cause && Predicate.isString(cause.code)
    ? cause.code
    : undefined;
}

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

const make = Effect.fn("LocalMirrorFileService.make")(function* (
  options?: LocalMirrorFileServiceOptions,
) {
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const config = yield* ServerConfig.ServerConfig;
  const fence = yield* LocalMirrorWorkspaceFence.LocalMirrorWorkspaceFence;
  const random = yield* SecureRandom.SecureRandom;
  const maxSingleFileBytes = options?.maxSingleFileBytes ?? LOCAL_MIRROR_MAX_SINGLE_FILE_BYTES;
  const stagingDir = path.join(config.baseDir, "caches", "local-mirror-stage");
  const pathLocks = new Map<string, { readonly semaphore: Semaphore.Semaphore; waiters: number }>();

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

    const executable = (stat.mode & 0o111) !== 0;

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
              executable: (opened.stat.mode & 0o111) !== 0,
            })),
          ),
        ),
        Effect.scoped,
        Effect.catchTags({
          LocalMirrorFileNotFoundError: () => Effect.succeed(null),
        }),
      );
    });

  const writeFile: LocalMirrorFileService["Service"]["writeFile"] = Effect.fn(
    "LocalMirrorFileService.writeFile",
  )(function* ({ workspaceRoot, relativePath, ifMatch, executable, bodyStream }) {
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

          // Try atomic rename from off-tree staging dir; fall back to same-dir staging only on EXDEV.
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
            sizeBytes: totalBytes,
            mtimeMs: finalStat.mtimeMs,
            executable: platform === "win32" ? effectiveExecutable : (finalStat.mode & 0o111) !== 0,
          } satisfies LocalMirrorFileMetadata;
        }),
      );
    }).pipe(Effect.scoped, Effect.ensuring(removePathQuietly(stagePath)));
  });

  return LocalMirrorFileService.of({
    readFile,
    writeFile,
  });
});

export const layer = (options?: LocalMirrorFileServiceOptions) =>
  Layer.effect(LocalMirrorFileService, make(options));
