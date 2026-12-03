// @effect-diagnostics nodeBuiltinImport:off -- Uses NodeFSP.lstat for watch event inspection alongside fenced file handles.
import * as NodeFSP from "node:fs/promises";

import * as C from "@t3tools/contracts";
import { compressZstdWithDictionary } from "@t3tools/shared/localMirrorDictDelta";
import {
  isExcludedLocalMirrorDirectory,
  isExcludedLocalMirrorPath,
} from "@t3tools/shared/localMirrorFilter";
import {
  canonicalizeLocalMirrorPath,
  hasExecutableBit,
  validatePortableSymlinkTarget,
} from "@t3tools/shared/localMirrorFsTranslation";
import { createNativeOrFallbackWorkspaceWatcher } from "@t3tools/shared/localMirrorNativeHelper";
import { isIgnoredLocalMirrorFileName } from "@t3tools/shared/localMirrorPath";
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

import * as FilterResolver from "./LocalMirrorProjectFilterResolver.ts";
import * as Fence from "./LocalMirrorWorkspaceFence.ts";
import {
  hashFileHandle,
  readHandleAllBytes,
  scanFencedWorkspace,
  sha256Hex,
} from "./LocalMirrorWorkspaceScanner.ts";

const MAX_BLOBS = 256;
const MAX_BLOB_FILE = 1024 * 1024;
const MAX_BLOB_TOTAL = 8 * 1024 * 1024;
const MAX_PENDING_PATHS = 4096;

interface BlobCache {
  readonly get: (k: string) => { readonly sha256: string; readonly bytes: Uint8Array } | undefined;
  readonly set: (k: string, sha256: string, bytes: Uint8Array) => void;
  readonly del: (k: string) => void;
}

function makeBlobCache(): BlobCache {
  const m = new Map<string, { readonly sha256: string; readonly bytes: Uint8Array }>();
  let total = 0;

  const del = (k: string) => {
    const e = m.get(k);

    if (e) {
      total -= e.bytes.byteLength;
      m.delete(k);
    }
  };

  return {
    get: (k) => {
      const e = m.get(k);

      if (e) {
        m.delete(k);
        m.set(k, e);
      }

      return e;
    },
    set: (k, sha256, bytes) => {
      del(k);

      if (bytes.byteLength > MAX_BLOB_FILE) return;
      m.set(k, { sha256, bytes });
      total += bytes.byteLength;

      while (m.size > MAX_BLOBS || total > MAX_BLOB_TOTAL) {
        const old = m.keys().next().value;

        if (old === undefined) break;
        const prev = m.get(old);

        if (prev) {
          total -= prev.bytes.byteLength;
          m.delete(old);
        }
      }
    },
    del,
  };
}

export interface WorkspaceWatchInput {
  readonly watchId: string;
  readonly workspaceRoot: string;
  readonly paths?: readonly string[];
  readonly supportsZstdDictDelta?: boolean;
  readonly filterOverrides?: C.LocalMirrorFilterOverrides;
  readonly pathsOnly?: boolean;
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
      Stream.Stream<C.LocalMirrorWatchServerMessage, never>,
      Fence.LocalMirrorFenceError,
      Scope.Scope
    >;
  }
>()("wino/localMirror/WorkspaceWatchService") {}

const msgBytes = (m: C.LocalMirrorWatchServerMessage) =>
  m.type === "delta" ? m.contentBase64.length + m.relativePath.length + 128 : 128;

interface RootHub {
  readonly handles: Map<string, WorkspaceWatchHandle>;
  readonly subs: Set<(dir: string, ev: WorkspaceWatchEvent) => void>;
}

