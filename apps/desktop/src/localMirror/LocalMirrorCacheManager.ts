// @effect-diagnostics globalTimers:off globalDate:off nodeBuiltinImport:off -- Runs inside Desktop UtilityProcess cache lifecycle manager outside Effect runtime.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import {
  EnvironmentId,
  type DesktopLocalMirrorCacheEntry,
  type DesktopLocalMirrorCacheStats,
  type DesktopLocalMirrorClearCacheInput,
  type DesktopLocalMirrorClearCacheResult,
  type DesktopLocalMirrorPreservedEntry,
  type DesktopLocalMirrorPurgeEnvironmentInput,
  type DesktopLocalMirrorPurgeEnvironmentResult,
  type DesktopLocalMirrorRemoveMirrorInput,
  type DesktopLocalMirrorRemoveMirrorResult,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  LOCAL_MIRROR_DEFAULT_MAX_CACHE_BYTES,
  computeEffectiveCacheCapBytes,
  planLocalMirrorEviction,
  type LocalMirrorCacheEntryKind,
  type LocalMirrorEvictionTrigger,
} from "@t3tools/shared/localMirrorEviction";
import { errnoCode, toReadableSlug } from "@t3tools/shared/localMirrorPath";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Types from "effect/Types";

import {
  ensureLocalMirrorCacheDirectories,
  resolveWorkspaceMirrorKey,
} from "./LocalMirrorCacheLayout.ts";
import {
  resolveStandbyMetadataPath,
  resolveStandbySlotName,
  STANDBY_META_DIR_NAME,
  writeRecycledStandbySlotMetadata,
} from "./LocalMirrorStandbyPool.ts";

const DEFAULT_UNLINK_CONCURRENCY = 24;
const MIN_UNLINK_CONCURRENCY = 16;
const MAX_UNLINK_CONCURRENCY = 32;
const DEFAULT_RETRY_BACKOFF_MS = [20, 50, 100, 250] as const;

const RETRYABLE_UNLINK_CODES = new Set(["EBUSY", "EACCES", "EPERM", "ENOTEMPTY"]);

const PersistedCacheIndexEntrySchema = Schema.Struct({
  key: Schema.String,
  kind: Schema.Literals(["mirror", "single-file"]),
  environmentId: EnvironmentId,
  environmentLabel: Schema.optional(Schema.String),
  workspaceRoot: Schema.String,
  relativePath: Schema.optional(Schema.String),
  projectId: Schema.optional(Schema.String),
  localPath: Schema.String,
  ancestorMetaPath: Schema.optional(Schema.String),
  conflictDirPath: Schema.optional(Schema.String),
  openCount: Schema.Number,
  lastOpenedAt: Schema.Number,
  lastActivityAt: Schema.Number,
  sizeBytes: Schema.Number,
  pinned: Schema.Boolean,
  dirty: Schema.Boolean,
  conflictCount: Schema.Number,
  remoteDeleted: Schema.optional(Schema.Boolean),
});

type PersistedCacheIndexEntry = typeof PersistedCacheIndexEntrySchema.Type;

const PersistedCacheIndexSchema = Schema.Struct({
  version: Schema.Literal(1),
  entries: Schema.Array(PersistedCacheIndexEntrySchema),
});

const decodePersistedCacheIndex = Schema.decodeUnknownOption(
  Schema.fromJsonString(PersistedCacheIndexSchema),
);

export interface LocalMirrorCacheManagerOptions {
  readonly cacheRoot: string;
  readonly platform?: NodeJS.Platform;
  readonly configuredCapBytes?: number;
  readonly autoEvict?: boolean;
  readonly sweepSingleFilesOnQuit?: boolean;
  readonly unlinkConcurrency?: number;
  readonly retryBackoffMs?: readonly number[];
  readonly nowFn?: () => number;
  readonly sleepFn?: (ms: number) => Promise<void>;
  readonly yieldFn?: () => Promise<void>;
  readonly unlinkFileFn?: (filePath: string) => Promise<void>;
  readonly rmdirFn?: (dirPath: string) => Promise<void>;
  readonly getFreeDiskBytes?: (cacheRoot: string) => Promise<number | null>;
  readonly onStopMirror?: (input: {
    readonly environmentId: EnvironmentId;
    readonly workspaceRoot: string;
  }) => Promise<void>;
  readonly onStopSingleFile?: (input: {
    readonly environmentId: EnvironmentId;
    readonly workspaceRoot: string;
    readonly relativePath: string;
  }) => Promise<void>;
  readonly onStopEnvironmentSync?: (environmentId: EnvironmentId) => Promise<void>;
}

export interface LocalMirrorCacheInitReport {
  readonly sweptOrphans: number;
  readonly orphanPaths: readonly string[];
}

export interface RecordLocalMirrorOpenInput {
  readonly kind: LocalMirrorCacheEntryKind;
  readonly environmentId: EnvironmentId;
  readonly environmentLabel?: string;
  readonly workspaceRoot: string;
  readonly relativePath?: string;
  readonly projectId?: string;
  readonly localPath: string;
  readonly ancestorMetaPath?: string;
  readonly conflictDirPath?: string;
  readonly sizeBytes: number;
  readonly markActive?: boolean;
}

