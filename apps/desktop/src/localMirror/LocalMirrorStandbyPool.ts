// oxlint-disable effecttsgo/global-timers, effecttsgo/global-date, effecttsgo/node-builtin-import -- Desktop Standby CoW Worktree Pool and predictive pre-warm coordinator running inside Electron UtilityProcess.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type * as Ipc from "@t3tools/contracts/ipc";
import * as C from "@t3tools/contracts/localMirror";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Dict from "@t3tools/shared/localMirrorDictDelta";
import * as Filter from "@t3tools/shared/localMirrorFilter";
import { errnoCode, toReadableSlug } from "@t3tools/shared/localMirrorPath";
import * as Prewarm from "@t3tools/shared/localMirrorPrewarm";
import type { LocalMirrorEntrySnapshot } from "@t3tools/shared/localMirrorReconcile";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Types from "effect/Types";
import { createLocalMirrorPackHydrator } from "./LocalMirrorPackHydrator.ts";
import * as S from "./localMirrorShared.ts";

const { join, dirname } = NodePath;
const { LOCAL_MIRROR_WORKTREE_DELTA_FRAME_KIND: FK, LOCAL_MIRROR_DELTA_OP: OP } = Dict;
const { resolveWorkspaceMirrorChildPath: childPath, decJson, q } = S;
const CONC = 16;
const dec = new TextDecoder();
export const STANDBY_META_DIR_NAME = ".standby-meta";
const decodeDeltaMeta = decJson(C.LocalMirrorWorktreeDeltaMetaSchema);
const decodeManifest = Schema.decodeUnknownOption(C.LocalMirrorManifestResponseSchema);
const CANCEL = { status: "cancelled" as const };
const WARM = { status: "already-warm" as const };
const failS = (reason: string) => ({ status: "failed" as const, reason });
const failOk = (reason: string) => ({ ok: false as const, reason });

type Opt<T> = { readonly [K in keyof T]?: T[K] | undefined };

type Snap = LocalMirrorEntrySnapshot;

const StandbyMetaSchema = Schema.Struct({
  version: Schema.Literal(1),
  projectId: Schema.String,
  environmentId: EnvironmentId,
  sourceWorkspaceRoot: Schema.String,
  baseCommitSha: Schema.optionalKey(Schema.String),
  baseManifestRev: Schema.optionalKey(Schema.Number),
  cowUsed: Schema.Boolean,
  estimatedBytes: Schema.Number,
  createdAtMs: Schema.Number,
  entries: Schema.Record(Schema.String, S.LocalMirrorEntrySchema),
});

type StandbyMeta = typeof StandbyMetaSchema.Type;

const decodeStandbyMeta = decJson(StandbyMetaSchema);

export type StandbySiblingSource = {
  readonly workspaceRoot: string;
  readonly localPath: string;
  readonly ancestor: ReadonlyMap<string, Snap>;
} & Opt<{ baseCommitSha: string; baseManifestRev: number }>;

export const resolveStandbySlotName = (id: string) =>
  `.standby-${toReadableSlug(id, "proj", 32)}-${S.shortHash4(id)}`;

export const resolveStandbySlotPath = (root: string, id: string) =>
  join(root, ".meta", resolveStandbySlotName(id));

export const resolveStandbyMetadataPath = (root: string, id: string) =>
  join(root, ".meta", STANDBY_META_DIR_NAME, `${resolveStandbySlotName(id)}.json`);

async function cloneTree(
  src: string,
  dst: string,
  plat: NodeJS.Platform,
  cloneFile: (a: string, b: string) => Promise<void>,
) {
  await S.mkdirp(dst);
  const { dirs, files } = await S.walkCleanTree(src);
  await S.runConcurrent(dirs, CONC, (d) => S.mkdirp(join(dst, d.rel)).then(() => undefined));
  let estimatedBytes = 0;
  await S.runConcurrent(files, CONC, async (f) => {
    const st = await NodeFSP.lstat(f.abs).catch(() => null);

    if (!st?.isFile()) return;
    const out = join(dst, f.rel);
    await cloneFile(f.abs, out);
    void (
      plat !== "win32" && (st.mode & 0o111) !== 0 && (await q(NodeFSP.chmod(out, 0o755))),
      (estimatedBytes += st.size)
    );
  });

  return { fileCount: files.length, estimatedBytes };
}

async function scanAncestor(root: string, plat: NodeJS.Platform) {
  const entries = new Map<string, Snap>();
  const { dirs, files } = await S.walkCleanTree(root);
  await S.runConcurrent(dirs, CONC, async (d) => {
    const st = await NodeFSP.lstat(d.abs).catch(() => null);
    void (st?.isDirectory() && entries.set(d.rel, { kind: "dir", mtimeMs: st.mtimeMs }));
  });
  await S.runConcurrent(files, CONC, async (f) => {
    const [st, bytes] = await Promise.all([
      NodeFSP.lstat(f.abs).catch(() => null),
      NodeFSP.readFile(f.abs).catch(() => null),
    ]);

    void (
      st?.isFile() &&
      bytes &&
      entries.set(f.rel, {
        kind: "file",
        sha256: S.sha256Hex(bytes),
        executable: plat !== "win32" && (st.mode & 0o111) !== 0,
        sizeBytes: bytes.byteLength,
        mtimeMs: st.mtimeMs,
      })
    );
  });

  return entries;
}

