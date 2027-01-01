// oxlint-disable effecttsgo/global-date, effecttsgo/node-builtin-import -- Runs inside the Electron UtilityProcess sync engine outside Effect runtime.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { LOCAL_MIRROR_EXECUTABLE_HEADER } from "@t3tools/contracts/localMirror";
import type * as C from "@t3tools/contracts/ipc";
import * as FsT from "@t3tools/shared/localMirrorFsTranslation";
import { createNativeOrFallbackWorkspaceWatcher } from "@t3tools/shared/localMirrorNativeHelper";
import { isIgnoredLocalMirrorFileName } from "@t3tools/shared/localMirrorPath";
import type { WorkspaceWatchHandle, WorkspaceWatcher } from "@t3tools/shared/localMirrorWatcher";
import type * as Types from "effect/Types";
import * as S from "./localMirrorShared.ts";

const { join, dirname, basename } = NodePath;
const ensureDirs = S.ensureLocalMirrorCacheDirectories;
const sfPaths = S.resolveSingleFileCachePaths;
const { q } = S;
const canon = FsT.canonicalizeLocalMirrorPath;

export interface LocalMirrorSingleFileEngineOptions extends S.MirrorEngineBaseOptions {
  readonly watcher?: WorkspaceWatcher | undefined;
  readonly onStatusChange?: ((s: readonly C.DesktopLocalMirrorFileStatus[]) => void) | undefined;
}

type FileMeta = { sha256: string; executable: boolean; sizeBytes: number; mtimeMs: number };

const optStr = (): string | undefined => undefined;
const initSt = (): C.DesktopLocalMirrorFileSyncState => "synced";

const mkEntry = (
  p: Extract<ReturnType<typeof sfPaths>, { readonly ok: true }>,
  i: C.DesktopLocalMirrorMaterializeFileInput,
  m: FileMeta,
  readOnly: boolean,
) => ({
  key: p.ancestorKey,
  watchId: `f-${p.ancestorKey.slice(0, 12)}`,
  environmentId: i.environmentId,
  root: i.workspaceRoot,
  rel: p.normalizedRelativePath,
  abs: p.localPath,
  ancPath: p.ancestorFilePath,
  confDir: p.conflictDirPath,
  stage: p.stagingDirPath,
  ...m,
  readOnly,
  pendingLocalChanges: 0,
  state: initSt(),
  lastError: optStr(),
  queue: Promise.resolve(),
});

type TrackedFile = ReturnType<typeof mkEntry>;

