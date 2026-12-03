// @effect-diagnostics globalTimers:off globalDate:off nodeBuiltinImport:off -- Runs inside Desktop UtilityProcess cache lifecycle manager outside Effect runtime.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { EnvironmentId } from "@t3tools/contracts";
import type * as C from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Evict from "@t3tools/shared/localMirrorEviction";
import { isExcludedLocalMirrorPath } from "@t3tools/shared/localMirrorFilter";
import { errnoCode, toReadableSlug } from "@t3tools/shared/localMirrorPath";
import * as Schema from "effect/Schema";
import type * as Types from "effect/Types";
import {
  ensureLocalMirrorCacheDirectories,
  resolveWorkspaceMirrorKey,
} from "./LocalMirrorCacheLayout.ts";
import * as S from "./localMirrorShared.ts";
import {
  resolveStandbySlotName,
  STANDBY_META_DIR_NAME,
  writeRecycledStandbySlotMetadata,
} from "./LocalMirrorStandbyPool.ts";

const RETRY_CODES = new Set(["EBUSY", "EACCES", "EPERM", "ENOTEMPTY"]);
const DEFAULT_BACKOFF = [20, 50, 100, 250] as const;

const IndexEntrySchema = Schema.Struct({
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

type IndexEntry = typeof IndexEntrySchema.Type;

type MirrorRef = { readonly environmentId: EnvironmentId; readonly workspaceRoot: string };

type EntryPatch = {
  readonly active?: boolean;
  readonly dirty?: boolean;
  readonly conflictCount?: number;
  readonly sizeBytes?: number;
};

const decodeIndex = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ version: Schema.Literal(1), entries: Schema.Array(IndexEntrySchema) }),
  ),
);

const decodeSingleAnc = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ sha256: Schema.String })),
);

const decodeStandbyEnv = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ environmentId: Schema.String })),
);

const singleFileKey = (envId: EnvironmentId, root: string, rel: string) =>
  S.sha256Hex(`${envId}\0${root}\0${rel}`);

const clampInt = (n: number) => Math.max(0, Math.floor(n));

const isStandbyDir = (d: { isDirectory(): boolean; name: string }) =>
  d.isDirectory() && d.name.startsWith(".standby-") && d.name !== STANDBY_META_DIR_NAME;

async function walkRawTree(rootPath: string) {
  const [dirs, files]: [string[], string[]] = [[], []];

  for (const stack = [rootPath]; stack.length;) {
    const dir = stack.pop()!;
    dirs.push(dir);

    for (const e of await S.readDirs(dir)) {
      const p = NodePath.join(dir, e.name);

      if (e.isDirectory()) stack.push(p);
      else files.push(p);
    }
  }

  return { dirs, files };
}

export async function estimatePathSizeBytes(targetPath: string): Promise<number> {
  const st = await NodeFSP.lstat(targetPath).catch(() => null);

  if (!st || !st.isDirectory()) return st ? Math.max(0, st.size) : 0;
  let total = 0;

  for (const f of (await walkRawTree(targetPath)).files) {
    const fst = await NodeFSP.lstat(f).catch(() => null);

    if (fst?.isFile()) total += Math.max(0, fst.size);
  }

  return total;
}

