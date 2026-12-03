// @effect-diagnostics globalTimers:off globalDate:off nodeBuiltinImport:off -- Runs inside the Electron UtilityProcess sync engine to coordinate silent, paced predictive pre-warming.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as C from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { normalizeLocalMirrorFilterOverrides } from "@t3tools/shared/localMirrorFilter";
import * as Prewarm from "@t3tools/shared/localMirrorPrewarm";
import type { LocalMirrorEntrySnapshot } from "@t3tools/shared/localMirrorReconcile";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Types from "effect/Types";
import {
  ensureLocalMirrorCacheDirectories,
  resolveWorkspaceMirrorCachePaths,
} from "./LocalMirrorCacheLayout.ts";
import { createLocalMirrorPackHydrator } from "./LocalMirrorPackHydrator.ts";
import { estimateAncestorBytes, setIf, writeJsonAtomic } from "./localMirrorShared.ts";
import type {
  createLocalMirrorStandbyPool,
  StandbySiblingSource,
} from "./LocalMirrorStandbyPool.ts";

const decodeManifest = Schema.decodeUnknownOption(C.LocalMirrorManifestResponseSchema);

const isWarmOnDisk = async (dbPath: string, dirPath: string) =>
  (await NodeFSP.stat(dbPath).then(
    (s) => s.isFile(),
    () => false,
  )) &&
  (await NodeFSP.stat(dirPath).then(
    (s) => s.isDirectory(),
    () => false,
  ));