export function createLocalMirrorSingleFileEngine(options: LocalMirrorSingleFileEngineOptions) {
  const rt = S.createMirrorRuntime(options);
  const ownedWatcher = options.watcher ? null : createNativeOrFallbackWorkspaceWatcher();
  const watcher = options.watcher ?? ownedWatcher!;
  const filesRoot = join(options.cacheRoot, "f");
  const tracked = new Map<string, TrackedFile>();

  const parentWatchers = new Map<
    string,
    { handle: WorkspaceWatchHandle; files: Map<string, TrackedFile> }
  >();

  let [cacheDirsEnsured, disposed] = [false, false];

  const listStatus = (): readonly C.DesktopLocalMirrorFileStatus[] =>
    [...tracked.values()].map((e) =>
      S.assignDefined<Types.Mutable<C.DesktopLocalMirrorFileStatus>>(
        {
          environmentId: e.environmentId,
          workspaceRoot: e.root,
          relativePath: e.rel,
          localPath: e.abs,
          state: e.state,
          ancestorSha256: e.sha256,
          readOnly: e.readOnly,
          pendingLocalChanges: e.pendingLocalChanges,
        },
        { lastError: e.lastError },
      ),
    );

  const emit = () => options.onStatusChange?.(listStatus());

  const setSt = (e: TrackedFile, s: C.DesktopLocalMirrorFileSyncState, err?: string) =>
    void (([e.state, e.lastError] = [s, err]), emit());

  const readLocal = async (e: TrackedFile) =>
    S.readLocalFile(e.abs, (await rt.ensureCaps()).supportsExecBit, e.executable);

  const diverged = (l: Awaited<ReturnType<typeof S.readLocalFile>>, e: TrackedFile) =>
    l !== null && (l.snapshot.sha256 !== e.sha256 || l.snapshot.executable !== e.executable);

  const saveAnc = (e: TrackedFile, m: FileMeta) => (
    ([e.sha256, e.executable, e.sizeBytes, e.mtimeMs] = [
      m.sha256,
      m.executable,
      m.sizeBytes,
      m.mtimeMs,
    ]),
    rt.writeJson(e.ancPath, e.stage, {
      environmentId: e.environmentId,
      workspaceRoot: e.root,
      relativePath: e.rel,
      localPath: e.abs,
      ...m,
    })
  );

  const holdConf = async (
    e: TrackedFile,
    bytes: Uint8Array | undefined,
    meta: FileMeta | string,
    err: string,
  ) => {
    await S.mkdirp(e.confDir);
    const blob = join(e.confDir, "remote.blob");
    await (bytes ? rt.writeAtom(e.stage, blob, bytes) : q(NodeFSP.unlink(blob)));
    await rt.writeJson(join(e.confDir, "remote.json"), e.stage, meta);
    setSt(e, "conflict", err);
  };

  const markOff = async (e: TrackedFile) =>
    void (
      (e.pendingLocalChanges = diverged(await readLocal(e).catch(() => null), e) ? 1 : 0),
      setSt(e, "disconnected")
    );

  const fetchFile = async (envId: EnvironmentId, root: string, rel: string) => {
    const res = await rt.conn.authedFetch(envId, "GET", S.buildFileApiPath(root, rel));
    bridge.syncRO(envId);

    if (!res.ok)
      return S.fail(
        res.reason === "offline" || res.reason === "network-error" ? "no-access" : "blocked",
        res.message,
      );
    const parsed = await S.fetchRemoteFileBytes(res.response, rel);

    return parsed.ok ? { ...parsed, readOnly: res.readOnly } : parsed;
  };

  const applyRemote = async (
    e: TrackedFile,
    r: { bytes: Uint8Array } & Omit<FileMeta, "sizeBytes">,
  ) => {
    const execBit = (await rt.ensureCaps()).supportsExecBit;
    const local = await S.readLocalFile(e.abs, execBit, e.executable);

    const meta: FileMeta = {
      sha256: r.sha256,
      executable: r.executable,
      sizeBytes: r.bytes.byteLength,
      mtimeMs: r.mtimeMs,
    };

    if (local && local.snapshot.sha256 === r.sha256 && local.snapshot.executable === r.executable)
      return void (await saveAnc(e, meta), e.state !== "synced" && setSt(e, "synced"));
    else if (diverged(local, e))
      return holdConf(e, r.bytes, meta, "Concurrent remote and local edits detected.");
    const w = await rt.writeAtom(e.stage, e.abs, r.bytes, r.executable, execBit, filesRoot);
    await saveAnc(e, { ...meta, mtimeMs: w.mtimeMs });
    setSt(e, "synced");
  };

  const handleLocal = async (e: TrackedFile) => {
    if (disposed || !tracked.has(e.key) || e.state === "conflict") return;
    const local = await readLocal(e);

    if (!local) return;
    else if (!diverged(local, e))
      return void (e.pendingLocalChanges && ((e.pendingLocalChanges = 0), emit()));
    e.pendingLocalChanges = 1;

    if (e.readOnly || rt.conn.isReadOnly(e.environmentId))
      return void ((e.readOnly = true), emit());
    else if (e.state === "disconnected" || rt.conn.isOffline(e.environmentId))
      return setSt(e, "disconnected");
    setSt(e, "syncing");

    const headers = {
      "If-Match": e.sha256,
      [LOCAL_MIRROR_EXECUTABLE_HEADER]: local.snapshot.executable ? "1" : "0",
      "Content-Type": "application/octet-stream",
    };

    const res = await rt.conn.authedFetch(
      e.environmentId,
      "PUT",
      S.buildFileApiPath(e.root, e.rel),
      { headers, body: local.bytes },
    );

    bridge.syncRO(e.environmentId);

    if (!res.ok) {
      const off = res.reason === "offline" || res.reason === "network-error";

      return setSt(
        e,
        off ? "disconnected" : "error",
        off ? "Disconnected while syncing." : res.message,
      );
    }

    const r = res.response;

    if (await rt.conn.checkScopeNarrowed(e.environmentId, r))
      return void (bridge.syncRO(e.environmentId), setSt(e, "synced"));
    else if (r.status === 409) {
      // Audit 3 L2: fetch current remote bytes on PUT 409 so remote.blob + remote.json stay populated.
      const fb = await r.text().catch(() => "{}");
      const f = await fetchFile(e.environmentId, e.root, e.rel);

      const m = f.ok
        ? {
            sha256: f.sha256,
            executable: f.executable,
            sizeBytes: f.bytes.byteLength,
            mtimeMs: f.mtimeMs,
          }
        : fb;

      return holdConf(e, f.ok ? f.bytes : undefined, m, "Remote file changed before local save.");
    } else if (!r.ok) return setSt(e, "error", `Sync upload failed (HTTP ${r.status}).`);
    e.pendingLocalChanges = 0;
    await saveAnc(e, { ...local.snapshot, sizeBytes: local.bytes.byteLength, mtimeMs: Date.now() });
    setSt(e, "synced");
  };

  const applyDel = async (
    e: TrackedFile,
    l: Awaited<ReturnType<typeof S.readLocalFile>>,
    synced: boolean,
  ) => {
    if (l && l.snapshot.sha256 !== e.sha256)
      return setSt(e, "conflict", "Deleted remotely while modified locally.");
    else if (l)
      void (await S.assertSafeLocalChildPath(filesRoot, e.abs), await q(NodeFSP.unlink(e.abs)));
    void (synced && setSt(e, "synced"));
  };

  const okRes = (e: TrackedFile): C.DesktopLocalMirrorMaterializeFileResult => ({
    ok: true,
    localPath: e.abs,
    sha256: e.sha256,
    executable: e.executable,
    sizeBytes: e.sizeBytes,
    readOnly: e.readOnly,
  });

  const reconcileFile = async (e: TrackedFile): Promise<boolean> => {
    if (disposed || !tracked.has(e.key)) return false;

    const [f, l] = [
      await fetchFile(e.environmentId, e.root, e.rel),
      await readLocal(e).catch(() => null),
    ];

    if (!f.ok) {
      e.pendingLocalChanges = diverged(l, e) ? 1 : 0;

      return f.code === "not-found"
        ? (await applyDel(e, l, true), true)
        : (setSt(e, f.code === "no-access" ? "disconnected" : "error", f.message), false);
    }

    e.readOnly = f.readOnly;

    if (f.sha256 === e.sha256 && f.executable === e.executable && diverged(l, e)) {
      if (e.readOnly) return ((e.pendingLocalChanges = 1), setSt(e, "synced"), true);
      e.state = "syncing";
      await handleLocal(e);
      const cur = tracked.get(e.key);

      return cur?.state !== "disconnected" && cur?.state !== "error";
    }

    await applyRemote(e, f);

    return (void (e.state === "synced" && ((e.pendingLocalChanges = 0), emit())), true);
  };

  const bridge = S.createEngineBridge<TrackedFile>({
    rt,
    options,
    listItems: () => [...tracked.values()],
    buildSubscribe: (e) =>
      JSON.stringify({
        type: "subscribe",
        watchId: e.watchId,
        workspaceRoot: e.root,
        paths: [e.rel],
      }),
    markDisconnected: (e) => rt.enqueue(e, () => markOff(e)),
    reconcileItem: async (e) => {
      let ok = false;

      return (await rt.enqueue(e, async () => void (ok = await reconcileFile(e))), ok);
    },
    isDisposed: () => disposed,
    emit,
    onMessage: (_envId, subs, msg) => {
      if (msg.type !== "delta" && msg.type !== "invalidate" && msg.type !== "rescan_required")
        return;
      const e = subs.get(msg.watchId);

      if (!e || (msg.type !== "rescan_required" && msg.relativePath !== e.rel)) return;
      rt.enqueue(e, async () => {
        if (msg.type === "delta") {
          const bytes = await S.decodeVerifiedWsDeltaBytes(msg, async (sha) => {
            const local = await S.readOptionalBytes(e.abs);

            return local && S.sha256Hex(local) === sha ? local : null;
          });

          if (bytes) return applyRemote(e, { ...msg, bytes });
        } else if (msg.type === "invalidate" && msg.kind === "deleted")
          return applyDel(e, await readLocal(e), false);
        const f = await fetchFile(e.environmentId, e.root, e.rel);
        void (f.ok && (await applyRemote(e, f)));
      });
    },
  });

  const watchParent = (e: TrackedFile) => {
    const dirPath = dirname(e.abs);
    let dir = parentWatchers.get(dirPath);

    if (!dir) {
      const files = new Map<string, TrackedFile>();

      const handle = watcher.watchDirectory(dirPath, (ev) => {
        if (disposed) return;
        else if (ev.kind === "overflow")
          return void [...files.values()].forEach((t) => rt.enqueue(t, () => handleLocal(t)));
        const name = canon(basename(ev.fileName));
        const m = !isIgnoredLocalMirrorFileName(name) ? files.get(name) : undefined;
        void (m && rt.enqueue(m, () => handleLocal(m)));
      });

      parentWatchers.set(dirPath, (dir = { handle, files }));
    }

    dir.files.set(canon(basename(e.abs)), e);
  };

  return {
    materializeFile: async (
      i: C.DesktopLocalMirrorMaterializeFileInput,
    ): Promise<C.DesktopLocalMirrorMaterializeFileResult> => {
      if (!cacheDirsEnsured)
        void (await ensureDirs(options.cacheRoot, rt.platform), (cacheDirsEnsured = true));
      const p = sfPaths({ cacheRoot: options.cacheRoot, ...i });

      if (!p.ok) return S.fail("blocked", `Blocked remote file path (${p.reason}).`);
      const f = await fetchFile(i.environmentId, i.workspaceRoot, p.normalizedRelativePath);

      if (!f.ok) return f;
      const ex = tracked.get(p.ancestorKey);

      if (ex) return (await rt.enqueue(ex, () => applyRemote(ex, f)), okRes(ex));

      const w = await rt.writeAtom(
        p.stagingDirPath,
        p.localPath,
        f.bytes,
        f.executable,
        (await rt.ensureCaps()).supportsExecBit,
        filesRoot,
      );

      const meta: FileMeta = {
        sha256: f.sha256,
        executable: f.executable,
        sizeBytes: f.bytes.byteLength,
        mtimeMs: w.mtimeMs,
      };

      const entry = mkEntry(p, i, meta, f.readOnly);
      void (
        rt.track(q(saveAnc(entry, meta))),
        tracked.set(entry.key, entry),
        watchParent(entry),
        emit()
      );
      void (
        !bridge.ws.subscribeFastIfOpen(entry.environmentId, entry.watchId, entry) &&
        rt.track(q(bridge.ws.subscribe(entry.environmentId, entry.watchId, entry)))
      );

      return okRes(entry);
    },
    closeFile: async (i: C.DesktopLocalMirrorCloseFileInput) => {
      const p = sfPaths({ cacheRoot: options.cacheRoot, ...i });
      const e = p.ok ? tracked.get(p.ancestorKey) : undefined;

      if (!e) return;
      tracked.delete(e.key);
      const dir = dirname(e.abs);
      const pw = parentWatchers.get(dir);

      if (pw) {
        pw.files.delete(canon(basename(e.abs)));

        if (!pw.files.size)
          void (parentWatchers.delete(dir), await q(Promise.resolve(pw.handle.close())));
      }

      void (bridge.ws.unsubscribe(e.environmentId, e.watchId, true), emit());
    },
    listStatus,
    ...bridge.lifecycle,
    flushPending: rt.flushPending,
    dispose: async () => {
      disposed = true;

      for (const pw of parentWatchers.values()) await q(Promise.resolve(pw.handle.close()));
      void (parentWatchers.clear(), bridge.ws.dispose(), tracked.clear());
      await q(Promise.resolve(ownedWatcher?.dispose()));
    },
  };
}
