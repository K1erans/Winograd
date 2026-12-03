// @effect-diagnostics globalTimers:off globalFetch:off globalDate:off nodeBuiltinImport:off -- Runs inside the Electron UtilityProcess sync engine outside Effect runtime.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as C from "@t3tools/contracts";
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
import * as Layout from "./LocalMirrorCacheLayout.ts";
import type { LocalMirrorDiagnostics } from "./LocalMirrorDiagnostics.ts";
import { createLocalMirrorPackHydrator } from "./LocalMirrorPackHydrator.ts";
import * as S from "./localMirrorShared.ts";
import {
  createLocalMirrorStandbyPool,
  type StandbySiblingSource,
} from "./LocalMirrorStandbyPool.ts";

const NO_ACCESS = "No authenticated connection is available for this environment.";

const SYMLINKS_NOTICE =
  "Symlinks were skipped because this filesystem does not permit unprivileged symlink creation (enable Windows Developer Mode to sync symlinks).";

const decodeManifest = Schema.decodeUnknownOption(C.LocalMirrorManifestResponseSchema);

const ConflictMetaSchema = Schema.Struct({
  relativePath: Schema.String,
  reason: Schema.Literals([
    "divergent-edit",
    "modify-delete-local",
    "modify-delete-remote",
    "type-mismatch",
    "case-conflict",
    "nfc-collision",
  ]),
  ancestor: Schema.NullOr(S.LocalMirrorEntrySchema),
  remote: Schema.NullOr(S.LocalMirrorEntrySchema),
  collidingPaths: Schema.optionalKey(Schema.Array(Schema.String)),
  detectedAtMs: Schema.optional(Schema.Number),
});

const decodeConflictMeta = Schema.decodeUnknownOption(Schema.fromJsonString(ConflictMetaSchema));

export interface LocalMirrorWorkspaceEngineOptions extends S.MirrorEngineBaseOptions {
  readonly watcher?: Watch.WorkspaceWatcher | undefined;
  readonly treeScanner?: Watch.TreeScanner | undefined;
  readonly onMirrorStateChange?:
    | ((m: readonly C.DesktopLocalMirrorWorkspaceStatus[]) => void)
    | undefined;
  readonly onOpenProgress?: ((p: C.DesktopLocalMirrorOpenProgress) => void) | undefined;
  readonly diagnostics?: LocalMirrorDiagnostics | undefined;
  readonly wsReconnectBaseDelayMs?: number | undefined;
  readonly standbyPool?: ReturnType<typeof createLocalMirrorStandbyPool> | undefined;
}

interface ActiveMirror {
  readonly mirrorKey: string;
  readonly watchId: string;
  readonly environmentId: C.EnvironmentId;
  readonly workspaceRoot: string;
  projectId?: string;
  commitSha?: string;
  manifestRev?: number;
  readonly localPath: string;
  readonly ancestorDbPath: string;
  readonly ancestorBlobsDirPath: string;
  readonly conflictDirPath: string;
  readonly stagingDirPath: string;
  readonly ancestor: Map<string, Rec.LocalMirrorEntrySnapshot>;
  readonly conflicts: Map<string, C.DesktopLocalMirrorWorkspaceConflict>;
  readonly skippedSymlinks: Map<string, C.LocalMirrorSkippedSymlink>;
  readonly notices: Set<string>;
  readonly dirWatchers: Map<string, Watch.WorkspaceWatchHandle>;
  readonly statCache: Map<string, Watch.TreeScanStatCacheEntry>;
  safetyScanScheduler?: Watch.WorkspaceSafetyScanScheduler;
  totalFiles?: number;
  paused: boolean;
  stopped: boolean;
  readonly skippedLarge: Map<string, C.LocalMirrorSkippedLargeFile>;
  filterOverrides: C.LocalMirrorFilterOverrides;
  hasExplicitFilterOverrides: boolean;
  readOnly: boolean;
  pendingLocalChanges: number;
  circuitBreaker: C.DesktopLocalMirrorCircuitBreaker | null;
  breakerDeletedPaths: ReadonlySet<string> | null;
  state: C.DesktopLocalMirrorFileSyncState;
  lastError?: string | undefined;
  queue: Promise<void>;
  localSyncQueued: boolean;
  readonly pendingLocalPaths: Set<string>;
  needsFullLocalScan: boolean;
  hydratingBackground: boolean;
}

type RemoteFileOk = Extract<S.FetchedRemoteFileResult, { readonly ok: true }>;

type ChildOk = Extract<Layout.WorkspaceMirrorChildPathResult, { readonly ok: true }>;

const REMOTE_MUT = new Set([
  "create-remote-dir",
  "rename-remote",
  "push-file",
  "push-symlink",
  "delete-remote-file",
  "delete-remote-symlink",
  "delete-remote-dir",
]);

const REMOTE_DEL = new Set(["delete-remote-file", "delete-remote-symlink", "delete-remote-dir"]);

const toFileSnap = (r: RemoteFileOk): Rec.LocalMirrorFileSnapshot => ({
  kind: "file",
  sha256: r.sha256,
  executable: r.executable,
  sizeBytes: r.bytes.byteLength,
  mtimeMs: r.mtimeMs,
});

const deferCall = (fn: () => Promise<void>) =>
  new Promise<void>((r) => setImmediate(r)).then(fn).catch(() => undefined);

