// @effect-diagnostics globalTimers:off globalDate:off nodeBuiltinImport:off -- Desktop Standby CoW Worktree Pool running inside Electron UtilityProcess.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { EnvironmentId, LocalMirrorWorktreeDeltaMetaSchema } from "@t3tools/contracts";
import type * as C from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Dict from "@t3tools/shared/localMirrorDictDelta";
import { isExcludedLocalMirrorPath } from "@t3tools/shared/localMirrorFilter";
import { errnoCode, toReadableSlug } from "@t3tools/shared/localMirrorPath";
import type { LocalMirrorEntrySnapshot } from "@t3tools/shared/localMirrorReconcile";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Types from "effect/Types";
import { resolveWorkspaceMirrorChildPath } from "./LocalMirrorCacheLayout.ts";
import * as S from "./localMirrorShared.ts";

const CONCURRENCY = 16;
const textDecoder = new TextDecoder();
export const STANDBY_META_DIR_NAME = ".standby-meta";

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

const decodeDeltaMeta = Schema.decodeUnknownOption(
  Schema.fromJsonString(LocalMirrorWorktreeDeltaMetaSchema),
);

const decodeStandbyMeta = Schema.decodeUnknownOption(Schema.fromJsonString(StandbyMetaSchema));

export interface StandbySiblingSource {
  readonly workspaceRoot: string;
  readonly localPath: string;
  readonly baseCommitSha?: string | undefined;
  readonly baseManifestRev?: number | undefined;
  readonly ancestor: ReadonlyMap<string, LocalMirrorEntrySnapshot>;
}

interface WarmStandbyInput {
  readonly projectId: string;
  readonly environmentId: EnvironmentId;
  readonly sourceWorkspaceRoot: string;
  readonly sourceLocalPath: string;
  readonly baseCommitSha?: string | undefined;
  readonly baseManifestRev?: number | undefined;
  readonly ancestor: ReadonlyMap<string, LocalMirrorEntrySnapshot>;
}

export const resolveStandbySlotName = (projectId: string) =>
  `.standby-${toReadableSlug(projectId, "proj", 32)}-${S.shortHash4(projectId)}`;

export const resolveStandbySlotPath = (cacheRoot: string, projectId: string) =>
  NodePath.join(cacheRoot, ".meta", resolveStandbySlotName(projectId));

export const resolveStandbyMetadataPath = (cacheRoot: string, projectId: string) =>
  NodePath.join(
    cacheRoot,
    ".meta",
    STANDBY_META_DIR_NAME,
    `${resolveStandbySlotName(projectId)}.json`,
  );

async function cloneDirectoryTreeCoW(
  srcDir: string,
  dstDir: string,
  platform: NodeJS.Platform,
  cloneFileFn: (src: string, dst: string) => Promise<void>,
) {
  await S.mkdirp(dstDir);
  const { dirs, files } = await S.walkCleanTree(srcDir);
  await S.runConcurrent(dirs, CONCURRENCY, (d) =>
    S.mkdirp(NodePath.join(dstDir, d.rel)).then(() => undefined),
  );
  let estimatedBytes = 0;

  await S.runConcurrent(files, CONCURRENCY, async (f) => {
    const st = await NodeFSP.lstat(f.abs).catch(() => null);

    if (!st?.isFile()) return;
    const dst = NodePath.join(dstDir, f.rel);
    await cloneFileFn(f.abs, dst);

    if (platform !== "win32" && (st.mode & 0o111) !== 0)
      await NodeFSP.chmod(dst, 0o755).catch(() => undefined);
    estimatedBytes += st.size;
  });

  return { fileCount: files.length, estimatedBytes };
}