export function createLocalMirrorPrewarmCoordinator(options: {
  readonly cacheRoot: string;
  readonly authedFetch: (input: {
    readonly environmentId: C.EnvironmentId;
    readonly method: "GET" | "POST";
    readonly path: string;
    readonly headers?: Record<string, string> | undefined;
    readonly body?: BodyInit | Uint8Array | undefined;
    readonly signal?: AbortSignal | undefined;
  }) => Promise<Response | null>;
  readonly standbyPool: ReturnType<typeof createLocalMirrorStandbyPool>;
  readonly hasActiveMirror?:
    | ((environmentId: C.EnvironmentId, workspaceRoot: string) => boolean)
    | undefined;
  readonly findCleanSiblingForProject?:
    | ((environmentId: C.EnvironmentId, projectId: string) => StandbySiblingSource | undefined)
    | undefined;
  readonly onProjectPrewarmed?:
    | ((input: {
        readonly environmentId: C.EnvironmentId;
        readonly projectId: string;
        readonly workspaceRoot: string;
        readonly localPath: string;
        readonly ancestorMetaPath: string;
        readonly conflictDirPath: string;
        readonly environmentLabel?: string | undefined;
        readonly sizeBytes: number;
      }) => void | Promise<void>)
    | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly clock?: Prewarm.PrewarmClock | undefined;
  readonly maxBytesPerSec?: number | undefined;
  readonly burstBytes?: number | undefined;
  readonly initialEnabled?: boolean | undefined;
  readonly projectDwellMs?: number | undefined;
}) {
  const platform = options.platform ?? HostProcess.Platform.defaultValue();

  const pacer = Prewarm.createTokenBucketPacer({
    maxBytesPerSec: options.maxBytesPerSec ?? Prewarm.LOCAL_MIRROR_PREWARM_MAX_BYTES_PER_SEC,
    burstBytes: options.burstBytes,
    clock: options.clock,
  });

  const scheduler = Prewarm.createLocalMirrorPrewarmScheduler({
    dwellMs: options.projectDwellMs ?? 0,
    initialEnabled: options.initialEnabled ?? true,
    clock: options.clock,
  });

  const pace = (resp: Response | null, signal?: AbortSignal) =>
    !resp?.ok ? resp : Prewarm.paceFetchResponse(resp, pacer, signal ? { signal } : undefined);

  const packHydrator = createLocalMirrorPackHydrator({
    authedFetch: async (req) => pace(await options.authedFetch(req), req.signal),
    maxConcurrentStreamsPerEnv: 2,
    platform,
  });

  const checkWarmOrDisabled = async (i: {
    readonly environmentId: C.EnvironmentId;
    readonly workspaceRoot: string;
    readonly environmentLabel?: string | undefined;
    readonly workspaceLabel?: string | undefined;
  }) => {
    if (!scheduler.isEnabled()) return { skip: { status: "skipped-disabled" as const } };

    if (options.hasActiveMirror?.(i.environmentId, i.workspaceRoot))
      return { skip: { status: "already-warm" as const } };
    const paths = resolveWorkspaceMirrorCachePaths({ cacheRoot: options.cacheRoot, ...i });

    return (await isWarmOnDisk(paths.ancestorDbPath, paths.localPath))
      ? { skip: { status: "already-warm" as const } }
      : { paths };
  };

  const setEnabled = (enabled: boolean) => {
    scheduler.setEnabled(enabled);

    if (!enabled) packHydrator.cancelAll();
  };

  return {
    prewarmProject: async (
      input: C.DesktopLocalMirrorPrewarmProjectInput,
    ): Promise<C.DesktopLocalMirrorPrewarmResult> => {
      const check = await checkWarmOrDisabled(input);

      if ("skip" in check) return check.skip;
      const { paths } = check;

      return scheduler.scheduleProjectPrewarm({
        key: `project:${input.environmentId}\0${input.workspaceRoot}`,
        ...input,
        run: async (signal): Promise<C.DesktopLocalMirrorPrewarmResult> => {
          if (signal.aborted) return { status: "cancelled" };

          if (options.hasActiveMirror?.(input.environmentId, input.workspaceRoot))
            return { status: "already-warm" };
          await ensureLocalMirrorCacheDirectories(options.cacheRoot, platform);

          if (signal.aborted) return { status: "cancelled" };

          if (await isWarmOnDisk(paths.ancestorDbPath, paths.localPath))
            return { status: "already-warm" };

          const reqBody: Types.Mutable<C.LocalMirrorManifestRequest> = {
            workspaceRoot: input.workspaceRoot,
            summaryOnly: true,
          };

          setIf(
            reqBody,
            "filterOverrides",
            input.filterOverrides
              ? normalizeLocalMirrorFilterOverrides(input.filterOverrides)
              : undefined,
          );

          const resp = await options.authedFetch({
            environmentId: input.environmentId,
            method: "POST",
            path: C.LOCAL_MIRROR_MANIFEST_ROUTE,
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(reqBody),
            signal,
          });

          if (signal.aborted) return { status: "cancelled" };

          if (!resp?.ok)
            return {
              status: "failed",
              reason: resp
                ? `Pre-warm preflight returned HTTP ${resp.status}.`
                : "No authenticated connection available.",
            };

          // Audit 4 M6: fail closed when manifest preflight cannot be decoded.
          const manifest = Option.getOrNull(decodeManifest(await resp.json().catch(() => null)));

          if (signal.aborted) return { status: "cancelled" };

          if (!manifest) return { status: "failed", reason: "Invalid pre-warm manifest response." };

          const appliedFilter = manifest.appliedFilter
            ? normalizeLocalMirrorFilterOverrides(manifest.appliedFilter)
            : input.filterOverrides;

          const valve = manifest.safetyValve ?? manifest;

          if (Prewarm.shouldAbortPrewarmForSafetyValve(valve))
            return {
              status: "skipped-safety-valve",
              reason: `Workspace exceeds pre-warm limits (${valve.totalFiles} files, ${valve.totalBytes} bytes).`,
            };

          const ancestor = new Map<string, LocalMirrorEntrySnapshot>();

          const hydrated = await packHydrator.hydrateWorkspace({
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
            filterOverrides: appliedFilter,
            sendFilterQueryParams: appliedFilter ? input.filterOverrides !== undefined : undefined,
          });

          if (signal.aborted || (!hydrated.ok && hydrated.code === "cancelled"))
            return { status: "cancelled" };

          if (!hydrated.ok) return { status: "failed", reason: hydrated.message };
          await writeJsonAtomic(
            paths.ancestorDbPath,
            paths.stagingDirPath,
            {
              version: 1,
              environmentId: input.environmentId,
              workspaceRoot: input.workspaceRoot,
              entries: Object.fromEntries(ancestor),
            },
            platform,
          );

          if (signal.aborted) return { status: "cancelled" };
          await options.standbyPool
            .warmStandby({
              projectId: input.projectId,
              environmentId: input.environmentId,
              sourceWorkspaceRoot: input.workspaceRoot,
              sourceLocalPath: paths.localPath,
              ancestor,
              baseCommitSha: input.baseCommitSha,
            })
            .catch(() => false);
          await Promise.resolve(
            options.onProjectPrewarmed?.({
              ...input,
              localPath: paths.localPath,
              ancestorMetaPath: NodePath.dirname(paths.ancestorDbPath),
              conflictDirPath: paths.conflictDirPath,
              sizeBytes: estimateAncestorBytes(ancestor),
            }),
          ).catch(() => undefined);

          return { status: "warmed" };
        },
      });
    },
    prewarmWorktree: async (
      input: C.DesktopLocalMirrorPrewarmWorktreeInput,
    ): Promise<C.DesktopLocalMirrorPrewarmResult> => {
      const check = await checkWarmOrDisabled(input);

      if ("skip" in check) return check.skip;

      return scheduler.scheduleWorktreePrewarm({
        key: `worktree:${input.environmentId}\0${input.projectId}\0${input.workspaceRoot}`,
        ...input,
        run: async (signal): Promise<C.DesktopLocalMirrorPrewarmResult> => {
          if (signal.aborted) return { status: "cancelled" };

          const res = await options.standbyPool.prewarmWorktreeDelta({
            ...input,
            signal,
            fallbackSibling: options.findCleanSiblingForProject?.(
              input.environmentId,
              input.projectId,
            ),
            fetchDelta: async (deltaReq, reqSignal) =>
              pace(
                await options.authedFetch({
                  environmentId: input.environmentId,
                  method: "POST",
                  path: C.LOCAL_MIRROR_WORKTREE_DELTA_ROUTE,
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify(deltaReq),
                  signal: reqSignal,
                }),
                reqSignal,
              ),
          });

          return res.status === "failed"
            ? { status: "failed", reason: res.reason }
            : { status: res.status };
        },
      });
    },
    cancelPrewarm: (input?: C.DesktopLocalMirrorCancelPrewarmInput) =>
      scheduler.cancel(input ? { ...input } : { kind: "all" }),
    setEnabled,
    isEnabled: () => scheduler.isEnabled(),
    dispose: () => setEnabled(false),
  };
}
