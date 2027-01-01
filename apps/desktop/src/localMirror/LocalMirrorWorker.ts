// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch, effecttsgo/global-timers -- Electron UtilityProcess worker entry point (zero loopback listener).
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";
import Electron from "electron";

import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type * as C from "@t3tools/contracts/ipc";
import * as Predicate from "effect/Predicate";
import type {
  LocalMirrorMainToWorkerMessage,
  LocalMirrorWorkerNotifyMap,
  LocalMirrorWorkerRpcMap,
  LocalMirrorWorkerToMainMessage,
} from "./DesktopLocalMirror.ts";
import * as S from "./localMirrorShared.ts";
import { createLocalMirrorCacheManager, estimatePathSizeBytes } from "./LocalMirrorCacheManager.ts";
import { createLocalMirrorDiagnostics } from "./LocalMirrorDiagnostics.ts";
import { createLocalMirrorSingleFileEngine } from "./LocalMirrorSingleFileEngine.ts";
import {
  createLocalMirrorPrewarmCoordinator,
  createLocalMirrorStandbyPool,
} from "./LocalMirrorStandbyPool.ts";
import { createLocalMirrorWorkspaceEngine } from "./LocalMirrorWorkspaceEngine.ts";

const { q } = S;
const parentPort = process.parentPort;

if (!parentPort) throw new Error("LocalMirrorWorker must run inside an Electron UtilityProcess.");

const pendingAccess = new Map<
  string,
  {
    readonly environmentId: EnvironmentId;
    readonly resolve: (a: C.DesktopLocalMirrorAccessCredentials | null) => void;
  }
>();

const postToMain = (msg: LocalMirrorWorkerToMainMessage) => {
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Electron UtilityProcess parentPort IPC does not take a window targetOrigin.
  parentPort.postMessage(msg);
};

// Prefer Electron's Chromium network stack (HTTP/2 & HTTP/3 QUIC) inside UtilityProcess.
const electronFetch = (input: string | URL, init?: RequestInit) =>
  Electron?.net?.fetch
    ? Electron.net.fetch(Predicate.isString(input) ? input : input.toString(), init)
    : globalThis.fetch(input, init);

const cacheRoot = process.argv[2] || S.resolveLocalMirrorCacheRoot();

const requestAccess = (req: S.LocalMirrorAccessRequest) =>
  new Promise<C.DesktopLocalMirrorAccessCredentials | null>((resolve) => {
    const requestId = NodeCrypto.randomUUID();
    void (
      pendingAccess.set(requestId, { environmentId: req.environmentId, resolve }),
      postToMain({ type: "access-request", requestId, ...req })
    );
  });

const diagnostics = createLocalMirrorDiagnostics();
const pendingPurges = new Set<EnvironmentId>();

const onSessionRevoked = (environmentId: EnvironmentId) => {
  if (pendingPurges.has(environmentId)) return;
  pendingPurges.add(environmentId);
  void q(cm.purgeEnvironmentOnRevocation({ environmentId, reason: "revoked" })).finally(() =>
    pendingPurges.delete(environmentId),
  );
};

const isDirty = (s: string, p?: number) => s === "syncing" || s === "disconnected" || (p ?? 0) > 0;
const baseCfg = { cacheRoot, fetchFn: electronFetch, requestAccess, onSessionRevoked };
const standbyPool = createLocalMirrorStandbyPool({ cacheRoot });

const sf = createLocalMirrorSingleFileEngine({
  ...baseCfg,
  onStatusChange: (statuses) => {
    statuses.forEach(
      (s) =>
        void q(
          cm.updateSingleFileState({
            ...s,
            dirty: isDirty(s.state, s.pendingLocalChanges),
            conflictCount: s.state === "conflict" ? 1 : 0,
          }),
        ),
    );
    postToMain({ type: "status-change", statuses });
  },
});

const ws = createLocalMirrorWorkspaceEngine({
  ...baseCfg,
  standbyPool,
  diagnostics,
  onMirrorStateChange: (mirrors) => {
    mirrors.forEach(
      (m) =>
        void q(
          cm.updateMirrorState({
            ...m,
            dirty: isDirty(m.state, m.pendingLocalChanges),
            conflictCount: m.conflicts.length,
          }),
        ),
    );
    postToMain({ type: "mirror-state-change", mirrors });
  },
  onOpenProgress: (progress) => postToMain({ type: "open-progress", progress }),
});

const prewarm = createLocalMirrorPrewarmCoordinator({
  cacheRoot,
  authedFetch: ws.authedFetch,
  standbyPool,
  hasActiveMirror: ws.hasActiveMirror,
  findCleanSiblingForProject: ws.findCleanSiblingForProject,
  onProjectPrewarmed: async (info) =>
    void (
      await q(cm.recordOpen({ kind: "mirror", ...info })),
      await q(cm.updateMirrorState({ ...info, active: false }))
    ),
});

