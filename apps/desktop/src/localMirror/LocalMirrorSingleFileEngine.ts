// @effect-diagnostics globalTimers:off globalFetch:off globalDate:off nodeBuiltinImport:off -- Runs inside the Electron UtilityProcess sync engine outside Effect runtime.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { LOCAL_MIRROR_EXECUTABLE_HEADER, type EnvironmentId } from "@t3tools/contracts";
import type * as C from "@t3tools/contracts";
import * as FsT from "@t3tools/shared/localMirrorFsTranslation";
import { createNativeOrFallbackWorkspaceWatcher } from "@t3tools/shared/localMirrorNativeHelper";
import { isIgnoredLocalMirrorFileName } from "@t3tools/shared/localMirrorPath";
import type { WorkspaceWatchHandle, WorkspaceWatcher } from "@t3tools/shared/localMirrorWatcher";
import type * as Types from "effect/Types";
import {
  ensureLocalMirrorCacheDirectories,
  resolveSingleFileCachePaths,
} from "./LocalMirrorCacheLayout.ts";
import * as S from "./localMirrorShared.ts";

export interface LocalMirrorSingleFileEngineOptions extends S.MirrorEngineBaseOptions {
  readonly watcher?: WorkspaceWatcher | undefined;
  readonly onStatusChange?:
    | ((statuses: readonly C.DesktopLocalMirrorFileStatus[]) => void)
    | undefined;
}

interface TrackedFile {
  readonly key: string;
  readonly watchId: string;
  readonly environmentId: EnvironmentId;
  readonly workspaceRoot: string;
  readonly relativePath: string;
  readonly localPath: string;
  readonly ancestorFilePath: string;
  readonly conflictDirPath: string;
  readonly stagingDirPath: string;
  sha256: string;
  executable: boolean;
  sizeBytes: number;
  mtimeMs: number;
  readOnly: boolean;
  pendingLocalChanges: number;
  state: C.DesktopLocalMirrorFileSyncState;
  lastError?: string;
  queue: Promise<void>;
}

interface FileMeta {
  readonly sha256: string;
  readonly executable: boolean;
  readonly sizeBytes: number;
  readonly mtimeMs: number;
}

