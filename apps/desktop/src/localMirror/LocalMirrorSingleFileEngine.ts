// @effect-diagnostics globalTimers:off globalFetch:off globalDate:off nodeBuiltinImport:off -- Runs inside the Electron UtilityProcess sync engine outside Effect runtime.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import {
  LOCAL_MIRROR_EXECUTABLE_HEADER,
  LOCAL_MIRROR_FILE_ROUTE,
  LOCAL_MIRROR_SHA256_HEADER,
  LOCAL_MIRROR_TICKET_HEADER,
  LOCAL_MIRROR_WS_ROUTE,
  LocalMirrorWatchServerMessageSchema,
  type DesktopLocalMirrorAccessCredentials,
  type DesktopLocalMirrorCloseFileInput,
  type DesktopLocalMirrorFileStatus,
  type DesktopLocalMirrorFileSyncState,
  type DesktopLocalMirrorMaterializeFileInput,
  type DesktopLocalMirrorMaterializeFileResult,
  type EnvironmentId,
  type LocalMirrorWatchServerMessage,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  canonicalizeLocalMirrorPath,
  modeForExecutableBit,
  probeFsCapabilities,
  renameWithRetry,
  resolveLocalExecutableBit,
  type LocalMirrorFsCapabilities,
  type RenameWithRetryOptions,
} from "@t3tools/shared/localMirrorFsTranslation";
import { isIgnoredLocalMirrorFileName } from "@t3tools/shared/localMirrorPath";
import { createNativeOrFallbackWorkspaceWatcher } from "@t3tools/shared/localMirrorNativeHelper";
import type {
  WorkspaceWatchEvent,
  WorkspaceWatchHandle,
  WorkspaceWatcher,
} from "@t3tools/shared/localMirrorWatcher";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type * as Types from "effect/Types";

import {
  ensureLocalMirrorCacheDirectories,
  resolveSingleFileCachePaths,
} from "./LocalMirrorCacheLayout.ts";

const decodeServerMessage = Schema.decodeUnknownOption(
  Schema.fromJsonString(LocalMirrorWatchServerMessageSchema),
);

export interface LocalMirrorWebSocketEvent {
  readonly data?: string | ArrayBuffer | Uint8Array;
  readonly code?: number;
}

export interface LocalMirrorWebSocketLike {
  readonly readyState: number;
  readonly addEventListener: (
    type: "open" | "message" | "close" | "error",
    listener: (event: LocalMirrorWebSocketEvent) => void,
  ) => void;
  readonly send: (data: string) => void;
  readonly close: () => void;
}

export interface LocalMirrorAccessRequest {
  readonly environmentId: EnvironmentId;
  readonly method: "GET" | "PUT" | "WS";
  readonly path: string;
}

export interface LocalMirrorSingleFileEngineOptions {
  readonly cacheRoot: string;
  readonly requestAccess: (
    request: LocalMirrorAccessRequest,
  ) => Promise<DesktopLocalMirrorAccessCredentials | null>;
  readonly watcher?: WorkspaceWatcher;
  readonly fetchFn?: (input: string | URL, init?: RequestInit) => Promise<Response>;
  readonly createWebSocket?: (url: string) => LocalMirrorWebSocketLike;
  readonly onStatusChange?: (statuses: readonly DesktopLocalMirrorFileStatus[]) => void;
  readonly platform?: NodeJS.Platform;
  readonly fsCapabilities?: LocalMirrorFsCapabilities;
  readonly renameOptions?: RenameWithRetryOptions;
}

interface AncestorRecord {
  readonly environmentId: EnvironmentId;
  readonly workspaceRoot: string;
  readonly relativePath: string;
  readonly localPath: string;
  readonly sha256: string;
  readonly executable: boolean;
  readonly sizeBytes: number;
  readonly mtimeMs: number;
}

interface TrackedFileEntry {
  readonly key: string;
  readonly watchId: string;
  readonly environmentId: EnvironmentId;
  readonly workspaceRoot: string;
  readonly relativePath: string;
  readonly localPath: string;
  readonly parentDir: string;
  readonly fileName: string;
  readonly ancestorFilePath: string;
  readonly conflictDirPath: string;
  readonly stagingDirPath: string;
  ancestor: AncestorRecord;
  state: DesktopLocalMirrorFileSyncState;
  lastError?: string;
  queue: Promise<void>;
}

