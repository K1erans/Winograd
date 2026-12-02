// @effect-diagnostics nodeBuiltinImport:off globalFetch:off globalTimers:off -- Electron UtilityProcess worker entry point (zero loopback listener).
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";
import Electron from "electron";

import type { DesktopLocalMirrorAccessCredentials, EnvironmentId } from "@t3tools/contracts";
import type * as Types from "effect/Types";

import {
  resolveLocalMirrorCacheRoot,
  resolveSingleFileCachePaths,
  resolveWorkspaceMirrorCachePaths,
} from "./LocalMirrorCacheLayout.ts";
import {
  createLocalMirrorCacheManager,
  estimatePathSizeBytes,
  type RecordLocalMirrorOpenInput,
} from "./LocalMirrorCacheManager.ts";
import { createLocalMirrorDiagnostics } from "./LocalMirrorDiagnostics.ts";
import { createLocalMirrorPrewarmCoordinator } from "./LocalMirrorPrewarmCoordinator.ts";
import { createLocalMirrorSingleFileEngine } from "./LocalMirrorSingleFileEngine.ts";
import { createLocalMirrorStandbyPool } from "./LocalMirrorStandbyPool.ts";
import { createLocalMirrorWorkspaceEngine } from "./LocalMirrorWorkspaceEngine.ts";
import type {
  LocalMirrorMainToWorkerMessage,
  LocalMirrorWorkerToMainMessage,
} from "./LocalMirrorWorkerProtocol.ts";

const PERIODIC_EVICTION_INTERVAL_MS = 15 * 60 * 1000;

const parentPort = process.parentPort;

if (!parentPort) {
  throw new Error("LocalMirrorWorker must run inside an Electron UtilityProcess.");
}

const pendingAccess = new Map<
  string,
  {
    readonly environmentId: EnvironmentId;
    readonly resolve: (access: DesktopLocalMirrorAccessCredentials | null) => void;
  }
>();

const postToMain = (message: LocalMirrorWorkerToMainMessage) => {
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Electron UtilityProcess parentPort IPC does not take a window targetOrigin.
  parentPort.postMessage(message);
};

// Prefer Electron's Chromium network stack (HTTP/2 & HTTP/3 QUIC) inside UtilityProcess.
const electronFetch: (input: string | URL, init?: RequestInit) => Promise<Response> = (
  input,
  init,
) => {
  // SAFETY: Electron's UtilityProcess runtime exposes `Electron.net.fetch` when bundled under Electron.
  const netFetch = (Electron as { net?: { fetch?: typeof globalThis.fetch } } | undefined)?.net
    ?.fetch;

  return netFetch ? netFetch(input, init) : globalThis.fetch(input, init);
};

const cacheRoot =
  process.argv[2] && process.argv[2].length > 0 ? process.argv[2] : resolveLocalMirrorCacheRoot();

const requestAccess = (request: {
  readonly environmentId: EnvironmentId;
  readonly method: "GET" | "PUT" | "POST" | "DELETE" | "WS";
  readonly path: string;
  readonly forceRefresh?: boolean;
}) =>
  new Promise<DesktopLocalMirrorAccessCredentials | null>((resolve) => {
    const requestId = NodeCrypto.randomUUID();
    pendingAccess.set(requestId, { environmentId: request.environmentId, resolve });

    const message: Types.Mutable<
      Extract<LocalMirrorWorkerToMainMessage, { readonly type: "access-request" }>
    > = {
      type: "access-request",
      requestId,
      environmentId: request.environmentId,
      method: request.method,
      path: request.path,
    };

    if (request.forceRefresh === true) {
      message.forceRefresh = true;
    }

    postToMain(message);
  });

const diagnostics = createLocalMirrorDiagnostics();
const pendingRevocationPurges = new Set<EnvironmentId>();

const triggerSessionRevokedPurge = (environmentId: EnvironmentId) => {
  if (pendingRevocationPurges.has(environmentId)) return;
  pendingRevocationPurges.add(environmentId);

  void cacheManager
    .purgeEnvironmentOnRevocation({ environmentId, reason: "revoked" })
    .catch(() => undefined)
    .finally(() => {
      pendingRevocationPurges.delete(environmentId);
    });
};