export function createLocalMirrorSingleFileEngine(options: LocalMirrorSingleFileEngineOptions) {
  const rt = S.createMirrorRuntime(options);
  const ownedWatcher = options.watcher ? null : createNativeOrFallbackWorkspaceWatcher();
  const watcher = options.watcher ?? ownedWatcher!;
  const filesRoot = NodePath.join(options.cacheRoot, "f");
  const tracked = new Map<string, TrackedFile>();

  const parentWatchers = new Map<
    string,
    { readonly handle: WorkspaceWatchHandle; readonly files: Map<string, TrackedFile> }
  >();

  let [cacheDirsEnsured, disposed] = [false, false];

  const syncReadOnly = (envId: EnvironmentId) => {
    const ro = rt.conn.isReadOnly(envId);

    for (const e of tracked.values()) if (e.environmentId === envId) e.readOnly = ro;
  };

  const listStatus = (): readonly C.DesktopLocalMirrorFileStatus[] =>
    [...tracked.values()].map((e) => {
      const out: Types.Mutable<C.DesktopLocalMirrorFileStatus> = {
        environmentId: e.environmentId,
        workspaceRoot: e.workspaceRoot,
        relativePath: e.relativePath,
        localPath: e.localPath,
        state: e.state,
        ancestorSha256: e.sha256,
        readOnly: e.readOnly,
        pendingLocalChanges: e.pendingLocalChanges,
      };

      S.setIf(out, "lastError", e.lastError);

      return out;
    });

  const emit = () => options.onStatusChange?.(listStatus());

  const setStatus = (e: TrackedFile, state: C.DesktopLocalMirrorFileSyncState, err?: string) => {
    e.state = state;

    if (err !== undefined) e.lastError = err;
    else delete e.lastError;
    emit();
  };

  const readLocal = async (e: TrackedFile) =>
    S.readLocalFile(e.localPath, (await rt.ensureCaps()).supportsExecBit, e.executable);

  const diverged = (local: Awaited<ReturnType<typeof S.readLocalFile>>, e: TrackedFile) =>
    local !== null &&
    (local.snapshot.sha256 !== e.sha256 || local.snapshot.executable !== e.executable);

  const saveAncestor = async (e: TrackedFile, m: FileMeta) => {
    [e.sha256, e.executable, e.sizeBytes, e.mtimeMs] = [
      m.sha256,
      m.executable,
      m.sizeBytes,
      m.mtimeMs,
    ];
    await rt.writeJson(e.ancestorFilePath, e.stagingDirPath, {
      environmentId: e.environmentId,
      workspaceRoot: e.workspaceRoot,
      relativePath: e.relativePath,
      localPath: e.localPath,
      ...m,
    });
  };

  const persistConflict = async (
    e: TrackedFile,
    bytes: Uint8Array | undefined,
    meta: FileMeta | string,
    err: string,
  ) => {
    await S.mkdirp(e.conflictDirPath);
    const blob = NodePath.join(e.conflictDirPath, "remote.blob");

    if (bytes) await rt.writeAtom(e.stagingDirPath, blob, bytes);
    else await NodeFSP.unlink(blob).catch(() => undefined);
    await rt.writeJson(NodePath.join(e.conflictDirPath, "remote.json"), e.stagingDirPath, meta);
    setStatus(e, "conflict", err);
  };

  const markDisconnected = async (e: TrackedFile) => {
    e.pendingLocalChanges = diverged(await readLocal(e).catch(() => null), e) ? 1 : 0;
    setStatus(e, "disconnected");
  };

  const fetchFile = async (envId: EnvironmentId, root: string, rel: string) => {
    const res = await rt.conn.authedFetch({
      environmentId: envId,
      method: "GET",
      path: S.buildFileApiPath(root, rel),
    });

    syncReadOnly(envId);

    if (!res.ok)
      return S.fail(
        res.reason === "offline" || res.reason === "network-error" ? "no-access" : "blocked",
        res.message,
      );
    const parsed = await S.fetchRemoteFileBytes(res.response, rel);

    return parsed.ok ? { ...parsed, readOnly: res.readOnly } : parsed;
  };

  const applyRemoteBytes = async (
    e: TrackedFile,
    r: { readonly bytes: Uint8Array } & Omit<FileMeta, "sizeBytes">,
  ) => {
    const caps = await rt.ensureCaps();
    const local = await S.readLocalFile(e.localPath, caps.supportsExecBit, e.executable);

    const meta: FileMeta = {
      sha256: r.sha256,
      executable: r.executable,
      sizeBytes: r.bytes.byteLength,
      mtimeMs: r.mtimeMs,
    };

    if (local && local.snapshot.sha256 === r.sha256 && local.snapshot.executable === r.executable) {
      await saveAncestor(e, meta);

      if (e.state !== "synced") setStatus(e, "synced");

      return;
    }

    if (diverged(local, e))
      return persistConflict(e, r.bytes, meta, "Concurrent remote and local edits detected.");

    const w = await rt.writeAtom(
      e.stagingDirPath,
      e.localPath,
      r.bytes,
      r.executable,
      caps.supportsExecBit,
      filesRoot,
    );

    await saveAncestor(e, { ...meta, mtimeMs: w.mtimeMs });
    setStatus(e, "synced");
  };

  const handleLocalChange = async (e: TrackedFile) => {
    if (disposed || !tracked.has(e.key) || e.state === "conflict") return;
    const local = await readLocal(e);

    if (!local) return;

    if (!diverged(local, e)) {
      if (e.pendingLocalChanges) {
        e.pendingLocalChanges = 0;
        emit();
      }

      return;
    }

    e.pendingLocalChanges = 1;

    if (e.readOnly || rt.conn.isReadOnly(e.environmentId))
      return void ((e.readOnly = true), emit());

    if (e.state === "disconnected" || rt.conn.isOffline(e.environmentId))
      return setStatus(e, "disconnected");
    setStatus(e, "syncing");

    const res = await rt.conn.authedFetch({
      environmentId: e.environmentId,
      method: "PUT",
      path: S.buildFileApiPath(e.workspaceRoot, e.relativePath),
      headers: {
        "If-Match": e.sha256,
        [LOCAL_MIRROR_EXECUTABLE_HEADER]: local.snapshot.executable ? "1" : "0",
        "Content-Type": "application/octet-stream",
      },
      body: local.bytes,
    });

    syncReadOnly(e.environmentId);

    if (!res.ok) {
      const off = res.reason === "offline" || res.reason === "network-error";

      return setStatus(
        e,
        off ? "disconnected" : "error",
        off ? "Disconnected while syncing local edit." : res.message,
      );
    }

    const { response } = res;

    if (response.status === 403 && (await rt.conn.inspectForbiddenScopeNarrowing(response))) {
      rt.conn.markReadOnly(e.environmentId);
      syncReadOnly(e.environmentId);

      return setStatus(e, "synced");
    }

    if (response.status === 409) {
      // Audit 3 L2: fetch current remote bytes on PUT 409 so remote.blob + remote.json stay populated.
      const fallback = await response.text().catch(() => "{}");
      const f = await fetchFile(e.environmentId, e.workspaceRoot, e.relativePath);

      return persistConflict(
        e,
        f.ok ? f.bytes : undefined,
        f.ok
          ? {
              sha256: f.sha256,
              executable: f.executable,
              sizeBytes: f.bytes.byteLength,
              mtimeMs: f.mtimeMs,
            }
          : fallback,
        "Remote file changed before local save could be uploaded.",
      );
    }

    if (!response.ok) return setStatus(e, "error", `Sync upload failed (HTTP ${response.status}).`);
    e.pendingLocalChanges = 0;
    await saveAncestor(e, {
      ...local.snapshot,
      sizeBytes: local.bytes.byteLength,
      mtimeMs: Date.now(),
    });
    setStatus(e, "synced");
  };

  const applyRemoteDelete = async (
    e: TrackedFile,
    local: Awaited<ReturnType<typeof S.readLocalFile>>,
    markSynced: boolean,
  ) => {
    if (local && local.snapshot.sha256 !== e.sha256)
      return setStatus(e, "conflict", "File was deleted remotely while modified locally.");

    if (local) {
      await S.assertSafeLocalChildPath(filesRoot, e.localPath);
      await NodeFSP.unlink(e.localPath).catch(() => undefined);
    }

    if (markSynced) setStatus(e, "synced");
  };

  const okFileResult = (e: TrackedFile): C.DesktopLocalMirrorMaterializeFileResult => ({
    ok: true,
    localPath: e.localPath,
    sha256: e.sha256,
    executable: e.executable,
    sizeBytes: e.sizeBytes,
    readOnly: e.readOnly,
  });

  const wsManager = S.createEnvWatchSocketManager<TrackedFile>({
    createWebSocket: options.createWebSocket ?? S.wrapNativeWebSocket,
    resolveWsUrl: (envId, o) => rt.conn.resolveWebSocketUrl(envId, o),
    buildSubscribe: (e) =>
      JSON.stringify({
        type: "subscribe",
        watchId: e.watchId,
        workspaceRoot: e.workspaceRoot,
        paths: [e.relativePath],
      }),
    onConnected: syncReadOnly,
    onUnexpectedClose: (envId, code) => {
      rt.conn.markOffline(envId);

      if (code === 4401) {
        rt.conn.invalidateTicket(envId);

        return options.onSessionRevoked?.(envId);
      }

      for (const e of tracked.values())
        if (e.environmentId === envId) rt.enqueue(e, () => markDisconnected(e));
    },
    onMessage: (_envId, subs, msg) => {
      if (msg.type !== "delta" && msg.type !== "invalidate" && msg.type !== "rescan_required")
        return;
      const e = subs.get(msg.watchId);

      if (!e || (msg.type !== "rescan_required" && msg.relativePath !== e.relativePath)) return;
      rt.enqueue(e, async () => {
        if (msg.type === "delta") {
          const bytes = await S.decodeVerifiedWsDeltaBytes(msg, async (baseSha) => {
            const local = await S.readOptionalBytes(e.localPath);

            return local && S.sha256Hex(local) === baseSha ? local : null;
          });

          if (bytes) return applyRemoteBytes(e, { ...msg, bytes });
        } else if (msg.type === "invalidate" && msg.kind === "deleted")
          return applyRemoteDelete(e, await readLocal(e), false);

        const f = await fetchFile(e.environmentId, e.workspaceRoot, e.relativePath);

        if (f.ok) await applyRemoteBytes(e, f);
      });
    },
  });

  const ensureParentWatcher = (e: TrackedFile) => {
    const parentDir = NodePath.dirname(e.localPath);
    let dir = parentWatchers.get(parentDir);

    if (!dir) {
      const files = new Map<string, TrackedFile>();

      const handle = watcher.watchDirectory(parentDir, (ev) => {
        if (disposed) return;

        if (ev.kind === "overflow") {
          for (const t of files.values()) rt.enqueue(t, () => handleLocalChange(t));

          return;
        }

        const name = FsT.canonicalizeLocalMirrorPath(NodePath.basename(ev.fileName));
        const m = !isIgnoredLocalMirrorFileName(name) ? files.get(name) : undefined;

        if (m) rt.enqueue(m, () => handleLocalChange(m));
      });

      dir = { handle, files };
      parentWatchers.set(parentDir, dir);
    }

    dir.files.set(FsT.canonicalizeLocalMirrorPath(NodePath.basename(e.localPath)), e);
  };

  const reconcileFile = async (e: TrackedFile): Promise<boolean> => {
    if (disposed || !tracked.has(e.key)) return false;

    const [f, local] = [
      await fetchFile(e.environmentId, e.workspaceRoot, e.relativePath),
      await readLocal(e).catch(() => null),
    ];

    if (!f.ok) {
      e.pendingLocalChanges = diverged(local, e) ? 1 : 0;

      if (f.code === "not-found") {
        await applyRemoteDelete(e, local, true);

        return true;
      }

      setStatus(e, f.code === "no-access" ? "disconnected" : "error", f.message);

      return false;
    }

    e.readOnly = f.readOnly;

    if (f.sha256 === e.sha256 && f.executable === e.executable && diverged(local, e)) {
      if (e.readOnly) {
        e.pendingLocalChanges = 1;
        setStatus(e, "synced");

        return true;
      }

      e.state = "syncing";
      await handleLocalChange(e);
      const cur = tracked.get(e.key);

      return cur?.state !== "disconnected" && cur?.state !== "error";
    }

    await applyRemoteBytes(e, f);

    if (e.state === "synced") {
      e.pendingLocalChanges = 0;
      emit();
    }

    return true;
  };

  const lifecycle = S.createRouteLifecycle({
    conn: rt.conn,
    ws: wsManager,
    listItems: () => [...tracked.values()],
    syncReadOnly,
    markDisconnected: (e) => rt.enqueue(e, () => markDisconnected(e)),
    reconnectEnv: async (envId) => {
      if (disposed) return false;
      const list = [...tracked.values()].filter((e) => e.environmentId === envId);

      if (!list.length) return true;
      wsManager.closeEnv(envId);
      let ok = true;

      for (const e of list)
        await rt.enqueue(e, async () => {
          if (!(await reconcileFile(e))) ok = false;
        });

      if (ok)
        for (const e of list)
          await wsManager.subscribe(envId, e.watchId, e, { forceRefresh: true });

      return ok;
    },
    emit,
  });

  return {
    materializeFile: async (
      input: C.DesktopLocalMirrorMaterializeFileInput,
    ): Promise<C.DesktopLocalMirrorMaterializeFileResult> => {
      if (!cacheDirsEnsured) {
        await ensureLocalMirrorCacheDirectories(options.cacheRoot, rt.platform);
        cacheDirsEnsured = true;
      }

      const paths = resolveSingleFileCachePaths({ cacheRoot: options.cacheRoot, ...input });

      if (!paths.ok) return S.fail("blocked", `Blocked remote file path (${paths.reason}).`);

      const f = await fetchFile(
        input.environmentId,
        input.workspaceRoot,
        paths.normalizedRelativePath,
      );

      if (!f.ok) return f;
      const existing = tracked.get(paths.ancestorKey);

      if (existing) {
        await rt.enqueue(existing, () => applyRemoteBytes(existing, f));

        return okFileResult(existing);
      }

      const w = await rt.writeAtom(
        paths.stagingDirPath,
        paths.localPath,
        f.bytes,
        f.executable,
        (await rt.ensureCaps()).supportsExecBit,
        filesRoot,
      );

      const entry: TrackedFile = {
        ...paths,
        key: paths.ancestorKey,
        watchId: `f-${paths.ancestorKey.slice(0, 12)}`,
        environmentId: input.environmentId,
        workspaceRoot: input.workspaceRoot,
        relativePath: paths.normalizedRelativePath,
        sha256: f.sha256,
        executable: f.executable,
        sizeBytes: f.bytes.byteLength,
        mtimeMs: w.mtimeMs,
        readOnly: f.readOnly,
        pendingLocalChanges: 0,
        state: "synced",
        queue: Promise.resolve(),
      };

      void rt.track(
        saveAncestor(entry, {
          sha256: f.sha256,
          executable: f.executable,
          sizeBytes: f.bytes.byteLength,
          mtimeMs: w.mtimeMs,
        }).catch(() => undefined),
      );
      tracked.set(entry.key, entry);
      ensureParentWatcher(entry);
      emit();

      if (!wsManager.subscribeFastIfOpen(entry.environmentId, entry.watchId, entry))
        void rt.track(
          wsManager.subscribe(entry.environmentId, entry.watchId, entry).catch(() => undefined),
        );

      return okFileResult(entry);
    },
    closeFile: async (input: C.DesktopLocalMirrorCloseFileInput) => {
      const paths = resolveSingleFileCachePaths({ cacheRoot: options.cacheRoot, ...input });
      const e = paths.ok ? tracked.get(paths.ancestorKey) : undefined;

      if (!e) return;
      tracked.delete(e.key);
      const parentDir = NodePath.dirname(e.localPath);
      const pw = parentWatchers.get(parentDir);

      if (pw) {
        pw.files.delete(FsT.canonicalizeLocalMirrorPath(NodePath.basename(e.localPath)));

        if (!pw.files.size) {
          parentWatchers.delete(parentDir);
          await Promise.resolve(pw.handle.close()).catch(() => undefined);
        }
      }

      wsManager.unsubscribe(e.environmentId, e.watchId, true);
      emit();
    },
    listStatus,
    ...lifecycle,
    flushPending: async () => {
      while (rt.pendingWork.size) await Promise.all(rt.pendingWork);
    },
    dispose: async () => {
      disposed = true;

      for (const pw of parentWatchers.values())
        await Promise.resolve(pw.handle.close()).catch(() => undefined);
      parentWatchers.clear();
      wsManager.dispose();
      tracked.clear();
      await ownedWatcher?.dispose().catch(() => undefined);
    },
  };
}