interface ParentDirWatcherEntry {
  readonly handle: WorkspaceWatchHandle;
  readonly files: Map<string, TrackedFileEntry>;
}

interface EnvironmentWatchSocket {
  ws: LocalMirrorWebSocketLike | null;
  connecting: Promise<LocalMirrorWebSocketLike | null> | null;
  readonly subscriptions: Map<string, TrackedFileEntry>;
}

function sha256Hex(bytes: Uint8Array): string {
  return NodeCrypto.createHash("sha256").update(bytes).digest("hex");
}

function errnoCode(error: NodeJS.ErrnoException | Error | null): string | undefined {
  if (Predicate.isObject(error) && "code" in error && Predicate.isString(error.code)) {
    return error.code;
  }

  return undefined;
}

function buildFileApiPath(workspaceRoot: string, relativePath: string): string {
  const params = new URLSearchParams({
    workspaceRoot,
    relativePath,
  });

  return `${LOCAL_MIRROR_FILE_ROUTE}?${params.toString()}`;
}

function joinOriginAndPath(httpBaseUrl: string, pathAndQuery: string): string {
  const base = httpBaseUrl.replace(/\/+$/, "");

  return `${base}${pathAndQuery}`;
}

function toWebSocketUrl(httpBaseUrl: string, ticket: string, dpopProof?: string): string {
  const wsBase = httpBaseUrl.replace(/\/+$/, "").replace(/^http/i, "ws");
  const url = new URL(`${wsBase}${LOCAL_MIRROR_WS_ROUTE}`);
  url.searchParams.set("wsTicket", ticket);

  if (dpopProof) {
    url.searchParams.set("dpop", dpopProof);
  }

  return url.toString();
}

function wrapNativeWebSocket(url: string): LocalMirrorWebSocketLike {
  const nativeWs = new globalThis.WebSocket(url);

  return {
    get readyState() {
      return nativeWs.readyState;
    },
    addEventListener(type, listener) {
      nativeWs.addEventListener(type, (event) => {
        if ("data" in event) {
          const data = event.data;
          listener(Predicate.isString(data) ? { data } : {});

          return;
        }

        listener({});
      });
    },
    send(data) {
      nativeWs.send(data);
    },
    close() {
      nativeWs.close();
    },
  };
}

async function atomicWriteBytes(input: {
  readonly targetPath: string;
  readonly stagingDirPath: string;
  readonly bytes: Uint8Array;
  readonly executable?: boolean;
  readonly supportsExecBit: boolean;
  readonly platform: NodeJS.Platform;
  readonly renameOptions?: RenameWithRetryOptions | undefined;
}): Promise<{ readonly mtimeMs: number }> {
  await NodeFSP.mkdir(NodePath.dirname(input.targetPath), { recursive: true, mode: 0o700 });

  const stagePath = NodePath.join(input.stagingDirPath, `.wino-stage-${NodeCrypto.randomUUID()}`);

  const retryOptions: RenameWithRetryOptions = {
    ...input.renameOptions,
    platform: input.platform,
  };

  try {
    await NodeFSP.writeFile(stagePath, input.bytes, { mode: 0o600 });

    if (input.supportsExecBit && input.executable !== undefined) {
      await NodeFSP.chmod(stagePath, modeForExecutableBit(input.executable));
    }

    try {
      await renameWithRetry(stagePath, input.targetPath, retryOptions);
    } catch (error) {
      if (!(error instanceof Error) || errnoCode(error) !== "EXDEV") throw error;

      const sameDirStage = NodePath.join(
        NodePath.dirname(input.targetPath),
        `.wino-stage-${NodeCrypto.randomUUID()}`,
      );

      try {
        await NodeFSP.writeFile(sameDirStage, input.bytes, { mode: 0o600 });

        if (input.supportsExecBit && input.executable !== undefined) {
          await NodeFSP.chmod(sameDirStage, modeForExecutableBit(input.executable));
        }

        await renameWithRetry(sameDirStage, input.targetPath, retryOptions);
      } catch (innerError) {
        await NodeFSP.unlink(sameDirStage).catch(() => undefined);
        throw innerError;
      } finally {
        await NodeFSP.unlink(stagePath).catch(() => undefined);
      }
    }

    const stat = await NodeFSP.lstat(input.targetPath);

    return { mtimeMs: stat.mtimeMs };
  } catch (error) {
    await NodeFSP.unlink(stagePath).catch(() => undefined);
    throw error;
  }
}

