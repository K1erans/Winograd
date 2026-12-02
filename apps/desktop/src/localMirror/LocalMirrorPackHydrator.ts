// @effect-diagnostics globalTimers:off globalDate:off nodeBuiltinImport:off -- Runs inside the Electron UtilityProcess sync engine for 4-stream H2/H3 pack hydration.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import {
  LOCAL_MIRROR_DEFAULT_WAVE1_SHARDS,
  LOCAL_MIRROR_PACK_ROUTE,
  LocalMirrorPackMetaSchema,
  type DesktopLocalMirrorOpenProgress,
  type EnvironmentId,
  type LocalMirrorFilterOverrides,
  type LocalMirrorPackMeta,
  type LocalMirrorPackSymlinkEntry,
  type LocalMirrorPackWaveQuery,
  type LocalMirrorSkippedLargeFile,
  type LocalMirrorSkippedSymlink,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  isExcludedLocalMirrorDirectory,
  isExcludedLocalMirrorPath,
  normalizeLocalMirrorFilterOverrides,
} from "@t3tools/shared/localMirrorFilter";
import {
  findCaseCollidingSibling,
  modeForExecutableBit,
  renameWithRetry,
  type RenameWithRetryOptions,
} from "@t3tools/shared/localMirrorFsTranslation";
import {
  classifyLocalMirrorEditorProfile,
  estimateWave1EtaMs,
  evaluateLocalMirrorLaunchGate,
  type LocalMirrorEditorLaunchTarget,
  type LocalMirrorWave1EtaInput,
} from "@t3tools/shared/localMirrorLaunchGate";
import {
  createStreamingPackDecoder,
  dedupeLeafDirectories,
  LOCAL_MIRROR_PACK_FRAME_KIND,
  type LocalMirrorPackDedupRecord,
} from "@t3tools/shared/localMirrorPack";
import type { LocalMirrorEntrySnapshot } from "@t3tools/shared/localMirrorReconcile";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type * as Types from "effect/Types";

import { resolveWorkspaceMirrorChildPath } from "./LocalMirrorCacheLayout.ts";

const DEFAULT_MAX_CONCURRENT_STREAMS_PER_ENV = 4;
const DIR_CREATE_CONCURRENCY = 32;
const FILE_WRITE_CONCURRENCY = 24;
const LSTAT_CONCURRENCY = 32;

const decodePackMeta = Schema.decodeUnknownOption(Schema.fromJsonString(LocalMirrorPackMetaSchema));

const decodeDeleteList = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);

const textDecoder = new TextDecoder();

export interface HydratorFetchInput {
  readonly environmentId: EnvironmentId;
  readonly method: "GET";
  readonly path: string;
  readonly signal?: AbortSignal;
}

export interface LocalMirrorPackHydratorOptions {
  readonly authedFetch: (input: HydratorFetchInput) => Promise<Response | null>;
  readonly maxConcurrentStreamsPerEnv?: number;
  readonly onOpenProgress?: (progress: DesktopLocalMirrorOpenProgress) => void;
  readonly platform?: NodeJS.Platform;
  readonly nowMs?: () => number;
  readonly encoding?: "zstd" | "gzip";
  readonly wave1Shards?: number;
}

export interface HydrateCaseCollision {
  readonly relativePath: string;
  readonly collidingPath: string;
  readonly isDir: boolean;
  readonly bytes?: Uint8Array;
  readonly sha256?: string;
  readonly executable?: boolean;
}

export interface HydrateWorkspaceInput {
  readonly openSessionId: string;
  readonly environmentId: EnvironmentId;
  readonly workspaceRoot: string;
  readonly localPath: string;
  readonly stagingDirPath: string;
  readonly ancestor: Map<string, LocalMirrorEntrySnapshot>;
  readonly target?: LocalMirrorEditorLaunchTarget;
  readonly caseSensitive?: boolean;
  readonly supportsExecBit?: boolean;
  readonly renameOptions?: RenameWithRetryOptions;
  readonly filterOverrides?: LocalMirrorFilterOverrides;
  readonly sendFilterQueryParams?: boolean;
  readonly onFileBlobHydrated?: (sha256: string, bytes: Uint8Array) => void | Promise<void>;
  readonly onAppliedFilter?: (filter: LocalMirrorFilterOverrides) => void;
  readonly onSkippedLargeFiles?: (count: number) => void;
  readonly onSkippedLargeFileEntries?: (entries: readonly LocalMirrorSkippedLargeFile[]) => void;
  readonly onTotalFiles?: (totalFiles: number) => void;
  readonly onWaveTiming?: (
    wave: 0 | 1 | 2 | 3,
    durationMs: number,
    meta?: { readonly fileCount?: number; readonly bytesTransferred?: number },
  ) => void;
  readonly onPackComplete?: (
    totalMs: number,
    meta?: { readonly fileCount?: number; readonly skippedLargeFiles?: number },
  ) => void;
  readonly onSkippedSymlinks?: (skipped: readonly LocalMirrorSkippedSymlink[]) => void;
  readonly onSymlinksReady?: (
    symlinks: readonly LocalMirrorPackSymlinkEntry[],
  ) => void | Promise<void>;
  readonly onCaseCollision?: (collision: HydrateCaseCollision) => void | Promise<void>;
  readonly onBackgroundComplete?: () => void | Promise<void>;
  readonly onBackgroundError?: (message: string) => void;
  readonly stopAfterWave1?: boolean;
  readonly preflightWarmWave1Shards?: number;
  readonly signal?: AbortSignal;
  readonly emitProgress?: boolean;
}

export type HydrateWorkspaceResult =
  | {
      readonly ok: true;
      readonly launchWave: 0 | 1;
      readonly backgroundSyncing: boolean;
      readonly skippedLargeFiles: number;
    }
  | {
      readonly ok: false;
      readonly code:
        | "no-access"
        | "not-found"
        | "blocked"
        | "unauthorized"
        | "cancelled"
        | "sync-failed";
      readonly message: string;
    };

function errnoCode(error: NodeJS.ErrnoException | Error | null): string | undefined {
  return Predicate.isObject(error) && "code" in error && Predicate.isString(error.code)
    ? error.code
    : undefined;
}

function isAbortError(error: Error | DOMException | null): boolean {
  return (
    (error instanceof Error && error.name === "AbortError") ||
    (Predicate.isObject(error) && "name" in error && error.name === "AbortError")
  );
}

async function runWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let cursor = 0;
  const workerCount = Math.min(concurrency, items.length);

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < items.length) {
        const index = cursor;
        cursor += 1;
        await fn(items[index]!);
      }
    }),
  );
}

