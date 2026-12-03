// @effect-diagnostics nodeBuiltinImport:off globalFetch:off globalTimers:off -- Electron UtilityProcess worker entry point (zero loopback listener).
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";
import Electron from "electron";

import type * as C from "@t3tools/contracts";
import * as Predicate from "effect/Predicate";
import {
  resolveLocalMirrorCacheRoot,
  resolveSingleFileCachePaths,
  resolveWorkspaceMirrorCachePaths,
} from "./LocalMirrorCacheLayout.ts";
import { createLocalMirrorCacheManager, estimatePathSizeBytes } from "./LocalMirrorCacheManager.ts";
import { createLocalMirrorDiagnostics } from "./LocalMirrorDiagnostics.ts";
import { createLocalMirrorPrewarmCoordinator } from "./LocalMirrorPrewarmCoordinator.ts";
import { createLocalMirrorSingleFileEngine } from "./LocalMirrorSingleFileEngine.ts";
import { createLocalMirrorStandbyPool } from "./LocalMirrorStandbyPool.ts";
import { createLocalMirrorWorkspaceEngine } from "./LocalMirrorWorkspaceEngine.ts";
import type {
  LocalMirrorMainToWorkerMessage,
  LocalMirrorWorkerNotifyMap,
  LocalMirrorWorkerNotifyMethod,
  LocalMirrorWorkerRpcMap,
  LocalMirrorWorkerRpcMethod,
  LocalMirrorWorkerToMainMessage,
} from "./LocalMirrorWorkerProtocol.ts";
import { fail, type LocalMirrorAccessRequest } from "./localMirrorShared.ts";

const parentPort = process.parentPort;

if (!parentPort) throw new Error("LocalMirrorWorker must run inside an Electron UtilityProcess.");

const pendingAccess = new Map<
  string,
  {
    readonly environmentId: C.EnvironmentId;
    readonly resolve: (a: C.DesktopLocalMirrorAccessCredentials | null) => void;
  }
>();

const postToMain = (msg: LocalMirrorWorkerToMainMessage) => {
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Electron UtilityProcess parentPort IPC does not take a window targetOrigin.
  parentPort.postMessage(msg);
};

// Prefer Electron's Chromium network stack (HTTP/2 & HTTP/3 QUIC) inside UtilityProcess.
const electronFetch = (input: string | URL, init?: RequestInit) => {
  const netFetch = Electron?.net?.fetch;

  return netFetch
    ? netFetch(Predicate.isString(input) ? input : input.toString(), init)
    : globalThis.fetch(input, init);
};

const cacheRoot = process.argv[2] || resolveLocalMirrorCacheRoot();

const requestAccess = (req: LocalMirrorAccessRequest) =>
  new Promise<C.DesktopLocalMirrorAccessCredentials | null>((resolve) => {
    const requestId = NodeCrypto.randomUUID();
    pendingAccess.set(requestId, { environmentId: req.environmentId, resolve });
    postToMain({ type: "access-request", requestId, ...req });
  });

const diagnostics = createLocalMirrorDiagnostics();
const pendingPurges = new Set<C.EnvironmentId>();

const triggerRevocationPurge = (environmentId: C.EnvironmentId) => {
  if (pendingPurges.has(environmentId)) return;
  pendingPurges.add(environmentId);
  void cacheManager
    .purgeEnvironmentOnRevocation({ environmentId, reason: "revoked" })
    .catch(() => undefined)
    .finally(() => pendingPurges.delete(environmentId));
};

const isDirty = (state: string, pending?: number) =>
  state === "syncing" || state === "disconnected" || (pending ?? 0) > 0;

const singleFileEngine = createLocalMirrorSingleFileEngine({
  cacheRoot,
  fetchFn: electronFetch,
  requestAccess,
  onSessionRevoked: triggerRevocationPurge,
  onStatusChange: (statuses) => {
    for (const s of statuses)
      void cacheManager
        .updateSingleFileState({
          ...s,
          dirty: isDirty(s.state, s.pendingLocalChanges),
          conflictCount: s.state === "conflict" ? 1 : 0,
        })
        .catch(() => undefined);
    postToMain({ type: "status-change", statuses });
  },
});