async function persistAncestor(
  ancestorFilePath: string,
  stagingDirPath: string,
  record: AncestorRecord,
  supportsExecBit: boolean,
  platform: NodeJS.Platform,
  renameOptions?: RenameWithRetryOptions,
): Promise<void> {
  const bytes = new TextEncoder().encode(JSON.stringify(record));
  await atomicWriteBytes({
    targetPath: ancestorFilePath,
    stagingDirPath,
    bytes,
    supportsExecBit,
    platform,
    renameOptions,
  });
}

async function readLocalFileState(
  localPath: string,
  supportsExecBit: boolean,
  ancestorExecutable: boolean,
): Promise<{
  readonly bytes: Uint8Array;
  readonly sha256: string;
  readonly executable: boolean;
} | null> {
  try {
    const [stat, bytes] = await Promise.all([
      NodeFSP.lstat(localPath),
      NodeFSP.readFile(localPath),
    ]);

    if (!stat.isFile()) return null;

    return {
      bytes,
      sha256: sha256Hex(bytes),
      executable: resolveLocalExecutableBit({
        mode: stat.mode,
        supportsExecBit,
        ancestorExecutable,
      }),
    };
  } catch (error) {
    if (error instanceof Error && errnoCode(error) === "ENOENT") return null;
    throw error;
  }
}

