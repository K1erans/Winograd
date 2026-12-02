// @effect-diagnostics globalTimers:off globalDate:off nodeBuiltinImport:off -- Runs inside the Electron UtilityProcess sync engine to coordinate silent, paced predictive pre-warming.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import {
  LOCAL_MIRROR_MANIFEST_ROUTE,
  LOCAL_MIRROR_WORKTREE_DELTA_ROUTE,
  LocalMirrorManifestResponseSchema,
  type DesktopLocalMirrorCancelPrewarmInput,
  type DesktopLocalMirrorPrewarmProjectInput,
  type DesktopLocalMirrorPrewarmResult,
  type DesktopLocalMirrorPrewarmWorktreeInput,
  type EnvironmentId,
  type LocalMirrorManifestRequest,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { normalizeLocalMirrorFilterOverrides } from "@t3tools/shared/localMirrorFilter";
import {
  createLocalMirrorPrewarmScheduler,
  createTokenBucketPacer,
  LOCAL_MIRROR_PREWARM_MAX_BYTES_PER_SEC,
  paceFetchResponse,
  shouldAbortPrewarmForSafetyValve,
  type PrewarmCancelFilter,
  type PrewarmClock,
} from "@t3tools/shared/localMirrorPrewarm";
import type { LocalMirrorEntrySnapshot } from "@t3tools/shared/localMirrorReconcile";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Types from "effect/Types";

import {
  ensureLocalMirrorCacheDirectories,
  resolveWorkspaceMirrorCachePaths,
} from "./LocalMirrorCacheLayout.ts";
import { createLocalMirrorPackHydrator } from "./LocalMirrorPackHydrator.ts";
import type {
  createLocalMirrorStandbyPool,
  StandbySiblingSource,
  WarmStandbyInput,
} from "./LocalMirrorStandbyPool.ts";

const decodeManifestResponse = Schema.decodeUnknownOption(LocalMirrorManifestResponseSchema);

export interface PrewarmAuthedFetchInput {
  readonly environmentId: EnvironmentId;
  readonly method: "GET" | "POST";
  readonly path: string;
  readonly headers?: Record<string, string>;
  readonly body?: BodyInit | Uint8Array;
  readonly signal?: AbortSignal;
}

export interface LocalMirrorPrewarmCoordinatorOptions {
  readonly cacheRoot: string;
  readonly authedFetch: (input: PrewarmAuthedFetchInput) => Promise<Response | null>;
  readonly standbyPool: ReturnType<typeof createLocalMirrorStandbyPool>;
  readonly hasActiveMirror?: (environmentId: EnvironmentId, workspaceRoot: string) => boolean;
  readonly findCleanSiblingForProject?: (
    environmentId: EnvironmentId,
    projectId: string,
  ) => StandbySiblingSource | undefined;
  readonly onProjectPrewarmed?: (input: {
    readonly environmentId: EnvironmentId;
    readonly projectId: string;
    readonly workspaceRoot: string;
    readonly localPath: string;
    readonly ancestorMetaPath: string;
    readonly conflictDirPath: string;
    readonly environmentLabel?: string;
    readonly sizeBytes: number;
  }) => void | Promise<void>;
  readonly platform?: NodeJS.Platform;
  readonly clock?: PrewarmClock;
  readonly maxBytesPerSec?: number;
  readonly burstBytes?: number;
  readonly initialEnabled?: boolean;
  readonly projectDwellMs?: number;
  readonly encoding?: "zstd" | "gzip";
  readonly wave1Shards?: number;
}

function isAbortError(error: Error | DOMException | null): boolean {
  return error !== null && error.name === "AbortError";
}

async function isExistingDirectory(dirPath: string): Promise<boolean> {
  return NodeFSP.stat(dirPath)
    .then((stat) => stat.isDirectory())
    .catch(() => false);
}

async function isExistingFile(filePath: string): Promise<boolean> {
  return NodeFSP.stat(filePath)
    .then((stat) => stat.isFile())
    .catch(() => false);
}