export async function writeRecycledStandbySlotMetadata(
  cacheRoot: string,
  projectId: string,
  environmentId: EnvironmentId,
  sourceWorkspaceRoot: string,
  slotPath: string,
  estimatedBytes: number,
  createdAtMs: number,
  plat: NodeJS.Platform,
  ancMeta?: string,
) {
  const ancFile = !ancMeta
    ? null
    : ancMeta.endsWith(".json")
      ? ancMeta
      : join(ancMeta, "ancestors.json");

  const loaded = ancFile ? await S.readJson(ancFile, S.decodeAncestorEntriesJson) : null;

  await S.writeJsonAtomic(
    resolveStandbyMetadataPath(cacheRoot, projectId),
    join(cacheRoot, ".meta", STANDBY_META_DIR_NAME),
    {
      version: 1,
      projectId,
      environmentId,
      sourceWorkspaceRoot,
      cowUsed: true,
      estimatedBytes: Math.max(0, Math.floor(estimatedBytes)),
      createdAtMs,
      entries: loaded
        ? { ...loaded.entries }
        : Object.fromEntries(await scanAncestor(slotPath, plat)),
    },
    plat,
  );
}

async function applyDeltaStream(
  workDir: string,
  resp: Response | null,
  anc: Map<string, Snap>,
  plat: NodeJS.Platform,
  onPatched?: (sha256: string, bytes: Uint8Array) => Promise<void>,
) {
  if (!resp?.ok)
    return failOk(resp ? `Worktree delta HTTP ${resp.status}.` : "No authenticated connection.");
  const decoder = Dict.createWorktreeDeltaFrameDecoder();
  const records: Dict.LocalMirrorWorktreeDeltaRecord[] = [];
  let meta: C.LocalMirrorWorktreeDeltaMeta | null = null;
  let sawDone = false;
  const getMeta = () => meta;

  try {
    await S.readResponseChunks(resp, (chunk) =>
      decoder.push(chunk).forEach((f) => {
        if (f.kind === FK.DONE) sawDone = true;
        else {
          const p = Dict.decodeWorktreeDeltaFramePayload(f.encoding, f.payload);
          void (f.kind === FK.META
            ? (meta = Option.getOrNull(decodeDeltaMeta(dec.decode(p))) ?? meta)
            : f.kind === FK.RECORDS && records.push(...Dict.decodeWorktreeDeltaRecords(p)));
        }
      }),
    );
    const parsedMeta = getMeta();

    if (decoder.pendingBytes() !== 0 || !sawDone || !parsedMeta)
      return failOk("Malformed worktree delta stream.");
    const dirs = new Set<string>(parsedMeta.dirs);
    records.forEach((r) => {
      const i = r.op !== OP.DELETE ? r.relativePath.lastIndexOf("/") : -1;
      void (i > 0 && dirs.add(r.relativePath.slice(0, i)));
    });
    const verified = new Set<string>([workDir]);
    await S.runConcurrent([...dirs], CONC, async (d) => {
      const c = childPath(workDir, d);

      if (!c.ok) throw new Error(`Unsafe dir in delta: ${d}`);
      await S.assertSafeLocalChildPath(workDir, c.localPath);
      await S.mkdirp(c.localPath);
      void (
        verified.add(c.localPath),
        anc.set(c.normalizedRelativePath, { kind: "dir", mtimeMs: Date.now() })
      );
    });
    await S.runConcurrent(records, CONC, async (r) => {
      const c = childPath(workDir, r.relativePath);

      if (!c.ok) throw new Error(`Unsafe file in delta: ${r.relativePath}`);
      const parent = dirname(c.localPath);

      if (!verified.has(parent))
        void (await S.assertSafeLocalChildPath(workDir, c.localPath), verified.add(parent));
      const norm = c.normalizedRelativePath;

      if (r.op === OP.DELETE) return void (await q(NodeFSP.unlink(c.localPath)), anc.delete(norm));
      else if (r.op === OP.CHMOD) {
        void (
          plat !== "win32" && (await q(NodeFSP.chmod(c.localPath, r.executable ? 0o755 : 0o644)))
        );
        const cur = anc.get(norm);

        return void (cur?.kind === "file" && anc.set(norm, { ...cur, executable: r.executable }));
      }

      const readBase = async () => {
        const base = await NodeFSP.readFile(c.localPath).catch(() => null);

        if (!base || (r.baseSha256 && S.sha256Hex(base) !== r.baseSha256))
          throw new Error(`Base blob mismatch: ${r.relativePath}`);

        return Dict.decompressZstdWithDictionary(r.payload, base);
      };

      const bytes =
        r.op === OP.FULL_RAW
          ? r.payload
          : r.op === OP.FULL_ZSTD
            ? await Dict.decompressZstd(r.payload)
            : r.op === OP.DICT_DELTA_ZSTD
              ? await readBase()
              : (() => {
                  throw new Error(`Unsupported delta op: ${r.relativePath}`);
                })();

      const sha = S.sha256Hex(bytes);

      if (sha !== r.sha256) throw new Error(`Patched sha256 mismatch: ${r.relativePath}`);
      // Unlink before writing so CoW-cloned files get a fresh inode without mutating shared extents.
      await q(NodeFSP.unlink(c.localPath));
      await NodeFSP.writeFile(c.localPath, bytes, {
        mode: plat !== "win32" && r.executable ? 0o755 : 0o644,
      });
      anc.set(norm, {
        kind: "file",
        sha256: sha,
        executable: r.executable,
        sizeBytes: bytes.byteLength,
        mtimeMs: Date.now(),
      });
      void onPatched?.(sha, bytes).catch(() => undefined);
    });

    return { ok: true as const, meta: parsedMeta, records };
  } catch (e) {
    return failOk(e instanceof Error ? e.message : "Failed to apply worktree delta.");
  }
}

