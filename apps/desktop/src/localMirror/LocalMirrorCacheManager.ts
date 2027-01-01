// oxlint-disable effecttsgo/global-timers, effecttsgo/global-date, effecttsgo/node-builtin-import -- Runs inside Desktop UtilityProcess cache lifecycle manager outside Effect runtime.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type * as C from "@t3tools/contracts/ipc";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Evict from "@t3tools/shared/localMirrorEviction";
import { isExcludedLocalMirrorPath } from "@t3tools/shared/localMirrorFilter";
import { errnoCode, toReadableSlug } from "@t3tools/shared/localMirrorPath";
import * as Schema from "effect/Schema";
import type * as Types from "effect/Types";
import * as S from "./localMirrorShared.ts";
import {
  resolveStandbySlotName,
  STANDBY_META_DIR_NAME,
  writeRecycledStandbySlotMetadata,
} from "./LocalMirrorStandbyPool.ts";

const { join, basename } = NodePath;
const { resolveWorkspaceMirrorKey: wsKey, decJson, q } = S;
const RETRY_CODES = new Set("EBUSY,EACCES,EPERM,ENOTEMPTY".split(","));
const clamp = (n: number) => Math.max(0, Math.floor(n));
const sfKey = (e: EnvironmentId, r: string, p: string) => S.sha256Hex(`${e}\0${r}\0${p}`);
const NOT_FOUND = { removed: false, action: "not-found" as const, reclaimedBytes: 0 };

const protRes = (reason: string) => ({
  removed: false,
  action: "protected" as const,
  reclaimedBytes: 0,
  reason,
});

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

type Opt<T> = { readonly [K in keyof T]?: T[K] | undefined };

type PolicyCfg = Opt<{
  configuredCapBytes: number;
  autoEvict: boolean;
  sweepSingleFilesOnQuit: boolean;
}>;

type EntryPatch = Opt<{
  active: boolean;
  dirty: boolean;
  conflictCount: number;
  sizeBytes: number;
}>;

const decodeIndex = decJson(
  Schema.Struct({ version: Schema.Literal(1), entries: Schema.Array(IndexEntrySchema) }),
);

const decodeSingleAnc = decJson(Schema.Struct({ sha256: Schema.String }));
const decodeStandbyEnv = decJson(Schema.Struct({ environmentId: Schema.String }));

const isStandbyDir = (d: { isDirectory(): boolean; name: string }) =>
  d.isDirectory() && d.name.startsWith(".standby-") && d.name !== STANDBY_META_DIR_NAME;

async function walkRaw(root: string) {
  const [dirs, files]: [string[], string[]] = [[], []];

  for (const stack = [root]; stack.length;) {
    const dir = stack.pop()!;
    dirs.push(dir);
    (await S.readDirs(dir)).forEach((e) =>
      (e.isDirectory() ? stack : files).push(join(dir, e.name)),
    );
  }

  return { dirs, files };
}

export async function estimatePathSizeBytes(targetPath: string) {
  const st = await NodeFSP.lstat(targetPath).catch(() => null);

  if (!st?.isDirectory()) return st ? Math.max(0, st.size) : 0;
  let total = 0;

  for (const f of (await walkRaw(targetPath)).files) {
    const fst = await NodeFSP.lstat(f).catch(() => null);
    void (fst?.isFile() && (total += Math.max(0, fst.size)));
  }

  return total;
}