function estimateAncestorSizeBytes(
  ancestor: ReadonlyMap<string, LocalMirrorEntrySnapshot>,
): number {
  let total = 0;

  for (const entry of ancestor.values()) {
    if (entry.kind === "file") {
      total += Math.max(0, entry.sizeBytes);
    }
  }

  return total;
}

async function persistPrewarmedAncestorDb(input: {
  readonly ancestorDbPath: string;
  readonly stagingDirPath: string;
  readonly environmentId: EnvironmentId;
  readonly workspaceRoot: string;
  readonly ancestor: ReadonlyMap<string, LocalMirrorEntrySnapshot>;
}): Promise<void> {
  await NodeFSP.mkdir(NodePath.dirname(input.ancestorDbPath), { recursive: true, mode: 0o700 });
  await NodeFSP.mkdir(input.stagingDirPath, { recursive: true, mode: 0o700 });

  const entries: Record<string, LocalMirrorEntrySnapshot> = {};

  for (const [relativePath, snapshot] of input.ancestor.entries()) {
    entries[relativePath] = snapshot;
  }

  const payload = JSON.stringify({
    version: 1 as const,
    environmentId: input.environmentId,
    workspaceRoot: input.workspaceRoot,
    entries,
  });

  const stagePath = NodePath.join(input.stagingDirPath, `.wino-stage-${NodeCrypto.randomUUID()}`);

  try {
    await NodeFSP.writeFile(stagePath, payload, { encoding: "utf8", mode: 0o600 });
    await NodeFSP.rename(stagePath, input.ancestorDbPath);
  } catch (error) {
    await NodeFSP.unlink(stagePath).catch(() => undefined);
    throw error;
  }
}

