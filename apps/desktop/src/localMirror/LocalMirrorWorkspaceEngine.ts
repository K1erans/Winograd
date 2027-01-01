// oxlint-disable effecttsgo/global-date, effecttsgo/node-builtin-import -- Runs inside the Electron UtilityProcess sync engine outside Effect runtime.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Ipc from "@t3tools/contracts/ipc";
import * as C from "@t3tools/contracts/localMirror";
import { compressZstdWithDictionary } from "@t3tools/shared/localMirrorDictDelta";
import * as Filter from "@t3tools/shared/localMirrorFilter";
import * as FsT from "@t3tools/shared/localMirrorFsTranslation";
import * as Native from "@t3tools/shared/localMirrorNativeHelper";
import { errnoCode, isIgnoredLocalMirrorFileName } from "@t3tools/shared/localMirrorPath";
import * as Rec from "@t3tools/shared/localMirrorReconcile";
import * as Safety from "@t3tools/shared/localMirrorSafety";
import * as Watch from "@t3tools/shared/localMirrorWatcher";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Types from "effect/Types";
import type { LocalMirrorDiagnostics } from "./LocalMirrorDiagnostics.ts";
import { createLocalMirrorPackHydrator } from "./LocalMirrorPackHydrator.ts";
import * as S from "./localMirrorShared.ts";
import * as SB from "./LocalMirrorStandbyPool.ts";

const { join, dirname } = NodePath;
const { canonicalizeLocalMirrorPath: canon, validatePortableSymlinkTarget: valLink } = FsT;

const { isExcludedLocalMirrorPath: isExcl, normalizeLocalMirrorFilterOverrides: normFilter } =
  Filter;

const { q, resolveWorkspaceMirrorKey: KEY, fail, assignDefined } = S;
const NO_ACCESS = "No authenticated connection available.";
const JSON_HDR = { "Content-Type": "application/json" };
const IF_NONE = C.LOCAL_MIRROR_IF_MATCH_NONE;
const decodeManifest = Schema.decodeUnknownOption(C.LocalMirrorManifestResponseSchema);
const isRemoteDel = (k: string) => k.startsWith("delete-remote-");
const isRemoteMut = (k: string) => k.includes("-remote") || k.startsWith("push-");
const opt = <T>(v?: T): T | undefined => v;
const nul = <T>(): T | null => null;
const initState = (): Ipc.DesktopLocalMirrorFileSyncState => "syncing";

const SYMLINKS_NOTICE =
  "Symlinks were skipped because this filesystem does not permit unprivileged symlink creation (enable Windows Developer Mode to sync symlinks).";

const defer = <T>(f: () => Promise<T>) =>
  new Promise<void>((r) => setImmediate(r)).then(() => q(f()));

const byRel = <T extends { readonly relativePath: string }>(m: Map<string, T>) =>
  m.size ? [...m.values()].sort((a, b) => a.relativePath.localeCompare(b.relativePath)) : undefined;

const decodeConflictMeta = S.decJson(
  Schema.Struct({
    relativePath: Schema.String,
    reason: Ipc.DesktopLocalMirrorWorkspaceConflictReason,
    ancestor: Schema.NullOr(S.LocalMirrorEntrySchema),
    remote: Schema.NullOr(S.LocalMirrorEntrySchema),
    collidingPaths: Schema.optionalKey(Schema.Array(Schema.String)),
    detectedAtMs: Schema.optional(Schema.Number),
  }),
);

export type LocalMirrorWorkspaceEngineOptions = S.MirrorEngineBaseOptions & {
  readonly watcher?: Watch.WorkspaceWatcher | undefined;
  readonly treeScanner?: Watch.TreeScanner | undefined;
  readonly onMirrorStateChange?:
    | ((m: readonly Ipc.DesktopLocalMirrorWorkspaceStatus[]) => void)
    | undefined;
  readonly onOpenProgress?: ((p: Ipc.DesktopLocalMirrorOpenProgress) => void) | undefined;
  readonly diagnostics?: LocalMirrorDiagnostics | undefined;
  readonly wsReconnectBaseDelayMs?: number | undefined;
  readonly standbyPool?: ReturnType<typeof SB.createLocalMirrorStandbyPool> | undefined;
};

type Snap = Rec.LocalMirrorEntrySnapshot;

type LocalFile = NonNullable<Awaited<ReturnType<typeof S.readLocalFile>>>;

type WsRef = { readonly environmentId: EnvironmentId; readonly workspaceRoot: string };

type ChildOk = { readonly ok: true; readonly rel: string; readonly abs: string };

type RemoteOk = {
  readonly ok: true;
  readonly bytes: Uint8Array;
  readonly sha256: string;
  readonly executable: boolean;
  readonly mtimeMs: number;
};

const toSnap = (r: RemoteOk): Rec.LocalMirrorFileSnapshot => ({
  kind: "file",
  sha256: r.sha256,
  executable: r.executable,
  sizeBytes: r.bytes.byteLength,
  mtimeMs: r.mtimeMs,
});

const mkMirror = (
  p: ReturnType<typeof S.resolveWorkspaceMirrorCachePaths>,
  i: Ipc.DesktopLocalMirrorOpenWorkspaceInput,
  anc: Map<string, Snap>,
  readOnly: boolean,
) => ({
  key: p.mirrorKey,
  dir: p.localPath,
  db: p.ancestorDbPath,
  blobs: p.ancestorBlobsDirPath,
  confDir: p.conflictDirPath,
  stage: p.stagingDirPath,
  watchId: `m-${p.mirrorKey.slice(0, 12)}`,
  environmentId: i.environmentId,
  root: i.workspaceRoot,
  projectId: opt(i.projectId),
  commitSha: opt(i.baseCommitSha),
  manifestRev: opt<number>(),
  anc,
  cf: new Map<string, Ipc.DesktopLocalMirrorWorkspaceConflict>(),
  sl: new Map<string, C.LocalMirrorSkippedSymlink>(),
  lg: new Map<string, C.LocalMirrorSkippedLargeFile>(),
  notices: new Set<string>(),
  watchers: new Map<string, Watch.WorkspaceWatchHandle>(),
  statCache: new Map<string, Watch.TreeScanStatCacheEntry>(),
  sched: opt<Watch.WorkspaceSafetyScanScheduler>(),
  totalFiles: opt<number>(),
  paused: false,
  stopped: false,
  filter: i.filterOverrides
    ? normFilter(i.filterOverrides)
    : C.DEFAULT_LOCAL_MIRROR_FILTER_OVERRIDES,
  explicitFilter: i.filterOverrides !== undefined,
  readOnly,
  pendingLocalChanges: 0,
  breaker: nul<Ipc.DesktopLocalMirrorCircuitBreaker>(),
  breakerDel: nul<ReadonlySet<string>>(),
  state: initState(),
  lastError: opt<string>(),
  queue: Promise.resolve(),
  syncQueued: false,
  pendingPaths: new Set<string>(),
  fullScan: false,
  bgHydrating: false,
});

type Mirror = ReturnType<typeof mkMirror>;

const isClean = (m: Mirror) => !m.stopped && !m.pendingLocalChanges && !m.cf.size && !m.breaker;

const setClean = (m: Mirror) =>
  void (!m.cf.size && !m.breaker && ([m.state, m.lastError] = ["synced", undefined]));

const clearBr = (m: Mirror, s: Ipc.DesktopLocalMirrorFileSyncState) =>
  void ([m.breaker, m.breakerDel, m.state, m.lastError] = [null, null, s, undefined]);

const applyFilter = (m: Mirror, f?: C.LocalMirrorFilterOverrides) =>
  void (f && !m.explicitFilter && (m.filter = normFilter(f)));

const chOf = (m: Mirror, rel: string) => {
  const c = S.resolveWorkspaceMirrorChildPath(m.dir, rel);

  return c.ok ? ({ ok: true, rel: c.normalizedRelativePath, abs: c.localPath } as const) : c;
};

const chOk = (m: Mirror, rel: string): ChildOk | null => {
  const c = chOf(m, rel);

  return c.ok ? c : null;
};

const toStatus = (m: Mirror): Ipc.DesktopLocalMirrorWorkspaceStatus =>
  assignDefined<Types.Mutable<Ipc.DesktopLocalMirrorWorkspaceStatus>>(
    {
      environmentId: m.environmentId,
      workspaceRoot: m.root,
      localPath: m.dir,
      state: m.state,
      syncedFiles: [...m.anc.values()].filter((e) => e.kind === "file").length,
      skippedLargeFiles: m.lg.size,
      conflicts: [...m.cf.values()],
      readOnly: m.readOnly,
    },
    {
      skippedLargeFileEntries: byRel(m.lg),
      skippedSymlinks: byRel(m.sl),
      notices: m.notices.size ? [...m.notices] : undefined,
      pendingLocalChanges: m.pendingLocalChanges || undefined,
      circuitBreaker: m.breaker ?? undefined,
      lastError: m.lastError,
    },
  );