export function createLocalMirrorWorkspaceEngine(options: LocalMirrorWorkspaceEngineOptions) {
  const rt = S.createMirrorRuntime(options);
  const ownedWatcher = options.watcher ? null : Native.createNativeOrFallbackWorkspaceWatcher();
  const watcher = ownedWatcher ?? options.watcher!;
  const ownedScanner = options.treeScanner ? null : Native.createNativeOrFallbackTreeScanner();
  const treeScanner = ownedScanner ?? options.treeScanner!;
  const mirrors = new Map<string, ActiveMirror>();
  let [disposed, cacheDirsEnsured] = [false, false];

  const isLive = (m: ActiveMirror) => !disposed && !m.stopped && mirrors.has(m.mirrorKey);

  const getMirror = (envId: C.EnvironmentId, root: string) =>
    mirrors.get(Layout.resolveWorkspaceMirrorKey(envId, root));

  const child = (m: ActiveMirror, rel: string) =>
    Layout.resolveWorkspaceMirrorChildPath(m.localPath, rel);

  const clearSyncedIfClean = (m: ActiveMirror) => {
    if (!m.conflicts.size && !m.circuitBreaker) {
      m.state = "synced";
      delete m.lastError;
    }
  };

  const clearBreaker = (m: ActiveMirror, next: C.DesktopLocalMirrorFileSyncState) => {
    [m.circuitBreaker, m.breakerDeletedPaths, m.state] = [null, null, next];
    delete m.lastError;
  };

  const scanLocal = async (m: ActiveMirror) => {
    const supportsExec = (await rt.ensureCaps()).supportsExecBit;
    const tree = new Map<string, Rec.LocalMirrorEntrySnapshot>();
    const rawPaths: string[] = [];
    const skippedSymlinks: C.LocalMirrorSkippedSymlink[] = [];
    const failedPrefixes = new Set<string>();
    let incomplete = false;

    const markIo = (p: string, e: Error | null) => {
      if (!e || errnoCode(e) !== "ENOENT") {
        incomplete = true;
        failedPrefixes.add(p);
      }
    };

    const scanOpts = {
      maxFileBytes: Number.MAX_SAFE_INTEGER,
      computeSha256: true,
      statCache: m.statCache,
      ...(m.filterOverrides.includeGlobs.length && { ignoreDirs: [] as const }),
    };

    const scan = await treeScanner
      .scanTree(m.localPath, scanOpts)
      .catch((e) => (markIo("", e instanceof Error ? e : null), null));

    if (scan) {
      const seen = new Set<string>();

      for (const e of [...scan.entries].sort((a, b) =>
        a.relativePath.localeCompare(b.relativePath),
      )) {
        const raw = e.relativePath.replace(/\\/g, "/");
        const rel = FsT.canonicalizeLocalMirrorPath(raw);

        if (Filter.isExcludedLocalMirrorPath(rel, m.filterOverrides)) continue;
        rawPaths.push(raw);

        if (tree.has(rel)) continue;

        if (e.kind === "symlink") {
          if (e.symlinkTarget !== undefined) {
            const v = FsT.validatePortableSymlinkTarget({
              linkRelativePath: rel,
              rawTarget: e.symlinkTarget,
            });

            if (!v.ok) skippedSymlinks.push({ relativePath: rel, reason: v.reason });
            else tree.set(rel, { kind: "symlink", target: v.portableTarget, mtimeMs: e.mtimeMs });
          }

          continue;
        }

        const anc = m.ancestor.get(rel);
        const ancExec = anc?.kind === "file" ? anc.executable : false;
        const abs = NodePath.join(m.localPath, ...raw.split("/"));

        const loaded =
          e.sha256 !== undefined
            ? {
                sha256: e.sha256,
                sizeBytes: e.sizeBytes,
                mtimeMs: e.mtimeMs,
                executable: supportsExec ? e.executable : ancExec,
              }
            : await S.readLocalFile(abs, supportsExec, ancExec)
                .then((r) => r?.snapshot ?? null)
                .catch((err) => (markIo(rel, err instanceof Error ? err : null), null));

        if (!loaded) continue;
        tree.set(rel, { kind: "file", ...loaded });
        seen.add(raw);
        m.statCache.set(raw, {
          sizeBytes: loaded.sizeBytes,
          mtimeMs: loaded.mtimeMs,
          ino: e.ino,
          sha256: loaded.sha256,
        });
      }

      for (const k of m.statCache.keys()) if (!seen.has(k)) m.statCache.delete(k);
    }

    for (const d of (
      await S.walkCleanTree(m.localPath, m.filterOverrides, { onIoError: markIo, rawPaths })
    ).dirs)
      if (!tree.has(d.rel)) {
        const st = await NodeFSP.lstat(d.abs).catch(
          (e) => (markIo(d.rel, e instanceof Error ? e : null), null),
        );

        if (st?.isDirectory()) tree.set(d.rel, { kind: "dir", mtimeMs: st.mtimeMs });
      }

    return {
      tree,
      nfcCollisions: FsT.detectNfcCollisions(rawPaths),
      skippedSymlinks,
      incomplete,
      failedPrefixes,
    };
  };

  const runQueued = async <T>(m: ActiveMirror, fallback: T, fn: () => Promise<T>) => {
    let out = fallback;
    await rt.enqueue(m, async () => void (out = await fn()));

    return out;
  };

  const syncReadOnly = (envId: C.EnvironmentId) => {
    const ro = rt.conn.isReadOnly(envId);

    for (const m of mirrors.values()) if (m.environmentId === envId) m.readOnly = ro;
  };

  const sortedByRel = <T extends { readonly relativePath: string }>(map: Map<string, T>) =>
    map.size
      ? [...map.values()].sort((a, b) => a.relativePath.localeCompare(b.relativePath))
      : undefined;

  const toStatus = (m: ActiveMirror): C.DesktopLocalMirrorWorkspaceStatus => {
    const out: Types.Mutable<C.DesktopLocalMirrorWorkspaceStatus> = {
      environmentId: m.environmentId,
      workspaceRoot: m.workspaceRoot,
      localPath: m.localPath,
      state: m.state,
      syncedFiles: [...m.ancestor.values()].filter((e) => e.kind === "file").length,
      skippedLargeFiles: m.skippedLarge.size,
      conflicts: [...m.conflicts.values()],
      readOnly: m.readOnly,
    };

    S.setIf(out, "skippedLargeFileEntries", sortedByRel(m.skippedLarge));
    S.setIf(out, "skippedSymlinks", sortedByRel(m.skippedSymlinks));
    S.setIf(out, "notices", m.notices.size ? [...m.notices] : undefined);
    S.setIf(out, "pendingLocalChanges", m.pendingLocalChanges || undefined);
    S.setIf(out, "circuitBreaker", m.circuitBreaker ?? undefined);
    S.setIf(out, "lastError", m.lastError);

    return out;
  };

  const listMirrors = () => [...mirrors.values()].map(toStatus);
  const emitState = () => options.onMirrorStateChange?.(listMirrors());

  const readFile = async (p: string, anc: Rec.LocalMirrorEntrySnapshot | null | undefined) =>
    S.readLocalFile(
      p,
      (await rt.ensureCaps()).supportsExecBit,
      anc?.kind === "file" ? anc.executable : false,
    ).catch(() => null);

  const cacheBlob = async (m: ActiveMirror, sha: string, bytes: Uint8Array) => {
    if (bytes.byteLength > 1024 * 1024) return;
    await S.mkdirp(m.ancestorBlobsDirPath);
    const dst = NodePath.join(m.ancestorBlobsDirPath, sha);

    if (!(await S.pathExists(dst)))
      await rt.writeAtom(m.stagingDirPath, dst, bytes).catch(() => undefined);
  };

  const persistDb = async (m: ActiveMirror) => {
    if (!m.stopped)
      await rt.writeJson(m.ancestorDbPath, m.stagingDirPath, {
        version: 1,
        environmentId: m.environmentId,
        workspaceRoot: m.workspaceRoot,
        entries: Object.fromEntries(m.ancestor),
      });
  };

  const writeLocalFile = async (m: ActiveMirror, c: ChildOk, r: RemoteFileOk) => {
    const w = await rt.writeAtom(
      m.stagingDirPath,
      c.localPath,
      r.bytes,
      r.executable,
      (await rt.ensureCaps()).supportsExecBit,
      m.localPath,
    );

    m.ancestor.set(c.normalizedRelativePath, { ...toFileSnap(r), mtimeMs: w.mtimeMs });
  };

  const writeAndCache = async (m: ActiveMirror, c: ChildOk, r: RemoteFileOk) => {
    await writeLocalFile(m, c, r);
    await cacheBlob(m, r.sha256, r.bytes);
  };

  const scanAndPlan = async (
    m: ActiveMirror,
    remote: ReadonlyMap<string, Rec.LocalMirrorEntrySnapshot>,
  ) => {
    const s = await scanLocal(m);

    for (const l of s.skippedSymlinks) recordSkipLink(m, l.relativePath, l.reason);

    for (const c of s.nfcCollisions)
      await hold(m, c.canonicalPath, "nfc-collision", null, undefined, c.collidingDiskPaths);

    const raw = Rec.reconcileWorkspaceTrees({
      ancestor: m.ancestor,
      local: s.tree,
      remote,
      heldPaths: new Set(m.conflicts.keys()),
    });

    const ops = !s.incomplete
      ? raw
      : raw.filter(
          (op) =>
            !(
              REMOTE_DEL.has(op.kind) &&
              "relativePath" in op &&
              (s.failedPrefixes.has("") ||
                [...s.failedPrefixes].some(
                  (p) => op.relativePath === p || op.relativePath.startsWith(`${p}/`),
                ))
            ),
        );

    const trigger =
      s.incomplete && s.failedPrefixes.has("")
        ? null
        : Safety.evaluateMassDeletionCircuitBreaker({
            ancestor: m.ancestor,
            local: s.tree,
            remote,
            ops,
          });

    return { tree: s.tree, ops, trigger };
  };

  const countPending = async (m: ActiveMirror) =>
    Rec.reconcileWorkspaceTrees({
      ancestor: m.ancestor,
      local: (await scanLocal(m)).tree,
      remote: m.ancestor,
      heldPaths: new Set(m.conflicts.keys()),
    }).filter((o) => REMOTE_MUT.has(o.kind)).length;

  const markDisconnected = (m: ActiveMirror) =>
    rt.enqueue(m, async () => {
      m.state = "disconnected";
      m.pendingLocalChanges = await countPending(m);
      emitState();
    });

  const authedFetch = async (i: Parameters<typeof rt.conn.authedFetch>[0]) => {
    const r = await rt.conn.authedFetch(i);
    syncReadOnly(i.environmentId);

    return r.ok ? r.response : null;
  };

  const postJson = (
    envId: C.EnvironmentId,
    path: string,
    body: C.LocalMirrorOpsRequest | C.LocalMirrorWorktreeDeltaRequest,
  ) =>
    authedFetch({
      environmentId: envId,
      method: "POST",
      path,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

  const fetchFile = async (m: ActiveMirror, rel: string) =>
    S.fetchRemoteFileBytes(
      await authedFetch({
        environmentId: m.environmentId,
        method: "GET",
        path: S.buildFileApiPath(m.workspaceRoot, rel),
      }),
      rel,
    );

  const loadManifest = async (m: ActiveMirror, summaryOnly?: boolean) => {
    const body: Types.Mutable<C.LocalMirrorManifestRequest> = { workspaceRoot: m.workspaceRoot };
    S.setIf(body, "summaryOnly", summaryOnly || undefined);
    S.setIf(body, "filterOverrides", m.hasExplicitFilterOverrides ? m.filterOverrides : undefined);

    const res = await rt.conn.authedFetch({
      environmentId: m.environmentId,
      method: "POST",
      path: C.LOCAL_MIRROR_MANIFEST_ROUTE,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

    syncReadOnly(m.environmentId);

    if (!res.ok)
      return {
        ok: false as const,
        disconnected: res.reason === "offline" || res.reason === "network-error",
        status: 0,
        message: res.message,
      };

    const dec = res.response.ok
      ? decodeManifest(await res.response.json().catch(() => null))
      : Option.none();

    const warmHdr = res.response.headers.get(C.LOCAL_MIRROR_PACK_CACHE_HEADER);
    const shardHdr = Number(res.response.headers.get("x-t3-local-mirror-wave1-shards") ?? "");

    const preflightWarmWave1Shards =
      warmHdr === "warm" && Number.isInteger(shardHdr) && shardHdr >= 1 && shardHdr <= 16
        ? shardHdr
        : undefined;

    return Option.isSome(dec)
      ? { ok: true as const, manifest: dec.value, readOnly: res.readOnly, preflightWarmWave1Shards }
      : {
          ok: false as const,
          disconnected: false,
          status: res.response.status,
          message: res.response.ok
            ? "Invalid manifest response from remote server."
            : `Manifest request failed (HTTP ${res.response.status}).`,
        };
  };

  const packHydrator = createLocalMirrorPackHydrator({
    authedFetch,
    platform: rt.platform,
    nowMs: rt.now,
    onOpenProgress: options.onOpenProgress,
    diagnostics: options.diagnostics,
  });

  const ownsStandby = !options.standbyPool;

  const standbyPool =
    options.standbyPool ??
    createLocalMirrorStandbyPool({
      cacheRoot: options.cacheRoot,
      platform: rt.platform,
      nowFn: rt.now,
    });

  const findCleanSibling = (
    envId: C.EnvironmentId,
    projectId: string,
    excludeKey?: string,
  ): StandbySiblingSource | undefined => {
    let best: StandbySiblingSource | undefined;

    for (const m of mirrors.values())
      if (
        m.environmentId === envId &&
        m.projectId === projectId &&
        m.mirrorKey !== excludeKey &&
        !m.stopped &&
        m.state === "synced" &&
        !m.pendingLocalChanges &&
        !m.conflicts.size &&
        !m.circuitBreaker &&
        (!best || m.ancestor.size > best.ancestor.size)
      )
        best = {
          workspaceRoot: m.workspaceRoot,
          localPath: m.localPath,
          ancestor: m.ancestor,
          baseCommitSha: m.commitSha,
          baseManifestRev: m.manifestRev,
        };

    return best;
  };

  const uploadFile = async (
    m: ActiveMirror,
    rel: string,
    expectedSha: string,
    exec: boolean,
    bytes: Uint8Array,
    allowDict = true,
  ) => {
    const path = S.buildFileApiPath(m.workspaceRoot, rel);

    const headers = {
      "If-Match": expectedSha,
      [C.LOCAL_MIRROR_EXECUTABLE_HEADER]: exec ? "1" : "0",
      "Content-Type": "application/octet-stream",
    };

    if (allowDict && expectedSha !== C.LOCAL_MIRROR_IF_MATCH_NONE && bytes.byteLength >= 128) {
      const dict = await S.readOptionalBytes(NodePath.join(m.ancestorBlobsDirPath, expectedSha));

      const comp = dict?.byteLength
        ? await compressZstdWithDictionary(bytes, dict).catch(() => null)
        : null;

      if (comp && comp.byteLength < bytes.byteLength) {
        const r = await authedFetch({
          environmentId: m.environmentId,
          method: "PUT",
          path,
          headers: {
            ...headers,
            [C.LOCAL_MIRROR_DELTA_ENCODING_HEADER]: C.LOCAL_MIRROR_ZSTD_DICT_ENCODING,
          },
          body: comp,
        });

        if (!r || r.status !== 415) return r;
      }
    }

    return authedFetch({
      environmentId: m.environmentId,
      method: "PUT",
      path,
      headers,
      body: bytes,
    });
  };

  const clearConflict = async (m: ActiveMirror, rel: string) => {
    const c = m.conflicts.get(rel);

    if (!c) return;
    m.conflicts.delete(rel);
    await S.rmQuiet(c.conflictDirPath);
  };

  const hold = async (
    m: ActiveMirror,
    rel: string,
    reason: Rec.ThreeWayConflictReason,
    remoteEntry: Rec.LocalMirrorEntrySnapshot | null = null,
    remoteBytes?: Uint8Array,
    collidingPaths?: readonly string[],
  ) => {
    const c = child(m, rel);

    if (!c.ok) return;

    const dir = NodePath.join(
      m.conflictDirPath,
      S.sha256Hex(c.normalizedRelativePath).slice(0, 16),
    );

    await S.mkdirp(dir);
    const remoteBlob = NodePath.join(dir, "remote.blob");

    // Audit 3 M3: always rewrite or unlink remote.blob so stale blobs from prior holds never remain.
    if (remoteBytes) await rt.writeAtom(m.stagingDirPath, remoteBlob, remoteBytes);
    else await NodeFSP.unlink(remoteBlob).catch(() => undefined);
    const anc = m.ancestor.get(c.normalizedRelativePath) ?? null;

    if (anc?.kind === "file") {
      const cached = await S.readOptionalBytes(NodePath.join(m.ancestorBlobsDirPath, anc.sha256));

      if (cached) await rt.writeAtom(m.stagingDirPath, NodePath.join(dir, "ancestor.blob"), cached);
    }

    const detectedAtMs = Date.now();

    const metaPayload: Types.Mutable<typeof ConflictMetaSchema.Type> = {
      relativePath: c.normalizedRelativePath,
      reason,
      ancestor: anc,
      remote: remoteEntry,
      detectedAtMs,
    };

    const conflictRec: Types.Mutable<C.DesktopLocalMirrorWorkspaceConflict> = {
      relativePath: c.normalizedRelativePath,
      reason,
      localPath: c.localPath,
      conflictDirPath: dir,
      detectedAtMs,
    };

    S.setIf(metaPayload, "collidingPaths", collidingPaths);
    S.setIf(conflictRec, "collidingPaths", collidingPaths ? [...collidingPaths] : undefined);
    await rt.writeJson(NodePath.join(dir, "conflict.json"), m.stagingDirPath, metaPayload);
    m.conflicts.set(c.normalizedRelativePath, conflictRec);
    m.state = "conflict";
    options.diagnostics?.record({ kind: "conflict-held", reason, conflictCount: m.conflicts.size });
    emitState();
  };

  const fetchAndHold = async (
    m: ActiveMirror,
    rel: string,
    reason: Rec.ThreeWayConflictReason,
    missingReason?: Rec.ThreeWayConflictReason,
  ) => {
    const f = await fetchFile(m, rel);
    await hold(
      m,
      rel,
      !f.ok && f.code === "not-found" && missingReason ? missingReason : reason,
      f.ok ? toFileSnap(f) : null,
      f.ok ? f.bytes : undefined,
    );
  };

  const recordSkipLink = (
    m: ActiveMirror,
    rel: string,
    reason: C.LocalMirrorSkippedSymlinkReason,
  ) => {
    const k = FsT.canonicalizeLocalMirrorPath(rel);
    m.skippedSymlinks.set(k, { relativePath: k, reason });

    if (reason === "symlinks_unsupported") m.notices.add(SYMLINKS_NOTICE);

    return false as const;
  };

  const applySkippedLarge = (
    m: ActiveMirror,
    list: readonly C.LocalMirrorSkippedLargeFile[],
    keepRemote?: Map<string, Rec.LocalMirrorEntrySnapshot>,
  ) => {
    m.skippedLarge.clear();

    for (const s of list) {
      const k = FsT.canonicalizeLocalMirrorPath(s.relativePath);
      const anc = m.ancestor.get(k);

      if (keepRemote && anc?.kind === "file") keepRemote.set(k, anc);
      else if (!m.ancestor.has(k)) m.skippedLarge.set(k, { ...s, relativePath: k });
    }
  };

  const checkCaseCollision = async (
    m: ActiveMirror,
    rel: string,
    remoteEntry: Rec.LocalMirrorEntrySnapshot,
    bytes?: Uint8Array,
  ) => {
    const col = (await rt.ensureCaps()).caseSensitive
      ? null
      : (FsT.findCaseCollidingSibling(rel, m.ancestor.keys()) ??
        (await FsT.findDiskCaseCollidingSibling(m.localPath, rel)));

    if (col === null) return false;
    await hold(m, rel, "case-conflict", remoteEntry, bytes, [col, rel].sort());

    return true;
  };

  // Audit 3 H1: re-verify local disk state immediately before destructive/overwriting local mutation.
  const verifyLocal = async (localPath: string, expected: Rec.LocalMirrorEntrySnapshot | null) => {
    try {
      const st = await NodeFSP.lstat(localPath).catch((e) =>
        e instanceof Error && errnoCode(e) === "ENOENT" ? null : Promise.reject(e),
      );

      const cur: Rec.LocalMirrorEntrySnapshot | null = !st
        ? null
        : st.isDirectory()
          ? { kind: "dir", mtimeMs: st.mtimeMs }
          : st.isSymbolicLink()
            ? { kind: "symlink", target: await NodeFSP.readlink(localPath), mtimeMs: st.mtimeMs }
            : st.isFile()
              ? ((await readFile(localPath, expected))?.snapshot ?? null)
              : null;

      return Rec.localMirrorEntriesEqual(cur, expected);
    } catch {
      return false;
    }
  };

  const safeDeleteLocal = async (m: ActiveMirror, c: ChildOk, isDir: boolean) => {
    try {
      await S.assertSafeLocalChildPath(m.localPath, c.localPath);

      if (await S.removeEntryIfPresent(c.localPath, isDir)) {
        m.ancestor.delete(c.normalizedRelativePath);

        return true;
      }
    } catch {}

    return false;
  };

  const deleteVerifiedLocal = async (
    m: ActiveMirror,
    c: ChildOk,
    anc: Rec.LocalMirrorEntrySnapshot | null,
  ) =>
    (await verifyLocal(c.localPath, anc))
      ? safeDeleteLocal(m, c, false)
      : (await hold(m, c.normalizedRelativePath, "modify-delete-local"), false);

  const pullVerifiedLocal = async (
    m: ActiveMirror,
    c: ChildOk,
    anc: Rec.LocalMirrorEntrySnapshot | null,
    f: RemoteFileOk,
    remoteEntry: Rec.LocalMirrorEntrySnapshot = toFileSnap(f),
  ) => {
    if (await checkCaseCollision(m, c.normalizedRelativePath, remoteEntry, f.bytes)) return false;

    if (!(await verifyLocal(c.localPath, anc))) {
      await hold(m, c.normalizedRelativePath, "divergent-edit", toFileSnap(f), f.bytes);

      return false;
    }

    return writeLocalFile(m, c, f).then(
      () => true,
      () => false,
    );
  };

  const ensureLocalDir = async (m: ActiveMirror, rel: string) => {
    const c = child(m, rel);

    if (
      !c.ok ||
      (await checkCaseCollision(m, c.normalizedRelativePath, { kind: "dir", mtimeMs: Date.now() }))
    )
      return false;

    try {
      await S.assertSafeLocalChildPath(m.localPath, c.localPath);
      await S.mkdirp(c.localPath);
      m.ancestor.set(c.normalizedRelativePath, { kind: "dir", mtimeMs: Date.now() });
      attachWatcher(m, c.localPath);

      return true;
    } catch {
      return false;
    }
  };

  const applyIncomingSymlink = async (m: ActiveMirror, rel: string, rawTarget: string) => {
    if (Filter.isExcludedLocalMirrorPath(rel, m.filterOverrides)) return false;
    const c = child(m, rel);

    if (!c.ok) return false;

    const v = FsT.validatePortableSymlinkTarget({
      linkRelativePath: c.normalizedRelativePath,
      rawTarget,
    });

    if (!v.ok) return recordSkipLink(m, c.normalizedRelativePath, v.reason);

    if (
      await checkCaseCollision(m, c.normalizedRelativePath, {
        kind: "symlink",
        target: v.portableTarget,
        mtimeMs: Date.now(),
      })
    )
      return false;

    if (!(await rt.ensureCaps()).supportsSymlinks)
      return recordSkipLink(m, c.normalizedRelativePath, "symlinks_unsupported");

    try {
      await S.assertSafeLocalChildPath(m.localPath, c.localPath);
      await S.mkdirp(NodePath.dirname(c.localPath));

      if (!(await S.assertSafeIncomingSymlinkTarget(m.localPath, c.localPath, v.portableTarget)))
        return recordSkipLink(m, c.normalizedRelativePath, "escapes_root");
    } catch {
      return recordSkipLink(m, c.normalizedRelativePath, "escapes_root");
    }

    const stage = NodePath.join(
      NodePath.dirname(c.localPath),
      `.wino-stage-${NodeCrypto.randomUUID()}`,
    );

    try {
      await NodeFSP.symlink(v.portableTarget, stage);
      await FsT.renameWithRetry(stage, c.localPath, {
        ...options.renameOptions,
        platform: rt.platform,
      });
    } catch (e) {
      await NodeFSP.unlink(stage).catch(() => undefined);

      if (e instanceof Error && FsT.isSymlinkUnsupportedError(e))
        return recordSkipLink(m, c.normalizedRelativePath, "symlinks_unsupported");
      throw e;
    }

    m.skippedSymlinks.delete(c.normalizedRelativePath);
    m.ancestor.set(c.normalizedRelativePath, {
      kind: "symlink",
      target: v.portableTarget,
      mtimeMs: (await NodeFSP.lstat(c.localPath)).mtimeMs,
    });

    return true;
  };

  const closeWatchers = async (m: ActiveMirror) => {
    for (const h of m.dirWatchers.values()) await Promise.resolve(h.close()).catch(() => undefined);
    m.dirWatchers.clear();
  };

  const attachWatcher = (m: ActiveMirror, dir: string) => {
    if (m.stopped || m.dirWatchers.has(dir)) return;

    const scheduleLocal = (rel?: string) => {
      if (
        rel &&
        !m.needsFullLocalScan &&
        m.pendingLocalPaths.size < 32 &&
        /^[\x00-\x7f]+$/.test(rel)
      )
        m.pendingLocalPaths.add(rel);
      else m.needsFullLocalScan = true;

      if (!m.localSyncQueued) {
        m.localSyncQueued = true;
        rt.enqueue(m, () => syncLocalToRemote(m));
      }
    };

    m.dirWatchers.set(
      dir,
      watcher.watchDirectory(dir, (ev: Watch.WorkspaceWatchEvent) => {
        if (!isLive(m) || m.hydratingBackground) return;

        if (ev.kind === "change") {
          if (isIgnoredLocalMirrorFileName(ev.fileName)) return;

          const rel = FsT.canonicalizeLocalMirrorPath(
            NodePath.relative(m.localPath, NodePath.join(dir, ev.fileName)),
          );

          if (
            !rel ||
            rel === ".." ||
            rel.startsWith("../") ||
            Filter.isExcludedLocalMirrorPath(rel, m.filterOverrides)
          )
            return;
          m.safetyScanScheduler?.markActivity();
          scheduleLocal(rel);
        } else {
          options.diagnostics?.recordWatcherOverflow(ev.reason);

          if (m.safetyScanScheduler)
            void rt.track(m.safetyScanScheduler.triggerReconcile("overflow"));
          else scheduleLocal();
        }
      }),
    );
  };

  const syncWatchers = async (m: ActiveMirror) => {
    if (!isLive(m)) return;
    attachWatcher(m, m.localPath);
    const active = new Set([m.localPath]);

    for (const d of (await S.walkCleanTree(m.localPath, m.filterOverrides)).dirs) {
      active.add(d.abs);
      attachWatcher(m, d.abs);
    }

    for (const [d, h] of m.dirWatchers)
      if (!active.has(d)) {
        m.dirWatchers.delete(d);
        await Promise.resolve(h.close()).catch(() => undefined);
      }
  };

  const commitMirror = async (m: ActiveMirror, watch = false) => {
    await persistDb(m);

    if (watch) await syncWatchers(m);
    emitState();
  };

  const haltOnBreaker = (m: ActiveMirror, t: Safety.LocalMirrorCircuitBreakerTrigger) => {
    m.circuitBreaker = {
      ...t,
      sampleDeletedPaths: t.deletedPaths.slice(0, 10),
      triggeredAtMs: Date.now(),
    };
    m.breakerDeletedPaths = new Set(t.deletedPaths);
    m.state = "halted";
    m.lastError =
      t.kind === "root-emptied"
        ? `Sync halted: ${t.direction === "local-to-remote" ? "Local Mirror root" : "Remote workspace"} became empty (0 of ${t.ancestorFileCount} files).`
        : `Sync paused: ${t.deletedFileCount} of ${t.ancestorFileCount} files (${Math.round(t.ratio * 100)}%) were deleted locally.`;
    emitState();
  };

  const execRemoteOp = async (
    m: ActiveMirror,
    op: Rec.WorkspaceReconcileOp,
    mode: "reconcile" | "local-sync",
  ): Promise<"ok" | "mutated" | "disconnected" | "read-only" | "needs-reconcile"> => {
    const denied = async (resp: Response) => {
      if (resp.status !== 403 || !(await rt.conn.inspectForbiddenScopeNarrowing(resp)))
        return false;
      rt.conn.markReadOnly(m.environmentId);
      syncReadOnly(m.environmentId);

      return true;
    };

    const commitPush = async (
      rel: string,
      snap: Rec.LocalMirrorFileSnapshot,
      bytes: Uint8Array,
    ) => {
      m.ancestor.set(rel, snap);
      await cacheBlob(m, snap.sha256, bytes);

      return "mutated" as const;
    };

    if (op.kind === "push-file") {
      if (m.conflicts.has(op.relativePath)) return "ok";
      const c = child(m, op.relativePath);
      const loaded = c.ok ? await readFile(c.localPath, op.local) : null;

      if (!c.ok || !loaded) return "ok";

      const put = await uploadFile(
        m,
        c.normalizedRelativePath,
        op.expectedSha256,
        loaded.snapshot.executable,
        loaded.bytes,
      );

      if (!put) return "disconnected";

      if (put.ok) return commitPush(c.normalizedRelativePath, loaded.snapshot, loaded.bytes);

      if (await denied(put)) return "read-only";

      if (put.status === 409) {
        if (mode === "local-sync") return "needs-reconcile";
        const f = await fetchFile(m, c.normalizedRelativePath);

        if (
          f.ok &&
          f.sha256 === loaded.snapshot.sha256 &&
          f.executable === loaded.snapshot.executable
        )
          return commitPush(c.normalizedRelativePath, loaded.snapshot, loaded.bytes);
        await hold(
          m,
          c.normalizedRelativePath,
          !f.ok && f.code === "not-found" ? "modify-delete-local" : "divergent-edit",
          f.ok ? toFileSnap(f) : null,
          f.ok ? f.bytes : undefined,
        );
      }

      return "ok";
    }

    if (op.kind === "delete-remote-file" || op.kind === "delete-remote-symlink") {
      if (m.conflicts.has(op.relativePath)) return "ok";

      const del = await authedFetch({
        environmentId: m.environmentId,
        method: "DELETE",
        path: S.buildFileApiPath(m.workspaceRoot, op.relativePath),
        headers: {
          "If-Match":
            op.kind === "delete-remote-file" ? op.expectedSha256 : C.LOCAL_MIRROR_IF_MATCH_NONE,
        },
      });

      if (!del) return "disconnected";

      if (del.ok || del.status === 404) return (m.ancestor.delete(op.relativePath), "mutated");

      if (await denied(del)) return "read-only";

      if (op.kind === "delete-remote-file" && del.status === 409) {
        if (mode === "local-sync") return "needs-reconcile";
        // Audit 3 M3: fetch remote bytes + metadata on DELETE 409 so conflict diff has accurate remote state.
        await fetchAndHold(m, op.relativePath, "modify-delete-remote");
      }

      return "ok";
    }

    if (
      (op.kind === "push-symlink" && m.conflicts.has(op.relativePath)) ||
      (op.kind === "rename-remote" &&
        (m.conflicts.has(op.fromRelativePath) || m.conflicts.has(op.toRelativePath)))
    )
      return "ok";

    let body: C.LocalMirrorOpsRequest;

    if (op.kind === "create-remote-dir")
      body = { op: "mkdir", workspaceRoot: m.workspaceRoot, relativePath: op.relativePath };
    else if (op.kind === "delete-remote-dir")
      body = { op: "rmdir", workspaceRoot: m.workspaceRoot, relativePath: op.relativePath };
    else if (op.kind === "push-symlink")
      body = {
        op: "symlink",
        workspaceRoot: m.workspaceRoot,
        relativePath: op.relativePath,
        target: op.local.target,
      };
    else if (op.kind === "rename-remote")
      body = {
        op: "rename",
        workspaceRoot: m.workspaceRoot,
        fromRelativePath: op.fromRelativePath,
        toRelativePath: op.toRelativePath,
        expectedFromSha256: op.expectedFromSha256,
      };
    else return "ok";
    const res = await postJson(m.environmentId, C.LOCAL_MIRROR_OPS_ROUTE, body);

    if (!res) return "disconnected";

    if (res.status === 200) {
      if (op.kind === "delete-remote-dir") m.ancestor.delete(op.relativePath);
      else if (op.kind === "rename-remote") {
        m.ancestor.delete(op.fromRelativePath);
        m.ancestor.set(op.toRelativePath, op.local);
      } else
        m.ancestor.set(
          op.relativePath,
          op.kind === "create-remote-dir" ? { kind: "dir", mtimeMs: Date.now() } : op.local,
        );

      return "mutated";
    }

    if (await denied(res)) return "read-only";

    return op.kind === "rename-remote" && res.status === 409 && mode === "local-sync"
      ? "needs-reconcile"
      : "ok";
  };

  const reconcileManifest = async (
    m: ActiveMirror,
    confirmed?: {
      readonly kind: C.DesktopLocalMirrorCircuitBreakerKind;
      readonly direction: C.DesktopLocalMirrorCircuitBreakerDirection;
      readonly deletedPaths: ReadonlySet<string>;
    },
  ): Promise<boolean> => {
    if (!isLive(m) || (m.circuitBreaker && !confirmed)) return false;

    if (m.hydratingBackground) return true;
    const loaded = await loadManifest(m);

    if (!loaded.ok) {
      if (loaded.disconnected) m.pendingLocalChanges = await countPending(m);
      [m.state, m.lastError] = [
        loaded.disconnected ? "disconnected" : "error",
        loaded.disconnected ? "Disconnected while reconciling Local Mirror." : loaded.message,
      ];
      emitState();

      return false;
    }

    const { manifest } = loaded;
    [m.readOnly, m.totalFiles] = [loaded.readOnly, manifest.totalFiles];
    m.safetyScanScheduler?.updateFileCount(manifest.totalFiles);

    if (manifest.appliedFilter && !m.hasExplicitFilterOverrides)
      m.filterOverrides = Filter.normalizeLocalMirrorFilterOverrides(manifest.appliedFilter);

    for (const s of manifest.skippedSymlinks ?? []) recordSkipLink(m, s.relativePath, s.reason);
    const remoteTree = new Map<string, Rec.LocalMirrorEntrySnapshot>();

    for (const e of manifest.entries) {
      const rel = FsT.canonicalizeLocalMirrorPath(e.relativePath);

      if (Filter.isExcludedLocalMirrorPath(rel, m.filterOverrides)) continue;

      if (e.kind === "symlink") {
        const v = FsT.validatePortableSymlinkTarget({ linkRelativePath: rel, rawTarget: e.target });

        if (!v.ok) recordSkipLink(m, rel, v.reason);
        else remoteTree.set(rel, { kind: "symlink", target: v.portableTarget, mtimeMs: e.mtimeMs });
      } else remoteTree.set(rel, e);
    }

    applySkippedLarge(m, manifest.skippedLargeFiles, remoteTree);
    const { ops, trigger } = await scanAndPlan(m, remoteTree);

    const isConfirmed =
      confirmed &&
      trigger &&
      confirmed.kind === trigger.kind &&
      confirmed.direction === trigger.direction &&
      trigger.deletedPaths.every((p) => confirmed.deletedPaths.has(p));

    if (trigger && !isConfirmed && !(m.readOnly && trigger.direction === "local-to-remote")) {
      haltOnBreaker(m, trigger);

      return false;
    }

    for (const op of ops) {
      if (m.stopped) return false;

      if (REMOTE_MUT.has(op.kind)) {
        if (!m.readOnly) await execRemoteOp(m, op, "reconcile");
      } else if (op.kind === "create-local-dir") await ensureLocalDir(m, op.relativePath);
      else if (op.kind === "rename-local") {
        const [f, t] = [child(m, op.fromRelativePath), child(m, op.toRelativePath)];

        if (!f.ok || !t.ok) continue;

        if (
          !(await verifyLocal(f.localPath, m.ancestor.get(f.normalizedRelativePath) ?? null)) ||
          !(await verifyLocal(t.localPath, m.ancestor.get(t.normalizedRelativePath) ?? null))
        ) {
          await hold(m, f.normalizedRelativePath, "divergent-edit", op.remote);
          continue;
        }

        try {
          await S.assertSafeLocalChildPath(m.localPath, f.localPath);
          await S.assertSafeLocalChildPath(m.localPath, t.localPath);
          await S.mkdirp(NodePath.dirname(t.localPath));
          await FsT.renameCaseOnlyTwoStep(f.localPath, t.localPath, {
            ...options.renameOptions,
            platform: rt.platform,
          });
          m.ancestor.delete(f.normalizedRelativePath);
          m.ancestor.set(t.normalizedRelativePath, op.remote);
          m.conflicts.delete(f.normalizedRelativePath);
          m.conflicts.delete(t.normalizedRelativePath);
        } catch {}
      } else if (op.kind === "pull-file") {
        if (m.conflicts.has(op.relativePath)) continue;
        const c = child(m, op.relativePath);
        const f = c.ok ? await fetchFile(m, c.normalizedRelativePath) : null;

        if (
          c.ok &&
          f?.ok &&
          (await pullVerifiedLocal(
            m,
            c,
            m.ancestor.get(c.normalizedRelativePath) ?? null,
            f,
            op.remote,
          ))
        )
          await cacheBlob(m, f.sha256, f.bytes);
      } else if (op.kind === "pull-symlink") {
        if (!m.conflicts.has(op.relativePath))
          await applyIncomingSymlink(m, op.relativePath, op.remote.target);
      } else if (op.kind === "advance-ancestor") {
        if (op.entry === null) m.ancestor.delete(op.relativePath);
        else m.ancestor.set(op.relativePath, op.entry);
        await clearConflict(m, op.relativePath);
      } else if (op.kind === "delete-local-file" || op.kind === "delete-local-symlink") {
        if (m.conflicts.has(op.relativePath)) continue;
        const c = child(m, op.relativePath);

        if (c.ok) await deleteVerifiedLocal(m, c, m.ancestor.get(c.normalizedRelativePath) ?? null);
      } else if (op.kind === "delete-local-dir") {
        const c = child(m, op.relativePath);

        if (c.ok) await safeDeleteLocal(m, c, true);
      } else if (op.kind === "conflict") {
        const f = op.remote?.kind === "file" ? await fetchFile(m, op.relativePath) : null;
        await hold(m, op.relativePath, op.reason, op.remote, f?.ok ? f.bytes : undefined);
      }
    }

    await syncWatchers(m);
    await persistDb(m);
    m.pendingLocalChanges = await countPending(m);
    m.state = m.conflicts.size === 0 ? "synced" : "conflict";

    if (m.state === "synced") delete m.lastError;
    emitState();

    // Audit 3 M1: re-establish WS watch after successful reconcile if disconnected.
    if (!m.paused && !m.stopped && !watchSockets.isConnected(m.environmentId))
      void rt.track(watchSockets.subscribe(m.environmentId, m.watchId, m).catch(() => undefined));

    return true;
  };

  const pushLocalOps = async (
    m: ActiveMirror,
    ops: readonly Rec.WorkspaceReconcileOp[],
    fast: boolean,
  ) => {
    m.pendingLocalChanges = fast ? ops.length : ops.filter((o) => REMOTE_MUT.has(o.kind)).length;

    if (m.readOnly || rt.conn.isReadOnly(m.environmentId))
      return void ((m.readOnly = true), emitState());

    if (m.state === "disconnected" || rt.conn.isOffline(m.environmentId))
      return void ((m.state = "disconnected"), emitState());
    let [needsRec, mutated] = [false, false];

    for (const op of ops) {
      if (m.stopped) return;
      const step = await execRemoteOp(m, op, "local-sync");

      if (step === "disconnected" || step === "read-only") {
        if (step === "disconnected") m.state = "disconnected";
        else clearSyncedIfClean(m);

        if (!fast) m.pendingLocalChanges = await countPending(m);

        return emitState();
      }

      if (step === "mutated") mutated = true;
      else if (step === "needs-reconcile") needsRec = true;
    }

    if (mutated) {
      if (fast) {
        m.pendingLocalChanges = 0;
        clearSyncedIfClean(m);
        emitState();
        void rt.track(persistDb(m).catch(() => undefined));
      } else {
        await persistDb(m);
        m.pendingLocalChanges = await countPending(m);
        clearSyncedIfClean(m);
        emitState();
      }
    }

    if (needsRec) await reconcileManifest(m);
  };

  const syncLocalToRemote = async (m: ActiveMirror) => {
    m.localSyncQueued = false;
    const queued = [...m.pendingLocalPaths];
    const fullScan = m.needsFullLocalScan || !queued.length || queued.length > 32;
    m.pendingLocalPaths.clear();
    m.needsFullLocalScan = false;

    if (!isLive(m) || m.paused || m.circuitBreaker) return;

    if (!fullScan) {
      const fastOps: Rec.WorkspaceReconcileOp[] = [];
      let fallback = false;

      for (const rel of queued) {
        if (m.conflicts.has(rel)) continue;
        const c = child(m, rel);

        if (!c.ok) continue;
        const st = await NodeFSP.lstat(c.localPath).catch(() => null);
        const anc = m.ancestor.get(c.normalizedRelativePath);

        if (!st) {
          if (anc) {
            fallback = true;
            break;
          }

          continue;
        }

        if (!st.isFile() || st.isSymbolicLink() || (anc && anc.kind !== "file")) {
          fallback = true;
          break;
        }

        const loaded = await readFile(c.localPath, anc);

        if (!loaded) continue;

        if (
          !anc ||
          anc.sha256 !== loaded.snapshot.sha256 ||
          anc.executable !== loaded.snapshot.executable
        )
          fastOps.push({
            kind: "push-file",
            relativePath: c.normalizedRelativePath,
            expectedSha256: anc ? anc.sha256 : C.LOCAL_MIRROR_IF_MATCH_NONE,
            local: loaded.snapshot,
          });
      }

      if (!fallback) {
        if (!fastOps.length) return void options.diagnostics?.recordEchoAbsorbed();

        return pushLocalOps(m, fastOps, true);
      }
    }

    await syncWatchers(m);
    const { ops, trigger } = await scanAndPlan(m, m.ancestor);

    if (!ops.length) {
      options.diagnostics?.recordEchoAbsorbed();

      if (m.pendingLocalChanges) {
        m.pendingLocalChanges = 0;
        emitState();
      }

      return;
    }

    if (
      trigger &&
      !m.readOnly &&
      !rt.conn.isReadOnly(m.environmentId) &&
      m.state !== "disconnected" &&
      !rt.conn.isOffline(m.environmentId)
    )
      return haltOnBreaker(m, trigger);
    await pushLocalOps(m, ops, false);
  };

  const applyIncomingFile = async (m: ActiveMirror, rel: string, remote: RemoteFileOk) => {
    if (m.stopped || Filter.isExcludedLocalMirrorPath(rel, m.filterOverrides)) return;
    const c = child(m, rel);

    if (!c.ok) return;
    const anc = m.ancestor.get(c.normalizedRelativePath) ?? null;
    const local = await readFile(c.localPath, anc);
    const snap = toFileSnap(remote);

    const act = Rec.reconcileThreeWayEntry({
      ancestor: anc,
      local: local?.snapshot ?? null,
      remote: snap,
    });

    if (act.kind === "advance-ancestor") {
      m.ancestor.set(c.normalizedRelativePath, snap);
      await clearConflict(m, c.normalizedRelativePath);
      await cacheBlob(m, remote.sha256, remote.bytes);
      clearSyncedIfClean(m);
      await commitMirror(m);
    } else if (act.kind === "conflict")
      await hold(m, c.normalizedRelativePath, act.reason, snap, remote.bytes);
    else if (
      act.kind === "pull-file" &&
      !m.conflicts.has(c.normalizedRelativePath) &&
      (await pullVerifiedLocal(m, c, anc, remote, snap))
    ) {
      void rt.track(
        cacheBlob(m, remote.sha256, remote.bytes)
          .then(() => persistDb(m))
          .catch(() => undefined),
      );

      if (!m.dirWatchers.has(NodePath.dirname(c.localPath))) await syncWatchers(m);
      emitState();
    }
  };

  const watchSockets = S.createEnvWatchSocketManager<ActiveMirror>({
    createWebSocket: options.createWebSocket ?? S.wrapNativeWebSocket,
    resolveWsUrl: (envId, o) => rt.conn.resolveWebSocketUrl(envId, o),
    buildSubscribe: (m) =>
      JSON.stringify({
        type: "subscribe",
        watchId: m.watchId,
        workspaceRoot: m.workspaceRoot,
        supportsZstdDictDelta: true,
      }),
    onConnected: syncReadOnly,
    onAccessFailed: (envId, reason, message) => {
      if (reason === "offline") return;

      for (const m of mirrors.values())
        if (m.environmentId === envId) [m.state, m.lastError] = ["error", message];
      emitState();
    },
    onUnexpectedClose: (envId, code) => {
      rt.conn.markOffline(envId);

      if (code === 4401) {
        rt.conn.invalidateTicket(envId);

        return options.onSessionRevoked?.(envId);
      }

      for (const m of mirrors.values()) if (m.environmentId === envId) markDisconnected(m);
    },
    onReconnectTick: (envId) => rt.track(reconnectEnvironment(envId, false)),
    reconnectBaseDelayMs: options.wsReconnectBaseDelayMs,
    onMessage: (_envId, subs, msg) => {
      if (msg.type !== "delta" && msg.type !== "invalidate" && msg.type !== "rescan_required")
        return;
      const m = subs.get(msg.watchId);

      if (!m || m.stopped || m.circuitBreaker || m.paused) return;

      if (msg.type === "rescan_required") {
        options.diagnostics?.recordWatcherOverflow(msg.reason);

        if (m.safetyScanScheduler)
          void rt.track(m.safetyScanScheduler.triggerReconcile("overflow"));
        else rt.enqueue(m, async () => void (await reconcileManifest(m)));

        return;
      }

      m.safetyScanScheduler?.markActivity();

      if (msg.type === "delta") {
        rt.enqueue(m, async () => {
          const bytes = await S.decodeVerifiedWsDeltaBytes(msg, async (baseSha) => {
            const cached = await S.readOptionalBytes(
              NodePath.join(m.ancestorBlobsDirPath, baseSha),
            );

            if (cached) return cached;
            const c = child(m, msg.relativePath);
            const local = c.ok ? await S.readOptionalBytes(c.localPath) : null;

            return local && S.sha256Hex(local) === baseSha ? local : null;
          });

          if (bytes) {
            options.diagnostics?.record({
              kind: "inline-delta",
              fileCount: 1,
              bytesTransferred: bytes.byteLength,
            });

            return applyIncomingFile(m, msg.relativePath, {
              ok: true,
              bytes,
              sha256: msg.sha256,
              executable: msg.executable,
              mtimeMs: msg.mtimeMs,
            });
          }

          const f = await fetchFile(m, msg.relativePath);

          if (f.ok) await applyIncomingFile(m, msg.relativePath, f);
        });

        return;
      }

      if (Filter.isExcludedLocalMirrorPath(msg.relativePath, m.filterOverrides)) return;
      const c = child(m, msg.relativePath);

      if (!c.ok) return;
      rt.enqueue(m, async () => {
        const rel = c.normalizedRelativePath;

        if (msg.kind === "deleted") {
          const hadSkipped = m.skippedLarge.delete(rel);
          const anc = m.ancestor.get(rel) ?? null;

          if (!anc) return void (hadSkipped && emitState());

          if (anc.kind === "dir" || anc.kind === "symlink") {
            if (await safeDeleteLocal(m, c, anc.kind === "dir")) {
              m.conflicts.delete(rel);
              await commitMirror(m, anc.kind === "dir");
            }

            return;
          }

          const local = await readFile(c.localPath, anc);

          const act = Rec.reconcileThreeWayEntry({
            ancestor: anc,
            local: local?.snapshot ?? null,
            remote: null,
          });

          if (act.kind === "delete-local-file" && !m.conflicts.has(rel)) {
            if (await deleteVerifiedLocal(m, c, anc)) await commitMirror(m);
          } else if (act.kind === "advance-ancestor") {
            m.ancestor.delete(rel);
            await clearConflict(m, rel);
            clearSyncedIfClean(m);
            await commitMirror(m);
          } else if (act.kind === "conflict") await hold(m, rel, act.reason);
        } else if (msg.entryKind === "dir") {
          if (await ensureLocalDir(m, rel)) await commitMirror(m);
        } else if (msg.entryKind === "symlink" && msg.symlinkTarget !== undefined) {
          await applyIncomingSymlink(m, rel, msg.symlinkTarget);
          await commitMirror(m);
        } else if (
          msg.sizeBytes !== undefined &&
          msg.sizeBytes > C.LOCAL_MIRROR_DEFAULT_BULK_FILE_BYTES &&
          !m.ancestor.has(rel)
        ) {
          const skipped: Types.Mutable<C.LocalMirrorSkippedLargeFile> = {
            relativePath: rel,
            sizeBytes: msg.sizeBytes,
            mtimeMs: msg.mtimeMs ?? Date.now(),
          };

          S.setIf(skipped, "sha256", msg.sha256);
          m.skippedLarge.set(rel, skipped);
          emitState();
        } else {
          const f = await fetchFile(m, rel);

          if (!f.ok) return;
          m.skippedLarge.delete(rel);
          await applyIncomingFile(m, rel, f);
        }
      });
    },
  });

  const openOk = (
    m: ActiveMirror,
    launchWave: 0 | 1,
    backgroundSyncing: boolean,
    hydrationSource: "warm" | "pack" | "standby-hit" | "standby-miss-cow",
  ): C.DesktopLocalMirrorOpenWorkspaceResult => {
    const s = toStatus(m);

    return {
      ok: true,
      localPath: m.localPath,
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
    input: C.DesktopLocalMirrorOpenWorkspaceInput,
  ): Promise<C.DesktopLocalMirrorOpenWorkspaceResult> => {
    if (!cacheDirsEnsured) {
      await Layout.ensureLocalMirrorCacheDirectories(options.cacheRoot, rt.platform);
      cacheDirsEnsured = true;
    }

    const paths = Layout.resolveWorkspaceMirrorCachePaths({
      cacheRoot: options.cacheRoot,
      ...input,
    });

    const existing = mirrors.get(paths.mirrorKey);

    if (existing) {
      if (input.projectId) {
        existing.projectId = input.projectId;
        standbyPool.recordProjectActivity(input.projectId);
      }

      if (input.filterOverrides !== undefined) {
        existing.filterOverrides = Filter.normalizeLocalMirrorFilterOverrides(
          input.filterOverrides,
        );
        existing.hasExplicitFilterOverrides = true;
      }

      if (
        input.filterOverrides !== undefined ||
        existing.state !== "synced" ||
        existing.paused ||
        existing.conflicts.size > 0 ||
        existing.circuitBreaker ||
        !watchSockets.isConnected(existing.environmentId)
      )
        await rt.enqueue(existing, async () => void (await reconcileManifest(existing)));

      return openOk(existing, 1, false, "warm");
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
    if (!dirExists && ancRaw !== null) await S.rmQuiet(paths.ancestorDbPath);

    const m: ActiveMirror = {
      ...paths,
      watchId: `m-${paths.mirrorKey.slice(0, 12)}`,
      environmentId: input.environmentId,
      workspaceRoot: input.workspaceRoot,
      ancestor:
        dirExists && Option.isSome(ancDec)
          ? new Map(
              Object.entries(ancDec.value.entries).map(([k, v]) => [
                FsT.canonicalizeLocalMirrorPath(k),
                v,
              ]),
            )
          : new Map(),
      conflicts: new Map(),
      skippedSymlinks: new Map(),
      notices: new Set(),
      dirWatchers: new Map(),
      statCache: new Map(),
      paused: false,
      stopped: false,
      skippedLarge: new Map(),
      filterOverrides: input.filterOverrides
        ? Filter.normalizeLocalMirrorFilterOverrides(input.filterOverrides)
        : C.DEFAULT_LOCAL_MIRROR_FILTER_OVERRIDES,
      hasExplicitFilterOverrides: input.filterOverrides !== undefined,
      readOnly: rt.conn.isReadOnly(input.environmentId),
      pendingLocalChanges: 0,
      circuitBreaker: null,
      breakerDeletedPaths: null,
      state: "syncing",
      queue: Promise.resolve(),
      localSyncQueued: false,
      pendingLocalPaths: new Set(),
      needsFullLocalScan: false,
      hydratingBackground: false,
    };

    S.setIf(m, "projectId", input.projectId);
    S.setIf(m, "commitSha", input.baseCommitSha);

    const warmStandby = () => {
      if (
        !m.projectId ||
        m.stopped ||
        m.pendingLocalChanges > 0 ||
        m.conflicts.size > 0 ||
        m.circuitBreaker
      )
        return;
      standbyPool.scheduleReplenish({
        projectId: m.projectId,
        environmentId: m.environmentId,
        sourceWorkspaceRoot: m.workspaceRoot,
        sourceLocalPath: m.localPath,
        ancestor: new Map(m.ancestor),
        baseCommitSha: m.commitSha,
        baseManifestRev: m.manifestRev,
      });
    };

    for (const d of await S.readDirs(paths.conflictDirPath)) {
      if (!d.isDirectory()) continue;
      const entryDir = NodePath.join(paths.conflictDirPath, d.name);
      const meta = await S.readJson(NodePath.join(entryDir, "conflict.json"), decodeConflictMeta);
      const c = meta ? child(m, meta.relativePath) : null;

      if (meta && c?.ok) {
        const rec: Types.Mutable<C.DesktopLocalMirrorWorkspaceConflict> = {
          relativePath: c.normalizedRelativePath,
          reason: meta.reason,
          localPath: c.localPath,
          conflictDirPath: entryDir,
        };

        S.setIf(rec, "collidingPaths", meta.collidingPaths ? [...meta.collidingPaths] : undefined);
        S.setIf(rec, "detectedAtMs", meta.detectedAtMs);
        m.conflicts.set(c.normalizedRelativePath, rec);
      }
    }

    mirrors.set(m.mirrorKey, m);
    let launchWave: 0 | 1 = 1;
    let backgroundSyncing = false;
    let source: "warm" | "pack" | "standby-hit" | "standby-miss-cow" = "pack";

    if (dirExists && Option.isSome(ancDec)) {
      source = "warm";

      if (!(await reconcileManifest(m)))
        return S.fail(
          m.state === "disconnected" ? "no-access" : "sync-failed",
          m.lastError ?? "Failed to reconcile workspace Local Mirror.",
        );
    } else {
      const caps = await rt.ensureCaps();

      const sb =
        input.projectId && !dirExists
          ? await standbyPool.hydrateWorktree({
              projectId: input.projectId,
              environmentId: m.environmentId,
              workspaceRoot: m.workspaceRoot,
              targetLocalPath: m.localPath,
              ancestor: m.ancestor,
              targetCommitSha: input.targetCommitSha,
              fallbackSibling: findCleanSibling(input.environmentId, input.projectId, m.mirrorKey),
              fetchDelta: (r) => postJson(m.environmentId, C.LOCAL_MIRROR_WORKTREE_DELTA_ROUTE, r),
              onFileBlobPatched: (sha, b) => cacheBlob(m, sha, b),
            })
          : null;

      if (sb?.ok) {
        source = sb.hydrationSource;
        m.readOnly = rt.conn.isReadOnly(input.environmentId);
        applySkippedLarge(m, sb.skippedLargeFileEntries);
        S.setIf(m, "commitSha", sb.targetCommitSha);
        S.setIf(m, "manifestRev", sb.targetManifestRev);
        m.state = "synced";
        void rt.track(deferCall(() => persistDb(m)));
      } else {
        let preflightWarmWave1Shards: number | undefined;

        if (!input.proceedDespiteSafetyValve) {
          const pre = await loadManifest(m, true);

          if (!pre.ok) {
            mirrors.delete(m.mirrorKey);

            return S.mapHttpStatusError(
              pre.disconnected ? null : pre.status,
              "Remote workspace was not found.",
              pre.message,
            );
          }

          preflightWarmWave1Shards = pre.preflightWarmWave1Shards;

          if (pre.manifest.appliedFilter && !m.hasExplicitFilterOverrides)
            m.filterOverrides = Filter.normalizeLocalMirrorFilterOverrides(
              pre.manifest.appliedFilter,
            );

          const sv: C.LocalMirrorSafetyValveSummary = pre.manifest.safetyValve ?? {
            exceeded:
              pre.manifest.totalFiles > C.LOCAL_MIRROR_SAFETY_VALVE_MAX_FILES ||
              pre.manifest.totalBytes > C.LOCAL_MIRROR_SAFETY_VALVE_MAX_BYTES,
            totalFiles: pre.manifest.totalFiles,
            totalBytes: pre.manifest.totalBytes,
            maxFiles: C.LOCAL_MIRROR_SAFETY_VALVE_MAX_FILES,
            maxBytes: C.LOCAL_MIRROR_SAFETY_VALVE_MAX_BYTES,
            topDirectories: [],
          };

          if (sv.exceeded)
            return (
              mirrors.delete(m.mirrorKey),
              {
                ok: false,
                code: "safety-valve-exceeded",
                message: `Workspace has ${sv.totalFiles.toLocaleString()} files (${Math.round(sv.totalBytes / (1024 * 1024))} MB), exceeding the Local Mirror safety limit.`,
                safetyValve: sv,
              }
            );
        }

        const hydrated = await packHydrator.hydrateWorkspace({
          openSessionId: input.openSessionId ?? NodeCrypto.randomUUID(),
          environmentId: m.environmentId,
          workspaceRoot: m.workspaceRoot,
          localPath: m.localPath,
          stagingDirPath: m.stagingDirPath,
          ancestor: m.ancestor,
          target: input,
          caseSensitive: caps.caseSensitive,
          supportsExecBit: caps.supportsExecBit,
          filterOverrides: m.filterOverrides,
          sendFilterQueryParams: m.hasExplicitFilterOverrides,
          preflightWarmWave1Shards,
          renameOptions: options.renameOptions,
          preserveExistingDirTo: dirExists
            ? NodePath.join(
                options.cacheRoot,
                ".meta",
                "recovery",
                `preserved-${m.mirrorKey.slice(0, 8)}-${rt.now()}`,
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
            const wasBg = m.hydratingBackground;
            m.hydratingBackground = false;

            if (!wasBg || !isLive(m)) return;
            await rt.enqueue(m, async () => {
              if (!isLive(m)) return;
              await persistDb(m);
              await syncWatchers(m);
              // Audit 3 C1: catch up any local edits made during background hydration BEFORE warming standby.
              await syncLocalToRemote(m);

              if (m.state !== "disconnected" && !m.pendingLocalChanges) {
                clearSyncedIfClean(m);

                if (m.state === "synced") warmStandby();
              }

              emitState();
            });
          },
          onBackgroundError: (msg) => {
            m.hydratingBackground = false;
            m.lastError = msg;
            emitState();
          },
        });

        if (!hydrated.ok) {
          mirrors.delete(m.mirrorKey);

          return hydrated;
        }

        if (hydrated.preservedDir)
          m.notices.add(
            `Previous local mirror directory had a missing or corrupt ancestor database and was preserved in ${hydrated.preservedDir}.`,
          );

        if (hydrated.appliedFilter && !m.hasExplicitFilterOverrides)
          m.filterOverrides = Filter.normalizeLocalMirrorFilterOverrides(hydrated.appliedFilter);
        m.totalFiles = hydrated.totalFiles;
        applySkippedLarge(m, hydrated.skippedLargeFileEntries);

        for (const s of hydrated.skippedSymlinks) recordSkipLink(m, s.relativePath, s.reason);

        for (const l of hydrated.symlinks) await applyIncomingSymlink(m, l.relativePath, l.target);
        m.readOnly = rt.conn.isReadOnly(input.environmentId);
        [launchWave, backgroundSyncing, m.hydratingBackground] = [
          hydrated.launchWave,
          hydrated.backgroundSyncing,
          hydrated.backgroundSyncing,
        ];
        m.state = m.conflicts.size > 0 ? "conflict" : backgroundSyncing ? "syncing" : "synced";
        void rt.track(deferCall(() => persistDb(m)));

        if (!backgroundSyncing && !m.conflicts.size) warmStandby();
      }
    }

    const finalize = (async () => {
      await syncWatchers(m);
      await watchSockets.subscribe(m.environmentId, m.watchId, m);

      if (!m.safetyScanScheduler && isLive(m))
        m.safetyScanScheduler = Watch.createWorkspaceSafetyScanScheduler({
          initialFileCount: m.totalFiles ?? m.ancestor.size,
          onReconcile: async () => {
            if (!isLive(m) || m.paused || m.hydratingBackground) return;
            await rt.enqueue(m, async () => {
              if (isLive(m) && !m.paused) await reconcileManifest(m);
            });
          },
        });
      emitState();
    })().catch(() => undefined);

    if (m.ancestor.size <= 512) await finalize;
    else rt.track(finalize);

    return openOk(m, launchWave, backgroundSyncing, source);
  };

  // Audit 3 M5: cancel hydrator, mark stopped, drain queue, THEN remove files.
  const stopMirror = async (input: C.DesktopLocalMirrorStopMirrorInput) => {
    const key = Layout.resolveWorkspaceMirrorKey(input.environmentId, input.workspaceRoot);
    const m = mirrors.get(key);

    if (!m) return;
    m.stopped = true;
    packHydrator.cancelWorkspace(m.environmentId, m.workspaceRoot);
    mirrors.delete(key);
    m.safetyScanScheduler?.dispose();
    await closeWatchers(m);
    watchSockets.unsubscribe(m.environmentId, m.watchId, true);
    await m.queue.catch(() => undefined);

    if (input.removeFiles)
      await Promise.all([S.rmQuiet(m.localPath), S.rmQuiet(NodePath.dirname(m.ancestorDbPath))]);
    emitState();
  };

  const reconnectEnvironment = async (
    envId: C.EnvironmentId,
    sleepWake: boolean,
  ): Promise<boolean> => {
    if (disposed) return false;
    const list = [...mirrors.values()].filter((m) => m.environmentId === envId && !m.stopped);

    if (!list.length) return true;
    watchSockets.closeEnv(envId);
    let ok = true;

    for (const m of list) {
      if (sleepWake && m.safetyScanScheduler) {
        await m.safetyScanScheduler.triggerReconcile("sleep_wake");

        if (m.state === "disconnected" || m.state === "error") ok = false;
      } else
        await rt.enqueue(m, async () => {
          if (!(await reconcileManifest(m))) ok = false;
        });
    }

    if (ok)
      for (const m of list)
        await watchSockets.subscribe(envId, m.watchId, m, { forceRefresh: true });

    return ok;
  };

  const withBreaker = (
    i: C.DesktopLocalMirrorCircuitBreakerActionInput,
    verb: string,
    fn: (
      m: ActiveMirror,
      active: C.DesktopLocalMirrorCircuitBreaker,
    ) => Promise<C.DesktopLocalMirrorCircuitBreakerActionResult>,
  ): Promise<C.DesktopLocalMirrorCircuitBreakerActionResult> => {
    const m = getMirror(i.environmentId, i.workspaceRoot);

    const none = () =>
      S.fail("not-found" as const, `No active Local Mirror circuit breaker to ${verb}.`);

    return !m?.circuitBreaker
      ? Promise.resolve(none())
      : runQueued<C.DesktopLocalMirrorCircuitBreakerActionResult>(
          m,
          S.fail("sync-failed", `Mass delete ${verb} did not complete.`),
          async () => (m.circuitBreaker ? fn(m, m.circuitBreaker) : none()),
        );
  };

  const materializeInMirror = async (
    m: ActiveMirror,
    c: ChildOk,
    f: RemoteFileOk,
  ): Promise<C.DesktopLocalMirrorMaterializeFileResult> => {
    await writeAndCache(m, c, f);
    m.skippedLarge.delete(c.normalizedRelativePath);
    await commitMirror(m, true);

    return {
      ok: true,
      localPath: c.localPath,
      sha256: f.sha256,
      executable: f.executable,
      sizeBytes: f.bytes.byteLength,
      reusedWorkspaceMirror: true,
    };
  };

  const lifecycle = S.createRouteLifecycle({
    conn: rt.conn,
    ws: watchSockets,
    listItems: () => [...mirrors.values()],
    syncReadOnly,
    markDisconnected,
    reconnectEnv: reconnectEnvironment,
    emit: emitState,
  });

  return {
    openWorkspace,
    cancelOpenWorkspace: packHydrator.cancel,
    openWorkspaceNow: packHydrator.openNow,
    resolveFileInActiveMirror: async (
      i: C.DesktopLocalMirrorMaterializeFileInput,
    ): Promise<C.DesktopLocalMirrorMaterializeFileResult | null> => {
      const m = getMirror(i.environmentId, i.workspaceRoot);

      if (!m) return null;
      const c = child(m, i.relativePath);

      if (!c.ok) return S.fail("blocked", `Blocked remote file path (${c.reason}).`);

      if (Filter.isExcludedLocalMirrorPath(c.normalizedRelativePath, m.filterOverrides))
        return null;
      const local = await readFile(c.localPath, m.ancestor.get(c.normalizedRelativePath));

      if (local) {
        if (m.skippedLarge.delete(c.normalizedRelativePath)) emitState();

        return { ok: true, localPath: c.localPath, ...local.snapshot, reusedWorkspaceMirror: true };
      }

      const f = await packHydrator.runPriorityFetch(
        m.environmentId,
        m.workspaceRoot,
        c.normalizedRelativePath,
        () => fetchFile(m, c.normalizedRelativePath),
      );

      return f.ok ? materializeInMirror(m, c, f) : f;
    },
    downloadSkippedFile: async (
      i: C.DesktopLocalMirrorDownloadSkippedFileInput,
    ): Promise<C.DesktopLocalMirrorMaterializeFileResult> => {
      const m = getMirror(i.environmentId, i.workspaceRoot);

      if (!m) return S.fail("not-found", "No active Local Mirror exists for this workspace.");
      const c = child(m, i.relativePath);

      if (!c.ok) return S.fail("blocked", `Blocked remote file path (${c.reason}).`);
      const f = await fetchFile(m, c.normalizedRelativePath);

      return f.ok ? materializeInMirror(m, c, f) : f;
    },
    stopMirror,
    pauseMirror: async (i: C.DesktopLocalMirrorPauseMirrorInput) => {
      const m = getMirror(i.environmentId, i.workspaceRoot);

      if (!m || m.paused) return Boolean(m);
      [m.paused, m.state] = [true, "paused"];
      await closeWatchers(m);
      watchSockets.unsubscribe(m.environmentId, m.watchId, false);
      options.diagnostics?.record({ kind: "pause", reason: "user" });
      emitState();

      return true;
    },
    resumeMirror: async (i: C.DesktopLocalMirrorResumeMirrorInput) => {
      const m = getMirror(i.environmentId, i.workspaceRoot);

      if (!m || !m.paused) return Boolean(m);
      [m.paused, m.state] = [false, "syncing"];
      options.diagnostics?.record({ kind: "resume", reason: "user" });
      emitState();
      await rt.enqueue(m, async () => {
        await reconcileManifest(m);
        await syncWatchers(m);
        await watchSockets.subscribe(m.environmentId, m.watchId, m);
        emitState();
      });

      return true;
    },
    getMirrorState: (i: C.DesktopLocalMirrorGetMirrorStateInput) => {
      const m = getMirror(i.environmentId, i.workspaceRoot);

      return m ? toStatus(m) : null;
    },
    listMirrors,
    ...lifecycle,
    listConflicts: (i: C.DesktopLocalMirrorListConflictsInput) => [
      ...(getMirror(i.environmentId, i.workspaceRoot)?.conflicts.values() ?? []),
    ],
    getConflictDiff: async (
      i: C.DesktopLocalMirrorConflictDiffInput,
    ): Promise<C.DesktopLocalMirrorConflictDiffResult> => {
      const m = getMirror(i.environmentId, i.workspaceRoot);

      if (!m) return S.fail("not-found", "No active Local Mirror found for this workspace.");
      const c = child(m, i.relativePath);
      const rel = c.ok ? c.normalizedRelativePath : i.relativePath;
      const conflict = m.conflicts.get(rel);

      if (!conflict) return S.fail("not-found", `No held conflict found for '${rel}'.`);

      const [meta, localBytes, remoteBytes, ancFile] = await Promise.all([
        S.readJson(NodePath.join(conflict.conflictDirPath, "conflict.json"), decodeConflictMeta),
        S.readOptionalBytes(conflict.localPath),
        S.readOptionalBytes(NodePath.join(conflict.conflictDirPath, "remote.blob")),
        S.readOptionalBytes(NodePath.join(conflict.conflictDirPath, "ancestor.blob")),
      ]);

      const a = m.ancestor.get(rel);

      const ancBytes =
        ancFile ??
        (a?.kind === "file"
          ? await S.readOptionalBytes(NodePath.join(m.ancestorBlobsDirPath, a.sha256))
          : null);

      const isBinary = [localBytes, remoteBytes, ancBytes].some((b) =>
        Boolean(b && Safety.isBinaryContent(b)),
      );

      const td = new TextDecoder("utf-8", { fatal: false });
      const dec = (b: Uint8Array | null) => (!isBinary && b ? td.decode(b) : null);

      const [localContent, remoteContent, ancestorContent] = [
        dec(localBytes),
        dec(remoteBytes),
        dec(ancBytes),
      ];

      const [ancE, remE] = [meta?.ancestor ?? a ?? null, meta?.remote ?? null];

      const pickSha = (b: Uint8Array | null, e: Rec.LocalMirrorEntrySnapshot | null) =>
        b ? S.sha256Hex(b) : e?.kind === "file" ? e.sha256 : null;

      return {
        ok: true,
        relativePath: rel,
        reason: conflict.reason,
        localExists: localBytes !== null,
        remoteExists: remoteBytes !== null || remE !== null,
        ancestorExists: ancBytes !== null || ancE !== null,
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
        localSha256: pickSha(localBytes, null),
        remoteSha256: pickSha(remoteBytes, remE),
        ancestorSha256: pickSha(ancBytes, ancE),
      };
    },
    resolveConflict: async (
      i: C.DesktopLocalMirrorResolveConflictInput,
    ): Promise<C.DesktopLocalMirrorResolveConflictResult> => {
      const m = getMirror(i.environmentId, i.workspaceRoot);

      if (!m) return S.fail("not-found", "No active Local Mirror found for this workspace.");

      return runQueued<C.DesktopLocalMirrorResolveConflictResult>(
        m,
        S.fail("sync-failed", "Conflict resolution did not complete."),
        async () => {
          const c = child(m, i.relativePath);
          const rel = c.ok ? c.normalizedRelativePath : i.relativePath;
          const conflict = m.conflicts.get(rel);

          if (!conflict || !c.ok)
            return S.fail("not-found", `No held conflict found for '${rel}'.`);
          const resolvedAction = Safety.normalizeConflictResolution(conflict.reason, i.action);

          if (resolvedAction === "keep-local") {
            const local = await readFile(c.localPath, m.ancestor.get(rel));

            const meta = await S.readJson(
              NodePath.join(conflict.conflictDirPath, "conflict.json"),
              decodeConflictMeta,
            );

            let expectedSha =
              meta?.remote?.kind === "file" ? meta.remote.sha256 : C.LOCAL_MIRROR_IF_MATCH_NONE;

            let resp: Response | null = null;

            if (local)
              resp = await uploadFile(
                m,
                rel,
                expectedSha,
                local.snapshot.executable,
                local.bytes,
                false,
              );
            else {
              if (expectedSha === C.LOCAL_MIRROR_IF_MATCH_NONE) {
                const f = await fetchFile(m, rel);

                if (f.ok) expectedSha = f.sha256;
              }

              if (expectedSha !== C.LOCAL_MIRROR_IF_MATCH_NONE)
                resp = await authedFetch({
                  environmentId: m.environmentId,
                  method: "DELETE",
                  path: S.buildFileApiPath(m.workspaceRoot, rel),
                  headers: { "If-Match": expectedSha },
                });
            }

            if (local || expectedSha !== C.LOCAL_MIRROR_IF_MATCH_NONE) {
              if (!resp) return S.fail("no-access", NO_ACCESS);

              // Audit 3 H4: never blindly overwrite newer remote edits on 409; refresh hold and return conflict-changed.
              if (resp.status === 409) {
                await fetchAndHold(
                  m,
                  rel,
                  local === null ? "modify-delete-remote" : "divergent-edit",
                  "modify-delete-local",
                );

                return S.fail(
                  "conflict-changed",
                  "Remote file changed again while resolving conflict.",
                );
              }

              if (!resp.ok && (local || resp.status !== 404))
                return S.fail(
                  "sync-failed",
                  `Failed to ${local ? "upload local resolution" : "delete remote file"} (HTTP ${resp.status}).`,
                );
            }

            if (local) {
              m.ancestor.set(rel, local.snapshot);
              await cacheBlob(m, local.snapshot.sha256, local.bytes);
            } else m.ancestor.delete(rel);
          } else {
            const f = await fetchFile(m, rel);

            if (f.ok) await writeAndCache(m, c, f);
            else if (f.code === "not-found") await safeDeleteLocal(m, c, false);
            else return S.fail(f.code === "no-access" ? "no-access" : "sync-failed", f.message);
          }

          await clearConflict(m, rel);
          clearSyncedIfClean(m);
          await commitMirror(m, true);

          return { ok: true, relativePath: rel, resolvedAction };
        },
      );
    },
    confirmMassDelete: (i: C.DesktopLocalMirrorCircuitBreakerActionInput) =>
      withBreaker(i, "confirm", async (m, active) => {
        const scope = {
          kind: active.kind,
          direction: active.direction,
          deletedPaths: m.breakerDeletedPaths ?? new Set(active.sampleDeletedPaths),
        };

        clearBreaker(m, "syncing");
        emitState();

        return (await reconcileManifest(m, scope))
          ? { ok: true }
          : S.fail(
              toStatus(m).state === "disconnected" ? "no-access" : "sync-failed",
              m.lastError ?? "Failed to propagate confirmed deletions.",
            );
      }),
    abortMassDelete: (i: C.DesktopLocalMirrorCircuitBreakerActionInput) =>
      withBreaker(i, "abort", async (m, active) => {
        const loaded = await loadManifest(m);

        if (!loaded.ok)
          return S.fail(
            loaded.disconnected ? "no-access" : "sync-failed",
            loaded.disconnected ? NO_ACCESS : loaded.message,
          );

        const remoteFiles = new Set(
          loaded.manifest.entries.flatMap((e) => {
            if (e.kind !== "file") return [];
            const p = FsT.canonicalizeLocalMirrorPath(e.relativePath);

            return Filter.isExcludedLocalMirrorPath(p, m.filterOverrides) ? [] : [p];
          }),
        );

        if (active.direction === "local-to-remote") {
          const scanned = await scanLocal(m);

          for (const [rel, anc] of m.ancestor) {
            if (anc.kind !== "file" || scanned.tree.has(rel) || !remoteFiles.has(rel)) continue;
            const c = child(m, rel);
            const f = c.ok ? await fetchFile(m, c.normalizedRelativePath) : null;

            if (c.ok && f?.ok) await writeAndCache(m, c, f);
          }

          clearBreaker(m, m.conflicts.size > 0 ? "conflict" : "synced");
          await commitMirror(m, true);
        } else if (remoteFiles.size > 0) {
          clearBreaker(m, "syncing");
          await reconcileManifest(m);
        } else
          await stopMirror({
            environmentId: m.environmentId,
            workspaceRoot: m.workspaceRoot,
            removeFiles: false,
          });

        return { ok: true };
      }),
    authedFetch,
    hasActiveMirror: (envId: C.EnvironmentId, root: string) =>
      mirrors.has(Layout.resolveWorkspaceMirrorKey(envId, root)),
    findCleanSiblingForProject: findCleanSibling,
    flushPending: async () => {
      do {
        await Promise.all(rt.pendingWork);
        await packHydrator.awaitBackgroundWork();
        await standbyPool.awaitPendingReplenishments();
      } while (rt.pendingWork.size);
    },
    dispose: async () => {
      disposed = true;
      packHydrator.cancelAll();

      for (const m of mirrors.values()) {
        m.stopped = true;
        m.safetyScanScheduler?.dispose();
        await closeWatchers(m);
      }

      watchSockets.dispose();
      mirrors.clear();
      await ownedWatcher?.dispose().catch(() => undefined);
      await ownedScanner?.dispose().catch(() => undefined);

      if (ownsStandby) await standbyPool.dispose();
    },
  };
}