const singleFileEngine = createLocalMirrorSingleFileEngine({
  cacheRoot,
  fetchFn: electronFetch,
  requestAccess,
  onSessionRevoked: triggerSessionRevokedPurge,
  onStatusChange: (statuses) => {
    for (const status of statuses) {
      void cacheManager
        .updateSingleFileState({
          environmentId: status.environmentId,
          workspaceRoot: status.workspaceRoot,
          relativePath: status.relativePath,
          dirty:
            status.state === "syncing" ||
            status.state === "disconnected" ||
            (status.pendingLocalChanges ?? 0) > 0,
          conflictCount: status.state === "conflict" ? 1 : 0,
        })
        .catch(() => undefined);
    }

    postToMain({ type: "status-change", statuses });
  },
});

const standbyPool = createLocalMirrorStandbyPool({
  cacheRoot,
});

const workspaceEngine = createLocalMirrorWorkspaceEngine({
  cacheRoot,
  fetchFn: electronFetch,
  requestAccess,
  standbyPool,
  diagnostics,
  onSessionRevoked: triggerSessionRevokedPurge,
  onMirrorStateChange: (mirrors) => {
    for (const mirror of mirrors) {
      void cacheManager
        .updateMirrorState({
          environmentId: mirror.environmentId,
          workspaceRoot: mirror.workspaceRoot,
          dirty:
            mirror.state === "syncing" ||
            mirror.state === "disconnected" ||
            (mirror.pendingLocalChanges ?? 0) > 0,
          conflictCount: mirror.conflicts.length,
        })
        .catch(() => undefined);
    }

    postToMain({ type: "mirror-state-change", mirrors });
  },
  onOpenProgress: (progress) => {
    postToMain({ type: "open-progress", progress });
  },
});

const prewarmCoordinator = createLocalMirrorPrewarmCoordinator({
  cacheRoot,
  authedFetch: (req) => workspaceEngine.authedFetch(req),
  standbyPool,
  hasActiveMirror: (environmentId, workspaceRoot) =>
    workspaceEngine.hasActiveMirror(environmentId, workspaceRoot),
  findCleanSiblingForProject: (environmentId, projectId) =>
    workspaceEngine.findCleanSiblingForProject(environmentId, projectId),
  onProjectPrewarmed: async (info) => {
    const openInput: Types.Mutable<RecordLocalMirrorOpenInput> = {
      kind: "mirror",
      environmentId: info.environmentId,
      workspaceRoot: info.workspaceRoot,
      localPath: info.localPath,
      ancestorMetaPath: info.ancestorMetaPath,
      conflictDirPath: info.conflictDirPath,
      sizeBytes: info.sizeBytes,
      projectId: info.projectId,
    };

    if (info.environmentLabel !== undefined) {
      openInput.environmentLabel = info.environmentLabel;
    }

    await cacheManager.recordOpen(openInput).catch(() => undefined);
    await cacheManager
      .updateMirrorState({
        environmentId: info.environmentId,
        workspaceRoot: info.workspaceRoot,
        active: false,
      })
      .catch(() => undefined);
  },
});

const cacheManager = createLocalMirrorCacheManager({
  cacheRoot,
  onStopMirror: async (input) => {
    await workspaceEngine.stopMirror({
      environmentId: input.environmentId,
      workspaceRoot: input.workspaceRoot,
      removeFiles: false,
    });
  },
  onStopSingleFile: async (input) => {
    await singleFileEngine.closeFile(input);
  },
  onStopEnvironmentSync: async (environmentId) => {
    prewarmCoordinator.cancelPrewarm({ environmentId, kind: "all" });

    for (const [requestId, pending] of pendingAccess) {
      if (pending.environmentId === environmentId) {
        pendingAccess.delete(requestId);
        pending.resolve(null);
      }
    }

    const activeMirrors = workspaceEngine
      .listMirrors()
      .filter((mirror) => mirror.environmentId === environmentId);

    for (const mirror of activeMirrors) {
      await workspaceEngine
        .stopMirror({
          environmentId: mirror.environmentId,
          workspaceRoot: mirror.workspaceRoot,
          removeFiles: false,
        })
        .catch(() => undefined);
    }

    const activeFiles = singleFileEngine
      .listStatus()
      .filter((status) => status.environmentId === environmentId);

    for (const file of activeFiles) {
      await singleFileEngine
        .closeFile({
          environmentId: file.environmentId,
          workspaceRoot: file.workspaceRoot,
          relativePath: file.relativePath,
        })
        .catch(() => undefined);
    }
  },
});

