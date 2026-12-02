// @effect-diagnostics globalTimers:off globalFetch:off globalDate:off nodeBuiltinImport:off -- Runs inside the Electron UtilityProcess sync engine outside Effect runtime.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import {
  DEFAULT_LOCAL_MIRROR_FILTER_OVERRIDES,
  LOCAL_MIRROR_DEFAULT_BULK_FILE_BYTES,
  LOCAL_MIRROR_EXECUTABLE_HEADER,
  LOCAL_MIRROR_FILE_ROUTE,
  LOCAL_MIRROR_IF_MATCH_NONE,
  LOCAL_MIRROR_MANIFEST_ROUTE,
  LOCAL_MIRROR_OPS_ROUTE,
  LOCAL_MIRROR_PACK_ROUTE,
  LOCAL_MIRROR_SAFETY_VALVE_MAX_BYTES,
  LOCAL_MIRROR_SAFETY_VALVE_MAX_FILES,
  LOCAL_MIRROR_SHA256_HEADER,
  LocalMirrorConflictResponseSchema,
  LocalMirrorManifestResponseSchema,
  LocalMirrorPackMetaSchema,
  LocalMirrorWatchServerMessageSchema,
  type DesktopLocalMirrorAccessCredentials,
  type DesktopLocalMirrorCircuitBreaker,
  type DesktopLocalMirrorCircuitBreakerActionInput,
  type DesktopLocalMirrorCircuitBreakerActionResult,
  type DesktopLocalMirrorConflictDiffInput,
  type DesktopLocalMirrorConflictDiffResult,
  type DesktopLocalMirrorDownloadSkippedFileInput,
  type DesktopLocalMirrorFileSyncState,
  type DesktopLocalMirrorGetMirrorStateInput,
  type DesktopLocalMirrorListConflictsInput,
  type DesktopLocalMirrorMaterializeFileInput,
  type DesktopLocalMirrorMaterializeFileResult,
  type DesktopLocalMirrorOpenWorkspaceInput,
  type DesktopLocalMirrorOpenWorkspaceResult,
  type DesktopLocalMirrorResolveConflictInput,
  type DesktopLocalMirrorResolveConflictResult,
  type DesktopLocalMirrorRouteUpdateInput,
  type DesktopLocalMirrorStopMirrorInput,
  type DesktopLocalMirrorWorkspaceConflict,
  type DesktopLocalMirrorWorkspaceStatus,
  type EnvironmentId,
  type LocalMirrorFilterOverrides,
  type LocalMirrorManifestRequest,
  type LocalMirrorOpsRequest,
  type LocalMirrorSafetyValveSummary,
  type LocalMirrorSkippedLargeFile,
  type LocalMirrorWatchServerMessage,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  isExcludedLocalMirrorDirectory,
  isExcludedLocalMirrorPath,
  normalizeLocalMirrorFilterOverrides,
} from "@t3tools/shared/localMirrorFilter";
import {
  createPackFrameDecoder,
  decodeDedupFileRecords,
  decodePackFramePayload,
  LOCAL_MIRROR_PACK_FRAME_KIND,
} from "@t3tools/shared/localMirrorPack";
import {
  reconcileThreeWayEntry,
  reconcileWorkspaceTrees,
  type LocalMirrorEntrySnapshot,
  type LocalMirrorFileSnapshot,
  type ThreeWayConflictReason,
} from "@t3tools/shared/localMirrorReconcile";
import {
  evaluateMassDeletionCircuitBreaker,
  formatUnifiedConflictDiff,
  isBinaryContent,
  normalizeConflictResolution,
  type LocalMirrorCircuitBreakerTrigger,
} from "@t3tools/shared/localMirrorSafety";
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
  resolveWorkspaceMirrorCachePaths,
  resolveWorkspaceMirrorChildPath,
  resolveWorkspaceMirrorKey,
} from "./LocalMirrorCacheLayout.ts";
import {
  createLocalMirrorConnectionManager,
  type LocalMirrorAuthedFetchResult,
  type LocalMirrorRouteDecision,
} from "./LocalMirrorConnectionManager.ts";
import type { LocalMirrorWebSocketLike } from "./LocalMirrorSingleFileEngine.ts";

const WINDOWS_RENAME_RETRY_MS = [20, 50, 100, 250] as const;
const MAX_ANCESTOR_BLOB_CACHE_BYTES = 1024 * 1024;
const CIRCUIT_BREAKER_SAMPLE_PATHS_LIMIT = 10;

const decodeServerMessage = Schema.decodeUnknownOption(
  Schema.fromJsonString(LocalMirrorWatchServerMessageSchema),
);

const decodeConflictResponse = Schema.decodeUnknownOption(LocalMirrorConflictResponseSchema);
const decodeManifestResponse = Schema.decodeUnknownOption(LocalMirrorManifestResponseSchema);

const decodePackMeta = Schema.decodeUnknownOption(Schema.fromJsonString(LocalMirrorPackMetaSchema));

export interface LocalMirrorWorkspaceAccessRequest {
  readonly environmentId: EnvironmentId;
  readonly method: "GET" | "PUT" | "POST" | "DELETE" | "WS";
  readonly path: string;
  readonly forceRefresh?: boolean;
}

export interface LocalMirrorWorkspaceEngineOptions {
  readonly cacheRoot: string;
  readonly requestAccess: (
    request: LocalMirrorWorkspaceAccessRequest,
  ) => Promise<DesktopLocalMirrorAccessCredentials | null>;
  readonly watcher?: WorkspaceWatcher;
  readonly fetchFn?: (input: string | URL, init?: RequestInit) => Promise<Response>;
  readonly createWebSocket?: (url: string) => LocalMirrorWebSocketLike;
  readonly onMirrorStateChange?: (mirrors: readonly DesktopLocalMirrorWorkspaceStatus[]) => void;
  readonly platform?: NodeJS.Platform;
  readonly now?: () => number;
}

interface PersistedWorkspaceAncestorDb {
  readonly version: 1;
  readonly environmentId: EnvironmentId;
  readonly workspaceRoot: string;
  readonly entries: Record<string, LocalMirrorEntrySnapshot>;
}

interface ActiveWorkspaceMirror {
  readonly mirrorKey: string;
  readonly watchId: string;
  readonly environmentId: EnvironmentId;
  readonly workspaceRoot: string;
  readonly localPath: string;
  readonly ancestorDbPath: string;
  readonly ancestorBlobsDirPath: string;
  readonly conflictDirPath: string;
  readonly stagingDirPath: string;
  readonly ancestor: Map<string, LocalMirrorEntrySnapshot>;
  readonly conflicts: Map<string, DesktopLocalMirrorWorkspaceConflict>;
  readonly dirWatchers: Map<string, WorkspaceWatchHandle>;
  readonly skippedLargeFileEntries: Map<string, LocalMirrorSkippedLargeFile>;
  filterOverrides: LocalMirrorFilterOverrides;
  hasExplicitFilterOverrides: boolean;
  readOnly: boolean;
  pendingLocalChanges: number;
  circuitBreaker: DesktopLocalMirrorCircuitBreaker | null;
  state: DesktopLocalMirrorFileSyncState;
  lastError?: string;
  queue: Promise<void>;
}

interface EnvironmentWatchSocket {
  ws: LocalMirrorWebSocketLike | null;
  connecting: Promise<LocalMirrorWebSocketLike | null> | null;
  readonly subscriptions: Map<string, ActiveWorkspaceMirror>;
}

function sha256Hex(bytes: Uint8Array): string {
  return NodeCrypto.createHash("sha256").update(bytes).digest("hex");
}

const PersistedAncestorEntrySchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("file"),
    sha256: Schema.String,
    executable: Schema.Boolean,
    sizeBytes: Schema.Number,
    mtimeMs: Schema.Number,
  }),
  Schema.Struct({
    kind: Schema.Literal("dir"),
    mtimeMs: Schema.optionalKey(Schema.Number),
  }),
]);

const PersistedWorkspaceAncestorDbSchema = Schema.Struct({
  version: Schema.Literal(1),
  environmentId: Schema.String,
  workspaceRoot: Schema.String,
  entries: Schema.Record(Schema.String, PersistedAncestorEntrySchema),
});

const decodePersistedAncestorDb = Schema.decodeUnknownOption(
  Schema.fromJsonString(PersistedWorkspaceAncestorDbSchema),
);

const PersistedConflictMetadataSchema = Schema.Struct({
  relativePath: Schema.String,
  reason: Schema.Literals([
    "divergent-edit",
    "modify-delete-local",
    "modify-delete-remote",
    "type-mismatch",
  ]),
  ancestor: Schema.NullOr(PersistedAncestorEntrySchema),
  remote: Schema.NullOr(PersistedAncestorEntrySchema),
  detectedAtMs: Schema.optional(Schema.Number),
});

const decodePersistedConflictMetadata = Schema.decodeUnknownOption(
  Schema.fromJsonString(PersistedConflictMetadataSchema),
);

async function cacheAncestorBlob(input: {
  readonly blobsDirPath: string;
  readonly stagingDirPath: string;
  readonly sha256: string;
  readonly bytes: Uint8Array;
  readonly platform: NodeJS.Platform;
}): Promise<void> {
  if (input.bytes.byteLength > MAX_ANCESTOR_BLOB_CACHE_BYTES) return;

  if (!/^[0-9a-f]{64}$/.test(input.sha256)) return;

  const blobPath = NodePath.join(input.blobsDirPath, input.sha256);

  try {
    await NodeFSP.access(blobPath);

    return;
  } catch {
    // Cache miss; write atomically below.
  }

  await atomicWriteBytes({
    targetPath: blobPath,
    stagingDirPath: input.stagingDirPath,
    bytes: input.bytes,
    platform: input.platform,
  }).catch(() => undefined);
}

async function readOptionalBytes(filePath: string): Promise<Uint8Array | null> {
  try {
    return new Uint8Array(await NodeFSP.readFile(filePath));
  } catch (error) {
    if (error instanceof Error && errnoCode(error) === "ENOENT") return null;

    return null;
  }
}

function toCircuitBreakerStatus(
  trigger: LocalMirrorCircuitBreakerTrigger,
): DesktopLocalMirrorCircuitBreaker {
  return {
    kind: trigger.kind,
    direction: trigger.direction,
    ancestorFileCount: trigger.ancestorFileCount,
    deletedFileCount: trigger.deletedFileCount,
    remainingFileCount: trigger.remainingFileCount,
    ratio: trigger.ratio,
    sampleDeletedPaths: trigger.deletedPaths.slice(0, CIRCUIT_BREAKER_SAMPLE_PATHS_LIMIT),
    triggeredAtMs: Date.now(),
  };
}

function formatCircuitBreakerError(trigger: LocalMirrorCircuitBreakerTrigger): string {
  if (trigger.kind === "root-emptied") {
    return trigger.direction === "local-to-remote"
      ? `Sync halted: Local Mirror root became empty (0 of ${trigger.ancestorFileCount} files).`
      : `Sync halted: Remote workspace became empty (0 of ${trigger.ancestorFileCount} files).`;
  }

  const pct = Math.round(trigger.ratio * 100);

  return `Sync paused: ${trigger.deletedFileCount} of ${trigger.ancestorFileCount} files (${pct}%) were deleted locally.`;
}

function errnoCode(error: NodeJS.ErrnoException | Error | null): string | undefined {
  return Predicate.isObject(error) && "code" in error && Predicate.isString(error.code)
    ? error.code
    : undefined;
}

function buildFileApiPath(workspaceRoot: string, relativePath: string): string {
  const params = new URLSearchParams({ workspaceRoot, relativePath });

  return `${LOCAL_MIRROR_FILE_ROUTE}?${params.toString()}`;
}

function buildPackApiPath(
  workspaceRoot: string,
  encoding: "zstd" | "gzip" = "zstd",
  filterOverrides?: LocalMirrorFilterOverrides,
): string {
  const params = new URLSearchParams({ workspaceRoot, encoding });

  if (filterOverrides !== undefined) {
    for (const glob of filterOverrides.includeGlobs) {
      params.append("includeGlob", glob);
    }

    for (const glob of filterOverrides.excludeGlobs) {
      params.append("excludeGlob", glob);
    }
  }

  return `${LOCAL_MIRROR_PACK_ROUTE}?${params.toString()}`;
}

