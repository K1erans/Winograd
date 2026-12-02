// @effect-diagnostics nodeBuiltinImport:off -- Reads fenced workspace files with O_NOFOLLOW/O_NONBLOCK and hashes SHA-256 for warm Zstd packs.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";

import {
  DEFAULT_LOCAL_MIRROR_FILTER_OVERRIDES,
  LOCAL_MIRROR_DEFAULT_BULK_FILE_BYTES,
  LOCAL_MIRROR_DEFAULT_WAVE1_SHARDS,
  LocalMirrorPackMetaSchema,
  type LocalMirrorFilterOverrides,
  type LocalMirrorPackEncodingName,
  type LocalMirrorPackMeta,
  type LocalMirrorPackSymlinkEntry,
  type LocalMirrorPackWaveQuery,
  type LocalMirrorSkippedLargeFile,
  type LocalMirrorSkippedSymlink,
} from "@t3tools/contracts";
import {
  isExcludedLocalMirrorDirectory,
  isExcludedLocalMirrorPath,
  isPrecompressedLocalMirrorPath,
  normalizeLocalMirrorFilterOverrides,
} from "@t3tools/shared/localMirrorFilter";
import { validatePortableSymlinkTarget } from "@t3tools/shared/localMirrorFsTranslation";
import { errnoCode } from "@t3tools/shared/localMirrorPath";
import {
  classifyLocalMirrorWave,
  dedupeLeafDirectories,
  encodeDedupFileRecords,
  encodePackFrame,
  encodePackFrameAsync,
  LOCAL_MIRROR_PACK_ENCODING,
  LOCAL_MIRROR_PACK_FRAME_KIND,
  shardPackFiles,
  type LocalMirrorPackEncoding,
  type LocalMirrorPackFileInput,
  type LocalMirrorPackFrameKind,
} from "@t3tools/shared/localMirrorPack";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import type * as Types from "effect/Types";

import * as LocalMirrorProjectFilterResolver from "./LocalMirrorProjectFilterResolver.ts";
import * as LocalMirrorWorkspaceFence from "./LocalMirrorWorkspaceFence.ts";
import * as WorkspaceWatchService from "./WorkspaceWatchService.ts";

const DEFAULT_DIRTY_REBUILD_RATIO = 0.05;
const DEFAULT_DIRTY_REBUILD_FILES = 200;
const DEFAULT_MAX_CACHED_WORKSPACES = 8;
const PACK_BATCH_BYTES = 4 * 1024 * 1024;
const READ_CONCURRENCY = 32;

const encodePackMetaJson = Schema.encodeSync(Schema.fromJsonString(LocalMirrorPackMetaSchema));

const encodeOverlayDeletesJson = Schema.encodeSync(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);

const textEncoder = new TextEncoder();

