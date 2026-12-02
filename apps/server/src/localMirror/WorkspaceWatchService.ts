// @effect-diagnostics nodeBuiltinImport:off -- Computes streaming SHA-256, walks non-excluded dirs, and reads <=64KB inline deltas from fenced file handles.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";

import {
  DEFAULT_LOCAL_MIRROR_FILTER_OVERRIDES,
  LOCAL_MIRROR_INLINE_DELTA_MAX_BYTES,
  LOCAL_MIRROR_WATCH_MAX_QUEUED_BYTES,
  LOCAL_MIRROR_WATCH_MAX_QUEUED_EVENTS,
  type LocalMirrorFilterOverrides,
  type LocalMirrorWatchServerMessage,
} from "@t3tools/contracts";
import { compressZstdWithDictionary } from "@t3tools/shared/localMirrorDictDelta";
import {
  isExcludedLocalMirrorDirectory,
  isExcludedLocalMirrorPath,
  normalizeLocalMirrorFilterOverrides,
} from "@t3tools/shared/localMirrorFilter";
import {
  canonicalizeLocalMirrorPath,
  hasExecutableBit,
  validatePortableSymlinkTarget,
} from "@t3tools/shared/localMirrorFsTranslation";
import { isIgnoredLocalMirrorFileName } from "@t3tools/shared/localMirrorPath";
import { createNativeOrFallbackWorkspaceWatcher } from "@t3tools/shared/localMirrorNativeHelper";
import type {
  WorkspaceWatchEvent,
  WorkspaceWatchHandle,
  WorkspaceWatcher,
} from "@t3tools/shared/localMirrorWatcher";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as LocalMirrorProjectFilterResolver from "./LocalMirrorProjectFilterResolver.ts";
import * as LocalMirrorWorkspaceFence from "./LocalMirrorWorkspaceFence.ts";

const HASH_CHUNK_BYTES = 64 * 1024;
const MAX_KNOWN_BLOB_ENTRIES = 256;
const MAX_KNOWN_BLOB_FILE_BYTES = 1024 * 1024;
const MAX_KNOWN_BLOB_TOTAL_BYTES = 8 * 1024 * 1024;

interface CachedWatchBlob {
  readonly sha256: string;
  readonly bytes: Uint8Array;
}

class BoundedWatchBlobCache {
  private readonly entries = new Map<string, CachedWatchBlob>();
  private totalBytes = 0;

  get(relativePath: string): CachedWatchBlob | undefined {
    const existing = this.entries.get(relativePath);

    if (existing !== undefined) {
      // Refresh LRU position.
      this.entries.delete(relativePath);
      this.entries.set(relativePath, existing);
    }

    return existing;
  }

  set(relativePath: string, blob: CachedWatchBlob): void {
    if (blob.bytes.byteLength > MAX_KNOWN_BLOB_FILE_BYTES) {
      this.delete(relativePath);

      return;
    }

    this.delete(relativePath);
    this.entries.set(relativePath, blob);
    this.totalBytes += blob.bytes.byteLength;

    while (
      this.entries.size > MAX_KNOWN_BLOB_ENTRIES ||
      this.totalBytes > MAX_KNOWN_BLOB_TOTAL_BYTES
    ) {
      const oldestKey = this.entries.keys().next().value;

      if (oldestKey === undefined) break;
      this.delete(oldestKey);
    }
  }

  delete(relativePath: string): void {
    const existing = this.entries.get(relativePath);

    if (existing !== undefined) {
      this.totalBytes -= existing.bytes.byteLength;
      this.entries.delete(relativePath);
    }
  }
}

export interface WorkspaceWatchInput {
  readonly watchId: string;
  readonly workspaceRoot: string;
  readonly paths?: readonly string[];
  readonly supportsZstdDictDelta?: boolean;
  readonly filterOverrides?: LocalMirrorFilterOverrides;
}

export interface WorkspaceWatchServiceOptions {
  readonly watcher?: WorkspaceWatcher;
  readonly inlineDeltaMaxBytes?: number;
  readonly maxQueuedEvents?: number;
  readonly maxQueuedBytes?: number;
}