export interface LocalMirrorEvictionSweepOptions {
  readonly trigger?: LocalMirrorEvictionTrigger;
  readonly configuredCapBytes?: number;
  readonly autoEvict?: boolean;
  readonly sweepSingleFilesOnQuit?: boolean;
}

export interface LocalMirrorEvictionSweepReport {
  readonly evictedCount: number;
  readonly recycledCount: number;
  readonly reclaimedBytes: number;
  readonly effectiveCapBytes: number;
  readonly remainingBytes: number;
}

function shortHash4(value: string): string {
  return NodeCrypto.createHash("sha256").update(value).digest("hex").slice(0, 4);
}

function singleFileIndexKey(
  environmentId: EnvironmentId,
  workspaceRoot: string,
  relativePath: string,
): string {
  return NodeCrypto.createHash("sha256")
    .update(`${environmentId}\0${workspaceRoot}\0${relativePath}`)
    .digest("hex");
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function defaultYield(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

async function defaultGetFreeDiskBytes(cacheRoot: string): Promise<number | null> {
  try {
    const stats = await NodeFSP.statfs(cacheRoot);

    return Math.max(0, Math.floor(stats.bavail * stats.bsize));
  } catch {
    return null;
  }
}

function clampConcurrency(value?: number): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_UNLINK_CONCURRENCY;

  return Math.max(MIN_UNLINK_CONCURRENCY, Math.min(MAX_UNLINK_CONCURRENCY, Math.floor(value)));
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await NodeFSP.lstat(filePath);

    return true;
  } catch {
    return false;
  }
}

export async function estimatePathSizeBytes(targetPath: string): Promise<number> {
  let rootStat;

  try {
    rootStat = await NodeFSP.lstat(targetPath);
  } catch {
    return 0;
  }

  if (!rootStat.isDirectory()) return Math.max(0, rootStat.size);

  let total = 0;
  const stack: string[] = [targetPath];

  while (stack.length > 0) {
    const current = stack.pop()!;
    const dirEntries = await NodeFSP.readdir(current, { withFileTypes: true }).catch(() => []);

    for (const entry of dirEntries) {
      const childPath = NodePath.join(current, entry.name);

      if (entry.isDirectory()) {
        stack.push(childPath);
      } else if (entry.isFile()) {
        const st = await NodeFSP.lstat(childPath).catch(() => null);

        if (st !== null) total += Math.max(0, st.size);
      }
    }
  }

  return total;
}