const make = Effect.fnUntraced(function* (options?: WorkspaceWatchServiceOptions) {
  const path = yield* Path.Path;
  const fence = yield* Fence.LocalMirrorWorkspaceFence;
  const filterRes = yield* Effect.serviceOption(FilterResolver.LocalMirrorProjectFilterResolver);
  const watcher = options?.watcher ?? createNativeOrFallbackWorkspaceWatcher();
  const inlineMax = options?.inlineDeltaMaxBytes ?? C.LOCAL_MIRROR_INLINE_DELTA_MAX_BYTES;
  const maxEvents = options?.maxQueuedEvents ?? C.LOCAL_MIRROR_WATCH_MAX_QUEUED_EVENTS;
  const maxBytes = options?.maxQueuedBytes ?? C.LOCAL_MIRROR_WATCH_MAX_QUEUED_BYTES;

  // Ref-counted OS directory watch fan-out per realWorkspaceRoot (Audit 2 M10).
  const rootHubs = new Map<string, RootHub>();

  const attachHub = (hub: RootHub, dir: string) => {
    if (!hub.handles.has(dir))
      hub.handles.set(
        dir,
        watcher.watchDirectory(
          dir,
          (ev) => {
            for (const fn of hub.subs) fn(dir, ev);
          },
          { recursive: false },
        ),
      );
  };

  const pruneSubtree = (handles: Map<string, WorkspaceWatchHandle>, absDir: string) => {
    const prefix = `${absDir}${path.sep}`;

    for (const [d, h] of handles)
      if (d === absDir || d.startsWith(prefix)) {
        handles.delete(d);
        void Promise.resolve(h.close()).catch(() => undefined);
      }
  };

  const inspectEntry = Effect.fnUntraced(function* (
    watchId: string,
    workspaceRoot: string,
    rel: string,
    blobs: BlobCache | null,
    filter: C.LocalMirrorFilterOverrides,
    pathsOnly: boolean,
    onDir?: (abs: string, relDir: string) => Effect.Effect<void>,
    onDel?: (abs: string) => void,
  ): Effect.fn.Return<C.LocalMirrorWatchServerMessage | null> {
    const res = yield* fence
      .resolvePath({ workspaceRoot, relativePath: rel, mode: "stat" })
      .pipe(Effect.orElseSucceed(() => null));

    if (!res) return null;

    if (res.isSymlink) {
      if (!res.symlinkTarget) return null;

      const v = validatePortableSymlinkTarget({
        linkRelativePath: rel,
        rawTarget: res.symlinkTarget,
      });

      return v.ok
        ? {
            type: "invalidate",
            watchId,
            relativePath: canonicalizeLocalMirrorPath(rel),
            kind: "modified",
            entryKind: "symlink",
            symlinkTarget: v.portableTarget,
          }
        : null;
    }

    const st = yield* Effect.promise(() => NodeFSP.lstat(res.realPath).catch(() => null));

    if (!st) {
      blobs?.del(rel);
      onDel?.(res.realPath);

      return { type: "invalidate", watchId, relativePath: rel, kind: "deleted" };
    }

    if (st.isDirectory()) {
      if (onDir && !isExcludedLocalMirrorDirectory(rel, filter)) yield* onDir(res.realPath, rel);

      return {
        type: "invalidate",
        watchId,
        relativePath: rel,
        kind: "modified",
        entryKind: "dir",
      };
    }

    if (pathsOnly)
      return {
        type: "invalidate",
        watchId,
        relativePath: rel,
        kind: "modified",
        entryKind: "file",
      };

    const fileInv = (
      sha256: string,
      sizeBytes: number,
      mtimeMs: number,
      executable: boolean,
    ): C.LocalMirrorWatchServerMessage => ({
      type: "invalidate",
      watchId,
      relativePath: rel,
      kind: "modified",
      entryKind: "file",
      sha256,
      sizeBytes,
      mtimeMs,
      executable,
    });

    return yield* fence.openFile({ workspaceRoot, relativePath: rel, mode: "read" }).pipe(
      Effect.flatMap((o) =>
        Effect.gen(function* () {
          const exec = hasExecutableBit(o.stat.mode);
          const prior = blobs?.get(rel);

          if (o.stat.size <= inlineMax || (blobs && prior && o.stat.size <= MAX_BLOB_FILE)) {
            const bytes = yield* Effect.tryPromise({
              try: () => readHandleAllBytes(o.handle, o.stat.size),
              catch: () => null,
            });

            if (!bytes) return null;
            const sha = sha256Hex(bytes);

            if (blobs && prior && prior.sha256 !== sha && bytes.byteLength > 0) {
              const delta = yield* Effect.tryPromise({
                try: () => compressZstdWithDictionary(bytes, prior.bytes, { level: 3 }),
                catch: () => null,
              });

              blobs.set(rel, sha, bytes);

              if (delta && delta.byteLength <= inlineMax && delta.byteLength < bytes.byteLength)
                return {
                  type: "delta",
                  watchId,
                  relativePath: rel,
                  sha256: sha,
                  baseSha256: prior.sha256,
                  sizeBytes: bytes.byteLength,
                  mtimeMs: o.stat.mtimeMs,
                  executable: exec,
                  encoding: "zstd-dict",
                  contentBase64: Buffer.from(delta).toString("base64"),
                } satisfies C.LocalMirrorWatchServerMessage;
            } else blobs?.set(rel, sha, bytes);

            return bytes.byteLength <= inlineMax
              ? ({
                  type: "delta",
                  watchId,
                  relativePath: rel,
                  sha256: sha,
                  sizeBytes: bytes.byteLength,
                  mtimeMs: o.stat.mtimeMs,
                  executable: exec,
                  encoding: "raw",
                  contentBase64: Buffer.from(bytes).toString("base64"),
                } satisfies C.LocalMirrorWatchServerMessage)
              : fileInv(sha, bytes.byteLength, o.stat.mtimeMs, exec);
          }

          blobs?.del(rel);

          const sha = yield* Effect.tryPromise({
            try: () => hashFileHandle(o.handle),
            catch: () => null,
          });

          return sha ? fileInv(sha, o.stat.size, o.stat.mtimeMs, exec) : null;
        }),
      ),
      Effect.scoped,
      Effect.catchTags({
        LocalMirrorFileNotFoundError: () => {
          blobs?.del(rel);

          return Effect.succeed<C.LocalMirrorWatchServerMessage>({
            type: "invalidate",
            watchId,
            relativePath: rel,
            kind: "deleted",
          });
        },
      }),
      Effect.orElseSucceed(() => null),
    );
  });

  const watch: WorkspaceWatchService["Service"]["watch"] = Effect.fn("WorkspaceWatchService.watch")(
    function* ({
      watchId,
      workspaceRoot,
      paths,
      supportsZstdDictDelta,
      filterOverrides,
      pathsOnly,
    }) {
      const auth = yield* fence.authorizeWorkspaceRoot(workspaceRoot);
      const isFull = !paths?.length;
      const isPathsOnly = pathsOnly === true;
      const blobs = !isPathsOnly && supportsZstdDictDelta ? makeBlobCache() : null;

      const filter = yield* FilterResolver.resolveOptionalFilter(
        filterRes,
        workspaceRoot,
        filterOverrides,
      );

      const pending = new Set<string>();
      let overflow: "watcher_overflow" | "watcher_error" | null = null;
      const wake = yield* Queue.unbounded<void>();
      const out = yield* Queue.unbounded<C.LocalMirrorWatchServerMessage>();
      let qEvents = 0;
      let qBytes = 0;

      const pushPath = (rel: string) => {
        if (pending.size >= MAX_PENDING_PATHS) {
          pending.clear();
          overflow = "watcher_overflow";
        } else pending.add(rel);
        Queue.offerUnsafe(wake, undefined);
      };

      const pushOverflow = (r: "watcher_overflow" | "watcher_error") => {
        overflow = r;
        Queue.offerUnsafe(wake, undefined);
      };

      const emit = Effect.fnUntraced(function* (msg: C.LocalMirrorWatchServerMessage) {
        const size = msgBytes(msg);

        if (qEvents + 1 > maxEvents || qBytes + size > maxBytes) {
          yield* Queue.clear(out);

          const r: C.LocalMirrorWatchServerMessage = {
            type: "rescan_required",
            watchId,
            reason: "backpressure",
          };

          yield* Queue.offer(out, r);
          qEvents = 1;
          qBytes = msgBytes(r);

          return;
        }

        yield* Queue.offer(out, msg);
        qEvents++;
        qBytes += size;
      });

      let handles: Map<string, WorkspaceWatchHandle>;
      let hub: RootHub | null = null;
      let hubSub: ((dir: string, ev: WorkspaceWatchEvent) => void) | null = null;

      if (!isFull) {
        const dirs = new Map<string, Map<string, string>>();

        for (const rel of paths!) {
          const res = yield* fence.resolvePath({ workspaceRoot, relativePath: rel, mode: "stat" });
          const dir = path.dirname(res.realPath);
          let tracked = dirs.get(dir);

          if (!tracked) dirs.set(dir, (tracked = new Map()));
          tracked.set(path.basename(res.realPath), rel);

          if (blobs) {
            yield* fence.openFile({ workspaceRoot, relativePath: rel, mode: "read" }).pipe(
              Effect.flatMap((o) =>
                o.stat.size <= MAX_BLOB_FILE
                  ? Effect.tryPromise({
                      try: () => readHandleAllBytes(o.handle, o.stat.size),
                      catch: () => null,
                    }).pipe(
                      Effect.tap((b) =>
                        Effect.sync(() => {
                          if (b) blobs.set(rel, sha256Hex(b), b);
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

        handles = new Map();

        for (const [dir, tracked] of dirs) {
          handles.set(
            dir,
            watcher.watchDirectory(
              dir,
              (ev) => {
                if (ev.kind === "overflow") return pushOverflow(ev.reason);
                const base = path.basename(ev.fileName);
                const matched = !isIgnoredLocalMirrorFileName(base) ? tracked.get(base) : undefined;

                if (matched) pushPath(matched);
              },
              { recursive: false },
            ),
          );
        }
      } else {
        hub = rootHubs.get(auth.realWorkspaceRoot) ?? null;

        if (!hub)
          rootHubs.set(auth.realWorkspaceRoot, (hub = { handles: new Map(), subs: new Set() }));
        handles = hub.handles;
        hubSub = (dir, ev) => {
          if (ev.kind === "overflow") return pushOverflow(ev.reason);

          if (isIgnoredLocalMirrorFileName(path.basename(ev.fileName))) return;

          const rel = path
            .relative(auth.realWorkspaceRoot, path.join(dir, ev.fileName))
            .replace(/\\/g, "/")
            .normalize("NFC");

          if (
            rel &&
            !rel.startsWith("../") &&
            rel !== ".." &&
            !isExcludedLocalMirrorPath(rel, filter)
          )
            pushPath(rel);
        };

        hub.subs.add(hubSub);

        const s = yield* scanFencedWorkspace({
          path,
          fence,
          realWorkspaceRoot: auth.realWorkspaceRoot,
          filter,
          includeFiles: false,
          includeSymlinks: false,
        }).pipe(Effect.orElseSucceed(() => null));

        attachHub(hub, auth.realWorkspaceRoot);

        for (const d of s?.dirs ?? []) attachHub(hub, d.absolutePath);
      }

      const onDir =
        isFull && hub
          ? (absDir: string, relDir: string) =>
              scanFencedWorkspace({
                path,
                fence,
                realWorkspaceRoot: auth.realWorkspaceRoot,
                filter,
                startDir: absDir,
                startRel: relDir,
                includeFiles: true,
                includeSymlinks: true,
              }).pipe(
                Effect.tap((d) =>
                  Effect.sync(() => {
                    attachHub(hub!, absDir);

                    for (const sub of d.dirs) attachHub(hub!, sub.absolutePath);

                    for (const f of d.files) pushPath(f.relativePath);

                    for (const l of d.symlinks) pushPath(l.relativePath);
                  }),
                ),
                Effect.orElseSucceed(() => undefined),
                Effect.asVoid,
              )
          : undefined;

      const onDel = isFull ? (abs: string) => pruneSubtree(handles, abs) : undefined;

      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          const closeAll = (m: Map<string, WorkspaceWatchHandle>) =>
            Effect.forEach(
              [...m.values()],
              (h) => Effect.promise(() => Promise.resolve(h.close()).catch(() => undefined)),
              { discard: true },
            ).pipe(Effect.andThen(Effect.sync(() => m.clear())));

          if (hub && hubSub) {
            hub.subs.delete(hubSub);

            if (!hub.subs.size) {
              rootHubs.delete(auth.realWorkspaceRoot);
              yield* closeAll(hub.handles);
            }
          } else yield* closeAll(handles);
          yield* Queue.shutdown(wake);
          yield* Queue.shutdown(out);
        }),
      );

      yield* Effect.forever(
        Effect.gen(function* () {
          yield* Queue.takeAll(wake);

          if (overflow) {
            const reason = overflow;
            overflow = null;
            yield* emit({ type: "rescan_required", watchId, reason });
          }

          if (!pending.size) return;
          const batch = [...pending];
          pending.clear();

          for (const rel of batch) {
            const msg = yield* inspectEntry(
              watchId,
              workspaceRoot,
              rel,
              blobs,
              filter,
              isPathsOnly,
              onDir,
              onDel,
            );

            if (msg) yield* emit(msg);
          }
        }),
      ).pipe(Effect.ignoreCause, Effect.forkScoped);

      return Stream.fromQueue(out).pipe(
        Stream.tap((m) =>
          Effect.sync(() => {
            qEvents = Math.max(0, qEvents - 1);
            qBytes = Math.max(0, qBytes - msgBytes(m));
          }),
        ),
      );
    },
  );

  return WorkspaceWatchService.of({ watch });
});

export const layer = (options?: WorkspaceWatchServiceOptions) =>
  Layer.effect(WorkspaceWatchService, make(options));