async function scanDirectoryAncestor(rootDir: string, platform: NodeJS.Platform) {
  const entries = new Map<string, LocalMirrorEntrySnapshot>();
  const { dirs, files } = await S.walkCleanTree(rootDir);

  for (const d of dirs) {
    const st = await NodeFSP.lstat(d.abs).catch(() => null);

    if (st?.isDirectory()) entries.set(d.rel, { kind: "dir", mtimeMs: st.mtimeMs });
  }

  await S.runConcurrent(files, CONCURRENCY, async (f) => {
    const [st, bytes] = await Promise.all([
      NodeFSP.lstat(f.abs).catch(() => null),
      NodeFSP.readFile(f.abs).catch(() => null),
    ]);

    if (st?.isFile() && bytes)
      entries.set(f.rel, {
        kind: "file",
        sha256: S.sha256Hex(bytes),
        executable: platform !== "win32" && (st.mode & 0o111) !== 0,
        sizeBytes: bytes.byteLength,
        mtimeMs: st.mtimeMs,
      });
  });

  return entries;
}

export async function writeRecycledStandbySlotMetadata(input: {
  readonly cacheRoot: string;
  readonly projectId: string;
  readonly environmentId: EnvironmentId;
  readonly sourceWorkspaceRoot: string;
  readonly slotPath: string;
  readonly ancestorMetaPath?: string | undefined;
  readonly estimatedBytes: number;
  readonly createdAtMs: number;
  readonly platform: NodeJS.Platform;
}) {
  const ancFile = input.ancestorMetaPath
    ? input.ancestorMetaPath.endsWith(".json")
      ? input.ancestorMetaPath
      : NodePath.join(input.ancestorMetaPath, "ancestors.json")
    : null;

  const loaded = ancFile ? await S.readJson(ancFile, S.decodeAncestorEntriesJson) : null;
  await S.writeJsonAtomic(
    resolveStandbyMetadataPath(input.cacheRoot, input.projectId),
    NodePath.join(input.cacheRoot, ".meta", STANDBY_META_DIR_NAME),
    {
      version: 1,
      projectId: input.projectId,
      environmentId: input.environmentId,
      sourceWorkspaceRoot: input.sourceWorkspaceRoot,
      cowUsed: true,
      estimatedBytes: Math.max(0, Math.floor(input.estimatedBytes)),
      createdAtMs: input.createdAtMs,
      entries: loaded
        ? { ...loaded.entries }
        : Object.fromEntries(await scanDirectoryAncestor(input.slotPath, input.platform)),
    },
    input.platform,
  );
}