const cm = createLocalMirrorCacheManager({
  cacheRoot,
  onStopMirror: (i) => ws.stopMirror({ ...i, removeFiles: false }),
  onStopSingleFile: sf.closeFile,
  onStopEnvironmentSync: async (envId) => {
    prewarm.cancelPrewarm({ environmentId: envId, kind: "all" });
    [...pendingAccess].forEach(
      ([id, p]) => p.environmentId === envId && void (pendingAccess.delete(id), p.resolve(null)),
    );

    for (const m of ws.listMirrors())
      if (m.environmentId === envId) await q(ws.stopMirror({ ...m, removeFiles: false }));

    for (const f of sf.listStatus()) if (f.environmentId === envId) await q(sf.closeFile(f));
  },
});

void q(cm.initialize());

const evictionTimer = setInterval(
  () => void q(cm.runEvictionSweep({ trigger: "periodic" })),
  15 * 60 * 1000,
);

evictionTimer.unref();

const errMsg = (e: Error | string, fb: string) => (e instanceof Error ? e.message : fb);

const cSync = <T>(p: Promise<T>, msg: string) =>
  p.catch((e) => S.fail("sync-failed", errMsg(e, msg)));

const cPre = (p: Promise<C.DesktopLocalMirrorPrewarmResult>, msg: string) =>
  p.catch((e) => ({ status: "failed" as const, reason: errMsg(e, msg) }));

const orVal =
  <A, R>(fn: (i: A) => Promise<R>, fb: R) =>
  (i: A) =>
    fn(i).catch(() => fb);

const both = <T>(fn: (e: typeof ws | typeof sf) => Promise<T>) =>
  void q(Promise.all([fn(ws), fn(sf)]));

const ZERO_RM = { removed: false, action: "not-found" as const, reclaimedBytes: 0 };
const ZERO_CLR = { removedCount: 0, recycledCount: 0, skippedCount: 0, reclaimedBytes: 0 };

const rpcHandlers = {
  materializeFile: (i) =>
    cSync(
      (async () => {
        const res = (await ws.resolveFileInActiveMirror(i)) ?? (await sf.materializeFile(i));

        if (res.ok && res.reusedWorkspaceMirror !== true) {
          const p = S.resolveSingleFileCachePaths({ cacheRoot, ...i });

          if (p.ok)
            await q(
              cm.recordOpen({
                kind: "single-file",
                ...i,
                relativePath: p.normalizedRelativePath,
                localPath: res.localPath,
                ancestorMetaPath: p.ancestorFilePath,
                conflictDirPath: p.conflictDirPath,
                sizeBytes: res.sizeBytes,
              }),
            );
        }

        return res;
      })(),
      "Failed to materialize remote file.",
    ),
  downloadSkippedFile: (i) =>
    cSync(
      ws
        .downloadSkippedFile(i)
        .then((r) => (!r.ok && r.code === "not-found" ? sf.materializeFile(i) : r)),
      "Failed to download skipped file.",
    ),
  closeFile: async (i) =>
    void (await q(sf.closeFile(i).then(() => cm.updateSingleFileState({ ...i, active: false })))),
  listStatus: sf.listStatus,
  openWorkspace: (i) => (
    prewarm.cancelPrewarm({ environmentId: i.environmentId, kind: "all" }),
    cSync(
      (async () => {
        const res = await ws.openWorkspace(i);

        if (res.ok) {
          const p = S.resolveWorkspaceMirrorCachePaths({ cacheRoot, ...i });
          await q(
            cm.recordOpen({
              kind: "mirror",
              ...i,
              localPath: res.localPath,
              ancestorMetaPath: NodePath.dirname(p.ancestorDbPath),
              conflictDirPath: p.conflictDirPath,
              sizeBytes: await estimatePathSizeBytes(res.localPath),
            }),
          );
        }

        return res;
      })(),
      "Failed to materialize remote workspace.",
    )
  ),
  stopMirror: async (i) =>
    i.removeFiles === true
      ? void (await q(cm.removeMirror({ ...i, force: true })))
      : void (await q(ws.stopMirror(i)), await q(cm.updateMirrorState({ ...i, active: false }))),
  pauseMirror: orVal(ws.pauseMirror, false),
  resumeMirror: orVal(ws.resumeMirror, false),
  getDiagnostics: () => {
    const [mirrors, files] = [ws.listMirrors(), sf.listStatus()];

    return diagnostics.snapshot({
      activeMirrorCount: mirrors.length,
      activeSingleFileCount: files.length,
      activeConflictCount:
        mirrors.reduce((s, m) => s + m.conflicts.length, 0) +
        files.filter((f) => f.state === "conflict").length,
      totalSkippedLargeFiles: mirrors.reduce((s, m) => s + m.skippedLargeFiles, 0),
    });
  },
  getMirrorState: ws.getMirrorState,
  listMirrors: ws.listMirrors,
  listConflicts: ws.listConflicts,
  getConflictDiff: (i) =>
    ws
      .getConflictDiff(i)
      .catch((e) => S.fail("read-failed", errMsg(e, "Failed to read conflict diff."))),
  resolveConflict: (i) => cSync(ws.resolveConflict(i), "Failed to resolve conflict."),
  confirmMassDelete: (i) => cSync(ws.confirmMassDelete(i), "Failed to confirm mass delete."),
  abortMassDelete: (i) => cSync(ws.abortMassDelete(i), "Failed to abort mass delete."),
  pinMirror: orVal(cm.setPinned, false),
  removeMirror: orVal(cm.removeMirror, ZERO_RM),
  clearCache: orVal(cm.clearCache, ZERO_CLR),
  getCacheStats: (cap) =>
    cm.getCacheStats(cap !== undefined ? { configuredCapBytes: cap } : undefined),
  purgeEnvironment: cm.purgeEnvironmentOnRevocation,
  notifyWorktreeDeleted: (i) =>
    cm
      .notifyWorktreeDeleted(i)
      .then((r) => {
        const action = r.action === "protected" ? ("preserved-dirty" as const) : r.action;

        return "standbyPath" in r && r.standbyPath !== undefined
          ? { action, standbyPath: r.standbyPath }
          : { action };
      })
      .catch(() => ({ action: "not-found" as const })),
  prewarmProject: (i) => cPre(prewarm.prewarmProject(i), "Failed to pre-warm project."),
  prewarmWorktree: (i) => cPre(prewarm.prewarmWorktree(i), "Failed to pre-warm worktree."),
} satisfies {
  [M in keyof LocalMirrorWorkerRpcMap]: (
    i: LocalMirrorWorkerRpcMap[M][0],
  ) => LocalMirrorWorkerRpcMap[M][1] | Promise<LocalMirrorWorkerRpcMap[M][1]>;
};