void cacheManager.initialize().catch(() => undefined);

const evictionTimer = setInterval(() => {
  void cacheManager.runEvictionSweep({ trigger: "periodic" }).catch(() => undefined);
}, PERIODIC_EVICTION_INTERVAL_MS);

evictionTimer.unref();

parentPort.on("message", (event) => {
  // SAFETY: Desktop main only posts LocalMirrorMainToWorkerMessage frames to this UtilityProcess.
  const message = event.data as LocalMirrorMainToWorkerMessage;

  if (message.type === "access-response") {
    const pending = pendingAccess.get(message.requestId);

    if (pending) {
      pendingAccess.delete(message.requestId);
      pending.resolve(message.access);
    }

    return;
  }

  if (message.type === "configure-cache") {
    const patch: Types.Mutable<Parameters<typeof cacheManager.updatePolicyConfig>[0]> = {};

    if (message.configuredCapBytes !== undefined) {
      patch.configuredCapBytes = message.configuredCapBytes;
    }

    if (message.autoEvict !== undefined) {
      patch.autoEvict = message.autoEvict;
    }

    if (message.sweepSingleFilesOnQuit !== undefined) {
      patch.sweepSingleFilesOnQuit = message.sweepSingleFilesOnQuit;
    }

    cacheManager.updatePolicyConfig(patch);

    return;
  }

  if (message.type === "materialize-file") {
    void workspaceEngine
      .resolveFileInActiveMirror(message.input)
      .then((reused) => reused ?? singleFileEngine.materializeFile(message.input))
      .then(async (result) => {
        if (result.ok && result.reusedWorkspaceMirror !== true) {
          const pathInput: Types.Mutable<Parameters<typeof resolveSingleFileCachePaths>[0]> = {
            cacheRoot,
            environmentId: message.input.environmentId,
            workspaceRoot: message.input.workspaceRoot,
            relativePath: message.input.relativePath,
          };

          if (message.input.environmentLabel !== undefined) {
            pathInput.environmentLabel = message.input.environmentLabel;
          }

          const paths = resolveSingleFileCachePaths(pathInput);

          if (paths.ok) {
            const openInput: Types.Mutable<RecordLocalMirrorOpenInput> = {
              kind: "single-file",
              environmentId: message.input.environmentId,
              workspaceRoot: message.input.workspaceRoot,
              relativePath: paths.normalizedRelativePath,
              localPath: result.localPath,
              ancestorMetaPath: paths.ancestorFilePath,
              conflictDirPath: paths.conflictDirPath,
              sizeBytes: result.sizeBytes,
            };

            if (message.input.environmentLabel !== undefined) {
              openInput.environmentLabel = message.input.environmentLabel;
            }

            await cacheManager.recordOpen(openInput).catch(() => undefined);
          }
        }

        postToMain({ type: "materialize-file-result", rpcId: message.rpcId, result });
      })
      .catch((error: Error) => {
        postToMain({
          type: "materialize-file-result",
          rpcId: message.rpcId,
          result: {
            ok: false,
            code: "sync-failed",
            message: error instanceof Error ? error.message : "Failed to materialize remote file.",
          },
        });
      });

    return;
  }

  if (message.type === "download-skipped-file") {
    void workspaceEngine
      .downloadSkippedFile(message.input)
      .then((result) => {
        if (!result.ok && result.code === "not-found") {
          return singleFileEngine.materializeFile(message.input);
        }

        return result;
      })
      .then((result) => {
        postToMain({ type: "materialize-file-result", rpcId: message.rpcId, result });
      })
      .catch((error: Error) => {
        postToMain({
          type: "materialize-file-result",
          rpcId: message.rpcId,
          result: {
            ok: false,
            code: "sync-failed",
            message: error instanceof Error ? error.message : "Failed to download skipped file.",
          },
        });
      });

    return;
  }

  if (message.type === "close-file") {
    void singleFileEngine
      .closeFile(message.input)
      .then(() =>
        cacheManager.updateSingleFileState({
          environmentId: message.input.environmentId,
          workspaceRoot: message.input.workspaceRoot,
          relativePath: message.input.relativePath,
          active: false,
        }),
      )
      .catch(() => undefined)
      .finally(() => {
        postToMain({ type: "close-file-result", rpcId: message.rpcId });
      });

    return;
  }

  if (message.type === "list-status") {
    postToMain({
      type: "list-status-result",
      rpcId: message.rpcId,
      statuses: singleFileEngine.listStatus(),
    });

    return;
  }

  if (message.type === "open-workspace") {
    // Cancel any background pre-warm for this environment so interactive opens are never starved.
    prewarmCoordinator.cancelPrewarm({
      environmentId: message.input.environmentId,
      kind: "all",
    });

    void workspaceEngine
      .openWorkspace(message.input)
      .then(async (result) => {
        if (result.ok) {
          const pathInput: Types.Mutable<Parameters<typeof resolveWorkspaceMirrorCachePaths>[0]> = {
            cacheRoot,
            environmentId: message.input.environmentId,
            workspaceRoot: message.input.workspaceRoot,
          };

          if (message.input.environmentLabel !== undefined) {
            pathInput.environmentLabel = message.input.environmentLabel;
          }

          if (message.input.workspaceLabel !== undefined) {
            pathInput.workspaceLabel = message.input.workspaceLabel;
          }

          const paths = resolveWorkspaceMirrorCachePaths(pathInput);
          const sizeBytes = await estimatePathSizeBytes(result.localPath);

          const openInput: Types.Mutable<RecordLocalMirrorOpenInput> = {
            kind: "mirror",
            environmentId: message.input.environmentId,
            workspaceRoot: message.input.workspaceRoot,
            localPath: result.localPath,
            ancestorMetaPath: NodePath.dirname(paths.ancestorDbPath),
            conflictDirPath: paths.conflictDirPath,
            sizeBytes,
          };

          if (message.input.environmentLabel !== undefined) {
            openInput.environmentLabel = message.input.environmentLabel;
          }

          if (message.input.projectId !== undefined) {
            openInput.projectId = message.input.projectId;
          }

          await cacheManager.recordOpen(openInput).catch(() => undefined);
        }

        postToMain({ type: "open-workspace-result", rpcId: message.rpcId, result });
      })
      .catch((error: Error) => {
        postToMain({
          type: "open-workspace-result",
          rpcId: message.rpcId,
          result: {
            ok: false,
            code: "sync-failed",
            message:
              error instanceof Error ? error.message : "Failed to materialize remote workspace.",
          },
        });
      });

    return;
  }

  if (message.type === "cancel-open-workspace") {
    workspaceEngine.cancelOpenWorkspace(message.input.openSessionId);

    return;
  }

  if (message.type === "open-workspace-now") {
    workspaceEngine.openWorkspaceNow(message.input.openSessionId);

    return;
  }

  if (message.type === "stop-mirror") {
    void (async () => {
      if (message.input.removeFiles === true) {
        await cacheManager
          .removeMirror({
            environmentId: message.input.environmentId,
            workspaceRoot: message.input.workspaceRoot,
            force: true,
          })
          .catch(() => undefined);
      } else {
        await workspaceEngine.stopMirror(message.input).catch(() => undefined);
        await cacheManager
          .updateMirrorState({
            environmentId: message.input.environmentId,
            workspaceRoot: message.input.workspaceRoot,
            active: false,
          })
          .catch(() => undefined);
      }
    })().finally(() => {
      postToMain({ type: "stop-mirror-result", rpcId: message.rpcId });
    });

    return;
  }

  if (message.type === "get-mirror-state") {
    postToMain({
      type: "get-mirror-state-result",
      rpcId: message.rpcId,
      mirror: workspaceEngine.getMirrorState(message.input),
    });

    return;
  }

  if (message.type === "list-mirrors") {
    postToMain({
      type: "list-mirrors-result",
      rpcId: message.rpcId,
      mirrors: workspaceEngine.listMirrors(),
    });

    return;
  }

  if (message.type === "route-change") {
    void Promise.all([
      workspaceEngine.handleRouteChange(message.input),
      singleFileEngine.handleRouteChange(message.input),
    ]).catch(() => undefined);

    return;
  }

  if (message.type === "system-suspend") {
    prewarmCoordinator.cancelPrewarm({ kind: "all" });

    void Promise.all([
      workspaceEngine.handleSystemSuspend(),
      singleFileEngine.handleSystemSuspend(),
    ]).catch(() => undefined);

    return;
  }

  if (message.type === "prewarm-project") {
    void prewarmCoordinator
      .prewarmProject(message.input)
      .catch((error: Error) => ({
        status: "failed" as const,
        reason: error instanceof Error ? error.message : "Failed to pre-warm project.",
      }))
      .then((result) => {
        postToMain({ type: "prewarm-project-result", rpcId: message.rpcId, result });
      });

    return;
  }

  if (message.type === "prewarm-worktree") {
    void prewarmCoordinator
      .prewarmWorktree(message.input)
      .catch((error: Error) => ({
        status: "failed" as const,
        reason: error instanceof Error ? error.message : "Failed to pre-warm worktree.",
      }))
      .then((result) => {
        postToMain({ type: "prewarm-worktree-result", rpcId: message.rpcId, result });
      });

    return;
  }

  if (message.type === "cancel-prewarm") {
    prewarmCoordinator.cancelPrewarm(message.input);

    return;
  }

  if (message.type === "set-prewarm-enabled") {
    prewarmCoordinator.setEnabled(message.enabled);

    return;
  }

  if (message.type === "system-resume") {
    void Promise.all([
      workspaceEngine.handleSystemResume(),
      singleFileEngine.handleSystemResume(),
    ]).catch(() => undefined);

    return;
  }

  if (message.type === "list-conflicts") {
    postToMain({
      type: "list-conflicts-result",
      rpcId: message.rpcId,
      conflicts: workspaceEngine.listConflicts(message.input),
    });

    return;
  }

  if (message.type === "get-conflict-diff") {
    void workspaceEngine
      .getConflictDiff(message.input)
      .then((result) => {
        postToMain({ type: "get-conflict-diff-result", rpcId: message.rpcId, result });
      })
      .catch((error: Error) => {
        postToMain({
          type: "get-conflict-diff-result",
          rpcId: message.rpcId,
          result: {
            ok: false,
            code: "read-failed",
            message: error instanceof Error ? error.message : "Failed to read conflict diff.",
          },
        });
      });

    return;
  }

  if (message.type === "resolve-conflict") {
    void workspaceEngine
      .resolveConflict(message.input)
      .then((result) => {
        postToMain({ type: "resolve-conflict-result", rpcId: message.rpcId, result });
      })
      .catch((error: Error) => {
        postToMain({
          type: "resolve-conflict-result",
          rpcId: message.rpcId,
          result: {
            ok: false,
            code: "sync-failed",
            message: error instanceof Error ? error.message : "Failed to resolve conflict.",
          },
        });
      });

    return;
  }

  if (message.type === "confirm-mass-delete") {
    void workspaceEngine
      .confirmMassDelete(message.input)
      .then((result) => {
        postToMain({ type: "confirm-mass-delete-result", rpcId: message.rpcId, result });
      })
      .catch((error: Error) => {
        postToMain({
          type: "confirm-mass-delete-result",
          rpcId: message.rpcId,
          result: {
            ok: false,
            code: "sync-failed",
            message: error instanceof Error ? error.message : "Failed to confirm mass delete.",
          },
        });
      });

    return;
  }

  if (message.type === "abort-mass-delete") {
    void workspaceEngine
      .abortMassDelete(message.input)
      .then((result) => {
        postToMain({ type: "abort-mass-delete-result", rpcId: message.rpcId, result });
      })
      .catch((error: Error) => {
        postToMain({
          type: "abort-mass-delete-result",
          rpcId: message.rpcId,
          result: {
            ok: false,
            code: "sync-failed",
            message: error instanceof Error ? error.message : "Failed to abort mass delete.",
          },
        });
      });

    return;
  }

  if (message.type === "pin-mirror") {
    void cacheManager
      .setPinned(message.input)
      .catch(() => false)
      .then((pinned) => {
        postToMain({ type: "pin-mirror-result", rpcId: message.rpcId, pinned });
      });

    return;
  }

  if (message.type === "remove-mirror") {
    void cacheManager
      .removeMirror(message.input)
      .catch(
        () =>
          ({
            removed: false,
            action: "not-found",
            reclaimedBytes: 0,
          }) as const,
      )
      .then((result) => {
        postToMain({ type: "remove-mirror-result", rpcId: message.rpcId, result });
      });

    return;
  }

  if (message.type === "clear-cache") {
    void cacheManager
      .clearCache(message.input)
      .catch(() => ({
        removedCount: 0,
        recycledCount: 0,
        skippedCount: 0,
        reclaimedBytes: 0,
      }))
      .then((result) => {
        postToMain({ type: "clear-cache-result", rpcId: message.rpcId, result });
      });

    return;
  }

  if (message.type === "get-cache-stats") {
    void cacheManager
      .getCacheStats(
        message.configuredCapBytes !== undefined
          ? { configuredCapBytes: message.configuredCapBytes }
          : undefined,
      )
      .then((stats) => {
        postToMain({ type: "get-cache-stats-result", rpcId: message.rpcId, stats });
      });

    return;
  }

  if (message.type === "purge-environment") {
    void cacheManager.purgeEnvironmentOnRevocation(message.input).then((result) => {
      postToMain({ type: "purge-environment-result", rpcId: message.rpcId, result });
    });

    return;
  }

  if (message.type === "notify-worktree-deleted") {
    void cacheManager
      .notifyWorktreeDeleted(message.input)
      .then((res) => {
        const action = res.action === "protected" ? ("preserved-dirty" as const) : res.action;

        const result =
          res.standbyPath !== undefined ? { action, standbyPath: res.standbyPath } : { action };

        postToMain({ type: "notify-worktree-deleted-result", rpcId: message.rpcId, result });
      })
      .catch(() => {
        postToMain({
          type: "notify-worktree-deleted-result",
          rpcId: message.rpcId,
          result: { action: "not-found" },
        });
      });

    return;
  }

  if (message.type === "pause-mirror") {
    void workspaceEngine
      .pauseMirror(message.input)
      .catch(() => false)
      .then((paused) => {
        postToMain({ type: "pause-mirror-result", rpcId: message.rpcId, paused });
      });

    return;
  }

  if (message.type === "resume-mirror") {
    void workspaceEngine
      .resumeMirror(message.input)
      .catch(() => false)
      .then((resumed) => {
        postToMain({ type: "resume-mirror-result", rpcId: message.rpcId, resumed });
      });

    return;
  }

  if (message.type === "get-diagnostics") {
    const mirrors = workspaceEngine.listMirrors();
    const files = singleFileEngine.listStatus();

    const activeConflictCount =
      mirrors.reduce((sum, mirror) => sum + mirror.conflicts.length, 0) +
      files.filter((file) => file.state === "conflict").length;

    const totalSkippedLargeFiles = mirrors.reduce(
      (sum, mirror) => sum + mirror.skippedLargeFiles,
      0,
    );

    postToMain({
      type: "get-diagnostics-result",
      rpcId: message.rpcId,
      snapshot: diagnostics.snapshot({
        activeMirrorCount: mirrors.length,
        activeSingleFileCount: files.length,
        activeConflictCount,
        totalSkippedLargeFiles,
      }),
    });

    return;
  }

  if (message.type === "shutdown") {
    clearInterval(evictionTimer);
    prewarmCoordinator.dispose();

    for (const pending of pendingAccess.values()) pending.resolve(null);
    pendingAccess.clear();

    void Promise.all([singleFileEngine.dispose(), workspaceEngine.dispose(), standbyPool.dispose()])
      .then(() => cacheManager.runEvictionSweep({ trigger: "quit" }))
      .catch(() => undefined)
      .finally(() => {
        process.exit(0);
      });
  }
});