export function createLocalMirrorSingleFileEngine(options: LocalMirrorSingleFileEngineOptions) {
  const platform = options.platform ?? HostProcess.Platform.defaultValue();
  const ownedWatcher = options.watcher ? null : createNativeOrFallbackWorkspaceWatcher();
  const watcher = options.watcher ?? ownedWatcher!;
  const fetchFn = options.fetchFn ?? ((input, init) => globalThis.fetch(input, init));
  const createWebSocket = options.createWebSocket ?? wrapNativeWebSocket;
  const renameOptions = options.renameOptions;

  let cachedCapabilities: LocalMirrorFsCapabilities | null = options.fsCapabilities ?? null;

  const getFsCapabilities = async (): Promise<LocalMirrorFsCapabilities> => {
    if (cachedCapabilities !== null) return cachedCapabilities;

    try {
      cachedCapabilities = await probeFsCapabilities(options.cacheRoot, { platform });
    } catch {
      cachedCapabilities = {
        dev: 0,
        caseSensitive: platform === "linux",
        supportsSymlinks: platform !== "win32",
        supportsExecBit: platform !== "win32",
        supportsClone: false,
      };
    }

    return cachedCapabilities;
  };

  const trackedFiles = new Map<string, TrackedFileEntry>();
  const parentWatchers = new Map<string, ParentDirWatcherEntry>();
  const envSockets = new Map<EnvironmentId, EnvironmentWatchSocket>();
  const pendingWork = new Set<Promise<void>>();
  let disposed = false;

  const trackPromise = (promise: Promise<void>) => {
    pendingWork.add(promise);
    void promise.finally(() => {
      pendingWork.delete(promise);
    });

    return promise;
  };

  const listStatus = (): readonly DesktopLocalMirrorFileStatus[] =>
    [...trackedFiles.values()].map((entry) => {
      const status: Types.Mutable<DesktopLocalMirrorFileStatus> = {
        environmentId: entry.environmentId,
        workspaceRoot: entry.workspaceRoot,
        relativePath: entry.relativePath,
        localPath: entry.localPath,
        state: entry.state,
        ancestorSha256: entry.ancestor.sha256,
      };

      if (entry.lastError !== undefined) {
        status.lastError = entry.lastError;
      }

      return status;
    });

  const emitStatus = () => {
    options.onStatusChange?.(listStatus());
  };

  const enqueueFileWork = (entry: TrackedFileEntry, task: () => Promise<void>) => {
    const next = entry.queue.then(task, task).catch(() => undefined);
    entry.queue = next;
    trackPromise(next);
  };

  const fetchRemoteFile = async (
    environmentId: EnvironmentId,
    workspaceRoot: string,
    relativePath: string,
  ): Promise<
    | {
        readonly ok: true;
        readonly bytes: Uint8Array;
        readonly sha256: string;
        readonly executable: boolean;
        readonly mtimeMs: number;
      }
    | {
        readonly ok: false;
        readonly code:
          | "no-access"
          | "not-found"
          | "too-large"
          | "blocked"
          | "unauthorized"
          | "sync-failed";
        readonly message: string;
      }
  > => {
    const pathAndQuery = buildFileApiPath(workspaceRoot, relativePath);

    const access = await options.requestAccess({
      environmentId,
      method: "GET",
      path: pathAndQuery,
    });

    if (access === null) {
      return {
        ok: false,
        code: "no-access",
        message: "No authenticated connection is available for this environment.",
      };
    }

    const headers = new Headers();
    headers.set(LOCAL_MIRROR_TICKET_HEADER, access.ticket);

    if (access.dpopProof) {
      headers.set("DPoP", access.dpopProof);
    }

    const response = await fetchFn(joinOriginAndPath(access.httpBaseUrl, pathAndQuery), {
      method: "GET",
      headers,
    });

    if (response.status === 401 || response.status === 403) {
      const code = response.status === 401 ? "unauthorized" : "blocked";

      return { ok: false, code, message: `Remote server denied access (${response.status}).` };
    }

    if (response.status === 404) {
      return { ok: false, code: "not-found", message: `Remote file not found: ${relativePath}` };
    }

    if (response.status === 413) {
      return {
        ok: false,
        code: "too-large",
        message: `Remote file exceeds the 100 MB single-file Open Locally limit.`,
      };
    }

    if (!response.ok) {
      return {
        ok: false,
        code: "sync-failed",
        message: `Remote server returned HTTP ${response.status}.`,
      };
    }

    const bytes = new Uint8Array(await response.arrayBuffer());
    const computedSha = sha256Hex(bytes);
    const headerSha = response.headers.get(LOCAL_MIRROR_SHA256_HEADER)?.trim();
    const sha256 = headerSha && /^[0-9a-f]{64}$/.test(headerSha) ? headerSha : computedSha;
    const executable = response.headers.get(LOCAL_MIRROR_EXECUTABLE_HEADER) === "1";

    return {
      ok: true,
      bytes,
      sha256: computedSha === sha256 ? sha256 : computedSha,
      executable,
      mtimeMs: Date.now(),
    };
  };

  const applyRemoteBytes = async (
    entry: TrackedFileEntry,
    remote: {
      readonly bytes: Uint8Array;
      readonly sha256: string;
      readonly executable: boolean;
      readonly mtimeMs: number;
    },
  ) => {
    const caps = await getFsCapabilities();

    const localState = await readLocalFileState(
      entry.localPath,
      caps.supportsExecBit,
      entry.ancestor.executable,
    );

    // Identical-edit auto-convergence: L === R -> advance O with 0 disk writes and 0 uploads.
    if (
      localState !== null &&
      localState.sha256 === remote.sha256 &&
      localState.executable === remote.executable
    ) {
      entry.ancestor = {
        ...entry.ancestor,
        sha256: remote.sha256,
        executable: remote.executable,
        sizeBytes: remote.bytes.byteLength,
        mtimeMs: remote.mtimeMs,
      };
      await persistAncestor(
        entry.ancestorFilePath,
        entry.stagingDirPath,
        entry.ancestor,
        caps.supportsExecBit,
        platform,
        renameOptions,
      );

      if (entry.state !== "synced") {
        entry.state = "synced";
        delete entry.lastError;
        emitStatus();
      }

      return;
    }

    // Divergent local edit: hold conflict without clobbering local disk or creating sibling files.
    if (
      localState !== null &&
      (localState.sha256 !== entry.ancestor.sha256 ||
        localState.executable !== entry.ancestor.executable)
    ) {
      await NodeFSP.mkdir(entry.conflictDirPath, { recursive: true, mode: 0o700 });
      await atomicWriteBytes({
        targetPath: NodePath.join(entry.conflictDirPath, "remote.blob"),
        stagingDirPath: entry.stagingDirPath,
        bytes: remote.bytes,
        supportsExecBit: caps.supportsExecBit,
        platform,
        renameOptions,
      });
      await atomicWriteBytes({
        targetPath: NodePath.join(entry.conflictDirPath, "remote.json"),
        stagingDirPath: entry.stagingDirPath,
        bytes: new TextEncoder().encode(
          JSON.stringify({
            sha256: remote.sha256,
            executable: remote.executable,
            sizeBytes: remote.bytes.byteLength,
            mtimeMs: remote.mtimeMs,
          }),
        ),
        supportsExecBit: caps.supportsExecBit,
        platform,
        renameOptions,
      });
      entry.state = "conflict";
      entry.lastError = "Concurrent remote and local edits detected.";
      emitStatus();

      return;
    }

    // Clean fast-forward Remote -> Local: write atomically and advance O immediately so echoes absorb.
    const written = await atomicWriteBytes({
      targetPath: entry.localPath,
      stagingDirPath: entry.stagingDirPath,
      bytes: remote.bytes,
      executable: remote.executable,
      supportsExecBit: caps.supportsExecBit,
      platform,
      renameOptions,
    });

    entry.ancestor = {
      ...entry.ancestor,
      sha256: remote.sha256,
      executable: remote.executable,
      sizeBytes: remote.bytes.byteLength,
      mtimeMs: written.mtimeMs,
    };
    await persistAncestor(
      entry.ancestorFilePath,
      entry.stagingDirPath,
      entry.ancestor,
      caps.supportsExecBit,
      platform,
      renameOptions,
    );
    entry.state = "synced";
    delete entry.lastError;
    emitStatus();
  };

  const handleLocalChange = async (entry: TrackedFileEntry) => {
    if (disposed || !trackedFiles.has(entry.key) || entry.state === "conflict") return;

    const caps = await getFsCapabilities();

    const localState = await readLocalFileState(
      entry.localPath,
      caps.supportsExecBit,
      entry.ancestor.executable,
    );

    if (localState === null) return;

    // State-based 3-way echo absorption: L === O -> 0 redundant uploads.
    if (
      localState.sha256 === entry.ancestor.sha256 &&
      localState.executable === entry.ancestor.executable
    ) {
      return;
    }

    entry.state = "syncing";
    emitStatus();

    const pathAndQuery = buildFileApiPath(entry.workspaceRoot, entry.relativePath);

    const access = await options.requestAccess({
      environmentId: entry.environmentId,
      method: "PUT",
      path: pathAndQuery,
    });

    if (access === null) {
      entry.state = "disconnected";
      entry.lastError = "Disconnected while syncing local edit.";
      emitStatus();

      return;
    }

    const headers = new Headers();
    headers.set(LOCAL_MIRROR_TICKET_HEADER, access.ticket);
    headers.set("If-Match", entry.ancestor.sha256);
    headers.set(LOCAL_MIRROR_EXECUTABLE_HEADER, localState.executable ? "1" : "0");
    headers.set("Content-Type", "application/octet-stream");

    if (access.dpopProof) {
      headers.set("DPoP", access.dpopProof);
    }

    const response = await fetchFn(joinOriginAndPath(access.httpBaseUrl, pathAndQuery), {
      method: "PUT",
      headers,
      body: new Uint8Array(localState.bytes),
    });

    if (response.status === 409) {
      const conflictText = await response.text().catch(() => "{}");
      await NodeFSP.mkdir(entry.conflictDirPath, { recursive: true, mode: 0o700 });
      await atomicWriteBytes({
        targetPath: NodePath.join(entry.conflictDirPath, "remote.json"),
        stagingDirPath: entry.stagingDirPath,
        bytes: new TextEncoder().encode(conflictText),
        supportsExecBit: caps.supportsExecBit,
        platform,
        renameOptions,
      });
      entry.state = "conflict";
      entry.lastError = "Remote file changed before local save could be uploaded.";
      emitStatus();

      return;
    }

    if (!response.ok) {
      entry.state = "error";
      entry.lastError = `Sync upload failed (HTTP ${response.status}).`;
      emitStatus();

      return;
    }

    entry.ancestor = {
      ...entry.ancestor,
      sha256: localState.sha256,
      executable: localState.executable,
      sizeBytes: localState.bytes.byteLength,
      mtimeMs: Date.now(),
    };
    await persistAncestor(
      entry.ancestorFilePath,
      entry.stagingDirPath,
      entry.ancestor,
      caps.supportsExecBit,
      platform,
      renameOptions,
    );
    entry.state = "synced";
    delete entry.lastError;
    emitStatus();
  };

  const handleServerMessage = (
    envSocket: EnvironmentWatchSocket,
    message: LocalMirrorWatchServerMessage,
  ) => {
    if (
      message.type !== "delta" &&
      message.type !== "invalidate" &&
      message.type !== "rescan_required"
    ) {
      return;
    }

    const entry = envSocket.subscriptions.get(message.watchId);

    if (!entry) return;

    if (message.type === "delta") {
      if (message.relativePath !== entry.relativePath) return;
      const bytes = new Uint8Array(Buffer.from(message.contentBase64, "base64"));
      const sha256 = sha256Hex(bytes);

      enqueueFileWork(entry, () =>
        applyRemoteBytes(entry, {
          bytes,
          sha256,
          executable: message.executable,
          mtimeMs: message.mtimeMs,
        }),
      );

      return;
    }

    if (message.type === "invalidate") {
      if (message.relativePath !== entry.relativePath) return;

      if (message.kind === "deleted") {
        enqueueFileWork(entry, async () => {
          const caps = await getFsCapabilities();

          const localState = await readLocalFileState(
            entry.localPath,
            caps.supportsExecBit,
            entry.ancestor.executable,
          );

          if (localState === null) return;

          if (localState.sha256 !== entry.ancestor.sha256) {
            entry.state = "conflict";
            entry.lastError = "File was deleted remotely while modified locally.";
            emitStatus();

            return;
          }

          await NodeFSP.unlink(entry.localPath).catch(() => undefined);
        });

        return;
      }

      enqueueFileWork(entry, async () => {
        const fetched = await fetchRemoteFile(
          entry.environmentId,
          entry.workspaceRoot,
          entry.relativePath,
        );

        if (fetched.ok) {
          await applyRemoteBytes(entry, fetched);
        }
      });

      return;
    }

    // rescan_required -> re-fetch and run 3-way check against Ancestor O
    enqueueFileWork(entry, async () => {
      const fetched = await fetchRemoteFile(
        entry.environmentId,
        entry.workspaceRoot,
        entry.relativePath,
      );

      if (fetched.ok) {
        await applyRemoteBytes(entry, fetched);
      }
    });
  };

  const ensureEnvironmentWatchSocket = async (
    environmentId: EnvironmentId,
  ): Promise<EnvironmentWatchSocket> => {
    let envSocket = envSockets.get(environmentId);

    if (!envSocket) {
      envSocket = { ws: null, connecting: null, subscriptions: new Map() };
      envSockets.set(environmentId, envSocket);
    }

    if (envSocket.ws && envSocket.ws.readyState === 1) {
      return envSocket;
    }

    if (envSocket.connecting) {
      await envSocket.connecting;

      return envSocket;
    }

    const currentSocket = envSocket;
    currentSocket.connecting = (async () => {
      const access = await options.requestAccess({
        environmentId,
        method: "WS",
        path: LOCAL_MIRROR_WS_ROUTE,
      });

      if (access === null || disposed) return null;

      const wsUrl = toWebSocketUrl(access.httpBaseUrl, access.ticket, access.dpopProof);
      const ws = createWebSocket(wsUrl);

      await new Promise<void>((resolve) => {
        ws.addEventListener("open", () => resolve());
        ws.addEventListener("error", () => resolve());
        ws.addEventListener("close", () => resolve());
      });

      if (disposed || ws.readyState !== 1) {
        ws.close();

        return null;
      }

      currentSocket.ws = ws;

      ws.addEventListener("message", (event) => {
        const text = Predicate.isString(event.data) ? event.data : "";

        if (text.length === 0) return;

        const decoded = decodeServerMessage(text);

        if (Option.isSome(decoded)) {
          handleServerMessage(currentSocket, decoded.value);
        }
      });

      ws.addEventListener("close", () => {
        if (currentSocket.ws === ws) {
          currentSocket.ws = null;
        }
      });

      for (const entry of currentSocket.subscriptions.values()) {
        ws.send(
          JSON.stringify({
            type: "subscribe",
            watchId: entry.watchId,
            workspaceRoot: entry.workspaceRoot,
            paths: [entry.relativePath],
          }),
        );
      }

      return ws;
    })();

    try {
      await currentSocket.connecting;
    } finally {
      currentSocket.connecting = null;
    }

    return currentSocket;
  };

  const ensureParentDirWatcher = (entry: TrackedFileEntry) => {
    let dirEntry = parentWatchers.get(entry.parentDir);

    if (!dirEntry) {
      const files = new Map<string, TrackedFileEntry>();

      const handle = watcher.watchDirectory(entry.parentDir, (event: WorkspaceWatchEvent) => {
        if (disposed) return;

        if (event.kind === "overflow") {
          for (const tracked of files.values()) {
            enqueueFileWork(tracked, () => handleLocalChange(tracked));
          }

          return;
        }

        const baseName = canonicalizeLocalMirrorPath(NodePath.basename(event.fileName));

        if (isIgnoredLocalMirrorFileName(baseName)) return;

        const matched = files.get(baseName);

        if (matched !== undefined) {
          enqueueFileWork(matched, () => handleLocalChange(matched));
        }
      });

      dirEntry = { handle, files };
      parentWatchers.set(entry.parentDir, dirEntry);
    }

    dirEntry.files.set(entry.fileName, entry);
  };

  const materializeFile = async (
    input: DesktopLocalMirrorMaterializeFileInput,
  ): Promise<DesktopLocalMirrorMaterializeFileResult> => {
    await ensureLocalMirrorCacheDirectories(options.cacheRoot, platform);

    const resolveInput: Types.Mutable<Parameters<typeof resolveSingleFileCachePaths>[0]> = {
      cacheRoot: options.cacheRoot,
      environmentId: input.environmentId,
      workspaceRoot: input.workspaceRoot,
      relativePath: input.relativePath,
    };

    if (input.environmentLabel !== undefined) {
      resolveInput.environmentLabel = input.environmentLabel;
    }

    const paths = resolveSingleFileCachePaths(resolveInput);

    if (!paths.ok) {
      return {
        ok: false,
        code: "blocked",
        message: `Blocked remote file path (${paths.reason}).`,
      };
    }

    const fetched = await fetchRemoteFile(
      input.environmentId,
      input.workspaceRoot,
      paths.normalizedRelativePath,
    );

    if (!fetched.ok) {
      return fetched;
    }

    const existing = trackedFiles.get(paths.ancestorKey);

    if (existing) {
      enqueueFileWork(existing, () => applyRemoteBytes(existing, fetched));
      await existing.queue;

      return {
        ok: true,
        localPath: existing.localPath,
        sha256: existing.ancestor.sha256,
        executable: existing.ancestor.executable,
        sizeBytes: existing.ancestor.sizeBytes,
      };
    }

    const caps = await getFsCapabilities();

    const written = await atomicWriteBytes({
      targetPath: paths.localPath,
      stagingDirPath: paths.stagingDirPath,
      bytes: fetched.bytes,
      executable: fetched.executable,
      supportsExecBit: caps.supportsExecBit,
      platform,
      renameOptions,
    });

    const ancestor: AncestorRecord = {
      environmentId: input.environmentId,
      workspaceRoot: input.workspaceRoot,
      relativePath: paths.normalizedRelativePath,
      localPath: paths.localPath,
      sha256: fetched.sha256,
      executable: fetched.executable,
      sizeBytes: fetched.bytes.byteLength,
      mtimeMs: written.mtimeMs,
    };

    await persistAncestor(
      paths.ancestorFilePath,
      paths.stagingDirPath,
      ancestor,
      caps.supportsExecBit,
      platform,
      renameOptions,
    );

    const entry: TrackedFileEntry = {
      key: paths.ancestorKey,
      watchId: `f-${paths.ancestorKey.slice(0, 12)}`,
      environmentId: input.environmentId,
      workspaceRoot: input.workspaceRoot,
      relativePath: paths.normalizedRelativePath,
      localPath: paths.localPath,
      parentDir: NodePath.dirname(paths.localPath),
      fileName: NodePath.basename(paths.localPath),
      ancestorFilePath: paths.ancestorFilePath,
      conflictDirPath: paths.conflictDirPath,
      stagingDirPath: paths.stagingDirPath,
      ancestor,
      state: "synced",
      queue: Promise.resolve(),
    };

    trackedFiles.set(entry.key, entry);
    ensureParentDirWatcher(entry);

    const envSocket = await ensureEnvironmentWatchSocket(input.environmentId);
    envSocket.subscriptions.set(entry.watchId, entry);

    if (envSocket.ws && envSocket.ws.readyState === 1) {
      envSocket.ws.send(
        JSON.stringify({
          type: "subscribe",
          watchId: entry.watchId,
          workspaceRoot: entry.workspaceRoot,
          paths: [entry.relativePath],
        }),
      );
    }

    emitStatus();

    return {
      ok: true,
      localPath: entry.localPath,
      sha256: ancestor.sha256,
      executable: ancestor.executable,
      sizeBytes: ancestor.sizeBytes,
    };
  };

  const closeFile = async (input: DesktopLocalMirrorCloseFileInput): Promise<void> => {
    const paths = resolveSingleFileCachePaths({
      cacheRoot: options.cacheRoot,
      environmentId: input.environmentId,
      workspaceRoot: input.workspaceRoot,
      relativePath: input.relativePath,
    });

    if (!paths.ok) return;

    const entry = trackedFiles.get(paths.ancestorKey);

    if (!entry) return;

    trackedFiles.delete(entry.key);

    const dirEntry = parentWatchers.get(entry.parentDir);

    if (dirEntry) {
      dirEntry.files.delete(entry.fileName);

      if (dirEntry.files.size === 0) {
        parentWatchers.delete(entry.parentDir);
        await Promise.resolve(dirEntry.handle.close()).catch(() => undefined);
      }
    }

    const envSocket = envSockets.get(entry.environmentId);

    if (envSocket) {
      envSocket.subscriptions.delete(entry.watchId);

      if (envSocket.ws && envSocket.ws.readyState === 1) {
        envSocket.ws.send(JSON.stringify({ type: "unsubscribe", watchId: entry.watchId }));
      }

      if (envSocket.subscriptions.size === 0) {
        envSocket.ws?.close();
        envSockets.delete(entry.environmentId);
      }
    }

    emitStatus();
  };

  const flushPending = async (): Promise<void> => {
    while (pendingWork.size > 0) {
      await Promise.all(pendingWork);
    }
  };

  const dispose = async (): Promise<void> => {
    disposed = true;

    for (const dirEntry of parentWatchers.values()) {
      await Promise.resolve(dirEntry.handle.close()).catch(() => undefined);
    }

    parentWatchers.clear();

    for (const envSocket of envSockets.values()) {
      envSocket.ws?.close();
    }

    envSockets.clear();
    trackedFiles.clear();
    await ownedWatcher?.dispose();
  };

  return {
    materializeFile,
    closeFile,
    listStatus,
    flushPending,
    dispose,
  };
}