const standbyPool = createLocalMirrorStandbyPool({ cacheRoot });

const workspaceEngine = createLocalMirrorWorkspaceEngine({
  cacheRoot,
  fetchFn: electronFetch,
  requestAccess,
  standbyPool,
  diagnostics,
  onSessionRevoked: triggerRevocationPurge,
  onMirrorStateChange: (mirrors) => {
    for (const m of mirrors)
      void cacheManager
        .updateMirrorState({
          ...m,
          dirty: isDirty(m.state, m.pendingLocalChanges),
          conflictCount: m.conflicts.length,
        })
        .catch(() => undefined);
    postToMain({ type: "mirror-state-change", mirrors });
  },
  onOpenProgress: (progress) => postToMain({ type: "open-progress", progress }),
});

const prewarmCoordinator = createLocalMirrorPrewarmCoordinator({
  cacheRoot,
  authedFetch: workspaceEngine.authedFetch,
  standbyPool,
  hasActiveMirror: workspaceEngine.hasActiveMirror,
  findCleanSiblingForProject: workspaceEngine.findCleanSiblingForProject,
  onProjectPrewarmed: async (info) => {
    await cacheManager.recordOpen({ kind: "mirror", ...info }).catch(() => undefined);
    await cacheManager.updateMirrorState({ ...info, active: false }).catch(() => undefined);
  },
});

const cacheManager = createLocalMirrorCacheManager({
  cacheRoot,
  onStopMirror: (input) => workspaceEngine.stopMirror({ ...input, removeFiles: false }),
  onStopSingleFile: singleFileEngine.closeFile,
  onStopEnvironmentSync: async (envId) => {
    prewarmCoordinator.cancelPrewarm({ environmentId: envId, kind: "all" });

    for (const [id, p] of pendingAccess)
      if (p.environmentId === envId) {
        pendingAccess.delete(id);
        p.resolve(null);
      }

    for (const m of workspaceEngine.listMirrors())
      if (m.environmentId === envId)
        await workspaceEngine.stopMirror({ ...m, removeFiles: false }).catch(() => undefined);

    for (const f of singleFileEngine.listStatus())
      if (f.environmentId === envId) await singleFileEngine.closeFile(f).catch(() => undefined);
  },
});

void cacheManager.initialize().catch(() => undefined);

const evictionTimer = setInterval(
  () => void cacheManager.runEvictionSweep({ trigger: "periodic" }).catch(() => undefined),
  15 * 60 * 1000,
);

evictionTimer.unref();

const errMsg = (e: Error | string, fallback: string) => (e instanceof Error ? e.message : fallback);

const catchSync = <T>(p: Promise<T>, msg: string) =>
  p.catch((e) => fail("sync-failed", errMsg(e, msg)));

const catchPrewarm = (p: Promise<C.DesktopLocalMirrorPrewarmResult>, msg: string) =>
  p.catch((e) => ({ status: "failed" as const, reason: errMsg(e, msg) }));

const bothEngines = <T>(fn: (e: typeof workspaceEngine | typeof singleFileEngine) => Promise<T>) =>
  void Promise.all([fn(workspaceEngine), fn(singleFileEngine)]).catch(() => undefined);