const notifyHandlers = {
  configureCache: cm.updatePolicyConfig,
  cancelOpenWorkspace: (i) => ws.cancelOpenWorkspace(i.openSessionId),
  openWorkspaceNow: (i) => ws.openWorkspaceNow(i.openSessionId),
  notifyRouteChange: (i) => both((e) => e.handleRouteChange(i)),
  systemSuspend: () => (
    prewarm.cancelPrewarm({ kind: "all" }),
    both((e) => e.handleSystemSuspend())
  ),
  systemResume: () => both((e) => e.handleSystemResume()),
  cancelPrewarm: prewarm.cancelPrewarm,
  setPrewarmEnabled: prewarm.setEnabled,
} satisfies { [M in keyof LocalMirrorWorkerNotifyMap]: (i: LocalMirrorWorkerNotifyMap[M]) => void };

type RpcMethod = keyof LocalMirrorWorkerRpcMap;

type NotifyMethod = keyof LocalMirrorWorkerNotifyMap;

parentPort.on("message", (event) => {
  // SAFETY: DesktopLocalMirror main process only posts LocalMirrorMainToWorkerMessage payloads over parentPort.
  const msg = event.data as LocalMirrorMainToWorkerMessage;

  if (msg.type === "access-response") {
    const p = pendingAccess.get(msg.requestId);
    void (p && (pendingAccess.delete(msg.requestId), p.resolve(msg.access)));
  } else if (msg.type === "rpc") {
    // SAFETY: rpcHandlers maps every LocalMirrorWorkerRpcMap key to its typed handler.
    const fn = rpcHandlers[msg.method] as (
      arg: LocalMirrorWorkerRpcMap[RpcMethod][0],
    ) => LocalMirrorWorkerRpcMap[RpcMethod][1] | Promise<LocalMirrorWorkerRpcMap[RpcMethod][1]>;

    void Promise.resolve(fn(msg.input)).then((value) =>
      postToMain({ type: "rpc-result", rpcId: msg.rpcId, value }),
    );
  } else if (msg.type === "notify") {
    // SAFETY: notifyHandlers maps every LocalMirrorWorkerNotifyMap key to its typed handler.
    (notifyHandlers[msg.method] as (arg: LocalMirrorWorkerNotifyMap[NotifyMethod]) => void)(
      msg.input,
    );
  } else if (msg.type === "shutdown") {
    void (
      clearInterval(evictionTimer),
      prewarm.dispose(),
      [...pendingAccess.values()].forEach((p) => p.resolve(null)),
      pendingAccess.clear()
    );
    void q(
      Promise.all([sf.dispose(), ws.dispose(), standbyPool.dispose()]).then(() =>
        cm.runEvictionSweep({ trigger: "quit" }),
      ),
    ).finally(() => process.exit(0));
  }
});