export function createLocalMirrorStandbyPool(
  opts: { readonly cacheRoot: string } & Opt<{
    platform: NodeJS.Platform;
    maxStandbyProjects: number;
    maxNonCowStandbyBytes: number;
    nowFn: () => number;
    probeCowSupport: (stageDir: string) => Promise<boolean>;
    cloneFileFn: (src: string, dst: string) => Promise<void>;
  }>,
) {
  const [plat, maxProj, maxNonCow, nowFn] = [
    opts.platform ?? HostProcess.Platform.defaultValue(),
    Math.max(1, Math.floor(opts.maxStandbyProjects ?? 2)),
    Math.max(0, Math.floor(opts.maxNonCowStandbyBytes ?? 512 * 1024 * 1024)),
    opts.nowFn ?? (() => Date.now()),
  ];

  const cloneFile =
    opts.cloneFileFn ??
    ((a: string, b: string) => NodeFSP.copyFile(a, b, NodeFS.constants.COPYFILE_FICLONE));

  const metaDir = join(opts.cacheRoot, ".meta");
  const [stageDir, sbMetaDir] = [join(metaDir, "stage"), join(metaDir, STANDBY_META_DIR_NAME)];
  const activity = new Map<string, { openCount: number; lastActivityAt: number }>();

  const [activeMeta, inFlight, replenishments] = [
    new Map<string, StandbyMeta>(),
    new Map<string, Promise<boolean>>(),
    new Set<Promise<void>>(),
  ];

  let cowPromise: Promise<boolean> | null = null;
  let disposed = false;
  const metaPathOf = (id: string) => resolveStandbyMetadataPath(opts.cacheRoot, id);
  const slotPathOf = (id: string) => resolveStandbySlotPath(opts.cacheRoot, id);
  const stageName = (pfx: string) => join(metaDir, `.stage-${pfx}-${NodeCrypto.randomUUID()}`);

  const detectCow = () =>
    (cowPromise ??= (
      opts.probeCowSupport
        ? opts.probeCowSupport(stageDir)
        : (async () => {
            await S.mkdirp(stageDir);
            const id = NodeCrypto.randomUUID();
            const [src, dst] = [join(stageDir, `.cow-src-${id}`), join(stageDir, `.cow-dst-${id}`)];

            try {
              await NodeFSP.writeFile(src, "x", { mode: 0o600 });
              await NodeFSP.copyFile(src, dst, NodeFS.constants.COPYFILE_FICLONE_FORCE);

              return true;
            } catch {
              return false;
            } finally {
              await Promise.all([S.rmQuiet(src), S.rmQuiet(dst)]);
            }
          })()
    ).catch(() => false));

  const recordProjectActivity = (id: string) =>
    void activity.set(id, {
      openCount: (activity.get(id)?.openCount ?? 0) + 1,
      lastActivityAt: nowFn(),
    });

  const withinBudget = (id: string, nextBytes: number) => {
    const prev = activeMeta.get(id);

    const total = [...activeMeta.values()].reduce(
      (s, m) => s + (m.cowUsed ? 0 : m.estimatedBytes),
      0,
    );

    return total - (prev?.cowUsed ? 0 : (prev?.estimatedBytes ?? 0)) + nextBytes <= maxNonCow;
  };

  const removeSlot = async (id: string) => (
    activeMeta.delete(id),
    await Promise.all([S.rmQuiet(slotPathOf(id)), S.rmQuiet(metaPathOf(id))])
  );

  const enforceCap = async (incomingId: string) => {
    for (const f of await S.readDirs(sbMetaDir)) {
      if (!f.isFile() || !f.name.endsWith(".json")) continue;
      const loaded = await S.readJson(join(sbMetaDir, f.name), decodeStandbyMeta);
      void (
        loaded &&
        !activeMeta.has(loaded.projectId) &&
        activeMeta.set(loaded.projectId, loaded)
      );
    }

    const existing: string[] = [];

    for (const id of activeMeta.keys())
      if (!(await S.pathExists(slotPathOf(id)))) activeMeta.delete(id);
      else if (id !== incomingId) existing.push(id);

    const score = (id: string) => {
      const a = activity.get(id);

      return a ? a.openCount * 1_000_000_000 + a.lastActivityAt : 0;
    };

    existing.sort((a, b) => score(a) - score(b));

    while (existing.length >= maxProj) await removeSlot(existing.shift()!);
  };

  const replaceAtomic = async (stage: string, dest: string) => {
    if (await S.pathExists(dest)) {
      const trash = join(metaDir, `.trash-${NodeCrypto.randomUUID()}`);
      await NodeFSP.rename(dest, trash).catch(() => S.rmQuiet(dest));
      await S.rmQuiet(trash);
    }

    await NodeFSP.rename(stage, dest);
  };

  const commitSlot = async (
    staging: string,
    base: Omit<StandbyMeta, "version" | "baseCommitSha" | "baseManifestRev" | "createdAtMs">,
    sha?: string,
    rev?: number,
  ) => {
    await replaceAtomic(staging, slotPathOf(base.projectId));

    const meta = S.assignDefined<Types.Mutable<StandbyMeta>>(
      { version: 1, ...base, createdAtMs: nowFn() },
      { baseCommitSha: sha, baseManifestRev: rev },
    );

    await S.writeJsonAtomic(metaPathOf(meta.projectId), sbMetaDir, meta, plat);
    activeMeta.set(meta.projectId, meta);
  };

  // Audit 3 C1: hash-verify a cloned tree against its source mirror's ancestor so unsynced edits never leak.
  const scanMatchingAncestor = async (dir: string, ancestor: ReadonlyMap<string, Snap>) => {
    const verified = await scanAncestor(dir, plat);

    const expFiles = [...ancestor].filter(
      ([r, e]) => e.kind === "file" && !Filter.isExcludedLocalMirrorPath(r),
    );

    const matches =
      [...verified.values()].filter((e) => e.kind === "file").length === expFiles.length &&
      expFiles.every(([r, exp]) => {
        const got = verified.get(r);

        return (
          exp.kind === "file" &&
          got?.kind === "file" &&
          got.sha256 === exp.sha256 &&
          (plat === "win32" || got.executable === exp.executable)
        );
      });

    return matches ? verified : null;
  };

  const warmStandby = async (
    projectId: string,
    environmentId: EnvironmentId,
    sourceWorkspaceRoot: string,
    sourceLocalPath: string,
    ancestor: ReadonlyMap<string, Snap>,
    baseCommitSha?: string,
    baseManifestRev?: number,
  ) => {
    if (disposed) return false;
    const active = inFlight.get(projectId);

    if (active) return active;

    const run = (async () => {
      recordProjectActivity(projectId);

      if (!(await S.pathExists(sourceLocalPath))) return false;
      const cowUsed = await detectCow();

      if (!cowUsed && !withinBudget(projectId, S.estimateAncestorBytes(ancestor))) return false;
      await enforceCap(projectId);
      await S.mkdirp(sbMetaDir);
      const staging = stageName("standby");

      try {
        const cloned = await cloneTree(sourceLocalPath, staging, plat, cloneFile);
        const verified = await scanMatchingAncestor(staging, ancestor);

        if (!verified || disposed) return (await S.rmQuiet(staging), false);
        await commitSlot(
          staging,
          {
            projectId,
            environmentId,
            sourceWorkspaceRoot,
            cowUsed,
            estimatedBytes: cloned.estimatedBytes,
            entries: Object.fromEntries(verified),
          },
          baseCommitSha,
          baseManifestRev,
        );

        return true;
      } catch {
        return (await S.rmQuiet(staging), false);
      }
    })();

    inFlight.set(projectId, run);

    try {
      return await run;
    } finally {
      void (inFlight.get(projectId) === run && inFlight.delete(projectId));
    }
  };

  const scheduleReplenish = (
    projectId: string,
    envId: EnvironmentId,
    srcRoot: string,
    srcDir: string,
    anc: ReadonlyMap<string, Snap>,
    sha?: string,
    rev?: number,
  ) => {
    if (disposed) return;
    const snap = new Map(anc);

    const p = new Promise<void>((r) =>
      setTimeout(
        () =>
          void (
            disposed
              ? Promise.resolve()
              : warmStandby(projectId, envId, srcRoot, srcDir, snap, sha, rev)
          ).finally(r),
        25,
      ),
    );

    void (replenishments.add(p), p.finally(() => replenishments.delete(p)));
  };

  const inspectValidSlot = async (id: string, envId: EnvironmentId) => {
    const slotPath = slotPathOf(id);

    if (!(await S.pathExists(slotPath))) return null;
    const meta = activeMeta.get(id) ?? (await S.readJson(metaPathOf(id), decodeStandbyMeta));

    // Audit 4 H6: reject & trash standby slot with missing/corrupt metadata (never allow cross-env claim).
    if (!meta) return (await removeSlot(id), null);
    activeMeta.set(id, meta);

    return meta.environmentId === envId ? { slotPath, meta } : null;
  };

  const awaitPendingReplenishments = async () => {
    while (replenishments.size || inFlight.size)
      await Promise.all([...replenishments, ...inFlight.values()]);
  };

  const runDelta = async (
    workspaceRoot: string,
    base: Opt<{ workspaceRoot: string; baseCommitSha: string; baseManifestRev: number }>,
    workDir: string,
    anc: Map<string, Snap>,
    fetchDelta: (req: C.LocalMirrorWorktreeDeltaRequest) => Promise<Response | null>,
    extra?: Opt<{
      targetCommitSha: string;
      cloneFrom: string;
      cloneAncestor: ReadonlyMap<string, Snap>;
      onBeforeApply: () => void;
      cancelled: () => boolean;
      onPatched: (sha256: string, bytes: Uint8Array) => Promise<void>;
    }>,
  ) => {
    // Audit 3 M9: include baseEntries whenever targetCommitSha is unset (live worktree) so
    // uncommitted/gitignored base state never leaks; committed targetCommitSha diffs use git diff.
    const baseEntries =
      base.baseCommitSha === undefined || extra?.targetCommitSha === undefined
        ? [...anc].flatMap(([relativePath, e]) =>
            e.kind === "file" ? [{ relativePath, sha256: e.sha256, executable: e.executable }] : [],
          )
        : undefined;

    const req = S.assignDefined<Types.Mutable<C.LocalMirrorWorktreeDeltaRequest>>(
      { workspaceRoot },
      {
        baseEntries,
        baseWorkspaceRoot: base.workspaceRoot,
        baseCommitSha: base.baseCommitSha,
        baseManifestRev: base.baseManifestRev,
        targetCommitSha: extra?.targetCommitSha,
      },
    );

    try {
      let clonedBytes = 0;
      const respPromise = fetchDelta(req);

      // Let the request go out before the synchronous ancestor fill blocks this thread.
      if (extra?.onBeforeApply) await new Promise((r) => setTimeout(r, 1));
      extra?.onBeforeApply?.();

      const resp = extra?.cloneFrom
        ? (
            await Promise.all([
              cloneTree(extra.cloneFrom, workDir, plat, cloneFile).then(
                (c) => void (clonedBytes = c.estimatedBytes),
              ),
              respPromise,
            ])
          )[1]
        : await respPromise;

      if (extra?.cancelled?.()) return { ...failOk("cancelled"), cancelled: true as const };

      if (extra?.cloneAncestor && !(await scanMatchingAncestor(workDir, extra.cloneAncestor)))
        return { ...failOk("Sibling mirror has unsynced edits."), cancelled: false };
      const applied = await applyDeltaStream(workDir, resp, anc, plat, extra?.onPatched);

      return extra?.cancelled?.() || !applied.ok
        ? {
            ...failOk(applied.ok ? "cancelled" : applied.reason),
            cancelled: Boolean(extra?.cancelled?.()),
          }
        : { ok: true as const, meta: applied.meta, records: applied.records, clonedBytes };
    } catch (e) {
      return {
        ...failOk(e instanceof Error ? e.message : "Delta failed."),
        cancelled: Boolean(extra?.cancelled?.() || (e instanceof Error && e.name === "AbortError")),
      };
    }
  };

  const resolveSibling = async (fb?: StandbySiblingSource) =>
    fb && (await S.pathExists(fb.localPath)) ? fb : null;

  const baseFrom = (meta: StandbyMeta | null, sib: StandbySiblingSource | null) =>
    meta ? { workspaceRoot: meta.sourceWorkspaceRoot, ...meta } : sib!;

  return {
    hasStandby: (id: string) => S.pathExists(slotPathOf(id)),
    warmStandby,
    scheduleReplenish,
    hydrateWorktree: async (
      projectId: string,
      envId: EnvironmentId,
      wsRoot: string,
      targetDir: string,
      anc: Map<string, Snap>,
      fetchDelta: (r: C.LocalMirrorWorktreeDeltaRequest) => Promise<Response | null>,
      extra?: Opt<{
        targetCommitSha: string;
        fallbackSibling: StandbySiblingSource;
        onFileBlobPatched: (sha256: string, bytes: Uint8Array) => Promise<void>;
      }>,
    ) => {
      recordProjectActivity(projectId);
      const validSlot = await inspectValidSlot(projectId, envId);
      await S.mkdirp(metaDir);
      let claimed: { workDir: string; meta: StandbyMeta } | null = null;

      if (validSlot) {
        const workDir = stageName("wt");

        try {
          await NodeFSP.rename(validSlot.slotPath, workDir);
          void (activeMeta.delete(projectId), S.rmQuiet(metaPathOf(projectId)));
          claimed = { workDir, meta: validSlot.meta };
        } catch (e) {
          if (!(e instanceof Error) || errnoCode(e) !== "ENOENT") throw e;
        }
      }

      const sib = !claimed ? await resolveSibling(extra?.fallbackSibling) : null;

      if (!claimed && !sib) return failOk("No standby slot or sibling available.");
      const workDir = claimed ? claimed.workDir : stageName("wt");
      anc.clear();

      const populateAnc = () => {
        if (claimed) {
          for (const k in claimed.meta.entries)
            if (Object.hasOwn(claimed.meta.entries, k)) anc.set(k, claimed.meta.entries[k]!);
        } else sib!.ancestor.forEach((v, k) => anc.set(k, v));
      };

      const base = baseFrom(claimed?.meta ?? null, sib);
      const needBase = base.baseCommitSha === undefined || extra?.targetCommitSha === undefined;
      void (needBase && populateAnc());

      // Blob-cache writes would contend with apply and promote for the fs threadpool.
      const patched: Array<readonly [string, Uint8Array]> = [];

      const res = await runDelta(wsRoot, base, workDir, anc, fetchDelta, {
        targetCommitSha: extra?.targetCommitSha,
        cloneFrom: sib?.localPath,
        cloneAncestor: sib?.ancestor,
        onBeforeApply: needBase ? undefined : populateAnc,
        onPatched: async (sha, b) => void patched.push([sha, b]),
      });

      if (!res.ok) return (anc.clear(), await S.rmQuiet(workDir), failOk(res.reason));

      try {
        await S.mkdirp(dirname(targetDir));
        await replaceAtomic(workDir, targetDir);
      } catch (e) {
        return (
          anc.clear(),
          await S.rmQuiet(workDir),
          failOk(e instanceof Error ? e.message : "Failed to promote worktree.")
        );
      }

      for (const [sha, b] of patched)
        void extra?.onFileBlobPatched?.(sha, b).catch(() => undefined);
      scheduleReplenish(
        projectId,
        envId,
        wsRoot,
        targetDir,
        anc,
        res.meta.targetCommitSha,
        res.meta.targetManifestRev,
      );

      return {
        ok: true as const,
        hydrationSource: claimed ? ("standby-hit" as const) : ("standby-miss-cow" as const),
        appliedDeltas: res.records.length,
        skippedLargeFiles: res.meta.skippedLargeFiles.length,
        skippedLargeFileEntries: res.meta.skippedLargeFiles,
        targetCommitSha: res.meta.targetCommitSha,
        targetManifestRev: res.meta.targetManifestRev,
      };
    },
    prewarmWorktreeDelta: async (
      projectId: string,
      envId: EnvironmentId,
      wsRoot: string,
      fetchDelta: (
        r: C.LocalMirrorWorktreeDeltaRequest,
        signal?: AbortSignal,
      ) => Promise<Response | null>,
      extra?: Opt<{
        targetCommitSha: string;
        fallbackSibling: StandbySiblingSource;
        signal: AbortSignal;
      }>,
    ) => {
      const cancelled = () => disposed || extra?.signal?.aborted === true;

      if (cancelled()) return CANCEL;
      const validSlot = await inspectValidSlot(projectId, envId);

      if (
        validSlot &&
        validSlot.meta.sourceWorkspaceRoot === wsRoot &&
        (extra?.targetCommitSha === undefined ||
          validSlot.meta.baseCommitSha === extra.targetCommitSha)
      )
        return WARM;
      const sib = !validSlot ? await resolveSibling(extra?.fallbackSibling) : null;

      if (!validSlot && !sib) return { status: "skipped-no-standby" as const };
      const baseAnc = new Map(validSlot ? Object.entries(validSlot.meta.entries) : sib!.ancestor);
      const cowUsed = await detectCow();

      if (cancelled() || (!cowUsed && !withinBudget(projectId, S.estimateAncestorBytes(baseAnc))))
        return cancelled() ? CANCEL : { status: "skipped-no-standby" as const };
      await enforceCap(projectId);
      await S.mkdirp(sbMetaDir);
      const staging = stageName("prewarm-standby");

      const res = await runDelta(
        wsRoot,
        baseFrom(validSlot?.meta ?? null, sib),
        staging,
        baseAnc,
        (r) => fetchDelta(r, extra?.signal),
        {
          targetCommitSha: extra?.targetCommitSha,
          cloneFrom: validSlot ? validSlot.slotPath : sib!.localPath,
          cloneAncestor: sib?.ancestor,
          cancelled,
        },
      );

      if (!res.ok) return (await S.rmQuiet(staging), res.cancelled ? CANCEL : failS(res.reason));

      try {
        await commitSlot(
          staging,
          {
            projectId,
            environmentId: envId,
            sourceWorkspaceRoot: wsRoot,
            cowUsed,
            estimatedBytes: Math.max(res.clonedBytes, S.estimateAncestorBytes(baseAnc)),
            entries: Object.fromEntries(baseAnc),
          },
          res.meta.targetCommitSha ?? extra?.targetCommitSha,
          res.meta.targetManifestRev,
        );

        return (
          recordProjectActivity(projectId),
          { status: "warmed" as const, appliedDeltas: res.records.length }
        );
      } catch (e) {
        return (
          await S.rmQuiet(staging),
          failS(e instanceof Error ? e.message : "Failed to promote standby.")
        );
      }
    },
    recordProjectActivity,
    awaitPendingReplenishments,
    dispose: async () => void ((disposed = true), await q(awaitPendingReplenishments())),
  };
}