const rpcHandlers = {
  "materialize-file": (i) =>
    catchSync(
      (async () => {
        const res =
          (await workspaceEngine.resolveFileInActiveMirror(i)) ??
          (await singleFileEngine.materializeFile(i));

        if (res.ok && res.reusedWorkspaceMirror !== true) {
          const p = resolveSingleFileCachePaths({ cacheRoot, ...i });

          if (p.ok)
            await cacheManager
              .recordOpen({
                kind: "single-file",
                ...i,
                relativePath: p.normalizedRelativePath,
                localPath: res.localPath,
                ancestorMetaPath: p.ancestorFilePath,
                conflictDirPath: p.conflictDirPath,
                sizeBytes: res.sizeBytes,
              })
              .catch(() => undefined);
        }

        return res;
      })(),
      "Failed to materialize remote file.",
    ),
  "download-skipped-file": (i) =>
    catchSync(
      workspaceEngine
        .downloadSkippedFile(i)
        .then((r) => (!r.ok && r.code === "not-found" ? singleFileEngine.materializeFile(i) : r)),
      "Failed to download skipped file.",
    ),
  "close-file": async (i) => {
    await singleFileEngine
      .closeFile(i)
      .then(() => cacheManager.updateSingleFileState({ ...i, active: false }))
      .catch(() => undefined);
  },
  "list-status": () => singleFileEngine.listStatus(),
  "open-workspace": (i) => {
    prewarmCoordinator.cancelPrewarm({ environmentId: i.environmentId, kind: "all" });

    return catchSync(
      (async () => {
        const res = await workspaceEngine.openWorkspace(i);

        if (res.ok) {
          const p = resolveWorkspaceMirrorCachePaths({ cacheRoot, ...i });
          await cacheManager
            .recordOpen({
              kind: "mirror",
              ...i,
              localPath: res.localPath,
              ancestorMetaPath: NodePath.dirname(p.ancestorDbPath),
              conflictDirPath: p.conflictDirPath,
              sizeBytes: await estimatePathSizeBytes(res.localPath),
            })
            .catch(() => undefined);
        }

        return res;
      })(),
      "Failed to materialize remote workspace.",
    );
  },
  "stop-mirror": async (i) => {
    if (i.removeFiles === true)
      await cacheManager.removeMirror({ ...i, force: true }).catch(() => undefined);
    else {
      await workspaceEngine.stopMirror(i).catch(() => undefined);
      await cacheManager.updateMirrorState({ ...i, active: false }).catch(() => undefined);
    }
  },
  "pause-mirror": (i) => workspaceEngine.pauseMirror(i).catch(() => false),
  "resume-mirror": (i) => workspaceEngine.resumeMirror(i).catch(() => false),
  "get-diagnostics": () => {
    const [mirrors, files] = [workspaceEngine.listMirrors(), singleFileEngine.listStatus()];

    return diagnostics.snapshot({
      activeMirrorCount: mirrors.length,
      activeSingleFileCount: files.length,
      activeConflictCount:
        mirrors.reduce((s, m) => s + m.conflicts.length, 0) +
        files.filter((f) => f.state === "conflict").length,
      totalSkippedLargeFiles: mirrors.reduce((s, m) => s + m.skippedLargeFiles, 0),
    });
  },
  "get-mirror-state": workspaceEngine.getMirrorState,
  "list-mirrors": workspaceEngine.listMirrors,
  "list-conflicts": workspaceEngine.listConflicts,
  "get-conflict-diff": (i) =>
    workspaceEngine
      .getConflictDiff(i)
      .catch((e) => fail("read-failed", errMsg(e, "Failed to read conflict diff."))),
  "resolve-conflict": (i) =>
    catchSync(workspaceEngine.resolveConflict(i), "Failed to resolve conflict."),
  "confirm-mass-delete": (i) =>
    catchSync(workspaceEngine.confirmMassDelete(i), "Failed to confirm mass delete."),
  "abort-mass-delete": (i) =>
    catchSync(workspaceEngine.abortMassDelete(i), "Failed to abort mass delete."),
  "pin-mirror": (i) => cacheManager.setPinned(i).catch(() => false),
  "remove-mirror": (i) =>
    cacheManager
      .removeMirror(i)
      .catch(() => ({ removed: false, action: "not-found" as const, reclaimedBytes: 0 })),
  "clear-cache": (i) =>
    cacheManager
      .clearCache(i)
      .catch(() => ({ removedCount: 0, recycledCount: 0, skippedCount: 0, reclaimedBytes: 0 })),
  "get-cache-stats": (cap) =>
    cacheManager.getCacheStats(cap !== undefined ? { configuredCapBytes: cap } : undefined),
  "purge-environment": cacheManager.purgeEnvironmentOnRevocation,
  "notify-worktree-deleted": (i) =>
    cacheManager
      .notifyWorktreeDeleted(i)
      .then((r) => {
        const action = r.action === "protected" ? ("preserved-dirty" as const) : r.action;

        return r.standbyPath !== undefined ? { action, standbyPath: r.standbyPath } : { action };
      })
      .catch(() => ({ action: "not-found" as const })),
  "prewarm-project": (i) =>
    catchPrewarm(prewarmCoordinator.prewarmProject(i), "Failed to pre-warm project."),
  "prewarm-worktree": (i) =>
    catchPrewarm(prewarmCoordinator.prewarmWorktree(i), "Failed to pre-warm worktree."),
} satisfies {
  [M in LocalMirrorWorkerRpcMethod]: (
    i: LocalMirrorWorkerRpcMap[M][0],
  ) => LocalMirrorWorkerRpcMap[M][1] | Promise<LocalMirrorWorkerRpcMap[M][1]>;
};