async function applyDeltaStream(
  workDir: string,
  response: Response | null,
  ancestor: Map<string, LocalMirrorEntrySnapshot>,
  platform: NodeJS.Platform,
  onFileBlobPatched?: (sha256: string, bytes: Uint8Array) => Promise<void>,
) {
  if (!response?.ok)
    return {
      ok: false as const,
      reason: response
        ? `Worktree delta endpoint returned HTTP ${response.status}.`
        : "No authenticated connection available for worktree delta.",
    };
  const decoder = Dict.createWorktreeDeltaFrameDecoder();
  const records: Dict.LocalMirrorWorktreeDeltaRecord[] = [];
  let meta: C.LocalMirrorWorktreeDeltaMeta | null = null;
  let sawDone = false;
  const getMeta = (): C.LocalMirrorWorktreeDeltaMeta | null => meta;

  const push = (chunk: Uint8Array) => {
    for (const f of decoder.push(chunk)) {
      if (f.kind === Dict.LOCAL_MIRROR_WORKTREE_DELTA_FRAME_KIND.DONE) sawDone = true;
      else {
        const payload = Dict.decodeWorktreeDeltaFramePayload(f.encoding, f.payload);

        if (f.kind === Dict.LOCAL_MIRROR_WORKTREE_DELTA_FRAME_KIND.META) {
          const p = decodeDeltaMeta(textDecoder.decode(payload));

          if (Option.isSome(p)) meta = p.value;
        } else if (f.kind === Dict.LOCAL_MIRROR_WORKTREE_DELTA_FRAME_KIND.RECORDS)
          records.push(...Dict.decodeWorktreeDeltaRecords(payload));
      }
    }
  };

  try {
    await S.readResponseChunks(response, push);
    const parsedMeta = getMeta();

    if (decoder.pendingBytes() !== 0 || !sawDone || !parsedMeta)
      return { ok: false as const, reason: "Incomplete or malformed worktree delta stream." };
    const dirs = new Set<string>(parsedMeta.dirs);

    for (const r of records) {
      const i = r.op !== Dict.LOCAL_MIRROR_DELTA_OP.DELETE ? r.relativePath.lastIndexOf("/") : -1;

      if (i > 0) dirs.add(r.relativePath.slice(0, i));
    }

    const verifiedParents = new Set<string>([workDir]);

    const verifyParent = async (absPath: string) => {
      const parent = NodePath.dirname(absPath);

      if (verifiedParents.has(parent)) return;
      await S.assertSafeLocalChildPath(workDir, absPath);
      verifiedParents.add(parent);
    };

    await S.runConcurrent([...dirs], CONCURRENCY, async (d) => {
      const c = resolveWorkspaceMirrorChildPath(workDir, d);

      if (!c.ok) throw new Error(`Unsafe directory path in worktree delta: ${d}`);
      await S.assertSafeLocalChildPath(workDir, c.localPath);
      await S.mkdirp(c.localPath);
      verifiedParents.add(c.localPath);
      ancestor.set(c.normalizedRelativePath, { kind: "dir", mtimeMs: Date.now() });
    });

    await S.runConcurrent(records, CONCURRENCY, async (r) => {
      const c = resolveWorkspaceMirrorChildPath(workDir, r.relativePath);

      if (!c.ok) throw new Error(`Unsafe file path in worktree delta: ${r.relativePath}`);
      await verifyParent(c.localPath);

      if (r.op === Dict.LOCAL_MIRROR_DELTA_OP.DELETE) {
        await NodeFSP.unlink(c.localPath).catch(() => undefined);
        ancestor.delete(c.normalizedRelativePath);

        return;
      }

      if (r.op === Dict.LOCAL_MIRROR_DELTA_OP.CHMOD) {
        if (platform !== "win32")
          await NodeFSP.chmod(c.localPath, r.executable ? 0o755 : 0o644).catch(() => undefined);
        const cur = ancestor.get(c.normalizedRelativePath);

        if (cur?.kind === "file")
          ancestor.set(c.normalizedRelativePath, { ...cur, executable: r.executable });

        return;
      }

      let nextBytes: Uint8Array;

      if (r.op === Dict.LOCAL_MIRROR_DELTA_OP.FULL_RAW) nextBytes = r.payload;
      else if (r.op === Dict.LOCAL_MIRROR_DELTA_OP.FULL_ZSTD)
        nextBytes = await Dict.decompressZstd(r.payload);
      else if (r.op === Dict.LOCAL_MIRROR_DELTA_OP.DICT_DELTA_ZSTD) {
        const base = await NodeFSP.readFile(c.localPath).catch(() => null);

        if (!base || (r.baseSha256 && S.sha256Hex(base) !== r.baseSha256))
          throw new Error(
            `Base blob missing or mismatched for dictionary delta: ${r.relativePath}`,
          );
        nextBytes = await Dict.decompressZstdWithDictionary(r.payload, base);
      } else throw new Error(`Unsupported delta op for ${r.relativePath}`);

      const sha = S.sha256Hex(nextBytes);

      if (sha !== r.sha256) throw new Error(`Patched sha256 mismatch for ${r.relativePath}`);

      // Unlink before writing so CoW-cloned files get a fresh inode without mutating shared extents.
      await NodeFSP.unlink(c.localPath).catch(() => undefined);
      await NodeFSP.writeFile(c.localPath, nextBytes, {
        mode: platform !== "win32" && r.executable ? 0o755 : 0o644,
      });
      ancestor.set(c.normalizedRelativePath, {
        kind: "file",
        sha256: sha,
        executable: r.executable,
        sizeBytes: nextBytes.byteLength,
        mtimeMs: Date.now(),
      });
      void onFileBlobPatched?.(sha, nextBytes).catch(() => undefined);
    });

    return { ok: true as const, meta: parsedMeta, records };
  } catch (e) {
    return {
      ok: false as const,
      reason: e instanceof Error ? e.message : "Failed to apply worktree delta.",
    };
  }
}