function isRemoteMutationOpKind(kind: string): boolean {
  return (
    kind === "create-remote-dir" ||
    kind === "rename-remote" ||
    kind === "push-file" ||
    kind === "delete-remote-file" ||
    kind === "delete-remote-dir"
  );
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

async function renameWithWindowsRetry(
  from: string,
  to: string,
  platform: NodeJS.Platform,
): Promise<void> {
  try {
    await NodeFSP.rename(from, to);

    return;
  } catch (error) {
    const code = error instanceof Error ? errnoCode(error) : undefined;

    if (platform !== "win32" || (code !== "EACCES" && code !== "EBUSY")) throw error;
  }

  for (let i = 0; i < WINDOWS_RENAME_RETRY_MS.length; i++) {
    await new Promise<void>((resolve) => setTimeout(resolve, WINDOWS_RENAME_RETRY_MS[i]!));

    try {
      await NodeFSP.rename(from, to);

      return;
    } catch (error) {
      const code = error instanceof Error ? errnoCode(error) : undefined;

      if ((code !== "EACCES" && code !== "EBUSY") || i === WINDOWS_RENAME_RETRY_MS.length - 1) {
        throw error;
      }
    }
  }
}

async function atomicWriteBytes(input: {
  readonly targetPath: string;
  readonly stagingDirPath: string;
  readonly bytes: Uint8Array;
  readonly executable?: boolean;
  readonly platform: NodeJS.Platform;
}): Promise<{ readonly mtimeMs: number }> {
  await NodeFSP.mkdir(NodePath.dirname(input.targetPath), { recursive: true, mode: 0o700 });
  await NodeFSP.mkdir(input.stagingDirPath, { recursive: true, mode: 0o700 });

  const stagePath = NodePath.join(input.stagingDirPath, `.wino-stage-${NodeCrypto.randomUUID()}`);

  try {
    await NodeFSP.writeFile(stagePath, input.bytes, { mode: 0o600 });

    if (input.platform !== "win32" && input.executable !== undefined) {
      await NodeFSP.chmod(stagePath, input.executable ? 0o755 : 0o644);
    }

    try {
      await renameWithWindowsRetry(stagePath, input.targetPath, input.platform);
    } catch (error) {
      if (!(error instanceof Error) || errnoCode(error) !== "EXDEV") throw error;

      const sameDirStage = NodePath.join(
        NodePath.dirname(input.targetPath),
        `.wino-stage-${NodeCrypto.randomUUID()}`,
      );

      try {
        await NodeFSP.writeFile(sameDirStage, input.bytes, { mode: 0o600 });

        if (input.platform !== "win32" && input.executable !== undefined) {
          await NodeFSP.chmod(sameDirStage, input.executable ? 0o755 : 0o644);
        }

        await renameWithWindowsRetry(sameDirStage, input.targetPath, input.platform);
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

async function persistAncestorDb(
  mirror: ActiveWorkspaceMirror,
  platform: NodeJS.Platform,
): Promise<void> {
  const entries: Record<string, LocalMirrorEntrySnapshot> = {};

  for (const [key, value] of mirror.ancestor.entries()) {
    entries[key] = value;
  }

  const db: PersistedWorkspaceAncestorDb = {
    version: 1,
    environmentId: mirror.environmentId,
    workspaceRoot: mirror.workspaceRoot,
    entries,
  };

  await atomicWriteBytes({
    targetPath: mirror.ancestorDbPath,
    stagingDirPath: mirror.stagingDirPath,
    bytes: new TextEncoder().encode(JSON.stringify(db)),
    platform,
  });
}

async function loadPersistedAncestorDb(
  ancestorDbPath: string,
): Promise<Map<string, LocalMirrorEntrySnapshot> | null> {
  try {
    const raw = await NodeFSP.readFile(ancestorDbPath, "utf8");
    const parsed = decodePersistedAncestorDb(raw);

    if (Option.isNone(parsed)) return null;

    const map = new Map<string, LocalMirrorEntrySnapshot>();

    for (const [key, value] of Object.entries(parsed.value.entries)) {
      map.set(key, value);
    }

    return map;
  } catch {
    return null;
  }
}

async function readLocalFileSnapshot(
  localPath: string,
  platform: NodeJS.Platform,
  ancestorExecutable: boolean,
): Promise<{ readonly bytes: Uint8Array; readonly snapshot: LocalMirrorFileSnapshot } | null> {
  try {
    const [stat, bytes] = await Promise.all([
      NodeFSP.lstat(localPath),
      NodeFSP.readFile(localPath),
    ]);

    if (!stat.isFile()) return null;

    return {
      bytes,
      snapshot: {
        kind: "file",
        sha256: sha256Hex(bytes),
        executable: platform === "win32" ? ancestorExecutable : (stat.mode & 0o111) !== 0,
        sizeBytes: bytes.byteLength,
        mtimeMs: stat.mtimeMs,
      },
    };
  } catch (error) {
    if (error instanceof Error && errnoCode(error) === "ENOENT") return null;
    throw error;
  }
}

async function scanLocalMirrorTree(
  mirrorLocalPath: string,
  ancestor: ReadonlyMap<string, LocalMirrorEntrySnapshot>,
  platform: NodeJS.Platform,
  filterOverrides?: LocalMirrorFilterOverrides,
): Promise<Map<string, LocalMirrorEntrySnapshot>> {
  const tree = new Map<string, LocalMirrorEntrySnapshot>();

  const stack: Array<{ readonly absDir: string; readonly relDir: string }> = [
    { absDir: mirrorLocalPath, relDir: "" },
  ];

  while (stack.length > 0) {
    const current = stack.pop()!;
    let dirents;

    try {
      dirents = await NodeFSP.readdir(current.absDir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const dirent of dirents) {
      if (dirent.isSymbolicLink()) continue;

      const name = dirent.name.normalize("NFC");
      const rel = current.relDir.length === 0 ? name : `${current.relDir}/${name}`;
      const abs = NodePath.join(current.absDir, dirent.name);

      if (dirent.isDirectory()) {
        if (isExcludedLocalMirrorDirectory(rel, filterOverrides)) continue;

        let dirStat;

        try {
          dirStat = await NodeFSP.lstat(abs);
        } catch {
          continue;
        }

        if (!dirStat.isDirectory()) continue;

        tree.set(rel, { kind: "dir", mtimeMs: dirStat.mtimeMs });
        stack.push({ absDir: abs, relDir: rel });
        continue;
      }

      if (!dirent.isFile() || isExcludedLocalMirrorPath(rel, filterOverrides)) continue;

      const ancEntry = ancestor.get(rel);
      const ancExec = ancEntry?.kind === "file" ? ancEntry.executable : false;
      const loaded = await readLocalFileSnapshot(abs, platform, ancExec).catch(() => null);

      if (loaded !== null) {
        tree.set(rel, loaded.snapshot);
      }
    }
  }

  return tree;
}

export function createLocalMirrorWorkspaceEngine(options: LocalMirrorWorkspaceEngineOptions) {
  const platform = options.platform ?? HostProcess.Platform.defaultValue();
  const watcher = options.watcher ?? createNativeOrFallbackWorkspaceWatcher();
  const fetchFn = options.fetchFn ?? ((input, init) => globalThis.fetch(input, init));
  const createWebSocket = options.createWebSocket ?? wrapNativeWebSocket;

  const connectionManagerOptions: Types.Mutable<
    Parameters<typeof createLocalMirrorConnectionManager>[0]
  > = {
    requestAccess: options.requestAccess,
    fetchFn,
  };

  if (options.now !== undefined) {
    connectionManagerOptions.now = options.now;
  }

  const connectionManager = createLocalMirrorConnectionManager(connectionManagerOptions);

  const mirrors = new Map<string, ActiveWorkspaceMirror>();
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

  const toWorkspaceStatus = (mirror: ActiveWorkspaceMirror): DesktopLocalMirrorWorkspaceStatus => {
    let syncedFiles = 0;

    for (const entry of mirror.ancestor.values()) {
      if (entry.kind === "file") syncedFiles += 1;
    }

    const skippedEntries = [...mirror.skippedLargeFileEntries.values()].sort((a, b) =>
      a.relativePath.localeCompare(b.relativePath),
    );

    const state: DesktopLocalMirrorFileSyncState =
      mirror.circuitBreaker !== null
        ? "halted"
        : mirror.state === "disconnected"
          ? "disconnected"
          : mirror.conflicts.size > 0
            ? "conflict"
            : mirror.state;

    const status: Types.Mutable<DesktopLocalMirrorWorkspaceStatus> = {
      environmentId: mirror.environmentId,
      workspaceRoot: mirror.workspaceRoot,
      localPath: mirror.localPath,
      state,
      syncedFiles,
      skippedLargeFiles: skippedEntries.length,
      skippedLargeFileEntries: skippedEntries,
      conflicts: [...mirror.conflicts.values()],
      readOnly: mirror.readOnly,
      pendingLocalChanges: mirror.pendingLocalChanges,
      circuitBreaker: mirror.circuitBreaker,
    };

    if (mirror.lastError !== undefined) {
      status.lastError = mirror.lastError;
    }

    return status;
  };

  const listMirrors = (): readonly DesktopLocalMirrorWorkspaceStatus[] =>
    [...mirrors.values()].map(toWorkspaceStatus);

  const emitMirrorState = () => {
    options.onMirrorStateChange?.(listMirrors());
  };

  const enqueueMirrorWork = (mirror: ActiveWorkspaceMirror, task: () => Promise<void>) => {
    const next = mirror.queue.then(task, task).catch(() => undefined);
    mirror.queue = next;
    trackPromise(next);

    return next;
  };

  const syncReadOnlyForEnvironment = (environmentId: EnvironmentId) => {
    const readOnly = connectionManager.isReadOnly(environmentId);

    for (const mirror of mirrors.values()) {
      if (mirror.environmentId === environmentId) {
        mirror.readOnly = readOnly;
      }
    }
  };

  const computePendingLocalChanges = async (mirror: ActiveWorkspaceMirror): Promise<number> => {
    const localTree = await scanLocalMirrorTree(mirror.localPath, mirror.ancestor, platform);

    const ops = reconcileWorkspaceTrees({
      ancestor: mirror.ancestor,
      local: localTree,
      remote: mirror.ancestor,
    });

    return ops.filter((op) => isRemoteMutationOpKind(op.kind)).length;
  };

  const authedFetchResult = async (input: {
    readonly environmentId: EnvironmentId;
    readonly method: "GET" | "PUT" | "POST" | "DELETE";
    readonly path: string;
    readonly headers?: Record<string, string>;
    readonly body?: BodyInit | Uint8Array;
  }): Promise<LocalMirrorAuthedFetchResult> => {
    const result = await connectionManager.authedFetch(input);
    syncReadOnlyForEnvironment(input.environmentId);

    return result;
  };

  const authedFetch = async (input: {
    readonly environmentId: EnvironmentId;
    readonly method: "GET" | "PUT" | "POST" | "DELETE";
    readonly path: string;
    readonly headers?: Record<string, string>;
    readonly body?: BodyInit | Uint8Array;
  }): Promise<Response | null> => {
    const result = await authedFetchResult(input);

    return result.ok ? result.response : null;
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
    const response = await authedFetch({
      environmentId,
      method: "GET",
      path: buildFileApiPath(workspaceRoot, relativePath),
    });

    if (response === null) {
      return {
        ok: false,
        code: "no-access",
        message: "No authenticated connection is available for this environment.",
      };
    }

    if (response.status === 401 || response.status === 403) {
      return {
        ok: false,
        code: response.status === 401 ? "unauthorized" : "blocked",
        message: `Remote server denied access (${response.status}).`,
      };
    }

    if (response.status === 404) {
      return { ok: false, code: "not-found", message: `Remote file not found: ${relativePath}` };
    }

    if (response.status === 413) {
      return { ok: false, code: "too-large", message: "Remote file exceeds single-file limit." };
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

    const sha256 =
      headerSha && /^[0-9a-f]{64}$/.test(headerSha) && headerSha === computedSha
        ? headerSha
        : computedSha;

    return {
      ok: true,
      bytes,
      sha256,
      executable: response.headers.get(LOCAL_MIRROR_EXECUTABLE_HEADER) === "1",
      mtimeMs: Date.now(),
    };
  };

  const clearPathConflict = async (mirror: ActiveWorkspaceMirror, relativePath: string) => {
    const existing = mirror.conflicts.get(relativePath);

    if (existing === undefined) return;

    mirror.conflicts.delete(relativePath);
    await NodeFSP.rm(existing.conflictDirPath, { recursive: true, force: true }).catch(
      () => undefined,
    );
  };

  const holdPathConflict = async (
    mirror: ActiveWorkspaceMirror,
    input: {
      readonly relativePath: string;
      readonly reason: ThreeWayConflictReason;
      readonly remoteBytes?: Uint8Array;
      readonly remoteEntry?: LocalMirrorEntrySnapshot | null;
    },
  ) => {
    const child = resolveWorkspaceMirrorChildPath(mirror.localPath, input.relativePath);

    if (!child.ok) return;

    const pathHash = NodeCrypto.createHash("sha256")
      .update(child.normalizedRelativePath)
      .digest("hex")
      .slice(0, 16);

    const entryConflictDir = NodePath.join(mirror.conflictDirPath, pathHash);

    await NodeFSP.mkdir(entryConflictDir, { recursive: true, mode: 0o700 });

    const remoteBlobPath = NodePath.join(entryConflictDir, "remote.blob");

    if (input.remoteBytes !== undefined) {
      await atomicWriteBytes({
        targetPath: remoteBlobPath,
        stagingDirPath: mirror.stagingDirPath,
        bytes: input.remoteBytes,
        platform,
      });
    } else if (input.remoteEntry === null) {
      await NodeFSP.unlink(remoteBlobPath).catch(() => undefined);
    }

    const ancestorEntry = mirror.ancestor.get(child.normalizedRelativePath) ?? null;

    if (ancestorEntry?.kind === "file") {
      const cachedAncestor = await readOptionalBytes(
        NodePath.join(mirror.ancestorBlobsDirPath, ancestorEntry.sha256),
      );

      if (cachedAncestor !== null) {
        await atomicWriteBytes({
          targetPath: NodePath.join(entryConflictDir, "ancestor.blob"),
          stagingDirPath: mirror.stagingDirPath,
          bytes: cachedAncestor,
          platform,
        });
      }
    }

    const detectedAtMs = Date.now();

    await atomicWriteBytes({
      targetPath: NodePath.join(entryConflictDir, "conflict.json"),
      stagingDirPath: mirror.stagingDirPath,
      bytes: new TextEncoder().encode(
        JSON.stringify({
          relativePath: child.normalizedRelativePath,
          reason: input.reason,
          ancestor: ancestorEntry,
          remote: input.remoteEntry ?? null,
          detectedAtMs,
        }),
      ),
      platform,
    });

    mirror.conflicts.set(child.normalizedRelativePath, {
      relativePath: child.normalizedRelativePath,
      reason: input.reason,
      localPath: child.localPath,
      conflictDirPath: entryConflictDir,
      detectedAtMs,
    });
    mirror.state = "conflict";
    emitMirrorState();
  };

  const sendRemoteOp = async (
    environmentId: EnvironmentId,
    op: LocalMirrorOpsRequest,
  ): Promise<{ readonly status: number; readonly response: Response } | null> => {
    const response = await authedFetch({
      environmentId,
      method: "POST",
      path: LOCAL_MIRROR_OPS_ROUTE,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(op),
    });

    if (response === null) return null;

    return { status: response.status, response };
  };

  const attachLocalDirWatcher = (mirror: ActiveWorkspaceMirror, dirPath: string) => {
    if (mirror.dirWatchers.has(dirPath)) return;

    const handle = watcher.watchDirectory(dirPath, (event: WorkspaceWatchEvent) => {
      if (disposed || !mirrors.has(mirror.mirrorKey)) return;

      if (event.kind === "change") {
        const candidateAbs = NodePath.join(dirPath, event.fileName);

        const rel = NodePath.relative(mirror.localPath, candidateAbs)
          .replace(/\\/g, "/")
          .normalize("NFC");

        if (rel.length === 0 || rel.startsWith("../") || rel === "..") return;

        if (isExcludedLocalMirrorPath(rel, mirror.filterOverrides)) return;
      }

      enqueueMirrorWork(mirror, () => syncLocalChangesToRemote(mirror));
    });

    mirror.dirWatchers.set(dirPath, handle);
  };

  const syncLocalDirWatchers = async (mirror: ActiveWorkspaceMirror) => {
    attachLocalDirWatcher(mirror, mirror.localPath);

    const activeDirs = new Set<string>([mirror.localPath]);

    const stack: Array<{ readonly abs: string; readonly rel: string }> = [
      { abs: mirror.localPath, rel: "" },
    ];

    while (stack.length > 0) {
      const current = stack.pop()!;
      let dirents;

      try {
        dirents = await NodeFSP.readdir(current.abs, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const dirent of dirents) {
        if (!dirent.isDirectory() || dirent.isSymbolicLink()) continue;

        const name = dirent.name.normalize("NFC");
        const rel = current.rel.length === 0 ? name : `${current.rel}/${name}`;

        if (isExcludedLocalMirrorDirectory(rel, mirror.filterOverrides)) continue;

        const abs = NodePath.join(current.abs, dirent.name);
        activeDirs.add(abs);
        attachLocalDirWatcher(mirror, abs);
        stack.push({ abs, rel });
      }
    }

    for (const [watchedDir, handle] of mirror.dirWatchers.entries()) {
      if (!activeDirs.has(watchedDir)) {
        mirror.dirWatchers.delete(watchedDir);
        await Promise.resolve(handle.close()).catch(() => undefined);
      }
    }
  };

  const reconcileWithRemoteManifest = async (
    mirror: ActiveWorkspaceMirror,
    reconcileOptions?: { readonly allowConfirmedCircuitBreaker?: boolean },
  ): Promise<boolean> => {
    if (disposed || !mirrors.has(mirror.mirrorKey)) return false;

    if (mirror.circuitBreaker !== null && reconcileOptions?.allowConfirmedCircuitBreaker !== true) {
      return false;
    }

    const fetchResult = await authedFetchResult({
      environmentId: mirror.environmentId,
      method: "POST",
      path: LOCAL_MIRROR_MANIFEST_ROUTE,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workspaceRoot: mirror.workspaceRoot }),
    });

    if (!fetchResult.ok) {
      mirror.pendingLocalChanges = await computePendingLocalChanges(mirror);

      if (fetchResult.reason === "offline" || fetchResult.reason === "network-error") {
        mirror.state = "disconnected";
        mirror.lastError = "Disconnected while reconciling Local Mirror.";
      } else {
        mirror.state = "error";
        mirror.lastError = fetchResult.message;
      }

      emitMirrorState();

      return false;
    }

    const response = fetchResult.response;
    mirror.readOnly = fetchResult.readOnly;

    if (!response.ok) {
      mirror.state = "error";
      mirror.lastError = `Manifest reconciliation failed (HTTP ${response.status}).`;
      emitMirrorState();

      return false;
    }

    const decoded = decodeManifestResponse(await response.json());

    if (Option.isNone(decoded)) {
      mirror.state = "error";
      mirror.lastError = "Invalid manifest response from remote server.";
      emitMirrorState();

      return false;
    }

    const manifest = decoded.value;

    if (manifest.appliedFilter !== undefined) {
      mirror.filterOverrides = normalizeLocalMirrorFilterOverrides(manifest.appliedFilter);
    }

    const remoteTree = new Map<string, LocalMirrorEntrySnapshot>();

    for (const entry of manifest.entries) {
      if (isExcludedLocalMirrorPath(entry.relativePath, mirror.filterOverrides)) continue;

      if (entry.kind === "dir") {
        remoteTree.set(entry.relativePath, { kind: "dir", mtimeMs: entry.mtimeMs });
      } else {
        remoteTree.set(entry.relativePath, {
          kind: "file",
          sha256: entry.sha256,
          executable: entry.executable,
          sizeBytes: entry.sizeBytes,
          mtimeMs: entry.mtimeMs,
        });
      }
    }

    // Track pending >10MB skipped files, while preserving any that the user explicitly downloaded.
    mirror.skippedLargeFileEntries.clear();

    for (const skipped of manifest.skippedLargeFiles) {
      const existingAncestor = mirror.ancestor.get(skipped.relativePath);

      if (existingAncestor?.kind === "file") {
        remoteTree.set(skipped.relativePath, existingAncestor);
      } else {
        mirror.skippedLargeFileEntries.set(skipped.relativePath, skipped);
      }
    }

    const localTree = await scanLocalMirrorTree(
      mirror.localPath,
      mirror.ancestor,
      platform,
      mirror.filterOverrides,
    );

    const ops = reconcileWorkspaceTrees({
      ancestor: mirror.ancestor,
      local: localTree,
      remote: remoteTree,
      heldPaths: new Set(mirror.conflicts.keys()),
    });

    const handleWriteScopeDenied = async (resp: Response | null): Promise<boolean> => {
      if (resp === null || resp.status !== 403) return false;

      if (await connectionManager.inspectForbiddenScopeNarrowing(resp)) {
        connectionManager.markReadOnly(mirror.environmentId);
        syncReadOnlyForEnvironment(mirror.environmentId);

        return true;
      }

      return false;
    };

    const breakerTrigger = evaluateMassDeletionCircuitBreaker({
      ancestor: mirror.ancestor,
      local: localTree,
      remote: remoteTree,
      ops,
    });

    if (
      breakerTrigger !== null &&
      reconcileOptions?.allowConfirmedCircuitBreaker !== true &&
      !(mirror.readOnly && breakerTrigger.direction === "local-to-remote")
    ) {
      mirror.circuitBreaker = toCircuitBreakerStatus(breakerTrigger);
      mirror.state = "halted";
      mirror.lastError = formatCircuitBreakerError(breakerTrigger);
      emitMirrorState();

      return false;
    }

    for (const op of ops) {
      if (mirror.readOnly && isRemoteMutationOpKind(op.kind)) {
        continue;
      }

      if (op.kind === "create-local-dir") {
        const child = resolveWorkspaceMirrorChildPath(mirror.localPath, op.relativePath);

        if (!child.ok) continue;

        await NodeFSP.mkdir(child.localPath, { recursive: true, mode: 0o700 });
        mirror.ancestor.set(child.normalizedRelativePath, { kind: "dir", mtimeMs: Date.now() });
        attachLocalDirWatcher(mirror, child.localPath);
      } else if (op.kind === "create-remote-dir") {
        const res = await sendRemoteOp(mirror.environmentId, {
          op: "mkdir",
          workspaceRoot: mirror.workspaceRoot,
          relativePath: op.relativePath,
        });

        if (res && res.status === 200) {
          mirror.ancestor.set(op.relativePath, { kind: "dir", mtimeMs: Date.now() });
        } else if (res) {
          await handleWriteScopeDenied(res.response);
        }
      } else if (op.kind === "rename-local") {
        const fromChild = resolveWorkspaceMirrorChildPath(mirror.localPath, op.fromRelativePath);
        const toChild = resolveWorkspaceMirrorChildPath(mirror.localPath, op.toRelativePath);

        if (!fromChild.ok || !toChild.ok) continue;

        await NodeFSP.mkdir(NodePath.dirname(toChild.localPath), { recursive: true, mode: 0o700 });
        await renameWithWindowsRetry(fromChild.localPath, toChild.localPath, platform);
        mirror.ancestor.delete(fromChild.normalizedRelativePath);
        mirror.ancestor.set(toChild.normalizedRelativePath, op.remote);
        mirror.conflicts.delete(fromChild.normalizedRelativePath);
        mirror.conflicts.delete(toChild.normalizedRelativePath);
      } else if (op.kind === "rename-remote") {
        const res = await sendRemoteOp(mirror.environmentId, {
          op: "rename",
          workspaceRoot: mirror.workspaceRoot,
          fromRelativePath: op.fromRelativePath,
          toRelativePath: op.toRelativePath,
          expectedFromSha256: op.expectedFromSha256,
        });

        if (res && res.status === 200) {
          mirror.ancestor.delete(op.fromRelativePath);
          mirror.ancestor.set(op.toRelativePath, op.local);
        } else if (res) {
          await handleWriteScopeDenied(res.response);
        }
      } else if (op.kind === "pull-file") {
        if (mirror.conflicts.has(op.relativePath)) continue;

        const child = resolveWorkspaceMirrorChildPath(mirror.localPath, op.relativePath);

        if (!child.ok) continue;

        const fetched = await fetchRemoteFile(
          mirror.environmentId,
          mirror.workspaceRoot,
          child.normalizedRelativePath,
        );

        if (!fetched.ok) continue;

        const written = await atomicWriteBytes({
          targetPath: child.localPath,
          stagingDirPath: mirror.stagingDirPath,
          bytes: fetched.bytes,
          executable: fetched.executable,
          platform,
        });

        mirror.ancestor.set(child.normalizedRelativePath, {
          kind: "file",
          sha256: fetched.sha256,
          executable: fetched.executable,
          sizeBytes: fetched.bytes.byteLength,
          mtimeMs: written.mtimeMs,
        });
        await cacheAncestorBlob({
          blobsDirPath: mirror.ancestorBlobsDirPath,
          stagingDirPath: mirror.stagingDirPath,
          sha256: fetched.sha256,
          bytes: fetched.bytes,
          platform,
        });
      } else if (op.kind === "push-file") {
        if (mirror.conflicts.has(op.relativePath)) continue;

        const child = resolveWorkspaceMirrorChildPath(mirror.localPath, op.relativePath);

        if (!child.ok) continue;

        const loaded = await readLocalFileSnapshot(
          child.localPath,
          platform,
          op.local.executable,
        ).catch(() => null);

        if (loaded === null) continue;

        const putResp = await authedFetch({
          environmentId: mirror.environmentId,
          method: "PUT",
          path: buildFileApiPath(mirror.workspaceRoot, child.normalizedRelativePath),
          headers: {
            "If-Match": op.expectedSha256,
            [LOCAL_MIRROR_EXECUTABLE_HEADER]: loaded.snapshot.executable ? "1" : "0",
            "Content-Type": "application/octet-stream",
          },
          body: loaded.bytes,
        });

        if (putResp && putResp.ok) {
          mirror.ancestor.set(child.normalizedRelativePath, loaded.snapshot);
          await cacheAncestorBlob({
            blobsDirPath: mirror.ancestorBlobsDirPath,
            stagingDirPath: mirror.stagingDirPath,
            sha256: loaded.snapshot.sha256,
            bytes: loaded.bytes,
            platform,
          });
        } else if (putResp && (await handleWriteScopeDenied(putResp))) {
          continue;
        } else if (putResp && putResp.status === 409) {
          const fetched = await fetchRemoteFile(
            mirror.environmentId,
            mirror.workspaceRoot,
            child.normalizedRelativePath,
          );

          if (
            fetched.ok &&
            fetched.sha256 === loaded.snapshot.sha256 &&
            fetched.executable === loaded.snapshot.executable
          ) {
            mirror.ancestor.set(child.normalizedRelativePath, loaded.snapshot);
            await cacheAncestorBlob({
              blobsDirPath: mirror.ancestorBlobsDirPath,
              stagingDirPath: mirror.stagingDirPath,
              sha256: loaded.snapshot.sha256,
              bytes: loaded.bytes,
              platform,
            });
          } else {
            const conflictInput: Types.Mutable<Parameters<typeof holdPathConflict>[1]> = {
              relativePath: child.normalizedRelativePath,
              reason:
                !fetched.ok && fetched.code === "not-found"
                  ? "modify-delete-local"
                  : "divergent-edit",
              remoteEntry: fetched.ok
                ? {
                    kind: "file",
                    sha256: fetched.sha256,
                    executable: fetched.executable,
                    sizeBytes: fetched.bytes.byteLength,
                    mtimeMs: fetched.mtimeMs,
                  }
                : null,
            };

            if (fetched.ok) {
              conflictInput.remoteBytes = fetched.bytes;
            }

            await holdPathConflict(mirror, conflictInput);
          }
        }
      } else if (op.kind === "advance-ancestor") {
        if (op.entry === null) {
          mirror.ancestor.delete(op.relativePath);
        } else {
          mirror.ancestor.set(op.relativePath, op.entry);
        }

        await clearPathConflict(mirror, op.relativePath);
      } else if (op.kind === "delete-local-file") {
        if (mirror.conflicts.has(op.relativePath)) continue;

        const child = resolveWorkspaceMirrorChildPath(mirror.localPath, op.relativePath);

        if (!child.ok) continue;

        await NodeFSP.unlink(child.localPath).catch(() => undefined);
        mirror.ancestor.delete(child.normalizedRelativePath);
      } else if (op.kind === "delete-remote-file") {
        if (mirror.conflicts.has(op.relativePath)) continue;

        const delResp = await authedFetch({
          environmentId: mirror.environmentId,
          method: "DELETE",
          path: buildFileApiPath(mirror.workspaceRoot, op.relativePath),
          headers: { "If-Match": op.expectedSha256 },
        });

        if (delResp && (delResp.ok || delResp.status === 404)) {
          mirror.ancestor.delete(op.relativePath);
        } else if (delResp && (await handleWriteScopeDenied(delResp))) {
          continue;
        } else if (delResp && delResp.status === 409) {
          await holdPathConflict(mirror, {
            relativePath: op.relativePath,
            reason: "modify-delete-remote",
          });
        }
      } else if (op.kind === "delete-local-dir") {
        const child = resolveWorkspaceMirrorChildPath(mirror.localPath, op.relativePath);

        if (!child.ok) continue;

        await NodeFSP.rmdir(child.localPath).catch(() => undefined);
        mirror.ancestor.delete(child.normalizedRelativePath);
      } else if (op.kind === "delete-remote-dir") {
        const res = await sendRemoteOp(mirror.environmentId, {
          op: "rmdir",
          workspaceRoot: mirror.workspaceRoot,
          relativePath: op.relativePath,
        });

        if (res && res.status === 200) {
          mirror.ancestor.delete(op.relativePath);
        } else if (res) {
          await handleWriteScopeDenied(res.response);
        }
      } else if (op.kind === "conflict") {
        const fetched =
          op.remote?.kind === "file"
            ? await fetchRemoteFile(mirror.environmentId, mirror.workspaceRoot, op.relativePath)
            : null;

        const conflictInput: Types.Mutable<Parameters<typeof holdPathConflict>[1]> = {
          relativePath: op.relativePath,
          reason: op.reason,
          remoteEntry: op.remote,
        };

        if (fetched?.ok) {
          conflictInput.remoteBytes = fetched.bytes;
        }

        await holdPathConflict(mirror, conflictInput);
      }
    }

    await syncLocalDirWatchers(mirror);
    await persistAncestorDb(mirror, platform);
    mirror.pendingLocalChanges = await computePendingLocalChanges(mirror);

    if (mirror.conflicts.size === 0) {
      mirror.state = "synced";
      delete mirror.lastError;
    } else {
      mirror.state = "conflict";
    }

    emitMirrorState();

    return true;
  };

  const syncLocalChangesToRemote = async (
    mirror: ActiveWorkspaceMirror,
    syncOptions?: { readonly allowConfirmedCircuitBreaker?: boolean },
  ) => {
    if (disposed || !mirrors.has(mirror.mirrorKey)) return;

    if (mirror.circuitBreaker !== null && syncOptions?.allowConfirmedCircuitBreaker !== true) {
      return;
    }

    await syncLocalDirWatchers(mirror);

    const localTree = await scanLocalMirrorTree(
      mirror.localPath,
      mirror.ancestor,
      platform,
      mirror.filterOverrides,
    );

    const ops = reconcileWorkspaceTrees({
      ancestor: mirror.ancestor,
      local: localTree,
      remote: mirror.ancestor,
      heldPaths: new Set(mirror.conflicts.keys()),
    });

    const pendingCount = ops.filter((op) => isRemoteMutationOpKind(op.kind)).length;

    if (ops.length === 0) {
      if (mirror.pendingLocalChanges !== 0) {
        mirror.pendingLocalChanges = 0;
        emitMirrorState();
      }

      return;
    }

    mirror.pendingLocalChanges = pendingCount;

    if (mirror.readOnly || connectionManager.isReadOnly(mirror.environmentId)) {
      mirror.readOnly = true;
      emitMirrorState();

      return;
    }

    if (mirror.state === "disconnected" || connectionManager.isOffline(mirror.environmentId)) {
      mirror.state = "disconnected";
      emitMirrorState();

      return;
    }

    const handleWriteScopeDenied = async (resp: Response): Promise<boolean> => {
      if (resp.status !== 403) return false;

      if (await connectionManager.inspectForbiddenScopeNarrowing(resp)) {
        connectionManager.markReadOnly(mirror.environmentId);
        syncReadOnlyForEnvironment(mirror.environmentId);
        mirror.pendingLocalChanges = await computePendingLocalChanges(mirror);

        if (mirror.conflicts.size === 0) {
          mirror.state = "synced";
          delete mirror.lastError;
        }

        emitMirrorState();

        return true;
      }

      return false;
    };

    const breakerTrigger = evaluateMassDeletionCircuitBreaker({
      ancestor: mirror.ancestor,
      local: localTree,
      remote: mirror.ancestor,
      ops,
    });

    if (breakerTrigger !== null && syncOptions?.allowConfirmedCircuitBreaker !== true) {
      mirror.circuitBreaker = toCircuitBreakerStatus(breakerTrigger);
      mirror.state = "halted";
      mirror.lastError = formatCircuitBreakerError(breakerTrigger);
      emitMirrorState();

      return;
    }

    let needsFullReconcile = false;
    let mutatedAncestor = false;

    for (const op of ops) {
      if (op.kind === "create-remote-dir") {
        const res = await sendRemoteOp(mirror.environmentId, {
          op: "mkdir",
          workspaceRoot: mirror.workspaceRoot,
          relativePath: op.relativePath,
        });

        if (res === null) {
          mirror.state = "disconnected";
          mirror.pendingLocalChanges = await computePendingLocalChanges(mirror);
          emitMirrorState();

          return;
        }

        if (res.status === 200) {
          mirror.ancestor.set(op.relativePath, { kind: "dir", mtimeMs: Date.now() });
          mutatedAncestor = true;
        } else if (await handleWriteScopeDenied(res.response)) {
          return;
        }
      } else if (op.kind === "rename-remote") {
        if (mirror.conflicts.has(op.fromRelativePath) || mirror.conflicts.has(op.toRelativePath)) {
          continue;
        }

        const res = await sendRemoteOp(mirror.environmentId, {
          op: "rename",
          workspaceRoot: mirror.workspaceRoot,
          fromRelativePath: op.fromRelativePath,
          toRelativePath: op.toRelativePath,
          expectedFromSha256: op.expectedFromSha256,
        });

        if (res === null) {
          mirror.state = "disconnected";
          mirror.pendingLocalChanges = await computePendingLocalChanges(mirror);
          emitMirrorState();

          return;
        }

        if (res.status === 200) {
          mirror.ancestor.delete(op.fromRelativePath);
          mirror.ancestor.set(op.toRelativePath, op.local);
          mutatedAncestor = true;
        } else if (await handleWriteScopeDenied(res.response)) {
          return;
        } else if (res.status === 409) {
          needsFullReconcile = true;
        }
      } else if (op.kind === "push-file") {
        if (mirror.conflicts.has(op.relativePath)) continue;

        const child = resolveWorkspaceMirrorChildPath(mirror.localPath, op.relativePath);

        if (!child.ok) continue;

        const loaded = await readLocalFileSnapshot(
          child.localPath,
          platform,
          op.local.executable,
        ).catch(() => null);

        if (loaded === null) continue;

        const putResp = await authedFetch({
          environmentId: mirror.environmentId,
          method: "PUT",
          path: buildFileApiPath(mirror.workspaceRoot, child.normalizedRelativePath),
          headers: {
            "If-Match": op.expectedSha256,
            [LOCAL_MIRROR_EXECUTABLE_HEADER]: loaded.snapshot.executable ? "1" : "0",
            "Content-Type": "application/octet-stream",
          },
          body: loaded.bytes,
        });

        if (putResp === null) {
          mirror.state = "disconnected";
          mirror.pendingLocalChanges = await computePendingLocalChanges(mirror);
          emitMirrorState();

          return;
        }

        if (putResp.ok) {
          mirror.ancestor.set(child.normalizedRelativePath, loaded.snapshot);
          await cacheAncestorBlob({
            blobsDirPath: mirror.ancestorBlobsDirPath,
            stagingDirPath: mirror.stagingDirPath,
            sha256: loaded.snapshot.sha256,
            bytes: loaded.bytes,
            platform,
          });
          mutatedAncestor = true;
        } else if (await handleWriteScopeDenied(putResp)) {
          return;
        } else if (putResp.status === 409) {
          needsFullReconcile = true;
        }
      } else if (op.kind === "delete-remote-file") {
        if (mirror.conflicts.has(op.relativePath)) continue;

        const delResp = await authedFetch({
          environmentId: mirror.environmentId,
          method: "DELETE",
          path: buildFileApiPath(mirror.workspaceRoot, op.relativePath),
          headers: { "If-Match": op.expectedSha256 },
        });

        if (delResp === null) {
          mirror.state = "disconnected";
          mirror.pendingLocalChanges = await computePendingLocalChanges(mirror);
          emitMirrorState();

          return;
        }

        if (delResp.ok || delResp.status === 404) {
          mirror.ancestor.delete(op.relativePath);
          mutatedAncestor = true;
        } else if (await handleWriteScopeDenied(delResp)) {
          return;
        } else if (delResp.status === 409) {
          needsFullReconcile = true;
        }
      } else if (op.kind === "delete-remote-dir") {
        const res = await sendRemoteOp(mirror.environmentId, {
          op: "rmdir",
          workspaceRoot: mirror.workspaceRoot,
          relativePath: op.relativePath,
        });

        if (res === null) {
          mirror.state = "disconnected";
          mirror.pendingLocalChanges = await computePendingLocalChanges(mirror);
          emitMirrorState();

          return;
        }

        if (res.status === 200) {
          mirror.ancestor.delete(op.relativePath);
          mutatedAncestor = true;
        } else if (await handleWriteScopeDenied(res.response)) {
          return;
        }
      }
    }

    if (mutatedAncestor) {
      await persistAncestorDb(mirror, platform);
      mirror.pendingLocalChanges = await computePendingLocalChanges(mirror);
      emitMirrorState();
    }

    if (needsFullReconcile) {
      await reconcileWithRemoteManifest(mirror);
    }
  };

  const applyIncomingRemoteFile = async (
    mirror: ActiveWorkspaceMirror,
    relativePath: string,
    remote: {
      readonly bytes: Uint8Array;
      readonly sha256: string;
      readonly executable: boolean;
      readonly mtimeMs: number;
    },
  ) => {
    if (isExcludedLocalMirrorPath(relativePath, mirror.filterOverrides)) return;

    const child = resolveWorkspaceMirrorChildPath(mirror.localPath, relativePath);

    if (!child.ok) return;

    const ancEntry = mirror.ancestor.get(child.normalizedRelativePath) ?? null;
    const ancExec = ancEntry?.kind === "file" ? ancEntry.executable : false;

    const localLoaded = await readLocalFileSnapshot(child.localPath, platform, ancExec).catch(
      () => null,
    );

    const remoteSnap: LocalMirrorFileSnapshot = {
      kind: "file",
      sha256: remote.sha256,
      executable: remote.executable,
      sizeBytes: remote.bytes.byteLength,
      mtimeMs: remote.mtimeMs,
    };

    const action = reconcileThreeWayEntry({
      ancestor: ancEntry,
      local: localLoaded?.snapshot ?? null,
      remote: remoteSnap,
    });

    if (action.kind === "noop") return;

    if (action.kind === "advance-ancestor") {
      mirror.ancestor.set(child.normalizedRelativePath, remoteSnap);
      await clearPathConflict(mirror, child.normalizedRelativePath);
      await cacheAncestorBlob({
        blobsDirPath: mirror.ancestorBlobsDirPath,
        stagingDirPath: mirror.stagingDirPath,
        sha256: remote.sha256,
        bytes: remote.bytes,
        platform,
      });
      await persistAncestorDb(mirror, platform);

      if (mirror.conflicts.size === 0 && mirror.circuitBreaker === null) {
        mirror.state = "synced";
        delete mirror.lastError;
      }

      emitMirrorState();

      return;
    }

    if (action.kind === "conflict") {
      await holdPathConflict(mirror, {
        relativePath: child.normalizedRelativePath,
        reason: action.reason,
        remoteBytes: remote.bytes,
        remoteEntry: remoteSnap,
      });

      return;
    }

    if (action.kind === "pull-file") {
      if (mirror.conflicts.has(child.normalizedRelativePath)) return;

      const written = await atomicWriteBytes({
        targetPath: child.localPath,
        stagingDirPath: mirror.stagingDirPath,
        bytes: remote.bytes,
        executable: remote.executable,
        platform,
      });

      mirror.ancestor.set(child.normalizedRelativePath, {
        ...remoteSnap,
        mtimeMs: written.mtimeMs,
      });
      await cacheAncestorBlob({
        blobsDirPath: mirror.ancestorBlobsDirPath,
        stagingDirPath: mirror.stagingDirPath,
        sha256: remote.sha256,
        bytes: remote.bytes,
        platform,
      });
      await persistAncestorDb(mirror, platform);
      await syncLocalDirWatchers(mirror);
      emitMirrorState();
    }
  };

  const handleWatchMessage = (
    envSocket: EnvironmentWatchSocket,
    message: LocalMirrorWatchServerMessage,
  ) => {
    if (
      message.type === "pong" ||
      message.type === "subscribed" ||
      message.type === "unsubscribed"
    ) {
      return;
    }

    if (message.type === "error") return;

    const mirror = envSocket.subscriptions.get(message.watchId);

    if (!mirror || mirror.circuitBreaker !== null) return;

    if (message.type === "rescan_required") {
      enqueueMirrorWork(mirror, async () => {
        await reconcileWithRemoteManifest(mirror);
      });

      return;
    }

    if (message.type === "delta") {
      const bytes = new Uint8Array(Buffer.from(message.contentBase64, "base64"));

      enqueueMirrorWork(mirror, () =>
        applyIncomingRemoteFile(mirror, message.relativePath, {
          bytes,
          sha256: message.sha256,
          executable: message.executable,
          mtimeMs: message.mtimeMs,
        }),
      );

      return;
    }

    if (message.type === "invalidate") {
      if (isExcludedLocalMirrorPath(message.relativePath, mirror.filterOverrides)) return;

      const child = resolveWorkspaceMirrorChildPath(mirror.localPath, message.relativePath);

      if (!child.ok) return;

      if (message.kind === "deleted") {
        enqueueMirrorWork(mirror, async () => {
          const hadSkipped = mirror.skippedLargeFileEntries.delete(child.normalizedRelativePath);
          const ancEntry = mirror.ancestor.get(child.normalizedRelativePath) ?? null;

          if (ancEntry === null) {
            if (hadSkipped) emitMirrorState();

            return;
          }

          if (ancEntry.kind === "dir") {
            await NodeFSP.rmdir(child.localPath).catch(() => undefined);
            mirror.ancestor.delete(child.normalizedRelativePath);
            await persistAncestorDb(mirror, platform);
            await syncLocalDirWatchers(mirror);
            emitMirrorState();

            return;
          }

          const localLoaded = await readLocalFileSnapshot(
            child.localPath,
            platform,
            ancEntry.executable,
          ).catch(() => null);

          const action = reconcileThreeWayEntry({
            ancestor: ancEntry,
            local: localLoaded?.snapshot ?? null,
            remote: null,
          });

          if (action.kind === "delete-local-file") {
            if (mirror.conflicts.has(child.normalizedRelativePath)) return;

            await NodeFSP.unlink(child.localPath).catch(() => undefined);
            mirror.ancestor.delete(child.normalizedRelativePath);
            await persistAncestorDb(mirror, platform);
            emitMirrorState();
          } else if (action.kind === "advance-ancestor") {
            mirror.ancestor.delete(child.normalizedRelativePath);
            await clearPathConflict(mirror, child.normalizedRelativePath);

            if (mirror.conflicts.size === 0 && mirror.circuitBreaker === null) {
              mirror.state = "synced";
              delete mirror.lastError;
            }

            await persistAncestorDb(mirror, platform);
            emitMirrorState();
          } else if (action.kind === "conflict") {
            await holdPathConflict(mirror, {
              relativePath: child.normalizedRelativePath,
              reason: action.reason,
              remoteEntry: null,
            });
          }
        });

        return;
      }

      if (message.entryKind === "dir") {
        enqueueMirrorWork(mirror, async () => {
          await NodeFSP.mkdir(child.localPath, { recursive: true, mode: 0o700 });
          mirror.ancestor.set(child.normalizedRelativePath, { kind: "dir", mtimeMs: Date.now() });
          await persistAncestorDb(mirror, platform);
          attachLocalDirWatcher(mirror, child.localPath);
          emitMirrorState();
        });

        return;
      }

      enqueueMirrorWork(mirror, async () => {
        // Do not auto-download >10 MB files unless the user already downloaded them into this mirror.
        if (
          message.sizeBytes !== undefined &&
          message.sizeBytes > LOCAL_MIRROR_DEFAULT_BULK_FILE_BYTES &&
          !mirror.ancestor.has(child.normalizedRelativePath)
        ) {
          const skippedEntry: Types.Mutable<LocalMirrorSkippedLargeFile> = {
            relativePath: child.normalizedRelativePath,
            sizeBytes: message.sizeBytes,
            mtimeMs: message.mtimeMs ?? Date.now(),
          };

          if (message.sha256 !== undefined) skippedEntry.sha256 = message.sha256;

          mirror.skippedLargeFileEntries.set(child.normalizedRelativePath, skippedEntry);
          emitMirrorState();

          return;
        }

        const fetched = await fetchRemoteFile(
          mirror.environmentId,
          mirror.workspaceRoot,
          child.normalizedRelativePath,
        );

        if (!fetched.ok) return;

        mirror.skippedLargeFileEntries.delete(child.normalizedRelativePath);
        await applyIncomingRemoteFile(mirror, child.normalizedRelativePath, fetched);
      });
    }
  };

  const ensureEnvironmentWatchSocket = async (
    environmentId: EnvironmentId,
    wsOptions?: { readonly forceRefresh?: boolean },
  ): Promise<EnvironmentWatchSocket> => {
    let envSocket = envSockets.get(environmentId);

    if (!envSocket) {
      envSocket = { ws: null, connecting: null, subscriptions: new Map() };
      envSockets.set(environmentId, envSocket);
    }

    if (envSocket.ws && envSocket.ws.readyState === 1) return envSocket;

    if (envSocket.connecting) {
      await envSocket.connecting;

      return envSocket;
    }

    const currentSocket = envSocket;

    currentSocket.connecting = (async () => {
      const wsAccess = await connectionManager.resolveWebSocketUrl(environmentId, wsOptions);

      if (!wsAccess.ok || disposed) {
        if (!wsAccess.ok && wsAccess.reason !== "offline") {
          for (const mirror of mirrors.values()) {
            if (mirror.environmentId === environmentId) {
              mirror.state = "error";
              mirror.lastError = wsAccess.message;
            }
          }

          emitMirrorState();
        }

        return null;
      }

      syncReadOnlyForEnvironment(environmentId);

      const ws = createWebSocket(wsAccess.wsUrl);
      let intentionalClose = false;
      const originalClose = ws.close.bind(ws);

      const trackedWs: LocalMirrorWebSocketLike = {
        get readyState() {
          return ws.readyState;
        },
        addEventListener: ws.addEventListener.bind(ws),
        send: ws.send.bind(ws),
        close() {
          intentionalClose = true;
          originalClose();
        },
      };

      currentSocket.ws = trackedWs;

      ws.addEventListener("message", (event) => {
        if (!Predicate.isString(event.data)) return;

        const decoded = decodeServerMessage(event.data);

        if (Option.isSome(decoded)) {
          handleWatchMessage(currentSocket, decoded.value);
        }
      });

      ws.addEventListener("close", () => {
        if (currentSocket.ws === trackedWs) {
          currentSocket.ws = null;

          if (!disposed && !intentionalClose) {
            connectionManager.markOffline(environmentId);

            for (const mirror of mirrors.values()) {
              if (mirror.environmentId === environmentId) {
                enqueueMirrorWork(mirror, async () => {
                  mirror.state = "disconnected";
                  mirror.pendingLocalChanges = await computePendingLocalChanges(mirror);
                  emitMirrorState();
                });
              }
            }
          }
        }
      });

      await new Promise<void>((resolve) => {
        if (ws.readyState === 1) {
          resolve();

          return;
        }

        ws.addEventListener("open", () => resolve());
        ws.addEventListener("error", () => resolve());
        ws.addEventListener("close", () => resolve());
      });

      if (ws.readyState !== 1) return null;

      for (const mirror of currentSocket.subscriptions.values()) {
        trackedWs.send(
          JSON.stringify({
            type: "subscribe",
            watchId: mirror.watchId,
            workspaceRoot: mirror.workspaceRoot,
          }),
        );
      }

      return trackedWs;
    })();

    try {
      await currentSocket.connecting;
    } finally {
      currentSocket.connecting = null;
    }

    return currentSocket;
  };

  const subscribeMirrorWatch = async (mirror: ActiveWorkspaceMirror) => {
    const envSocket = await ensureEnvironmentWatchSocket(mirror.environmentId);
    envSocket.subscriptions.set(mirror.watchId, mirror);

    if (envSocket.ws && envSocket.ws.readyState === 1) {
      envSocket.ws.send(
        JSON.stringify({
          type: "subscribe",
          watchId: mirror.watchId,
          workspaceRoot: mirror.workspaceRoot,
        }),
      );
    }
  };

  const preflightSafetyValve = async (
    mirror: ActiveWorkspaceMirror,
  ): Promise<
    | { readonly ok: true }
    | {
        readonly ok: false;
        readonly code: "safety-valve-exceeded";
        readonly message: string;
        readonly safetyValve: LocalMirrorSafetyValveSummary;
      }
    | {
        readonly ok: false;
        readonly code: "no-access" | "not-found" | "blocked" | "unauthorized" | "sync-failed";
        readonly message: string;
      }
  > => {
    const bodyPayload: Types.Mutable<LocalMirrorManifestRequest> = {
      workspaceRoot: mirror.workspaceRoot,
      summaryOnly: true,
    };

    if (mirror.hasExplicitFilterOverrides) {
      bodyPayload.filterOverrides = mirror.filterOverrides;
    }

    const response = await authedFetch({
      environmentId: mirror.environmentId,
      method: "POST",
      path: LOCAL_MIRROR_MANIFEST_ROUTE,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(bodyPayload),
    });

    if (response === null) {
      return {
        ok: false,
        code: "no-access",
        message: "No authenticated connection is available for this environment.",
      };
    }

    if (response.status === 401 || response.status === 403) {
      return {
        ok: false,
        code: response.status === 401 ? "unauthorized" : "blocked",
        message: `Remote server denied Local Mirror access (${response.status}).`,
      };
    }

    if (response.status === 404) {
      return { ok: false, code: "not-found", message: "Remote workspace was not found." };
    }

    if (!response.ok) {
      return {
        ok: false,
        code: "sync-failed",
        message: `Workspace preflight failed (HTTP ${response.status}).`,
      };
    }

    const decoded = decodeManifestResponse(await response.json());

    if (Option.isNone(decoded)) {
      return { ok: true };
    }

    const manifest = decoded.value;

    if (manifest.appliedFilter !== undefined) {
      mirror.filterOverrides = normalizeLocalMirrorFilterOverrides(manifest.appliedFilter);
    }

    const safetyValve: LocalMirrorSafetyValveSummary = manifest.safetyValve ?? {
      exceeded:
        manifest.totalFiles > LOCAL_MIRROR_SAFETY_VALVE_MAX_FILES ||
        manifest.totalBytes > LOCAL_MIRROR_SAFETY_VALVE_MAX_BYTES,
      totalFiles: manifest.totalFiles,
      totalBytes: manifest.totalBytes,
      maxFiles: LOCAL_MIRROR_SAFETY_VALVE_MAX_FILES,
      maxBytes: LOCAL_MIRROR_SAFETY_VALVE_MAX_BYTES,
      topDirectories: [],
    };

    if (safetyValve.exceeded) {
      return {
        ok: false,
        code: "safety-valve-exceeded",
        message: `Workspace has ${safetyValve.totalFiles.toLocaleString()} files (${Math.round(safetyValve.totalBytes / (1024 * 1024))} MB), exceeding the Local Mirror safety limit.`,
        safetyValve,
      };
    }

    return { ok: true };
  };

  const hydrateFromPack = async (
    mirror: ActiveWorkspaceMirror,
  ): Promise<
    | { readonly ok: true }
    | {
        readonly ok: false;
        readonly code: "no-access" | "not-found" | "blocked" | "unauthorized" | "sync-failed";
        readonly message: string;
      }
  > => {
    const response = await authedFetch({
      environmentId: mirror.environmentId,
      method: "GET",
      path: buildPackApiPath(
        mirror.workspaceRoot,
        "zstd",
        mirror.hasExplicitFilterOverrides ? mirror.filterOverrides : undefined,
      ),
    });

    if (response === null) {
      return {
        ok: false,
        code: "no-access",
        message: "No authenticated connection is available for this environment.",
      };
    }

    if (response.status === 401 || response.status === 403) {
      return {
        ok: false,
        code: response.status === 401 ? "unauthorized" : "blocked",
        message: `Remote server denied Local Mirror access (${response.status}).`,
      };
    }

    if (response.status === 404) {
      return { ok: false, code: "not-found", message: "Remote workspace was not found." };
    }

    if (!response.ok) {
      return {
        ok: false,
        code: "sync-failed",
        message: `Remote pack transfer failed (HTTP ${response.status}).`,
      };
    }

    await NodeFSP.mkdir(mirror.localPath, { recursive: true, mode: 0o700 });

    if (platform !== "win32") {
      await NodeFSP.chmod(mirror.localPath, 0o700);
    }

    const decoder = createPackFrameDecoder();

    const processFrame = async (frame: {
      readonly kind: number;
      readonly encoding: number;
      readonly payload: Uint8Array;
    }) => {
      if (frame.kind === LOCAL_MIRROR_PACK_FRAME_KIND.META) {
        const metaRaw = new TextDecoder().decode(
          decodePackFramePayload(frame.encoding, frame.payload),
        );

        const parsed = decodePackMeta(metaRaw);

        if (Option.isSome(parsed)) {
          if (parsed.value.appliedFilter !== undefined) {
            mirror.filterOverrides = normalizeLocalMirrorFilterOverrides(
              parsed.value.appliedFilter,
            );
          }

          mirror.skippedLargeFileEntries.clear();

          for (const skipped of parsed.value.skippedLargeFiles) {
            if (!mirror.ancestor.has(skipped.relativePath)) {
              mirror.skippedLargeFileEntries.set(skipped.relativePath, skipped);
            }
          }

          for (const dirRel of parsed.value.dirs) {
            if (isExcludedLocalMirrorDirectory(dirRel, mirror.filterOverrides)) continue;

            const child = resolveWorkspaceMirrorChildPath(mirror.localPath, dirRel);

            if (!child.ok) continue;

            await NodeFSP.mkdir(child.localPath, { recursive: true, mode: 0o700 });
            mirror.ancestor.set(child.normalizedRelativePath, {
              kind: "dir",
              mtimeMs: Date.now(),
            });
          }
        }

        return;
      }

      if (
        frame.kind === LOCAL_MIRROR_PACK_FRAME_KIND.WAVE0 ||
        frame.kind === LOCAL_MIRROR_PACK_FRAME_KIND.WAVE1 ||
        frame.kind === LOCAL_MIRROR_PACK_FRAME_KIND.WAVE2 ||
        frame.kind === LOCAL_MIRROR_PACK_FRAME_KIND.WAVE3 ||
        frame.kind === LOCAL_MIRROR_PACK_FRAME_KIND.OVERLAY
      ) {
        const decodedBytes = decodePackFramePayload(frame.encoding, frame.payload);
        const records = decodeDedupFileRecords(decodedBytes);

        for (const rec of records) {
          for (const rel of rec.paths) {
            if (isExcludedLocalMirrorPath(rel, mirror.filterOverrides)) continue;

            const child = resolveWorkspaceMirrorChildPath(mirror.localPath, rel);

            if (!child.ok) continue;

            const written = await atomicWriteBytes({
              targetPath: child.localPath,
              stagingDirPath: mirror.stagingDirPath,
              bytes: rec.bytes,
              executable: rec.executable,
              platform,
            });

            mirror.ancestor.set(child.normalizedRelativePath, {
              kind: "file",
              sha256: rec.sha256,
              executable: rec.executable,
              sizeBytes: rec.bytes.byteLength,
              mtimeMs: written.mtimeMs,
            });
            await cacheAncestorBlob({
              blobsDirPath: mirror.ancestorBlobsDirPath,
              stagingDirPath: mirror.stagingDirPath,
              sha256: rec.sha256,
              bytes: rec.bytes,
              platform,
            });
          }
        }
      }
    };

    if (response.body) {
      const reader = response.body.getReader();

      while (true) {
        const { done, value } = await reader.read();

        if (done) break;

        if (value) {
          for (const frame of decoder.push(value)) {
            await processFrame(frame);
          }
        }
      }
    } else {
      const allBytes = new Uint8Array(await response.arrayBuffer());

      for (const frame of decoder.push(allBytes)) {
        await processFrame(frame);
      }
    }

    await persistAncestorDb(mirror, platform);

    return { ok: true };
  };

  const openWorkspace = async (
    input: DesktopLocalMirrorOpenWorkspaceInput,
  ): Promise<DesktopLocalMirrorOpenWorkspaceResult> => {
    await ensureLocalMirrorCacheDirectories(options.cacheRoot, platform);

    const pathsInput: Types.Mutable<Parameters<typeof resolveWorkspaceMirrorCachePaths>[0]> = {
      cacheRoot: options.cacheRoot,
      environmentId: input.environmentId,
      workspaceRoot: input.workspaceRoot,
    };

    if (input.environmentLabel !== undefined) pathsInput.environmentLabel = input.environmentLabel;

    if (input.workspaceLabel !== undefined) pathsInput.workspaceLabel = input.workspaceLabel;

    const paths = resolveWorkspaceMirrorCachePaths(pathsInput);
    const existing = mirrors.get(paths.mirrorKey);

    if (existing !== undefined) {
      if (input.filterOverrides !== undefined) {
        existing.filterOverrides = normalizeLocalMirrorFilterOverrides(input.filterOverrides);
        existing.hasExplicitFilterOverrides = true;
      }

      await enqueueMirrorWork(existing, async () => {
        await reconcileWithRemoteManifest(existing);
      });

      const status = toWorkspaceStatus(existing);

      return {
        ok: true,
        localPath: existing.localPath,
        syncedFiles: status.syncedFiles,
        skippedLargeFiles: status.skippedLargeFiles,
        conflictCount: status.conflicts.length,
        readOnly: existing.readOnly,
      };
    }

    const persistedAncestor = await loadPersistedAncestorDb(paths.ancestorDbPath);

    const localDirExists = await NodeFSP.stat(paths.localPath)
      .then((s) => s.isDirectory())
      .catch(() => false);

    const mirror: ActiveWorkspaceMirror = {
      mirrorKey: paths.mirrorKey,
      watchId: `m-${paths.mirrorKey.slice(0, 12)}`,
      environmentId: input.environmentId,
      workspaceRoot: input.workspaceRoot,
      localPath: paths.localPath,
      ancestorDbPath: paths.ancestorDbPath,
      ancestorBlobsDirPath: paths.ancestorBlobsDirPath,
      conflictDirPath: paths.conflictDirPath,
      stagingDirPath: paths.stagingDirPath,
      ancestor: persistedAncestor ?? new Map(),
      conflicts: new Map(),
      dirWatchers: new Map(),
      skippedLargeFileEntries: new Map(),
      filterOverrides:
        input.filterOverrides !== undefined
          ? normalizeLocalMirrorFilterOverrides(input.filterOverrides)
          : DEFAULT_LOCAL_MIRROR_FILTER_OVERRIDES,
      hasExplicitFilterOverrides: input.filterOverrides !== undefined,
      readOnly: connectionManager.isReadOnly(input.environmentId),
      pendingLocalChanges: 0,
      circuitBreaker: null,
      state: "syncing",
      queue: Promise.resolve(),
    };

    // Reload any out-of-tree held conflicts from `.meta/conflicts/<mirrorKey>/`.
    const persistedConflictDirs = await NodeFSP.readdir(paths.conflictDirPath, {
      withFileTypes: true,
    }).catch(() => []);

    for (const dirent of persistedConflictDirs) {
      if (!dirent.isDirectory()) continue;

      const entryConflictDir = NodePath.join(paths.conflictDirPath, dirent.name);

      const metaRaw = await NodeFSP.readFile(
        NodePath.join(entryConflictDir, "conflict.json"),
        "utf8",
      ).catch(() => null);

      if (metaRaw === null) continue;

      const parsed = decodePersistedConflictMetadata(metaRaw);

      if (Option.isNone(parsed)) continue;

      const child = resolveWorkspaceMirrorChildPath(paths.localPath, parsed.value.relativePath);

      if (!child.ok) continue;

      const loadedConflict: Types.Mutable<DesktopLocalMirrorWorkspaceConflict> = {
        relativePath: child.normalizedRelativePath,
        reason: parsed.value.reason,
        localPath: child.localPath,
        conflictDirPath: entryConflictDir,
      };

      if (parsed.value.detectedAtMs !== undefined) {
        loadedConflict.detectedAtMs = parsed.value.detectedAtMs;
      }

      mirror.conflicts.set(child.normalizedRelativePath, loadedConflict);
    }

    mirrors.set(mirror.mirrorKey, mirror);

    if (persistedAncestor !== null && localDirExists) {
      const ok = await reconcileWithRemoteManifest(mirror);

      if (!ok) {
        return {
          ok: false,
          code: mirror.state === "disconnected" ? "no-access" : "sync-failed",
          message: mirror.lastError ?? "Failed to reconcile workspace Local Mirror.",
        };
      }
    } else {
      if (input.proceedDespiteSafetyValve !== true) {
        const preflight = await preflightSafetyValve(mirror);

        if (!preflight.ok) {
          mirrors.delete(mirror.mirrorKey);

          return preflight;
        }
      }

      const hydrated = await hydrateFromPack(mirror);

      if (!hydrated.ok) {
        mirrors.delete(mirror.mirrorKey);

        return hydrated;
      }

      mirror.readOnly = connectionManager.isReadOnly(input.environmentId);
      mirror.state = "synced";
    }

    await syncLocalDirWatchers(mirror);
    await subscribeMirrorWatch(mirror);
    emitMirrorState();

    const status = toWorkspaceStatus(mirror);

    return {
      ok: true,
      localPath: mirror.localPath,
      syncedFiles: status.syncedFiles,
      skippedLargeFiles: status.skippedLargeFiles,
      conflictCount: status.conflicts.length,
      readOnly: mirror.readOnly,
    };
  };

  /** Reuses an active workspace mirror for non-excluded single-file opens; returns `null` otherwise. */
  const resolveFileInActiveMirror = async (
    input: DesktopLocalMirrorMaterializeFileInput,
  ): Promise<DesktopLocalMirrorMaterializeFileResult | null> => {
    const mirrorKey = resolveWorkspaceMirrorKey(input.environmentId, input.workspaceRoot);
    const mirror = mirrors.get(mirrorKey);

    if (mirror === undefined) return null;

    const child = resolveWorkspaceMirrorChildPath(mirror.localPath, input.relativePath);

    if (!child.ok) {
      return {
        ok: false,
        code: "blocked",
        message: `Blocked remote file path (${child.reason}).`,
      };
    }

    if (isExcludedLocalMirrorPath(child.normalizedRelativePath, mirror.filterOverrides)) {
      return null;
    }

    const ancEntry = mirror.ancestor.get(child.normalizedRelativePath);
    const ancExec = ancEntry?.kind === "file" ? ancEntry.executable : false;

    const localLoaded = await readLocalFileSnapshot(child.localPath, platform, ancExec).catch(
      () => null,
    );

    if (localLoaded !== null) {
      if (mirror.skippedLargeFileEntries.delete(child.normalizedRelativePath)) {
        emitMirrorState();
      }

      return {
        ok: true,
        localPath: child.localPath,
        sha256: localLoaded.snapshot.sha256,
        executable: localLoaded.snapshot.executable,
        sizeBytes: localLoaded.snapshot.sizeBytes,
        reusedWorkspaceMirror: true,
      };
    }

    // File is not yet materialized locally (e.g. >10 MB skipped file); fetch directly into mirror path.
    const fetched = await fetchRemoteFile(
      mirror.environmentId,
      mirror.workspaceRoot,
      child.normalizedRelativePath,
    );

    if (!fetched.ok) return fetched;

    const written = await atomicWriteBytes({
      targetPath: child.localPath,
      stagingDirPath: mirror.stagingDirPath,
      bytes: fetched.bytes,
      executable: fetched.executable,
      platform,
    });

    mirror.ancestor.set(child.normalizedRelativePath, {
      kind: "file",
      sha256: fetched.sha256,
      executable: fetched.executable,
      sizeBytes: fetched.bytes.byteLength,
      mtimeMs: written.mtimeMs,
    });
    mirror.skippedLargeFileEntries.delete(child.normalizedRelativePath);
    await cacheAncestorBlob({
      blobsDirPath: mirror.ancestorBlobsDirPath,
      stagingDirPath: mirror.stagingDirPath,
      sha256: fetched.sha256,
      bytes: fetched.bytes,
      platform,
    });
    await persistAncestorDb(mirror, platform);
    await syncLocalDirWatchers(mirror);
    emitMirrorState();

    return {
      ok: true,
      localPath: child.localPath,
      sha256: fetched.sha256,
      executable: fetched.executable,
      sizeBytes: fetched.bytes.byteLength,
      reusedWorkspaceMirror: true,
    };
  };

  /**
   * Downloads a skipped >10 MB file (up to the 100 MB explicit single-file cap) directly into
   * the active workspace Local Mirror and marks it synced so subsequent reconciles preserve it.
   */
  const downloadSkippedFile = async (
    input: DesktopLocalMirrorDownloadSkippedFileInput,
  ): Promise<DesktopLocalMirrorMaterializeFileResult> => {
    const mirrorKey = resolveWorkspaceMirrorKey(input.environmentId, input.workspaceRoot);
    const mirror = mirrors.get(mirrorKey);

    if (mirror === undefined) {
      return {
        ok: false,
        code: "not-found",
        message: "No active Local Mirror exists for this workspace.",
      };
    }

    const child = resolveWorkspaceMirrorChildPath(mirror.localPath, input.relativePath);

    if (!child.ok) {
      return {
        ok: false,
        code: "blocked",
        message: `Blocked remote file path (${child.reason}).`,
      };
    }

    const fetched = await fetchRemoteFile(
      mirror.environmentId,
      mirror.workspaceRoot,
      child.normalizedRelativePath,
    );

    if (!fetched.ok) return fetched;

    const written = await atomicWriteBytes({
      targetPath: child.localPath,
      stagingDirPath: mirror.stagingDirPath,
      bytes: fetched.bytes,
      executable: fetched.executable,
      platform,
    });

    mirror.ancestor.set(child.normalizedRelativePath, {
      kind: "file",
      sha256: fetched.sha256,
      executable: fetched.executable,
      sizeBytes: fetched.bytes.byteLength,
      mtimeMs: written.mtimeMs,
    });
    mirror.skippedLargeFileEntries.delete(child.normalizedRelativePath);
    await cacheAncestorBlob({
      blobsDirPath: mirror.ancestorBlobsDirPath,
      stagingDirPath: mirror.stagingDirPath,
      sha256: fetched.sha256,
      bytes: fetched.bytes,
      platform,
    });
    await persistAncestorDb(mirror, platform);
    await syncLocalDirWatchers(mirror);
    emitMirrorState();

    return {
      ok: true,
      localPath: child.localPath,
      sha256: fetched.sha256,
      executable: fetched.executable,
      sizeBytes: fetched.bytes.byteLength,
      reusedWorkspaceMirror: true,
    };
  };

  const stopMirror = async (input: DesktopLocalMirrorStopMirrorInput): Promise<void> => {
    const mirrorKey = resolveWorkspaceMirrorKey(input.environmentId, input.workspaceRoot);
    const mirror = mirrors.get(mirrorKey);

    if (mirror === undefined) return;

    mirrors.delete(mirrorKey);

    for (const handle of mirror.dirWatchers.values()) {
      await Promise.resolve(handle.close()).catch(() => undefined);
    }

    mirror.dirWatchers.clear();

    const envSocket = envSockets.get(mirror.environmentId);

    if (envSocket) {
      envSocket.subscriptions.delete(mirror.watchId);

      if (envSocket.ws && envSocket.ws.readyState === 1) {
        envSocket.ws.send(JSON.stringify({ type: "unsubscribe", watchId: mirror.watchId }));
      }

      if (envSocket.subscriptions.size === 0) {
        envSocket.ws?.close();
        envSockets.delete(mirror.environmentId);
      }
    }

    if (input.removeFiles === true) {
      await NodeFSP.rm(mirror.localPath, { recursive: true, force: true }).catch(() => undefined);
      await NodeFSP.rm(NodePath.dirname(mirror.ancestorDbPath), {
        recursive: true,
        force: true,
      }).catch(() => undefined);
    }

    emitMirrorState();
  };

  const getMirrorState = (
    input: DesktopLocalMirrorGetMirrorStateInput,
  ): DesktopLocalMirrorWorkspaceStatus | null => {
    const mirrorKey = resolveWorkspaceMirrorKey(input.environmentId, input.workspaceRoot);
    const mirror = mirrors.get(mirrorKey);

    return mirror ? toWorkspaceStatus(mirror) : null;
  };

  const closeEnvironmentWatchSocket = (environmentId: EnvironmentId) => {
    const envSocket = envSockets.get(environmentId);

    if (envSocket?.ws) {
      const ws = envSocket.ws;
      envSocket.ws = null;
      ws.close();
    }
  };

  const reconnectEnvironment = async (
    environmentId: EnvironmentId,
    reconnectOptions?: { readonly forceRefresh?: boolean },
  ): Promise<boolean> => {
    if (disposed) return false;

    const envMirrors = [...mirrors.values()].filter((m) => m.environmentId === environmentId);

    if (envMirrors.length === 0) return true;

    closeEnvironmentWatchSocket(environmentId);

    let allOk = true;

    for (const mirror of envMirrors) {
      await enqueueMirrorWork(mirror, async () => {
        const ok = await reconcileWithRemoteManifest(mirror);

        if (!ok) {
          allOk = false;
        }
      });
    }

    if (allOk) {
      const envSocket = await ensureEnvironmentWatchSocket(environmentId, reconnectOptions);

      for (const mirror of envMirrors) {
        envSocket.subscriptions.set(mirror.watchId, mirror);
      }

      if (envSocket.ws && envSocket.ws.readyState === 1) {
        for (const mirror of envMirrors) {
          envSocket.ws.send(
            JSON.stringify({
              type: "subscribe",
              watchId: mirror.watchId,
              workspaceRoot: mirror.workspaceRoot,
            }),
          );
        }
      }
    }

    return allOk;
  };

  const handleRouteChange = async (
    input: DesktopLocalMirrorRouteUpdateInput,
  ): Promise<LocalMirrorRouteDecision> => {
    const decision = connectionManager.applyRouteUpdate(input);
    syncReadOnlyForEnvironment(input.environmentId);

    if (!decision.ok) {
      return decision;
    }

    const envMirrors = [...mirrors.values()].filter((m) => m.environmentId === input.environmentId);

    if (decision.offline) {
      closeEnvironmentWatchSocket(input.environmentId);

      for (const mirror of envMirrors) {
        await enqueueMirrorWork(mirror, async () => {
          mirror.state = "disconnected";
          mirror.pendingLocalChanges = await computePendingLocalChanges(mirror);
          emitMirrorState();
        });
      }

      return decision;
    }

    const needsReconnect =
      decision.changed ||
      envMirrors.some(
        (m) =>
          m.state === "disconnected" || (input.readOnly === false && m.pendingLocalChanges > 0),
      );

    if (needsReconnect && envMirrors.length > 0) {
      await reconnectEnvironment(input.environmentId, { forceRefresh: true });
    } else if (input.readOnly !== undefined && envMirrors.length > 0) {
      emitMirrorState();
    }

    return decision;
  };

  const handleSystemSuspend = async (): Promise<void> => {
    const envIds = new Set<EnvironmentId>();

    for (const mirror of mirrors.values()) {
      envIds.add(mirror.environmentId);
    }

    for (const environmentId of envIds) {
      connectionManager.markOffline(environmentId);
      closeEnvironmentWatchSocket(environmentId);
    }

    for (const mirror of mirrors.values()) {
      await enqueueMirrorWork(mirror, async () => {
        mirror.state = "disconnected";
        mirror.pendingLocalChanges = await computePendingLocalChanges(mirror);
        emitMirrorState();
      });
    }
  };

  const handleSystemResume = async (): Promise<void> => {
    const envIds = new Set<EnvironmentId>();

    for (const mirror of mirrors.values()) {
      envIds.add(mirror.environmentId);
    }

    for (const environmentId of envIds) {
      connectionManager.invalidateTicket(environmentId);
      await reconnectEnvironment(environmentId, { forceRefresh: true });
    }
  };

  const listConflicts = (
    input: DesktopLocalMirrorListConflictsInput,
  ): readonly DesktopLocalMirrorWorkspaceConflict[] => {
    const mirrorKey = resolveWorkspaceMirrorKey(input.environmentId, input.workspaceRoot);
    const mirror = mirrors.get(mirrorKey);

    return mirror ? [...mirror.conflicts.values()] : [];
  };

  const getConflictDiff = async (
    input: DesktopLocalMirrorConflictDiffInput,
  ): Promise<DesktopLocalMirrorConflictDiffResult> => {
    const mirrorKey = resolveWorkspaceMirrorKey(input.environmentId, input.workspaceRoot);
    const mirror = mirrors.get(mirrorKey);

    if (mirror === undefined) {
      return {
        ok: false,
        code: "not-found",
        message: "No active Local Mirror found for this workspace.",
      };
    }

    const child = resolveWorkspaceMirrorChildPath(mirror.localPath, input.relativePath);
    const rel = child.ok ? child.normalizedRelativePath : input.relativePath;
    const conflict = mirror.conflicts.get(rel);

    if (conflict === undefined) {
      return {
        ok: false,
        code: "not-found",
        message: `No held conflict found for '${rel}'.`,
      };
    }

    const metaRaw = await NodeFSP.readFile(
      NodePath.join(conflict.conflictDirPath, "conflict.json"),
      "utf8",
    ).catch(() => null);

    const parsedMeta = metaRaw !== null ? decodePersistedConflictMetadata(metaRaw) : Option.none();
    const meta = Option.isSome(parsedMeta) ? parsedMeta.value : null;

    const localBytes = await readOptionalBytes(conflict.localPath);

    const remoteBytes = await readOptionalBytes(
      NodePath.join(conflict.conflictDirPath, "remote.blob"),
    );

    let ancestorBytes = await readOptionalBytes(
      NodePath.join(conflict.conflictDirPath, "ancestor.blob"),
    );

    if (ancestorBytes === null) {
      const ancSnap = mirror.ancestor.get(rel);

      if (ancSnap?.kind === "file") {
        ancestorBytes = await readOptionalBytes(
          NodePath.join(mirror.ancestorBlobsDirPath, ancSnap.sha256),
        );
      }
    }

    const isBinary =
      (localBytes !== null && isBinaryContent(localBytes)) ||
      (remoteBytes !== null && isBinaryContent(remoteBytes)) ||
      (ancestorBytes !== null && isBinaryContent(ancestorBytes));

    const decoder = new TextDecoder("utf-8", { fatal: false });
    const localContent = !isBinary && localBytes !== null ? decoder.decode(localBytes) : null;
    const remoteContent = !isBinary && remoteBytes !== null ? decoder.decode(remoteBytes) : null;

    const ancestorContent =
      !isBinary && ancestorBytes !== null ? decoder.decode(ancestorBytes) : null;

    const unifiedDiff = isBinary
      ? null
      : formatUnifiedConflictDiff({
          relativePath: rel,
          remoteText: remoteContent,
          localText: localContent,
        });

    const ancEntry = meta?.ancestor ?? mirror.ancestor.get(rel) ?? null;
    const remEntry = meta?.remote ?? null;

    return {
      ok: true,
      relativePath: rel,
      reason: conflict.reason,
      localExists: localBytes !== null,
      remoteExists: remoteBytes !== null || remEntry !== null,
      ancestorExists: ancestorBytes !== null || ancEntry !== null,
      isBinary,
      localContent,
      remoteContent,
      ancestorContent,
      unifiedDiff,
      localSha256: localBytes !== null ? sha256Hex(localBytes) : null,
      remoteSha256:
        remoteBytes !== null
          ? sha256Hex(remoteBytes)
          : remEntry?.kind === "file"
            ? remEntry.sha256
            : null,
      ancestorSha256:
        ancestorBytes !== null
          ? sha256Hex(ancestorBytes)
          : ancEntry?.kind === "file"
            ? ancEntry.sha256
            : null,
    };
  };

  const resolveConflict = async (
    input: DesktopLocalMirrorResolveConflictInput,
  ): Promise<DesktopLocalMirrorResolveConflictResult> => {
    const mirrorKey = resolveWorkspaceMirrorKey(input.environmentId, input.workspaceRoot);
    const mirror = mirrors.get(mirrorKey);

    if (mirror === undefined) {
      return {
        ok: false,
        code: "not-found",
        message: "No active Local Mirror found for this workspace.",
      };
    }

    let outcome: DesktopLocalMirrorResolveConflictResult = {
      ok: false,
      code: "sync-failed",
      message: "Conflict resolution did not complete.",
    };

    await enqueueMirrorWork(mirror, async () => {
      const child = resolveWorkspaceMirrorChildPath(mirror.localPath, input.relativePath);
      const rel = child.ok ? child.normalizedRelativePath : input.relativePath;
      const conflict = mirror.conflicts.get(rel);

      if (conflict === undefined || !child.ok) {
        outcome = {
          ok: false,
          code: "not-found",
          message: `No held conflict found for '${rel}'.`,
        };

        return;
      }

      const resolvedAction = normalizeConflictResolution(conflict.reason, input.action);
      const ancEntry = mirror.ancestor.get(rel);
      const ancExec = ancEntry?.kind === "file" ? ancEntry.executable : false;

      if (resolvedAction === "keep-local") {
        const localLoaded = await readLocalFileSnapshot(child.localPath, platform, ancExec).catch(
          () => null,
        );

        const metaRaw = await NodeFSP.readFile(
          NodePath.join(conflict.conflictDirPath, "conflict.json"),
          "utf8",
        ).catch(() => null);

        const parsedMeta =
          metaRaw !== null ? decodePersistedConflictMetadata(metaRaw) : Option.none();

        const metaRemote = Option.isSome(parsedMeta) ? parsedMeta.value.remote : null;

        let expectedRemoteSha =
          metaRemote?.kind === "file" ? metaRemote.sha256 : LOCAL_MIRROR_IF_MATCH_NONE;

        if (localLoaded !== null) {
          let putResp = await authedFetch({
            environmentId: mirror.environmentId,
            method: "PUT",
            path: buildFileApiPath(mirror.workspaceRoot, rel),
            headers: {
              "If-Match": expectedRemoteSha,
              [LOCAL_MIRROR_EXECUTABLE_HEADER]: localLoaded.snapshot.executable ? "1" : "0",
              "Content-Type": "application/octet-stream",
            },
            body: localLoaded.bytes,
          });

          if (putResp === null) {
            outcome = {
              ok: false,
              code: "no-access",
              message: "No authenticated connection is available for this environment.",
            };

            return;
          }

          if (putResp.status === 409) {
            const parsedConflict = decodeConflictResponse(await putResp.json().catch(() => null));

            const retryIfMatch = Option.isSome(parsedConflict)
              ? (parsedConflict.value.remote?.sha256 ?? LOCAL_MIRROR_IF_MATCH_NONE)
              : null;

            if (retryIfMatch !== null) {
              putResp = await authedFetch({
                environmentId: mirror.environmentId,
                method: "PUT",
                path: buildFileApiPath(mirror.workspaceRoot, rel),
                headers: {
                  "If-Match": retryIfMatch,
                  [LOCAL_MIRROR_EXECUTABLE_HEADER]: localLoaded.snapshot.executable ? "1" : "0",
                  "Content-Type": "application/octet-stream",
                },
                body: localLoaded.bytes,
              });
            }
          }

          if (putResp === null) {
            outcome = {
              ok: false,
              code: "no-access",
              message: "No authenticated connection is available for this environment.",
            };

            return;
          }

          if (!putResp.ok) {
            outcome = {
              ok: false,
              code: "sync-failed",
              message: `Failed to upload local resolution (HTTP ${putResp.status}).`,
            };

            return;
          }

          mirror.ancestor.set(rel, localLoaded.snapshot);
          await cacheAncestorBlob({
            blobsDirPath: mirror.ancestorBlobsDirPath,
            stagingDirPath: mirror.stagingDirPath,
            sha256: localLoaded.snapshot.sha256,
            bytes: localLoaded.bytes,
            platform,
          });
        } else {
          // Local file was deleted -> delete remote file to converge.
          if (expectedRemoteSha === LOCAL_MIRROR_IF_MATCH_NONE) {
            const fetched = await fetchRemoteFile(mirror.environmentId, mirror.workspaceRoot, rel);

            if (fetched.ok) {
              expectedRemoteSha = fetched.sha256;
            }
          }

          if (expectedRemoteSha !== LOCAL_MIRROR_IF_MATCH_NONE) {
            let delResp = await authedFetch({
              environmentId: mirror.environmentId,
              method: "DELETE",
              path: buildFileApiPath(mirror.workspaceRoot, rel),
              headers: { "If-Match": expectedRemoteSha },
            });

            if (delResp === null) {
              outcome = {
                ok: false,
                code: "no-access",
                message: "No authenticated connection is available for this environment.",
              };

              return;
            }

            if (delResp.status === 409) {
              const parsedConflict = decodeConflictResponse(await delResp.json().catch(() => null));

              const retrySha = Option.isSome(parsedConflict)
                ? parsedConflict.value.remote?.sha256
                : undefined;

              if (retrySha) {
                delResp = await authedFetch({
                  environmentId: mirror.environmentId,
                  method: "DELETE",
                  path: buildFileApiPath(mirror.workspaceRoot, rel),
                  headers: { "If-Match": retrySha },
                });
              }
            }

            if (delResp === null) {
              outcome = {
                ok: false,
                code: "no-access",
                message: "No authenticated connection is available for this environment.",
              };

              return;
            }

            if (!delResp.ok && delResp.status !== 404) {
              outcome = {
                ok: false,
                code: "sync-failed",
                message: `Failed to delete remote file (HTTP ${delResp.status}).`,
              };

              return;
            }
          }

          mirror.ancestor.delete(rel);
        }
      } else {
        // Keep Remote
        const fetched = await fetchRemoteFile(mirror.environmentId, mirror.workspaceRoot, rel);

        if (fetched.ok) {
          const written = await atomicWriteBytes({
            targetPath: child.localPath,
            stagingDirPath: mirror.stagingDirPath,
            bytes: fetched.bytes,
            executable: fetched.executable,
            platform,
          });

          mirror.ancestor.set(rel, {
            kind: "file",
            sha256: fetched.sha256,
            executable: fetched.executable,
            sizeBytes: fetched.bytes.byteLength,
            mtimeMs: written.mtimeMs,
          });
          await cacheAncestorBlob({
            blobsDirPath: mirror.ancestorBlobsDirPath,
            stagingDirPath: mirror.stagingDirPath,
            sha256: fetched.sha256,
            bytes: fetched.bytes,
            platform,
          });
        } else if (fetched.code === "not-found") {
          await NodeFSP.unlink(child.localPath).catch(() => undefined);
          mirror.ancestor.delete(rel);
        } else {
          outcome = {
            ok: false,
            code: fetched.code === "no-access" ? "no-access" : "sync-failed",
            message: fetched.message,
          };

          return;
        }
      }

      await clearPathConflict(mirror, rel);

      if (mirror.conflicts.size === 0 && mirror.circuitBreaker === null) {
        mirror.state = "synced";
        delete mirror.lastError;
      }

      await persistAncestorDb(mirror, platform);
      await syncLocalDirWatchers(mirror);
      emitMirrorState();

      outcome = { ok: true, relativePath: rel, resolvedAction };
    });

    return outcome;
  };

  const confirmMassDelete = async (
    input: DesktopLocalMirrorCircuitBreakerActionInput,
  ): Promise<DesktopLocalMirrorCircuitBreakerActionResult> => {
    const mirrorKey = resolveWorkspaceMirrorKey(input.environmentId, input.workspaceRoot);
    const mirror = mirrors.get(mirrorKey);

    if (mirror === undefined || mirror.circuitBreaker === null) {
      return {
        ok: false,
        code: "not-found",
        message: "No active Local Mirror circuit breaker to confirm.",
      };
    }

    let outcome: DesktopLocalMirrorCircuitBreakerActionResult = {
      ok: false,
      code: "sync-failed",
      message: "Mass delete confirmation did not complete.",
    };

    await enqueueMirrorWork(mirror, async () => {
      if (mirror.circuitBreaker === null) {
        outcome = {
          ok: false,
          code: "not-found",
          message: "No active Local Mirror circuit breaker to confirm.",
        };

        return;
      }

      mirror.circuitBreaker = null;
      mirror.state = "syncing";
      delete mirror.lastError;
      emitMirrorState();

      const ok = await reconcileWithRemoteManifest(mirror, {
        allowConfirmedCircuitBreaker: true,
      });

      if (!ok) {
        outcome = {
          ok: false,
          code: toWorkspaceStatus(mirror).state === "disconnected" ? "no-access" : "sync-failed",
          message: mirror.lastError ?? "Failed to propagate confirmed deletions.",
        };

        return;
      }

      outcome = { ok: true };
    });

    return outcome;
  };

  const abortMassDelete = async (
    input: DesktopLocalMirrorCircuitBreakerActionInput,
  ): Promise<DesktopLocalMirrorCircuitBreakerActionResult> => {
    const mirrorKey = resolveWorkspaceMirrorKey(input.environmentId, input.workspaceRoot);
    const mirror = mirrors.get(mirrorKey);

    if (mirror === undefined || mirror.circuitBreaker === null) {
      return {
        ok: false,
        code: "not-found",
        message: "No active Local Mirror circuit breaker to abort.",
      };
    }

    let outcome: DesktopLocalMirrorCircuitBreakerActionResult = {
      ok: false,
      code: "sync-failed",
      message: "Mass delete revert did not complete.",
    };

    await enqueueMirrorWork(mirror, async () => {
      const activeBreaker = mirror.circuitBreaker;

      if (activeBreaker === null) {
        outcome = {
          ok: false,
          code: "not-found",
          message: "No active Local Mirror circuit breaker to abort.",
        };

        return;
      }

      const response = await authedFetch({
        environmentId: mirror.environmentId,
        method: "POST",
        path: LOCAL_MIRROR_MANIFEST_ROUTE,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workspaceRoot: mirror.workspaceRoot }),
      });

      if (response === null) {
        outcome = {
          ok: false,
          code: "no-access",
          message: "No authenticated connection is available for this environment.",
        };

        return;
      }

      if (!response.ok) {
        outcome = {
          ok: false,
          code: "sync-failed",
          message: `Failed to fetch remote manifest (HTTP ${response.status}).`,
        };

        return;
      }

      const decoded = decodeManifestResponse(await response.json());

      if (Option.isNone(decoded)) {
        outcome = {
          ok: false,
          code: "sync-failed",
          message: "Invalid manifest response from remote server.",
        };

        return;
      }

      if (activeBreaker.direction === "local-to-remote") {
        // Restore locally-deleted files from remote so no remote files are wiped.
        const remoteFilePaths = new Set<string>();

        for (const entry of decoded.value.entries) {
          if (entry.kind === "file" && !isExcludedLocalMirrorPath(entry.relativePath)) {
            remoteFilePaths.add(entry.relativePath);
          }
        }

        const localTree = await scanLocalMirrorTree(mirror.localPath, mirror.ancestor, platform);

        for (const [relativePath, ancEntry] of mirror.ancestor.entries()) {
          if (ancEntry.kind !== "file") continue;

          if (localTree.has(relativePath) || !remoteFilePaths.has(relativePath)) continue;

          const child = resolveWorkspaceMirrorChildPath(mirror.localPath, relativePath);

          if (!child.ok) continue;

          const fetched = await fetchRemoteFile(
            mirror.environmentId,
            mirror.workspaceRoot,
            child.normalizedRelativePath,
          );

          if (!fetched.ok) continue;

          const written = await atomicWriteBytes({
            targetPath: child.localPath,
            stagingDirPath: mirror.stagingDirPath,
            bytes: fetched.bytes,
            executable: fetched.executable,
            platform,
          });

          mirror.ancestor.set(child.normalizedRelativePath, {
            kind: "file",
            sha256: fetched.sha256,
            executable: fetched.executable,
            sizeBytes: fetched.bytes.byteLength,
            mtimeMs: written.mtimeMs,
          });
          await cacheAncestorBlob({
            blobsDirPath: mirror.ancestorBlobsDirPath,
            stagingDirPath: mirror.stagingDirPath,
            sha256: fetched.sha256,
            bytes: fetched.bytes,
            platform,
          });
        }

        mirror.circuitBreaker = null;
        delete mirror.lastError;
        mirror.state = mirror.conflicts.size > 0 ? "conflict" : "synced";
        await persistAncestorDb(mirror, platform);
        await syncLocalDirWatchers(mirror);
        emitMirrorState();
        outcome = { ok: true };

        return;
      }

      // Remote-to-local root-emptied: if remote recovered, resume sync; otherwise preserve local and stop sync.
      const remoteFileCount = decoded.value.entries.filter(
        (entry) => entry.kind === "file" && !isExcludedLocalMirrorPath(entry.relativePath),
      ).length;

      if (remoteFileCount > 0) {
        mirror.circuitBreaker = null;
        delete mirror.lastError;
        mirror.state = "syncing";
        await reconcileWithRemoteManifest(mirror);
        outcome = { ok: true };

        return;
      }

      await stopMirror({
        environmentId: mirror.environmentId,
        workspaceRoot: mirror.workspaceRoot,
        removeFiles: false,
      });
      outcome = { ok: true };
    });

    return outcome;
  };

  const flushPending = async (): Promise<void> => {
    while (pendingWork.size > 0) {
      await Promise.all(pendingWork);
    }
  };

  const dispose = async (): Promise<void> => {
    disposed = true;

    for (const mirror of mirrors.values()) {
      for (const handle of mirror.dirWatchers.values()) {
        await Promise.resolve(handle.close()).catch(() => undefined);
      }

      mirror.dirWatchers.clear();
    }

    for (const envSocket of envSockets.values()) {
      envSocket.ws?.close();
    }

    envSockets.clear();
    mirrors.clear();
  };

  return {
    openWorkspace,
    resolveFileInActiveMirror,
    downloadSkippedFile,
    stopMirror,
    getMirrorState,
    listMirrors,
    handleRouteChange,
    handleSystemSuspend,
    handleSystemResume,
    listConflicts,
    getConflictDiff,
    resolveConflict,
    confirmMassDelete,
    abortMassDelete,
    flushPending,
    dispose,
  };
}