export class LocalMirrorPackCacheIoError extends Schema.TaggedError<LocalMirrorPackCacheIoError>()(
  "LocalMirrorPackCacheIoError",
  {
    workspaceRoot: Schema.String,
    operation: Schema.Literals(["readdir", "read", "compress"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Local Mirror pack cache '${this.operation}' failed.`;
  }
}

export type LocalMirrorPackCacheError =
  | LocalMirrorWorkspaceFence.LocalMirrorFenceError
  | LocalMirrorPackCacheIoError;

export interface LocalMirrorPackCacheOptions {
  readonly dirtyRebuildThresholdRatio?: number;
  readonly dirtyRebuildThresholdFiles?: number;
  readonly defaultWave1Shards?: number;
  readonly maxCachedWorkspaces?: number;
  readonly coldZstdLevel?: number;
}

export interface LocalMirrorPackStreamInput {
  readonly workspaceRoot: string;
  readonly encoding: LocalMirrorPackEncodingName;
  readonly wave?: LocalMirrorPackWaveQuery;
  readonly shard?: number;
  readonly shards?: number;
  readonly includeWave0?: boolean;
  readonly maxBulkFileBytes?: number;
  readonly filterOverrides?: LocalMirrorFilterOverrides;
}

export interface LocalMirrorPackStreamResult {
  readonly cacheStatus: "warm" | "cold";
  readonly revision: number;
  readonly stream: Stream.Stream<Uint8Array, LocalMirrorPackCacheError>;
}

export interface LocalMirrorPackCacheStats {
  readonly isWarm: boolean;
  readonly revision: number;
  readonly rebuildCount: number;
  readonly dirtyCount: number;
  readonly baseFileCount: number;
  readonly waveCounts: readonly number[];
  readonly wave1Shards: number;
  readonly wave1WireBytes: number;
}

export class LocalMirrorPackCache extends Context.Service<
  LocalMirrorPackCache,
  {
    readonly streamPack: (
      input: LocalMirrorPackStreamInput,
    ) => Effect.Effect<LocalMirrorPackStreamResult, LocalMirrorPackCacheError>;
    readonly warmWorkspace: (input: {
      readonly workspaceRoot: string;
      readonly encoding?: LocalMirrorPackEncodingName;
      readonly shards?: number;
      readonly maxBulkFileBytes?: number;
      readonly filterOverrides?: LocalMirrorFilterOverrides;
    }) => Effect.Effect<LocalMirrorPackCacheStats, LocalMirrorPackCacheError>;
    readonly markDirty: (input: {
      readonly workspaceRoot: string;
      readonly paths: readonly string[];
      readonly kind?: "modified" | "deleted";
    }) => Effect.Effect<void>;
    readonly getCacheStats: (
      workspaceRoot: string,
    ) => Effect.Effect<LocalMirrorPackCacheStats | null>;
    readonly getWarmPackMeta: (workspaceRoot: string) => Effect.Effect<LocalMirrorPackMeta | null>;
    readonly awaitPendingRebuilds: () => Effect.Effect<void>;
  }
>()("wino/localMirror/LocalMirrorPackCache") {}

interface ScannedPackFile {
  readonly relativePath: string;
  readonly absolutePath: string;
  readonly sizeBytes: number;
  readonly mtimeMs: number;
  readonly executable: boolean;
  readonly wave: 0 | 1 | 2 | 3;
}

interface ScannedWorkspaceSnapshot {
  readonly realWorkspaceRoot: string;
  readonly dirs: readonly string[];
  readonly symlinks: readonly LocalMirrorPackSymlinkEntry[];
  readonly leafDirs: readonly string[];
  readonly prodLeafDirs: readonly string[];
  readonly waves: readonly [
    readonly ScannedPackFile[],
    readonly ScannedPackFile[],
    readonly ScannedPackFile[],
    readonly ScannedPackFile[],
  ];
  readonly skippedLargeFiles: readonly LocalMirrorSkippedLargeFile[];
  readonly skippedSymlinks: readonly LocalMirrorSkippedSymlink[];
  readonly totalFiles: number;
  readonly totalBytes: number;
  readonly waveBytes: readonly [number, number, number, number];
}

interface WarmPackData {
  readonly encoding: LocalMirrorPackEncodingName;
  readonly shards: number;
  readonly maxBulkFileBytes: number;
  readonly meta: LocalMirrorPackMeta;
  readonly metaFrame: Uint8Array;
  readonly wave0Frames: readonly Uint8Array[];
  readonly wave1ShardFrames: readonly (readonly Uint8Array[])[];
  readonly wave2Frames: readonly Uint8Array[];
  readonly wave3Frames: readonly Uint8Array[];
  readonly waveCounts: readonly [number, number, number, number];
  readonly wave1WireBytes: number;
  readonly baseFileCount: number;
}

interface WorkspacePackCacheEntry {
  readonly realWorkspaceRoot: string;
  readonly originalWorkspaceRoot: string;
  readonly maxBulkFileBytes: number;
  readonly shards: number;
  readonly filter: LocalMirrorFilterOverrides;
  revision: number;
  rebuildCount: number;
  warmPacks: Map<LocalMirrorPackEncodingName, WarmPackData>;
  dirtyOverlay: Map<string, "modified" | "deleted">;
  rebuilding: boolean;
  rebuildRequestedWhileBusy: boolean;
  lastAccessSeq: number;
}

function extNameLower(relativePath: string): string {
  const slash = relativePath.lastIndexOf("/");
  const base = slash === -1 ? relativePath : relativePath.slice(slash + 1);
  const dot = base.lastIndexOf(".");

  return dot <= 0 ? "" : base.slice(dot).toLowerCase();
}

function parentDirOf(relativePath: string): string {
  const slash = relativePath.lastIndexOf("/");

  return slash === -1 ? "" : relativePath.slice(0, slash);
}

function sortFilesForCompression(files: ScannedPackFile[]): void {
  files.sort((a, b) => {
    const extCmp = extNameLower(a.relativePath).localeCompare(extNameLower(b.relativePath));

    return extCmp !== 0 ? extCmp : a.relativePath.localeCompare(b.relativePath);
  });
}

async function runWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T) => Promise<R>,
): Promise<readonly R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let cursor = 0;

  const workerCount = Math.min(concurrency, items.length);

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < items.length) {
        const idx = cursor;
        cursor += 1;
        results[idx] = await fn(items[idx]!);
      }
    }),
  );

  return results;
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

async function readPackFile(
  file: { readonly relativePath: string; readonly absolutePath: string },
  maxBulkFileBytes: number,
): Promise<LocalMirrorPackFileInput | null> {
  const openFlags =
    NodeFS.constants.O_RDONLY |
    (NodeFS.constants.O_NOFOLLOW ?? 0) |
    (NodeFS.constants.O_NONBLOCK ?? 0);

  try {
    const handle = await NodeFSP.open(file.absolutePath, openFlags);

    try {
      const stat = await handle.stat();

      if (!stat.isFile() || stat.size > maxBulkFileBytes) return null;

      const bytes = await readHandleAllBytes(handle, stat.size);
      const sha256 = NodeCrypto.createHash("sha256").update(bytes).digest("hex");

      return {
        relativePath: file.relativePath,
        sha256,
        executable: (stat.mode & 0o111) !== 0,
        bytes,
      };
    } finally {
      await handle.close().catch(() => undefined);
    }
  } catch (error) {
    const code = errnoCode(error);

    if (code === "ENOENT" || code === "ELOOP" || code === "EISDIR") return null;
    throw error;
  }
}

async function compressBatchToFrames(input: {
  readonly files: readonly LocalMirrorPackFileInput[];
  readonly frameKind: LocalMirrorPackFrameKind;
  readonly encoding: LocalMirrorPackEncoding;
  readonly zstdLevel: number;
  readonly enableLdm: boolean;
  readonly gzipLevel: number;
}): Promise<readonly Uint8Array[]> {
  if (input.files.length === 0) return [];

  const frames: Uint8Array[] = [];
  let compressedBatch: LocalMirrorPackFileInput[] = [];
  let compressedBytes = 0;
  let rawBatch: LocalMirrorPackFileInput[] = [];
  let rawBytes = 0;

  const flushCompressed = async () => {
    if (compressedBatch.length === 0) return;

    const rawRecords = encodeDedupFileRecords(compressedBatch);

    const zstdOptions: {
      readonly zstdLevel: number;
      readonly enableLdm: boolean;
      readonly gzipLevel: number;
      readonly windowLog?: number;
    } = input.enableLdm
      ? {
          zstdLevel: input.zstdLevel,
          enableLdm: true,
          // Clamp Zstd windowLog to the actual batch size so decompressors don't reserve 64 MB per stream.
          windowLog: Math.min(
            26,
            Math.max(17, Math.ceil(Math.log2(Math.max(1, rawRecords.byteLength)))),
          ),
          gzipLevel: input.gzipLevel,
        }
      : {
          zstdLevel: input.zstdLevel,
          enableLdm: false,
          gzipLevel: input.gzipLevel,
        };

    frames.push(
      await encodePackFrameAsync(input.frameKind, input.encoding, rawRecords, zstdOptions),
    );
    compressedBatch = [];
    compressedBytes = 0;
  };

  const flushRaw = async () => {
    if (rawBatch.length === 0) return;

    frames.push(
      await encodePackFrameAsync(
        input.frameKind,
        LOCAL_MIRROR_PACK_ENCODING.RAW,
        encodeDedupFileRecords(rawBatch),
      ),
    );
    rawBatch = [];
    rawBytes = 0;
  };

  for (const file of input.files) {
    if (isPrecompressedLocalMirrorPath(file.relativePath)) {
      rawBatch.push(file);
      rawBytes += file.bytes.byteLength;

      if (rawBytes >= PACK_BATCH_BYTES) await flushRaw();
    } else {
      compressedBatch.push(file);
      compressedBytes += file.bytes.byteLength;

      if (compressedBytes >= PACK_BATCH_BYTES) await flushCompressed();
    }
  }

  await flushCompressed();
  await flushRaw();

  return frames;
}

function shardLoadedFilesByDedupGroup(
  files: readonly LocalMirrorPackFileInput[],
  shardCount: number,
): readonly (readonly LocalMirrorPackFileInput[])[] {
  const groups = new Map<
    string,
    {
      readonly sizeBytes: number;
      readonly items: LocalMirrorPackFileInput[];
    }
  >();

  for (const file of files) {
    const key = `${file.sha256}:${file.executable ? 1 : 0}`;
    const existing = groups.get(key);

    if (existing !== undefined) {
      existing.items.push(file);
    } else {
      groups.set(key, { sizeBytes: file.bytes.byteLength, items: [file] });
    }
  }

  const shardedGroups = shardPackFiles([...groups.values()], shardCount);

  return shardedGroups.map((groupShard) => groupShard.flatMap((group) => group.items));
}

function sumFrameBytes(frames: readonly Uint8Array[]): number {
  let total = 0;

  for (const frame of frames) total += frame.byteLength;

  return total;
}

export const layer = (options?: LocalMirrorPackCacheOptions) =>
  Layer.effect(
    LocalMirrorPackCache,
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fence = yield* LocalMirrorWorkspaceFence.LocalMirrorWorkspaceFence;

      const projectFilterResolver = yield* Effect.serviceOption(
        LocalMirrorProjectFilterResolver.LocalMirrorProjectFilterResolver,
      );

      const watchService = yield* Effect.serviceOption(WorkspaceWatchService.WorkspaceWatchService);

      const serviceScope = yield* Scope.Scope;

      const dirtyRebuildThresholdRatio =
        options?.dirtyRebuildThresholdRatio ?? DEFAULT_DIRTY_REBUILD_RATIO;

      const dirtyRebuildThresholdFiles =
        options?.dirtyRebuildThresholdFiles ?? DEFAULT_DIRTY_REBUILD_FILES;

      const defaultWave1Shards = options?.defaultWave1Shards ?? LOCAL_MIRROR_DEFAULT_WAVE1_SHARDS;
      const maxCachedWorkspaces = options?.maxCachedWorkspaces ?? DEFAULT_MAX_CACHED_WORKSPACES;
      const coldZstdLevel = options?.coldZstdLevel ?? 1;

      const entries = new Map<string, WorkspacePackCacheEntry>();
      const workspaceWatchScopes = new Map<string, Scope.Closeable>();

      const inFlightScans = new Map<
        string,
        Deferred.Deferred<ScannedWorkspaceSnapshot, LocalMirrorPackCacheError>
      >();

      const pendingRebuilds = new Set<Deferred.Deferred<void>>();
      let accessSeq = 0;

      const filterKeyFor = (filter: LocalMirrorFilterOverrides) =>
        JSON.stringify([filter.includeGlobs, filter.excludeGlobs]);

      const resolveEffectiveFilter =
        /* Shares caller's warmWorkspace or streamPack span. */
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

      const cacheKeyFor = (
        realWorkspaceRoot: string,
        maxBulkFileBytes: number,
        shards: number,
        filter: LocalMirrorFilterOverrides,
      ) => `${realWorkspaceRoot}\0${maxBulkFileBytes}\0${shards}\0${filterKeyFor(filter)}`;

      const evictIfOverCapacity =
        /* Shares caller's warmWorkspace or streamPack span. */
        Effect.fnUntraced(function* () {
          while (entries.size > maxCachedWorkspaces) {
            let oldestKey: string | null = null;
            let oldestSeq = Number.POSITIVE_INFINITY;

            for (const [key, entry] of entries.entries()) {
              if (entry.lastAccessSeq < oldestSeq) {
                oldestSeq = entry.lastAccessSeq;
                oldestKey = key;
              }
            }

            if (oldestKey === null) break;
            const removed = entries.get(oldestKey);
            entries.delete(oldestKey);

            if (removed !== undefined) {
              const stillReferenced = [...entries.values()].some(
                (e) => e.realWorkspaceRoot === removed.realWorkspaceRoot,
              );

              if (!stillReferenced) {
                const watchScope = workspaceWatchScopes.get(removed.realWorkspaceRoot);

                if (watchScope !== undefined) {
                  workspaceWatchScopes.delete(removed.realWorkspaceRoot);
                  yield* Scope.close(watchScope, Exit.void).pipe(Effect.ignore);
                }
              }
            }
          }
        });

      const scanWorkspace =
        /* Shares caller's warmWorkspace or streamPack span. */
        Effect.fnUntraced(function* (
          workspaceRoot: string,
          realWorkspaceRoot: string,
          maxBulkFileBytes: number,
          filter: LocalMirrorFilterOverrides,
        ) {
          const scanKey = `${realWorkspaceRoot}\0${maxBulkFileBytes}\0${filterKeyFor(filter)}`;
          const existing = inFlightScans.get(scanKey);

          if (existing !== undefined) {
            return yield* Deferred.await(existing);
          }

          const deferred = yield* Deferred.make<
            ScannedWorkspaceSnapshot,
            LocalMirrorPackCacheError
          >();

          inFlightScans.set(scanKey, deferred);

          const result = yield* Effect.tryPromise({
            try: async (): Promise<ScannedWorkspaceSnapshot> => {
              const dirs: string[] = [];
              const symlinks: LocalMirrorPackSymlinkEntry[] = [];

              const waves: [
                ScannedPackFile[],
                ScannedPackFile[],
                ScannedPackFile[],
                ScannedPackFile[],
              ] = [[], [], [], []];

              const skippedLargeFiles: LocalMirrorSkippedLargeFile[] = [];
              const skippedSymlinks: LocalMirrorSkippedSymlink[] = [];

              const stack: Array<{ readonly absDir: string; readonly relDir: string }> = [
                { absDir: realWorkspaceRoot, relDir: "" },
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
                  const name = dirent.name.normalize("NFC");
                  const rel = current.relDir.length === 0 ? name : `${current.relDir}/${name}`;
                  const abs = path.join(current.absDir, dirent.name);

                  if (dirent.isSymbolicLink()) {
                    if (isExcludedLocalMirrorPath(rel, filter)) continue;

                    let linkTarget: string;

                    try {
                      linkTarget = await NodeFSP.readlink(abs);
                    } catch {
                      continue;
                    }

                    const validated = validatePortableSymlinkTarget({
                      linkRelativePath: rel,
                      rawTarget: linkTarget,
                    });

                    if (validated.ok) {
                      symlinks.push({ relativePath: rel, target: validated.portableTarget });
                    } else {
                      skippedSymlinks.push({ relativePath: rel, reason: validated.reason });
                    }

                    continue;
                  }

                  if (dirent.isDirectory()) {
                    if (isExcludedLocalMirrorDirectory(rel, filter)) continue;

                    let dirStat: NodeFS.Stats;

                    try {
                      dirStat = await NodeFSP.lstat(abs);
                    } catch {
                      continue;
                    }

                    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) continue;

                    dirs.push(rel);
                    stack.push({ absDir: abs, relDir: rel });
                    continue;
                  }

                  if (!dirent.isFile() || isExcludedLocalMirrorPath(rel, filter)) continue;

                  let fileStat: NodeFS.Stats;

                  try {
                    fileStat = await NodeFSP.lstat(abs);
                  } catch {
                    continue;
                  }

                  if (!fileStat.isFile() || fileStat.isSymbolicLink()) continue;

                  if (fileStat.size > maxBulkFileBytes) {
                    skippedLargeFiles.push({
                      relativePath: rel,
                      sizeBytes: fileStat.size,
                      mtimeMs: fileStat.mtimeMs,
                    });
                    continue;
                  }

                  const wave = classifyLocalMirrorWave(rel, fileStat.size);

                  waves[wave].push({
                    relativePath: rel,
                    absolutePath: abs,
                    sizeBytes: fileStat.size,
                    mtimeMs: fileStat.mtimeMs,
                    executable: (fileStat.mode & 0o111) !== 0,
                    wave,
                  });
                }
              }

              dirs.sort((a, b) => a.localeCompare(b));
              symlinks.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
              skippedLargeFiles.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
              skippedSymlinks.sort((a, b) => a.relativePath.localeCompare(b.relativePath));

              for (const waveFiles of waves) {
                sortFilesForCompression(waveFiles);
              }

              const waveBytes: [number, number, number, number] = [0, 0, 0, 0];
              let totalFiles = 0;
              let totalBytes = 0;

              for (let i = 0; i < 4; i++) {
                for (const f of waves[i]!) {
                  waveBytes[i]! += f.sizeBytes;
                  totalBytes += f.sizeBytes;
                  totalFiles += 1;
                }
              }

              const prodParentDirs: string[] = [];

              for (const wave of [waves[0], waves[1]]) {
                for (const f of wave) {
                  const parent = parentDirOf(f.relativePath);

                  if (parent.length > 0) prodParentDirs.push(parent);
                }
              }

              const leafDirs = dedupeLeafDirectories(dirs);
              const prodLeafDirs = dedupeLeafDirectories(prodParentDirs);

              return {
                realWorkspaceRoot,
                dirs,
                symlinks,
                leafDirs,
                prodLeafDirs,
                waves,
                skippedLargeFiles,
                skippedSymlinks,
                totalFiles,
                totalBytes,
                waveBytes,
              };
            },
            catch: (cause) =>
              new LocalMirrorPackCacheIoError({
                workspaceRoot,
                operation: "readdir",
                cause,
              }),
          }).pipe(Effect.exit);

          inFlightScans.delete(scanKey);
          yield* Deferred.done(deferred, result);

          return yield* result;
        });

      const buildWarmPack =
        /* Shares caller's warmWorkspace or background rebuild span. */
        Effect.fnUntraced(function* (input: {
          readonly workspaceRoot: string;
          readonly snapshot: ScannedWorkspaceSnapshot;
          readonly encoding: LocalMirrorPackEncodingName;
          readonly shards: number;
          readonly maxBulkFileBytes: number;
          readonly revision: number;
          readonly filter: LocalMirrorFilterOverrides;
        }) {
          const packEncoding =
            input.encoding === "gzip"
              ? LOCAL_MIRROR_PACK_ENCODING.GZIP
              : LOCAL_MIRROR_PACK_ENCODING.ZSTD;

          return yield* Effect.tryPromise({
            try: async (): Promise<WarmPackData> => {
              const loadWave = async (files: readonly ScannedPackFile[]) => {
                const loaded = await runWithConcurrency(files, READ_CONCURRENCY, (file) =>
                  readPackFile(file, input.maxBulkFileBytes),
                );

                return loaded.filter((item): item is LocalMirrorPackFileInput => item !== null);
              };

              const [w0Files, w1AllFiles, w2Files, w3Files] = await Promise.all([
                loadWave(input.snapshot.waves[0]),
                loadWave(input.snapshot.waves[1]),
                loadWave(input.snapshot.waves[2]),
                loadWave(input.snapshot.waves[3]),
              ]);

              const w1ShardFiles = shardLoadedFilesByDedupGroup(w1AllFiles, input.shards);

              // Warm cache compression: zstd-6 + LDM for Wave 1 & Wave 2; zstd-3 for Wave 0 & Wave 3.
              // Never sets ZSTD_c_nbWorkers > 0 (Node 26 multithreaded Zstd truncation hazard).
              const [wave0Frames, wave1ShardFrames, wave2Frames, wave3Frames] = await Promise.all([
                compressBatchToFrames({
                  files: w0Files,
                  frameKind: LOCAL_MIRROR_PACK_FRAME_KIND.WAVE0,
                  encoding: packEncoding,
                  zstdLevel: 3,
                  enableLdm: false,
                  gzipLevel: 6,
                }),
                Promise.all(
                  w1ShardFiles.map((shardFiles) =>
                    compressBatchToFrames({
                      files: shardFiles,
                      frameKind: LOCAL_MIRROR_PACK_FRAME_KIND.WAVE1,
                      encoding: packEncoding,
                      zstdLevel: 6,
                      enableLdm: true,
                      gzipLevel: 6,
                    }),
                  ),
                ),
                compressBatchToFrames({
                  files: w2Files,
                  frameKind: LOCAL_MIRROR_PACK_FRAME_KIND.WAVE2,
                  encoding: packEncoding,
                  zstdLevel: 6,
                  enableLdm: true,
                  gzipLevel: 6,
                }),
                compressBatchToFrames({
                  files: w3Files,
                  frameKind: LOCAL_MIRROR_PACK_FRAME_KIND.WAVE3,
                  encoding: packEncoding,
                  zstdLevel: 3,
                  enableLdm: false,
                  gzipLevel: 3,
                }),
              ]);

              const wave1WireBytes = wave1ShardFrames.reduce(
                (sum, shardFrames) => sum + sumFrameBytes(shardFrames),
                0,
              );

              const waveCounts: [number, number, number, number] = [
                w0Files.length,
                w1ShardFiles.reduce((sum, s) => sum + s.length, 0),
                w2Files.length,
                w3Files.length,
              ];

              const meta: Types.Mutable<LocalMirrorPackMeta> = {
                workspaceRoot: input.workspaceRoot,
                dirs: [...input.snapshot.dirs],
                skippedLargeFiles: [...input.snapshot.skippedLargeFiles],
                totalFiles: waveCounts[0] + waveCounts[1] + waveCounts[2] + waveCounts[3],
                totalBytes: input.snapshot.totalBytes,
                revision: input.revision,
                waveCounts,
                waveBytes: [...input.snapshot.waveBytes],
                wave1WireBytes,
                wave1Shards: input.shards,
                leafDirs: [...input.snapshot.leafDirs],
                prodLeafDirs: [...input.snapshot.prodLeafDirs],
                appliedFilter: input.filter,
              };

              if (input.snapshot.symlinks.length > 0) {
                meta.symlinks = [...input.snapshot.symlinks];
              }

              if (input.snapshot.skippedSymlinks.length > 0) {
                meta.skippedSymlinks = [...input.snapshot.skippedSymlinks];
              }

              const metaFrame = await encodePackFrameAsync(
                LOCAL_MIRROR_PACK_FRAME_KIND.META,
                packEncoding,
                textEncoder.encode(encodePackMetaJson(meta)),
                { zstdLevel: 3, enableLdm: false, gzipLevel: 3 },
              );

              return {
                encoding: input.encoding,
                shards: input.shards,
                maxBulkFileBytes: input.maxBulkFileBytes,
                meta,
                metaFrame,
                wave0Frames,
                wave1ShardFrames,
                wave2Frames,
                wave3Frames,
                waveCounts,
                wave1WireBytes,
                baseFileCount: meta.totalFiles,
              };
            },
            catch: (cause) =>
              new LocalMirrorPackCacheIoError({
                workspaceRoot: input.workspaceRoot,
                operation: "compress",
                cause,
              }),
          });
        });

      const buildDirtyOverlayFrames =
        /* Shares caller's streamPack span. */
        Effect.fnUntraced(function* (input: {
          readonly entry: WorkspacePackCacheEntry;
          readonly encoding: LocalMirrorPackEncodingName;
          readonly wave: LocalMirrorPackWaveQuery;
          readonly shard: number | undefined;
          readonly includeWave0?: boolean | undefined;
        }): Effect.fn.Return<readonly Uint8Array[], LocalMirrorPackCacheError> {
          if (input.entry.dirtyOverlay.size === 0) return [];

          const packEncoding =
            input.encoding === "gzip"
              ? LOCAL_MIRROR_PACK_ENCODING.GZIP
              : LOCAL_MIRROR_PACK_ENCODING.ZSTD;

          const modifiedPaths: string[] = [];
          const deletedPaths: string[] = [];

          for (const [relPath, kind] of input.entry.dirtyOverlay.entries()) {
            if (isExcludedLocalMirrorPath(relPath, input.entry.filter)) continue;

            if (kind === "deleted") {
              deletedPaths.push(relPath);
            } else {
              modifiedPaths.push(relPath);
            }
          }

          const frames: Uint8Array[] = [];

          if (modifiedPaths.length > 0) {
            const loadedFiles: LocalMirrorPackFileInput[] = [];

            for (const relPath of modifiedPaths) {
              const opened = yield* fence
                .openFile({
                  workspaceRoot: input.entry.originalWorkspaceRoot,
                  relativePath: relPath,
                  mode: "read",
                })
                .pipe(
                  Effect.flatMap((file) =>
                    Effect.tryPromise({
                      try: async (): Promise<LocalMirrorPackFileInput | null> => {
                        if (file.stat.size > input.entry.maxBulkFileBytes) return null;

                        const bytes = await readHandleAllBytes(file.handle, file.stat.size);
                        const sha256 = NodeCrypto.createHash("sha256").update(bytes).digest("hex");

                        return {
                          relativePath: relPath,
                          sha256,
                          executable: (file.stat.mode & 0o111) !== 0,
                          bytes,
                        };
                      },
                      catch: (cause) =>
                        new LocalMirrorPackCacheIoError({
                          workspaceRoot: input.entry.originalWorkspaceRoot,
                          operation: "read",
                          cause,
                        }),
                    }),
                  ),
                  Effect.scoped,
                  Effect.catchTags({
                    LocalMirrorFileNotFoundError: () => {
                      deletedPaths.push(relPath);

                      return Effect.succeed(null);
                    },
                    LocalMirrorPathBlockedError: () => Effect.succeed(null),
                    LocalMirrorWorkspaceUnauthorizedError: () => Effect.succeed(null),
                    LocalMirrorFenceOperationError: () => Effect.succeed(null),
                  }),
                );

              if (opened === null) continue;

              const fileWave = classifyLocalMirrorWave(
                opened.relativePath,
                opened.bytes.byteLength,
              );

              const includeForRequest =
                input.wave === "all" ||
                (input.wave === "0" && fileWave === 0) ||
                (input.wave === "1" &&
                  (input.shard === undefined || input.shard === 0) &&
                  (fileWave === 1 || (input.includeWave0 === true && fileWave === 0))) ||
                (input.wave === "2" && fileWave === 2) ||
                (input.wave === "3" && fileWave === 3);

              if (includeForRequest) {
                loadedFiles.push(opened);
              }
            }

            if (loadedFiles.length > 0) {
              const overlayFrames = yield* Effect.tryPromise({
                try: () =>
                  compressBatchToFrames({
                    files: loadedFiles,
                    frameKind: LOCAL_MIRROR_PACK_FRAME_KIND.OVERLAY,
                    encoding: packEncoding,
                    zstdLevel: coldZstdLevel,
                    enableLdm: false,
                    gzipLevel: 1,
                  }),
                catch: (cause) =>
                  new LocalMirrorPackCacheIoError({
                    workspaceRoot: input.entry.originalWorkspaceRoot,
                    operation: "compress",
                    cause,
                  }),
              });

              frames.push(...overlayFrames);
            }
          }

          const emitDeletes =
            deletedPaths.length > 0 &&
            (input.wave === "all" ||
              input.wave === "0" ||
              (input.wave === "1" && (input.shard === undefined || input.shard === 0)));

          if (emitDeletes) {
            const uniqueDeletes = [...new Set(deletedPaths)].sort();

            frames.push(
              encodePackFrame(
                LOCAL_MIRROR_PACK_FRAME_KIND.OVERLAY_DELETES,
                LOCAL_MIRROR_PACK_ENCODING.RAW,
                textEncoder.encode(encodeOverlayDeletesJson(uniqueDeletes)),
              ),
            );
          }

          return frames;
        });

      const toStats = (entry: WorkspacePackCacheEntry): LocalMirrorPackCacheStats => {
        const primary = entry.warmPacks.get("zstd") ?? entry.warmPacks.values().next().value;

        return {
          isWarm: primary !== undefined,
          revision: entry.revision,
          rebuildCount: entry.rebuildCount,
          dirtyCount: entry.dirtyOverlay.size,
          baseFileCount: primary?.baseFileCount ?? 0,
          waveCounts: primary?.waveCounts ?? [0, 0, 0, 0],
          wave1Shards: entry.shards,
          wave1WireBytes: primary?.wave1WireBytes ?? 0,
        };
      };

      const scheduleAsyncRebuild =
        /* Shares caller's markDirty or streamPack span; forks background warm-rebuild fiber. */
        Effect.fnUntraced(function* (
          entry: WorkspacePackCacheEntry,
          encodingsToRebuild: readonly LocalMirrorPackEncodingName[],
        ) {
          if (entry.rebuilding) {
            entry.rebuildRequestedWhileBusy = true;

            return;
          }

          entry.rebuilding = true;
          const done = yield* Deferred.make<void>();
          pendingRebuilds.add(done);

          const runRebuild = Effect.gen(function* () {
            while (true) {
              entry.rebuildRequestedWhileBusy = false;
              const dirtyBefore = new Map(entry.dirtyOverlay);

              const snapshot = yield* scanWorkspace(
                entry.originalWorkspaceRoot,
                entry.realWorkspaceRoot,
                entry.maxBulkFileBytes,
                entry.filter,
              );

              const targetEncodings: readonly LocalMirrorPackEncodingName[] =
                entry.warmPacks.size > 0
                  ? [...entry.warmPacks.keys()]
                  : encodingsToRebuild.length > 0
                    ? encodingsToRebuild
                    : ["zstd"];

              const nextRevision = entry.revision + 1;

              for (const enc of targetEncodings) {
                const warm = yield* buildWarmPack({
                  workspaceRoot: entry.originalWorkspaceRoot,
                  snapshot,
                  encoding: enc,
                  shards: entry.shards,
                  maxBulkFileBytes: entry.maxBulkFileBytes,
                  revision: nextRevision,
                  filter: entry.filter,
                });

                entry.warmPacks.set(enc, warm);
              }

              entry.revision = nextRevision;
              entry.rebuildCount += 1;

              // Clear only dirty entries that existed before the rebuild started; preserve concurrent edits.
              for (const [dirtyPath, dirtyKind] of dirtyBefore.entries()) {
                if (entry.dirtyOverlay.get(dirtyPath) === dirtyKind) {
                  entry.dirtyOverlay.delete(dirtyPath);
                }
              }

              if (!entry.rebuildRequestedWhileBusy) break;
            }
          }).pipe(
            Effect.ignoreCause,
            Effect.ensuring(
              Effect.sync(() => {
                entry.rebuilding = false;
                pendingRebuilds.delete(done);
                Deferred.doneUnsafe(done, Exit.void);
              }),
            ),
          );

          yield* Effect.forkIn(runRebuild, serviceScope);
        });

      const ensureWorkspaceWatch =
        /* Shares caller's warmWorkspace or streamPack span. */
        Effect.fnUntraced(function* (workspaceRoot: string, realWorkspaceRoot: string) {
          if (Option.isNone(watchService) || workspaceWatchScopes.has(realWorkspaceRoot)) {
            return;
          }

          const childScope = yield* Scope.fork(serviceScope);
          workspaceWatchScopes.set(realWorkspaceRoot, childScope);

          const streamOption = yield* watchService.value
            .watch({
              watchId: `pack-cache:${realWorkspaceRoot}`,
              workspaceRoot,
              supportsZstdDictDelta: false,
            })
            .pipe(Effect.provideService(Scope.Scope, childScope), Effect.option);

          if (Option.isNone(streamOption)) {
            workspaceWatchScopes.delete(realWorkspaceRoot);
            yield* Scope.close(childScope, Exit.void).pipe(Effect.ignore);

            return;
          }

          const watchLoop = Stream.runForEach(streamOption.value, (message) => {
            if (message.type === "delta") {
              return markDirty({
                workspaceRoot,
                paths: [message.relativePath],
                kind: "modified",
              });
            }

            if (message.type === "invalidate") {
              return markDirty({
                workspaceRoot,
                paths: [message.relativePath],
                kind: message.kind,
              });
            }

            if (message.type === "rescan_required") {
              return Effect.forEach(
                [...entries.values()].filter((e) => e.realWorkspaceRoot === realWorkspaceRoot),
                (entry) => scheduleAsyncRebuild(entry, ["zstd"]),
                { discard: true },
              );
            }

            return Effect.void;
          }).pipe(Effect.ignoreCause);

          yield* Effect.forkIn(watchLoop, childScope);
        });

      const getOrCreateEntry =
        /* Shares caller's warmWorkspace or streamPack span. */
        Effect.fnUntraced(function* (input: {
          readonly realWorkspaceRoot: string;
          readonly originalWorkspaceRoot: string;
          readonly maxBulkFileBytes: number;
          readonly shards: number;
          readonly filter: LocalMirrorFilterOverrides;
        }): Effect.fn.Return<WorkspacePackCacheEntry> {
          const key = cacheKeyFor(
            input.realWorkspaceRoot,
            input.maxBulkFileBytes,
            input.shards,
            input.filter,
          );

          let entry = entries.get(key);

          if (entry === undefined) {
            entry = {
              realWorkspaceRoot: input.realWorkspaceRoot,
              originalWorkspaceRoot: input.originalWorkspaceRoot,
              maxBulkFileBytes: input.maxBulkFileBytes,
              shards: input.shards,
              filter: input.filter,
              revision: 0,
              rebuildCount: 0,
              warmPacks: new Map(),
              dirtyOverlay: new Map(),
              rebuilding: false,
              rebuildRequestedWhileBusy: false,
              lastAccessSeq: ++accessSeq,
            };
            entries.set(key, entry);
            yield* evictIfOverCapacity();
          } else {
            entry.lastAccessSeq = ++accessSeq;
          }

          yield* ensureWorkspaceWatch(input.originalWorkspaceRoot, input.realWorkspaceRoot);

          return entry;
        });

      const warmWorkspace: LocalMirrorPackCache["Service"]["warmWorkspace"] = Effect.fn(
        "LocalMirrorPackCache.warmWorkspace",
      )(function* (input) {
        const authorized = yield* fence.authorizeWorkspaceRoot(input.workspaceRoot);
        const maxBulkFileBytes = input.maxBulkFileBytes ?? LOCAL_MIRROR_DEFAULT_BULK_FILE_BYTES;
        const shards = input.shards ?? defaultWave1Shards;
        const encoding = input.encoding ?? "zstd";
        const filter = yield* resolveEffectiveFilter(input.workspaceRoot, input.filterOverrides);

        const entry = yield* getOrCreateEntry({
          realWorkspaceRoot: authorized.realWorkspaceRoot,
          originalWorkspaceRoot: input.workspaceRoot,
          maxBulkFileBytes,
          shards,
          filter,
        });

        const snapshot = yield* scanWorkspace(
          input.workspaceRoot,
          authorized.realWorkspaceRoot,
          maxBulkFileBytes,
          filter,
        );

        const nextRevision = entry.revision + 1;

        const warm = yield* buildWarmPack({
          workspaceRoot: input.workspaceRoot,
          snapshot,
          encoding,
          shards,
          maxBulkFileBytes,
          revision: nextRevision,
          filter,
        });

        entry.warmPacks.set(encoding, warm);
        entry.revision = nextRevision;
        entry.rebuildCount += 1;
        entry.dirtyOverlay.clear();

        return toStats(entry);
      });

      const streamPack: LocalMirrorPackCache["Service"]["streamPack"] = Effect.fn(
        "LocalMirrorPackCache.streamPack",
      )(function* (input) {
        const authorized = yield* fence.authorizeWorkspaceRoot(input.workspaceRoot);
        const maxBulkFileBytes = input.maxBulkFileBytes ?? LOCAL_MIRROR_DEFAULT_BULK_FILE_BYTES;
        const shards = input.shards ?? defaultWave1Shards;
        const wave: LocalMirrorPackWaveQuery = input.wave ?? "all";
        const shard = input.shard;
        const filter = yield* resolveEffectiveFilter(input.workspaceRoot, input.filterOverrides);

        const entry = yield* getOrCreateEntry({
          realWorkspaceRoot: authorized.realWorkspaceRoot,
          originalWorkspaceRoot: input.workspaceRoot,
          maxBulkFileBytes,
          shards,
          filter,
        });

        const warm = entry.warmPacks.get(input.encoding);

        const doneFrame = encodePackFrame(
          LOCAL_MIRROR_PACK_FRAME_KIND.DONE,
          LOCAL_MIRROR_PACK_ENCODING.RAW,
          new Uint8Array(0),
        );

        const wave0DoneFrame = encodePackFrame(
          LOCAL_MIRROR_PACK_FRAME_KIND.WAVE0_DONE,
          LOCAL_MIRROR_PACK_ENCODING.RAW,
          new Uint8Array(0),
        );

        const wave1DoneFrame = encodePackFrame(
          LOCAL_MIRROR_PACK_FRAME_KIND.WAVE1_DONE,
          LOCAL_MIRROR_PACK_ENCODING.RAW,
          new Uint8Array(0),
        );

        const wave2DoneFrame = encodePackFrame(
          LOCAL_MIRROR_PACK_FRAME_KIND.WAVE2_DONE,
          LOCAL_MIRROR_PACK_ENCODING.RAW,
          new Uint8Array(0),
        );

        if (warm !== undefined) {
          const overlayFrames = yield* buildDirtyOverlayFrames({
            entry,
            encoding: input.encoding,
            wave,
            shard,
            includeWave0: input.includeWave0,
          });

          const frames: Uint8Array[] = [];

          if (wave === "all") {
            frames.push(warm.metaFrame, ...warm.wave0Frames, wave0DoneFrame);

            for (const shardFrames of warm.wave1ShardFrames) {
              frames.push(...shardFrames);
            }

            frames.push(wave1DoneFrame, ...warm.wave2Frames, wave2DoneFrame, ...warm.wave3Frames);
          } else if (wave === "0") {
            frames.push(warm.metaFrame, ...warm.wave0Frames, wave0DoneFrame);
          } else if (wave === "1") {
            if (shard !== undefined) {
              if (shard === 0 && input.includeWave0 === true) {
                frames.push(warm.metaFrame, ...warm.wave0Frames, wave0DoneFrame);
              }

              const selected = warm.wave1ShardFrames[shard] ?? [];
              frames.push(...selected, wave1DoneFrame);
            } else {
              for (const shardFrames of warm.wave1ShardFrames) {
                frames.push(...shardFrames);
              }

              frames.push(wave1DoneFrame);
            }
          } else if (wave === "2") {
            frames.push(...warm.wave2Frames, wave2DoneFrame);
          } else if (wave === "3") {
            frames.push(...warm.wave3Frames);
          }

          frames.push(...overlayFrames, doneFrame);

          return {
            cacheStatus: "warm" as const,
            revision: entry.revision,
            stream: Stream.fromIterable(frames),
          };
        }

        // Cold path: single-flight scan + fast on-the-fly compression (zstd-1/3, no LDM),
        // and fork an async background warm pack build (zstd-6 + LDM) if one is not already running.
        // Never set `rebuildRequestedWhileBusy` from a cold read (only `markDirty` invalidates an in-flight build).
        const snapshot = yield* scanWorkspace(
          input.workspaceRoot,
          authorized.realWorkspaceRoot,
          maxBulkFileBytes,
          filter,
        );

        if (!entry.rebuilding) {
          yield* scheduleAsyncRebuild(entry, [input.encoding]);
        }

        const packEncoding =
          input.encoding === "gzip"
            ? LOCAL_MIRROR_PACK_ENCODING.GZIP
            : LOCAL_MIRROR_PACK_ENCODING.ZSTD;

        const wave1Shards = shardPackFiles(snapshot.waves[1], shards);

        const coldMeta: Types.Mutable<LocalMirrorPackMeta> = {
          workspaceRoot: input.workspaceRoot,
          dirs: [...snapshot.dirs],
          skippedLargeFiles: [...snapshot.skippedLargeFiles],
          totalFiles: snapshot.totalFiles,
          totalBytes: snapshot.totalBytes,
          revision: entry.revision,
          waveCounts: snapshot.waves.map((w) => w.length),
          waveBytes: [...snapshot.waveBytes],
          // Conservative estimate of compressed Wave 1 wire size before warm build finishes (~30% of raw).
          wave1WireBytes: Math.max(
            snapshot.waves[1].length > 0 ? 1 : 0,
            Math.round(snapshot.waveBytes[1] * 0.3),
          ),
          wave1Shards: shards,
          leafDirs: [...snapshot.leafDirs],
          prodLeafDirs: [...snapshot.prodLeafDirs],
          appliedFilter: filter,
        };

        if (snapshot.symlinks.length > 0) {
          coldMeta.symlinks = [...snapshot.symlinks];
        }

        if (snapshot.skippedSymlinks.length > 0) {
          coldMeta.skippedSymlinks = [...snapshot.skippedSymlinks];
        }

        const metaFrame = encodePackFrame(
          LOCAL_MIRROR_PACK_FRAME_KIND.META,
          packEncoding,
          textEncoder.encode(encodePackMetaJson(coldMeta)),
          { zstdLevel: coldZstdLevel, enableLdm: false, gzipLevel: 1 },
        );

        const buildColdWaveStream = (
          files: readonly ScannedPackFile[],
          frameKind: LocalMirrorPackFrameKind,
          doneKindFrame: Uint8Array | null,
        ): Stream.Stream<Uint8Array, LocalMirrorPackCacheError> =>
          Stream.unwrap(
            Effect.tryPromise({
              try: async () => {
                const loaded = await runWithConcurrency(files, READ_CONCURRENCY, (file) =>
                  readPackFile(file, maxBulkFileBytes),
                );

                const valid = loaded.filter(
                  (item): item is LocalMirrorPackFileInput => item !== null,
                );

                const dataFrames = await compressBatchToFrames({
                  files: valid,
                  frameKind,
                  encoding: packEncoding,
                  zstdLevel: coldZstdLevel,
                  enableLdm: false,
                  gzipLevel: 1,
                });

                const out = [...dataFrames];

                if (doneKindFrame !== null) out.push(doneKindFrame);

                return Stream.fromIterable(out);
              },
              catch: (cause) =>
                new LocalMirrorPackCacheIoError({
                  workspaceRoot: input.workspaceRoot,
                  operation: "compress",
                  cause,
                }),
            }),
          );

        let bodyStream: Stream.Stream<Uint8Array, LocalMirrorPackCacheError>;

        if (wave === "all") {
          bodyStream = Stream.succeed(metaFrame).pipe(
            Stream.concat(
              buildColdWaveStream(
                snapshot.waves[0],
                LOCAL_MIRROR_PACK_FRAME_KIND.WAVE0,
                wave0DoneFrame,
              ),
            ),
            Stream.concat(
              buildColdWaveStream(
                snapshot.waves[1],
                LOCAL_MIRROR_PACK_FRAME_KIND.WAVE1,
                wave1DoneFrame,
              ),
            ),
            Stream.concat(
              buildColdWaveStream(
                snapshot.waves[2],
                LOCAL_MIRROR_PACK_FRAME_KIND.WAVE2,
                wave2DoneFrame,
              ),
            ),
            Stream.concat(
              buildColdWaveStream(snapshot.waves[3], LOCAL_MIRROR_PACK_FRAME_KIND.WAVE3, null),
            ),
            Stream.concat(Stream.succeed(doneFrame)),
          );
        } else if (wave === "0") {
          bodyStream = Stream.succeed(metaFrame).pipe(
            Stream.concat(
              buildColdWaveStream(
                snapshot.waves[0],
                LOCAL_MIRROR_PACK_FRAME_KIND.WAVE0,
                wave0DoneFrame,
              ),
            ),
            Stream.concat(Stream.succeed(doneFrame)),
          );
        } else if (wave === "1") {
          const targetFiles = shard !== undefined ? (wave1Shards[shard] ?? []) : snapshot.waves[1];
          bodyStream = buildColdWaveStream(
            targetFiles,
            LOCAL_MIRROR_PACK_FRAME_KIND.WAVE1,
            wave1DoneFrame,
          ).pipe(Stream.concat(Stream.succeed(doneFrame)));
        } else if (wave === "2") {
          bodyStream = buildColdWaveStream(
            snapshot.waves[2],
            LOCAL_MIRROR_PACK_FRAME_KIND.WAVE2,
            wave2DoneFrame,
          ).pipe(Stream.concat(Stream.succeed(doneFrame)));
        } else {
          bodyStream = buildColdWaveStream(
            snapshot.waves[3],
            LOCAL_MIRROR_PACK_FRAME_KIND.WAVE3,
            null,
          ).pipe(Stream.concat(Stream.succeed(doneFrame)));
        }

        return {
          cacheStatus: "cold" as const,
          revision: entry.revision,
          stream: bodyStream,
        };
      });

      const markDirty: LocalMirrorPackCache["Service"]["markDirty"] = Effect.fn(
        "LocalMirrorPackCache.markDirty",
      )(function* (input) {
        const resolvedRealRoot = yield* Effect.promise(() =>
          NodeFSP.realpath(input.workspaceRoot).catch(() => path.resolve(input.workspaceRoot)),
        );

        const kind = input.kind ?? "modified";

        for (const entry of entries.values()) {
          if (entry.realWorkspaceRoot !== resolvedRealRoot) continue;

          let changed = false;

          for (const rawPath of input.paths) {
            const normalized = rawPath
              .replace(/\\/g, "/")
              .replace(/^\/+|\/+$/g, "")
              .normalize("NFC");

            if (normalized.length === 0 || isExcludedLocalMirrorPath(normalized, entry.filter)) {
              continue;
            }

            entry.dirtyOverlay.set(normalized, kind);
            changed = true;
          }

          if (!changed) continue;

          entry.revision += 1;

          const primary = entry.warmPacks.get("zstd") ?? entry.warmPacks.values().next().value;
          const baseCount = primary?.baseFileCount ?? 0;

          const exceedsCount = entry.dirtyOverlay.size > dirtyRebuildThresholdFiles;

          const exceedsRatio =
            baseCount > 0 && entry.dirtyOverlay.size / baseCount > dirtyRebuildThresholdRatio;

          if (exceedsCount || exceedsRatio) {
            yield* scheduleAsyncRebuild(entry, ["zstd"]);
          }
        }
      });

      const getCacheStats: LocalMirrorPackCache["Service"]["getCacheStats"] = Effect.fn(
        "LocalMirrorPackCache.getCacheStats",
      )(function* (workspaceRoot) {
        const resolvedRealRoot = yield* Effect.promise(() =>
          NodeFSP.realpath(workspaceRoot).catch(() => path.resolve(workspaceRoot)),
        );

        for (const entry of entries.values()) {
          if (entry.realWorkspaceRoot === resolvedRealRoot) {
            return toStats(entry);
          }
        }

        return null;
      });

      const getWarmPackMeta: LocalMirrorPackCache["Service"]["getWarmPackMeta"] = Effect.fn(
        "LocalMirrorPackCache.getWarmPackMeta",
      )(function* (workspaceRoot) {
        const authorized = yield* fence.authorizeWorkspaceRoot(workspaceRoot).pipe(Effect.option);

        if (Option.isNone(authorized)) return null;

        const resolvedRealRoot = authorized.value.realWorkspaceRoot;

        for (const entry of entries.values()) {
          if (entry.realWorkspaceRoot !== resolvedRealRoot) continue;

          if (entry.dirtyOverlay.size > dirtyRebuildThresholdFiles) return null;

          const primary = entry.warmPacks.get("zstd") ?? entry.warmPacks.values().next().value;

          if (primary !== undefined) {
            return {
              ...primary.meta,
              totalFiles: primary.meta.totalFiles + entry.dirtyOverlay.size,
            };
          }
        }

        return null;
      });

      const awaitPendingRebuilds: LocalMirrorPackCache["Service"]["awaitPendingRebuilds"] =
        Effect.fn("LocalMirrorPackCache.awaitPendingRebuilds")(function* () {
          while (pendingRebuilds.size > 0) {
            const snapshot = [...pendingRebuilds];
            yield* Effect.forEach(snapshot, (deferred) => Deferred.await(deferred), {
              discard: true,
            });
          }
        });

      return LocalMirrorPackCache.of({
        streamPack,
        warmWorkspace,
        markDirty,
        getCacheStats,
        getWarmPackMeta,
        awaitPendingRebuilds,
      });
    }),
  );