export function createLocalMirrorCacheManager(
  opts: { readonly cacheRoot: string } & PolicyCfg &
    Opt<{
      platform: NodeJS.Platform;
      retryBackoffMs: readonly number[];
      nowFn: () => number;
      sleepFn: (ms: number) => Promise<void>;
      yieldFn: () => Promise<void>;
      unlinkFileFn: (p: string) => Promise<void>;
      renameFn: (a: string, b: string) => Promise<void>;
      getFreeDiskBytes: (r: string) => Promise<number | null>;
      onStopMirror: (i: MirrorRef) => Promise<void>;
      onStopSingleFile: (i: MirrorRef & { readonly relativePath: string }) => Promise<void>;
      onStopEnvironmentSync: (e: EnvironmentId) => Promise<void>;
    }>,
) {
  const [plat, backoff] = [
    opts.platform ?? HostProcess.Platform.defaultValue(),
    opts.retryBackoffMs ?? [20, 50, 100, 250],
  ];

  const [nowFn, sleepFn, yieldFn, unlinkFn, renameFn] = [
    opts.nowFn ?? (() => Date.now()),
    opts.sleepFn ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms))),
    opts.yieldFn ?? (() => new Promise<void>((r) => setImmediate(r))),
    opts.unlinkFileFn ?? ((p: string) => NodeFSP.unlink(p)),
    opts.renameFn ?? ((a: string, b: string) => NodeFSP.rename(a, b)),
  ];

  const freeDisk =
    opts.getFreeDiskBytes ??
    ((r: string) =>
      NodeFSP.statfs(r).then(
        (s) => clamp(s.bavail * s.bsize),
        () => null,
      ));

  let capBytes = opts.configuredCapBytes ?? Evict.LOCAL_MIRROR_DEFAULT_MAX_CACHE_BYTES;

  let [autoEvict, sweepQuit, init, persistPending] = [
    opts.autoEvict ?? true,
    opts.sweepSingleFilesOnQuit ?? true,
    false,
    false,
  ];

  const metaDir = join(opts.cacheRoot, ".meta");

  const [stageDir, recRoot, sbMetaDir, idxPath] = [
    join(metaDir, "stage"),
    join(metaDir, "recovery"),
    join(metaDir, STANDBY_META_DIR_NAME),
    join(metaDir, "cache-index.json"),
  ];

  const [entries, active] = [new Map<string, Types.Mutable<IndexEntry>>(), new Set<string>()];
  const trashQ: string[] = [];
  let [trashDrain, persistChain]: [Promise<void> | null, Promise<void> | null] = [null, null];
  const chmod700 = (p: string) => (plat !== "win32" ? q(NodeFSP.chmod(p, 0o700)) : undefined);
  const slotPathOf = (id: string) => join(metaDir, resolveStandbySlotName(id));

  const retry = async (op: () => Promise<void>) => {
    for (let i = 0; i <= backoff.length; i += 1) {
      try {
        return await op();
      } catch (e) {
        const code = e instanceof Error ? errnoCode(e) : undefined;

        if (code === "ENOENT") return;
        else if (!code || !RETRY_CODES.has(code) || i === backoff.length) throw e;
        await sleepFn(backoff[i]!);
      }
    }
  };

  const unlinkTree = async (root: string) => {
    const st = await NodeFSP.lstat(root).catch(() => null);

    if (!st) return;
    else if (!st.isDirectory()) return void (await q(retry(() => unlinkFn(root))));
    const { dirs, files } = await walkRaw(root);
    await S.runConcurrent(files, 24, (f) => q(retry(() => unlinkFn(f))));
    await yieldFn();

    for (let i = dirs.length - 1; i >= 0; i -= 1)
      await retry(() => NodeFSP.rmdir(dirs[i]!)).catch(() => S.rmQuiet(dirs[i]!));
  };

  const startTrash = (): Promise<void> =>
    (trashDrain ??= (async () => {
      try {
        while (trashQ.length) void (await unlinkTree(trashQ.shift()!), await yieldFn());
      } finally {
        trashDrain = null;
      }
    })());

  const fastTrash = async (p: string) => {
    if (!(await S.pathExists(p))) return;
    await S.mkdirp(metaDir);
    const tp = join(metaDir, `.trash-${NodeCrypto.randomUUID()}`);
    let queued = tp;

    try {
      await retry(() => renameFn(p, tp));
    } catch (e) {
      const code = e instanceof Error ? errnoCode(e) : undefined;

      if (code === "ENOENT") return;
      else if (code !== "EXDEV") throw e;
      queued = p;
    }

    void (trashQ.push(queued), startTrash());
  };

  // Audit 4 M4: serialize and coalesce concurrent index writes so older snapshots never overwrite newer state.
  const persistIndex = (): Promise<void> => (
    (persistPending = true),
    (persistChain ??= (async () => {
      try {
        while (persistPending) {
          persistPending = false;
          await S.mkdirp(stageDir);
          const tmp = join(stageDir, `.wino-stage-${NodeCrypto.randomUUID()}`);
          await NodeFSP.writeFile(
            tmp,
            JSON.stringify({ version: 1, entries: [...entries.values()] }),
            { encoding: "utf8", mode: 0o600 },
          );

          try {
            await retry(() => renameFn(tmp, idxPath));
          } catch (e) {
            await S.rmQuiet(tmp);
            throw e;
          }
        }
      } finally {
        persistChain = null;
      }
    })())
  );

  const initialize = async () => {
    await S.ensureLocalMirrorCacheDirectories(opts.cacheRoot, plat);
    await S.mkdirp(recRoot);
    await chmod700(recRoot);
    entries.clear();
    const loaded = await S.readJson(idxPath, decodeIndex);
    void (loaded?.entries.forEach((e) => entries.set(e.key, { ...e })), (init = true));
    const orphanPaths: string[] = [];

    for (const [dir, pfx] of [
      [metaDir, [".trash-", ".stage-"]],
      [stageDir, [".wino-stage-", ".stage-"]],
    ] as const)
      (await S.readDirs(dir)).forEach(
        (e) =>
          void (
            pfx.some((p) => e.name.startsWith(p)) &&
            (orphanPaths.push(join(dir, e.name)), trashQ.push(join(dir, e.name)))
          ),
      );

    return (
      void (orphanPaths.length && startTrash()), { sweptOrphans: orphanPaths.length, orphanPaths }
    );
  };

  const ensureInit = () => (init ? Promise.resolve() : initialize().then(() => undefined));

  // Audit 4 H5: verify disk state against persisted ancestor DB before deleting an apparently clean entry.
  const hasUnpushedDiskChanges = async (e: IndexEntry) => {
    if (e.dirty) return true;
    else if (!e.ancestorMetaPath || !(await S.pathExists(e.localPath))) return false;
    else if (e.kind === "single-file") {
      const [anc, bytes] = await Promise.all([
        S.readJson(e.ancestorMetaPath, decodeSingleAnc),
        NodeFSP.readFile(e.localPath).catch(() => null),
      ]);

      return !anc || !bytes || S.sha256Hex(bytes) !== anc.sha256;
    }

    const ancPath = e.ancestorMetaPath.endsWith(".json")
      ? e.ancestorMetaPath
      : join(e.ancestorMetaPath, "ancestors.json");

    const loaded = await S.readJson(ancPath, S.decodeAncestorEntriesJson);

    if (!loaded) return true;
    let ioErr = false;

    const { files } = await S.walkCleanTree(e.localPath, undefined, {
      onIoError: () => void (ioErr = true),
    });

    const exp = Object.entries(loaded.entries).filter(
      ([r, v]) => v.kind === "file" && !isExcludedLocalMirrorPath(r),
    ).length;

    if (ioErr || files.length !== exp) return true;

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

  const refreshDirty = async (e: Types.Mutable<IndexEntry>) =>
    !e.dirty && (await hasUnpushedDiskChanges(e)) ? ((e.dirty = true), true) : false;

  const isProt = (e: IndexEntry, incPin = false, quitSf = false) =>
    (e.pinned && !incPin) ||
    e.dirty ||
    e.conflictCount > 0 ||
    (active.has(e.key) && !(quitSf && e.kind === "single-file"));

  const disposeFiles = async (e: IndexEntry, recycle: boolean) => {
    let action: "recycled" | "trashed" = "trashed";
    let standbyPath: string | undefined;

    const slot =
      recycle && e.kind === "mirror" && !e.dirty && !e.conflictCount && e.projectId
        ? slotPathOf(e.projectId)
        : null;

    if (slot && !(await S.pathExists(slot)) && (await S.pathExists(e.localPath))) {
      try {
        await retry(() => renameFn(e.localPath, slot));
        await q(
          writeRecycledStandbySlotMetadata(
            opts.cacheRoot,
            e.projectId!,
            e.environmentId,
            e.workspaceRoot,
            slot,
            e.sizeBytes,
            nowFn(),
            plat,
            e.ancestorMetaPath,
          ),
        );
        [action, standbyPath] = ["recycled", slot];
      } catch {
        await fastTrash(e.localPath);
      }
    } else await fastTrash(e.localPath);

    for (const p of [e.ancestorMetaPath, e.conflictDirPath]) if (p) await q(fastTrash(p));

    return standbyPath ? { action, standbyPath } : { action };
  };

  const stopAndEvict = async (e: IndexEntry, recycle: boolean, stopSync = true) => {
    if (stopSync) {
      active.delete(e.key);
      await q(
        Promise.resolve(
          e.kind === "mirror"
            ? opts.onStopMirror?.(e)
            : e.relativePath
              ? opts.onStopSingleFile?.({ ...e, relativePath: e.relativePath })
              : undefined,
        ),
      );
    }

    const res = await disposeFiles(e, recycle);

    return (entries.delete(e.key), { ...res, reclaimedBytes: clamp(e.sizeBytes) });
  };

  const finishEvict = async (e: IndexEntry, stopSync: boolean) => {
    const res = await stopAndEvict(e, true, stopSync);

    return (await persistIndex(), { removed: true, ...res });
  };

  const updateState = async (key: string, p: EntryPatch) => {
    await ensureInit();
    const e = entries.get(key);

    if (!e) return;
    void (p.active !== undefined && (p.active ? active.add(key) : active.delete(key)));

    const [nd, nc, ns] = [
      p.dirty ?? e.dirty,
      p.conflictCount !== undefined ? clamp(p.conflictCount) : e.conflictCount,
      p.sizeBytes !== undefined ? clamp(p.sizeBytes) : e.sizeBytes,
    ];

    const changed = nd !== e.dirty || nc !== e.conflictCount || ns !== e.sizeBytes;
    [e.dirty, e.conflictCount, e.sizeBytes, e.lastActivityAt] = [nd, nc, ns, nowFn()];
    void (changed && (await persistIndex()));
  };

  const evictAcc = async (e: IndexEntry, acc: { n: number; rec: number; bytes: number }) => {
    const res = await stopAndEvict(e, true);
    [acc.n, acc.rec, acc.bytes] = [
      acc.n + 1,
      acc.rec + (res.action === "recycled" ? 1 : 0),
      acc.bytes + res.reclaimedBytes,
    ];
  };

  return {
    initialize,
    drainTrashQueue: async () => {
      for (let cur = trashDrain; trashQ.length || cur; cur = trashDrain)
        await (cur ?? startTrash());
    },
    hasStandbySlot: (id: string) => S.pathExists(slotPathOf(id)),
    recordOpen: async (
      i: {
        readonly kind: Evict.LocalMirrorCacheEntryKind;
        readonly environmentId: EnvironmentId;
        readonly workspaceRoot: string;
        readonly localPath: string;
        readonly sizeBytes: number;
      } & Opt<{
        environmentLabel: string;
        relativePath: string;
        projectId: string;
        ancestorMetaPath: string;
        conflictDirPath: string;
        markActive: boolean;
      }>,
    ) => {
      await ensureInit();
      const now = nowFn();

      const key =
        i.kind === "mirror"
          ? wsKey(i.environmentId, i.workspaceRoot)
          : sfKey(i.environmentId, i.workspaceRoot, i.relativePath ?? "");

      const cur = entries.get(key);
      entries.set(
        key,
        S.assignDefined<Types.Mutable<IndexEntry>>(
          {
            key,
            kind: i.kind,
            environmentId: i.environmentId,
            workspaceRoot: i.workspaceRoot,
            localPath: i.localPath,
            openCount: (cur?.openCount ?? 0) + 1,
            lastOpenedAt: now,
            lastActivityAt: now,
            sizeBytes: clamp(i.sizeBytes),
            pinned: cur?.pinned ?? false,
            dirty: cur?.dirty ?? false,
            conflictCount: cur?.conflictCount ?? 0,
            remoteDeleted: false,
          },
          {
            environmentLabel: i.environmentLabel ?? cur?.environmentLabel,
            relativePath: i.relativePath ?? cur?.relativePath,
            projectId: i.projectId ?? cur?.projectId,
            ancestorMetaPath: i.ancestorMetaPath ?? cur?.ancestorMetaPath,
            conflictDirPath: i.conflictDirPath ?? cur?.conflictDirPath,
          },
        ),
      );
      void (i.markActive !== false && active.add(key));
      await persistIndex();
    },
    updateMirrorState: (i: MirrorRef & EntryPatch) =>
      updateState(wsKey(i.environmentId, i.workspaceRoot), i),
    updateSingleFileState: (i: MirrorRef & { readonly relativePath: string } & EntryPatch) =>
      updateState(sfKey(i.environmentId, i.workspaceRoot, i.relativePath), i),
    setPinned: async (i: MirrorRef & { readonly pinned: boolean }) => {
      await ensureInit();
      const e = entries.get(wsKey(i.environmentId, i.workspaceRoot));

      return e ? ((e.pinned = i.pinned), await persistIndex(), true) : false;
    },
    removeMirror: async (i: C.DesktopLocalMirrorRemoveMirrorInput) => {
      await ensureInit();
      const e = entries.get(wsKey(i.environmentId, i.workspaceRoot));

      if (!e) return NOT_FOUND;
      else if (i.force !== true) {
        void ((await refreshDirty(e)) && (await persistIndex()));

        if (e.dirty || e.conflictCount > 0)
          return protRes(
            e.dirty && e.conflictCount > 0
              ? "Mirror has unpushed local edits and unresolved conflicts."
              : e.dirty
                ? "Mirror has unpushed local edits."
                : "Mirror has unresolved conflicts.",
          );
      }

      return finishEvict(e, true);
    },
    notifyWorktreeDeleted: async (i: MirrorRef) => {
      await ensureInit();
      const e = entries.get(wsKey(i.environmentId, i.workspaceRoot));

      if (!e) return NOT_FOUND;
      e.remoteDeleted = true;
      await refreshDirty(e);

      return isProt(e)
        ? (await persistIndex(), protRes("Protected mirror kept despite remote worktree deletion."))
        : finishEvict(e, false);
    },
    clearCache: async (i?: C.DesktopLocalMirrorClearCacheInput) => {
      await ensureInit();
      const acc = { n: 0, rec: 0, bytes: 0 };
      let skippedCount = 0;

      for (const e of entries.values()) {
        await refreshDirty(e);
        void (isProt(e, i?.includePinned === true) ? (skippedCount += 1) : await evictAcc(e, acc));
      }

      return (
        await persistIndex(),
        { removedCount: acc.n, recycledCount: acc.rec, skippedCount, reclaimedBytes: acc.bytes }
      );
    },
    runEvictionSweep: async (
      o?: PolicyCfg & Opt<{ trigger: Evict.LocalMirrorEvictionTrigger }>,
    ) => {
      await ensureInit();
      const trigger = o?.trigger ?? "periodic";

      const plan = Evict.planLocalMirrorEviction({
        entries: [...entries.values()].map((e) => ({ ...e, active: active.has(e.key) })),
        nowMs: nowFn(),
        configuredCapBytes: o?.configuredCapBytes ?? capBytes,
        freeDiskBytes: (await freeDisk(opts.cacheRoot)) ?? undefined,
        trigger,
        autoEvict: o?.autoEvict ?? autoEvict,
        sweepSingleFilesOnQuit: o?.sweepSingleFilesOnQuit ?? sweepQuit,
      });

      const acc = { n: 0, rec: 0, bytes: 0 };
      let mutated = false;

      for (const p of plan.evictions) {
        const e = entries.get(p.entry.key);

        if (!e || isProt(e, false, trigger === "quit")) continue;
        else if (await hasUnpushedDiskChanges(e)) {
          [e.dirty, mutated] = [true, true];
          continue;
        } else if (isProt(e, false, trigger === "quit") || !entries.has(e.key)) continue;
        // Audit 4 M3: live protection flags re-checked above after async disk verification.
        void (await evictAcc(e, acc), (mutated = true));
      }

      void (mutated && (await persistIndex()));

      return {
        evictedCount: acc.n,
        recycledCount: acc.rec,
        reclaimedBytes: acc.bytes,
        effectiveCapBytes: plan.effectiveCapBytes,
        remainingBytes: [...entries.values()].reduce((s, e) => s + clamp(e.sizeBytes), 0),
      };
    },
    getCacheStats: async (o?: Opt<{ configuredCapBytes: number }>) => {
      await ensureInit();

      const [cap, freeDiskBytes] = [
        o?.configuredCapBytes ?? capBytes,
        await freeDisk(opts.cacheRoot),
      ];

      const list: C.DesktopLocalMirrorCacheEntry[] = [...entries.values()].map(
        ({ ancestorMetaPath: _a, conflictDirPath: _c, remoteDeleted: _r, ...rest }) => ({
          ...rest,
          openCount: clamp(rest.openCount),
          sizeBytes: clamp(rest.sizeBytes),
          conflictCount: clamp(rest.conflictCount),
          active: active.has(rest.key),
        }),
      );

      const cnt = (fn: (e: C.DesktopLocalMirrorCacheEntry) => boolean) => list.filter(fn).length;

      return {
        totalBytes: list.reduce((s, e) => s + e.sizeBytes, 0),
        configuredCapBytes: clamp(cap),
        effectiveCapBytes: Evict.computeEffectiveCacheCapBytes(cap, freeDiskBytes ?? undefined),
        freeDiskBytes,
        mirrorCount: cnt((e) => e.kind === "mirror"),
        singleFileCount: cnt((e) => e.kind === "single-file"),
        pinnedCount: cnt((e) => e.pinned),
        dirtyCount: cnt((e) => e.dirty),
        conflictedCount: cnt((e) => e.conflictCount > 0),
        standbyCount: (await S.readDirs(metaDir)).filter(isStandbyDir).length,
        pendingTrashCount: trashQ.length,
        entries: list,
      };
    },
    purgeEnvironmentOnRevocation: async (i: C.DesktopLocalMirrorPurgeEnvironmentInput) => {
      await ensureInit();
      await q(Promise.resolve(opts.onStopEnvironmentSync?.(i.environmentId)));
      const matching = [...entries.values()].filter((e) => e.environmentId === i.environmentId);
      let [purgedCount, reclaimedBytes] = [0, 0];
      const [preserved, locked]: [C.DesktopLocalMirrorPreservedEntry[], string[]] = [[], []];
      let recDir: string | null = null;

      const moveOrCopy = async (src: string, dest: string, cleanSrc: boolean) =>
        retry(() => renameFn(src, dest)).catch(async () => {
          // Audit 4 H7: Windows EBUSY fallback copies dirty data to recovery before best-effort cleanup.
          await NodeFSP.cp(src, dest, { recursive: true });
          void (
            cleanSrc && (await q(unlinkTree(src)), (await S.pathExists(src)) && locked.push(src))
          );
        });

      for (const e of matching) {
        active.delete(e.key);

        try {
          await refreshDirty(e);
          const [dirty, conf] = [e.dirty, e.conflictCount > 0];

          if (dirty || conf) {
            if (!recDir) {
              recDir = join(
                recRoot,
                `${toReadableSlug(i.environmentLabel ?? i.environmentId, "env", 20)}-${S.shortHash4(i.environmentId)}-${nowFn()}`,
              );
              await S.mkdirp(recDir);
              await chmod700(recDir);
            }

            const slug = `${toReadableSlug(basename(e.localPath), "item", 28)}-${e.key.slice(0, 6)}`;
            const dest = join(recDir, slug);
            await ((await S.pathExists(e.localPath))
              ? moveOrCopy(e.localPath, dest, true)
              : S.mkdirp(dest));
            void (
              e.conflictDirPath &&
              (await S.pathExists(e.conflictDirPath)) &&
              (await q(moveOrCopy(e.conflictDirPath, join(recDir, `${slug}-conflicts`), false)))
            );
            void (e.ancestorMetaPath && (await q(fastTrash(e.ancestorMetaPath))));
            preserved.push(
              S.assignDefined<Types.Mutable<C.DesktopLocalMirrorPreservedEntry>>(
                {
                  key: e.key,
                  kind: e.kind,
                  workspaceRoot: e.workspaceRoot,
                  reason: dirty && conf ? "dirty-and-conflicted" : dirty ? "dirty" : "conflicted",
                  recoveryPath: dest,
                },
                { relativePath: e.relativePath },
              ),
            );
          } else {
            await disposeFiles(e, false).catch(async () => {
              for (const p of [e.localPath, e.ancestorMetaPath, e.conflictDirPath])
                if (p) await q(unlinkTree(p));
              void ((await S.pathExists(e.localPath)) && locked.push(e.localPath));
            });
            [purgedCount, reclaimedBytes] = [purgedCount + 1, reclaimedBytes + clamp(e.sizeBytes)];
          }

          entries.delete(e.key);
        } catch {
          locked.push(e.localPath);
        }
      }

      // Audit 4 H6: purge matching env standby slots AND fail-closed on missing/corrupt metadata slots.
      const shouldPurge = async (mp: string) => {
        const dec = await S.readJson(mp, decodeStandbyEnv);

        return !dec || dec.environmentId === i.environmentId;
      };

      for (const d of await S.readDirs(metaDir))
        if (isStandbyDir(d)) {
          const [slot, meta] = [join(metaDir, d.name), join(sbMetaDir, `${d.name}.json`)];
          void (
            (await shouldPurge(meta)) &&
            (await fastTrash(slot).catch(
              async () =>
                void (await q(unlinkTree(slot)), (await S.pathExists(slot)) && locked.push(slot)),
            ),
            await S.rmQuiet(meta))
          );
        }

      for (const f of await S.readDirs(sbMetaDir))
        void (
          f.isFile() &&
          f.name.endsWith(".json") &&
          (await shouldPurge(join(sbMetaDir, f.name))) &&
          (await S.rmQuiet(join(sbMetaDir, f.name)))
        );

      void (
        recDir &&
        preserved.length &&
        (await q(
          NodeFSP.writeFile(
            join(recDir, "recovery-manifest.json"),
            JSON.stringify({
              version: 1,
              environmentId: i.environmentId,
              environmentLabel: i.environmentLabel ?? null,
              reason: i.reason ?? "revoked",
              createdAt: nowFn(),
              preservedEntries: preserved,
            }),
            { encoding: "utf8", mode: 0o600 },
          ),
        ))
      );
      void (matching.length && (await q(persistIndex())));

      const warns = [
        ...(preserved.length && recDir
          ? [`Preserved ${preserved.length} Local Mirror item(s) in ${recDir}.`]
          : []),
        ...(locked.length
          ? [`${locked.length} locked cache path(s) deferred to next startup.`]
          : []),
      ];

      return {
        environmentId: i.environmentId,
        purgedCount,
        reclaimedBytes,
        preservedCount: preserved.length,
        recoveryDirPath: recDir,
        preservedEntries: preserved,
        warning: warns.length ? warns.join(" ") : null,
      };
    },
    updatePolicyConfig: (p: PolicyCfg) =>
      void ([capBytes, autoEvict, sweepQuit] = [
        p.configuredCapBytes ?? capBytes,
        p.autoEvict ?? autoEvict,
        p.sweepSingleFilesOnQuit ?? sweepQuit,
      ]),
  };
}