const isWarm = async (db: string, dir: string) => {
  const [f, d] = await Promise.all([
    NodeFSP.stat(db).then(
      (s) => s.isFile(),
      () => false,
    ),
    NodeFSP.stat(dir).then(
      (s) => s.isDirectory(),
      () => false,
    ),
  ]);

  return f && d;
};

export function createLocalMirrorPrewarmCoordinator(
  opts: {
    readonly cacheRoot: string;
    readonly authedFetch: S.RawFetchFn;
    readonly standbyPool: ReturnType<typeof createLocalMirrorStandbyPool>;
  } & Opt<{
    hasActiveMirror: (envId: EnvironmentId, root: string) => boolean;
    findCleanSiblingForProject: (
      envId: EnvironmentId,
      projectId: string,
    ) => StandbySiblingSource | undefined;
    onProjectPrewarmed: (
      i: {
        readonly projectId: string;
        readonly environmentId: EnvironmentId;
        readonly workspaceRoot: string;
        readonly localPath: string;
        readonly ancestorMetaPath: string;
        readonly conflictDirPath: string;
        readonly sizeBytes: number;
      } & Opt<{ environmentLabel: string }>,
    ) => void | Promise<void>;
    platform: NodeJS.Platform;
    clock: Prewarm.PrewarmClock;
    maxBytesPerSec: number;
    burstBytes: number;
    initialEnabled: boolean;
    projectDwellMs: number;
  }>,
) {
  const plat = opts.platform ?? HostProcess.Platform.defaultValue();

  const pacer = Prewarm.createTokenBucketPacer({
    maxBytesPerSec: opts.maxBytesPerSec ?? Prewarm.LOCAL_MIRROR_PREWARM_MAX_BYTES_PER_SEC,
    burstBytes: opts.burstBytes,
    clock: opts.clock,
  });

  const scheduler = Prewarm.createLocalMirrorPrewarmScheduler({
    dwellMs: opts.projectDwellMs ?? 0,
    initialEnabled: opts.initialEnabled ?? true,
    clock: opts.clock,
  });

  const pace = (r: Response | null, signal?: AbortSignal) =>
    !r?.ok ? r : Prewarm.paceFetchResponse(r, pacer, signal ? { signal } : undefined);

  const hydrator = createLocalMirrorPackHydrator({
    authedFetch: async (e, m, p, i) => pace(await opts.authedFetch(e, m, p, i), i?.signal),
    maxConcurrentStreamsPerEnv: 2,
    platform: plat,
  });

  const postJson = <T>(envId: EnvironmentId, path: string, body: T, signal?: AbortSignal) =>
    opts.authedFetch(envId, "POST", path, {
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal,
    });

  const alreadyWarm = async (
    envId: EnvironmentId,
    root: string,
    paths: { ancestorDbPath: string; localPath: string },
  ) =>
    Boolean(
      opts.hasActiveMirror?.(envId, root) || (await isWarm(paths.ancestorDbPath, paths.localPath)),
    );

  const checkSkip = async (
    i: { readonly environmentId: EnvironmentId; readonly workspaceRoot: string } & Opt<{
      environmentLabel: string;
      workspaceLabel: string;
    }>,
  ) => {
    if (!scheduler.isEnabled()) return { skip: { status: "skipped-disabled" as const } };
    const paths = S.resolveWorkspaceMirrorCachePaths({ cacheRoot: opts.cacheRoot, ...i });

    return (await alreadyWarm(i.environmentId, i.workspaceRoot, paths))
      ? { skip: WARM }
      : { paths };
  };

  const setEnabled = (enabled: boolean) =>
    void (scheduler.setEnabled(enabled), !enabled && hydrator.cancelAll());

  return {
    prewarmProject: async (i: Ipc.DesktopLocalMirrorPrewarmProjectInput) => {
      const check = await checkSkip(i);

      if ("skip" in check) return check.skip;
      const { paths } = check;
      const { environmentId: envId, workspaceRoot: wsRoot } = i;

      return scheduler.scheduleProjectPrewarm({
        key: `project:${envId}\0${wsRoot}`,
        ...i,
        run: async (signal) => {
          if (signal.aborted) return CANCEL;
          else if (await alreadyWarm(envId, wsRoot, paths)) return WARM;
          await S.ensureLocalMirrorCacheDirectories(opts.cacheRoot, plat);

          const body = S.assignDefined<Types.Mutable<C.LocalMirrorManifestRequest>>(
            { workspaceRoot: wsRoot, summaryOnly: true },
            {
              filterOverrides: i.filterOverrides
                ? Filter.normalizeLocalMirrorFilterOverrides(i.filterOverrides)
                : undefined,
            },
          );

          const resp = await postJson(envId, C.LOCAL_MIRROR_MANIFEST_ROUTE, body, signal);

          if (signal.aborted) return CANCEL;
          else if (!resp?.ok)
            return failS(
              resp ? `Pre-warm preflight HTTP ${resp.status}.` : "No authenticated connection.",
            );
          // Audit 4 M6: fail closed when manifest preflight cannot be decoded.
          const manifest = Option.getOrNull(decodeManifest(await resp.json().catch(() => null)));

          if (signal.aborted) return CANCEL;
          else if (!manifest) return failS("Invalid pre-warm manifest response.");

          const filter = manifest.appliedFilter
            ? Filter.normalizeLocalMirrorFilterOverrides(manifest.appliedFilter)
            : i.filterOverrides;

          const valve = manifest.safetyValve ?? manifest;

          if (Prewarm.shouldAbortPrewarmForSafetyValve(valve))
            return {
              status: "skipped-safety-valve" as const,
              reason: `Exceeds pre-warm limits (${valve.totalFiles} files, ${valve.totalBytes} bytes).`,
            };
          const anc = new Map<string, Snap>();

          const hydrated = await hydrator.hydrateWorkspace(
            `prewarm-${NodeCrypto.randomUUID()}`,
            envId,
            wsRoot,
            paths.localPath,
            paths.stagingDirPath,
            anc,
            {
              supportsExecBit: plat !== "win32",
              stopAfterWave1: true,
              emitProgress: false,
              signal,
              filterOverrides: filter,
              sendFilterQueryParams: filter ? i.filterOverrides !== undefined : undefined,
            },
          );

          if (signal.aborted || (!hydrated.ok && hydrated.code === "cancelled")) return CANCEL;
          else if (!hydrated.ok) return failS(hydrated.message);
          await S.writeJsonAtomic(
            paths.ancestorDbPath,
            paths.stagingDirPath,
            {
              version: 1,
              environmentId: envId,
              workspaceRoot: wsRoot,
              entries: Object.fromEntries(anc),
            },
            plat,
          );

          if (signal.aborted) return CANCEL;
          await opts.standbyPool
            .warmStandby(i.projectId, envId, wsRoot, paths.localPath, anc, i.baseCommitSha)
            .catch(() => false);
          await q(
            Promise.resolve(
              opts.onProjectPrewarmed?.({
                ...i,
                localPath: paths.localPath,
                ancestorMetaPath: dirname(paths.ancestorDbPath),
                conflictDirPath: paths.conflictDirPath,
                sizeBytes: S.estimateAncestorBytes(anc),
              }),
            ),
          );

          return { status: "warmed" as const };
        },
      });
    },
    prewarmWorktree: async (i: Ipc.DesktopLocalMirrorPrewarmWorktreeInput) => {
      const check = await checkSkip(i);

      if ("skip" in check) return check.skip;

      return scheduler.scheduleWorktreePrewarm({
        key: `worktree:${i.environmentId}\0${i.projectId}\0${i.workspaceRoot}`,
        ...i,
        run: async (signal) => {
          if (signal.aborted) return CANCEL;

          const res = await opts.standbyPool.prewarmWorktreeDelta(
            i.projectId,
            i.environmentId,
            i.workspaceRoot,
            async (req, s) =>
              pace(await postJson(i.environmentId, C.LOCAL_MIRROR_WORKTREE_DELTA_ROUTE, req, s), s),
            {
              targetCommitSha: i.targetCommitSha,
              signal,
              fallbackSibling: opts.findCleanSiblingForProject?.(i.environmentId, i.projectId),
            },
          );

          return res.status === "failed" ? failS(res.reason) : { status: res.status };
        },
      });
    },
    cancelPrewarm: (i?: Ipc.DesktopLocalMirrorCancelPrewarmInput) =>
      scheduler.cancel(i ? { ...i } : { kind: "all" }),
    setEnabled,
    isEnabled: () => scheduler.isEnabled(),
    dispose: () => setEnabled(false),
  };
}
