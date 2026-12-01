// @effect-diagnostics nodeBuiltinImport:off globalFetch:off -- Electron UtilityProcess worker entry point (zero loopback listener).
import * as NodeCrypto from "node:crypto";
import Electron from "electron";

import type { DesktopLocalMirrorAccessCredentials } from "@t3tools/contracts";

import { resolveLocalMirrorCacheRoot } from "./LocalMirrorCacheLayout.ts";
import { createLocalMirrorSingleFileEngine } from "./LocalMirrorSingleFileEngine.ts";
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

const engine = createLocalMirrorSingleFileEngine({
  cacheRoot,
  fetchFn: electronFetch,
  requestAccess: (request) =>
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
    }),
  onStatusChange: (statuses) => {
    postToMain({ type: "status-change", statuses });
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
    void engine
      .materializeFile(message.input)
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
    void engine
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
      statuses: engine.listStatus(),
    });

    return;
  }

  if (message.type === "shutdown") {
    for (const resolve of pendingAccess.values()) resolve(null);
    pendingAccess.clear();
    void engine.dispose().finally(() => {
      process.exit(0);
    });
  }
});