async function copyDuplicateCoW(
  sourceAbs: string,
  destAbs: string,
  executable: boolean,
  supportsExecBit: boolean,
): Promise<void> {
  await NodeFSP.mkdir(NodePath.dirname(destAbs), { recursive: true, mode: 0o700 });

  try {
    await NodeFSP.copyFile(sourceAbs, destAbs, NodeFS.constants.COPYFILE_FICLONE);
  } catch (error) {
    const code = error instanceof Error ? errnoCode(error) : undefined;

    if (code === "ENOSYS" || code === "ENOTSUP" || code === "EXDEV" || code === "EINVAL") {
      await NodeFSP.copyFile(sourceAbs, destAbs);
    } else {
      throw error;
    }
  }

  if (executable && supportsExecBit) {
    await NodeFSP.chmod(destAbs, modeForExecutableBit(true));
  }
}

async function atomicWriteFile(input: {
  readonly targetPath: string;
  readonly stagingDirPath: string;
  readonly bytes: Uint8Array;
  readonly executable: boolean;
  readonly supportsExecBit: boolean;
  readonly retryOptions: RenameWithRetryOptions;
}): Promise<{ readonly mtimeMs: number }> {
  await NodeFSP.mkdir(NodePath.dirname(input.targetPath), { recursive: true, mode: 0o700 });
  await NodeFSP.mkdir(input.stagingDirPath, { recursive: true, mode: 0o700 });

  const stagePath = NodePath.join(input.stagingDirPath, `.wino-stage-${NodeCrypto.randomUUID()}`);

  try {
    await NodeFSP.writeFile(stagePath, input.bytes, { mode: 0o600 });

    if (input.supportsExecBit) {
      await NodeFSP.chmod(stagePath, modeForExecutableBit(input.executable));
    }

    try {
      await renameWithRetry(stagePath, input.targetPath, input.retryOptions);
    } catch (error) {
      if (!(error instanceof Error) || errnoCode(error) !== "EXDEV") throw error;

      const sameDirStage = NodePath.join(
        NodePath.dirname(input.targetPath),
        `.wino-stage-${NodeCrypto.randomUUID()}`,
      );

      try {
        await NodeFSP.writeFile(sameDirStage, input.bytes, { mode: 0o600 });

        if (input.supportsExecBit) {
          await NodeFSP.chmod(sameDirStage, modeForExecutableBit(input.executable));
        }

        await renameWithRetry(sameDirStage, input.targetPath, input.retryOptions);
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

interface PackQueryPathInput {
  readonly workspaceRoot: string;
  readonly encoding: "zstd" | "gzip";
  readonly wave: LocalMirrorPackWaveQuery;
  readonly shard?: number;
  readonly shards?: number;
  readonly includeWave0?: boolean;
  readonly filterOverrides?: LocalMirrorFilterOverrides;
}

function buildPackQueryPath(input: PackQueryPathInput): string {
  const params = new URLSearchParams({
    workspaceRoot: input.workspaceRoot,
    encoding: input.encoding,
    wave: input.wave,
  });

  if (input.shard !== undefined) {
    params.set("shard", String(input.shard));
  }

  if (input.shards !== undefined) {
    params.set("shards", String(input.shards));
  }

  if (input.includeWave0 === true) {
    params.set("includeWave0", "1");
  }

  if (input.filterOverrides !== undefined) {
    for (const glob of input.filterOverrides.includeGlobs) {
      params.append("includeGlob", glob);
    }

    for (const glob of input.filterOverrides.excludeGlobs) {
      params.append("excludeGlob", glob);
    }
  }

  return `${LOCAL_MIRROR_PACK_ROUTE}?${params.toString()}`;
}

interface LimiterWaiter {
  readonly priority: "high" | "normal";
  readonly resolve: () => void;
}

class EnvironmentStreamLimiter {
  private readonly maxPerEnv: number;
  private readonly active = new Map<EnvironmentId, number>();
  private readonly queues = new Map<EnvironmentId, LimiterWaiter[]>();

  constructor(maxPerEnv: number) {
    this.maxPerEnv = Math.max(1, maxPerEnv);
  }

  async acquire(environmentId: EnvironmentId, priority: "high" | "normal"): Promise<() => void> {
    const current = this.active.get(environmentId) ?? 0;

    if (current < this.maxPerEnv) {
      this.active.set(environmentId, current + 1);

      return () => this.release(environmentId);
    }

    await new Promise<void>((resolve) => {
      let queue = this.queues.get(environmentId);

      if (!queue) {
        queue = [];
        this.queues.set(environmentId, queue);
      }

      const waiter: LimiterWaiter = { priority, resolve };

      if (priority === "high") {
        // Insert behind existing high-priority waiters but strictly ahead of normal background streams.
        const firstNormalIndex = queue.findIndex((item) => item.priority === "normal");

        if (firstNormalIndex === -1) {
          queue.push(waiter);
        } else {
          queue.splice(firstNormalIndex, 0, waiter);
        }
      } else {
        queue.push(waiter);
      }
    });

    return () => this.release(environmentId);
  }

  private release(environmentId: EnvironmentId): void {
    const queue = this.queues.get(environmentId);
    const next = queue?.shift();

    if (next !== undefined) {
      next.resolve();

      return;
    }

    const current = this.active.get(environmentId) ?? 1;

    if (current <= 1) {
      this.active.delete(environmentId);
      this.queues.delete(environmentId);
    } else {
      this.active.set(environmentId, current - 1);
    }
  }
}

interface ActiveOpenSession {
  readonly openSessionId: string;
  readonly environmentId: EnvironmentId;
  readonly workspaceRoot: string;
  readonly abortController: AbortController;
  readonly preemptedPaths: Set<string>;
  openNowRequested: boolean;
  cancelled: boolean;
  readonly onControlUpdate: () => void;
}

export function createLocalMirrorPackHydrator(options: LocalMirrorPackHydratorOptions) {
  const platform = options.platform ?? HostProcess.Platform.defaultValue();
  const nowMs = options.nowMs ?? (() => Date.now());
  const encoding = options.encoding ?? "zstd";
  const defaultWave1Shards = options.wave1Shards ?? LOCAL_MIRROR_DEFAULT_WAVE1_SHARDS;

  const maxConcurrentStreams =
    options.maxConcurrentStreamsPerEnv ?? DEFAULT_MAX_CONCURRENT_STREAMS_PER_ENV;

  const limiter = new EnvironmentStreamLimiter(maxConcurrentStreams);

  const activeSessions = new Map<string, ActiveOpenSession>();
  const activeSessionsByWorkspace = new Map<string, ActiveOpenSession>();
  const backgroundTasks = new Set<Promise<void>>();

  const workspaceKey = (environmentId: EnvironmentId, workspaceRoot: string) =>
    `${environmentId}\0${workspaceRoot}`;

  const trackBackground = (promise: Promise<void>) => {
    backgroundTasks.add(promise);
    void promise.finally(() => {
      backgroundTasks.delete(promise);
    });

    return promise;
  };

  const mapHttpError = (
    response: Response | null,
    cancelled: boolean,
  ): Extract<HydrateWorkspaceResult, { readonly ok: false }> => {
    if (cancelled) {
      return {
        ok: false,
        code: "cancelled",
        message: "Workspace open was cancelled.",
      };
    }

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

    return {
      ok: false,
      code: "sync-failed",
      message: `Remote pack transfer failed (HTTP ${response.status}).`,
    };
  };

  const hydrateWorkspace = async (
    input: HydrateWorkspaceInput,
  ): Promise<HydrateWorkspaceResult> => {
    if (input.signal?.aborted) {
      return mapHttpError(null, true);
    }

    const target: LocalMirrorEditorLaunchTarget = input.target ?? {};
    const caseSensitive = input.caseSensitive ?? true;
    const supportsExecBit = input.supportsExecBit ?? platform !== "win32";
    const retryOptions: RenameWithRetryOptions = { ...input.renameOptions, platform };
    const editorClass = classifyLocalMirrorEditorProfile(target);
    const abortController = new AbortController();
    const preemptedPaths = new Set<string>();
    const coldWrittenPaths = new Set<string>();
    let pendingSymlinks: readonly LocalMirrorPackSymlinkEntry[] = [];

    let effectiveFilter: LocalMirrorFilterOverrides | undefined =
      input.filterOverrides !== undefined
        ? normalizeLocalMirrorFilterOverrides(input.filterOverrides)
        : undefined;

    const wsKey = workspaceKey(input.environmentId, input.workspaceRoot);

    await NodeFSP.mkdir(input.stagingDirPath, { recursive: true, mode: 0o700 });

    const stageDir = NodePath.join(input.stagingDirPath, `.stage-${NodeCrypto.randomUUID()}`);
    await NodeFSP.mkdir(stageDir, { recursive: true, mode: 0o700 });

    if (platform !== "win32") {
      await NodeFSP.chmod(stageDir, 0o700);
    }

    let rootPhase: "staging" | "renaming" | "live" = "staging";
    let activeStageWrites = 0;
    let resolveStageDrained: (() => void) | null = null;
    let resolveRenameComplete!: () => void;

    const renameCompletePromise = new Promise<void>((resolve) => {
      resolveRenameComplete = resolve;
    });

    let packMeta: LocalMirrorPackMeta | null = null;
    let skippedLargeFiles = 0;
    let totalFiles = 0;
    let completedFiles = 0;
    let wave0Complete = false;
    let wave1Complete = false;
    let sawLegacyCombinedWave1 = false;
    let wave0BytesReceived = 0;
    let wave0StartMs = nowMs();
    let wave0ObservedBytesPerSec: number | undefined;
    let wave1TotalBytes = 0;
    let wave1BytesReceived = 0;
    let wave1StartMs = 0;

    let launchGateResolved = false;
    let resolveLaunchGate!: (outcome: "launch-0" | "launch-1" | "cancelled") => void;

    const launchGatePromise = new Promise<"launch-0" | "launch-1" | "cancelled">((resolve) => {
      resolveLaunchGate = resolve;
    });

    const emitProgress = (
      phase: DesktopLocalMirrorOpenProgress["phase"],
      etaMs: number | null,
      decision?: ReturnType<typeof evaluateLocalMirrorLaunchGate>,
    ) => {
      if (options.onOpenProgress === undefined || input.emitProgress === false) return;

      options.onOpenProgress({
        openSessionId: input.openSessionId,
        environmentId: input.environmentId,
        workspaceRoot: input.workspaceRoot,
        phase,
        wave0Complete,
        wave1Complete,
        completedFiles,
        totalFiles,
        wave1BytesReceived,
        wave1TotalBytes,
        etaMs,
        editorClass,
        isSlowWan: decision?.isSlowWan ?? false,
        showProgressUi: decision?.showProgressUi ?? false,
        canOpenNow: decision?.canOpenNow ?? false,
      });
    };

    const currentEtaMs = (): number | null => {
      if (wave1Complete) return 0;

      const elapsedMs = wave1StartMs > 0 ? Math.max(0, nowMs() - wave1StartMs) : 0;

      const etaInput: Types.Mutable<LocalMirrorWave1EtaInput> = {
        wave1TotalBytes,
        wave1ReceivedBytes: wave1BytesReceived,
        elapsedMs,
      };

      if (wave0ObservedBytesPerSec !== undefined) {
        etaInput.observedBytesPerSec = wave0ObservedBytesPerSec;
      }

      return estimateWave1EtaMs(etaInput);
    };

    const evaluateAndMaybeReleaseGate = () => {
      if (launchGateResolved) return;

      if (session.cancelled) {
        launchGateResolved = true;
        resolveLaunchGate("cancelled");

        return;
      }

      const etaMs = currentEtaMs();

      const decision = evaluateLocalMirrorLaunchGate({
        target,
        wave0Complete,
        wave1Complete,
        wave1EtaMs: etaMs,
        openNowOverride: session.openNowRequested,
      });

      if (decision.action === "launch") {
        launchGateResolved = true;
        emitProgress("launching", etaMs, decision);
        resolveLaunchGate(decision.launchWave === 0 ? "launch-0" : "launch-1");

        return;
      }

      emitProgress(wave0Complete ? "wave1" : "wave0", etaMs, decision);
    };

    const session: ActiveOpenSession = {
      openSessionId: input.openSessionId,
      environmentId: input.environmentId,
      workspaceRoot: input.workspaceRoot,
      abortController,
      preemptedPaths,
      openNowRequested: false,
      cancelled: false,
      onControlUpdate: () => {
        evaluateAndMaybeReleaseGate();
      },
    };

    activeSessions.set(input.openSessionId, session);
    activeSessionsByWorkspace.set(wsKey, session);

    const onExternalAbort = () => {
      cancel(input.openSessionId);
    };

    input.signal?.addEventListener("abort", onExternalAbort, { once: true });

    const detachExternalSignal = () => {
      input.signal?.removeEventListener("abort", onExternalAbort);
    };

    const promoteStageToLive = async () => {
      if (rootPhase === "live") return;

      if (rootPhase === "renaming") {
        await renameCompletePromise;

        return;
      }

      rootPhase = "renaming";

      if (activeStageWrites > 0) {
        await new Promise<void>((resolve) => {
          resolveStageDrained = resolve;
        });
      }

      await NodeFSP.mkdir(NodePath.dirname(input.localPath), { recursive: true, mode: 0o700 });

      const existingStat = await NodeFSP.lstat(input.localPath).catch(() => null);

      if (existingStat !== null) {
        const trashPath = NodePath.join(input.stagingDirPath, `.trash-${NodeCrypto.randomUUID()}`);

        await renameWithRetry(input.localPath, trashPath, retryOptions).catch(async () => {
          await NodeFSP.rm(input.localPath, { recursive: true, force: true });
        });
        void NodeFSP.rm(trashPath, { recursive: true, force: true }).catch(() => undefined);
      }

      await renameWithRetry(stageDir, input.localPath, retryOptions);

      if (platform !== "win32") {
        await NodeFSP.chmod(input.localPath, 0o700).catch(() => undefined);
      }

      rootPhase = "live";
      resolveRenameComplete();
    };

    const applyPendingSymlinks = async () => {
      if (pendingSymlinks.length === 0) return;

      const links = pendingSymlinks;
      pendingSymlinks = [];
      await input.onSymlinksReady?.(links);
    };

    const ensureDirs = async (dirs: readonly string[]) => {
      const targetRoot = rootPhase === "staging" ? stageDir : input.localPath;
      const acceptedDirs: string[] = [];

      for (const dirRel of dirs) {
        if (isExcludedLocalMirrorDirectory(dirRel, effectiveFilter)) continue;

        const child = resolveWorkspaceMirrorChildPath(input.localPath, dirRel);

        if (!child.ok) continue;

        if (!caseSensitive) {
          const colliding = findCaseCollidingSibling(
            child.normalizedRelativePath,
            input.ancestor.keys(),
          );

          if (colliding !== null) {
            await input.onCaseCollision?.({
              relativePath: child.normalizedRelativePath,
              collidingPath: colliding,
              isDir: true,
            });
            continue;
          }
        }

        acceptedDirs.push(child.normalizedRelativePath);

        if (!input.ancestor.has(child.normalizedRelativePath)) {
          input.ancestor.set(child.normalizedRelativePath, { kind: "dir", mtimeMs: 0 });
        }
      }

      const leaves = dedupeLeafDirectories(acceptedDirs);

      if (rootPhase === "staging") {
        for (const dirRel of leaves) {
          const child = resolveWorkspaceMirrorChildPath(targetRoot, dirRel);

          if (!child.ok) continue;

          NodeFS.mkdirSync(child.localPath, { recursive: true, mode: 0o700 });

          let cursor = child.localPath;

          while (cursor.length >= targetRoot.length && !createdStageDirs.has(cursor)) {
            createdStageDirs.add(cursor);
            const parent = NodePath.dirname(cursor);

            if (parent === cursor) break;
            cursor = parent;
          }
        }
      } else {
        await runWithConcurrency(leaves, DIR_CREATE_CONCURRENCY, async (dirRel) => {
          const child = resolveWorkspaceMirrorChildPath(targetRoot, dirRel);

          if (!child.ok) return;

          await NodeFSP.mkdir(child.localPath, { recursive: true, mode: 0o700 });
        });
      }
    };

    const createdStageDirs = new Set<string>([stageDir]);

    const pendingBlobCacheTasks: Array<{ readonly sha256: string; readonly bytes: Uint8Array }> =
      [];

    const MAX_PRECACHE_HYDRATED_BLOBS = 256;
    const SYNC_STAGE_WRITE_MAX_BYTES = 64 * 1024;
    let syncWritesSinceYield = 0;

    const writeRecord = async (kind: number, record: LocalMirrorPackDedupRecord) => {
      if (session.cancelled) return;

      const validPaths: string[] = [];

      for (const rel of record.paths) {
        if (isExcludedLocalMirrorPath(rel, effectiveFilter)) continue;

        const validated = resolveWorkspaceMirrorChildPath(input.localPath, rel);

        if (!validated.ok) continue;

        // Skip overwriting if priority single-file preemption already materialized this path
        // during background Wave 2/3 streaming.
        if (
          (kind === LOCAL_MIRROR_PACK_FRAME_KIND.WAVE2 ||
            kind === LOCAL_MIRROR_PACK_FRAME_KIND.WAVE3) &&
          preemptedPaths.has(validated.normalizedRelativePath)
        ) {
          continue;
        }

        if (!caseSensitive) {
          const colliding =
            findCaseCollidingSibling(validated.normalizedRelativePath, input.ancestor.keys()) ??
            findCaseCollidingSibling(validated.normalizedRelativePath, validPaths);

          if (colliding !== null) {
            await input.onCaseCollision?.({
              relativePath: validated.normalizedRelativePath,
              collidingPath: colliding,
              isDir: false,
              bytes: record.bytes,
              sha256: record.sha256,
              executable: record.executable,
            });
            continue;
          }
        }

        validPaths.push(validated.normalizedRelativePath);
      }

      if (validPaths.length === 0) return;

      if (rootPhase === "renaming") {
        await renameCompletePromise;
      }

      if (rootPhase === "staging") {
        activeStageWrites += 1;

        try {
          const [firstRel, ...dupRels] = validPaths;
          const firstAbsPath = NodePath.join(stageDir, ...firstRel!.split("/"));
          const parentDir = NodePath.dirname(firstAbsPath);
          const fileMode = modeForExecutableBit(record.executable);

          // Small staging writes use synchronous kernel page-cache writes in short batches (yielding
          // every 128 files) to avoid 18k+ libuv threadpool hops during cold 10k-file Wave 1 opens.
          if (record.bytes.byteLength <= SYNC_STAGE_WRITE_MAX_BYTES && dupRels.length === 0) {
            if (!createdStageDirs.has(parentDir)) {
              NodeFS.mkdirSync(parentDir, { recursive: true, mode: 0o700 });
              createdStageDirs.add(parentDir);
            }

            NodeFS.writeFileSync(firstAbsPath, record.bytes, { mode: fileMode });

            if (record.executable && supportsExecBit) {
              NodeFS.chmodSync(firstAbsPath, modeForExecutableBit(true));
            }

            syncWritesSinceYield += 1;

            if (syncWritesSinceYield >= 128) {
              syncWritesSinceYield = 0;
              await new Promise<void>((resolve) => setImmediate(resolve));
            }
          } else {
            if (!createdStageDirs.has(parentDir)) {
              await NodeFSP.mkdir(parentDir, {
                recursive: true,
                mode: 0o700,
              });
              createdStageDirs.add(parentDir);
            }

            await NodeFSP.writeFile(firstAbsPath, record.bytes, { mode: fileMode });

            if (record.executable && supportsExecBit) {
              await NodeFSP.chmod(firstAbsPath, modeForExecutableBit(true));
            }
          }

          coldWrittenPaths.add(firstRel!);
          input.ancestor.set(firstRel!, {
            kind: "file",
            sha256: record.sha256,
            executable: record.executable,
            sizeBytes: record.bytes.byteLength,
            mtimeMs: 0,
          });

          // Defer bounded ancestor blob precaching off the Wave 0+1 launch critical path.
          if (
            input.onFileBlobHydrated !== undefined &&
            totalFiles <= MAX_PRECACHE_HYDRATED_BLOBS &&
            pendingBlobCacheTasks.length < MAX_PRECACHE_HYDRATED_BLOBS
          ) {
            pendingBlobCacheTasks.push({ sha256: record.sha256, bytes: record.bytes });
          }

          completedFiles += 1;

          for (const dupRel of dupRels) {
            const dupAbsPath = NodePath.join(stageDir, ...dupRel.split("/"));

            await copyDuplicateCoW(firstAbsPath, dupAbsPath, record.executable, supportsExecBit);
            coldWrittenPaths.add(dupRel);
            input.ancestor.set(dupRel, {
              kind: "file",
              sha256: record.sha256,
              executable: record.executable,
              sizeBytes: record.bytes.byteLength,
              mtimeMs: 0,
            });
            completedFiles += 1;
          }
        } finally {
          activeStageWrites -= 1;

          if (activeStageWrites === 0 && resolveStageDrained !== null) {
            const wake = resolveStageDrained;
            resolveStageDrained = null;
            wake();
          }
        }

        return;
      }

      // Live mirror (post-atomic-rename): always atomic-write so open editors never observe partial files.
      let cachedBlob = false;

      for (const rel of validPaths) {
        if (session.cancelled) return;
        const child = resolveWorkspaceMirrorChildPath(input.localPath, rel);

        if (!child.ok) continue;

        const written = await atomicWriteFile({
          targetPath: child.localPath,
          stagingDirPath: input.stagingDirPath,
          bytes: record.bytes,
          executable: record.executable,
          supportsExecBit,
          retryOptions,
        });

        input.ancestor.set(rel, {
          kind: "file",
          sha256: record.sha256,
          executable: record.executable,
          sizeBytes: record.bytes.byteLength,
          mtimeMs: written.mtimeMs,
        });

        if (!cachedBlob && totalFiles <= MAX_PRECACHE_HYDRATED_BLOBS) {
          cachedBlob = true;
          await input.onFileBlobHydrated?.(record.sha256, record.bytes);
        }

        completedFiles += 1;
      }
    };

    const applyOverlayDeletes = async (paths: readonly string[]) => {
      if (rootPhase === "renaming") {
        await renameCompletePromise;
      }

      const targetRoot = rootPhase === "staging" ? stageDir : input.localPath;

      for (const rel of paths) {
        const child = resolveWorkspaceMirrorChildPath(targetRoot, rel);

        if (!child.ok) continue;

        await NodeFSP.unlink(child.localPath).catch(() => undefined);
        input.ancestor.delete(child.normalizedRelativePath);
        coldWrittenPaths.delete(child.normalizedRelativePath);
      }
    };

    const streamSinglePackRequest = async (req: {
      readonly wave: LocalMirrorPackWaveQuery;
      readonly shard?: number;
      readonly shards?: number;
      readonly includeWave0?: boolean;
      readonly priority: "high" | "normal";
      readonly onBytes?: (byteLength: number) => void;
    }): Promise<
      { readonly ok: true } | Extract<HydrateWorkspaceResult, { readonly ok: false }>
    > => {
      const release = await limiter.acquire(input.environmentId, req.priority);

      try {
        if (session.cancelled) {
          return mapHttpError(null, true);
        }

        const queryInput: Types.Mutable<PackQueryPathInput> = {
          workspaceRoot: input.workspaceRoot,
          encoding,
          wave: req.wave,
        };

        if (req.shard !== undefined) queryInput.shard = req.shard;

        if (req.shards !== undefined) queryInput.shards = req.shards;

        if (req.includeWave0 === true) queryInput.includeWave0 = true;

        if (input.sendFilterQueryParams === true && effectiveFilter !== undefined) {
          queryInput.filterOverrides = effectiveFilter;
        }

        let response: Response | null;

        try {
          response = await options.authedFetch({
            environmentId: input.environmentId,
            method: "GET",
            path: buildPackQueryPath(queryInput),
            signal: abortController.signal,
          });
        } catch (error) {
          if (session.cancelled || (error instanceof Error && isAbortError(error))) {
            return mapHttpError(null, true);
          }

          return {
            ok: false,
            code: "sync-failed",
            message: error instanceof Error ? error.message : "Failed to fetch Local Mirror pack.",
          };
        }

        if (response === null || !response.ok) {
          return mapHttpError(response, session.cancelled);
        }

        let inFlightCount = 0;
        let firstWriteError: Error | null = null;
        let slotWaiter: (() => void) | null = null;
        let drainWaiter: (() => void) | null = null;

        const waitForAllWrites = (): Promise<void> =>
          inFlightCount === 0
            ? Promise.resolve()
            : new Promise<void>((resolve) => {
                drainWaiter = resolve;
              });

        const scheduleRecordWrite = async (kind: number, record: LocalMirrorPackDedupRecord) => {
          if (firstWriteError !== null) return;

          // Zero-Promise fast path for single-path small files during staging (Wave 0+1 launch path).
          if (
            rootPhase === "staging" &&
            caseSensitive &&
            record.paths.length === 1 &&
            record.bytes.byteLength <= SYNC_STAGE_WRITE_MAX_BYTES &&
            !session.cancelled
          ) {
            const rel = record.paths[0]!;

            if (!isExcludedLocalMirrorPath(rel, effectiveFilter)) {
              const validated = resolveWorkspaceMirrorChildPath(stageDir, rel);

              if (
                validated.ok &&
                !(
                  (kind === LOCAL_MIRROR_PACK_FRAME_KIND.WAVE2 ||
                    kind === LOCAL_MIRROR_PACK_FRAME_KIND.WAVE3) &&
                  preemptedPaths.has(validated.normalizedRelativePath)
                )
              ) {
                const parentDir = NodePath.dirname(validated.localPath);

                if (!createdStageDirs.has(parentDir)) {
                  NodeFS.mkdirSync(parentDir, { recursive: true, mode: 0o700 });
                  createdStageDirs.add(parentDir);
                }

                const fileMode = modeForExecutableBit(record.executable);
                NodeFS.writeFileSync(validated.localPath, record.bytes, { mode: fileMode });

                if (record.executable && supportsExecBit) {
                  NodeFS.chmodSync(validated.localPath, modeForExecutableBit(true));
                }

                coldWrittenPaths.add(validated.normalizedRelativePath);
                input.ancestor.set(validated.normalizedRelativePath, {
                  kind: "file",
                  sha256: record.sha256,
                  executable: record.executable,
                  sizeBytes: record.bytes.byteLength,
                  mtimeMs: 0,
                });

                if (
                  input.onFileBlobHydrated !== undefined &&
                  totalFiles <= MAX_PRECACHE_HYDRATED_BLOBS &&
                  pendingBlobCacheTasks.length < MAX_PRECACHE_HYDRATED_BLOBS
                ) {
                  pendingBlobCacheTasks.push({ sha256: record.sha256, bytes: record.bytes });
                }

                completedFiles += 1;
                syncWritesSinceYield += 1;

                if (syncWritesSinceYield >= 256) {
                  syncWritesSinceYield = 0;
                  await new Promise<void>((resolve) => setImmediate(resolve));
                }
              }
            }

            return;
          }

          if (inFlightCount >= FILE_WRITE_CONCURRENCY) {
            await new Promise<void>((resolve) => {
              slotWaiter = resolve;
            });
          }

          if (firstWriteError !== null) return;

          inFlightCount += 1;

          void writeRecord(kind, record)
            .catch((error) => {
              if (firstWriteError === null) {
                firstWriteError = error instanceof Error ? error : new Error(String(error));
              }
            })
            .finally(() => {
              inFlightCount -= 1;

              if (slotWaiter !== null && inFlightCount < FILE_WRITE_CONCURRENCY) {
                const wake = slotWaiter;
                slotWaiter = null;
                wake();
              }

              if (inFlightCount === 0 && drainWaiter !== null) {
                const wake = drainWaiter;
                drainWaiter = null;
                wake();
              }
            });
        };

        const streamingDecoder = createStreamingPackDecoder({
          onControlFrame: async (kind, payload) => {
            if (kind === LOCAL_MIRROR_PACK_FRAME_KIND.META) {
              const parsed = decodePackMeta(textDecoder.decode(payload));

              if (Option.isSome(parsed)) {
                packMeta = parsed.value;

                if (parsed.value.appliedFilter !== undefined) {
                  effectiveFilter = normalizeLocalMirrorFilterOverrides(parsed.value.appliedFilter);
                  input.onAppliedFilter?.(effectiveFilter);
                }

                skippedLargeFiles = parsed.value.skippedLargeFiles.length;
                totalFiles = parsed.value.totalFiles;
                wave1TotalBytes = parsed.value.wave1WireBytes ?? 0;
                input.onSkippedLargeFiles?.(skippedLargeFiles);
                input.onSkippedLargeFileEntries?.(parsed.value.skippedLargeFiles);
                input.onTotalFiles?.(totalFiles);

                if (parsed.value.skippedSymlinks !== undefined) {
                  input.onSkippedSymlinks?.(parsed.value.skippedSymlinks);
                }

                if (parsed.value.symlinks !== undefined) {
                  pendingSymlinks = parsed.value.symlinks;
                }

                const initialDirs =
                  parsed.value.prodLeafDirs && parsed.value.prodLeafDirs.length > 0
                    ? [...parsed.value.prodLeafDirs, ...parsed.value.dirs]
                    : parsed.value.dirs;

                await ensureDirs(initialDirs);
              }
            } else if (kind === LOCAL_MIRROR_PACK_FRAME_KIND.OVERLAY_DELETES) {
              const parsedDeletes = decodeDeleteList(textDecoder.decode(payload));

              if (Option.isSome(parsedDeletes)) {
                await waitForAllWrites();
                await applyOverlayDeletes(parsedDeletes.value);
              }
            }
          },
          onRecord: async (kind, record) => {
            if (req.wave === "0" && kind === LOCAL_MIRROR_PACK_FRAME_KIND.WAVE1) {
              sawLegacyCombinedWave1 = true;
            }

            await scheduleRecordWrite(kind, record);
          },
        });

        try {
          if (response.body) {
            const reader = response.body.getReader();

            while (true) {
              if (session.cancelled) {
                await reader.cancel().catch(() => undefined);
                await waitForAllWrites();

                return mapHttpError(null, true);
              }

              const { done, value } = await reader.read();

              if (done) break;

              if (value) {
                req.onBytes?.(value.byteLength);
                await streamingDecoder.push(value);
              }
            }
          } else {
            const allBytes = new Uint8Array(await response.arrayBuffer());
            req.onBytes?.(allBytes.byteLength);
            await streamingDecoder.push(allBytes);
          }

          await streamingDecoder.finish();
          await waitForAllWrites();

          if (firstWriteError !== null) {
            throw firstWriteError;
          }

          return { ok: true };
        } catch (error) {
          if (session.cancelled || (error instanceof Error && isAbortError(error))) {
            return mapHttpError(null, true);
          }

          return {
            ok: false,
            code: "sync-failed",
            message:
              error instanceof Error ? error.message : "Failed to decode Local Mirror pack stream.",
          };
        }
      } finally {
        release();
      }
    };

    const runLazyPostLaunchLstat = async () => {
      const pathsToStat = [...coldWrittenPaths];
      coldWrittenPaths.clear();

      await runWithConcurrency(pathsToStat, LSTAT_CONCURRENCY, async (rel) => {
        const entry = input.ancestor.get(rel);

        if (entry?.kind !== "file" || entry.mtimeMs > 0) return;

        const child = resolveWorkspaceMirrorChildPath(input.localPath, rel);

        if (!child.ok) return;

        const stat = await NodeFSP.lstat(child.localPath).catch(() => null);

        if (stat?.isFile()) {
          input.ancestor.set(rel, {
            ...entry,
            mtimeMs: stat.mtimeMs,
          });
        }
      });

      if (input.onFileBlobHydrated !== undefined && pendingBlobCacheTasks.length > 0) {
        const toCache = pendingBlobCacheTasks.splice(0, pendingBlobCacheTasks.length);
        await runWithConcurrency(toCache, LSTAT_CONCURRENCY, async (item) => {
          await input.onFileBlobHydrated?.(item.sha256, item.bytes);
        });
      }
    };

    const cleanupOnFailure = async () => {
      detachExternalSignal();
      activeSessions.delete(input.openSessionId);

      if (activeSessionsByWorkspace.get(wsKey) === session) {
        activeSessionsByWorkspace.delete(wsKey);
      }

      if (rootPhase !== "live") {
        await NodeFSP.rm(stageDir, { recursive: true, force: true }).catch(() => undefined);
      }
    };

    let hasWave2Files = false;
    let hasWave3Files = false;

    let wave1Promise: Promise<
      { readonly ok: true } | Extract<HydrateWorkspaceResult, { readonly ok: false }>
    >;

    if (
      input.preflightWarmWave1Shards !== undefined &&
      input.preflightWarmWave1Shards >= 1 &&
      input.preflightWarmWave1Shards <= maxConcurrentStreams
    ) {
      // Single-RTT pipelined warm open: piggyback META+Wave 0 onto shard 0 while streaming all
      // Wave 1 shards concurrently within the 4-stream per-environment budget.
      const pipelinedShards = input.preflightWarmWave1Shards;
      wave0StartMs = nowMs();
      wave1StartMs = wave0StartMs;
      emitProgress("wave0", null);

      wave1Promise = Promise.all(
        Array.from({ length: pipelinedShards }, (_, shardIndex) =>
          streamSinglePackRequest({
            wave: "1",
            shard: shardIndex,
            shards: pipelinedShards,
            includeWave0: shardIndex === 0,
            priority: shardIndex === 0 ? "high" : "normal",
            onBytes: (bytes) => {
              wave1BytesReceived += bytes;
              evaluateAndMaybeReleaseGate();
            },
          }),
        ),
      ).then((results) => {
        const failed = results.find((r) => !r.ok);

        if (failed !== undefined && !failed.ok) {
          if (!launchGateResolved) {
            launchGateResolved = true;
            resolveLaunchGate("cancelled");
          }

          return failed;
        }

        const meta = packMeta;
        const wc = meta?.waveCounts;
        hasWave2Files = input.stopAfterWave1 !== true && (wc === undefined || (wc[2] ?? 0) > 0);
        hasWave3Files = input.stopAfterWave1 !== true && (wc === undefined || (wc[3] ?? 0) > 0);

        wave0Complete = true;
        wave1Complete = true;
        input.onWaveTiming?.(1, Math.max(0, nowMs() - wave1StartMs), {
          bytesTransferred: wave1BytesReceived,
        });
        evaluateAndMaybeReleaseGate();

        return { ok: true as const };
      });
    } else {
      // Step 1: Stream Wave 0 (META + configs/root files + deduped leaf dirs)
      wave0StartMs = nowMs();
      emitProgress("wave0", null);

      const wave0Result = await streamSinglePackRequest({
        wave: "0",
        priority: "high",
        onBytes: (bytes) => {
          wave0BytesReceived += bytes;
        },
      });

      if (!wave0Result.ok) {
        emitProgress(wave0Result.code === "cancelled" ? "cancelled" : "error", null);
        await cleanupOnFailure();

        return wave0Result;
      }

      const wave0ElapsedMs = Math.max(0, nowMs() - wave0StartMs);
      input.onWaveTiming?.(0, wave0ElapsedMs, { bytesTransferred: wave0BytesReceived });

      if (wave0BytesReceived > 0 && wave0ElapsedMs > 0) {
        wave0ObservedBytesPerSec = (wave0BytesReceived * 1000) / wave0ElapsedMs;
      }

      wave0Complete = true;

      const getPackMeta = (): LocalMirrorPackMeta | null => packMeta;
      const metaAfterWave0 = getPackMeta();
      const isShardedServer = !sawLegacyCombinedWave1 && metaAfterWave0?.wave1Shards !== undefined;

      if (!isShardedServer) {
        if (session.cancelled) {
          emitProgress("cancelled", null);
          await cleanupOnFailure();

          return mapHttpError(null, true);
        }

        // Legacy combined single-stream server response (already delivered all waves).
        wave1Complete = true;
        input.onPackComplete?.(wave0ElapsedMs, { fileCount: totalFiles, skippedLargeFiles });
        await promoteStageToLive();
        await applyPendingSymlinks();
        emitProgress("complete", 0);
        detachExternalSignal();
        activeSessions.delete(input.openSessionId);

        if (activeSessionsByWorkspace.get(wsKey) === session) {
          activeSessionsByWorkspace.delete(wsKey);
        }

        if (input.stopAfterWave1 === true) {
          await runLazyPostLaunchLstat();
          await input.onBackgroundComplete?.();
        } else {
          trackBackground(
            runLazyPostLaunchLstat()
              .then(() => input.onBackgroundComplete?.())
              .catch(() => undefined),
          );
        }

        return {
          ok: true,
          launchWave: 1,
          backgroundSyncing: false,
          skippedLargeFiles,
        };
      }

      const shardCount = metaAfterWave0.wave1Shards ?? defaultWave1Shards;
      const waveCounts = metaAfterWave0.waveCounts;
      const hasWave1Files = waveCounts === undefined || (waveCounts[1] ?? 0) > 0;

      hasWave2Files =
        input.stopAfterWave1 !== true && (waveCounts === undefined || (waveCounts[2] ?? 0) > 0);

      hasWave3Files =
        input.stopAfterWave1 !== true && (waveCounts === undefined || (waveCounts[3] ?? 0) > 0);

      if (!hasWave1Files) {
        wave1Complete = true;
      }

      // Check gate immediately after Wave 0 (auto-launches lightweight editors on slow WAN!).
      evaluateAndMaybeReleaseGate();

      wave1StartMs = nowMs();

      // Launch all Wave 1 shards in parallel (bounded by max 4 streams per Environment).
      wave1Promise = hasWave1Files
        ? Promise.all(
            Array.from({ length: shardCount }, (_, shardIndex) =>
              streamSinglePackRequest({
                wave: "1",
                shard: shardIndex,
                shards: shardCount,
                priority: "normal",
                onBytes: (bytes) => {
                  wave1BytesReceived += bytes;
                  evaluateAndMaybeReleaseGate();
                },
              }),
            ),
          ).then((results) => {
            const failed = results.find((r) => !r.ok);

            if (failed !== undefined && !failed.ok) {
              if (!launchGateResolved) {
                launchGateResolved = true;
                resolveLaunchGate("cancelled");
              }

              return failed;
            }

            wave1Complete = true;
            input.onWaveTiming?.(1, Math.max(0, nowMs() - wave1StartMs), {
              bytesTransferred: wave1BytesReceived,
            });
            evaluateAndMaybeReleaseGate();

            return { ok: true as const };
          })
        : Promise.resolve({ ok: true as const });
    }

    const gateOutcome = await launchGatePromise;

    if (gateOutcome === "cancelled" || session.cancelled) {
      const wave1Outcome = await wave1Promise;

      const failure: Extract<HydrateWorkspaceResult, { readonly ok: false }> = session.cancelled
        ? { ok: false, code: "cancelled", message: "Workspace open was cancelled." }
        : !wave1Outcome.ok
          ? wave1Outcome
          : { ok: false, code: "sync-failed", message: "Workspace pack transfer failed." };

      emitProgress(failure.code === "cancelled" ? "cancelled" : "error", null);
      await cleanupOnFailure();

      return failure;
    }

    const launchWave: 0 | 1 = gateOutcome === "launch-0" ? 0 : 1;

    if (input.stopAfterWave1 === true) {
      const wave1Outcome = await wave1Promise;

      if (session.cancelled || !wave1Outcome.ok) {
        const failure: Extract<HydrateWorkspaceResult, { readonly ok: false }> = session.cancelled
          ? { ok: false, code: "cancelled", message: "Workspace open was cancelled." }
          : !wave1Outcome.ok
            ? wave1Outcome
            : { ok: false, code: "sync-failed", message: "Workspace pack transfer failed." };

        emitProgress(failure.code === "cancelled" ? "cancelled" : "error", null);
        await cleanupOnFailure();

        return failure;
      }

      await promoteStageToLive();
      await applyPendingSymlinks();
      await runLazyPostLaunchLstat();
      detachExternalSignal();
      activeSessions.delete(input.openSessionId);

      if (activeSessionsByWorkspace.get(wsKey) === session) {
        activeSessionsByWorkspace.delete(wsKey);
      }

      emitProgress("complete", 0);
      await input.onBackgroundComplete?.();

      return {
        ok: true,
        launchWave: 1,
        backgroundSyncing: false,
        skippedLargeFiles,
      };
    }

    // Single atomic root rename (.stage-<uuid>/ -> localPath) right before launching editor!
    await promoteStageToLive();
    await applyPendingSymlinks();

    const backgroundSyncing = !wave1Complete || hasWave2Files || hasWave3Files;

    if (backgroundSyncing) {
      emitProgress("background", currentEtaMs());
    } else {
      emitProgress("complete", 0);
    }

    // Background continuation: finish any remaining Wave 1 shards, then Wave 2, Wave 3, and lazy lstat.
    const backgroundWork = (async () => {
      try {
        const wave1Outcome = await wave1Promise;

        if (!wave1Outcome.ok && !session.cancelled) {
          input.onBackgroundError?.(wave1Outcome.message);
        }

        if (!session.cancelled && hasWave2Files) {
          const wave2StartMs = nowMs();
          let wave2Bytes = 0;

          const wave2Outcome = await streamSinglePackRequest({
            wave: "2",
            priority: "normal",
            onBytes: (bytes) => {
              wave2Bytes += bytes;
            },
          });

          if (!wave2Outcome.ok && !session.cancelled) {
            input.onBackgroundError?.(wave2Outcome.message);
          } else if (wave2Outcome.ok) {
            input.onWaveTiming?.(2, Math.max(0, nowMs() - wave2StartMs), {
              bytesTransferred: wave2Bytes,
            });
          }
        }

        if (!session.cancelled && hasWave3Files) {
          const wave3StartMs = nowMs();
          let wave3Bytes = 0;

          const wave3Outcome = await streamSinglePackRequest({
            wave: "3",
            priority: "normal",
            onBytes: (bytes) => {
              wave3Bytes += bytes;
            },
          });

          if (!wave3Outcome.ok && !session.cancelled) {
            input.onBackgroundError?.(wave3Outcome.message);
          } else if (wave3Outcome.ok) {
            input.onWaveTiming?.(3, Math.max(0, nowMs() - wave3StartMs), {
              bytesTransferred: wave3Bytes,
            });
          }
        }

        await runLazyPostLaunchLstat();

        if (!session.cancelled) {
          input.onPackComplete?.(Math.max(0, nowMs() - wave0StartMs), {
            fileCount: totalFiles,
            skippedLargeFiles,
          });
          emitProgress("complete", 0);
          await input.onBackgroundComplete?.();
        }
      } finally {
        detachExternalSignal();
        activeSessions.delete(input.openSessionId);

        if (activeSessionsByWorkspace.get(wsKey) === session) {
          activeSessionsByWorkspace.delete(wsKey);
        }
      }
    })();

    trackBackground(backgroundWork);

    return {
      ok: true,
      launchWave,
      backgroundSyncing,
      skippedLargeFiles,
    };
  };

  const cancel = (openSessionId: string): void => {
    const session = activeSessions.get(openSessionId);

    if (session === undefined || session.cancelled) return;

    session.cancelled = true;
    session.abortController.abort();
    session.onControlUpdate();
  };

  const openNow = (openSessionId: string): void => {
    const session = activeSessions.get(openSessionId);

    if (session === undefined || session.cancelled) return;

    session.openNowRequested = true;
    session.onControlUpdate();
  };

  const runPriorityFetch = async <T>(
    environmentId: EnvironmentId,
    workspaceRoot: string,
    relativePath: string,
    fn: () => Promise<T>,
  ): Promise<T> => {
    const normalized = relativePath
      .replace(/\\/g, "/")
      .replace(/^\/+|\/+$/g, "")
      .normalize("NFC");

    const active = activeSessionsByWorkspace.get(workspaceKey(environmentId, workspaceRoot));
    active?.preemptedPaths.add(normalized);

    const release = await limiter.acquire(environmentId, "high");

    try {
      return await fn();
    } finally {
      release();
    }
  };

  const awaitBackgroundWork = async (): Promise<void> => {
    while (backgroundTasks.size > 0) {
      await Promise.all(backgroundTasks);
    }
  };

  const cancelAll = (): void => {
    for (const openSessionId of activeSessions.keys()) {
      cancel(openSessionId);
    }
  };

  return {
    hydrateWorkspace,
    cancel,
    openNow,
    runPriorityFetch,
    awaitBackgroundWork,
    cancelAll,
  };
}
