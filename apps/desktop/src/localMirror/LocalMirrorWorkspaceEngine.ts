// @effect-diagnostics globalTimers:off globalFetch:off globalDate:off nodeBuiltinImport:off -- Runs inside the Electron UtilityProcess sync engine outside Effect runtime.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import {
  DEFAULT_LOCAL_MIRROR_FILTER_OVERRIDES,
  LOCAL_MIRROR_DEFAULT_BULK_FILE_BYTES,
  LOCAL_MIRROR_DELTA_ENCODING_HEADER,
  LOCAL_MIRROR_EXECUTABLE_HEADER,
  LOCAL_MIRROR_FILE_ROUTE,
  LOCAL_MIRROR_IF_MATCH_NONE,
  LOCAL_MIRROR_MANIFEST_ROUTE,
  LOCAL_MIRROR_OPS_ROUTE,
  LOCAL_MIRROR_PACK_CACHE_HEADER,
  LOCAL_MIRROR_SAFETY_VALVE_MAX_BYTES,
  LOCAL_MIRROR_SAFETY_VALVE_MAX_FILES,
  LOCAL_MIRROR_SHA256_HEADER,
  LOCAL_MIRROR_WORKTREE_DELTA_ROUTE,
  LOCAL_MIRROR_ZSTD_DICT_ENCODING,
  LocalMirrorConflictResponseSchema,
  LocalMirrorManifestResponseSchema,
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
  type DesktopLocalMirrorOpenProgress,
  type DesktopLocalMirrorOpenWorkspaceInput,
  type DesktopLocalMirrorOpenWorkspaceResult,
  type DesktopLocalMirrorPauseMirrorInput,
  type DesktopLocalMirrorResolveConflictInput,
  type DesktopLocalMirrorResolveConflictResult,
  type DesktopLocalMirrorResumeMirrorInput,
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
  type LocalMirrorSkippedSymlink,
  type LocalMirrorSkippedSymlinkReason,
  type LocalMirrorWatchServerMessage,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  decompressZstd,
  decompressZstdWithDictionary,
  encodeSingleFileDictDelta,
} from "@t3tools/shared/localMirrorDictDelta";
import {
  isExcludedLocalMirrorDirectory,
  isExcludedLocalMirrorPath,
  normalizeLocalMirrorFilterOverrides,
} from "@t3tools/shared/localMirrorFilter";
import { errnoCode, isIgnoredLocalMirrorFileName } from "@t3tools/shared/localMirrorPath";
import {
  canonicalizeLocalMirrorPath,
  detectNfcCollisions,
  findCaseCollidingSibling,
  findDiskCaseCollidingSibling,
  isSymlinkUnsupportedError,
  modeForExecutableBit,
  probeFsCapabilities,
  renameCaseOnlyTwoStep,
  renameWithRetry,
  resolveLocalExecutableBit,
  validatePortableSymlinkTarget,
  type LocalMirrorFsCapabilities,
  type LocalMirrorNfcCollision,
  type RenameWithRetryOptions,
} from "@t3tools/shared/localMirrorFsTranslation";
import type { LocalMirrorEditorLaunchTarget } from "@t3tools/shared/localMirrorLaunchGate";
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
import {
  createNativeOrFallbackTreeScanner,
  createNativeOrFallbackWorkspaceWatcher,
} from "@t3tools/shared/localMirrorNativeHelper";
import {
  createWorkspaceSafetyScanScheduler,
  type TreeScanner,
  type TreeScanOptions,
  type TreeScanStatCacheEntry,
  type WorkspaceSafetyScanScheduler,
  type WorkspaceSafetyScanSchedulerOptions,
  type WorkspaceWatchEvent,
  type WorkspaceWatchHandle,
  type WorkspaceWatcher,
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
import type { LocalMirrorDiagnostics } from "./LocalMirrorDiagnostics.ts";
import { createLocalMirrorPackHydrator } from "./LocalMirrorPackHydrator.ts";
import type { LocalMirrorWebSocketLike } from "./LocalMirrorSingleFileEngine.ts";
import {
  createLocalMirrorStandbyPool,
  type LocalMirrorStandbyPoolOptions,
  type StandbySiblingSource,
  type WarmStandbyInput,
} from "./LocalMirrorStandbyPool.ts";

const SYMLINKS_UNSUPPORTED_NOTICE =
  "Symlinks were skipped because this filesystem does not permit unprivileged symlink creation (enable Windows Developer Mode to sync symlinks).";

const MAX_ANCESTOR_BLOB_CACHE_BYTES = 1024 * 1024;
const MIN_DICT_DELTA_PUT_BYTES = 128;
const CIRCUIT_BREAKER_SAMPLE_PATHS_LIMIT = 10;

const decodeServerMessage = Schema.decodeUnknownOption(
  Schema.fromJsonString(LocalMirrorWatchServerMessageSchema),
);

const decodeConflictResponse = Schema.decodeUnknownOption(LocalMirrorConflictResponseSchema);
const decodeManifestResponse = Schema.decodeUnknownOption(LocalMirrorManifestResponseSchema);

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
  readonly treeScanner?: TreeScanner;
  readonly fetchFn?: (input: string | URL, init?: RequestInit) => Promise<Response>;
  readonly createWebSocket?: (url: string) => LocalMirrorWebSocketLike;
  readonly onMirrorStateChange?: (mirrors: readonly DesktopLocalMirrorWorkspaceStatus[]) => void;
  readonly onOpenProgress?: (progress: DesktopLocalMirrorOpenProgress) => void;
  readonly onSessionRevoked?: (environmentId: EnvironmentId) => void;
  readonly diagnostics?: LocalMirrorDiagnostics;
  readonly platform?: NodeJS.Platform;
  readonly fsCapabilities?: LocalMirrorFsCapabilities;
  readonly renameOptions?: RenameWithRetryOptions;
  readonly now?: () => number;
  readonly scheduleSafetyScanTimer?: (callback: () => void, delayMs: number) => () => void;
  readonly probeCowSupport?: (stageDir: string) => Promise<boolean>;
  readonly cloneFileFn?: (srcPath: string, dstPath: string) => Promise<void>;
  readonly maxStandbyProjects?: number;
  readonly maxNonCowStandbyBytes?: number;
  readonly standbyPool?: ReturnType<typeof createLocalMirrorStandbyPool>;
}

interface PersistedWorkspaceAncestorDb {
  readonly version: 1;
  readonly environmentId: EnvironmentId;
  readonly workspaceRoot: string;
  readonly entries: Record<string, LocalMirrorEntrySnapshot>;
}

interface PersistedConflictMetadata {
  readonly relativePath: string;
  readonly reason: ThreeWayConflictReason;
  readonly ancestor: LocalMirrorEntrySnapshot | null;
  readonly remote: LocalMirrorEntrySnapshot | null;
  readonly collidingPaths?: readonly string[];
  readonly detectedAtMs?: number;
}