export function createLocalMirrorStandbyPool(options: {
  readonly cacheRoot: string;
  readonly platform?: NodeJS.Platform | undefined;
  readonly maxStandbyProjects?: number | undefined;
  readonly maxNonCowStandbyBytes?: number | undefined;
  readonly nowFn?: (() => number) | undefined;
  readonly probeCowSupport?: ((stageDir: string) => Promise<boolean>) | undefined;
  readonly cloneFileFn?: ((srcPath: string, dstPath: string) => Promise<void>) | undefined;
}) {
  const platform = options.platform ?? HostProcess.Platform.defaultValue();
  const maxProjects = Math.max(1, Math.floor(options.maxStandbyProjects ?? 2));

  const maxNonCowBytes = Math.max(
    0,
    Math.floor(options.maxNonCowStandbyBytes ?? 512 * 1024 * 1024),
  );

  const nowFn = options.nowFn ?? (() => Date.now());

  const cloneFileFn =
    options.cloneFileFn ??
    ((a: string, b: string) => NodeFSP.copyFile(a, b, NodeFS.constants.COPYFILE_FICLONE));

  const metaDir = NodePath.join(options.cacheRoot, ".meta");
  const stageDir = NodePath.join(metaDir, "stage");
  const standbyMetaDir = NodePath.join(metaDir, STANDBY_META_DIR_NAME);
  const activity = new Map<string, { openCount: number; lastActivityAt: number }>();
  const activeMeta = new Map<string, StandbyMeta>();
  const inFlight = new Map<string, Promise<boolean>>();
  const replenishments = new Set<Promise<void>>();
  let cowPromise: Promise<boolean> | null = null;
  let disposed = false;

  const metaPathOf = (id: string) => resolveStandbyMetadataPath(options.cacheRoot, id);
  const slotPathOf = (id: string) => resolveStandbySlotPath(options.cacheRoot, id);

  const detectCow = () =>
    (cowPromise ??= (
      options.probeCowSupport
        ? options.probeCowSupport(stageDir)
        : (async () => {
            await S.mkdirp(stageDir);
            const id = NodeCrypto.randomUUID();

            const [src, dst] = [
              NodePath.join(stageDir, `.cow-src-${id}`),
              NodePath.join(stageDir, `.cow-dst-${id}`),
            ];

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

  const withinNonCowBudget = (id: string, nextBytes: number) => {
    let total = 0;

    for (const m of activeMeta.values()) if (!m.cowUsed) total += m.estimatedBytes;
    const prev = activeMeta.get(id);

    return total - (prev?.cowUsed ? 0 : (prev?.estimatedBytes ?? 0)) + nextBytes <= maxNonCowBytes;
  };

  const removeSlot = async (id: string) => {
    activeMeta.delete(id);
    await Promise.all([S.rmQuiet(slotPathOf(id)), S.rmQuiet(metaPathOf(id))]);
  };

  const enforceCap = async (incomingId: string) => {
    for (const f of await S.readDirs(standbyMetaDir)) {
      if (!f.isFile() || !f.name.endsWith(".json")) continue;
      const loaded = await S.readJson(NodePath.join(standbyMetaDir, f.name), decodeStandbyMeta);

      if (loaded && !activeMeta.has(loaded.projectId)) activeMeta.set(loaded.projectId, loaded);
    }

    const existing: string[] = [];

    for (const id of activeMeta.keys()) {
      if (!(await S.pathExists(slotPathOf(id)))) activeMeta.delete(id);
      else if (id !== incomingId) existing.push(id);
    }

    const score = (id: string) => {
      const a = activity.get(id);

      return a ? a.openCount * 1_000_000_000 + a.lastActivityAt : 0;
    };

    existing.sort((a, b) => score(a) - score(b));

    while (existing.length >= maxProjects) await removeSlot(existing.shift()!);
  };

  const replaceAtomically = async (stagePath: string, destPath: string) => {
    if (await S.pathExists(destPath)) {
      const trash = NodePath.join(metaDir, `.trash-${NodeCrypto.randomUUID()}`);
      await NodeFSP.rename(destPath, trash).catch(() => S.rmQuiet(destPath));
      await S.rmQuiet(trash);
    }

    await NodeFSP.rename(stagePath, destPath);
  };

  const saveMeta = async (
    base: Omit<StandbyMeta, "version" | "baseCommitSha" | "baseManifestRev">,
    sha?: string,
    rev?: number,
  ) => {
    const meta: Types.Mutable<StandbyMeta> = { version: 1, ...base };
    S.setIf(meta, "baseCommitSha", sha);
    S.setIf(meta, "baseManifestRev", rev);
    await S.writeJsonAtomic(metaPathOf(meta.projectId), standbyMetaDir, meta, platform);
    activeMeta.set(meta.projectId, meta);
  };

  const warmStandby = async (input: WarmStandbyInput): Promise<boolean> => {
    if (disposed) return false;
    const active = inFlight.get(input.projectId);

    if (active) return active;

    const run = (async () => {
      recordProjectActivity(input.projectId);

      if (!(await S.pathExists(input.sourceLocalPath))) return false;
      const cowUsed = await detectCow();

      if (!cowUsed && !withinNonCowBudget(input.projectId, S.estimateAncestorBytes(input.ancestor)))
        return false;
      await enforceCap(input.projectId);
      await S.mkdirp(standbyMetaDir);
      const staging = NodePath.join(metaDir, `.stage-standby-${NodeCrypto.randomUUID()}`);

      try {
        const cloned = await cloneDirectoryTreeCoW(
          input.sourceLocalPath,
          staging,
          platform,
          cloneFileFn,
        );

        // Audit 3 C1: hash-verify cloned staging tree against mirror ancestor so unsynced edits never leak.
        const verified = await scanDirectoryAncestor(staging, platform);
        let expCount = 0;
        let matches = !disposed;

        for (const [rel, exp] of input.ancestor) {
          if (exp.kind !== "file" || isExcludedLocalMirrorPath(rel)) continue;
          expCount += 1;
          const got = verified.get(rel);

          if (
            got?.kind !== "file" ||
            got.sha256 !== exp.sha256 ||
            (platform !== "win32" && got.executable !== exp.executable)
          ) {
            matches = false;
            break;
          }
        }

        if (
          !matches ||
          [...verified.values()].filter((e) => e.kind === "file").length !== expCount
        ) {
          await S.rmQuiet(staging);

          return false;
        }

        await replaceAtomically(staging, slotPathOf(input.projectId));
        await saveMeta(
          {
            projectId: input.projectId,
            environmentId: input.environmentId,
            sourceWorkspaceRoot: input.sourceWorkspaceRoot,
            cowUsed,
            estimatedBytes: cloned.estimatedBytes,
            createdAtMs: nowFn(),
            entries: Object.fromEntries(verified),
          },
          input.baseCommitSha,
          input.baseManifestRev,
        );

        return true;
      } catch {
        await S.rmQuiet(staging);

        return false;
      }
    })();

    inFlight.set(input.projectId, run);

    try {
      return await run;
    } finally {
      if (inFlight.get(input.projectId) === run) inFlight.delete(input.projectId);
    }
  };

  const scheduleReplenish = (input: WarmStandbyInput) => {
    if (disposed) return;

    const p = new Promise<void>((r) =>
      setTimeout(
        () =>
          void (
            disposed
              ? Promise.resolve()
              : warmStandby({ ...input, ancestor: new Map(input.ancestor) })
          ).finally(r),
        25,
      ),
    );

    replenishments.add(p);
    void p.finally(() => replenishments.delete(p));
  };

  const inspectValidSlot = async (id: string, envId: EnvironmentId) => {
    const slotPath = slotPathOf(id);

    if (!(await S.pathExists(slotPath))) return null;
    const meta = activeMeta.get(id) ?? (await S.readJson(metaPathOf(id), decodeStandbyMeta));

    // Audit 4 H6: reject & trash standby slot with missing/corrupt metadata (never allow cross-env claim).
    if (!meta) {
      await removeSlot(id);

      return null;
    }

    activeMeta.set(id, meta);

    return meta.environmentId === envId ? { slotPath, meta } : null;
  };

  const awaitPendingReplenishments = async () => {
    while (replenishments.size || inFlight.size)
      await Promise.all([...replenishments, ...inFlight.values()]);
  };

  const runDelta = async (opts: {
    readonly workspaceRoot: string;
    readonly base: {
      readonly workspaceRoot?: string | undefined;
      readonly baseCommitSha?: string | undefined;
      readonly baseManifestRev?: number | undefined;
    };
    readonly targetCommitSha?: string | undefined;
    readonly workDir: string;
    readonly cloneFrom?: string | undefined;
    readonly ancestor: Map<string, LocalMirrorEntrySnapshot>;
    readonly onBeforeApply?: (() => void) | undefined;
    readonly cancelled?: () => boolean;
    readonly fetchDelta: (req: C.LocalMirrorWorktreeDeltaRequest) => Promise<Response | null>;
    readonly onFileBlobPatched?: ((sha256: string, bytes: Uint8Array) => Promise<void>) | undefined;
  }) => {
    // Audit 3 M9: include baseEntries whenever targetCommitSha is unset (live worktree) so
    // uncommitted/gitignored base state never leaks; committed targetCommitSha diffs use git diff.
    const req: Types.Mutable<C.LocalMirrorWorktreeDeltaRequest> = {
      workspaceRoot: opts.workspaceRoot,
      ...(opts.base.baseCommitSha === undefined || opts.targetCommitSha === undefined
        ? {
            baseEntries: [...opts.ancestor].flatMap(([relativePath, e]) =>
              e.kind === "file"
                ? [{ relativePath, sha256: e.sha256, executable: e.executable }]
                : [],
            ),
          }
        : undefined),
    };

    S.setIf(req, "baseWorkspaceRoot", opts.base.workspaceRoot);
    S.setIf(req, "baseCommitSha", opts.base.baseCommitSha);
    S.setIf(req, "baseManifestRev", opts.base.baseManifestRev);
    S.setIf(req, "targetCommitSha", opts.targetCommitSha);

    try {
      let clonedBytes = 0;
      const respPromise = opts.fetchDelta(req);
      opts.onBeforeApply?.();

      const resp = opts.cloneFrom
        ? (
            await Promise.all([
              cloneDirectoryTreeCoW(opts.cloneFrom, opts.workDir, platform, cloneFileFn).then(
                (c) => void (clonedBytes = c.estimatedBytes),
              ),
              respPromise,
            ])
          )[1]
        : await respPromise;

      if (opts.cancelled?.())
        return { ok: false as const, cancelled: true as const, reason: "cancelled" };

      const applied = await applyDeltaStream(
        opts.workDir,
        resp,
        opts.ancestor,
        platform,
        opts.onFileBlobPatched,
      );

      if (opts.cancelled?.() || !applied.ok)
        return {
          ok: false as const,
          cancelled: Boolean(opts.cancelled?.()),
          reason: applied.ok ? "cancelled" : applied.reason,
        };

      return { ok: true as const, meta: applied.meta, records: applied.records, clonedBytes };
    } catch (e) {
      return {
        ok: false as const,
        cancelled: Boolean(opts.cancelled?.() || (e instanceof Error && e.name === "AbortError")),
        reason: e instanceof Error ? e.message : "Worktree delta pipeline failed.",
      };
    }
  };

  const resolveSibling = async (fallback?: StandbySiblingSource) =>
    fallback && (await S.pathExists(fallback.localPath)) ? fallback : null;

  const stageDirName = (prefix: string) =>
    NodePath.join(metaDir, `.stage-${prefix}-${NodeCrypto.randomUUID()}`);

  const baseFrom = (meta: StandbyMeta | null, sib: StandbySiblingSource | null) =>
    meta ? { workspaceRoot: meta.sourceWorkspaceRoot, ...meta } : sib!;

  return {
    hasStandby: (id: string) => S.pathExists(slotPathOf(id)),
    warmStandby,
    scheduleReplenish,
    hydrateWorktree: async (input: {
      readonly projectId: string;
      readonly environmentId: EnvironmentId;
      readonly workspaceRoot: string;
      readonly targetLocalPath: string;
      readonly ancestor: Map<string, LocalMirrorEntrySnapshot>;
      readonly targetCommitSha?: string | undefined;
      readonly fallbackSibling?: StandbySiblingSource | undefined;
      readonly fetchDelta: (request: C.LocalMirrorWorktreeDeltaRequest) => Promise<Response | null>;
      readonly onFileBlobPatched?:
        | ((sha256: string, bytes: Uint8Array) => Promise<void>)
        | undefined;
    }) => {
      recordProjectActivity(input.projectId);
      const validSlot = await inspectValidSlot(input.projectId, input.environmentId);
      await S.mkdirp(metaDir);
      let claimed: { workDir: string; meta: StandbyMeta } | null = null;

      if (validSlot) {
        const workDir = stageDirName("wt");

        try {
          await NodeFSP.rename(validSlot.slotPath, workDir);
          activeMeta.delete(input.projectId);
          void S.rmQuiet(metaPathOf(input.projectId));
          claimed = { workDir, meta: validSlot.meta };
        } catch (e) {
          if (!(e instanceof Error) || errnoCode(e) !== "ENOENT") throw e;
        }
      }

      const sib = !claimed ? await resolveSibling(input.fallbackSibling) : null;

      if (!claimed && !sib)
        return {
          ok: false as const,
          reason: "No standby slot or sibling project mirror available.",
        };
      const workDir = claimed ? claimed.workDir : stageDirName("wt");
      const baseAnc = input.ancestor;
      baseAnc.clear();

      const populateAnc = () => {
        if (claimed) {
          const ents = claimed.meta.entries;

          for (const k in ents) if (Object.hasOwn(ents, k)) baseAnc.set(k, ents[k]!);
        } else for (const [k, v] of sib!.ancestor) baseAnc.set(k, v);
      };

      const needBaseEntries =
        baseFrom(claimed?.meta ?? null, sib).baseCommitSha === undefined ||
        input.targetCommitSha === undefined;

      if (needBaseEntries) populateAnc();

      const res = await runDelta({
        workspaceRoot: input.workspaceRoot,
        base: baseFrom(claimed?.meta ?? null, sib),
        targetCommitSha: input.targetCommitSha,
        workDir,
        cloneFrom: sib?.localPath,
        ancestor: baseAnc,
        onBeforeApply: needBaseEntries ? undefined : populateAnc,
        fetchDelta: input.fetchDelta,
        onFileBlobPatched: input.onFileBlobPatched,
      });

      if (!res.ok) {
        baseAnc.clear();
        await S.rmQuiet(workDir);

        return { ok: false as const, reason: res.reason };
      }

      try {
        await S.mkdirp(NodePath.dirname(input.targetLocalPath));
        await replaceAtomically(workDir, input.targetLocalPath);
      } catch (e) {
        baseAnc.clear();
        await S.rmQuiet(workDir);

        return {
          ok: false as const,
          reason: e instanceof Error ? e.message : "Failed to promote patched worktree.",
        };
      }

      scheduleReplenish({
        projectId: input.projectId,
        environmentId: input.environmentId,
        sourceWorkspaceRoot: input.workspaceRoot,
        sourceLocalPath: input.targetLocalPath,
        ancestor: input.ancestor,
        baseCommitSha: res.meta.targetCommitSha,
        baseManifestRev: res.meta.targetManifestRev,
      });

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
    prewarmWorktreeDelta: async (input: {
      readonly projectId: string;
      readonly environmentId: EnvironmentId;
      readonly workspaceRoot: string;
      readonly targetCommitSha?: string | undefined;
      readonly fallbackSibling?: StandbySiblingSource | undefined;
      readonly signal?: AbortSignal | undefined;
      readonly fetchDelta: (
        request: C.LocalMirrorWorktreeDeltaRequest,
        signal?: AbortSignal,
      ) => Promise<Response | null>;
    }): Promise<
      | { readonly status: "warmed"; readonly appliedDeltas: number }
      | { readonly status: "already-warm" | "skipped-no-standby" | "cancelled" }
      | { readonly status: "failed"; readonly reason: string }
    > => {
      const cancelled = () => disposed || input.signal?.aborted === true;

      if (cancelled()) return { status: "cancelled" };
      const validSlot = await inspectValidSlot(input.projectId, input.environmentId);

      if (
        validSlot &&
        validSlot.meta.sourceWorkspaceRoot === input.workspaceRoot &&
        (input.targetCommitSha === undefined ||
          validSlot.meta.baseCommitSha === input.targetCommitSha)
      )
        return { status: "already-warm" };
      const sib = !validSlot ? await resolveSibling(input.fallbackSibling) : null;

      if (!validSlot && !sib) return { status: "skipped-no-standby" };
      const baseAnc = new Map(validSlot ? Object.entries(validSlot.meta.entries) : sib!.ancestor);
      const cowUsed = await detectCow();

      if (
        cancelled() ||
        (!cowUsed && !withinNonCowBudget(input.projectId, S.estimateAncestorBytes(baseAnc)))
      )
        return { status: cancelled() ? "cancelled" : "skipped-no-standby" };
      await enforceCap(input.projectId);
      await S.mkdirp(standbyMetaDir);
      const staging = stageDirName("prewarm-standby");

      const res = await runDelta({
        workspaceRoot: input.workspaceRoot,
        base: baseFrom(validSlot?.meta ?? null, sib),
        targetCommitSha: input.targetCommitSha,
        workDir: staging,
        cloneFrom: validSlot ? validSlot.slotPath : sib!.localPath,
        ancestor: baseAnc,
        cancelled,
        fetchDelta: (r) => input.fetchDelta(r, input.signal),
      });

      if (!res.ok) {
        await S.rmQuiet(staging);

        return res.cancelled ? { status: "cancelled" } : { status: "failed", reason: res.reason };
      }

      try {
        await replaceAtomically(staging, slotPathOf(input.projectId));
        await saveMeta(
          {
            projectId: input.projectId,
            environmentId: input.environmentId,
            sourceWorkspaceRoot: input.workspaceRoot,
            cowUsed,
            estimatedBytes: Math.max(res.clonedBytes, S.estimateAncestorBytes(baseAnc)),
            createdAtMs: nowFn(),
            entries: Object.fromEntries(baseAnc),
          },
          res.meta.targetCommitSha ?? input.targetCommitSha,
          res.meta.targetManifestRev,
        );
        recordProjectActivity(input.projectId);

        return { status: "warmed", appliedDeltas: res.records.length };
      } catch (e) {
        await S.rmQuiet(staging);

        return {
          status: "failed",
          reason: e instanceof Error ? e.message : "Failed to promote pre-warmed standby.",
        };
      }
    },
    recordProjectActivity,
    awaitPendingReplenishments,
    dispose: async () => {
      disposed = true;
      await awaitPendingReplenishments().catch(() => undefined);
    },
  };
}