export function createLocalMirrorPrewarmCoordinator(options: LocalMirrorPrewarmCoordinatorOptions) {
  const platform = options.platform ?? HostProcess.Platform.defaultValue();

  const pacerOptions: Types.Mutable<Parameters<typeof createTokenBucketPacer>[0]> = {
    maxBytesPerSec: options.maxBytesPerSec ?? LOCAL_MIRROR_PREWARM_MAX_BYTES_PER_SEC,
  };

  if (options.burstBytes !== undefined) {
    pacerOptions.burstBytes = options.burstBytes;
  }

  if (options.clock !== undefined) {
    pacerOptions.clock = options.clock;
  }

  const pacer = createTokenBucketPacer(pacerOptions);

  const schedulerOptions: Types.Mutable<Parameters<typeof createLocalMirrorPrewarmScheduler>[0]> = {
    dwellMs: options.projectDwellMs ?? 0,
    initialEnabled: options.initialEnabled ?? true,
  };

  if (options.clock !== undefined) {
    schedulerOptions.clock = options.clock;
  }

  const scheduler = createLocalMirrorPrewarmScheduler(schedulerOptions);

  const hydratorOptions: Types.Mutable<Parameters<typeof createLocalMirrorPackHydrator>[0]> = {
    authedFetch: async (req) => {
      const fetchInput: Types.Mutable<PrewarmAuthedFetchInput> = {
        environmentId: req.environmentId,
        method: req.method,
        path: req.path,
      };

      if (req.signal !== undefined) {
        fetchInput.signal = req.signal;
      }

      const response = await options.authedFetch(fetchInput);

      if (response === null || !response.ok) {
        return response;
      }

      return paceFetchResponse(
        response,
        pacer,
        req.signal !== undefined ? { signal: req.signal } : undefined,
      );
    },
    // Background pre-warm uses at most 2 parallel pack streams to stay polite to interactive RPCs.
    maxConcurrentStreamsPerEnv: 2,
    platform,
  };

  if (options.encoding !== undefined) {
    hydratorOptions.encoding = options.encoding;
  }

  if (options.wave1Shards !== undefined) {
    hydratorOptions.wave1Shards = options.wave1Shards;
  }

  const packHydrator = createLocalMirrorPackHydrator(hydratorOptions);

  const prewarmProject = async (
    input: DesktopLocalMirrorPrewarmProjectInput,
  ): Promise<DesktopLocalMirrorPrewarmResult> => {
    if (!scheduler.isEnabled()) {
      return { status: "skipped-disabled" };
    }

    if (options.hasActiveMirror?.(input.environmentId, input.workspaceRoot) === true) {
      return { status: "already-warm" };
    }

    const pathInput: Types.Mutable<Parameters<typeof resolveWorkspaceMirrorCachePaths>[0]> = {
      cacheRoot: options.cacheRoot,
      environmentId: input.environmentId,
      workspaceRoot: input.workspaceRoot,
    };

    if (input.environmentLabel !== undefined) {
      pathInput.environmentLabel = input.environmentLabel;
    }

    if (input.workspaceLabel !== undefined) {
      pathInput.workspaceLabel = input.workspaceLabel;
    }

    const paths = resolveWorkspaceMirrorCachePaths(pathInput);

    if (
      (await isExistingFile(paths.ancestorDbPath)) &&
      (await isExistingDirectory(paths.localPath))
    ) {
      return { status: "already-warm" };
    }

    const key = `project:${input.environmentId}\0${input.workspaceRoot}`;

    return scheduler.scheduleProjectPrewarm({
      key,
      environmentId: input.environmentId,
      projectId: input.projectId,
      workspaceRoot: input.workspaceRoot,
      run: async (signal): Promise<DesktopLocalMirrorPrewarmResult> => {
        if (signal.aborted) {
          return { status: "cancelled" };
        }

        if (options.hasActiveMirror?.(input.environmentId, input.workspaceRoot) === true) {
          return { status: "already-warm" };
        }

        await ensureLocalMirrorCacheDirectories(options.cacheRoot, platform);

        if (signal.aborted) {
          return { status: "cancelled" };
        }

        if (
          (await isExistingFile(paths.ancestorDbPath)) &&
          (await isExistingDirectory(paths.localPath))
        ) {
          return { status: "already-warm" };
        }

        // Step 1: Silent safety-valve preflight (25k-file / 500 MB guard; never pops a modal).
        const manifestBody: Types.Mutable<LocalMirrorManifestRequest> = {
          workspaceRoot: input.workspaceRoot,
          summaryOnly: true,
        };

        if (input.filterOverrides !== undefined) {
          manifestBody.filterOverrides = normalizeLocalMirrorFilterOverrides(input.filterOverrides);
        }

        let preflightResponse: Response | null;

        try {
          preflightResponse = await options.authedFetch({
            environmentId: input.environmentId,
            method: "POST",
            path: LOCAL_MIRROR_MANIFEST_ROUTE,
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(manifestBody),
            signal,
          });
        } catch (error) {
          if (signal.aborted || (error instanceof Error && isAbortError(error))) {
            return { status: "cancelled" };
          }

          return {
            status: "failed",
            reason:
              error instanceof Error ? error.message : "Pre-warm safety-valve preflight failed.",
          };
        }

        if (signal.aborted) {
          return { status: "cancelled" };
        }

        if (preflightResponse === null || !preflightResponse.ok) {
          return {
            status: "failed",
            reason:
              preflightResponse === null
                ? "No authenticated connection available for pre-warm."
                : `Pre-warm preflight returned HTTP ${preflightResponse.status}.`,
          };
        }

        let manifestJson: unknown;

        try {
          manifestJson = await preflightResponse.json();
        } catch (error) {
          if (signal.aborted || (error instanceof Error && isAbortError(error))) {
            return { status: "cancelled" };
          }

          return { status: "failed", reason: "Invalid pre-warm manifest response." };
        }

        if (signal.aborted) {
          return { status: "cancelled" };
        }

        const decodedManifest = decodeManifestResponse(manifestJson);
        let appliedFilter = input.filterOverrides;

        if (Option.isSome(decodedManifest)) {
          const manifest = decodedManifest.value;

          if (manifest.appliedFilter !== undefined) {
            appliedFilter = normalizeLocalMirrorFilterOverrides(manifest.appliedFilter);
          }

          const valveInput =
            manifest.safetyValve !== undefined
              ? {
                  exceeded: manifest.safetyValve.exceeded,
                  totalFiles: manifest.safetyValve.totalFiles,
                  totalBytes: manifest.safetyValve.totalBytes,
                }
              : {
                  totalFiles: manifest.totalFiles,
                  totalBytes: manifest.totalBytes,
                };

          if (shouldAbortPrewarmForSafetyValve(valveInput)) {
            return {
              status: "skipped-safety-valve",
              reason: `Workspace exceeds background pre-warm safety limits (${valveInput.totalFiles} files, ${valveInput.totalBytes} bytes).`,
            };
          }
        }

        // Step 2: Silent Wave 0 + Wave 1 hydration paced to <= 10 MB/s.
        const ancestor = new Map<string, LocalMirrorEntrySnapshot>();

        const hydrateInput: Types.Mutable<Parameters<typeof packHydrator.hydrateWorkspace>[0]> = {
          openSessionId: `prewarm-${NodeCrypto.randomUUID()}`,
          environmentId: input.environmentId,
          workspaceRoot: input.workspaceRoot,
          localPath: paths.localPath,
          stagingDirPath: paths.stagingDirPath,
          ancestor,
          supportsExecBit: platform !== "win32",
          stopAfterWave1: true,
          emitProgress: false,
          signal,
        };

        if (appliedFilter !== undefined) {
          hydrateInput.filterOverrides = appliedFilter;
          hydrateInput.sendFilterQueryParams = input.filterOverrides !== undefined;
        }

        const hydrated = await packHydrator.hydrateWorkspace(hydrateInput);

        if (signal.aborted || (!hydrated.ok && hydrated.code === "cancelled")) {
          return { status: "cancelled" };
        }

        if (!hydrated.ok) {
          return { status: "failed", reason: hydrated.message };
        }

        await persistPrewarmedAncestorDb({
          ancestorDbPath: paths.ancestorDbPath,
          stagingDirPath: paths.stagingDirPath,
          environmentId: input.environmentId,
          workspaceRoot: input.workspaceRoot,
          ancestor,
        });

        if (signal.aborted) {
          return { status: "cancelled" };
        }

        // Step 3: Seed the Project's Standby CoW slot for instant subsequent worktree opens.
        const warmInput: Types.Mutable<WarmStandbyInput> = {
          projectId: input.projectId,
          environmentId: input.environmentId,
          sourceWorkspaceRoot: input.workspaceRoot,
          sourceLocalPath: paths.localPath,
          ancestor,
        };

        if (input.baseCommitSha !== undefined) {
          warmInput.baseCommitSha = input.baseCommitSha;
        }

        await options.standbyPool.warmStandby(warmInput).catch(() => false);

        const callbackInput: Types.Mutable<
          Parameters<NonNullable<LocalMirrorPrewarmCoordinatorOptions["onProjectPrewarmed"]>>[0]
        > = {
          environmentId: input.environmentId,
          projectId: input.projectId,
          workspaceRoot: input.workspaceRoot,
          localPath: paths.localPath,
          ancestorMetaPath: NodePath.dirname(paths.ancestorDbPath),
          conflictDirPath: paths.conflictDirPath,
          sizeBytes: estimateAncestorSizeBytes(ancestor),
        };

        if (input.environmentLabel !== undefined) {
          callbackInput.environmentLabel = input.environmentLabel;
        }

        await Promise.resolve(options.onProjectPrewarmed?.(callbackInput)).catch(() => undefined);

        return { status: "warmed" };
      },
    });
  };

  const prewarmWorktree = async (
    input: DesktopLocalMirrorPrewarmWorktreeInput,
  ): Promise<DesktopLocalMirrorPrewarmResult> => {
    if (!scheduler.isEnabled()) {
      return { status: "skipped-disabled" };
    }

    if (options.hasActiveMirror?.(input.environmentId, input.workspaceRoot) === true) {
      return { status: "already-warm" };
    }

    const pathInput: Types.Mutable<Parameters<typeof resolveWorkspaceMirrorCachePaths>[0]> = {
      cacheRoot: options.cacheRoot,
      environmentId: input.environmentId,
      workspaceRoot: input.workspaceRoot,
    };

    if (input.environmentLabel !== undefined) {
      pathInput.environmentLabel = input.environmentLabel;
    }

    if (input.workspaceLabel !== undefined) {
      pathInput.workspaceLabel = input.workspaceLabel;
    }

    const paths = resolveWorkspaceMirrorCachePaths(pathInput);

    if (
      (await isExistingFile(paths.ancestorDbPath)) &&
      (await isExistingDirectory(paths.localPath))
    ) {
      return { status: "already-warm" };
    }

    const key = `worktree:${input.environmentId}\0${input.projectId}\0${input.workspaceRoot}`;

    return scheduler.scheduleWorktreePrewarm({
      key,
      environmentId: input.environmentId,
      projectId: input.projectId,
      workspaceRoot: input.workspaceRoot,
      run: async (signal): Promise<DesktopLocalMirrorPrewarmResult> => {
        if (signal.aborted) {
          return { status: "cancelled" };
        }

        const sibling = options.findCleanSiblingForProject?.(input.environmentId, input.projectId);

        const standbyInput: Types.Mutable<
          Parameters<typeof options.standbyPool.prewarmWorktreeDelta>[0]
        > = {
          projectId: input.projectId,
          environmentId: input.environmentId,
          workspaceRoot: input.workspaceRoot,
          signal,
          fetchDelta: async (deltaReq, reqSignal) => {
            const fetchInput: Types.Mutable<PrewarmAuthedFetchInput> = {
              environmentId: input.environmentId,
              method: "POST",
              path: LOCAL_MIRROR_WORKTREE_DELTA_ROUTE,
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(deltaReq),
            };

            if (reqSignal !== undefined) {
              fetchInput.signal = reqSignal;
            }

            const response = await options.authedFetch(fetchInput);

            if (response === null || !response.ok) {
              return response;
            }

            return paceFetchResponse(
              response,
              pacer,
              reqSignal !== undefined ? { signal: reqSignal } : undefined,
            );
          },
        };

        if (input.targetCommitSha !== undefined) {
          standbyInput.targetCommitSha = input.targetCommitSha;
        }

        if (sibling !== undefined) {
          standbyInput.fallbackSibling = sibling;
        }

        const result = await options.standbyPool.prewarmWorktreeDelta(standbyInput);

        if (result.status === "warmed") {
          return { status: "warmed" };
        }

        if (result.status === "failed") {
          return { status: "failed", reason: result.reason };
        }

        return { status: result.status };
      },
    });
  };

  const cancelPrewarm = (input?: DesktopLocalMirrorCancelPrewarmInput): void => {
    if (input === undefined) {
      scheduler.cancel({ kind: "all" });

      return;
    }

    const filter: Types.Mutable<PrewarmCancelFilter> = {};

    if (input.environmentId !== undefined) filter.environmentId = input.environmentId;

    if (input.projectId !== undefined) filter.projectId = input.projectId;

    if (input.workspaceRoot !== undefined) filter.workspaceRoot = input.workspaceRoot;

    if (input.kind !== undefined) filter.kind = input.kind;

    scheduler.cancel(filter);
  };

  const setEnabled = (enabled: boolean): void => {
    scheduler.setEnabled(enabled);

    if (!enabled) {
      packHydrator.cancelAll();
    }
  };

  const isEnabled = (): boolean => scheduler.isEnabled();

  const dispose = (): void => {
    setEnabled(false);
  };

  return {
    prewarmProject,
    prewarmWorktree,
    cancelPrewarm,
    setEnabled,
    isEnabled,
    dispose,
  };
}