const notifyHandlers = {
  "configure-cache": cacheManager.updatePolicyConfig,
  "cancel-open-workspace": (i) => workspaceEngine.cancelOpenWorkspace(i.openSessionId),
  "open-workspace-now": (i) => workspaceEngine.openWorkspaceNow(i.openSessionId),
  "route-change": (i) => bothEngines((e) => e.handleRouteChange(i)),
  "system-suspend": () => {
    prewarmCoordinator.cancelPrewarm({ kind: "all" });
    bothEngines((e) => e.handleSystemSuspend());
  },
  "system-resume": () => bothEngines((e) => e.handleSystemResume()),
  "cancel-prewarm": prewarmCoordinator.cancelPrewarm,
  "set-prewarm-enabled": prewarmCoordinator.setEnabled,
} satisfies { [M in LocalMirrorWorkerNotifyMethod]: (i: LocalMirrorWorkerNotifyMap[M]) => void };

parentPort.on("message", (event) => {
  // SAFETY: DesktopLocalMirror main process only posts LocalMirrorMainToWorkerMessage payloads over parentPort.
  const msg = event.data as LocalMirrorMainToWorkerMessage;

  if (msg.type === "access-response") {
    const p = pendingAccess.get(msg.requestId);

    if (p) {
      pendingAccess.delete(msg.requestId);
      p.resolve(msg.access);
    }
  } else if (msg.type === "rpc") {
    // SAFETY: rpcHandlers maps every LocalMirrorWorkerRpcMethod key to its typed handler.
    const fn = rpcHandlers[msg.method] as (
      arg: LocalMirrorWorkerRpcMap[LocalMirrorWorkerRpcMethod][0],
    ) =>
      | LocalMirrorWorkerRpcMap[LocalMirrorWorkerRpcMethod][1]
      | Promise<LocalMirrorWorkerRpcMap[LocalMirrorWorkerRpcMethod][1]>;

    void Promise.resolve(fn(msg.input)).then((value) =>
      postToMain({ type: "rpc-result", rpcId: msg.rpcId, value }),
    );
  } else if (msg.type === "notify") {
    // SAFETY: notifyHandlers maps every LocalMirrorWorkerNotifyMethod key to its typed handler.
    (
      notifyHandlers[msg.method] as (
        arg: LocalMirrorWorkerNotifyMap[LocalMirrorWorkerNotifyMethod],
      ) => void
    )(msg.input);
  } else if (msg.type === "shutdown") {
    clearInterval(evictionTimer);
    prewarmCoordinator.dispose();

    for (const p of pendingAccess.values()) p.resolve(null);
    pendingAccess.clear();
    void Promise.all([singleFileEngine.dispose(), workspaceEngine.dispose(), standbyPool.dispose()])
      .then(() => cacheManager.runEvictionSweep({ trigger: "quit" }))
      .catch(() => undefined)
      .finally(() => process.exit(0));
  }
});