export function createLocalMirrorCacheManager(options: LocalMirrorCacheManagerOptions) {
  const platform = options.platform ?? HostProcess.Platform.defaultValue();
  const concurrency = clampConcurrency(options.unlinkConcurrency);
  const retryBackoffMs = options.retryBackoffMs ?? DEFAULT_RETRY_BACKOFF_MS;
  const nowFn = options.nowFn ?? (() => Date.now());
  const sleepFn = options.sleepFn ?? defaultSleep;
  const yieldFn = options.yieldFn ?? defaultYield;
  const unlinkFileFn = options.unlinkFileFn ?? ((filePath: string) => NodeFSP.unlink(filePath));
  const rmdirFn = options.rmdirFn ?? ((dirPath: string) => NodeFSP.rmdir(dirPath));
  const getFreeDiskBytesFn = options.getFreeDiskBytes ?? defaultGetFreeDiskBytes;

  let configuredCapBytes = options.configuredCapBytes ?? LOCAL_MIRROR_DEFAULT_MAX_CACHE_BYTES;
  let autoEvict = options.autoEvict ?? true;
  let sweepSingleFilesOnQuit = options.sweepSingleFilesOnQuit ?? true;

  const metaDir = NodePath.join(options.cacheRoot, ".meta");
  const stageDir = NodePath.join(metaDir, "stage");
  const recoveryRootDir = NodePath.join(metaDir, "recovery");
  const indexPath = NodePath.join(metaDir, "cache-index.json");

  const entries = new Map<string, Types.Mutable<PersistedCacheIndexEntry>>();
  const activeKeys = new Set<string>();
  const trashQueue: string[] = [];
  let trashDrainPromise: Promise<void> | null = null;
  let initialized = false;

  const runWithRetry = async (operation: () => Promise<void>): Promise<void> => {
    try {
      await operation();

      return;
    } catch (error) {
      const code = error instanceof Error ? errnoCode(error) : undefined;

      if (code === "ENOENT") return;

      if (!code || !RETRYABLE_UNLINK_CODES.has(code)) throw error;
    }

    for (let i = 0; i < retryBackoffMs.length; i++) {
      await sleepFn(retryBackoffMs[i]!);

      try {
        await operation();

        return;
      } catch (error) {
        const code = error instanceof Error ? errnoCode(error) : undefined;

        if (code === "ENOENT") return;

        if (!code || !RETRYABLE_UNLINK_CODES.has(code) || i === retryBackoffMs.length - 1) {
          throw error;
        }
      }
    }
  };

  const unlinkTreeThrottled = async (rootPath: string): Promise<void> => {
    let rootStat;

    try {
      rootStat = await NodeFSP.lstat(rootPath);
    } catch (error) {
      if (error instanceof Error && errnoCode(error) === "ENOENT") return;
      throw error;
    }

    if (!rootStat.isDirectory()) {
      await runWithRetry(() => unlinkFileFn(rootPath)).catch(() => undefined);

      return;
    }

    const dirsBottomUp: string[] = [];
    const stack: string[] = [rootPath];
    let pendingFiles: string[] = [];

    const flushFileBatch = async () => {
      if (pendingFiles.length === 0) return;

      const batch = pendingFiles;
      pendingFiles = [];

      await Promise.all(
        batch.map((filePath) => runWithRetry(() => unlinkFileFn(filePath)).catch(() => undefined)),
      );
      await yieldFn();
    };

    while (stack.length > 0) {
      const currentDir = stack.pop()!;
      dirsBottomUp.push(currentDir);

      let dirEntries;

      try {
        dirEntries = await NodeFSP.readdir(currentDir, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const entry of dirEntries) {
        const childPath = NodePath.join(currentDir, entry.name);

        if (entry.isDirectory()) {
          stack.push(childPath);
        } else {
          pendingFiles.push(childPath);

          if (pendingFiles.length >= concurrency) {
            await flushFileBatch();
          }
        }
      }
    }

    await flushFileBatch();

    for (let i = dirsBottomUp.length - 1; i >= 0; i--) {
      const dirPath = dirsBottomUp[i]!;
      await runWithRetry(() => rmdirFn(dirPath)).catch(() =>
        NodeFSP.rm(dirPath, { recursive: true, force: true }).catch(() => undefined),
      );

      if ((dirsBottomUp.length - i) % concurrency === 0) {
        await yieldFn();
      }
    }
  };

  const startTrashDrain = (): Promise<void> => {
    if (trashDrainPromise !== null) return trashDrainPromise;

    trashDrainPromise = (async () => {
      try {
        while (trashQueue.length > 0) {
          const nextPath = trashQueue.shift()!;
          await unlinkTreeThrottled(nextPath);
          await yieldFn();
        }
      } finally {
        trashDrainPromise = null;
      }
    })();

    return trashDrainPromise;
  };

  const fastTrashPath = async (
    targetPath: string,
    opts?: { readonly deferUnlink?: boolean },
  ): Promise<string | null> => {
    try {
      await NodeFSP.lstat(targetPath);
    } catch (error) {
      if (error instanceof Error && errnoCode(error) === "ENOENT") return null;
      throw error;
    }

    await NodeFSP.mkdir(metaDir, { recursive: true, mode: 0o700 });
    const trashPath = NodePath.join(metaDir, `.trash-${NodeCrypto.randomUUID()}`);

    try {
      await runWithRetry(() => NodeFSP.rename(targetPath, trashPath));
    } catch (error) {
      const code = error instanceof Error ? errnoCode(error) : undefined;

      if (code === "ENOENT") return null;

      if (code === "EXDEV") {
        trashQueue.push(targetPath);

        if (!opts?.deferUnlink) {
          void startTrashDrain();
        }

        return targetPath;
      }

      throw error;
    }

    trashQueue.push(trashPath);

    if (!opts?.deferUnlink) {
      void startTrashDrain();
    }

    return trashPath;
  };

  const persistIndex = async (): Promise<void> => {
    await NodeFSP.mkdir(stageDir, { recursive: true, mode: 0o700 });
    const tmpPath = NodePath.join(stageDir, `.wino-stage-${NodeCrypto.randomUUID()}`);

    const payload = JSON.stringify({
      version: 1,
      entries: Array.from(entries.values()),
    });

    await NodeFSP.writeFile(tmpPath, payload, { encoding: "utf8", mode: 0o600 });

    try {
      await runWithRetry(() => NodeFSP.rename(tmpPath, indexPath));
    } catch (error) {
      await NodeFSP.rm(tmpPath, { force: true }).catch(() => undefined);
      throw error;
    }
  };

  const loadIndex = async (): Promise<void> => {
    entries.clear();
    const raw = await NodeFSP.readFile(indexPath, "utf8").catch(() => null);

    if (raw === null) return;

    const decoded = decodePersistedCacheIndex(raw);

    if (Option.isNone(decoded)) return;

    for (const entry of decoded.value.entries) {
      entries.set(entry.key, { ...entry });
    }
  };

  const sweepStartupOrphans = async (): Promise<LocalMirrorCacheInitReport> => {
    const orphanPaths: string[] = [];

    const metaEntries = await NodeFSP.readdir(metaDir, { withFileTypes: true }).catch(() => []);

    for (const entry of metaEntries) {
      if (entry.name.startsWith(".trash-") || entry.name.startsWith(".stage-")) {
        const fullPath = NodePath.join(metaDir, entry.name);
        orphanPaths.push(fullPath);
        trashQueue.push(fullPath);
      }
    }

    const stageEntries = await NodeFSP.readdir(stageDir, { withFileTypes: true }).catch(() => []);

    for (const entry of stageEntries) {
      if (entry.name.startsWith(".wino-stage-") || entry.name.startsWith(".stage-")) {
        const fullPath = NodePath.join(stageDir, entry.name);
        orphanPaths.push(fullPath);
        trashQueue.push(fullPath);
      }
    }

    if (orphanPaths.length > 0) {
      void startTrashDrain();
    }

    return {
      sweptOrphans: orphanPaths.length,
      orphanPaths,
    };
  };

  const initialize = async (): Promise<LocalMirrorCacheInitReport> => {
    await ensureLocalMirrorCacheDirectories(options.cacheRoot, platform);
    await NodeFSP.mkdir(recoveryRootDir, { recursive: true, mode: 0o700 });

    if (platform !== "win32") {
      await NodeFSP.chmod(recoveryRootDir, 0o700).catch(() => undefined);
    }

    await loadIndex();
    initialized = true;

    return sweepStartupOrphans();
  };

  const ensureInitialized = async (): Promise<void> => {
    if (!initialized) {
      await initialize();
    }
  };

  const standbyPathForProject = (projectId: string): string =>
    NodePath.join(metaDir, resolveStandbySlotName(projectId));

  const hasStandbySlot = async (projectId: string): Promise<boolean> =>
    pathExists(standbyPathForProject(projectId));

  const acquireStandbySlot = async (projectId: string, targetPath: string): Promise<boolean> => {
    await ensureInitialized();
    const slotPath = standbyPathForProject(projectId);

    if (!(await pathExists(slotPath))) return false;

    await NodeFSP.mkdir(NodePath.dirname(targetPath), { recursive: true, mode: 0o700 });

    try {
      await runWithRetry(() => NodeFSP.rename(slotPath, targetPath));
      await NodeFSP.rm(resolveStandbyMetadataPath(options.cacheRoot, projectId), {
        force: true,
      }).catch(() => undefined);

      return true;
    } catch (error) {
      if (error instanceof Error && errnoCode(error) === "ENOENT") return false;
      throw error;
    }
  };

  const disposeEntryFiles = async (
    entry: PersistedCacheIndexEntry,
    opts: { readonly allowStandbyRecycle: boolean },
  ): Promise<{ readonly action: "recycled" | "trashed"; readonly standbyPath?: string }> => {
    let action: "recycled" | "trashed" = "trashed";
    let standbyPath: string | undefined;

    if (
      opts.allowStandbyRecycle &&
      entry.kind === "mirror" &&
      !entry.dirty &&
      entry.conflictCount === 0 &&
      entry.projectId !== undefined &&
      entry.projectId.length > 0
    ) {
      const candidateSlot = standbyPathForProject(entry.projectId);

      if (!(await pathExists(candidateSlot)) && (await pathExists(entry.localPath))) {
        try {
          await runWithRetry(() => NodeFSP.rename(entry.localPath, candidateSlot));

          const recycleMetaInput: Types.Mutable<
            Parameters<typeof writeRecycledStandbySlotMetadata>[0]
          > = {
            cacheRoot: options.cacheRoot,
            projectId: entry.projectId,
            environmentId: entry.environmentId,
            sourceWorkspaceRoot: entry.workspaceRoot,
            slotPath: candidateSlot,
            estimatedBytes: entry.sizeBytes,
            createdAtMs: nowFn(),
            platform,
          };

          if (entry.ancestorMetaPath !== undefined) {
            recycleMetaInput.ancestorMetaPath = entry.ancestorMetaPath;
          }

          await writeRecycledStandbySlotMetadata(recycleMetaInput).catch(() => undefined);
          action = "recycled";
          standbyPath = candidateSlot;
        } catch {
          await fastTrashPath(entry.localPath);
        }
      } else {
        await fastTrashPath(entry.localPath);
      }
    } else {
      await fastTrashPath(entry.localPath);
    }

    if (entry.ancestorMetaPath !== undefined) {
      await fastTrashPath(entry.ancestorMetaPath).catch(() => undefined);
    }

    if (entry.conflictDirPath !== undefined) {
      await fastTrashPath(entry.conflictDirPath).catch(() => undefined);
    }

    return standbyPath !== undefined ? { action, standbyPath } : { action };
  };

  const stopEntrySync = async (entry: PersistedCacheIndexEntry): Promise<void> => {
    activeKeys.delete(entry.key);

    if (entry.kind === "mirror" && options.onStopMirror) {
      await options
        .onStopMirror({
          environmentId: entry.environmentId,
          workspaceRoot: entry.workspaceRoot,
        })
        .catch(() => undefined);
    } else if (entry.kind === "single-file" && entry.relativePath && options.onStopSingleFile) {
      await options
        .onStopSingleFile({
          environmentId: entry.environmentId,
          workspaceRoot: entry.workspaceRoot,
          relativePath: entry.relativePath,
        })
        .catch(() => undefined);
    }
  };

  const toPublicEntry = (entry: PersistedCacheIndexEntry): DesktopLocalMirrorCacheEntry => {
    const out: Types.Mutable<DesktopLocalMirrorCacheEntry> = {
      key: entry.key,
      kind: entry.kind,
      environmentId: entry.environmentId,
      workspaceRoot: entry.workspaceRoot,
      localPath: entry.localPath,
      openCount: Math.max(0, Math.floor(entry.openCount)),
      lastOpenedAt: entry.lastOpenedAt,
      lastActivityAt: entry.lastActivityAt,
      sizeBytes: Math.max(0, Math.floor(entry.sizeBytes)),
      pinned: entry.pinned,
      active: activeKeys.has(entry.key),
      dirty: entry.dirty,
      conflictCount: Math.max(0, Math.floor(entry.conflictCount)),
    };

    if (entry.environmentLabel !== undefined) out.environmentLabel = entry.environmentLabel;

    if (entry.relativePath !== undefined) out.relativePath = entry.relativePath;

    if (entry.projectId !== undefined) out.projectId = entry.projectId;

    return out;
  };

  const recordOpen = async (input: RecordLocalMirrorOpenInput): Promise<void> => {
    await ensureInitialized();
    const now = nowFn();

    const key =
      input.kind === "mirror"
        ? resolveWorkspaceMirrorKey(input.environmentId, input.workspaceRoot)
        : singleFileIndexKey(input.environmentId, input.workspaceRoot, input.relativePath ?? "");

    const existing = entries.get(key);

    if (existing !== undefined) {
      existing.openCount += 1;
      existing.lastOpenedAt = now;
      existing.lastActivityAt = now;
      existing.sizeBytes = Math.max(0, Math.floor(input.sizeBytes));
      existing.localPath = input.localPath;
      existing.remoteDeleted = false;

      if (input.environmentLabel !== undefined) existing.environmentLabel = input.environmentLabel;

      if (input.projectId !== undefined) existing.projectId = input.projectId;

      if (input.ancestorMetaPath !== undefined) existing.ancestorMetaPath = input.ancestorMetaPath;

      if (input.conflictDirPath !== undefined) existing.conflictDirPath = input.conflictDirPath;
    } else {
      const next: Types.Mutable<PersistedCacheIndexEntry> = {
        key,
        kind: input.kind,
        environmentId: input.environmentId,
        workspaceRoot: input.workspaceRoot,
        localPath: input.localPath,
        openCount: 1,
        lastOpenedAt: now,
        lastActivityAt: now,
        sizeBytes: Math.max(0, Math.floor(input.sizeBytes)),
        pinned: false,
        dirty: false,
        conflictCount: 0,
      };

      if (input.environmentLabel !== undefined) next.environmentLabel = input.environmentLabel;

      if (input.relativePath !== undefined) next.relativePath = input.relativePath;

      if (input.projectId !== undefined) next.projectId = input.projectId;

      if (input.ancestorMetaPath !== undefined) next.ancestorMetaPath = input.ancestorMetaPath;

      if (input.conflictDirPath !== undefined) next.conflictDirPath = input.conflictDirPath;

      entries.set(key, next);
    }

    if (input.markActive !== false) {
      activeKeys.add(key);
    }

    await persistIndex();
  };

  const updateMirrorState = async (input: {
    readonly environmentId: EnvironmentId;
    readonly workspaceRoot: string;
    readonly active?: boolean;
    readonly dirty?: boolean;
    readonly conflictCount?: number;
    readonly sizeBytes?: number;
  }): Promise<void> => {
    await ensureInitialized();
    const key = resolveWorkspaceMirrorKey(input.environmentId, input.workspaceRoot);
    const entry = entries.get(key);

    if (entry === undefined) return;

    if (input.active !== undefined) {
      if (input.active) activeKeys.add(key);
      else activeKeys.delete(key);
    }

    let changed = false;

    if (input.dirty !== undefined && entry.dirty !== input.dirty) {
      entry.dirty = input.dirty;
      changed = true;
    }

    if (input.conflictCount !== undefined && entry.conflictCount !== input.conflictCount) {
      entry.conflictCount = Math.max(0, Math.floor(input.conflictCount));
      changed = true;
    }

    if (input.sizeBytes !== undefined) {
      const normalized = Math.max(0, Math.floor(input.sizeBytes));

      if (entry.sizeBytes !== normalized) {
        entry.sizeBytes = normalized;
        changed = true;
      }
    }

    entry.lastActivityAt = nowFn();

    if (changed) {
      await persistIndex();
    }
  };

  const updateSingleFileState = async (input: {
    readonly environmentId: EnvironmentId;
    readonly workspaceRoot: string;
    readonly relativePath: string;
    readonly active?: boolean;
    readonly dirty?: boolean;
    readonly conflictCount?: number;
    readonly sizeBytes?: number;
  }): Promise<void> => {
    await ensureInitialized();
    const key = singleFileIndexKey(input.environmentId, input.workspaceRoot, input.relativePath);
    const entry = entries.get(key);

    if (entry === undefined) return;

    if (input.active !== undefined) {
      if (input.active) activeKeys.add(key);
      else activeKeys.delete(key);
    }

    let changed = false;

    if (input.dirty !== undefined && entry.dirty !== input.dirty) {
      entry.dirty = input.dirty;
      changed = true;
    }

    if (input.conflictCount !== undefined && entry.conflictCount !== input.conflictCount) {
      entry.conflictCount = Math.max(0, Math.floor(input.conflictCount));
      changed = true;
    }

    if (input.sizeBytes !== undefined) {
      const normalized = Math.max(0, Math.floor(input.sizeBytes));

      if (entry.sizeBytes !== normalized) {
        entry.sizeBytes = normalized;
        changed = true;
      }
    }

    entry.lastActivityAt = nowFn();

    if (changed) {
      await persistIndex();
    }
  };

  const setPinned = async (input: {
    readonly environmentId: EnvironmentId;
    readonly workspaceRoot: string;
    readonly pinned: boolean;
  }): Promise<boolean> => {
    await ensureInitialized();
    const key = resolveWorkspaceMirrorKey(input.environmentId, input.workspaceRoot);
    const entry = entries.get(key);

    if (entry === undefined) return false;

    entry.pinned = input.pinned;
    await persistIndex();

    return true;
  };

  const pinMirror = (input: {
    readonly environmentId: EnvironmentId;
    readonly workspaceRoot: string;
  }): Promise<boolean> => setPinned({ ...input, pinned: true });

  const unpinMirror = (input: {
    readonly environmentId: EnvironmentId;
    readonly workspaceRoot: string;
  }): Promise<boolean> => setPinned({ ...input, pinned: false });

  const removeMirror = async (
    input: DesktopLocalMirrorRemoveMirrorInput,
  ): Promise<DesktopLocalMirrorRemoveMirrorResult> => {
    await ensureInitialized();
    const key = resolveWorkspaceMirrorKey(input.environmentId, input.workspaceRoot);
    const entry = entries.get(key);

    if (entry === undefined) {
      return { removed: false, action: "not-found", reclaimedBytes: 0 };
    }

    if (input.force !== true && (entry.dirty || entry.conflictCount > 0)) {
      return {
        removed: false,
        action: "protected",
        reclaimedBytes: 0,
        reason:
          entry.dirty && entry.conflictCount > 0
            ? "Mirror has unpushed local edits and unresolved conflicts."
            : entry.dirty
              ? "Mirror has unpushed local edits."
              : "Mirror has unresolved conflicts.",
      };
    }

    await stopEntrySync(entry);

    const disposed = await disposeEntryFiles(entry, { allowStandbyRecycle: true });
    const reclaimedBytes = Math.max(0, Math.floor(entry.sizeBytes));
    entries.delete(key);
    await persistIndex();

    return disposed.standbyPath !== undefined
      ? {
          removed: true,
          action: disposed.action,
          reclaimedBytes,
          standbyPath: disposed.standbyPath,
        }
      : {
          removed: true,
          action: disposed.action,
          reclaimedBytes,
        };
  };

  const notifyWorktreeDeleted = async (input: {
    readonly environmentId: EnvironmentId;
    readonly workspaceRoot: string;
  }): Promise<DesktopLocalMirrorRemoveMirrorResult> => {
    await ensureInitialized();
    const key = resolveWorkspaceMirrorKey(input.environmentId, input.workspaceRoot);
    const entry = entries.get(key);

    if (entry === undefined) {
      return { removed: false, action: "not-found", reclaimedBytes: 0 };
    }

    entry.remoteDeleted = true;

    if (entry.pinned || activeKeys.has(key) || entry.dirty || entry.conflictCount > 0) {
      await persistIndex();

      return {
        removed: false,
        action: "protected",
        reclaimedBytes: 0,
        reason: "Protected mirror kept despite remote worktree deletion.",
      };
    }

    const disposed = await disposeEntryFiles(entry, { allowStandbyRecycle: true });
    const reclaimedBytes = Math.max(0, Math.floor(entry.sizeBytes));
    entries.delete(key);
    await persistIndex();

    return disposed.standbyPath !== undefined
      ? {
          removed: true,
          action: disposed.action,
          reclaimedBytes,
          standbyPath: disposed.standbyPath,
        }
      : {
          removed: true,
          action: disposed.action,
          reclaimedBytes,
        };
  };

  const clearCache = async (
    input?: DesktopLocalMirrorClearCacheInput,
  ): Promise<DesktopLocalMirrorClearCacheResult> => {
    await ensureInitialized();
    const includePinned = input?.includePinned === true;

    let removedCount = 0;
    let recycledCount = 0;
    let skippedCount = 0;
    let reclaimedBytes = 0;

    for (const entry of Array.from(entries.values())) {
      const isProtected =
        activeKeys.has(entry.key) ||
        entry.dirty ||
        entry.conflictCount > 0 ||
        (entry.pinned && !includePinned);

      if (isProtected) {
        skippedCount += 1;
        continue;
      }

      await stopEntrySync(entry);
      const disposed = await disposeEntryFiles(entry, { allowStandbyRecycle: true });

      if (disposed.action === "recycled") recycledCount += 1;
      removedCount += 1;
      reclaimedBytes += Math.max(0, Math.floor(entry.sizeBytes));
      entries.delete(entry.key);
    }

    await persistIndex();

    return {
      removedCount,
      recycledCount,
      skippedCount,
      reclaimedBytes,
    };
  };

  const runEvictionSweep = async (
    sweepOptions?: LocalMirrorEvictionSweepOptions,
  ): Promise<LocalMirrorEvictionSweepReport> => {
    await ensureInitialized();
    const capBytes = sweepOptions?.configuredCapBytes ?? configuredCapBytes;
    const freeDiskBytes = await getFreeDiskBytesFn(options.cacheRoot);

    const candidates = Array.from(entries.values()).map((entry) => ({
      ...entry,
      active: activeKeys.has(entry.key),
    }));

    const planInput: Parameters<typeof planLocalMirrorEviction<(typeof candidates)[number]>>[0] =
      freeDiskBytes !== null
        ? {
            entries: candidates,
            nowMs: nowFn(),
            configuredCapBytes: capBytes,
            freeDiskBytes,
            trigger: sweepOptions?.trigger ?? "periodic",
            autoEvict: sweepOptions?.autoEvict ?? autoEvict,
            sweepSingleFilesOnQuit: sweepOptions?.sweepSingleFilesOnQuit ?? sweepSingleFilesOnQuit,
          }
        : {
            entries: candidates,
            nowMs: nowFn(),
            configuredCapBytes: capBytes,
            trigger: sweepOptions?.trigger ?? "periodic",
            autoEvict: sweepOptions?.autoEvict ?? autoEvict,
            sweepSingleFilesOnQuit: sweepOptions?.sweepSingleFilesOnQuit ?? sweepSingleFilesOnQuit,
          };

    const plan = planLocalMirrorEviction(planInput);

    let recycledCount = 0;
    let reclaimedBytes = 0;

    for (const planned of plan.evictions) {
      const entry = entries.get(planned.entry.key);

      if (entry === undefined) continue;

      await stopEntrySync(entry);
      const disposed = await disposeEntryFiles(entry, { allowStandbyRecycle: true });

      if (disposed.action === "recycled") recycledCount += 1;
      reclaimedBytes += Math.max(0, Math.floor(entry.sizeBytes));
      entries.delete(entry.key);
    }

    if (plan.evictions.length > 0) {
      await persistIndex();
    }

    return {
      evictedCount: plan.evictions.length,
      recycledCount,
      reclaimedBytes,
      effectiveCapBytes: plan.effectiveCapBytes,
      remainingBytes: plan.projectedBytesAfter,
    };
  };

  const countStandbySlots = async (): Promise<number> => {
    const metaEntries = await NodeFSP.readdir(metaDir, { withFileTypes: true }).catch(() => []);

    return metaEntries.filter(
      (e) => e.isDirectory() && e.name.startsWith(".standby-") && e.name !== STANDBY_META_DIR_NAME,
    ).length;
  };

  const getCacheStats = async (opts?: {
    readonly configuredCapBytes?: number;
  }): Promise<DesktopLocalMirrorCacheStats> => {
    await ensureInitialized();
    const capBytes = opts?.configuredCapBytes ?? configuredCapBytes;
    const freeDiskBytes = await getFreeDiskBytesFn(options.cacheRoot);

    const effectiveCapBytes = computeEffectiveCacheCapBytes(capBytes, freeDiskBytes ?? undefined);

    const publicEntries = Array.from(entries.values()).map(toPublicEntry);
    let totalBytes = 0;
    let mirrorCount = 0;
    let singleFileCount = 0;
    let pinnedCount = 0;
    let dirtyCount = 0;
    let conflictedCount = 0;

    for (const entry of publicEntries) {
      totalBytes += entry.sizeBytes;

      if (entry.kind === "mirror") mirrorCount += 1;
      else singleFileCount += 1;

      if (entry.pinned) pinnedCount += 1;

      if (entry.dirty) dirtyCount += 1;

      if (entry.conflictCount > 0) conflictedCount += 1;
    }

    const standbyCount = await countStandbySlots();

    return {
      totalBytes,
      configuredCapBytes: Math.max(0, Math.floor(capBytes)),
      effectiveCapBytes,
      freeDiskBytes,
      mirrorCount,
      singleFileCount,
      pinnedCount,
      dirtyCount,
      conflictedCount,
      standbyCount,
      pendingTrashCount: trashQueue.length,
      entries: publicEntries,
    };
  };

  const purgeEnvironmentOnRevocation = async (
    input: DesktopLocalMirrorPurgeEnvironmentInput,
  ): Promise<DesktopLocalMirrorPurgeEnvironmentResult> => {
    await ensureInitialized();

    if (options.onStopEnvironmentSync) {
      await options.onStopEnvironmentSync(input.environmentId).catch(() => undefined);
    }

    const matching = Array.from(entries.values()).filter(
      (entry) => entry.environmentId === input.environmentId,
    );

    let purgedCount = 0;
    let reclaimedBytes = 0;
    const preservedEntries: DesktopLocalMirrorPreservedEntry[] = [];
    let recoveryDirPath: string | null = null;

    const ensureRecoveryDir = async (): Promise<string> => {
      if (recoveryDirPath !== null) return recoveryDirPath;

      const envSlug = `${toReadableSlug(input.environmentLabel ?? input.environmentId, "env", 20)}-${shortHash4(input.environmentId)}`;
      const dir = NodePath.join(recoveryRootDir, `${envSlug}-${nowFn()}`);
      await NodeFSP.mkdir(dir, { recursive: true, mode: 0o700 });

      if (platform !== "win32") {
        await NodeFSP.chmod(dir, 0o700).catch(() => undefined);
      }

      recoveryDirPath = dir;

      return dir;
    };

    for (const entry of matching) {
      activeKeys.delete(entry.key);
      const hasDirty = entry.dirty;
      const hasConflict = entry.conflictCount > 0;

      if (hasDirty || hasConflict) {
        const reason: DesktopLocalMirrorPreservedEntry["reason"] =
          hasDirty && hasConflict ? "dirty-and-conflicted" : hasDirty ? "dirty" : "conflicted";

        const baseRecoveryDir = await ensureRecoveryDir();
        const entrySlug = `${toReadableSlug(NodePath.basename(entry.localPath), "item", 28)}-${entry.key.slice(0, 6)}`;
        const destPath = NodePath.join(baseRecoveryDir, entrySlug);

        if (await pathExists(entry.localPath)) {
          await runWithRetry(() => NodeFSP.rename(entry.localPath, destPath));
        } else {
          await NodeFSP.mkdir(destPath, { recursive: true, mode: 0o700 });
        }

        if (entry.conflictDirPath && (await pathExists(entry.conflictDirPath))) {
          const conflictDest = NodePath.join(baseRecoveryDir, `${entrySlug}-conflicts`);
          await runWithRetry(() => NodeFSP.rename(entry.conflictDirPath!, conflictDest)).catch(
            () => undefined,
          );
        }

        if (entry.ancestorMetaPath) {
          await fastTrashPath(entry.ancestorMetaPath).catch(() => undefined);
        }

        const preserved: Types.Mutable<DesktopLocalMirrorPreservedEntry> = {
          key: entry.key,
          kind: entry.kind,
          workspaceRoot: entry.workspaceRoot,
          reason,
          recoveryPath: destPath,
        };

        if (entry.relativePath !== undefined) preserved.relativePath = entry.relativePath;

        preservedEntries.push(preserved);
        entries.delete(entry.key);
      } else {
        // Security invariant: never recycle revoked environment data into a standby slot.
        await disposeEntryFiles(entry, { allowStandbyRecycle: false });
        purgedCount += 1;
        reclaimedBytes += Math.max(0, Math.floor(entry.sizeBytes));
        entries.delete(entry.key);
      }
    }

    if (recoveryDirPath !== null && preservedEntries.length > 0) {
      const manifestPath = NodePath.join(recoveryDirPath, "recovery-manifest.json");
      await NodeFSP.writeFile(
        manifestPath,
        JSON.stringify(
          {
            version: 1,
            environmentId: input.environmentId,
            environmentLabel: input.environmentLabel ?? null,
            reason: input.reason ?? "revoked",
            createdAt: nowFn(),
            preservedEntries,
          },
          null,
          2,
        ),
        { encoding: "utf8", mode: 0o600 },
      );
    }

    if (matching.length > 0) {
      await persistIndex();
    }

    const warning =
      preservedEntries.length > 0 && recoveryDirPath !== null
        ? `Preserved ${preservedEntries.length} Local Mirror ${preservedEntries.length === 1 ? "item" : "items"} with unpushed edits or held conflicts in ${recoveryDirPath}.`
        : null;

    return {
      environmentId: input.environmentId,
      purgedCount,
      reclaimedBytes,
      preservedCount: preservedEntries.length,
      recoveryDirPath,
      preservedEntries,
      warning,
    };
  };

  const updatePolicyConfig = (patch: {
    readonly configuredCapBytes?: number;
    readonly autoEvict?: boolean;
    readonly sweepSingleFilesOnQuit?: boolean;
  }): void => {
    if (patch.configuredCapBytes !== undefined) configuredCapBytes = patch.configuredCapBytes;

    if (patch.autoEvict !== undefined) autoEvict = patch.autoEvict;

    if (patch.sweepSingleFilesOnQuit !== undefined) {
      sweepSingleFilesOnQuit = patch.sweepSingleFilesOnQuit;
    }
  };

  const drainTrashQueue = async (): Promise<void> => {
    let activeDrain = trashDrainPromise;

    while (trashQueue.length > 0 || activeDrain !== null) {
      await (activeDrain ?? startTrashDrain());
      activeDrain = trashDrainPromise;
    }
  };

  return {
    get initialized() {
      return initialized;
    },
    initialize,
    fastTrashPath,
    sweepStartupOrphans,
    drainTrashQueue,
    hasStandbySlot,
    acquireStandbySlot,
    recordOpen,
    updateMirrorState,
    updateSingleFileState,
    setPinned,
    pinMirror,
    unpinMirror,
    removeMirror,
    notifyWorktreeDeleted,
    clearCache,
    runEvictionSweep,
    getCacheStats,
    purgeEnvironmentOnRevocation,
    updatePolicyConfig,
  };
}