interface ActiveWorkspaceMirror {
  readonly mirrorKey: string;
  readonly watchId: string;
  readonly environmentId: EnvironmentId;
  readonly workspaceRoot: string;
  projectId?: string;
  commitSha?: string;
  manifestRev?: number;
  readonly localPath: string;
  readonly ancestorDbPath: string;
  readonly ancestorBlobsDirPath: string;
  readonly conflictDirPath: string;
  readonly stagingDirPath: string;
  readonly ancestor: Map<string, LocalMirrorEntrySnapshot>;
  readonly conflicts: Map<string, DesktopLocalMirrorWorkspaceConflict>;
  readonly skippedSymlinks: Map<string, LocalMirrorSkippedSymlink>;
  readonly notices: Set<string>;
  readonly dirWatchers: Map<string, WorkspaceWatchHandle>;
  readonly statCache: Map<string, TreeScanStatCacheEntry>;
  safetyScanScheduler?: WorkspaceSafetyScanScheduler;
  totalFiles?: number;
  paused: boolean;
  readonly skippedLargeFileEntries: Map<string, LocalMirrorSkippedLargeFile>;
  filterOverrides: LocalMirrorFilterOverrides;
  hasExplicitFilterOverrides: boolean;
  readOnly: boolean;
  pendingLocalChanges: number;
  circuitBreaker: DesktopLocalMirrorCircuitBreaker | null;
  state: DesktopLocalMirrorFileSyncState;
  lastError?: string;
  queue: Promise<void>;
  localSyncQueued: boolean;
  pendingLocalPaths: Set<string> | "full";
  hydratingBackground: boolean;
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
  Schema.Struct({
    kind: Schema.Literal("symlink"),
    target: Schema.String,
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
    "case-conflict",
    "nfc-collision",
  ]),
  ancestor: Schema.NullOr(PersistedAncestorEntrySchema),
  remote: Schema.NullOr(PersistedAncestorEntrySchema),
  collidingPaths: Schema.optionalKey(Schema.Array(Schema.String)),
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
  readonly renameOptions?: RenameWithRetryOptions | undefined;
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
    supportsExecBit: false,
    platform: input.platform,
    renameOptions: input.renameOptions,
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

function buildFileApiPath(workspaceRoot: string, relativePath: string): string {
  const params = new URLSearchParams({ workspaceRoot, relativePath });

  return `${LOCAL_MIRROR_FILE_ROUTE}?${params.toString()}`;
}

function isRemoteMutationOpKind(kind: string): boolean {
  return (
    kind === "create-remote-dir" ||
    kind === "rename-remote" ||
    kind === "push-file" ||
    kind === "push-symlink" ||
    kind === "delete-remote-file" ||
    kind === "delete-remote-symlink" ||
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
  await NodeFSP.mkdir(input.stagingDirPath, { recursive: true, mode: 0o700 });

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

async function persistAncestorDb(
  mirror: ActiveWorkspaceMirror,
  supportsExecBit: boolean,
  platform: NodeJS.Platform,
  renameOptions?: RenameWithRetryOptions,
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
    supportsExecBit,
    platform,
    renameOptions,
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
      map.set(canonicalizeLocalMirrorPath(key), value);
    }

    return map;
  } catch {
    return null;
  }
}

async function readLocalFileSnapshot(
  localPath: string,
  supportsExecBit: boolean,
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
        executable: resolveLocalExecutableBit({
          mode: stat.mode,
          supportsExecBit,
          ancestorExecutable,
        }),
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
  supportsExecBit: boolean,
  filterOverrides?: LocalMirrorFilterOverrides,
  treeScanner?: TreeScanner,
  statCache?: Map<string, TreeScanStatCacheEntry>,
): Promise<{
  readonly tree: Map<string, LocalMirrorEntrySnapshot>;
  readonly nfcCollisions: readonly LocalMirrorNfcCollision[];
  readonly skippedSymlinks: readonly LocalMirrorSkippedSymlink[];
}> {
  const tree = new Map<string, LocalMirrorEntrySnapshot>();
  const rawDiskPaths: string[] = [];
  const skippedSymlinks: LocalMirrorSkippedSymlink[] = [];

  // Use the Rust native (or pure-TS fallback) TreeScanner seam for parallel stat-cached file/symlink scanning & SHA-256.
  const scanOptions: Types.Mutable<TreeScanOptions> = {
    maxFileBytes: Number.MAX_SAFE_INTEGER,
    computeSha256: true,
  };

  if (statCache !== undefined) {
    scanOptions.statCache = statCache;
  }

  if (filterOverrides !== undefined && filterOverrides.includeGlobs.length > 0) {
    scanOptions.ignoreDirs = [];
  }

  const scanResult =
    treeScanner !== undefined
      ? await treeScanner.scanTree(mirrorLocalPath, scanOptions).catch(() => null)
      : null;

  if (scanResult !== null) {
    const sortedEntries = [...scanResult.entries].sort((a, b) =>
      a.relativePath.localeCompare(b.relativePath),
    );

    const seenCacheKeys = new Set<string>();

    for (const entry of sortedEntries) {
      const rawRel = entry.relativePath.replace(/\\/g, "/");
      const rel = canonicalizeLocalMirrorPath(rawRel);

      if (entry.kind === "symlink") {
        if (isExcludedLocalMirrorPath(rel, filterOverrides)) continue;
        rawDiskPaths.push(rawRel);

        if (tree.has(rel)) continue;

        if (entry.symlinkTarget === undefined) continue;

        const validated = validatePortableSymlinkTarget({
          linkRelativePath: rel,
          rawTarget: entry.symlinkTarget,
        });

        if (!validated.ok) {
          skippedSymlinks.push({ relativePath: rel, reason: validated.reason });
          continue;
        }

        tree.set(rel, {
          kind: "symlink",
          target: validated.portableTarget,
          mtimeMs: entry.mtimeMs,
        });
        continue;
      }

      if (isExcludedLocalMirrorPath(rel, filterOverrides)) continue;
      rawDiskPaths.push(rawRel);

      if (tree.has(rel)) continue;

      const ancEntry = ancestor.get(rel);
      const ancExec = ancEntry?.kind === "file" ? ancEntry.executable : false;

      let sha256 = entry.sha256;
      let sizeBytes = entry.sizeBytes;
      let mtimeMs = entry.mtimeMs;
      let executable = supportsExecBit ? entry.executable : ancExec;

      if (sha256 === undefined) {
        const abs = NodePath.join(mirrorLocalPath, ...rawRel.split("/"));
        const loaded = await readLocalFileSnapshot(abs, supportsExecBit, ancExec).catch(() => null);

        if (loaded === null) continue;
        sha256 = loaded.snapshot.sha256;
        sizeBytes = loaded.snapshot.sizeBytes;
        mtimeMs = loaded.snapshot.mtimeMs;
        executable = loaded.snapshot.executable;
      }

      tree.set(rel, {
        kind: "file",
        sha256,
        executable,
        sizeBytes,
        mtimeMs,
      });

      if (statCache !== undefined) {
        seenCacheKeys.add(rawRel);
        statCache.set(rawRel, {
          sizeBytes,
          mtimeMs,
          ino: entry.ino,
          sha256,
        });
      }
    }

    if (statCache !== undefined) {
      for (const cachedKey of statCache.keys()) {
        if (!seenCacheKeys.has(cachedKey)) {
          statCache.delete(cachedKey);
        }
      }
    }

    // Lightweight directory-only walk (zero file opens/hashes) to retain empty dirs and detect dir NFC collisions.
    const dirStack: Array<{
      readonly absDir: string;
      readonly relDir: string;
      readonly rawDir: string;
    }> = [{ absDir: mirrorLocalPath, relDir: "", rawDir: "" }];

    while (dirStack.length > 0) {
      const current = dirStack.pop()!;
      let dirents;

      try {
        dirents = await NodeFSP.readdir(current.absDir, { withFileTypes: true });
      } catch {
        continue;
      }

      dirents.sort((a, b) => a.name.localeCompare(b.name));

      for (const dirent of dirents) {
        if (!dirent.isDirectory() || dirent.isSymbolicLink()) continue;

        const name = canonicalizeLocalMirrorPath(dirent.name);
        const rel = current.relDir.length === 0 ? name : `${current.relDir}/${name}`;

        const rawRel =
          current.rawDir.length === 0 ? dirent.name : `${current.rawDir}/${dirent.name}`;

        if (isExcludedLocalMirrorDirectory(rel, filterOverrides)) continue;

        rawDiskPaths.push(rawRel);

        if (tree.has(rel)) continue;

        const abs = NodePath.join(current.absDir, dirent.name);
        const dirStat = await NodeFSP.lstat(abs).catch(() => null);

        if (dirStat === null || !dirStat.isDirectory()) continue;

        tree.set(rel, { kind: "dir", mtimeMs: dirStat.mtimeMs });
        dirStack.push({ absDir: abs, relDir: rel, rawDir: rawRel });
      }
    }

    return {
      tree,
      nfcCollisions: detectNfcCollisions(rawDiskPaths),
      skippedSymlinks,
    };
  }

  const stack: Array<{
    readonly absDir: string;
    readonly relDir: string;
    readonly rawDir: string;
  }> = [{ absDir: mirrorLocalPath, relDir: "", rawDir: "" }];

  while (stack.length > 0) {
    const current = stack.pop()!;
    let dirents;

    try {
      dirents = await NodeFSP.readdir(current.absDir, { withFileTypes: true });
    } catch {
      continue;
    }

    dirents.sort((a, b) => a.name.localeCompare(b.name));

    for (const dirent of dirents) {
      const name = canonicalizeLocalMirrorPath(dirent.name);
      const rel = current.relDir.length === 0 ? name : `${current.relDir}/${name}`;
      const rawRel = current.rawDir.length === 0 ? dirent.name : `${current.rawDir}/${dirent.name}`;
      const abs = NodePath.join(current.absDir, dirent.name);

      if (dirent.isSymbolicLink()) {
        if (isExcludedLocalMirrorPath(rel, filterOverrides)) continue;

        rawDiskPaths.push(rawRel);

        if (tree.has(rel)) continue;

        let rawTarget: string;
        let linkStat;

        try {
          [rawTarget, linkStat] = await Promise.all([NodeFSP.readlink(abs), NodeFSP.lstat(abs)]);
        } catch {
          continue;
        }

        if (!linkStat.isSymbolicLink()) continue;

        const validated = validatePortableSymlinkTarget({
          linkRelativePath: rel,
          rawTarget,
        });

        if (!validated.ok) {
          skippedSymlinks.push({ relativePath: rel, reason: validated.reason });
          continue;
        }

        tree.set(rel, {
          kind: "symlink",
          target: validated.portableTarget,
          mtimeMs: linkStat.mtimeMs,
        });
        continue;
      }

      if (dirent.isDirectory()) {
        if (isExcludedLocalMirrorDirectory(rel, filterOverrides)) continue;

        rawDiskPaths.push(rawRel);

        if (tree.has(rel)) continue;

        let dirStat;

        try {
          dirStat = await NodeFSP.lstat(abs);
        } catch {
          continue;
        }

        if (!dirStat.isDirectory()) continue;

        tree.set(rel, { kind: "dir", mtimeMs: dirStat.mtimeMs });
        stack.push({ absDir: abs, relDir: rel, rawDir: rawRel });
        continue;
      }

      if (!dirent.isFile() || isExcludedLocalMirrorPath(rel, filterOverrides)) continue;

      rawDiskPaths.push(rawRel);

      if (tree.has(rel)) continue;

      const ancEntry = ancestor.get(rel);
      const ancExec = ancEntry?.kind === "file" ? ancEntry.executable : false;
      const loaded = await readLocalFileSnapshot(abs, supportsExecBit, ancExec).catch(() => null);

      if (loaded !== null) {
        tree.set(rel, loaded.snapshot);
      }
    }
  }

  return {
    tree,
    nfcCollisions: detectNfcCollisions(rawDiskPaths),
    skippedSymlinks,
  };
}

export function createLocalMirrorWorkspaceEngine(options: LocalMirrorWorkspaceEngineOptions) {
  const platform = options.platform ?? HostProcess.Platform.defaultValue();

  const ownedWatcher =
    options.watcher === undefined ? createNativeOrFallbackWorkspaceWatcher() : null;

  const watcher: WorkspaceWatcher =
    ownedWatcher ?? options.watcher ?? createNativeOrFallbackWorkspaceWatcher();

  const ownedTreeScanner =
    options.treeScanner === undefined ? createNativeOrFallbackTreeScanner() : null;

  const treeScanner: TreeScanner =
    ownedTreeScanner ?? options.treeScanner ?? createNativeOrFallbackTreeScanner();

  const fetchFn = options.fetchFn ?? ((input, init) => globalThis.fetch(input, init));
  const createWebSocket = options.createWebSocket ?? wrapNativeWebSocket;
  const renameOptions = options.renameOptions;
  const now = options.now ?? (() => Date.now());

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
        : mirror.paused
          ? "paused"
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

    if (mirror.totalFiles !== undefined) {
      status.totalFiles = mirror.totalFiles;
    }

    if (mirror.skippedSymlinks.size > 0) {
      status.skippedSymlinks = [...mirror.skippedSymlinks.values()].sort((a, b) =>
        a.relativePath.localeCompare(b.relativePath),
      );
    }

    if (mirror.notices.size > 0) {
      status.notices = [...mirror.notices];
    }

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
    const caps = await getFsCapabilities();

    const scannedLocal = await scanLocalMirrorTree(
      mirror.localPath,
      mirror.ancestor,
      caps.supportsExecBit,
      mirror.filterOverrides,
      treeScanner,
      mirror.statCache,
    );

    const ops = reconcileWorkspaceTrees({
      ancestor: mirror.ancestor,
      local: scannedLocal.tree,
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
    readonly signal?: AbortSignal;
  }): Promise<LocalMirrorAuthedFetchResult> => {
    const startedAt = now();
    const result = await connectionManager.authedFetch(input);

    if (result.ok) {
      options.diagnostics?.recordRtt(Math.max(0, now() - startedAt));
    }

    syncReadOnlyForEnvironment(input.environmentId);

    return result;
  };

  const authedFetch = async (input: {
    readonly environmentId: EnvironmentId;
    readonly method: "GET" | "PUT" | "POST" | "DELETE";
    readonly path: string;
    readonly headers?: Record<string, string>;
    readonly body?: BodyInit | Uint8Array;
    readonly signal?: AbortSignal;
  }): Promise<Response | null> => {
    const result = await authedFetchResult(input);

    return result.ok ? result.response : null;
  };

  const hydratorOptions: Types.Mutable<Parameters<typeof createLocalMirrorPackHydrator>[0]> = {
    authedFetch: (req) => authedFetch(req),
    platform,
    nowMs: now,
  };

  if (options.onOpenProgress !== undefined) {
    hydratorOptions.onOpenProgress = options.onOpenProgress;
  }

  const packHydrator = createLocalMirrorPackHydrator(hydratorOptions);

  const standbyPoolOptions: Types.Mutable<LocalMirrorStandbyPoolOptions> = {
    cacheRoot: options.cacheRoot,
    platform,
  };

  if (options.now !== undefined) standbyPoolOptions.nowFn = options.now;

  if (options.probeCowSupport !== undefined) {
    standbyPoolOptions.probeCowSupport = options.probeCowSupport;
  }

  if (options.cloneFileFn !== undefined) standbyPoolOptions.cloneFileFn = options.cloneFileFn;

  if (options.maxStandbyProjects !== undefined) {
    standbyPoolOptions.maxStandbyProjects = options.maxStandbyProjects;
  }

  if (options.maxNonCowStandbyBytes !== undefined) {
    standbyPoolOptions.maxNonCowStandbyBytes = options.maxNonCowStandbyBytes;
  }

  const ownsStandbyPool = options.standbyPool === undefined;
  const standbyPool = options.standbyPool ?? createLocalMirrorStandbyPool(standbyPoolOptions);

  const hasActiveMirror = (environmentId: EnvironmentId, workspaceRoot: string): boolean => {
    const mirrorKey = resolveWorkspaceMirrorKey(environmentId, workspaceRoot);

    return mirrors.has(mirrorKey);
  };

  const findCleanSiblingForProject = (
    environmentId: EnvironmentId,
    projectId: string,
    excludeMirrorKey?: string,
  ): StandbySiblingSource | undefined => {
    for (const candidate of mirrors.values()) {
      if (
        (excludeMirrorKey !== undefined && candidate.mirrorKey === excludeMirrorKey) ||
        candidate.environmentId !== environmentId ||
        candidate.projectId !== projectId ||
        candidate.state !== "synced" ||
        candidate.conflicts.size > 0 ||
        candidate.pendingLocalChanges > 0 ||
        candidate.circuitBreaker !== null
      ) {
        continue;
      }

      const sibling: Types.Mutable<StandbySiblingSource> = {
        workspaceRoot: candidate.workspaceRoot,
        localPath: candidate.localPath,
        ancestor: candidate.ancestor,
      };

      if (candidate.commitSha !== undefined) {
        sibling.baseCommitSha = candidate.commitSha;
      }

      if (candidate.manifestRev !== undefined) {
        sibling.baseManifestRev = candidate.manifestRev;
      }

      return sibling;
    }

    return undefined;
  };

  const uploadFileWithOptionalDictDelta = async (input: {
    readonly mirror: ActiveWorkspaceMirror;
    readonly relativePath: string;
    readonly expectedSha256: string;
    readonly executable: boolean;
    readonly bytes: Uint8Array;
  }): Promise<Response | null> => {
    const apiPath = buildFileApiPath(input.mirror.workspaceRoot, input.relativePath);

    const baseHeaders = {
      "If-Match": input.expectedSha256,
      [LOCAL_MIRROR_EXECUTABLE_HEADER]: input.executable ? "1" : "0",
      "Content-Type": "application/octet-stream",
    };

    if (
      input.expectedSha256 !== LOCAL_MIRROR_IF_MATCH_NONE &&
      input.bytes.byteLength >= MIN_DICT_DELTA_PUT_BYTES &&
      /^[0-9a-f]{64}$/.test(input.expectedSha256)
    ) {
      const ancestorBytes = await readOptionalBytes(
        NodePath.join(input.mirror.ancestorBlobsDirPath, input.expectedSha256),
      );

      if (ancestorBytes !== null) {
        const encoded = await encodeSingleFileDictDelta({
          baseBytes: ancestorBytes,
          nextBytes: input.bytes,
        }).catch(() => null);

        if (encoded !== null && encoded.encoding === LOCAL_MIRROR_ZSTD_DICT_ENCODING) {
          const deltaResp = await authedFetch({
            environmentId: input.mirror.environmentId,
            method: "PUT",
            path: apiPath,
            headers: {
              ...baseHeaders,
              [LOCAL_MIRROR_DELTA_ENCODING_HEADER]: LOCAL_MIRROR_ZSTD_DICT_ENCODING,
            },
            body: encoded.payload,
          });

          if (deltaResp === null || (deltaResp.status !== 400 && deltaResp.status !== 415)) {
            return deltaResp;
          }
        }
      }
    }

    return authedFetch({
      environmentId: input.mirror.environmentId,
      method: "PUT",
      path: apiPath,
      headers: baseHeaders,
      body: input.bytes,
    });
  };

  const decodeIncomingWsDeltaBytes = async (
    mirror: ActiveWorkspaceMirror,
    message: Extract<LocalMirrorWatchServerMessage, { readonly type: "delta" }>,
  ): Promise<Uint8Array | null> => {
    const rawPayload = new Uint8Array(Buffer.from(message.contentBase64, "base64"));

    if (message.encoding === "raw") {
      return rawPayload;
    }

    if (message.encoding === "zstd") {
      return decompressZstd(rawPayload).catch(() => null);
    }

    if (message.encoding === "zstd-dict" && message.baseSha256 !== undefined) {
      let dictBytes = await readOptionalBytes(
        NodePath.join(mirror.ancestorBlobsDirPath, message.baseSha256),
      );

      if (dictBytes === null) {
        const child = resolveWorkspaceMirrorChildPath(mirror.localPath, message.relativePath);

        if (child.ok) {
          const localBytes = await readOptionalBytes(child.localPath);

          if (localBytes !== null && sha256Hex(localBytes) === message.baseSha256) {
            dictBytes = localBytes;
          }
        }
      }

      if (dictBytes === null) return null;

      const restored = await decompressZstdWithDictionary(rawPayload, dictBytes).catch(() => null);

      if (restored === null || sha256Hex(restored) !== message.sha256) {
        return null;
      }

      return restored;
    }

    return null;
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
      readonly collidingPaths?: readonly string[];
    },
  ) => {
    const child = resolveWorkspaceMirrorChildPath(mirror.localPath, input.relativePath);

    if (!child.ok) return;

    const caps = await getFsCapabilities();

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
        supportsExecBit: caps.supportsExecBit,
        platform,
        renameOptions,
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
          supportsExecBit: false,
          platform,
          renameOptions,
        });
      }
    }

    const detectedAtMs = Date.now();

    const conflictRecord: Types.Mutable<PersistedConflictMetadata> = {
      relativePath: child.normalizedRelativePath,
      reason: input.reason,
      ancestor: ancestorEntry,
      remote: input.remoteEntry ?? null,
      detectedAtMs,
    };

    if (input.collidingPaths !== undefined) {
      conflictRecord.collidingPaths = input.collidingPaths;
    }

    await atomicWriteBytes({
      targetPath: NodePath.join(entryConflictDir, "conflict.json"),
      stagingDirPath: mirror.stagingDirPath,
      bytes: new TextEncoder().encode(JSON.stringify(conflictRecord)),
      supportsExecBit: caps.supportsExecBit,
      platform,
      renameOptions,
    });

    const conflict: Types.Mutable<DesktopLocalMirrorWorkspaceConflict> = {
      relativePath: child.normalizedRelativePath,
      reason: input.reason,
      localPath: child.localPath,
      conflictDirPath: entryConflictDir,
      detectedAtMs,
    };

    if (input.collidingPaths !== undefined) {
      conflict.collidingPaths = [...input.collidingPaths];
    }

    mirror.conflicts.set(child.normalizedRelativePath, conflict);
    mirror.state = "conflict";
    options.diagnostics?.record({
      kind: "conflict-held",
      reason: conflict.reason,
      conflictCount: mirror.conflicts.size,
    });
    emitMirrorState();
  };

  const recordSkippedSymlink = (
    mirror: ActiveWorkspaceMirror,
    relativePath: string,
    reason: LocalMirrorSkippedSymlinkReason,
  ) => {
    const canonical = canonicalizeLocalMirrorPath(relativePath);
    mirror.skippedSymlinks.set(canonical, { relativePath: canonical, reason });

    if (reason === "symlinks_unsupported") {
      mirror.notices.add(SYMLINKS_UNSUPPORTED_NOTICE);
    }
  };

  const findIncomingCaseCollision = async (
    mirror: ActiveWorkspaceMirror,
    normalizedRelativePath: string,
    caps: LocalMirrorFsCapabilities,
  ): Promise<string | null> => {
    if (caps.caseSensitive) return null;

    const fromAncestor = findCaseCollidingSibling(normalizedRelativePath, mirror.ancestor.keys());

    if (fromAncestor !== null) return fromAncestor;

    return findDiskCaseCollidingSibling(mirror.localPath, normalizedRelativePath);
  };

  const applyIncomingSymlink = async (
    mirror: ActiveWorkspaceMirror,
    relativePath: string,
    rawTarget: string,
    caps: LocalMirrorFsCapabilities,
  ): Promise<boolean> => {
    if (isExcludedLocalMirrorPath(relativePath)) return false;

    const child = resolveWorkspaceMirrorChildPath(mirror.localPath, relativePath);

    if (!child.ok) return false;

    const validated = validatePortableSymlinkTarget({
      linkRelativePath: child.normalizedRelativePath,
      rawTarget,
    });

    if (!validated.ok) {
      recordSkippedSymlink(mirror, child.normalizedRelativePath, validated.reason);

      return false;
    }

    const colliding = await findIncomingCaseCollision(mirror, child.normalizedRelativePath, caps);

    if (colliding !== null) {
      await holdPathConflict(mirror, {
        relativePath: child.normalizedRelativePath,
        reason: "case-conflict",
        collidingPaths: [colliding, child.normalizedRelativePath].sort(),
        remoteEntry: { kind: "symlink", target: validated.portableTarget, mtimeMs: Date.now() },
      });

      return false;
    }

    if (!caps.supportsSymlinks) {
      recordSkippedSymlink(mirror, child.normalizedRelativePath, "symlinks_unsupported");

      return false;
    }

    await NodeFSP.mkdir(NodePath.dirname(child.localPath), { recursive: true, mode: 0o700 });

    const stageLink = NodePath.join(
      NodePath.dirname(child.localPath),
      `.wino-stage-${NodeCrypto.randomUUID()}`,
    );

    try {
      await NodeFSP.symlink(validated.portableTarget, stageLink);
      await renameWithRetry(stageLink, child.localPath, { ...renameOptions, platform });
    } catch (error) {
      await NodeFSP.unlink(stageLink).catch(() => undefined);

      if (error instanceof Error && isSymlinkUnsupportedError(error)) {
        recordSkippedSymlink(mirror, child.normalizedRelativePath, "symlinks_unsupported");

        return false;
      }

      throw error;
    }

    const stat = await NodeFSP.lstat(child.localPath);
    mirror.skippedSymlinks.delete(child.normalizedRelativePath);
    mirror.ancestor.set(child.normalizedRelativePath, {
      kind: "symlink",
      target: validated.portableTarget,
      mtimeMs: stat.mtimeMs,
    });

    return true;
  };

  const applyLocalScanDiagnostics = async (
    mirror: ActiveWorkspaceMirror,
    scanned: {
      readonly nfcCollisions: readonly LocalMirrorNfcCollision[];
      readonly skippedSymlinks: readonly LocalMirrorSkippedSymlink[];
    },
  ) => {
    for (const skipped of scanned.skippedSymlinks) {
      recordSkippedSymlink(mirror, skipped.relativePath, skipped.reason);
    }

    for (const collision of scanned.nfcCollisions) {
      await holdPathConflict(mirror, {
        relativePath: collision.canonicalPath,
        reason: "nfc-collision",
        collidingPaths: collision.collidingDiskPaths,
      });
    }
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

  const scheduleLocalSync = (mirror: ActiveWorkspaceMirror, relativePath?: string) => {
    if (relativePath === undefined) {
      mirror.pendingLocalPaths = "full";
    } else if (mirror.pendingLocalPaths !== "full") {
      mirror.pendingLocalPaths.add(relativePath);
    }

    if (mirror.localSyncQueued) return;
    mirror.localSyncQueued = true;
    enqueueMirrorWork(mirror, () => syncLocalChangesToRemote(mirror));
  };

  const attachLocalDirWatcher = (mirror: ActiveWorkspaceMirror, dirPath: string) => {
    if (mirror.dirWatchers.has(dirPath)) return;

    const handle = watcher.watchDirectory(dirPath, (event: WorkspaceWatchEvent) => {
      if (disposed || !mirrors.has(mirror.mirrorKey)) return;

      // Background pack waves update mirror.ancestor directly and sync watchers on completion.
      if (mirror.hydratingBackground) return;

      if (event.kind === "change") {
        if (isIgnoredLocalMirrorFileName(event.fileName)) return;

        const candidateAbs = NodePath.join(dirPath, event.fileName);
        const rel = canonicalizeLocalMirrorPath(NodePath.relative(mirror.localPath, candidateAbs));

        if (rel.length === 0 || rel.startsWith("../") || rel === "..") return;

        if (isExcludedLocalMirrorPath(rel, mirror.filterOverrides)) return;

        mirror.safetyScanScheduler?.markActivity();
        scheduleLocalSync(mirror, rel);

        return;
      }

      options.diagnostics?.recordWatcherOverflow(event.reason);

      if (mirror.safetyScanScheduler !== undefined) {
        void trackPromise(mirror.safetyScanScheduler.triggerReconcile("overflow"));
      } else {
        scheduleLocalSync(mirror);
      }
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
    const caps = await getFsCapabilities();
    mirror.totalFiles = manifest.totalFiles;
    mirror.safetyScanScheduler?.updateFileCount(manifest.totalFiles);

    if (manifest.appliedFilter !== undefined) {
      mirror.filterOverrides = normalizeLocalMirrorFilterOverrides(manifest.appliedFilter);
    }

    if (manifest.skippedSymlinks !== undefined) {
      for (const skipped of manifest.skippedSymlinks) {
        recordSkippedSymlink(mirror, skipped.relativePath, skipped.reason);
      }
    }

    const remoteTree = new Map<string, LocalMirrorEntrySnapshot>();

    for (const entry of manifest.entries) {
      const canonicalRel = canonicalizeLocalMirrorPath(entry.relativePath);

      if (isExcludedLocalMirrorPath(canonicalRel, mirror.filterOverrides)) continue;

      if (entry.kind === "dir") {
        remoteTree.set(canonicalRel, { kind: "dir", mtimeMs: entry.mtimeMs });
      } else if (entry.kind === "symlink") {
        const validated = validatePortableSymlinkTarget({
          linkRelativePath: canonicalRel,
          rawTarget: entry.target,
        });

        if (!validated.ok) {
          recordSkippedSymlink(mirror, canonicalRel, validated.reason);
          continue;
        }

        remoteTree.set(canonicalRel, {
          kind: "symlink",
          target: validated.portableTarget,
          mtimeMs: entry.mtimeMs,
        });
      } else {
        remoteTree.set(canonicalRel, {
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
      const canonicalRel = canonicalizeLocalMirrorPath(skipped.relativePath);
      const existingAncestor = mirror.ancestor.get(canonicalRel);

      if (existingAncestor?.kind === "file") {
        remoteTree.set(canonicalRel, existingAncestor);
      } else {
        mirror.skippedLargeFileEntries.set(canonicalRel, {
          ...skipped,
          relativePath: canonicalRel,
        });
      }
    }

    const scannedLocal = await scanLocalMirrorTree(
      mirror.localPath,
      mirror.ancestor,
      caps.supportsExecBit,
      mirror.filterOverrides,
      treeScanner,
      mirror.statCache,
    );

    await applyLocalScanDiagnostics(mirror, scannedLocal);

    const ops = reconcileWorkspaceTrees({
      ancestor: mirror.ancestor,
      local: scannedLocal.tree,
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
      local: scannedLocal.tree,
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

        const colliding = await findIncomingCaseCollision(
          mirror,
          child.normalizedRelativePath,
          caps,
        );

        if (colliding !== null) {
          await holdPathConflict(mirror, {
            relativePath: child.normalizedRelativePath,
            reason: "case-conflict",
            collidingPaths: [colliding, child.normalizedRelativePath].sort(),
            remoteEntry: { kind: "dir", mtimeMs: Date.now() },
          });
          continue;
        }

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
        await renameCaseOnlyTwoStep(fromChild.localPath, toChild.localPath, {
          ...renameOptions,
          platform,
        });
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

        const colliding = await findIncomingCaseCollision(
          mirror,
          child.normalizedRelativePath,
          caps,
        );

        const fetched = await fetchRemoteFile(
          mirror.environmentId,
          mirror.workspaceRoot,
          child.normalizedRelativePath,
        );

        if (!fetched.ok) continue;

        if (colliding !== null) {
          await holdPathConflict(mirror, {
            relativePath: child.normalizedRelativePath,
            reason: "case-conflict",
            collidingPaths: [colliding, child.normalizedRelativePath].sort(),
            remoteBytes: fetched.bytes,
            remoteEntry: op.remote,
          });
          continue;
        }

        const written = await atomicWriteBytes({
          targetPath: child.localPath,
          stagingDirPath: mirror.stagingDirPath,
          bytes: fetched.bytes,
          executable: fetched.executable,
          supportsExecBit: caps.supportsExecBit,
          platform,
          renameOptions,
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
          renameOptions,
        });
      } else if (op.kind === "pull-symlink") {
        if (mirror.conflicts.has(op.relativePath)) continue;

        await applyIncomingSymlink(mirror, op.relativePath, op.remote.target, caps);
      } else if (op.kind === "push-file") {
        if (mirror.conflicts.has(op.relativePath)) continue;

        const child = resolveWorkspaceMirrorChildPath(mirror.localPath, op.relativePath);

        if (!child.ok) continue;

        const loaded = await readLocalFileSnapshot(
          child.localPath,
          caps.supportsExecBit,
          op.local.executable,
        ).catch(() => null);

        if (loaded === null) continue;

        const putResp = await uploadFileWithOptionalDictDelta({
          mirror,
          relativePath: child.normalizedRelativePath,
          expectedSha256: op.expectedSha256,
          executable: loaded.snapshot.executable,
          bytes: loaded.bytes,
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
      } else if (op.kind === "push-symlink") {
        if (mirror.conflicts.has(op.relativePath)) continue;

        const res = await sendRemoteOp(mirror.environmentId, {
          op: "symlink",
          workspaceRoot: mirror.workspaceRoot,
          relativePath: op.relativePath,
          target: op.local.target,
        });

        if (res && res.status === 200) {
          mirror.ancestor.set(op.relativePath, op.local);
        } else if (res) {
          await handleWriteScopeDenied(res.response);
        }
      } else if (op.kind === "advance-ancestor") {
        if (op.entry === null) {
          mirror.ancestor.delete(op.relativePath);
        } else {
          mirror.ancestor.set(op.relativePath, op.entry);
        }

        await clearPathConflict(mirror, op.relativePath);
      } else if (op.kind === "delete-local-file" || op.kind === "delete-local-symlink") {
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
      } else if (op.kind === "delete-remote-symlink") {
        if (mirror.conflicts.has(op.relativePath)) continue;

        const delResp = await authedFetch({
          environmentId: mirror.environmentId,
          method: "DELETE",
          path: buildFileApiPath(mirror.workspaceRoot, op.relativePath),
          headers: { "If-Match": LOCAL_MIRROR_IF_MATCH_NONE },
        });

        if (delResp && (delResp.ok || delResp.status === 404)) {
          mirror.ancestor.delete(op.relativePath);
        } else if (delResp) {
          await handleWriteScopeDenied(delResp);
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
    await persistAncestorDb(mirror, caps.supportsExecBit, platform, renameOptions);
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
    mirror.localSyncQueued = false;
    const queuedPaths = mirror.pendingLocalPaths;
    mirror.pendingLocalPaths = new Set();

    if (disposed || !mirrors.has(mirror.mirrorKey) || mirror.paused) return;

    if (mirror.circuitBreaker !== null && syncOptions?.allowConfirmedCircuitBreaker !== true) {
      return;
    }

    const caps = await getFsCapabilities();

    // Fast path for targeted single/few-file watcher events: stat only the changed path(s)
    // instead of scanning the entire 10k-file workspace tree on every save or incoming echo.
    if (
      queuedPaths !== "full" &&
      queuedPaths.size > 0 &&
      queuedPaths.size <= 32 &&
      syncOptions?.allowConfirmedCircuitBreaker !== true &&
      !mirror.readOnly &&
      !connectionManager.isReadOnly(mirror.environmentId) &&
      mirror.state !== "disconnected" &&
      !connectionManager.isOffline(mirror.environmentId)
    ) {
      let fallbackToFullScan = false;

      const modifiedFiles: Array<{
        readonly relativePath: string;
        readonly expectedSha256: string;
        readonly snapshot: LocalMirrorFileSnapshot;
        readonly bytes: Uint8Array;
      }> = [];

      for (const rel of queuedPaths) {
        if (mirror.conflicts.has(rel)) continue;

        // Non-ASCII paths may have NFD/NFC sibling collisions on disk; run full scan to detect them.
        if (/[^\x00-\x7f]/.test(rel)) {
          fallbackToFullScan = true;
          break;
        }

        const child = resolveWorkspaceMirrorChildPath(mirror.localPath, rel);

        if (!child.ok) continue;

        const stat = await NodeFSP.lstat(child.localPath).catch(() => null);
        const existingAncestor = mirror.ancestor.get(child.normalizedRelativePath);

        if (stat === null) {
          // Ephemeral temp files from atomic editor saves (tmp -> rename) never existed in ancestor; skip them.
          if (existingAncestor === undefined) continue;

          fallbackToFullScan = true;
          break;
        }

        if (!stat.isFile()) {
          // Directories or symlinks use the full reconciler & circuit breaker.
          fallbackToFullScan = true;
          break;
        }

        if (existingAncestor !== undefined && existingAncestor.kind !== "file") {
          fallbackToFullScan = true;
          break;
        }

        const inheritedExec =
          existingAncestor?.kind === "file" ? existingAncestor.executable : false;

        if (
          existingAncestor?.kind === "file" &&
          existingAncestor.sizeBytes === stat.size &&
          Math.abs(existingAncestor.mtimeMs - stat.mtimeMs) < 1 &&
          resolveLocalExecutableBit({
            mode: stat.mode,
            supportsExecBit: caps.supportsExecBit,
            ancestorExecutable: inheritedExec,
          }) === existingAncestor.executable
        ) {
          continue;
        }

        const loaded = await readLocalFileSnapshot(
          child.localPath,
          caps.supportsExecBit,
          inheritedExec,
        ).catch(() => null);

        if (loaded === null) {
          // Ephemeral temp files from atomic editor saves can disappear between lstat and read; skip them.
          if (existingAncestor === undefined) continue;

          fallbackToFullScan = true;
          break;
        }

        if (
          existingAncestor?.kind === "file" &&
          existingAncestor.sha256 === loaded.snapshot.sha256 &&
          existingAncestor.executable === loaded.snapshot.executable
        ) {
          mirror.ancestor.set(child.normalizedRelativePath, loaded.snapshot);
          continue;
        }

        modifiedFiles.push({
          relativePath: child.normalizedRelativePath,
          expectedSha256:
            existingAncestor?.kind === "file"
              ? existingAncestor.sha256
              : LOCAL_MIRROR_IF_MATCH_NONE,
          snapshot: loaded.snapshot,
          bytes: loaded.bytes,
        });
      }

      if (!fallbackToFullScan) {
        if (modifiedFiles.length === 0) {
          options.diagnostics?.recordEchoAbsorbed();

          if (mirror.pendingLocalChanges !== 0) {
            mirror.pendingLocalChanges = 0;
            emitMirrorState();
          }

          return;
        }

        let needsFullReconcile = false;
        let mutatedAncestor = false;

        for (const item of modifiedFiles) {
          const putResp = await uploadFileWithOptionalDictDelta({
            mirror,
            relativePath: item.relativePath,
            expectedSha256: item.expectedSha256,
            executable: item.snapshot.executable,
            bytes: item.bytes,
          });

          if (putResp === null) {
            mirror.state = "disconnected";
            mirror.pendingLocalChanges = modifiedFiles.length;
            emitMirrorState();

            return;
          }

          if (putResp.ok) {
            mirror.ancestor.set(item.relativePath, item.snapshot);
            await cacheAncestorBlob({
              blobsDirPath: mirror.ancestorBlobsDirPath,
              stagingDirPath: mirror.stagingDirPath,
              sha256: item.snapshot.sha256,
              bytes: item.bytes,
              platform,
            });
            mutatedAncestor = true;
          } else if (
            putResp.status === 403 &&
            (await connectionManager.inspectForbiddenScopeNarrowing(putResp))
          ) {
            connectionManager.markReadOnly(mirror.environmentId);
            syncReadOnlyForEnvironment(mirror.environmentId);
            mirror.pendingLocalChanges = modifiedFiles.length;
            emitMirrorState();

            return;
          } else if (putResp.status === 409) {
            needsFullReconcile = true;
          }
        }

        if (mutatedAncestor) {
          void trackPromise(
            persistAncestorDb(mirror, caps.supportsExecBit, platform, renameOptions).catch(
              () => undefined,
            ),
          );
        }

        if (needsFullReconcile) {
          await reconcileWithRemoteManifest(mirror);
        } else {
          mirror.pendingLocalChanges = 0;

          if (mirror.conflicts.size === 0 && mirror.circuitBreaker === null) {
            mirror.state = "synced";
          }

          emitMirrorState();
        }

        return;
      }
    }

    await syncLocalDirWatchers(mirror);

    const scannedLocal = await scanLocalMirrorTree(
      mirror.localPath,
      mirror.ancestor,
      caps.supportsExecBit,
      mirror.filterOverrides,
      treeScanner,
      mirror.statCache,
    );

    await applyLocalScanDiagnostics(mirror, scannedLocal);

    const ops = reconcileWorkspaceTrees({
      ancestor: mirror.ancestor,
      local: scannedLocal.tree,
      remote: mirror.ancestor,
      heldPaths: new Set(mirror.conflicts.keys()),
    });

    const pendingCount = ops.filter((op) => isRemoteMutationOpKind(op.kind)).length;

    if (ops.length === 0) {
      options.diagnostics?.recordEchoAbsorbed();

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
      local: scannedLocal.tree,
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
          caps.supportsExecBit,
          op.local.executable,
        ).catch(() => null);

        if (loaded === null) continue;

        const putResp = await uploadFileWithOptionalDictDelta({
          mirror,
          relativePath: child.normalizedRelativePath,
          expectedSha256: op.expectedSha256,
          executable: loaded.snapshot.executable,
          bytes: loaded.bytes,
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
      } else if (op.kind === "push-symlink") {
        if (mirror.conflicts.has(op.relativePath)) continue;

        const res = await sendRemoteOp(mirror.environmentId, {
          op: "symlink",
          workspaceRoot: mirror.workspaceRoot,
          relativePath: op.relativePath,
          target: op.local.target,
        });

        if (res === null) {
          mirror.state = "disconnected";
          emitMirrorState();

          return;
        }

        if (res.status === 200) {
          mirror.ancestor.set(op.relativePath, op.local);
          mutatedAncestor = true;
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
      } else if (op.kind === "delete-remote-symlink") {
        if (mirror.conflicts.has(op.relativePath)) continue;

        const delResp = await authedFetch({
          environmentId: mirror.environmentId,
          method: "DELETE",
          path: buildFileApiPath(mirror.workspaceRoot, op.relativePath),
          headers: { "If-Match": LOCAL_MIRROR_IF_MATCH_NONE },
        });

        if (delResp === null) {
          mirror.state = "disconnected";
          emitMirrorState();

          return;
        }

        if (delResp.ok || delResp.status === 404) {
          mirror.ancestor.delete(op.relativePath);
          mutatedAncestor = true;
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
      await persistAncestorDb(mirror, caps.supportsExecBit, platform, renameOptions);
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

    const caps = await getFsCapabilities();
    const ancEntry = mirror.ancestor.get(child.normalizedRelativePath) ?? null;
    const ancExec = ancEntry?.kind === "file" ? ancEntry.executable : false;

    const localLoaded = await readLocalFileSnapshot(
      child.localPath,
      caps.supportsExecBit,
      ancExec,
    ).catch(() => null);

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
        renameOptions,
      });
      await persistAncestorDb(mirror, caps.supportsExecBit, platform, renameOptions);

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

      const colliding = await findIncomingCaseCollision(mirror, child.normalizedRelativePath, caps);

      if (colliding !== null) {
        await holdPathConflict(mirror, {
          relativePath: child.normalizedRelativePath,
          reason: "case-conflict",
          collidingPaths: [colliding, child.normalizedRelativePath].sort(),
          remoteBytes: remote.bytes,
          remoteEntry: remoteSnap,
        });

        return;
      }

      const written = await atomicWriteBytes({
        targetPath: child.localPath,
        stagingDirPath: mirror.stagingDirPath,
        bytes: remote.bytes,
        executable: remote.executable,
        supportsExecBit: caps.supportsExecBit,
        platform,
        renameOptions,
      });

      mirror.ancestor.set(child.normalizedRelativePath, {
        ...remoteSnap,
        mtimeMs: written.mtimeMs,
      });
      void trackPromise(
        cacheAncestorBlob({
          blobsDirPath: mirror.ancestorBlobsDirPath,
          stagingDirPath: mirror.stagingDirPath,
          sha256: remote.sha256,
          bytes: remote.bytes,
          platform,
          renameOptions,
        })
          .then(() => persistAncestorDb(mirror, caps.supportsExecBit, platform, renameOptions))
          .catch(() => undefined),
      );

      if (!mirror.dirWatchers.has(NodePath.dirname(child.localPath))) {
        await syncLocalDirWatchers(mirror);
      }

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

    if (!mirror || mirror.circuitBreaker !== null || mirror.paused) return;

    if (message.type === "rescan_required") {
      options.diagnostics?.recordWatcherOverflow(message.reason);

      if (mirror.safetyScanScheduler !== undefined) {
        void trackPromise(mirror.safetyScanScheduler.triggerReconcile("overflow"));
      } else {
        enqueueMirrorWork(mirror, async () => {
          await reconcileWithRemoteManifest(mirror);
        });
      }

      return;
    }

    mirror.safetyScanScheduler?.markActivity();

    if (message.type === "delta") {
      enqueueMirrorWork(mirror, async () => {
        const decodedBytes = await decodeIncomingWsDeltaBytes(mirror, message);

        if (decodedBytes !== null) {
          options.diagnostics?.record({
            kind: "inline-delta",
            fileCount: 1,
            bytesTransferred: decodedBytes.byteLength,
          });
          await applyIncomingRemoteFile(mirror, message.relativePath, {
            bytes: decodedBytes,
            sha256: message.sha256,
            executable: message.executable,
            mtimeMs: message.mtimeMs,
          });

          return;
        }

        // Dictionary blob missing or corrupt -> fall back to full HTTP file fetch.
        const fetched = await fetchRemoteFile(
          mirror.environmentId,
          mirror.workspaceRoot,
          message.relativePath,
        );

        if (fetched.ok) {
          await applyIncomingRemoteFile(mirror, message.relativePath, fetched);
        }
      });

      return;
    }

    if (message.type === "invalidate") {
      if (isExcludedLocalMirrorPath(message.relativePath, mirror.filterOverrides)) return;

      const child = resolveWorkspaceMirrorChildPath(mirror.localPath, message.relativePath);

      if (!child.ok) return;

      if (message.kind === "deleted") {
        enqueueMirrorWork(mirror, async () => {
          const caps = await getFsCapabilities();
          const hadSkipped = mirror.skippedLargeFileEntries.delete(child.normalizedRelativePath);
          const ancEntry = mirror.ancestor.get(child.normalizedRelativePath) ?? null;

          if (ancEntry === null) {
            if (hadSkipped) emitMirrorState();

            return;
          }

          if (ancEntry.kind === "dir") {
            await NodeFSP.rmdir(child.localPath).catch(() => undefined);
            mirror.ancestor.delete(child.normalizedRelativePath);
            await persistAncestorDb(mirror, caps.supportsExecBit, platform, renameOptions);
            await syncLocalDirWatchers(mirror);
            emitMirrorState();

            return;
          }

          if (ancEntry.kind === "symlink") {
            await NodeFSP.unlink(child.localPath).catch(() => undefined);
            mirror.ancestor.delete(child.normalizedRelativePath);
            mirror.conflicts.delete(child.normalizedRelativePath);
            await persistAncestorDb(mirror, caps.supportsExecBit, platform, renameOptions);
            emitMirrorState();

            return;
          }

          const localLoaded = await readLocalFileSnapshot(
            child.localPath,
            caps.supportsExecBit,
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
            await persistAncestorDb(mirror, caps.supportsExecBit, platform, renameOptions);
            emitMirrorState();
          } else if (action.kind === "advance-ancestor") {
            mirror.ancestor.delete(child.normalizedRelativePath);
            await clearPathConflict(mirror, child.normalizedRelativePath);

            if (mirror.conflicts.size === 0 && mirror.circuitBreaker === null) {
              mirror.state = "synced";
              delete mirror.lastError;
            }

            await persistAncestorDb(mirror, caps.supportsExecBit, platform, renameOptions);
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
          const caps = await getFsCapabilities();

          const colliding = await findIncomingCaseCollision(
            mirror,
            child.normalizedRelativePath,
            caps,
          );

          if (colliding !== null) {
            await holdPathConflict(mirror, {
              relativePath: child.normalizedRelativePath,
              reason: "case-conflict",
              collidingPaths: [colliding, child.normalizedRelativePath].sort(),
              remoteEntry: { kind: "dir", mtimeMs: Date.now() },
            });

            return;
          }

          await NodeFSP.mkdir(child.localPath, { recursive: true, mode: 0o700 });
          mirror.ancestor.set(child.normalizedRelativePath, { kind: "dir", mtimeMs: Date.now() });
          await persistAncestorDb(mirror, caps.supportsExecBit, platform, renameOptions);
          attachLocalDirWatcher(mirror, child.localPath);
          emitMirrorState();
        });

        return;
      }

      if (message.entryKind === "symlink" && message.symlinkTarget !== undefined) {
        const target = message.symlinkTarget;

        enqueueMirrorWork(mirror, async () => {
          const caps = await getFsCapabilities();
          await applyIncomingSymlink(mirror, child.normalizedRelativePath, target, caps);
          await persistAncestorDb(mirror, caps.supportsExecBit, platform, renameOptions);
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

      ws.addEventListener("close", (event) => {
        if (currentSocket.ws === trackedWs) {
          currentSocket.ws = null;

          if (!disposed && !intentionalClose) {
            if (event.code === 4401) {
              connectionManager.invalidateTicket(environmentId);
              connectionManager.markOffline(environmentId);
              options.onSessionRevoked?.(environmentId);

              return;
            }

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
            supportsZstdDictDelta: true,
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
          supportsZstdDictDelta: true,
        }),
      );
    }
  };

  const preflightSafetyValve = async (
    mirror: ActiveWorkspaceMirror,
  ): Promise<
    | { readonly ok: true; readonly preflightWarmWave1Shards?: number }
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

    const warmHeader = response.headers.get(LOCAL_MIRROR_PACK_CACHE_HEADER);
    const shardsHeader = response.headers.get("x-t3-local-mirror-wave1-shards");

    const parsedShards =
      warmHeader === "warm" && shardsHeader !== null && /^\d+$/.test(shardsHeader)
        ? Number(shardsHeader)
        : undefined;

    return parsedShards !== undefined && parsedShards >= 1
      ? { ok: true, preflightWarmWave1Shards: parsedShards }
      : { ok: true };
  };

  let cacheDirsEnsured = false;

  const ensureCacheDirsOnce = async (): Promise<void> => {
    if (cacheDirsEnsured) return;
    await ensureLocalMirrorCacheDirectories(options.cacheRoot, platform);
    cacheDirsEnsured = true;
  };

  const openWorkspace = async (
    input: DesktopLocalMirrorOpenWorkspaceInput,
  ): Promise<DesktopLocalMirrorOpenWorkspaceResult> => {
    await ensureCacheDirsOnce();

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
      if (input.projectId !== undefined) {
        existing.projectId = input.projectId;
        standbyPool.recordProjectActivity(input.projectId);
      }

      const filtersChanged = input.filterOverrides !== undefined;

      if (filtersChanged) {
        existing.filterOverrides = normalizeLocalMirrorFilterOverrides(input.filterOverrides);
        existing.hasExplicitFilterOverrides = true;
      }

      const envSocket = envSockets.get(existing.environmentId);

      const isLiveSynced =
        !filtersChanged &&
        existing.state === "synced" &&
        !existing.paused &&
        existing.conflicts.size === 0 &&
        existing.circuitBreaker === null &&
        envSocket?.ws?.readyState === 1;

      if (!isLiveSynced) {
        await enqueueMirrorWork(existing, async () => {
          await reconcileWithRemoteManifest(existing);
        });
      }

      const status = toWorkspaceStatus(existing);

      return {
        ok: true,
        localPath: existing.localPath,
        syncedFiles: status.syncedFiles,
        skippedLargeFiles: status.skippedLargeFiles,
        conflictCount: status.conflicts.length,
        readOnly: existing.readOnly,
        launchWave: 1,
        backgroundSyncing: false,
        hydrationSource: "warm",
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
      skippedSymlinks: new Map(),
      notices: new Set(),
      dirWatchers: new Map(),
      statCache: new Map(),
      paused: false,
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
      localSyncQueued: false,
      pendingLocalPaths: new Set(),
      hydratingBackground: false,
    };

    if (input.projectId !== undefined) {
      mirror.projectId = input.projectId;
    }

    if (input.baseCommitSha !== undefined) {
      mirror.commitSha = input.baseCommitSha;
    }

    const scheduleStandbyWarmForMirror = (targetMirror: ActiveWorkspaceMirror) => {
      if (targetMirror.projectId === undefined) return;

      const warmInput: Types.Mutable<WarmStandbyInput> = {
        projectId: targetMirror.projectId,
        environmentId: targetMirror.environmentId,
        sourceWorkspaceRoot: targetMirror.workspaceRoot,
        sourceLocalPath: targetMirror.localPath,
        ancestor: new Map(targetMirror.ancestor),
      };

      if (targetMirror.commitSha !== undefined) {
        warmInput.baseCommitSha = targetMirror.commitSha;
      }

      if (targetMirror.manifestRev !== undefined) {
        warmInput.baseManifestRev = targetMirror.manifestRev;
      }

      standbyPool.scheduleReplenish(warmInput);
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

      if (parsed.value.collidingPaths !== undefined) {
        loadedConflict.collidingPaths = [...parsed.value.collidingPaths];
      }

      if (parsed.value.detectedAtMs !== undefined) {
        loadedConflict.detectedAtMs = parsed.value.detectedAtMs;
      }

      mirror.conflicts.set(child.normalizedRelativePath, loadedConflict);
    }

    mirrors.set(mirror.mirrorKey, mirror);
    let launchWave: 0 | 1 = 1;
    let backgroundSyncing = false;
    let hydrationSource: "warm" | "pack" | "standby-hit" | "standby-miss-cow" = "pack";

    if (persistedAncestor !== null && localDirExists) {
      hydrationSource = "warm";
      const ok = await reconcileWithRemoteManifest(mirror);

      if (!ok) {
        return {
          ok: false,
          code: mirror.state === "disconnected" ? "no-access" : "sync-failed",
          message: mirror.lastError ?? "Failed to reconcile workspace Local Mirror.",
        };
      }
    } else {
      const caps = await getFsCapabilities();
      let hydratedFromStandby = false;

      if (input.projectId !== undefined) {
        const sibling = findCleanSiblingForProject(
          input.environmentId,
          input.projectId,
          mirror.mirrorKey,
        );

        const standbyInput: Types.Mutable<Parameters<typeof standbyPool.hydrateWorktree>[0]> = {
          projectId: input.projectId,
          environmentId: mirror.environmentId,
          workspaceRoot: mirror.workspaceRoot,
          targetLocalPath: mirror.localPath,
          ancestor: mirror.ancestor,
          fetchDelta: (deltaReq) =>
            authedFetch({
              environmentId: mirror.environmentId,
              method: "POST",
              path: LOCAL_MIRROR_WORKTREE_DELTA_ROUTE,
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(deltaReq),
            }),
          onFileBlobPatched: (sha256, bytes) =>
            cacheAncestorBlob({
              blobsDirPath: mirror.ancestorBlobsDirPath,
              stagingDirPath: mirror.stagingDirPath,
              sha256,
              bytes,
              platform,
              renameOptions,
            }),
        };

        if (input.targetCommitSha !== undefined) {
          standbyInput.targetCommitSha = input.targetCommitSha;
        }

        if (sibling !== undefined) {
          standbyInput.fallbackSibling = sibling;
        }

        const standbyResult = await standbyPool.hydrateWorktree(standbyInput);

        if (standbyResult.ok) {
          hydratedFromStandby = true;
          hydrationSource = standbyResult.hydrationSource;
          mirror.readOnly = connectionManager.isReadOnly(input.environmentId);
          launchWave = 1;
          backgroundSyncing = false;
          mirror.skippedLargeFileEntries.clear();

          for (const skipped of standbyResult.skippedLargeFileEntries) {
            const canonicalRel = canonicalizeLocalMirrorPath(skipped.relativePath);

            if (!mirror.ancestor.has(canonicalRel)) {
              mirror.skippedLargeFileEntries.set(canonicalRel, {
                ...skipped,
                relativePath: canonicalRel,
              });
            }
          }

          if (standbyResult.targetCommitSha !== undefined) {
            mirror.commitSha = standbyResult.targetCommitSha;
          }

          if (standbyResult.targetManifestRev !== undefined) {
            mirror.manifestRev = standbyResult.targetManifestRev;
          }

          mirror.state = "synced";
          // Yield past the launch return so 10k-entry JSON serialization never stalls editor open.
          void trackPromise(
            new Promise<void>((resolve) => {
              setTimeout(() => {
                void persistAncestorDb(mirror, caps.supportsExecBit, platform, renameOptions)
                  .catch(() => undefined)
                  .finally(resolve);
              }, 0);
            }),
          );
        }
      }

      if (!hydratedFromStandby) {
        let preflightWarmWave1Shards: number | undefined;

        if (input.proceedDespiteSafetyValve !== true) {
          const preflight = await preflightSafetyValve(mirror);

          if (!preflight.ok) {
            mirrors.delete(mirror.mirrorKey);

            return preflight;
          }

          preflightWarmWave1Shards = preflight.preflightWarmWave1Shards;
        }

        const launchTarget: Types.Mutable<LocalMirrorEditorLaunchTarget> = {};

        if (input.editor !== undefined) launchTarget.editor = input.editor;

        if (input.isCustomTerminalProfile !== undefined) {
          launchTarget.isCustomTerminalProfile = input.isCustomTerminalProfile;
        }

        if (input.isSingleFile !== undefined) launchTarget.isSingleFile = input.isSingleFile;

        if (input.isTerminal !== undefined) launchTarget.isTerminal = input.isTerminal;

        const hydrateInput: Types.Mutable<Parameters<typeof packHydrator.hydrateWorkspace>[0]> = {
          openSessionId: input.openSessionId ?? NodeCrypto.randomUUID(),
          environmentId: mirror.environmentId,
          workspaceRoot: mirror.workspaceRoot,
          localPath: mirror.localPath,
          stagingDirPath: mirror.stagingDirPath,
          ancestor: mirror.ancestor,
          target: launchTarget,
          caseSensitive: caps.caseSensitive,
          supportsExecBit: caps.supportsExecBit,
          filterOverrides: mirror.filterOverrides,
          sendFilterQueryParams: mirror.hasExplicitFilterOverrides,
          onFileBlobHydrated: (sha256, bytes) =>
            cacheAncestorBlob({
              blobsDirPath: mirror.ancestorBlobsDirPath,
              stagingDirPath: mirror.stagingDirPath,
              sha256,
              bytes,
              platform,
              renameOptions,
            }),
          onAppliedFilter: (filter) => {
            mirror.filterOverrides = normalizeLocalMirrorFilterOverrides(filter);
          },
          onSkippedLargeFileEntries: (entries) => {
            mirror.skippedLargeFileEntries.clear();

            for (const skipped of entries) {
              const canonicalRel = canonicalizeLocalMirrorPath(skipped.relativePath);

              if (!mirror.ancestor.has(canonicalRel)) {
                mirror.skippedLargeFileEntries.set(canonicalRel, {
                  ...skipped,
                  relativePath: canonicalRel,
                });
              }
            }
          },
          onTotalFiles: (totalFiles) => {
            mirror.totalFiles = totalFiles;
          },
          onWaveTiming: (wave, durationMs, meta) => {
            options.diagnostics?.recordWaveTiming(wave, durationMs, meta);
          },
          onPackComplete: (totalMs, meta) => {
            options.diagnostics?.recordPackComplete(totalMs, meta);
          },
          onSkippedSymlinks: (skipped) => {
            for (const item of skipped) {
              recordSkippedSymlink(mirror, item.relativePath, item.reason);
            }
          },
          onSymlinksReady: async (symlinks) => {
            for (const link of symlinks) {
              await applyIncomingSymlink(mirror, link.relativePath, link.target, caps);
            }
          },
          onCaseCollision: async (collision) => {
            if (collision.isDir) {
              await holdPathConflict(mirror, {
                relativePath: collision.relativePath,
                reason: "case-conflict",
                collidingPaths: [collision.collidingPath, collision.relativePath].sort(),
                remoteEntry: { kind: "dir", mtimeMs: Date.now() },
              });
            } else {
              const conflictInput: Types.Mutable<Parameters<typeof holdPathConflict>[1]> = {
                relativePath: collision.relativePath,
                reason: "case-conflict",
                collidingPaths: [collision.collidingPath, collision.relativePath].sort(),
                remoteEntry: {
                  kind: "file",
                  sha256: collision.sha256 ?? "",
                  executable: collision.executable ?? false,
                  sizeBytes: collision.bytes?.byteLength ?? 0,
                  mtimeMs: Date.now(),
                },
              };

              if (collision.bytes !== undefined) {
                conflictInput.remoteBytes = collision.bytes;
              }

              await holdPathConflict(mirror, conflictInput);
            }
          },
          onBackgroundComplete: async () => {
            mirror.hydratingBackground = false;

            if (disposed || !mirrors.has(mirror.mirrorKey)) return;
            await persistAncestorDb(mirror, caps.supportsExecBit, platform, renameOptions);
            await syncLocalDirWatchers(mirror);

            if (
              mirror.conflicts.size === 0 &&
              mirror.circuitBreaker === null &&
              mirror.state !== "disconnected"
            ) {
              mirror.state = "synced";
              scheduleStandbyWarmForMirror(mirror);
            }

            emitMirrorState();
          },
          onBackgroundError: (message) => {
            mirror.hydratingBackground = false;
            mirror.lastError = message;
            emitMirrorState();
          },
        };

        if (renameOptions !== undefined) {
          hydrateInput.renameOptions = renameOptions;
        }

        if (preflightWarmWave1Shards !== undefined) {
          hydrateInput.preflightWarmWave1Shards = preflightWarmWave1Shards;
        }

        const hydrated = await packHydrator.hydrateWorkspace(hydrateInput);

        if (!hydrated.ok) {
          mirrors.delete(mirror.mirrorKey);

          return hydrated;
        }

        hydrationSource = "pack";
        mirror.readOnly = connectionManager.isReadOnly(input.environmentId);
        launchWave = hydrated.launchWave;
        backgroundSyncing = hydrated.backgroundSyncing;
        mirror.hydratingBackground = backgroundSyncing;

        mirror.state =
          mirror.conflicts.size > 0 ? "conflict" : backgroundSyncing ? "syncing" : "synced";

        void trackPromise(
          new Promise<void>((resolve) => {
            setTimeout(() => {
              void persistAncestorDb(mirror, caps.supportsExecBit, platform, renameOptions)
                .catch(() => undefined)
                .finally(resolve);
            }, 0);
          }),
        );

        if (!backgroundSyncing && mirror.conflicts.size === 0) {
          scheduleStandbyWarmForMirror(mirror);
        }
      }
    }

    // Attach watchers, periodic idle safety-net scan scheduler, & WS watch subscription without blocking launch.
    const ensureSafetyScanScheduler = (targetMirror: ActiveWorkspaceMirror) => {
      if (targetMirror.safetyScanScheduler !== undefined || disposed) return;

      const onReconcile = async () => {
        if (
          disposed ||
          targetMirror.paused ||
          targetMirror.hydratingBackground ||
          !mirrors.has(targetMirror.mirrorKey)
        ) {
          return;
        }

        await enqueueMirrorWork(targetMirror, async () => {
          if (targetMirror.paused || !mirrors.has(targetMirror.mirrorKey)) return;
          await reconcileWithRemoteManifest(targetMirror);
        });
      };

      const initialFileCount = targetMirror.totalFiles ?? targetMirror.ancestor.size;
      const customScheduleTimer = options.scheduleSafetyScanTimer;

      if (customScheduleTimer !== undefined) {
        const customOptions: WorkspaceSafetyScanSchedulerOptions<() => void> = {
          initialFileCount,
          onReconcile,
          scheduleTimer: (callback, delayMs) => customScheduleTimer(callback, delayMs),
          clearScheduledTimer: (cancel) => {
            cancel();
          },
        };

        targetMirror.safetyScanScheduler = createWorkspaceSafetyScanScheduler(customOptions);
      } else {
        targetMirror.safetyScanScheduler = createWorkspaceSafetyScanScheduler({
          initialFileCount,
          onReconcile,
        });
      }
    };

    const finalizeOpen = (async () => {
      await syncLocalDirWatchers(mirror);
      await subscribeMirrorWatch(mirror);
      ensureSafetyScanScheduler(mirror);
      emitMirrorState();
    })().catch(() => undefined);

    if (mirror.ancestor.size <= 512) {
      await finalizeOpen;
    } else {
      trackPromise(finalizeOpen);
    }

    const status = toWorkspaceStatus(mirror);

    return {
      ok: true,
      localPath: mirror.localPath,
      syncedFiles: status.syncedFiles,
      skippedLargeFiles: status.skippedLargeFiles,
      conflictCount: status.conflicts.length,
      readOnly: mirror.readOnly,
      launchWave,
      backgroundSyncing,
      hydrationSource,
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

    const caps = await getFsCapabilities();
    const ancEntry = mirror.ancestor.get(child.normalizedRelativePath);
    const ancExec = ancEntry?.kind === "file" ? ancEntry.executable : false;

    const localLoaded = await readLocalFileSnapshot(
      child.localPath,
      caps.supportsExecBit,
      ancExec,
    ).catch(() => null);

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

    // File is not yet materialized locally (e.g. Wave 2/3 still streaming or >10 MB skipped file);
    // preempt background wave streams with a high-priority single-file fetch directly into mirror path.
    const fetched = await packHydrator.runPriorityFetch(
      mirror.environmentId,
      mirror.workspaceRoot,
      child.normalizedRelativePath,
      () =>
        fetchRemoteFile(mirror.environmentId, mirror.workspaceRoot, child.normalizedRelativePath),
    );

    if (!fetched.ok) return fetched;

    const written = await atomicWriteBytes({
      targetPath: child.localPath,
      stagingDirPath: mirror.stagingDirPath,
      bytes: fetched.bytes,
      executable: fetched.executable,
      supportsExecBit: caps.supportsExecBit,
      platform,
      renameOptions,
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
      renameOptions,
    });
    await persistAncestorDb(mirror, caps.supportsExecBit, platform, renameOptions);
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

    const caps = await getFsCapabilities();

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
      supportsExecBit: caps.supportsExecBit,
      platform,
      renameOptions,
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
      renameOptions,
    });
    await persistAncestorDb(mirror, caps.supportsExecBit, platform, renameOptions);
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
    mirror.safetyScanScheduler?.dispose();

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

  const pauseMirror = async (input: DesktopLocalMirrorPauseMirrorInput): Promise<boolean> => {
    const mirrorKey = resolveWorkspaceMirrorKey(input.environmentId, input.workspaceRoot);
    const mirror = mirrors.get(mirrorKey);

    if (mirror === undefined) return false;

    if (mirror.paused) return true;

    mirror.paused = true;
    mirror.state = "paused";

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
    }

    options.diagnostics?.record({ kind: "pause", reason: "user" });
    emitMirrorState();

    return true;
  };

  const resumeMirror = async (input: DesktopLocalMirrorResumeMirrorInput): Promise<boolean> => {
    const mirrorKey = resolveWorkspaceMirrorKey(input.environmentId, input.workspaceRoot);
    const mirror = mirrors.get(mirrorKey);

    if (mirror === undefined) return false;

    if (!mirror.paused) return true;

    mirror.paused = false;
    mirror.state = "syncing";
    options.diagnostics?.record({ kind: "resume", reason: "user" });
    emitMirrorState();

    await enqueueMirrorWork(mirror, async () => {
      await reconcileWithRemoteManifest(mirror);
      await syncLocalDirWatchers(mirror);
      await subscribeMirrorWatch(mirror);
      emitMirrorState();
    });

    return true;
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
    reconnectOptions?: {
      readonly forceRefresh?: boolean;
      readonly reason?: "sleep_wake";
    },
  ): Promise<boolean> => {
    if (disposed) return false;

    const envMirrors = [...mirrors.values()].filter((m) => m.environmentId === environmentId);

    if (envMirrors.length === 0) return true;

    closeEnvironmentWatchSocket(environmentId);

    let allOk = true;

    for (const mirror of envMirrors) {
      if (reconnectOptions?.reason === "sleep_wake" && mirror.safetyScanScheduler !== undefined) {
        await mirror.safetyScanScheduler.triggerReconcile("sleep_wake");

        if (mirror.state === "disconnected" || mirror.state === "error") {
          allOk = false;
        }
      } else {
        await enqueueMirrorWork(mirror, async () => {
          const ok = await reconcileWithRemoteManifest(mirror);

          if (!ok) {
            allOk = false;
          }
        });
      }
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
              supportsZstdDictDelta: true,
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
      await reconnectEnvironment(environmentId, { forceRefresh: true, reason: "sleep_wake" });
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

      const caps = await getFsCapabilities();
      const resolvedAction = normalizeConflictResolution(conflict.reason, input.action);
      const ancEntry = mirror.ancestor.get(rel);
      const ancExec = ancEntry?.kind === "file" ? ancEntry.executable : false;

      if (resolvedAction === "keep-local") {
        const localLoaded = await readLocalFileSnapshot(
          child.localPath,
          caps.supportsExecBit,
          ancExec,
        ).catch(() => null);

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
            supportsExecBit: caps.supportsExecBit,
            platform,
            renameOptions,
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
            renameOptions,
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

      await persistAncestorDb(mirror, caps.supportsExecBit, platform, renameOptions);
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
        const caps = await getFsCapabilities();
        const remoteFilePaths = new Set<string>();

        for (const entry of decoded.value.entries) {
          if (
            entry.kind === "file" &&
            !isExcludedLocalMirrorPath(entry.relativePath, mirror.filterOverrides)
          ) {
            remoteFilePaths.add(entry.relativePath);
          }
        }

        const scannedLocal = await scanLocalMirrorTree(
          mirror.localPath,
          mirror.ancestor,
          caps.supportsExecBit,
          mirror.filterOverrides,
          treeScanner,
          mirror.statCache,
        );

        for (const [relativePath, ancEntry] of mirror.ancestor.entries()) {
          if (ancEntry.kind !== "file") continue;

          if (scannedLocal.tree.has(relativePath) || !remoteFilePaths.has(relativePath)) continue;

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
            supportsExecBit: caps.supportsExecBit,
            platform,
            renameOptions,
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
            renameOptions,
          });
        }

        mirror.circuitBreaker = null;
        delete mirror.lastError;
        mirror.state = mirror.conflicts.size > 0 ? "conflict" : "synced";
        await persistAncestorDb(mirror, caps.supportsExecBit, platform, renameOptions);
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

  const cancelOpenWorkspace = (openSessionId: string): void => {
    packHydrator.cancel(openSessionId);
  };

  const openWorkspaceNow = (openSessionId: string): void => {
    packHydrator.openNow(openSessionId);
  };

  const flushPending = async (): Promise<void> => {
    await packHydrator.awaitBackgroundWork();
    await standbyPool.awaitPendingReplenishments();

    while (pendingWork.size > 0) {
      await Promise.all(pendingWork);
      await packHydrator.awaitBackgroundWork();
      await standbyPool.awaitPendingReplenishments();
    }
  };

  const dispose = async (): Promise<void> => {
    disposed = true;
    packHydrator.cancelAll();

    if (ownsStandbyPool) {
      await standbyPool.dispose();
    }

    for (const mirror of mirrors.values()) {
      mirror.safetyScanScheduler?.dispose();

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

    if (ownedTreeScanner !== null) {
      await ownedTreeScanner.dispose().catch(() => undefined);
    }

    if (ownedWatcher !== null) {
      await ownedWatcher.dispose().catch(() => undefined);
    }
  };

  return {
    openWorkspace,
    cancelOpenWorkspace,
    openWorkspaceNow,
    resolveFileInActiveMirror,
    downloadSkippedFile,
    stopMirror,
    pauseMirror,
    resumeMirror,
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
    authedFetch,
    hasActiveMirror,
    findCleanSiblingForProject,
    flushPending,
    dispose,
  };
}
