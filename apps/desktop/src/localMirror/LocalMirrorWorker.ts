// @effect-diagnostics nodeBuiltinImport:off globalFetch:off -- Electron UtilityProcess worker entry point (zero loopback listener).
import * as NodeCrypto from "node:crypto";
import Electron from "electron";

import type { DesktopLocalMirrorAccessCredentials, EnvironmentId } from "@t3tools/contracts";

import { resolveLocalMirrorCacheRoot } from "./LocalMirrorCacheLayout.ts";
import { createLocalMirrorSingleFileEngine } from "./LocalMirrorSingleFileEngine.ts";
import { createLocalMirrorWorkspaceEngine } from "./LocalMirrorWorkspaceEngine.ts";
import type {
  LocalMirrorMainToWorkerMessage,
  LocalMirrorWorkerToMainMessage,
} from "./LocalMirrorWorkerProtocol.ts";

const parentPort = process.parentPort;

if (!parentPort) {
  throw new Error("LocalMirrorWorker must run inside an Electron UtilityProcess.");
}

const pendingAccess = new Map<
  string,
  (access: DesktopLocalMirrorAccessCredentials | null) => void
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
}) =>
  new Promise<DesktopLocalMirrorAccessCredentials | null>((resolve) => {
    const requestId = NodeCrypto.randomUUID();
    pendingAccess.set(requestId, resolve);
    postToMain({
      type: "access-request",
      requestId,
      environmentId: request.environmentId,
      method: request.method,
      path: request.path,
    });
  });

const singleFileEngine = createLocalMirrorSingleFileEngine({
  cacheRoot,
  fetchFn: electronFetch,
  requestAccess,
  onStatusChange: (statuses) => {
    postToMain({ type: "status-change", statuses });
  },
});

const workspaceEngine = createLocalMirrorWorkspaceEngine({
  cacheRoot,
  fetchFn: electronFetch,
  requestAccess,
  onMirrorStateChange: (mirrors) => {
    postToMain({ type: "mirror-state-change", mirrors });
  },
});

parentPort.on("message", (event) => {
  // SAFETY: Desktop main only posts LocalMirrorMainToWorkerMessage frames to this UtilityProcess.
  const message = event.data as LocalMirrorMainToWorkerMessage;

  if (message.type === "access-response") {
    const resolve = pendingAccess.get(message.requestId);

    if (resolve) {
      pendingAccess.delete(message.requestId);
      resolve(message.access);
    }

    return;
  }

  if (message.type === "materialize-file") {
    void workspaceEngine
      .resolveFileInActiveMirror(message.input)
      .then((reused) => reused ?? singleFileEngine.materializeFile(message.input))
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
            message: error instanceof Error ? error.message : "Failed to materialize remote file.",
          },
        });
      });

    return;
  }

  if (message.type === "close-file") {
    void singleFileEngine
      .closeFile(message.input)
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
    void workspaceEngine
      .openWorkspace(message.input)
      .then((result) => {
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

  if (message.type === "stop-mirror") {
    void workspaceEngine
      .stopMirror(message.input)
      .catch(() => undefined)
      .finally(() => {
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

  if (message.type === "shutdown") {
    for (const resolve of pendingAccess.values()) resolve(null);
    pendingAccess.clear();
    void Promise.all([singleFileEngine.dispose(), workspaceEngine.dispose()]).finally(() => {
      process.exit(0);
    });
  }
});
