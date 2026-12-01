// @effect-diagnostics nodeBuiltinImport:off -- Computes streaming SHA-256 and reads <=64KB inline deltas from fenced file handles.
import * as NodeCrypto from "node:crypto";
import type * as NodeFSP from "node:fs/promises";

import {
  LOCAL_MIRROR_INLINE_DELTA_MAX_BYTES,
  LOCAL_MIRROR_WATCH_MAX_QUEUED_BYTES,
  LOCAL_MIRROR_WATCH_MAX_QUEUED_EVENTS,
  type LocalMirrorWatchServerMessage,
} from "@t3tools/contracts";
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
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as LocalMirrorWorkspaceFence from "./LocalMirrorWorkspaceFence.ts";

const HASH_CHUNK_BYTES = 64 * 1024;

export interface WorkspaceWatchInput {
  readonly watchId: string;
  readonly workspaceRoot: string;
  readonly paths?: readonly string[];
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

const make = Effect.fn("WorkspaceWatchService.make")(function* (
  options?: WorkspaceWatchServiceOptions,
) {
  const path = yield* Path.Path;
  const fence = yield* LocalMirrorWorkspaceFence.LocalMirrorWorkspaceFence;
  const watcher = options?.watcher ?? createNativeOrFallbackWorkspaceWatcher();
  const inlineDeltaMaxBytes = options?.inlineDeltaMaxBytes ?? LOCAL_MIRROR_INLINE_DELTA_MAX_BYTES;
  const maxQueuedEvents = options?.maxQueuedEvents ?? LOCAL_MIRROR_WATCH_MAX_QUEUED_EVENTS;
  const maxQueuedBytes = options?.maxQueuedBytes ?? LOCAL_MIRROR_WATCH_MAX_QUEUED_BYTES;

  const inspectChangedFile =
    /* Shares the watch subscription lifecycle; per-event spans add noise. */
    Effect.fnUntraced(function* (
      watchId: string,
      workspaceRoot: string,
      relativePath: string,
    ): Effect.fn.Return<LocalMirrorWatchServerMessage | null> {
      return yield* fence.openFile({ workspaceRoot, relativePath, mode: "read" }).pipe(
        Effect.flatMap((opened) =>
          Effect.gen(function* () {
            const executable = (opened.stat.mode & 0o111) !== 0;

            if (opened.stat.size <= inlineDeltaMaxBytes) {
              const bytes = yield* Effect.tryPromise({
                try: () => readUpTo(opened.handle, opened.stat.size),
                catch: () => null,
              });

              if (bytes === null) return null;

              const sha256 = NodeCrypto.createHash("sha256").update(bytes).digest("hex");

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
              sha256,
              sizeBytes: opened.stat.size,
              mtimeMs: opened.stat.mtimeMs,
              executable,
            } satisfies LocalMirrorWatchServerMessage;
          }),
        ),
        Effect.scoped,
        Effect.catchTags({
          LocalMirrorFileNotFoundError: () =>
            Effect.succeed<LocalMirrorWatchServerMessage>({
              type: "invalidate",
              watchId,
              relativePath,
              kind: "deleted",
            }),
          LocalMirrorPathBlockedError: () => Effect.succeed(null),
          LocalMirrorWorkspaceUnauthorizedError: () => Effect.succeed(null),
          LocalMirrorFenceOperationError: () => Effect.succeed(null),
        }),
        Effect.orElseSucceed(() => null),
      );
    });

  const watch: WorkspaceWatchService["Service"]["watch"] = Effect.fn("WorkspaceWatchService.watch")(
    function* ({ watchId, workspaceRoot, paths }) {
      const authorized = yield* fence.authorizeWorkspaceRoot(workspaceRoot);

      // Map watched directory -> tracked filenames -> workspace-relative path (null value = watch all files in dir).
      const watchedDirectories = new Map<string, Map<string, string> | null>();

      if (paths !== undefined && paths.length > 0) {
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
        }
      } else {
        watchedDirectories.set(authorized.realWorkspaceRoot, null);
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

      const handles: WorkspaceWatchHandle[] = [];

      for (const [dirPath, trackedFiles] of watchedDirectories.entries()) {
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
              .replace(/\\/g, "/");

            if (rel.length === 0 || rel.startsWith("../") || rel === "..") return;
            Queue.offerUnsafe(rawQueue, { kind: "file", relativePath: rel });
          },
          { recursive: trackedFiles === null },
        );

        handles.push(handle);
      }

      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          for (const handle of handles) {
            yield* Effect.promise(() => Promise.resolve(handle.close()).catch(() => undefined));
          }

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

          const message = yield* inspectChangedFile(watchId, workspaceRoot, item.relativePath);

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
    },
  );

  return WorkspaceWatchService.of({ watch });
});

export const layer = (options?: WorkspaceWatchServiceOptions) =>
  Layer.effect(WorkspaceWatchService, make(options));