export function createLocalMirrorWorkspaceEngine(options: LocalMirrorWorkspaceEngineOptions) {
  const [rt, diag] = [S.createMirrorRuntime(options), options.diagnostics];
  const ownedWatcher = options.watcher ? null : Native.createNativeOrFallbackWorkspaceWatcher();
  const watcher = ownedWatcher ?? options.watcher!;
  const ownedScanner = options.treeScanner ? null : Native.createNativeOrFallbackTreeScanner();
  const treeScanner = ownedScanner ?? options.treeScanner!;
  const mirrors = new Map<string, Mirror>();
  let [disposed, cacheDirsEnsured] = [false, false];

  const isLive = (m: Mirror) => !disposed && !m.stopped && mirrors.has(m.key);
  const getM = (i: WsRef) => mirrors.get(KEY(i.environmentId, i.workspaceRoot));
  const listMirrors = () => [...mirrors.values()].map(toStatus);
  const emit = () => options.onMirrorStateChange?.(listMirrors());

  const runQueued = async <T>(m: Mirror, fb: T, fn: () => Promise<T>) => {
    let out = fb;

    return (await rt.enqueue(m, async () => void (out = await fn())), out);
  };

  const readFile = async (p: string, anc: Snap | null | undefined) =>
    S.readLocalFile(
      p,
      (await rt.ensureCaps()).supportsExecBit,
      anc?.kind === "file" ? anc.executable : false,
    ).catch(() => null);

  const planTrees = (
    m: Mirror,
    local: ReadonlyMap<string, Snap>,
    remote: ReadonlyMap<string, Snap>,
  ) =>
    Rec.reconcileWorkspaceTrees({
      ancestor: m.anc,
      local,
      remote,
      heldPaths: new Set(m.cf.keys()),
    });

  const planOne = async (c: ChildOk, anc: Snap | null, remote: Snap | null) =>
    Rec.reconcileThreeWayEntry({
      ancestor: anc,
      local: (await readFile(c.abs, anc))?.snapshot ?? null,
      remote,
    });

  const cacheBlob = async (m: Mirror, sha: string, bytes: Uint8Array) => {
    if (bytes.byteLength > 1024 * 1024) return;
    await S.mkdirp(m.blobs);
    const dst = join(m.blobs, sha);
    void (!(await S.pathExists(dst)) && (await q(rt.writeAtom(m.stage, dst, bytes))));
  };

  const persistDb = (m: Mirror) =>
    m.stopped
      ? Promise.resolve(undefined)
      : rt.writeJson(m.db, m.stage, {
          version: 1,
          environmentId: m.environmentId,
          workspaceRoot: m.root,
          entries: Object.fromEntries(m.anc),
        });

  const writeLocal = async (m: Mirror, c: ChildOk, r: RemoteOk, cache = false) => {
    const w = await rt.writeAtom(
      m.stage,
      c.abs,
      r.bytes,
      r.executable,
      (await rt.ensureCaps()).supportsExecBit,
      m.dir,
    );

    void (
      m.anc.set(c.rel, { ...toSnap(r), mtimeMs: w.mtimeMs }),
      cache && (await cacheBlob(m, r.sha256, r.bytes))
    );
  };

  const skipLink = (m: Mirror, rel: string, reason: C.LocalMirrorSkippedSymlinkReason) => {
    const k = canon(rel);

    return (
      m.sl.set(k, { relativePath: k, reason }),
      void (reason === "symlinks_unsupported" && m.notices.add(SYMLINKS_NOTICE)),
      false as const
    );
  };

  const authedFetch: S.RawFetchFn = async (envId, method, path, i) => {
    const r = await rt.conn.authedFetch(envId, method, path, i);

    return (bridge.syncRO(envId), r.ok ? r.response : null);
  };

  const postJson = (
    e: EnvironmentId,
    path: string,
    body: C.LocalMirrorOpsRequest | C.LocalMirrorWorktreeDeltaRequest,
  ) => authedFetch(e, "POST", path, { headers: JSON_HDR, body: JSON.stringify(body) });

  const delRemote = (m: Mirror, rel: string, ifMatch: string) =>
    authedFetch(m.environmentId, "DELETE", S.buildFileApiPath(m.root, rel), {
      headers: { "If-Match": ifMatch },
    });

  const fetchFile = async (m: Mirror, rel: string) =>
    S.fetchRemoteFileBytes(
      await authedFetch(m.environmentId, "GET", S.buildFileApiPath(m.root, rel)),
      rel,
    );

  const loadManifest = async (m: Mirror, summaryOnly?: boolean) => {
    const body = assignDefined<Types.Mutable<C.LocalMirrorManifestRequest>>(
      { workspaceRoot: m.root },
      {
        summaryOnly: summaryOnly || undefined,
        filterOverrides: m.explicitFilter ? m.filter : undefined,
      },
    );

    const res = await rt.conn.authedFetch(m.environmentId, "POST", C.LOCAL_MIRROR_MANIFEST_ROUTE, {
      headers: JSON_HDR,
      body: JSON.stringify(body),
    });

    bridge.syncRO(m.environmentId);

    if (!res.ok)
      return {
        ok: false as const,
        disconnected: res.reason === "offline" || res.reason === "network-error",
        status: 0,
        message: res.message,
      };
    const r = res.response;
    const dec = r.ok ? decodeManifest(await r.json().catch(() => null)) : Option.none();
    const sh = Number(r.headers.get("x-t3-local-mirror-wave1-shards") ?? "");

    const warmShards =
      r.headers.get(C.LOCAL_MIRROR_PACK_CACHE_HEADER) === "warm" &&
      Number.isInteger(sh) &&
      sh >= 1 &&
      sh <= 16
        ? sh
        : undefined;

    return Option.isSome(dec)
      ? { ok: true as const, manifest: dec.value, readOnly: res.readOnly, warmShards }
      : {
          ok: false as const,
          disconnected: false,
          status: r.status,
          message: r.ok ? "Invalid manifest response." : `Manifest failed (HTTP ${r.status}).`,
        };
  };

  const scanLocal = async (m: Mirror) => {
    const exec = (await rt.ensureCaps()).supportsExecBit;
    const [tree, failedPrefixes] = [new Map<string, Snap>(), new Set<string>()];
    const [rawPaths, skippedSymlinks]: [string[], C.LocalMirrorSkippedSymlink[]] = [[], []];
    let incomplete = false;

    const markIo = (p: string, e: Error | null) =>
      void ((!e || errnoCode(e) !== "ENOENT") && ((incomplete = true), failedPrefixes.add(p)));

    const scan = await treeScanner
      .scanTree(m.dir, {
        maxFileBytes: Number.MAX_SAFE_INTEGER,
        computeSha256: true,
        statCache: m.statCache,
        ...(m.filter.includeGlobs.length && { ignoreDirs: [] as const }),
      })
      .catch((e) => (markIo("", e instanceof Error ? e : null), null));

    if (scan) {
      const seen = new Set<string>();

      for (const e of [...scan.entries].sort((a, b) =>
        a.relativePath.localeCompare(b.relativePath),
      )) {
        const raw = e.relativePath.replace(/\\/g, "/");
        const rel = canon(raw);

        if (isExcl(rel, m.filter)) continue;
        rawPaths.push(raw);

        if (tree.has(rel)) continue;
        else if (e.kind === "symlink") {
          if (e.symlinkTarget !== undefined) {
            const v = valLink({ linkRelativePath: rel, rawTarget: e.symlinkTarget });
            void (!v.ok
              ? skippedSymlinks.push({ relativePath: rel, reason: v.reason })
              : tree.set(rel, { kind: "symlink", target: v.portableTarget, mtimeMs: e.mtimeMs }));
          }

          continue;
        }

        const anc = m.anc.get(rel);
        const ancExec = anc?.kind === "file" ? anc.executable : false;

        const loaded =
          e.sha256 !== undefined
            ? {
                sha256: e.sha256,
                sizeBytes: e.sizeBytes,
                mtimeMs: e.mtimeMs,
                executable: exec ? e.executable : ancExec,
              }
            : await S.readLocalFile(join(m.dir, ...raw.split("/")), exec, ancExec).then(
                (r) => r?.snapshot ?? null,
                (err) => (markIo(rel, err instanceof Error ? err : null), null),
              );

        if (!loaded) continue;
        void (
          tree.set(rel, { kind: "file", ...loaded }),
          seen.add(raw),
          m.statCache.set(raw, {
            sizeBytes: loaded.sizeBytes,
            mtimeMs: loaded.mtimeMs,
            ino: e.ino,
            sha256: loaded.sha256,
          })
        );
      }

      [...m.statCache.keys()].forEach((k) => void (!seen.has(k) && m.statCache.delete(k)));
    }

    for (const d of (await S.walkCleanTree(m.dir, m.filter, { onIoError: markIo, rawPaths })).dirs)
      if (!tree.has(d.rel)) {
        const st = await NodeFSP.lstat(d.abs).catch(
          (e) => (markIo(d.rel, e instanceof Error ? e : null), null),
        );

        void (st?.isDirectory() && tree.set(d.rel, { kind: "dir", mtimeMs: st.mtimeMs }));
      }

    return {
      tree,
      nfcCollisions: FsT.detectNfcCollisions(rawPaths),
      skippedSymlinks,
      incomplete,
      failedPrefixes,
    };
  };

  const scanAndPlan = async (m: Mirror, remote: ReadonlyMap<string, Snap>) => {
    const s = await scanLocal(m);
    s.skippedSymlinks.forEach((l) => skipLink(m, l.relativePath, l.reason));

    for (const c of s.nfcCollisions)
      await hold(m, c.canonicalPath, "nfc-collision", null, undefined, c.collidingDiskPaths);
    const raw = planTrees(m, s.tree, remote);

    const bad = (p: string) =>
      s.failedPrefixes.has("") ||
      [...s.failedPrefixes].some((f) => p === f || p.startsWith(`${f}/`));

    const ops = !s.incomplete
      ? raw
      : raw.filter((op) => !(isRemoteDel(op.kind) && "relativePath" in op && bad(op.relativePath)));

    const trigger =
      s.incomplete && s.failedPrefixes.has("")
        ? null
        : Safety.evaluateMassDeletionCircuitBreaker({
            ancestor: m.anc,
            local: s.tree,
            remote,
            ops,
          });

    return { tree: s.tree, ops, trigger };
  };

  const countPending = async (m: Mirror) =>
    planTrees(m, (await scanLocal(m)).tree, m.anc).filter((o) => isRemoteMut(o.kind)).length;

  const markOff = (m: Mirror) =>
    rt.enqueue(
      m,
      async () =>
        void ((m.state = "disconnected"), (m.pendingLocalChanges = await countPending(m)), emit()),
    );

  const packHydrator = createLocalMirrorPackHydrator({
    authedFetch,
    platform: rt.platform,
    nowMs: rt.now,
    onOpenProgress: options.onOpenProgress,
    diagnostics: diag,
  });

  const ownsStandby = !options.standbyPool;

  const standbyPool =
    options.standbyPool ??
    SB.createLocalMirrorStandbyPool({
      cacheRoot: options.cacheRoot,
      platform: rt.platform,
      nowFn: rt.now,
    });

  const findCleanSibling = (envId: EnvironmentId, projectId: string, excludeKey?: string) => {
    let best: SB.StandbySiblingSource | undefined;

    for (const m of mirrors.values())
      if (
        m.environmentId === envId &&
        m.projectId === projectId &&
        m.key !== excludeKey &&
        m.state === "synced" &&
        isClean(m) &&
        (!best || m.anc.size > best.ancestor.size)
      )
        best = {
          workspaceRoot: m.root,
          localPath: m.dir,
          ancestor: m.anc,
          baseCommitSha: m.commitSha,
          baseManifestRev: m.manifestRev,
        };

    return best;
  };

  const uploadFile = async (
    m: Mirror,
    rel: string,
    expSha: string,
    loaded: LocalFile,
    allowDict = true,
  ) => {
    const [path, { bytes, snapshot }] = [S.buildFileApiPath(m.root, rel), loaded];

    const hdr = {
      "If-Match": expSha,
      [C.LOCAL_MIRROR_EXECUTABLE_HEADER]: snapshot.executable ? "1" : "0",
      "Content-Type": "application/octet-stream",
    };

    const put = (headers: Record<string, string>, body: Uint8Array) =>
      authedFetch(m.environmentId, "PUT", path, { headers, body });

    if (allowDict && expSha !== IF_NONE && bytes.byteLength >= 128) {
      const dict = await S.readOptionalBytes(join(m.blobs, expSha));

      const comp = dict?.byteLength
        ? await compressZstdWithDictionary(bytes, dict).catch(() => null)
        : null;

      if (comp && comp.byteLength < bytes.byteLength) {
        const r = await put(
          { ...hdr, [C.LOCAL_MIRROR_DELTA_ENCODING_HEADER]: C.LOCAL_MIRROR_ZSTD_DICT_ENCODING },
          comp,
        );

        if (!r || r.status !== 415) return r;
      }
    }

    return put(hdr, bytes);
  };

  const clearConflict = async (m: Mirror, rel: string) => {
    const c = m.cf.get(rel);
    void (c && (m.cf.delete(rel), await S.rmQuiet(c.conflictDirPath)));
  };

  const hold = async (
    m: Mirror,
    rel: string,
    reason: Rec.ThreeWayConflictReason,
    rem: Snap | null = null,
    remBytes?: Uint8Array,
    cols?: readonly string[],
  ) => {
    const c = chOk(m, rel);

    if (!c) return;
    const dir = join(m.confDir, S.sha256Hex(c.rel).slice(0, 16));
    await S.mkdirp(dir);
    const blob = join(dir, "remote.blob");
    // Audit 3 M3: always rewrite or unlink remote.blob so stale blobs from prior holds never remain.
    await (remBytes ? rt.writeAtom(m.stage, blob, remBytes) : q(NodeFSP.unlink(blob)));
    const anc = m.anc.get(c.rel) ?? null;

    if (anc?.kind === "file") {
      const cached = await S.readOptionalBytes(join(m.blobs, anc.sha256));
      void (cached && (await rt.writeAtom(m.stage, join(dir, "ancestor.blob"), cached)));
    }

    const base = { relativePath: c.rel, reason, detectedAtMs: Date.now() };
    await rt.writeJson(join(dir, "conflict.json"), m.stage, {
      ...base,
      ancestor: anc,
      remote: rem,
      ...(cols ? { collidingPaths: cols } : undefined),
    });
    m.cf.set(
      c.rel,
      assignDefined<Types.Mutable<Ipc.DesktopLocalMirrorWorkspaceConflict>>(
        { ...base, localPath: c.abs, conflictDirPath: dir },
        { collidingPaths: cols ? [...cols] : undefined },
      ),
    );
    void (
      (m.state = "conflict"),
      diag?.record({ kind: "conflict-held", reason, conflictCount: m.cf.size }),
      emit()
    );
  };

  const fetchAndHold = async (
    m: Mirror,
    rel: string,
    reason: Rec.ThreeWayConflictReason,
    missing?: Rec.ThreeWayConflictReason,
  ) => {
    const f = await fetchFile(m, rel);
    await hold(
      m,
      rel,
      !f.ok && f.code === "not-found" && missing ? missing : reason,
      f.ok ? toSnap(f) : null,
      f.ok ? f.bytes : undefined,
    );
  };

  const applySkipLg = (
    m: Mirror,
    list: readonly C.LocalMirrorSkippedLargeFile[],
    keep?: Map<string, Snap>,
  ) => {
    m.lg.clear();

    for (const s of list) {
      const k = canon(s.relativePath);
      const anc = m.anc.get(k);

      if (keep && anc?.kind === "file") keep.set(k, anc);
      else if (!m.anc.has(k)) m.lg.set(k, { ...s, relativePath: k });
    }
  };

  const checkCaseCol = async (m: Mirror, rel: string, rem: Snap, bytes?: Uint8Array) => {
    const col = (await rt.ensureCaps()).caseSensitive
      ? null
      : (FsT.findCaseCollidingSibling(rel, m.anc.keys()) ??
        (await FsT.findDiskCaseCollidingSibling(m.dir, rel)));

    return (
      col !== null && (await hold(m, rel, "case-conflict", rem, bytes, [col, rel].sort()), true)
    );
  };

  // Audit 3 H1: re-verify local disk state immediately before destructive/overwriting local mutation.
  const verifyLocal = async (abs: string, expected: Snap | null) => {
    try {
      const st = await NodeFSP.lstat(abs).catch((e) =>
        e instanceof Error && errnoCode(e) === "ENOENT" ? null : Promise.reject(e),
      );

      const cur: Snap | null = !st
        ? null
        : st.isDirectory()
          ? { kind: "dir", mtimeMs: st.mtimeMs }
          : st.isSymbolicLink()
            ? { kind: "symlink", target: await NodeFSP.readlink(abs), mtimeMs: st.mtimeMs }
            : st.isFile()
              ? ((await readFile(abs, expected))?.snapshot ?? null)
              : null;

      return Rec.localMirrorEntriesEqual(cur, expected);
    } catch {
      return false;
    }
  };

  const safeDelLocal = async (m: Mirror, c: ChildOk, isDir: boolean) => {
    try {
      await S.assertSafeLocalChildPath(m.dir, c.abs);

      if (await S.removeEntryIfPresent(c.abs, isDir)) return (m.anc.delete(c.rel), true);
    } catch {}

    return false;
  };

  const delVerified = async (m: Mirror, c: ChildOk, anc: Snap | null) =>
    (await verifyLocal(c.abs, anc))
      ? safeDelLocal(m, c, false)
      : (await hold(m, c.rel, "modify-delete-local"), false);

  const pullVerified = async (
    m: Mirror,
    c: ChildOk,
    anc: Snap | null,
    f: RemoteOk,
    rem: Snap = toSnap(f),
  ) =>
    (await checkCaseCol(m, c.rel, rem, f.bytes))
      ? false
      : !(await verifyLocal(c.abs, anc))
        ? (await hold(m, c.rel, "divergent-edit", toSnap(f), f.bytes), false)
        : writeLocal(m, c, f).then(
            () => true,
            () => false,
          );

  const ensureLocalDir = async (m: Mirror, rel: string) => {
    const c = chOk(m, rel);

    if (!c || (await checkCaseCol(m, c.rel, { kind: "dir", mtimeMs: Date.now() }))) return false;

    try {
      await S.assertSafeLocalChildPath(m.dir, c.abs);
      await S.mkdirp(c.abs);

      return (
        m.anc.set(c.rel, { kind: "dir", mtimeMs: Date.now() }), attachWatcher(m, c.abs), true
      );
    } catch {
      return false;
    }
  };

  const applySymlink = async (m: Mirror, rel: string, rawTarget: string) => {
    const c = !isExcl(rel, m.filter) ? chOk(m, rel) : null;

    if (!c) return false;
    const v = valLink({ linkRelativePath: c.rel, rawTarget });

    if (!v.ok) return skipLink(m, c.rel, v.reason);
    else if (
      await checkCaseCol(m, c.rel, {
        kind: "symlink",
        target: v.portableTarget,
        mtimeMs: Date.now(),
      })
    )
      return false;
    else if (!(await rt.ensureCaps()).supportsSymlinks)
      return skipLink(m, c.rel, "symlinks_unsupported");

    try {
      await S.assertSafeLocalChildPath(m.dir, c.abs);
      await S.mkdirp(dirname(c.abs));

      if (!(await S.assertSafeIncomingSymlinkTarget(m.dir, c.abs, v.portableTarget)))
        return skipLink(m, c.rel, "escapes_root");
    } catch {
      return skipLink(m, c.rel, "escapes_root");
    }

    const stage = join(dirname(c.abs), `.wino-stage-${NodeCrypto.randomUUID()}`);

    try {
      await NodeFSP.symlink(v.portableTarget, stage);
      await FsT.renameWithRetry(stage, c.abs, { ...options.renameOptions, platform: rt.platform });
    } catch (e) {
      await q(NodeFSP.unlink(stage));

      if (e instanceof Error && FsT.isSymlinkUnsupportedError(e))
        return skipLink(m, c.rel, "symlinks_unsupported");
      throw e;
    }

    return (
      m.sl.delete(c.rel),
      m.anc.set(c.rel, {
        kind: "symlink",
        target: v.portableTarget,
        mtimeMs: (await NodeFSP.lstat(c.abs)).mtimeMs,
      }),
      true
    );
  };

  const closeWatchers = async (m: Mirror) => {
    for (const h of m.watchers.values()) await q(Promise.resolve(h.close()));
    m.watchers.clear();
  };

  const triggerOverflow = (
    m: Mirror,
    reason: "backpressure" | "watcher_overflow" | "watcher_error",
    fallback: () => void,
  ) =>
    void (
      diag?.recordWatcherOverflow(reason),
      m.sched ? rt.track(m.sched.triggerReconcile("overflow")) : fallback()
    );

  const attachWatcher = (m: Mirror, dir: string) => {
    if (m.stopped || m.watchers.has(dir)) return;

    const schedLocal = (rel?: string) => {
      if (rel && !m.fullScan && m.pendingPaths.size < 32 && /^[\x00-\x7f]+$/.test(rel))
        m.pendingPaths.add(rel);
      else m.fullScan = true;
      void (!m.syncQueued && ((m.syncQueued = true), rt.enqueue(m, () => syncLocalToRemote(m))));
    };

    m.watchers.set(
      dir,
      watcher.watchDirectory(dir, (ev: Watch.WorkspaceWatchEvent) => {
        if (!isLive(m) || m.bgHydrating) return;
        else if (ev.kind !== "change") return triggerOverflow(m, ev.reason, schedLocal);
        else if (isIgnoredLocalMirrorFileName(ev.fileName)) return;
        const rel = canon(NodePath.relative(m.dir, join(dir, ev.fileName)));
        void (
          rel &&
          rel !== ".." &&
          !rel.startsWith("../") &&
          !isExcl(rel, m.filter) &&
          (m.sched?.markActivity(), schedLocal(rel))
        );
      }),
    );
  };

  const syncWatchers = async (m: Mirror) => {
    if (!isLive(m)) return;
    attachWatcher(m, m.dir);
    const active = new Set([m.dir]);
    (await S.walkCleanTree(m.dir, m.filter)).dirs.forEach(
      (d) => void (active.add(d.abs), attachWatcher(m, d.abs)),
    );

    for (const [d, h] of m.watchers)
      if (!active.has(d)) void (m.watchers.delete(d), await q(Promise.resolve(h.close())));
  };

  const commitMirror = async (m: Mirror, watch = false) =>
    void (await persistDb(m), watch && (await syncWatchers(m)), emit());

  const haltOnBreaker = (m: Mirror, t: Safety.LocalMirrorCircuitBreakerTrigger) => {
    m.breaker = {
      ...t,
      sampleDeletedPaths: t.deletedPaths.slice(0, 10),
      triggeredAtMs: Date.now(),
    };
    [m.breakerDel, m.state] = [new Set(t.deletedPaths), "halted"];
    const who = t.direction === "local-to-remote" ? "Local Mirror root" : "Remote workspace";
    m.lastError =
      t.kind === "root-emptied"
        ? `Sync halted: ${who} became empty (0 of ${t.ancestorFileCount} files).`
        : `Sync paused: ${t.deletedFileCount} of ${t.ancestorFileCount} files (${Math.round(t.ratio * 100)}%) deleted.`;
    emit();
  };

  const commitPush = async (m: Mirror, rel: string, loaded: LocalFile) => (
    m.anc.set(rel, loaded.snapshot),
    await cacheBlob(m, loaded.snapshot.sha256, loaded.bytes),
    "mutated" as const
  );

  const execRemoteOp = async (m: Mirror, op: Rec.WorkspaceReconcileOp, isLocal: boolean) => {
    const checkErr = async (r: Response | null) =>
      !r
        ? ("disconnected" as const)
        : (await rt.conn.checkScopeNarrowed(m.environmentId, r))
          ? (bridge.syncRO(m.environmentId), "read-only" as const)
          : null;

    if ("relativePath" in op && m.cf.has(op.relativePath)) return "ok" as const;
    else if (op.kind === "push-file") {
      const c = chOk(m, op.relativePath);
      const loaded = c ? await readFile(c.abs, op.local) : null;

      if (!c || !loaded) return "ok" as const;
      const put = await uploadFile(m, c.rel, op.expectedSha256, loaded);

      if (put?.ok) return commitPush(m, c.rel, loaded);
      const err = await checkErr(put);

      if (err) return err;
      else if (put?.status === 409) {
        if (isLocal) return "needs-reconcile" as const;
        const f = await fetchFile(m, c.rel);

        if (
          f.ok &&
          f.sha256 === loaded.snapshot.sha256 &&
          f.executable === loaded.snapshot.executable
        )
          return commitPush(m, c.rel, loaded);
        await hold(
          m,
          c.rel,
          !f.ok && f.code === "not-found" ? "modify-delete-local" : "divergent-edit",
          f.ok ? toSnap(f) : null,
          f.ok ? f.bytes : undefined,
        );
      }

      return "ok" as const;
    } else if (op.kind === "delete-remote-file" || op.kind === "delete-remote-symlink") {
      const del = await delRemote(
        m,
        op.relativePath,
        op.kind === "delete-remote-file" ? op.expectedSha256 : IF_NONE,
      );

      if (del && (del.ok || del.status === 404))
        return (m.anc.delete(op.relativePath), "mutated" as const);
      const err = await checkErr(del);

      if (err) return err;
      // Audit 3 M3: fetch remote bytes + metadata on DELETE 409 so conflict diff has accurate remote state.
      else if (op.kind === "delete-remote-file" && del?.status === 409)
        return isLocal
          ? ("needs-reconcile" as const)
          : (await fetchAndHold(m, op.relativePath, "modify-delete-remote"), "ok" as const);

      return "ok" as const;
    } else if (
      op.kind === "rename-remote" &&
      (m.cf.has(op.fromRelativePath) || m.cf.has(op.toRelativePath))
    )
      return "ok" as const;

    let body: C.LocalMirrorOpsRequest;

    if (op.kind === "create-remote-dir")
      body = { op: "mkdir", workspaceRoot: m.root, relativePath: op.relativePath };
    else if (op.kind === "delete-remote-dir")
      body = { op: "rmdir", workspaceRoot: m.root, relativePath: op.relativePath };
    else if (op.kind === "push-symlink")
      body = {
        op: "symlink",
        workspaceRoot: m.root,
        relativePath: op.relativePath,
        target: op.local.target,
      };
    else if (op.kind === "rename-remote")
      body = {
        op: "rename",
        workspaceRoot: m.root,
        fromRelativePath: op.fromRelativePath,
        toRelativePath: op.toRelativePath,
        expectedFromSha256: op.expectedFromSha256,
      };
    else return "ok" as const;
    const res = await postJson(m.environmentId, C.LOCAL_MIRROR_OPS_ROUTE, body);

    if (res?.status === 200) {
      if (op.kind === "delete-remote-dir") m.anc.delete(op.relativePath);
      else if (op.kind === "rename-remote")
        void (m.anc.delete(op.fromRelativePath), m.anc.set(op.toRelativePath, op.local));
      else if (op.kind === "create-remote-dir" || op.kind === "push-symlink")
        m.anc.set(
          op.relativePath,
          op.kind === "create-remote-dir" ? { kind: "dir", mtimeMs: Date.now() } : op.local,
        );

      return "mutated" as const;
    }

    return (
      (await checkErr(res)) ??
      (op.kind === "rename-remote" && res?.status === 409 && isLocal ? "needs-reconcile" : "ok")
    );
  };

  const reconcileManifest = async (
    m: Mirror,
    confirmed?: {
      kind: Ipc.DesktopLocalMirrorCircuitBreakerKind;
      direction: Ipc.DesktopLocalMirrorCircuitBreakerDirection;
      deletedPaths: ReadonlySet<string>;
    },
  ) => {
    if (!isLive(m) || (m.breaker && !confirmed)) return false;
    else if (m.bgHydrating) return true;
    const loaded = await loadManifest(m);

    if (!loaded.ok) {
      void (loaded.disconnected && (m.pendingLocalChanges = await countPending(m)));

      return (
        ([m.state, m.lastError] = [
          loaded.disconnected ? "disconnected" : "error",
          loaded.disconnected ? "Disconnected while reconciling." : loaded.message,
        ]),
        emit(),
        false
      );
    }

    const { manifest } = loaded;
    [m.readOnly, m.totalFiles] = [loaded.readOnly, manifest.totalFiles];
    void (m.sched?.updateFileCount(manifest.totalFiles), applyFilter(m, manifest.appliedFilter));
    (manifest.skippedSymlinks ?? []).forEach((s) => skipLink(m, s.relativePath, s.reason));
    const remoteTree = new Map<string, Snap>();

    for (const e of manifest.entries) {
      const rel = canon(e.relativePath);

      if (isExcl(rel, m.filter)) continue;
      else if (e.kind === "symlink") {
        const v = valLink({ linkRelativePath: rel, rawTarget: e.target });
        void (!v.ok
          ? skipLink(m, rel, v.reason)
          : remoteTree.set(rel, { kind: "symlink", target: v.portableTarget, mtimeMs: e.mtimeMs }));
      } else remoteTree.set(rel, e);
    }

    applySkipLg(m, manifest.skippedLargeFiles, remoteTree);
    const { ops, trigger } = await scanAndPlan(m, remoteTree);

    const isConf =
      confirmed &&
      trigger &&
      confirmed.kind === trigger.kind &&
      confirmed.direction === trigger.direction &&
      trigger.deletedPaths.every((p) => confirmed.deletedPaths.has(p));

    if (trigger && !isConf && !(m.readOnly && trigger.direction === "local-to-remote"))
      return (haltOnBreaker(m, trigger), false);

    for (const op of ops) {
      if (m.stopped) return false;
      else if (isRemoteMut(op.kind)) void (!m.readOnly && (await execRemoteOp(m, op, false)));
      else if (op.kind === "create-local-dir") await ensureLocalDir(m, op.relativePath);
      else if (op.kind === "rename-local") {
        const [f, t] = [chOk(m, op.fromRelativePath), chOk(m, op.toRelativePath)];

        if (!f || !t) continue;
        else if (
          !(await verifyLocal(f.abs, m.anc.get(f.rel) ?? null)) ||
          !(await verifyLocal(t.abs, m.anc.get(t.rel) ?? null))
        )
          await hold(m, f.rel, "divergent-edit", op.remote);
        else
          try {
            await S.assertSafeLocalChildPath(m.dir, f.abs);
            await S.assertSafeLocalChildPath(m.dir, t.abs);
            await S.mkdirp(dirname(t.abs));
            await FsT.renameCaseOnlyTwoStep(f.abs, t.abs, {
              ...options.renameOptions,
              platform: rt.platform,
            });
            void (
              m.anc.delete(f.rel),
              m.anc.set(t.rel, op.remote),
              m.cf.delete(f.rel),
              m.cf.delete(t.rel)
            );
          } catch {}
      } else if (op.kind === "pull-file" && !m.cf.has(op.relativePath)) {
        const c = chOk(m, op.relativePath);
        const f = c ? await fetchFile(m, c.rel) : null;
        void (
          c &&
          f?.ok &&
          (await pullVerified(m, c, m.anc.get(c.rel) ?? null, f, op.remote)) &&
          (await cacheBlob(m, f.sha256, f.bytes))
        );
      } else if (op.kind === "pull-symlink" && !m.cf.has(op.relativePath))
        await applySymlink(m, op.relativePath, op.remote.target);
      else if (op.kind === "advance-ancestor")
        void (
          op.entry === null ? m.anc.delete(op.relativePath) : m.anc.set(op.relativePath, op.entry),
          await clearConflict(m, op.relativePath)
        );
      else if (
        (op.kind === "delete-local-file" || op.kind === "delete-local-symlink") &&
        !m.cf.has(op.relativePath)
      ) {
        const c = chOk(m, op.relativePath);
        void (c && (await delVerified(m, c, m.anc.get(c.rel) ?? null)));
      } else if (op.kind === "delete-local-dir") {
        const c = chOk(m, op.relativePath);
        void (c && (await safeDelLocal(m, c, true)));
      } else if (op.kind === "conflict") {
        const f = op.remote?.kind === "file" ? await fetchFile(m, op.relativePath) : null;
        await hold(m, op.relativePath, op.reason, op.remote, f?.ok ? f.bytes : undefined);
      }
    }

    await syncWatchers(m);
    await persistDb(m);
    [m.pendingLocalChanges, m.state] = [
      await countPending(m),
      m.cf.size === 0 ? "synced" : "conflict",
    ];
    void (m.state === "synced" && (m.lastError = undefined), emit());
    // Audit 3 M1: re-establish WS watch after successful reconcile if disconnected.
    void (
      !m.paused &&
      !m.stopped &&
      !bridge.ws.isConnected(m.environmentId) &&
      rt.track(q(bridge.ws.subscribe(m.environmentId, m.watchId, m)))
    );

    return true;
  };

  const pushLocalOps = async (
    m: Mirror,
    ops: readonly Rec.WorkspaceReconcileOp[],
    fast: boolean,
  ) => {
    m.pendingLocalChanges = fast ? ops.length : ops.filter((o) => isRemoteMut(o.kind)).length;

    if (m.readOnly || rt.conn.isReadOnly(m.environmentId))
      return void ((m.readOnly = true), emit());
    else if (m.state === "disconnected" || rt.conn.isOffline(m.environmentId))
      return void ((m.state = "disconnected"), emit());
    let [needsRec, mutated] = [false, false];

    for (const op of ops) {
      if (m.stopped) return;
      const step = await execRemoteOp(m, op, true);

      if (step === "disconnected" || step === "read-only")
        return void (
          step === "disconnected" ? (m.state = "disconnected") : setClean(m),
          !fast && (m.pendingLocalChanges = await countPending(m)),
          emit()
        );
      else if (step === "mutated") mutated = true;
      else if (step === "needs-reconcile") needsRec = true;
    }

    void (
      mutated &&
      (fast
        ? ((m.pendingLocalChanges = 0), setClean(m), emit(), rt.track(q(persistDb(m))))
        : (await persistDb(m),
          (m.pendingLocalChanges = await countPending(m)),
          setClean(m),
          emit()))
    );
    void (needsRec && (await reconcileManifest(m)));
  };

  const syncLocalToRemote = async (m: Mirror) => {
    m.syncQueued = false;
    const queued = [...m.pendingPaths];
    const fullScan = m.fullScan || !queued.length || queued.length > 32;
    void (m.pendingPaths.clear(), (m.fullScan = false));

    if (!isLive(m) || m.paused || m.breaker) return;

    if (!fullScan) {
      const fastOps: Rec.WorkspaceReconcileOp[] = [];
      let fallback = false;

      for (const rel of queued) {
        if (m.cf.has(rel)) continue;
        const c = chOk(m, rel);

        if (!c) continue;
        const [st, anc] = [await NodeFSP.lstat(c.abs).catch(() => null), m.anc.get(c.rel)];

        if (!st) {
          if (anc) {
            fallback = true;
            break;
          }

          continue;
        } else if (!st.isFile() || st.isSymbolicLink() || (anc && anc.kind !== "file")) {
          fallback = true;
          break;
        }

        const sn = (await readFile(c.abs, anc))?.snapshot;
        void (
          sn &&
          (!anc || anc.sha256 !== sn.sha256 || anc.executable !== sn.executable) &&
          fastOps.push({
            kind: "push-file",
            relativePath: c.rel,
            expectedSha256: anc ? anc.sha256 : IF_NONE,
            local: sn,
          })
        );
      }

      if (!fallback)
        return fastOps.length ? pushLocalOps(m, fastOps, true) : void diag?.recordEchoAbsorbed();
    }

    await syncWatchers(m);
    const { ops, trigger } = await scanAndPlan(m, m.anc);

    if (!ops.length)
      return void (
        diag?.recordEchoAbsorbed(),
        m.pendingLocalChanges && ((m.pendingLocalChanges = 0), emit())
      );
    else if (
      trigger &&
      !m.readOnly &&
      !rt.conn.isReadOnly(m.environmentId) &&
      m.state !== "disconnected" &&
      !rt.conn.isOffline(m.environmentId)
    )
      return haltOnBreaker(m, trigger);
    await pushLocalOps(m, ops, false);
  };

  const applyIncomingFile = async (m: Mirror, rel: string, remote: RemoteOk) => {
    const c = !m.stopped && !isExcl(rel, m.filter) ? chOk(m, rel) : null;

    if (!c) return;
    const [anc, snap] = [m.anc.get(c.rel) ?? null, toSnap(remote)];
    const act = await planOne(c, anc, snap);

    if (act.kind === "advance-ancestor")
      void (
        m.anc.set(c.rel, snap),
        await clearConflict(m, c.rel),
        await cacheBlob(m, remote.sha256, remote.bytes),
        setClean(m),
        await commitMirror(m)
      );
    else if (act.kind === "conflict") await hold(m, c.rel, act.reason, snap, remote.bytes);
    else if (
      act.kind === "pull-file" &&
      !m.cf.has(c.rel) &&
      (await pullVerified(m, c, anc, remote, snap))
    )
      void (
        rt.track(q(cacheBlob(m, remote.sha256, remote.bytes).then(() => persistDb(m)))),
        !m.watchers.has(dirname(c.abs)) && (await syncWatchers(m)),
        emit()
      );
  };

  const bridge = S.createEngineBridge<Mirror>({
    rt,
    options,
    listItems: () => [...mirrors.values()],
    buildSubscribe: (m) =>
      JSON.stringify({
        type: "subscribe",
        watchId: m.watchId,
        workspaceRoot: m.root,
        supportsZstdDictDelta: true,
      }),
    onAccessFailed: (envId, reason, message) => {
      if (reason === "offline") return;
      [...mirrors.values()].forEach(
        (m) => void (m.environmentId === envId && ([m.state, m.lastError] = ["error", message])),
      );
      emit();
    },
    markDisconnected: markOff,
    reconcileItem: async (m, sleepWake) =>
      sleepWake && m.sched
        ? (await m.sched.triggerReconcile("sleep_wake"),
          m.state !== "disconnected" && m.state !== "error")
        : runQueued(m, false, () => reconcileManifest(m)),
    isDisposed: () => disposed,
    emit,
    autoReconnect: true,
    reconnectBaseDelayMs: options.wsReconnectBaseDelayMs,
    onMessage: (_envId, subs, msg) => {
      if (msg.type !== "delta" && msg.type !== "invalidate" && msg.type !== "rescan_required")
        return;
      const m = subs.get(msg.watchId);

      if (!m || m.stopped || m.breaker || m.paused) return;
      else if (msg.type === "rescan_required")
        return triggerOverflow(m, msg.reason, () =>
          rt.enqueue(m, async () => void (await reconcileManifest(m))),
        );
      m.sched?.markActivity();
      // Background waves carry an older revision; they must not overwrite a newer WS change.
      void (m.bgHydrating && packHydrator.preempt(m.environmentId, m.root, msg.relativePath));

      if (msg.type === "delta")
        return void rt.enqueue(m, async () => {
          const bytes = await S.decodeVerifiedWsDeltaBytes(msg, async (sha) => {
            const cached = await S.readOptionalBytes(join(m.blobs, sha));

            if (cached) return cached;
            const c = chOk(m, msg.relativePath);
            const local = c ? await S.readOptionalBytes(c.abs) : null;

            return local && S.sha256Hex(local) === sha ? local : null;
          });

          if (bytes)
            return (
              diag?.record({
                kind: "inline-delta",
                fileCount: 1,
                bytesTransferred: bytes.byteLength,
              }),
              applyIncomingFile(m, msg.relativePath, { ...msg, ok: true, bytes })
            );
          const f = await fetchFile(m, msg.relativePath);
          void (f.ok && (await applyIncomingFile(m, msg.relativePath, f)));
        });
      else if (isExcl(msg.relativePath, m.filter)) return;
      const c = chOk(m, msg.relativePath);

      if (!c) return;
      rt.enqueue(m, async () => {
        if (msg.kind === "deleted") {
          const [hadSkip, anc] = [m.lg.delete(c.rel), m.anc.get(c.rel) ?? null];

          if (!anc) return void (hadSkip && emit());
          else if (anc.kind === "dir" || anc.kind === "symlink")
            return void (
              (await safeDelLocal(m, c, anc.kind === "dir")) &&
              (m.cf.delete(c.rel), await commitMirror(m, anc.kind === "dir"))
            );
          const act = await planOne(c, anc, null);

          if (act.kind === "delete-local-file" && !m.cf.has(c.rel))
            void ((await delVerified(m, c, anc)) && (await commitMirror(m)));
          else if (act.kind === "advance-ancestor")
            void (
              m.anc.delete(c.rel),
              await clearConflict(m, c.rel),
              setClean(m),
              await commitMirror(m)
            );
          else if (act.kind === "conflict") await hold(m, c.rel, act.reason);
        } else if (msg.entryKind === "dir")
          void ((await ensureLocalDir(m, c.rel)) && (await commitMirror(m)));
        else if (msg.entryKind === "symlink" && msg.symlinkTarget !== undefined)
          void (await applySymlink(m, c.rel, msg.symlinkTarget), await commitMirror(m));
        else if (
          msg.sizeBytes !== undefined &&
          msg.sizeBytes > C.LOCAL_MIRROR_DEFAULT_BULK_FILE_BYTES &&
          !m.anc.has(c.rel)
        ) {
          const sk = assignDefined<Types.Mutable<C.LocalMirrorSkippedLargeFile>>(
            { relativePath: c.rel, sizeBytes: msg.sizeBytes, mtimeMs: msg.mtimeMs ?? Date.now() },
            { sha256: msg.sha256 },
          );

          void (m.lg.set(c.rel, sk), emit());
        } else {
          const f = await fetchFile(m, c.rel);
          void (f.ok && (m.lg.delete(c.rel), await applyIncomingFile(m, c.rel, f)));
        }
      });
    },
  });

  const openOk = (
    m: Mirror,
    launchWave: 0 | 1,
    backgroundSyncing: boolean,
    hydrationSource: "warm" | "pack" | "standby-hit" | "standby-miss-cow",
  ) => {
    const s = toStatus(m);

    return {
      ok: true as const,
      localPath: m.dir,
      syncedFiles: s.syncedFiles,
      skippedLargeFiles: s.skippedLargeFiles,
      conflictCount: s.conflicts.length,
      readOnly: m.readOnly,
      launchWave,
      backgroundSyncing,
      hydrationSource,
    };
  };

  const openWorkspace = async (
    input: Ipc.DesktopLocalMirrorOpenWorkspaceInput,
  ): Promise<Ipc.DesktopLocalMirrorOpenWorkspaceResult> => {
    if (!cacheDirsEnsured)
      void (
        await S.ensureLocalMirrorCacheDirectories(options.cacheRoot, rt.platform),
        (cacheDirsEnsured = true)
      );
    const paths = S.resolveWorkspaceMirrorCachePaths({ cacheRoot: options.cacheRoot, ...input });
    const ex = mirrors.get(paths.mirrorKey);

    if (ex) {
      void (
        input.projectId &&
          ((ex.projectId = input.projectId), standbyPool.recordProjectActivity(input.projectId)),
        input.filterOverrides !== undefined &&
          ((ex.filter = normFilter(input.filterOverrides)), (ex.explicitFilter = true))
      );

      if (
        input.filterOverrides !== undefined ||
        ex.state !== "synced" ||
        ex.paused ||
        ex.cf.size > 0 ||
        ex.breaker ||
        !bridge.ws.isConnected(ex.environmentId)
      )
        await rt.enqueue(ex, async () => void (await reconcileManifest(ex)));

      return openOk(ex, 1, false, "warm");
    }

    const [ancRaw, dirExists] = await Promise.all([
      NodeFSP.readFile(paths.ancestorDbPath, "utf8").catch((e) =>
        e instanceof Error && errnoCode(e) === "ENOENT" ? null : "",
      ),
      NodeFSP.stat(paths.localPath).then(
        (s) => s.isDirectory(),
        () => false,
      ),
    ]);

    const ancDec = ancRaw !== null ? S.decodeAncestorEntriesJson(ancRaw) : Option.none();
    // Audit 3 C2: clear stale persisted ancestor DB when local directory does not exist.
    void (!dirExists && ancRaw !== null && (await S.rmQuiet(paths.ancestorDbPath)));
    const anc = new Map<string, Snap>();
    void (
      dirExists &&
      Option.isSome(ancDec) &&
      Object.entries(ancDec.value.entries).forEach(([k, v]) => anc.set(canon(k), v))
    );
    const m = mkMirror(paths, input, anc, rt.conn.isReadOnly(input.environmentId));

    const warmSb = () =>
      m.projectId &&
      isClean(m) &&
      standbyPool.scheduleReplenish(
        m.projectId,
        m.environmentId,
        m.root,
        m.dir,
        m.anc,
        m.commitSha,
        m.manifestRev,
      );

    for (const d of await S.readDirs(m.confDir)) {
      if (!d.isDirectory()) continue;
      const entryDir = join(m.confDir, d.name);
      const meta = await S.readJson(join(entryDir, "conflict.json"), decodeConflictMeta);
      const c = meta ? chOk(m, meta.relativePath) : null;
      void (
        meta &&
        c &&
        m.cf.set(
          c.rel,
          assignDefined<Types.Mutable<Ipc.DesktopLocalMirrorWorkspaceConflict>>(
            {
              relativePath: c.rel,
              reason: meta.reason,
              localPath: c.abs,
              conflictDirPath: entryDir,
            },
            {
              collidingPaths: meta.collidingPaths ? [...meta.collidingPaths] : undefined,
              detectedAtMs: meta.detectedAtMs,
            },
          ),
        )
      );
    }

    mirrors.set(m.key, m);
    let launchWave: 0 | 1 = 1;
    let bgSync = false;
    let source: "warm" | "pack" | "standby-hit" | "standby-miss-cow" = "pack";

    if (dirExists && Option.isSome(ancDec)) {
      source = "warm";

      if (!(await reconcileManifest(m)))
        return fail(
          m.state === "disconnected" ? "no-access" : "sync-failed",
          m.lastError ?? "Failed to reconcile workspace.",
        );
    } else {
      const caps = await rt.ensureCaps();

      const sb =
        input.projectId && !dirExists
          ? await standbyPool.hydrateWorktree(
              input.projectId,
              m.environmentId,
              m.root,
              m.dir,
              m.anc,
              (r) => postJson(m.environmentId, C.LOCAL_MIRROR_WORKTREE_DELTA_ROUTE, r),
              {
                targetCommitSha: input.targetCommitSha,
                fallbackSibling: findCleanSibling(input.environmentId, input.projectId, m.key),
                onFileBlobPatched: (sha, b) => cacheBlob(m, sha, b),
              },
            )
          : null;

      if (sb?.ok) {
        [source, m.readOnly, m.state] = [
          sb.hydrationSource,
          rt.conn.isReadOnly(input.environmentId),
          "synced",
        ];
        void (
          applySkipLg(m, sb.skippedLargeFileEntries),
          assignDefined(m, { commitSha: sb.targetCommitSha, manifestRev: sb.targetManifestRev }),
          rt.track(defer(() => persistDb(m)))
        );
      } else {
        let preflightWarmWave1Shards: number | undefined;

        if (!input.proceedDespiteSafetyValve) {
          const pre = await loadManifest(m, true);

          if (!pre.ok)
            return (
              mirrors.delete(m.key),
              S.mapHttpStatusError(
                pre.disconnected ? null : pre.status,
                "Remote workspace not found.",
                pre.message,
              )
            );
          preflightWarmWave1Shards = pre.warmShards;
          applyFilter(m, pre.manifest.appliedFilter);
          const { totalFiles, totalBytes } = pre.manifest;

          const [maxFiles, maxBytes] = [
            C.LOCAL_MIRROR_SAFETY_VALVE_MAX_FILES,
            C.LOCAL_MIRROR_SAFETY_VALVE_MAX_BYTES,
          ];

          const sv: C.LocalMirrorSafetyValveSummary = pre.manifest.safetyValve ?? {
            exceeded: totalFiles > maxFiles || totalBytes > maxBytes,
            totalFiles,
            totalBytes,
            maxFiles,
            maxBytes,
            topDirectories: [],
          };

          if (sv.exceeded)
            return (
              mirrors.delete(m.key),
              {
                ok: false,
                code: "safety-valve-exceeded",
                message: `Workspace has ${sv.totalFiles.toLocaleString()} files (${Math.round(sv.totalBytes / (1024 * 1024))} MB), exceeding the safety limit.`,
                safetyValve: sv,
              }
            );
        }

        const hydrated = await packHydrator.hydrateWorkspace(
          input.openSessionId ?? NodeCrypto.randomUUID(),
          m.environmentId,
          m.root,
          m.dir,
          m.stage,
          m.anc,
          {
            target: input,
            caseSensitive: caps.caseSensitive,
            supportsExecBit: caps.supportsExecBit,
            filterOverrides: m.filter,
            sendFilterQueryParams: m.explicitFilter,
            preflightWarmWave1Shards,
            renameOptions: options.renameOptions,
            preserveExistingDirTo: dirExists
              ? join(
                  options.cacheRoot,
                  ".meta",
                  "recovery",
                  `preserved-${m.key.slice(0, 8)}-${rt.now()}`,
                )
              : undefined,
            onFileBlobHydrated: (sha, b) => cacheBlob(m, sha, b),
            onCaseCollision: (c) =>
              hold(
                m,
                c.relativePath,
                "case-conflict",
                c.isDir
                  ? { kind: "dir", mtimeMs: Date.now() }
                  : {
                      kind: "file",
                      sha256: c.sha256 ?? "",
                      executable: c.executable ?? false,
                      sizeBytes: c.bytes?.byteLength ?? 0,
                      mtimeMs: Date.now(),
                    },
                c.bytes,
                [c.collidingPath, c.relativePath].sort(),
              ),
            onBackgroundComplete: async () => {
              const wasBg = m.bgHydrating;
              m.bgHydrating = false;

              if (!wasBg || !isLive(m)) return;
              await rt.enqueue(m, async () => {
                if (!isLive(m)) return;
                // Audit 3 C1: catch up any local edits made during background hydration BEFORE warming standby.
                await persistDb(m);
                await syncWatchers(m);
                await syncLocalToRemote(m);
                void (
                  m.state !== "disconnected" &&
                    !m.pendingLocalChanges &&
                    (setClean(m), m.state === "synced" && warmSb()),
                  emit()
                );
              });
            },
            onBackgroundError: (msg) =>
              void (([m.bgHydrating, m.lastError] = [false, msg]), emit()),
          },
        );

        if (!hydrated.ok) return (mirrors.delete(m.key), hydrated);
        void (
          hydrated.preservedDir &&
            m.notices.add(
              `Previous local mirror directory had a missing or corrupt ancestor database and was preserved in ${hydrated.preservedDir}.`,
            ),
          applyFilter(m, hydrated.appliedFilter),
          (m.totalFiles = hydrated.totalFiles),
          applySkipLg(m, hydrated.skippedLargeFileEntries),
          hydrated.skippedSymlinks.forEach((s) => skipLink(m, s.relativePath, s.reason))
        );

        for (const l of hydrated.symlinks) await applySymlink(m, l.relativePath, l.target);
        [m.readOnly, launchWave, bgSync, m.bgHydrating] = [
          rt.conn.isReadOnly(input.environmentId),
          hydrated.launchWave,
          hydrated.backgroundSyncing,
          hydrated.backgroundSyncing,
        ];
        m.state = m.cf.size > 0 ? "conflict" : bgSync ? "syncing" : "synced";
        void (rt.track(defer(() => persistDb(m))), !bgSync && !m.cf.size && warmSb());
      }
    }

    const finalize = q(
      (async () => {
        await syncWatchers(m);
        await bridge.ws.subscribe(m.environmentId, m.watchId, m);
        void (
          !m.sched &&
            isLive(m) &&
            (m.sched = Watch.createWorkspaceSafetyScanScheduler({
              initialFileCount: m.totalFiles ?? m.anc.size,
              onReconcile: async () =>
                void (
                  isLive(m) &&
                  !m.paused &&
                  !m.bgHydrating &&
                  (await rt.enqueue(
                    m,
                    async () => void (isLive(m) && !m.paused && (await reconcileManifest(m))),
                  ))
                ),
            })),
          emit()
        );
      })(),
    );

    if (m.anc.size <= 512) await finalize;
    else rt.track(finalize);

    return openOk(m, launchWave, bgSync, source);
  };

  // Audit 3 M5: cancel hydrator, mark stopped, drain queue, THEN remove files.
  const stopMirror = async (input: Ipc.DesktopLocalMirrorStopMirrorInput) => {
    const key = KEY(input.environmentId, input.workspaceRoot);
    const m = mirrors.get(key);

    if (!m) return;
    void (
      (m.stopped = true),
      packHydrator.cancelWorkspace(m.environmentId, m.root),
      mirrors.delete(key),
      m.sched?.dispose()
    );
    await closeWatchers(m);
    bridge.ws.unsubscribe(m.environmentId, m.watchId, true);
    await q(m.queue);
    void (
      input.removeFiles && (await Promise.all([S.rmQuiet(m.dir), S.rmQuiet(dirname(m.db))])),
      emit()
    );
  };

  const withBreaker = (
    i: Ipc.DesktopLocalMirrorCircuitBreakerActionInput,
    verb: string,
    fn: (
      m: Mirror,
      active: Ipc.DesktopLocalMirrorCircuitBreaker,
    ) => Promise<Ipc.DesktopLocalMirrorCircuitBreakerActionResult>,
  ) => {
    const m = getM(i);
    const none = () => fail("not-found" as const, `No active circuit breaker to ${verb}.`);

    return !m?.breaker
      ? Promise.resolve(none())
      : runQueued<Ipc.DesktopLocalMirrorCircuitBreakerActionResult>(
          m,
          fail("sync-failed", `Mass delete ${verb} failed.`),
          async () => (m.breaker ? fn(m, m.breaker) : none()),
        );
  };

  const matFile = async (m: Mirror, c: ChildOk, f: RemoteOk) => (
    await writeLocal(m, c, f, true),
    m.lg.delete(c.rel),
    await commitMirror(m, true),
    {
      ok: true as const,
      localPath: c.abs,
      sha256: f.sha256,
      executable: f.executable,
      sizeBytes: f.bytes.byteLength,
      reusedWorkspaceMirror: true,
    }
  );

  const findConflict = (i: WsRef & { readonly relativePath: string }) => {
    const m = getM(i);

    if (!m) return fail("not-found" as const, "No active Local Mirror found.");
    const c = chOf(m, i.relativePath);
    const rel = c.ok ? c.rel : i.relativePath;
    const cf = m.cf.get(rel);

    return cf
      ? { ok: true as const, m, c, rel, cf }
      : fail("not-found" as const, `No conflict for '${rel}'.`);
  };

  return {
    openWorkspace,
    cancelOpenWorkspace: packHydrator.cancel,
    openWorkspaceNow: packHydrator.openNow,
    resolveFileInActiveMirror: async (
      i: Ipc.DesktopLocalMirrorMaterializeFileInput,
    ): Promise<Ipc.DesktopLocalMirrorMaterializeFileResult | null> => {
      const m = getM(i);

      if (!m) return null;
      const c = chOf(m, i.relativePath);

      if (!c.ok) return fail("blocked", `Blocked remote file path (${c.reason}).`);
      else if (isExcl(c.rel, m.filter)) return null;
      const local = await readFile(c.abs, m.anc.get(c.rel));

      if (local)
        return (
          m.lg.delete(c.rel) && emit(),
          { ok: true, localPath: c.abs, ...local.snapshot, reusedWorkspaceMirror: true }
        );

      const f = await packHydrator.runPriorityFetch(m.environmentId, m.root, c.rel, () =>
        fetchFile(m, c.rel),
      );

      return f.ok ? matFile(m, c, f) : f;
    },
    downloadSkippedFile: async (
      i: Ipc.DesktopLocalMirrorDownloadSkippedFileInput,
    ): Promise<Ipc.DesktopLocalMirrorMaterializeFileResult> => {
      const m = getM(i);

      if (!m) return fail("not-found", "No active Local Mirror exists.");
      const c = chOf(m, i.relativePath);

      if (!c.ok) return fail("blocked", `Blocked remote file path (${c.reason}).`);
      const f = await fetchFile(m, c.rel);

      return f.ok ? matFile(m, c, f) : f;
    },
    stopMirror,
    pauseMirror: async (i: Ipc.DesktopLocalMirrorPauseMirrorInput) => {
      const m = getM(i);

      if (!m || m.paused) return Boolean(m);
      [m.paused, m.state] = [true, "paused"];
      await closeWatchers(m);

      return (
        bridge.ws.unsubscribe(m.environmentId, m.watchId, false),
        diag?.record({ kind: "pause", reason: "user" }),
        emit(),
        true
      );
    },
    resumeMirror: async (i: Ipc.DesktopLocalMirrorResumeMirrorInput) => {
      const m = getM(i);

      if (!m || !m.paused) return Boolean(m);
      void (
        ([m.paused, m.state] = [false, "syncing"]),
        diag?.record({ kind: "resume", reason: "user" }),
        emit()
      );
      await rt.enqueue(
        m,
        async () =>
          void (
            await reconcileManifest(m),
            await syncWatchers(m),
            await bridge.ws.subscribe(m.environmentId, m.watchId, m),
            emit()
          ),
      );

      return true;
    },
    getMirrorState: (i: Ipc.DesktopLocalMirrorGetMirrorStateInput) => {
      const m = getM(i);

      return m ? toStatus(m) : null;
    },
    listMirrors,
    ...bridge.lifecycle,
    listConflicts: (i: Ipc.DesktopLocalMirrorListConflictsInput) => [
      ...(getM(i)?.cf.values() ?? []),
    ],
    getConflictDiff: async (i: Ipc.DesktopLocalMirrorConflictDiffInput) => {
      const found = findConflict(i);

      if (!found.ok) return found;
      const { m, rel, cf } = found;

      const [meta, lB, rB, aF] = await Promise.all([
        S.readJson(join(cf.conflictDirPath, "conflict.json"), decodeConflictMeta),
        S.readOptionalBytes(cf.localPath),
        S.readOptionalBytes(join(cf.conflictDirPath, "remote.blob")),
        S.readOptionalBytes(join(cf.conflictDirPath, "ancestor.blob")),
      ]);

      const a = m.anc.get(rel);

      const aB =
        aF ?? (a?.kind === "file" ? await S.readOptionalBytes(join(m.blobs, a.sha256)) : null);

      const isBinary = [lB, rB, aB].some((b) => Boolean(b && Safety.isBinaryContent(b)));
      const td = new TextDecoder("utf-8", { fatal: false });
      const dec = (b: Uint8Array | null) => (!isBinary && b ? td.decode(b) : null);
      const [localContent, remoteContent, ancestorContent] = [dec(lB), dec(rB), dec(aB)];
      const [ancE, remE] = [meta?.ancestor ?? a ?? null, meta?.remote ?? null];

      const sha = (b: Uint8Array | null, e: Snap | null) =>
        b ? S.sha256Hex(b) : e?.kind === "file" ? e.sha256 : null;

      return {
        ok: true as const,
        relativePath: rel,
        reason: cf.reason,
        localExists: lB !== null,
        remoteExists: rB !== null || remE !== null,
        ancestorExists: aB !== null || ancE !== null,
        isBinary,
        localContent,
        remoteContent,
        ancestorContent,
        unifiedDiff: isBinary
          ? null
          : Safety.formatUnifiedConflictDiff({
              relativePath: rel,
              remoteText: remoteContent,
              localText: localContent,
            }),
        localSha256: sha(lB, null),
        remoteSha256: sha(rB, remE),
        ancestorSha256: sha(aB, ancE),
      };
    },
    resolveConflict: async (i: Ipc.DesktopLocalMirrorResolveConflictInput) => {
      const m = getM(i);

      if (!m) return fail("not-found" as const, "No active Local Mirror found.");

      return runQueued<Ipc.DesktopLocalMirrorResolveConflictResult>(
        m,
        fail("sync-failed", "Conflict resolution failed."),
        async () => {
          const found = findConflict(i);

          if (!found.ok || !found.c.ok)
            return found.ok ? fail("not-found", `No conflict for '${found.rel}'.`) : found;
          const { c, rel, cf } = found;
          const resolvedAction = Safety.normalizeConflictResolution(cf.reason, i.action);

          if (resolvedAction === "keep-local") {
            const [local, meta] = [
              await readFile(c.abs, m.anc.get(rel)),
              await S.readJson(join(cf.conflictDirPath, "conflict.json"), decodeConflictMeta),
            ];

            let expSha = meta?.remote?.kind === "file" ? meta.remote.sha256 : IF_NONE;
            let resp: Response | null = null;

            if (local) resp = await uploadFile(m, rel, expSha, local, false);
            else {
              if (expSha === IF_NONE) {
                const f = await fetchFile(m, rel);
                void (f.ok && (expSha = f.sha256));
              }

              if (expSha !== IF_NONE) resp = await delRemote(m, rel, expSha);
            }

            if (local || expSha !== IF_NONE) {
              if (!resp) return fail("no-access", NO_ACCESS);
              // Audit 3 H4: never blindly overwrite newer remote edits on 409; refresh hold and return conflict-changed.
              else if (resp.status === 409)
                return (
                  await fetchAndHold(
                    m,
                    rel,
                    local ? "divergent-edit" : "modify-delete-remote",
                    "modify-delete-local",
                  ),
                  fail("conflict-changed", "Remote file changed again while resolving conflict.")
                );
              else if (!resp.ok && (local || resp.status !== 404))
                return fail("sync-failed", `Conflict resolution failed (HTTP ${resp.status}).`);
            }

            await (local ? commitPush(m, rel, local) : Promise.resolve(m.anc.delete(rel)));
          } else {
            const f = await fetchFile(m, rel);

            if (f.ok) await writeLocal(m, c, f, true);
            else if (f.code === "not-found") await safeDelLocal(m, c, false);
            else return fail(f.code === "no-access" ? "no-access" : "sync-failed", f.message);
          }

          return (
            await clearConflict(m, rel),
            setClean(m),
            await commitMirror(m, true),
            { ok: true, relativePath: rel, resolvedAction }
          );
        },
      );
    },
    confirmMassDelete: (i: Ipc.DesktopLocalMirrorCircuitBreakerActionInput) =>
      withBreaker(i, "confirm", async (m, active) => {
        const deletedPaths = m.breakerDel ?? new Set(active.sampleDeletedPaths);
        void (clearBr(m, "syncing"), emit());

        return (await reconcileManifest(m, {
          kind: active.kind,
          direction: active.direction,
          deletedPaths,
        }))
          ? { ok: true }
          : fail(
              toStatus(m).state === "disconnected" ? "no-access" : "sync-failed",
              m.lastError ?? "Failed to propagate deletions.",
            );
      }),
    abortMassDelete: (i: Ipc.DesktopLocalMirrorCircuitBreakerActionInput) =>
      withBreaker(i, "abort", async (m, active) => {
        const loaded = await loadManifest(m);

        if (!loaded.ok)
          return fail(
            loaded.disconnected ? "no-access" : "sync-failed",
            loaded.disconnected ? NO_ACCESS : loaded.message,
          );

        const remoteFiles = new Set(
          loaded.manifest.entries.flatMap((e) => {
            const p = e.kind === "file" ? canon(e.relativePath) : "";

            return p && !isExcl(p, m.filter) ? [p] : [];
          }),
        );

        if (active.direction === "local-to-remote") {
          const scanned = await scanLocal(m);

          for (const [rel, anc] of m.anc) {
            if (anc.kind !== "file" || scanned.tree.has(rel) || !remoteFiles.has(rel)) continue;
            const c = chOk(m, rel);
            const f = c ? await fetchFile(m, c.rel) : null;
            void (c && f?.ok && (await writeLocal(m, c, f, true)));
          }

          void (clearBr(m, m.cf.size > 0 ? "conflict" : "synced"), await commitMirror(m, true));
        } else if (remoteFiles.size > 0) void (clearBr(m, "syncing"), await reconcileManifest(m));
        else
          await stopMirror({
            environmentId: m.environmentId,
            workspaceRoot: m.root,
            removeFiles: false,
          });

        return { ok: true };
      }),
    authedFetch,
    hasActiveMirror: (envId: EnvironmentId, root: string) => mirrors.has(KEY(envId, root)),
    findCleanSiblingForProject: findCleanSibling,
    flushPending: async () => {
      do {
        await Promise.all(rt.pendingWork);
        await packHydrator.awaitBackgroundWork();
        await standbyPool.awaitPendingReplenishments();
      } while (rt.pendingWork.size);
    },
    dispose: async () => {
      void ((disposed = true), packHydrator.cancelAll());

      for (const m of mirrors.values())
        void ((m.stopped = true), m.sched?.dispose(), await closeWatchers(m));
      void (
        bridge.ws.dispose(),
        mirrors.clear(),
        await q(Promise.resolve(ownedWatcher?.dispose())),
        await q(Promise.resolve(ownedScanner?.dispose())),
        ownsStandby && (await standbyPool.dispose())
      );
    },
  };
}