export class WorkspaceWatchService extends Context.Service<
  WorkspaceWatchService,
  {
    readonly watch: (
      input: WorkspaceWatchInput,
    ) => Effect.Effect<
      Stream.Stream<LocalMirrorWatchServerMessage, never>,
      LocalMirrorWorkspaceFence.LocalMirrorFenceError,
      Scope.Scope
    >;
  }
>()("wino/localMirror/WorkspaceWatchService") {}

async function readUpTo(handle: NodeFSP.FileHandle, size: number): Promise<Uint8Array> {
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

async function hashHandle(handle: NodeFSP.FileHandle): Promise<string> {
  const hash = NodeCrypto.createHash("sha256");
  const buffer = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
  let offset = 0;

  while (true) {
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);

    if (bytesRead === 0) break;
    hash.update(buffer.subarray(0, bytesRead));
    offset += bytesRead;
  }

  return hash.digest("hex");
}

function estimateMessageBytes(message: LocalMirrorWatchServerMessage): number {
  if (message.type === "delta") {
    return message.contentBase64.length + message.relativePath.length + 128;
  }

  return 128;
}

export const layer = (options?: WorkspaceWatchServiceOptions) =>
  Layer.effect(
    WorkspaceWatchService,
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fence = yield* LocalMirrorWorkspaceFence.LocalMirrorWorkspaceFence;

      const projectFilterResolver = yield* Effect.serviceOption(
        LocalMirrorProjectFilterResolver.LocalMirrorProjectFilterResolver,
      );

      const watcher = options?.watcher ?? createNativeOrFallbackWorkspaceWatcher();

      const inlineDeltaMaxBytes =
        options?.inlineDeltaMaxBytes ?? LOCAL_MIRROR_INLINE_DELTA_MAX_BYTES;

      const maxQueuedEvents = options?.maxQueuedEvents ?? LOCAL_MIRROR_WATCH_MAX_QUEUED_EVENTS;
      const maxQueuedBytes = options?.maxQueuedBytes ?? LOCAL_MIRROR_WATCH_MAX_QUEUED_BYTES;

      const collectNonExcludedDirs = async (
        realWorkspaceRoot: string,
        startDir: string,
        startRel: string,
        filter: LocalMirrorFilterOverrides,
      ): Promise<readonly string[]> => {
        const collected: string[] = [startDir];

        const stack: Array<{ readonly abs: string; readonly rel: string }> = [
          { abs: startDir, rel: startRel },
        ];

        while (stack.length > 0) {
          const current = stack.pop()!;
          let dirents;

          try {
            dirents = await NodeFSP.readdir(current.abs, { withFileTypes: true });
          } catch {
            continue;
          }

          for (const dirent of dirents) {
            if (!dirent.isDirectory() || dirent.isSymbolicLink()) continue;
            const name = dirent.name.normalize("NFC");
            const rel = current.rel.length === 0 ? name : `${current.rel}/${name}`;

            if (isExcludedLocalMirrorDirectory(rel, filter)) continue;

            const abs = path.join(current.abs, dirent.name);
            collected.push(abs);
            stack.push({ abs, rel });
          }
        }

        return collected.filter(
          (dir) => dir === realWorkspaceRoot || dir.startsWith(`${realWorkspaceRoot}${path.sep}`),
        );
      };

      const inspectChangedEntry =
        /* Shares the watch subscription lifecycle; per-event spans add noise. */
        Effect.fnUntraced(function* (
          watchId: string,
          workspaceRoot: string,
          relativePath: string,
          knownBlobs: BoundedWatchBlobCache | null,
          filter: LocalMirrorFilterOverrides,
          onDirectoryDiscovered?: (absDir: string, relDir: string) => Effect.Effect<void>,
        ): Effect.fn.Return<LocalMirrorWatchServerMessage | null> {
          const resolved = yield* fence
            .resolvePath({ workspaceRoot, relativePath, mode: "stat" })
            .pipe(Effect.orElseSucceed(() => null));

          if (resolved === null) return null;

          if (resolved.isSymlink) {
            if (resolved.symlinkTarget === undefined) return null;

            const validated = validatePortableSymlinkTarget({
              linkRelativePath: relativePath,
              rawTarget: resolved.symlinkTarget,
            });

            if (!validated.ok) return null;

            return {
              type: "invalidate",
              watchId,
              relativePath: canonicalizeLocalMirrorPath(relativePath),
              kind: "modified",
              entryKind: "symlink",
              symlinkTarget: validated.portableTarget,
            } satisfies LocalMirrorWatchServerMessage;
          }

          const statResult = yield* Effect.promise(() =>
            NodeFSP.lstat(resolved.realPath).catch(() => null),
          );

          if (statResult === null) {
            knownBlobs?.delete(relativePath);

            return {
              type: "invalidate",
              watchId,
              relativePath,
              kind: "deleted",
            } satisfies LocalMirrorWatchServerMessage;
          }

          if (statResult.isDirectory()) {
            if (
              onDirectoryDiscovered !== undefined &&
              !isExcludedLocalMirrorDirectory(relativePath, filter)
            ) {
              yield* onDirectoryDiscovered(resolved.realPath, relativePath);
            }

            return {
              type: "invalidate",
              watchId,
              relativePath,
              kind: "modified",
              entryKind: "dir",
            } satisfies LocalMirrorWatchServerMessage;
          }

          return yield* fence.openFile({ workspaceRoot, relativePath, mode: "read" }).pipe(
            Effect.flatMap((opened) =>
              Effect.gen(function* () {
                const executable = hasExecutableBit(opened.stat.mode);
                const priorBlob = knownBlobs?.get(relativePath);

                const canReadForInlineOrDict =
                  opened.stat.size <= inlineDeltaMaxBytes ||
                  (knownBlobs !== null &&
                    priorBlob !== undefined &&
                    opened.stat.size <= MAX_KNOWN_BLOB_FILE_BYTES);

                if (canReadForInlineOrDict) {
                  const bytes = yield* Effect.tryPromise({
                    try: () => readUpTo(opened.handle, opened.stat.size),
                    catch: () => null,
                  });

                  if (bytes === null) return null;

                  const sha256 = NodeCrypto.createHash("sha256").update(bytes).digest("hex");

                  if (
                    knownBlobs !== null &&
                    priorBlob !== undefined &&
                    priorBlob.sha256 !== sha256 &&
                    bytes.byteLength > 0
                  ) {
                    const deltaBytes = yield* Effect.tryPromise({
                      try: () => compressZstdWithDictionary(bytes, priorBlob.bytes, { level: 3 }),
                      catch: () => null,
                    });

                    knownBlobs.set(relativePath, { sha256, bytes });

                    if (
                      deltaBytes !== null &&
                      deltaBytes.byteLength <= inlineDeltaMaxBytes &&
                      deltaBytes.byteLength < bytes.byteLength
                    ) {
                      return {
                        type: "delta",
                        watchId,
                        relativePath,
                        sha256,
                        baseSha256: priorBlob.sha256,
                        sizeBytes: bytes.byteLength,
                        mtimeMs: opened.stat.mtimeMs,
                        executable,
                        encoding: "zstd-dict",
                        contentBase64: Buffer.from(deltaBytes).toString("base64"),
                      } satisfies LocalMirrorWatchServerMessage;
                    }
                  } else {
                    knownBlobs?.set(relativePath, { sha256, bytes });
                  }

                  if (bytes.byteLength <= inlineDeltaMaxBytes) {
                    return {
                      type: "delta",
                      watchId,
                      relativePath,
                      sha256,
                      sizeBytes: bytes.byteLength,
                      mtimeMs: opened.stat.mtimeMs,
                      executable,
                      encoding: "raw",
                      contentBase64: Buffer.from(bytes).toString("base64"),
                    } satisfies LocalMirrorWatchServerMessage;
                  }

                  return {
                    type: "invalidate",
                    watchId,
                    relativePath,
                    kind: "modified",
                    entryKind: "file",
                    sha256,
                    sizeBytes: bytes.byteLength,
                    mtimeMs: opened.stat.mtimeMs,
                    executable,
                  } satisfies LocalMirrorWatchServerMessage;
                }

                knownBlobs?.delete(relativePath);

                const sha256 = yield* Effect.tryPromise({
                  try: () => hashHandle(opened.handle),
                  catch: () => null,
                });

                if (sha256 === null) return null;

                return {
                  type: "invalidate",
                  watchId,
                  relativePath,
                  kind: "modified",
                  entryKind: "file",
                  sha256,
                  sizeBytes: opened.stat.size,
                  mtimeMs: opened.stat.mtimeMs,
                  executable,
                } satisfies LocalMirrorWatchServerMessage;
              }),
            ),
            Effect.scoped,
            Effect.catchTags({
              LocalMirrorFileNotFoundError: () => {
                knownBlobs?.delete(relativePath);

                return Effect.succeed<LocalMirrorWatchServerMessage>({
                  type: "invalidate",
                  watchId,
                  relativePath,
                  kind: "deleted",
                });
              },
              LocalMirrorPathBlockedError: () => Effect.succeed(null),
              LocalMirrorWorkspaceUnauthorizedError: () => Effect.succeed(null),
              LocalMirrorFenceOperationError: () => Effect.succeed(null),
            }),
            Effect.orElseSucceed(() => null),
          );
        });

      const watch: WorkspaceWatchService["Service"]["watch"] = Effect.fn(
        "WorkspaceWatchService.watch",
      )(function* ({ watchId, workspaceRoot, paths, supportsZstdDictDelta, filterOverrides }) {
        const authorized = yield* fence.authorizeWorkspaceRoot(workspaceRoot);
        const isFullWorkspaceWatch = paths === undefined || paths.length === 0;
        const knownBlobs = supportsZstdDictDelta === true ? new BoundedWatchBlobCache() : null;

        const effectiveFilter: LocalMirrorFilterOverrides =
          filterOverrides !== undefined
            ? normalizeLocalMirrorFilterOverrides(filterOverrides)
            : Option.isSome(projectFilterResolver)
              ? yield* projectFilterResolver.value.resolveForWorkspace(workspaceRoot)
              : DEFAULT_LOCAL_MIRROR_FILTER_OVERRIDES;

        // Map watched directory -> tracked filenames -> workspace-relative path (null value = watch all files in dir).
        const watchedDirectories = new Map<string, Map<string, string> | null>();

        if (!isFullWorkspaceWatch) {
          for (const relativePath of paths) {
            const resolved = yield* fence.resolvePath({
              workspaceRoot,
              relativePath,
              mode: "stat",
            });

            const parentDir = path.dirname(resolved.realPath);
            const fileName = path.basename(resolved.realPath);

            let tracked = watchedDirectories.get(parentDir);

            if (tracked === undefined) {
              tracked = new Map();
              watchedDirectories.set(parentDir, tracked);
            }

            if (tracked !== null) {
              tracked.set(fileName, relativePath);
            }

            // Seed initial known blob so the very first remote edit can emit a zstd-dict delta.
            if (knownBlobs !== null) {
              yield* fence.openFile({ workspaceRoot, relativePath, mode: "read" }).pipe(
                Effect.flatMap((opened) =>
                  opened.stat.size <= MAX_KNOWN_BLOB_FILE_BYTES
                    ? Effect.tryPromise({
                        try: () => readUpTo(opened.handle, opened.stat.size),
                        catch: () => null,
                      }).pipe(
                        Effect.tap((bytes) =>
                          Effect.sync(() => {
                            if (bytes !== null) {
                              const sha256 = NodeCrypto.createHash("sha256")
                                .update(bytes)
                                .digest("hex");

                              knownBlobs.set(relativePath, { sha256, bytes });
                            }
                          }),
                        ),
                      )
                    : Effect.void,
                ),
                Effect.scoped,
                Effect.ignore,
              );
            }
          }
        } else {
          const dirs = yield* Effect.promise(() =>
            collectNonExcludedDirs(
              authorized.realWorkspaceRoot,
              authorized.realWorkspaceRoot,
              "",
              effectiveFilter,
            ),
          );

          for (const dir of dirs) {
            watchedDirectories.set(dir, null);
          }
        }

        type RawNotification =
          | { readonly kind: "file"; readonly relativePath: string }
          | { readonly kind: "overflow"; readonly reason: "watcher_overflow" | "watcher_error" };

        const rawQueue = yield* Queue.unbounded<RawNotification>();
        const outQueue = yield* Queue.unbounded<LocalMirrorWatchServerMessage>();
        let queuedEvents = 0;
        let queuedBytes = 0;

        const emitOutbound =
          /* Per-event queue offer runs inside the watch fiber's lifecycle. */
          Effect.fnUntraced(function* (message: LocalMirrorWatchServerMessage) {
            const size = estimateMessageBytes(message);

            if (queuedEvents + 1 > maxQueuedEvents || queuedBytes + size > maxQueuedBytes) {
              yield* Queue.clear(outQueue);
              queuedEvents = 0;
              queuedBytes = 0;

              const rescan: LocalMirrorWatchServerMessage = {
                type: "rescan_required",
                watchId,
                reason: "backpressure",
              };

              yield* Queue.offer(outQueue, rescan);
              queuedEvents = 1;
              queuedBytes = estimateMessageBytes(rescan);

              return;
            }

            yield* Queue.offer(outQueue, message);
            queuedEvents += 1;
            queuedBytes += size;
          });

        const activeHandles = new Map<string, WorkspaceWatchHandle>();

        const attachDirWatcher = (dirPath: string, trackedFiles: Map<string, string> | null) => {
          if (activeHandles.has(dirPath)) return;

          const handle = watcher.watchDirectory(
            dirPath,
            (event: WorkspaceWatchEvent) => {
              if (event.kind === "overflow") {
                Queue.offerUnsafe(rawQueue, { kind: "overflow", reason: event.reason });

                return;
              }

              const baseName = path.basename(event.fileName);

              if (isIgnoredLocalMirrorFileName(baseName)) return;

              if (trackedFiles !== null) {
                const matchedRelative = trackedFiles.get(baseName);

                if (matchedRelative === undefined) return;
                Queue.offerUnsafe(rawQueue, { kind: "file", relativePath: matchedRelative });

                return;
              }

              const candidateAbs = path.join(dirPath, event.fileName);

              const rel = path
                .relative(authorized.realWorkspaceRoot, candidateAbs)
                .replace(/\\/g, "/")
                .normalize("NFC");

              if (rel.length === 0 || rel.startsWith("../") || rel === "..") return;

              if (isExcludedLocalMirrorPath(rel, effectiveFilter)) return;

              Queue.offerUnsafe(rawQueue, { kind: "file", relativePath: rel });
            },
            { recursive: false },
          );

          activeHandles.set(dirPath, handle);
        };

        for (const [dirPath, trackedFiles] of watchedDirectories.entries()) {
          attachDirWatcher(dirPath, trackedFiles);
        }

        const onDirectoryDiscovered = isFullWorkspaceWatch
          ? (absDir: string, relDir: string) =>
              Effect.promise(() =>
                collectNonExcludedDirs(
                  authorized.realWorkspaceRoot,
                  absDir,
                  relDir,
                  effectiveFilter,
                ),
              ).pipe(
                Effect.tap((subDirs) =>
                  Effect.sync(() => {
                    for (const sub of subDirs) attachDirWatcher(sub, null);
                  }),
                ),
                Effect.asVoid,
              )
          : undefined;

        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            for (const handle of activeHandles.values()) {
              yield* Effect.promise(() => Promise.resolve(handle.close()).catch(() => undefined));
            }

            activeHandles.clear();
            yield* Queue.shutdown(rawQueue);
            yield* Queue.shutdown(outQueue);
          }),
        );

        yield* Effect.forever(
          Effect.gen(function* () {
            const item = yield* Queue.take(rawQueue);

            if (item.kind === "overflow") {
              yield* emitOutbound({
                type: "rescan_required",
                watchId,
                reason: item.reason,
              });

              return;
            }

            const message = yield* inspectChangedEntry(
              watchId,
              workspaceRoot,
              item.relativePath,
              knownBlobs,
              effectiveFilter,
              onDirectoryDiscovered,
            );

            if (message !== null) {
              yield* emitOutbound(message);
            }
          }),
        ).pipe(Effect.ignoreCause, Effect.forkScoped);

        return Stream.fromQueue(outQueue).pipe(
          Stream.tap((message) =>
            Effect.sync(() => {
              queuedEvents = Math.max(0, queuedEvents - 1);
              queuedBytes = Math.max(0, queuedBytes - estimateMessageBytes(message));
            }),
          ),
        );
      });

      return WorkspaceWatchService.of({ watch });
    }),
  );