export function createLocalMirrorCacheManager(options: {
  readonly cacheRoot: string;
  readonly platform?: NodeJS.Platform;
  readonly configuredCapBytes?: number;
  readonly autoEvict?: boolean;
  readonly sweepSingleFilesOnQuit?: boolean;
  readonly retryBackoffMs?: readonly number[];
  readonly nowFn?: () => number;
  readonly sleepFn?: (ms: number) => Promise<void>;
  readonly yieldFn?: () => Promise<void>;
  readonly unlinkFileFn?: (filePath: string) => Promise<void>;
  readonly renameFn?: (oldPath: string, newPath: string) => Promise<void>;
  readonly getFreeDiskBytes?: (cacheRoot: string) => Promise<number | null>;
  readonly onStopMirror?: (input: MirrorRef) => Promise<void>;
  readonly onStopSingleFile?: (
    input: MirrorRef & { readonly relativePath: string },
  ) => Promise<void>;
  readonly onStopEnvironmentSync?: (environmentId: EnvironmentId) => Promise<void>;
}) {
  const platform = options.platform ?? HostProcess.Platform.defaultValue();
  const backoff = options.retryBackoffMs ?? DEFAULT_BACKOFF;
  const nowFn = options.nowFn ?? (() => Date.now());
  const sleepFn = options.sleepFn ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const yieldFn = options.yieldFn ?? (() => new Promise<void>((r) => setImmediate(r)));
  const unlinkFileFn = options.unlinkFileFn ?? ((p: string) => NodeFSP.unlink(p));
  const renameFn = options.renameFn ?? ((a: string, b: string) => NodeFSP.rename(a, b));

  const getFreeDiskBytes =
    options.getFreeDiskBytes ??
    ((root: string) =>
      NodeFSP.statfs(root).then(
        (s) => clampInt(s.bavail * s.bsize),
        () => null,
      ));

  let configuredCapBytes = options.configuredCapBytes ?? Evict.LOCAL_MIRROR_DEFAULT_MAX_CACHE_BYTES;

  let [autoEvict, sweepSingleFilesOnQuit, initialized, persistPending] = [
    options.autoEvict ?? true,
    options.sweepSingleFilesOnQuit ?? true,
    false,
    false,
  ];

  const metaDir = NodePath.join(options.cacheRoot, ".meta");
  const stageDir = NodePath.join(metaDir, "stage");
  const recoveryRootDir = NodePath.join(metaDir, "recovery");
  const standbyMetaDir = NodePath.join(metaDir, STANDBY_META_DIR_NAME);
  const indexPath = NodePath.join(metaDir, "cache-index.json");
  const entries = new Map<string, Types.Mutable<IndexEntry>>();
  const activeKeys = new Set<string>();
  const trashQueue: string[] = [];
  let [trashDrain, persistChain]: [Promise<void> | null, Promise<void> | null] = [null, null];

  const runWithRetry = async (op: () => Promise<void>) => {
    for (let i = 0; i <= backoff.length; i += 1) {
      try {
        return await op();
      } catch (e) {
        const code = e instanceof Error ? errnoCode(e) : undefined;

        if (code === "ENOENT") return;

        if (!code || !RETRY_CODES.has(code) || i === backoff.length) throw e;
        await sleepFn(backoff[i]!);
      }
    }
  };

  const unlinkTreeThrottled = async (rootPath: string) => {
    const st = await NodeFSP.lstat(rootPath).catch(() => null);

    if (!st) return;

    if (!st.isDirectory())
      return void (await runWithRetry(() => unlinkFileFn(rootPath)).catch(() => undefined));
    const { dirs, files } = await walkRawTree(rootPath);
    await S.runConcurrent(files, 24, (f) =>
      runWithRetry(() => unlinkFileFn(f)).catch(() => undefined),
    );
    await yieldFn();

    for (let i = dirs.length - 1; i >= 0; i -= 1)
      await runWithRetry(() => NodeFSP.rmdir(dirs[i]!)).catch(() => S.rmQuiet(dirs[i]!));
  };

  const startTrashDrain = (): Promise<void> =>
    (trashDrain ??= (async () => {
      try {
        while (trashQueue.length) {
          await unlinkTreeThrottled(trashQueue.shift()!);
          await yieldFn();
        }
      } finally {
        trashDrain = null;
      }
    })());

  const fastTrashPath = async (targetPath: string) => {
    if (!(await S.pathExists(targetPath))) return;
    await S.mkdirp(metaDir);
    const trashPath = NodePath.join(metaDir, `.trash-${NodeCrypto.randomUUID()}`);
    let queued = trashPath;

    try {
      await runWithRetry(() => renameFn(targetPath, trashPath));
    } catch (e) {
      const code = e instanceof Error ? errnoCode(e) : undefined;

      if (code === "ENOENT") return;

      if (code !== "EXDEV") throw e;
      queued = targetPath;
    }

    trashQueue.push(queued);
    void startTrashDrain();
  };

  // Audit 4 M4: serialize and coalesce concurrent index writes so older snapshots never overwrite newer state.
  const persistIndex = (): Promise<void> => {
    persistPending = true;

    return (persistChain ??= (async () => {
      try {
        while (persistPending) {
          persistPending = false;
          await S.mkdirp(stageDir);
          const tmp = NodePath.join(stageDir, `.wino-stage-${NodeCrypto.randomUUID()}`);
          await NodeFSP.writeFile(
            tmp,
            JSON.stringify({ version: 1, entries: [...entries.values()] }),
            { encoding: "utf8", mode: 0o600 },
          );

          try {
            await runWithRetry(() => renameFn(tmp, indexPath));
          } catch (e) {
            await S.rmQuiet(tmp);
            throw e;
          }
        }
      } finally {
        persistChain = null;
      }
    })());
  };

  const initialize = async () => {
    await ensureLocalMirrorCacheDirectories(options.cacheRoot, platform);
    await S.mkdirp(recoveryRootDir);

    if (platform !== "win32") await NodeFSP.chmod(recoveryRootDir, 0o700).catch(() => undefined);
    entries.clear();
    const loaded = await S.readJson(indexPath, decodeIndex);

    if (loaded) for (const e of loaded.entries) entries.set(e.key, { ...e });
    initialized = true;
    const orphanPaths: string[] = [];

    for (const [dir, prefixes] of [
      [metaDir, [".trash-", ".stage-"]],
      [stageDir, [".wino-stage-", ".stage-"]],
    ] as const)
      for (const e of await S.readDirs(dir))
        if (prefixes.some((p) => e.name.startsWith(p))) {
          const full = NodePath.join(dir, e.name);
          orphanPaths.push(full);
          trashQueue.push(full);
        }

    if (orphanPaths.length) void startTrashDrain();

    return { sweptOrphans: orphanPaths.length, orphanPaths };
  };

  const ensureInit = async () => {
    if (!initialized) await initialize();
  };

  // Audit 4 H5: verify disk state against persisted ancestor DB before deleting an apparently clean entry.
  const hasUnpushedDiskChanges = async (entry: IndexEntry): Promise<boolean> => {
    if (entry.dirty) return true;

    if (!entry.ancestorMetaPath || !(await S.pathExists(entry.localPath))) return false;

    if (entry.kind === "single-file") {
      const [anc, bytes] = await Promise.all([
        S.readJson(entry.ancestorMetaPath, decodeSingleAnc),
        NodeFSP.readFile(entry.localPath).catch(() => null),
      ]);

      return !anc || !bytes || S.sha256Hex(bytes) !== anc.sha256;
    }

    const ancPath = entry.ancestorMetaPath.endsWith(".json")
      ? entry.ancestorMetaPath
      : NodePath.join(entry.ancestorMetaPath, "ancestors.json");

    const loaded = await S.readJson(ancPath, S.decodeAncestorEntriesJson);

    if (!loaded) return true;
    let ioErr = false;

    const { files } = await S.walkCleanTree(entry.localPath, undefined, {
      onIoError: () => void (ioErr = true),
    });

    if (ioErr) return true;

    const expected = Object.entries(loaded.entries).filter(
      ([r, v]) => v.kind === "file" && !isExcludedLocalMirrorPath(r),
    ).length;

    if (files.length !== expected) return true;

    for (const f of files) {
      const anc = loaded.entries[f.rel];

      if (anc?.kind !== "file") return true;

      const [st, bytes] = await Promise.all([
        NodeFSP.lstat(f.abs).catch(() => null),
        NodeFSP.readFile(f.abs).catch(() => null),
      ]);

      if (!st?.isFile() || !bytes || st.size !== anc.sizeBytes || S.sha256Hex(bytes) !== anc.sha256)
        return true;
    }

    return false;
  };

  const refreshDirty = async (e: Types.Mutable<IndexEntry>) => {
    if (!e.dirty && (await hasUnpushedDiskChanges(e))) {
      e.dirty = true;

      return true;
    }

    return false;
  };

  const isProtected = (e: IndexEntry, includePinned = false, allowQuitSingleFile = false) =>
    (e.pinned && !includePinned) ||
    e.dirty ||
    e.conflictCount > 0 ||
    (activeKeys.has(e.key) && !(allowQuitSingleFile && e.kind === "single-file"));

  const standbyPathOf = (id: string) => NodePath.join(metaDir, resolveStandbySlotName(id));

  const disposeEntryFiles = async (entry: IndexEntry, allowRecycle: boolean) => {
    let action: "recycled" | "trashed" = "trashed";
    let standbyPath: string | undefined;

    const slot =
      allowRecycle &&
      entry.kind === "mirror" &&
      !entry.dirty &&
      entry.conflictCount === 0 &&
      entry.projectId
        ? standbyPathOf(entry.projectId)
        : null;

    if (slot && !(await S.pathExists(slot)) && (await S.pathExists(entry.localPath))) {
      try {
        await runWithRetry(() => renameFn(entry.localPath, slot));
        await writeRecycledStandbySlotMetadata({
          cacheRoot: options.cacheRoot,
          projectId: entry.projectId!,
          environmentId: entry.environmentId,
          sourceWorkspaceRoot: entry.workspaceRoot,
          slotPath: slot,
          ancestorMetaPath: entry.ancestorMetaPath,
          estimatedBytes: entry.sizeBytes,
          createdAtMs: nowFn(),
          platform,
        }).catch(() => undefined);
        [action, standbyPath] = ["recycled", slot];
      } catch {
        await fastTrashPath(entry.localPath);
      }
    } else await fastTrashPath(entry.localPath);

    if (entry.ancestorMetaPath) await fastTrashPath(entry.ancestorMetaPath).catch(() => undefined);

    if (entry.conflictDirPath) await fastTrashPath(entry.conflictDirPath).catch(() => undefined);

    return standbyPath ? { action, standbyPath } : { action };
  };

  const stopAndEvict = async (entry: IndexEntry, allowRecycle: boolean, stopSync = true) => {
    if (stopSync) {
      activeKeys.delete(entry.key);

      if (entry.kind === "mirror") await options.onStopMirror?.(entry).catch(() => undefined);
      else if (entry.relativePath)
        await options
          .onStopSingleFile?.({ ...entry, relativePath: entry.relativePath })
          .catch(() => undefined);
    }

    const disposed = await disposeEntryFiles(entry, allowRecycle);
    entries.delete(entry.key);

    return { ...disposed, reclaimedBytes: clampInt(entry.sizeBytes) };
  };

  const updateEntryState = async (key: string, patch: EntryPatch) => {
    await ensureInit();
    const e = entries.get(key);

    if (!e) return;

    if (patch.active !== undefined) {
      if (patch.active) activeKeys.add(key);
      else activeKeys.delete(key);
    }

    const [nextDirty, nextConflicts, nextSize] = [
      patch.dirty ?? e.dirty,
      patch.conflictCount !== undefined ? clampInt(patch.conflictCount) : e.conflictCount,
      patch.sizeBytes !== undefined ? clampInt(patch.sizeBytes) : e.sizeBytes,
    ];

    const changed =
      nextDirty !== e.dirty || nextConflicts !== e.conflictCount || nextSize !== e.sizeBytes;

    [e.dirty, e.conflictCount, e.sizeBytes, e.lastActivityAt] = [
      nextDirty,
      nextConflicts,
      nextSize,
      nowFn(),
    ];

    if (changed) await persistIndex();
  };

  return {
    initialize,
    drainTrashQueue: async () => {
      for (let cur = trashDrain; trashQueue.length || cur; cur = trashDrain)
        await (cur ?? startTrashDrain());
    },
    hasStandbySlot: (id: string) => S.pathExists(standbyPathOf(id)),
    recordOpen: async (input: {
      readonly kind: Evict.LocalMirrorCacheEntryKind;
      readonly environmentId: EnvironmentId;
      readonly environmentLabel?: string | undefined;
      readonly workspaceRoot: string;
      readonly relativePath?: string | undefined;
      readonly projectId?: string | undefined;
      readonly localPath: string;
      readonly ancestorMetaPath?: string | undefined;
      readonly conflictDirPath?: string | undefined;
      readonly sizeBytes: number;
      readonly markActive?: boolean | undefined;
    }) => {
      await ensureInit();
      const now = nowFn();

      const key =
        input.kind === "mirror"
          ? resolveWorkspaceMirrorKey(input.environmentId, input.workspaceRoot)
          : singleFileKey(input.environmentId, input.workspaceRoot, input.relativePath ?? "");

      const cur = entries.get(key);

      const next: Types.Mutable<IndexEntry> = {
        key,
        kind: input.kind,
        environmentId: input.environmentId,
        workspaceRoot: input.workspaceRoot,
        localPath: input.localPath,
        openCount: (cur?.openCount ?? 0) + 1,
        lastOpenedAt: now,
        lastActivityAt: now,
        sizeBytes: clampInt(input.sizeBytes),
        pinned: cur?.pinned ?? false,
        dirty: cur?.dirty ?? false,
        conflictCount: cur?.conflictCount ?? 0,
        remoteDeleted: false,
      };

      for (const k of [
        "environmentLabel",
        "relativePath",
        "projectId",
        "ancestorMetaPath",
        "conflictDirPath",
      ] as const)
        S.setIf(next, k, input[k] ?? cur?.[k]);
      entries.set(key, next);

      if (input.markActive !== false) activeKeys.add(key);
      await persistIndex();
    },
    updateMirrorState: (i: MirrorRef & EntryPatch) =>
      updateEntryState(resolveWorkspaceMirrorKey(i.environmentId, i.workspaceRoot), i),
    updateSingleFileState: (i: MirrorRef & { readonly relativePath: string } & EntryPatch) =>
      updateEntryState(singleFileKey(i.environmentId, i.workspaceRoot, i.relativePath), i),
    setPinned: async (input: MirrorRef & { readonly pinned: boolean }) => {
      await ensureInit();
      const e = entries.get(resolveWorkspaceMirrorKey(input.environmentId, input.workspaceRoot));

      if (!e) return false;
      e.pinned = input.pinned;
      await persistIndex();

      return true;
    },
    removeMirror: async (
      input: C.DesktopLocalMirrorRemoveMirrorInput,
    ): Promise<C.DesktopLocalMirrorRemoveMirrorResult> => {
      await ensureInit();
      const e = entries.get(resolveWorkspaceMirrorKey(input.environmentId, input.workspaceRoot));

      if (!e) return { removed: false, action: "not-found", reclaimedBytes: 0 };

      if (input.force !== true) {
        if (await refreshDirty(e)) await persistIndex();

        if (e.dirty || e.conflictCount > 0)
          return {
            removed: false,
            action: "protected",
            reclaimedBytes: 0,
            reason:
              e.dirty && e.conflictCount > 0
                ? "Mirror has unpushed local edits and unresolved conflicts."
                : e.dirty
                  ? "Mirror has unpushed local edits."
                  : "Mirror has unresolved conflicts.",
          };
      }

      const res = await stopAndEvict(e, true);
      await persistIndex();

      return { removed: true, ...res };
    },
    notifyWorktreeDeleted: async (
      input: MirrorRef,
    ): Promise<C.DesktopLocalMirrorRemoveMirrorResult> => {
      await ensureInit();
      const e = entries.get(resolveWorkspaceMirrorKey(input.environmentId, input.workspaceRoot));

      if (!e) return { removed: false, action: "not-found", reclaimedBytes: 0 };
      e.remoteDeleted = true;
      await refreshDirty(e);

      if (isProtected(e)) {
        await persistIndex();

        return {
          removed: false,
          action: "protected",
          reclaimedBytes: 0,
          reason: "Protected mirror kept despite remote worktree deletion.",
        };
      }

      const res = await stopAndEvict(e, true, false);
      await persistIndex();

      return { removed: true, ...res };
    },
    clearCache: async (
      input?: C.DesktopLocalMirrorClearCacheInput,
    ): Promise<C.DesktopLocalMirrorClearCacheResult> => {
      await ensureInit();
      const includePinned = input?.includePinned === true;
      let [removedCount, recycledCount, skippedCount, reclaimedBytes] = [0, 0, 0, 0];

      for (const e of entries.values()) {
        await refreshDirty(e);

        if (isProtected(e, includePinned)) {
          skippedCount += 1;
          continue;
        }

        const res = await stopAndEvict(e, true);

        if (res.action === "recycled") recycledCount += 1;
        removedCount += 1;
        reclaimedBytes += res.reclaimedBytes;
      }

      await persistIndex();

      return { removedCount, recycledCount, skippedCount, reclaimedBytes };
    },
    runEvictionSweep: async (opts?: {
      readonly trigger?: Evict.LocalMirrorEvictionTrigger;
      readonly configuredCapBytes?: number;
      readonly autoEvict?: boolean;
      readonly sweepSingleFilesOnQuit?: boolean;
    }) => {
      await ensureInit();
      const trigger = opts?.trigger ?? "periodic";

      const plan = Evict.planLocalMirrorEviction({
        entries: [...entries.values()].map((e) => ({ ...e, active: activeKeys.has(e.key) })),
        nowMs: nowFn(),
        configuredCapBytes: opts?.configuredCapBytes ?? configuredCapBytes,
        freeDiskBytes: (await getFreeDiskBytes(options.cacheRoot)) ?? undefined,
        trigger,
        autoEvict: opts?.autoEvict ?? autoEvict,
        sweepSingleFilesOnQuit: opts?.sweepSingleFilesOnQuit ?? sweepSingleFilesOnQuit,
      });

      let [evictedCount, recycledCount, reclaimedBytes, mutated] = [0, 0, 0, false];

      for (const p of plan.evictions) {
        const e = entries.get(p.entry.key);

        if (!e || isProtected(e, false, trigger === "quit")) continue;

        if (await hasUnpushedDiskChanges(e)) {
          e.dirty = true;
          mutated = true;
          continue;
        }

        // Audit 4 M3: re-check live protection flags after async disk verification.
        if (isProtected(e, false, trigger === "quit") || !entries.has(e.key)) continue;
        const res = await stopAndEvict(e, true);

        if (res.action === "recycled") recycledCount += 1;
        evictedCount += 1;
        reclaimedBytes += res.reclaimedBytes;
        mutated = true;
      }

      if (mutated) await persistIndex();

      return {
        evictedCount,
        recycledCount,
        reclaimedBytes,
        effectiveCapBytes: plan.effectiveCapBytes,
        remainingBytes: [...entries.values()].reduce((s, e) => s + clampInt(e.sizeBytes), 0),
      };
    },
    getCacheStats: async (opts?: {
      readonly configuredCapBytes?: number;
    }): Promise<C.DesktopLocalMirrorCacheStats> => {
      await ensureInit();
      const cap = opts?.configuredCapBytes ?? configuredCapBytes;
      const freeDiskBytes = await getFreeDiskBytes(options.cacheRoot);

      const list = [...entries.values()].map((e): C.DesktopLocalMirrorCacheEntry => {
        const out: Types.Mutable<C.DesktopLocalMirrorCacheEntry> = {
          key: e.key,
          kind: e.kind,
          environmentId: e.environmentId,
          workspaceRoot: e.workspaceRoot,
          localPath: e.localPath,
          openCount: clampInt(e.openCount),
          lastOpenedAt: e.lastOpenedAt,
          lastActivityAt: e.lastActivityAt,
          sizeBytes: clampInt(e.sizeBytes),
          pinned: e.pinned,
          active: activeKeys.has(e.key),
          dirty: e.dirty,
          conflictCount: clampInt(e.conflictCount),
        };

        S.setIf(out, "environmentLabel", e.environmentLabel);
        S.setIf(out, "relativePath", e.relativePath);
        S.setIf(out, "projectId", e.projectId);

        return out;
      });

      return {
        totalBytes: list.reduce((s, e) => s + e.sizeBytes, 0),
        configuredCapBytes: clampInt(cap),
        effectiveCapBytes: Evict.computeEffectiveCacheCapBytes(cap, freeDiskBytes ?? undefined),
        freeDiskBytes,
        mirrorCount: list.filter((e) => e.kind === "mirror").length,
        singleFileCount: list.filter((e) => e.kind !== "mirror").length,
        pinnedCount: list.filter((e) => e.pinned).length,
        dirtyCount: list.filter((e) => e.dirty).length,
        conflictedCount: list.filter((e) => e.conflictCount > 0).length,
        standbyCount: (await S.readDirs(metaDir)).filter(isStandbyDir).length,
        pendingTrashCount: trashQueue.length,
        entries: list,
      };
    },
    purgeEnvironmentOnRevocation: async (
      input: C.DesktopLocalMirrorPurgeEnvironmentInput,
    ): Promise<C.DesktopLocalMirrorPurgeEnvironmentResult> => {
      await ensureInit();
      await options.onStopEnvironmentSync?.(input.environmentId).catch(() => undefined);
      const matching = [...entries.values()].filter((e) => e.environmentId === input.environmentId);
      let [purgedCount, reclaimedBytes] = [0, 0];
      const preservedEntries: C.DesktopLocalMirrorPreservedEntry[] = [];
      const lockedPaths: string[] = [];
      let recoveryDirPath: string | null = null;

      for (const e of matching) {
        activeKeys.delete(e.key);

        try {
          await refreshDirty(e);
          const [hasDirty, hasConflict] = [e.dirty, e.conflictCount > 0];

          if (hasDirty || hasConflict) {
            if (!recoveryDirPath) {
              recoveryDirPath = NodePath.join(
                recoveryRootDir,
                `${toReadableSlug(input.environmentLabel ?? input.environmentId, "env", 20)}-${S.shortHash4(input.environmentId)}-${nowFn()}`,
              );
              await S.mkdirp(recoveryDirPath);

              if (platform !== "win32")
                await NodeFSP.chmod(recoveryDirPath, 0o700).catch(() => undefined);
            }

            const slug = `${toReadableSlug(NodePath.basename(e.localPath), "item", 28)}-${e.key.slice(0, 6)}`;
            const destPath = NodePath.join(recoveryDirPath, slug);

            if (await S.pathExists(e.localPath)) {
              await runWithRetry(() => renameFn(e.localPath, destPath)).catch(async () => {
                // Audit 4 H7: Windows EBUSY fallback copies dirty data to recovery before best-effort cleanup.
                await NodeFSP.cp(e.localPath, destPath, { recursive: true });
                await unlinkTreeThrottled(e.localPath).catch(() => undefined);

                if (await S.pathExists(e.localPath)) lockedPaths.push(e.localPath);
              });
            } else await S.mkdirp(destPath);

            if (e.conflictDirPath && (await S.pathExists(e.conflictDirPath))) {
              const cDest = NodePath.join(recoveryDirPath, `${slug}-conflicts`);
              await runWithRetry(() => renameFn(e.conflictDirPath!, cDest)).catch(() =>
                NodeFSP.cp(e.conflictDirPath!, cDest, { recursive: true }).catch(() => undefined),
              );
            }

            if (e.ancestorMetaPath) await fastTrashPath(e.ancestorMetaPath).catch(() => undefined);

            const preserved: Types.Mutable<C.DesktopLocalMirrorPreservedEntry> = {
              key: e.key,
              kind: e.kind,
              workspaceRoot: e.workspaceRoot,
              reason:
                hasDirty && hasConflict
                  ? "dirty-and-conflicted"
                  : hasDirty
                    ? "dirty"
                    : "conflicted",
              recoveryPath: destPath,
            };

            S.setIf(preserved, "relativePath", e.relativePath);
            preservedEntries.push(preserved);
          } else {
            await disposeEntryFiles(e, false).catch(async () => {
              for (const p of [e.localPath, e.ancestorMetaPath, e.conflictDirPath])
                if (p) await unlinkTreeThrottled(p).catch(() => undefined);

              if (await S.pathExists(e.localPath)) lockedPaths.push(e.localPath);
            });
            purgedCount += 1;
            reclaimedBytes += clampInt(e.sizeBytes);
          }

          entries.delete(e.key);
        } catch {
          lockedPaths.push(e.localPath);
        }
      }

      // Audit 4 H6: purge matching env standby slots AND fail-closed on missing/corrupt metadata slots.
      const shouldPurgeStandby = async (metaPath: string) => {
        const dec = await S.readJson(metaPath, decodeStandbyEnv);

        return !dec || dec.environmentId === input.environmentId;
      };

      for (const d of await S.readDirs(metaDir))
        if (isStandbyDir(d)) {
          const [slot, meta] = [
            NodePath.join(metaDir, d.name),
            NodePath.join(standbyMetaDir, `${d.name}.json`),
          ];

          if (await shouldPurgeStandby(meta)) {
            await fastTrashPath(slot).catch(async () => {
              await unlinkTreeThrottled(slot).catch(() => undefined);

              if (await S.pathExists(slot)) lockedPaths.push(slot);
            });
            await S.rmQuiet(meta);
          }
        }

      for (const f of await S.readDirs(standbyMetaDir))
        if (
          f.isFile() &&
          f.name.endsWith(".json") &&
          (await shouldPurgeStandby(NodePath.join(standbyMetaDir, f.name)))
        )
          await S.rmQuiet(NodePath.join(standbyMetaDir, f.name));

      if (recoveryDirPath && preservedEntries.length)
        await NodeFSP.writeFile(
          NodePath.join(recoveryDirPath, "recovery-manifest.json"),
          JSON.stringify({
            version: 1,
            environmentId: input.environmentId,
            environmentLabel: input.environmentLabel ?? null,
            reason: input.reason ?? "revoked",
            createdAt: nowFn(),
            preservedEntries,
          }),
          { encoding: "utf8", mode: 0o600 },
        ).catch(() => undefined);

      if (matching.length) await persistIndex().catch(() => undefined);

      const warnings = [
        ...(preservedEntries.length && recoveryDirPath
          ? [`Preserved ${preservedEntries.length} Local Mirror item(s) in ${recoveryDirPath}.`]
          : []),
        ...(lockedPaths.length
          ? [`${lockedPaths.length} locked cache path(s) deferred to next startup.`]
          : []),
      ];

      return {
        environmentId: input.environmentId,
        purgedCount,
        reclaimedBytes,
        preservedCount: preservedEntries.length,
        recoveryDirPath,
        preservedEntries,
        warning: warnings.length ? warnings.join(" ") : null,
      };
    },
    updatePolicyConfig: (p: {
      readonly configuredCapBytes?: number;
      readonly autoEvict?: boolean;
      readonly sweepSingleFilesOnQuit?: boolean;
    }) => {
      if (p.configuredCapBytes !== undefined) configuredCapBytes = p.configuredCapBytes;

      if (p.autoEvict !== undefined) autoEvict = p.autoEvict;

      if (p.sweepSingleFilesOnQuit !== undefined) sweepSingleFilesOnQuit = p.sweepSingleFilesOnQuit;
    },
  };
}
