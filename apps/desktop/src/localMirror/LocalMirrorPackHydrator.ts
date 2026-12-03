// @effect-diagnostics globalFetch:off globalDate:off nodeBuiltinImport:off -- Runs inside the Electron UtilityProcess sync engine for 4-stream H2/H3 pack hydration.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as C from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Filter from "@t3tools/shared/localMirrorFilter";
import * as FsT from "@t3tools/shared/localMirrorFsTranslation";
import * as Gate from "@t3tools/shared/localMirrorLaunchGate";
import * as Pack from "@t3tools/shared/localMirrorPack";
import type { LocalMirrorEntrySnapshot } from "@t3tools/shared/localMirrorReconcile";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { resolveWorkspaceMirrorChildPath as childPath } from "./LocalMirrorCacheLayout.ts";
import type { LocalMirrorDiagnostics } from "./LocalMirrorDiagnostics.ts";
import * as S from "./localMirrorShared.ts";

const FK = Pack.LOCAL_MIRROR_PACK_FRAME_KIND;
const dec = new TextDecoder();
const decodeMeta = Schema.decodeUnknownOption(Schema.fromJsonString(C.LocalMirrorPackMetaSchema));

const decodeDeletes = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);

const decodeSuppressed = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ suppressedBasePaths: Schema.Array(Schema.String) })),
);

type HydrateError = {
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

type HydrateResult =
  | {
      readonly ok: true;
      readonly launchWave: 0 | 1;
      readonly backgroundSyncing: boolean;
      readonly skippedLargeFiles: number;
      readonly skippedLargeFileEntries: readonly C.LocalMirrorSkippedLargeFile[];
      readonly skippedSymlinks: readonly C.LocalMirrorSkippedSymlink[];
      readonly symlinks: readonly C.LocalMirrorPackSymlinkEntry[];
      readonly totalFiles: number;
      readonly appliedFilter?: C.LocalMirrorFilterOverrides | undefined;
      readonly preservedDir?: string | undefined;
    }
  | HydrateError;

interface OpenSession {
  readonly id: string;
  readonly abort: AbortController;
  readonly preempted: Set<string>;
  openNow: boolean;
  cancelled: boolean;
  readonly onUpdate: () => void;
}

export function createLocalMirrorPackHydrator(options: {
  readonly authedFetch: (i: {
    readonly environmentId: C.EnvironmentId;
    readonly method: "GET";
    readonly path: string;
    readonly signal?: AbortSignal;
  }) => Promise<Response | null>;
  readonly maxConcurrentStreamsPerEnv?: number | undefined;
  readonly onOpenProgress?: ((progress: C.DesktopLocalMirrorOpenProgress) => void) | undefined;
  readonly diagnostics?: LocalMirrorDiagnostics | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly nowMs?: (() => number) | undefined;
}) {
  const platform = options.platform ?? HostProcess.Platform.defaultValue();
  const nowMs = options.nowMs ?? (() => Date.now());
  const cap = Math.max(1, options.maxConcurrentStreamsPerEnv ?? 4);
  const activeStreams = new Map<C.EnvironmentId, number>();
  const streamQueues = new Map<C.EnvironmentId, Array<{ hi: boolean; resolve: () => void }>>();
  const sessions = new Map<string, OpenSession>();
  const sessionsByWs = new Map<string, OpenSession>();
  const bgTasks = new Set<Promise<void>>();
  const wsKeyOf = (envId: C.EnvironmentId, root: string) => `${envId}\0${root}`;

  const acquireStream = async (envId: C.EnvironmentId, hi: boolean) => {
    const cur = activeStreams.get(envId) ?? 0;

    if (cur < cap) activeStreams.set(envId, cur + 1);
    else
      await new Promise<void>((resolve) => {
        const q = streamQueues.get(envId) ?? [];
        streamQueues.set(envId, q);
        const i = hi ? q.findIndex((w) => !w.hi) : -1;

        if (i === -1) q.push({ hi, resolve });
        else q.splice(i, 0, { hi, resolve });
      });

    return () => {
      const next = streamQueues.get(envId)?.shift();

      if (next) return next.resolve();
      const rem = (activeStreams.get(envId) ?? 1) - 1;

      if (rem <= 0) {
        activeStreams.delete(envId);
        streamQueues.delete(envId);
      } else activeStreams.set(envId, rem);
    };
  };

  const trackBg = (p: Promise<void>) => {
    bgTasks.add(p);
    void p.finally(() => bgTasks.delete(p));
  };

  const mapHttpErr = (resp: Response | null, cancelled: boolean): HydrateError =>
    cancelled
      ? S.fail("cancelled", "Workspace open was cancelled.")
      : S.mapHttpStatusError(
          resp?.status ?? null,
          "Remote workspace was not found.",
          `Remote pack transfer failed (HTTP ${resp?.status ?? 0}).`,
        );

  const cancel = (id: string) => {
    const s = sessions.get(id);

    if (!s || s.cancelled) return;
    s.cancelled = true;
    s.abort.abort();
    s.onUpdate();
  };

  const hydrateWorkspace = async (input: {
    readonly openSessionId: string;
    readonly environmentId: C.EnvironmentId;
    readonly workspaceRoot: string;
    readonly localPath: string;
    readonly stagingDirPath: string;
    readonly ancestor: Map<string, LocalMirrorEntrySnapshot>;
    readonly target?: Gate.LocalMirrorEditorLaunchTarget | undefined;
    readonly caseSensitive?: boolean | undefined;
    readonly supportsExecBit?: boolean | undefined;
    readonly renameOptions?: FsT.RenameWithRetryOptions | undefined;
    readonly filterOverrides?: C.LocalMirrorFilterOverrides | undefined;
    readonly sendFilterQueryParams?: boolean | undefined;
    readonly preflightWarmWave1Shards?: number | undefined;
    readonly preserveExistingDirTo?: string | undefined;
    readonly onFileBlobHydrated?:
      | ((sha256: string, bytes: Uint8Array) => void | Promise<void>)
      | undefined;
    readonly onCaseCollision?:
      | ((c: {
          readonly relativePath: string;
          readonly collidingPath: string;
          readonly isDir: boolean;
          readonly bytes?: Uint8Array | undefined;
          readonly sha256?: string | undefined;
          readonly executable?: boolean | undefined;
        }) => void | Promise<void>)
      | undefined;
    readonly onBackgroundComplete?: (() => void | Promise<void>) | undefined;
    readonly onBackgroundError?: ((message: string) => void) | undefined;
    readonly stopAfterWave1?: boolean | undefined;
    readonly signal?: AbortSignal | undefined;
    readonly emitProgress?: boolean | undefined;
  }): Promise<HydrateResult> => {
    if (input.signal?.aborted) return mapHttpErr(null, true);
    const target = input.target ?? {};
    const caseSensitive = input.caseSensitive ?? true;
    const supportsExec = input.supportsExecBit ?? platform !== "win32";
    const retryOpts: FsT.RenameWithRetryOptions = { ...input.renameOptions, platform };
    const editorClass = Gate.classifyLocalMirrorEditorProfile(target);
    const abort = new AbortController();

    const [preempted, suppressed, overlayWritten, createdStageDirs] = [
      new Set<string>(),
      new Set<string>(),
      new Set<string>(),
      new Set<string>(),
    ];

    let filter = input.filterOverrides
      ? Filter.normalizeLocalMirrorFilterOverrides(input.filterOverrides)
      : undefined;

    const wsKey = wsKeyOf(input.environmentId, input.workspaceRoot);
    const stageDir = NodePath.join(input.stagingDirPath, `.stage-${NodeCrypto.randomUUID()}`);
    await S.mkdirp(stageDir);
    createdStageDirs.add(stageDir);

    if (platform !== "win32") await NodeFSP.chmod(stageDir, 0o700);
    let rootPhase: "staging" | "renaming" | "live" = "staging";
    let [stageWrites, syncBatch] = [0, 0];
    let wakeStageDrain: (() => void) | null = null;
    let wakeRename!: () => void;
    const renameDone = new Promise<void>((r) => void (wakeRename = r));
    let packMeta: C.LocalMirrorPackMeta | null = null;
    const getMeta = (): C.LocalMirrorPackMeta | null => packMeta;

    let [expectedRev, preservedDir, appliedFilter]: [
      number | undefined,
      string | undefined,
      C.LocalMirrorFilterOverrides | undefined,
    ] = [undefined, undefined, undefined];

    let [
      skippedLarge,
      totalFiles,
      completedFiles,
      cachedBlobs,
      w0Bytes,
      w1Total,
      w1Bytes,
      w1Start,
    ] = [0, 0, 0, 0, 0, 0, 0, 0];

    let [w0Done, w1Done, legacyCombined, gateResolved] = [false, false, false, false];
    const w0Start = nowMs();
    let w0Rate: number | undefined;
    let resolveGate!: (o: "launch-0" | "launch-1" | "cancelled") => void;

    const gatePromise = new Promise<"launch-0" | "launch-1" | "cancelled">(
      (r) => void (resolveGate = r),
    );

    const emitProgress = (
      phase: C.DesktopLocalMirrorOpenProgress["phase"],
      etaMs: number | null,
      d?: Gate.LocalMirrorLaunchGateDecision,
    ) => {
      if (options.onOpenProgress && input.emitProgress !== false)
        options.onOpenProgress({
          openSessionId: input.openSessionId,
          environmentId: input.environmentId,
          workspaceRoot: input.workspaceRoot,
          phase,
          wave0Complete: w0Done,
          wave1Complete: w1Done,
          completedFiles,
          totalFiles,
          wave1BytesReceived: w1Bytes,
          wave1TotalBytes: w1Total,
          etaMs,
          editorClass,
          isSlowWan: d?.isSlowWan ?? false,
          showProgressUi: d?.showProgressUi ?? false,
          canOpenNow: d?.canOpenNow ?? false,
        });
    };

    const etaMs = () =>
      w1Done
        ? 0
        : Gate.estimateWave1EtaMs({
            wave1TotalBytes: w1Total,
            wave1ReceivedBytes: w1Bytes,
            elapsedMs: w1Start > 0 ? Math.max(0, nowMs() - w1Start) : 0,
            observedBytesPerSec: w0Rate,
          });

    const evalGate = () => {
      if (gateResolved) return;

      if (session.cancelled) return ((gateResolved = true), resolveGate("cancelled"));
      const eta = etaMs();

      const d = Gate.evaluateLocalMirrorLaunchGate({
        target,
        wave0Complete: w0Done,
        wave1Complete: w1Done,
        wave1EtaMs: eta,
        openNowOverride: session.openNow,
      });

      if (d.action === "launch") {
        gateResolved = true;
        emitProgress("launching", eta, d);

        return resolveGate(d.launchWave === 0 ? "launch-0" : "launch-1");
      }

      emitProgress(w0Done ? "wave1" : "wave0", eta, d);
    };

    const session: OpenSession = {
      id: input.openSessionId,
      abort,
      preempted,
      openNow: false,
      cancelled: false,
      onUpdate: evalGate,
    };

    sessions.set(session.id, session);
    sessionsByWs.set(wsKey, session);
    const onAbort = () => cancel(session.id);
    input.signal?.addEventListener("abort", onAbort, { once: true });

    const finishSession = () => {
      input.signal?.removeEventListener("abort", onAbort);
      sessions.delete(session.id);

      if (sessionsByWs.get(wsKey) === session) sessionsByWs.delete(wsKey);
    };

    const failClean = async (err: HydrateError): Promise<HydrateError> => {
      emitProgress(err.code === "cancelled" ? "cancelled" : "error", null);
      finishSession();

      if (rootPhase !== "live") await S.rmQuiet(stageDir);

      return err;
    };

    const promote = async () => {
      if (rootPhase === "live") return;

      if (rootPhase === "renaming") return renameDone;
      rootPhase = "renaming";

      if (stageWrites > 0) await new Promise<void>((r) => void (wakeStageDrain = r));
      await S.mkdirp(NodePath.dirname(input.localPath));

      // Audit 3 H2: never rm -rf an existing local mirror on promotion; preserve it in recovery.
      if (await S.pathExists(input.localPath)) {
        const rec =
          input.preserveExistingDirTo ??
          NodePath.join(
            NodePath.dirname(input.stagingDirPath),
            "recovery",
            `preserved-${nowMs()}-${NodeCrypto.randomUUID().slice(0, 8)}`,
          );

        await S.mkdirp(NodePath.dirname(rec));
        await FsT.renameWithRetry(input.localPath, rec, retryOpts);
        preservedDir = rec;
      }

      await FsT.renameWithRetry(stageDir, input.localPath, retryOpts);

      if (platform !== "win32") await NodeFSP.chmod(input.localPath, 0o700).catch(() => undefined);
      rootPhase = "live";
      wakeRename();
    };

    const cacheHydratedBlob = (rec: Pack.LocalMirrorPackDedupRecord) => {
      if (input.onFileBlobHydrated && totalFiles <= 256 && cachedBlobs < 256) {
        cachedBlobs += 1;
        trackBg(
          Promise.resolve(input.onFileBlobHydrated(rec.sha256, rec.bytes)).catch(() => undefined),
        );
      }
    };

    const recordAncestor = (
      norm: string,
      rec: Pack.LocalMirrorPackDedupRecord,
      mtimeMs: number,
      isOverlay: boolean,
    ) => {
      if (isOverlay) overlayWritten.add(norm);
      input.ancestor.set(norm, {
        kind: "file",
        sha256: rec.sha256,
        executable: rec.executable,
        sizeBytes: rec.bytes.byteLength,
        mtimeMs,
      });
      completedFiles += 1;
    };

    const writeRecord = async (kind: number, rec: Pack.LocalMirrorPackDedupRecord) => {
      if (session.cancelled) return;

      const [isOverlay, isBg, isBase] = [
        kind === FK.OVERLAY,
        kind === FK.WAVE2 || kind === FK.WAVE3,
        kind === FK.WAVE0 || kind === FK.WAVE1 || kind === FK.WAVE2 || kind === FK.WAVE3,
      ];

      const valid: string[] = [];

      for (const rel of rec.paths) {
        if (Filter.isExcludedLocalMirrorPath(rel, filter)) continue;
        const c = childPath(input.localPath, rel);

        if (!c.ok) continue;
        const norm = c.normalizedRelativePath;

        if (
          (isBg && preempted.has(norm)) ||
          (isBase && (suppressed.has(norm) || overlayWritten.has(norm)))
        )
          continue;

        if (!caseSensitive) {
          const col =
            FsT.findCaseCollidingSibling(norm, input.ancestor.keys()) ??
            FsT.findCaseCollidingSibling(norm, valid);

          if (col !== null) {
            await input.onCaseCollision?.({
              relativePath: norm,
              collidingPath: col,
              isDir: false,
              bytes: rec.bytes,
              sha256: rec.sha256,
              executable: rec.executable,
            });
            continue;
          }
        }

        valid.push(norm);
      }

      if (!valid.length) return;

      if (rootPhase === "renaming") await renameDone;
      const staging = rootPhase === "staging";

      if (staging) stageWrites += 1;

      try {
        const mode = FsT.modeForExecutableBit(rec.executable);

        for (const rel of valid) {
          if (session.cancelled) return;
          let mtimeMs: number;

          if (staging) {
            const abs = NodePath.join(stageDir, ...rel.split("/"));
            const dir = NodePath.dirname(abs);

            if (!createdStageDirs.has(dir)) {
              await S.assertSafeLocalChildPath(stageDir, dir);
              await S.mkdirp(dir);
              createdStageDirs.add(dir);
            }

            if (rec.bytes.byteLength <= 65_536) {
              NodeFS.writeFileSync(abs, rec.bytes, { mode });

              if (rec.executable && supportsExec) NodeFS.chmodSync(abs, mode);

              if (++syncBatch >= 128) {
                syncBatch = 0;
                await new Promise<void>((r) => setImmediate(r));
              }
            } else {
              await NodeFSP.writeFile(abs, rec.bytes, { mode });

              if (rec.executable && supportsExec) await NodeFSP.chmod(abs, mode);
            }

            mtimeMs = nowMs();
          } else {
            const c = childPath(input.localPath, rel);

            if (!c.ok) continue;
            mtimeMs = (
              await S.atomicWriteBytes({
                targetPath: c.localPath,
                stagingDirPath: input.stagingDirPath,
                bytes: rec.bytes,
                executable: rec.executable,
                supportsExecBit: supportsExec,
                platform,
                renameOptions: retryOpts,
                containWithinRoot: input.localPath,
              })
            ).mtimeMs;
          }

          recordAncestor(rel, rec, mtimeMs, isOverlay);
        }

        cacheHydratedBlob(rec);
      } finally {
        if (staging && --stageWrites === 0 && wakeStageDrain) {
          const w = wakeStageDrain;
          wakeStageDrain = null;
          w();
        }
      }
    };

    const streamPack = async (
      wave: C.LocalMirrorPackWaveQuery,
      hi: boolean,
      onBytes: (n: number) => void,
      shard?: number,
      shards?: number,
      includeWave0?: boolean,
    ): Promise<{ readonly ok: true } | HydrateError> => {
      const release = await acquireStream(input.environmentId, hi);

      try {
        if (session.cancelled) return mapHttpErr(null, true);

        const qs = new URLSearchParams({
          workspaceRoot: input.workspaceRoot,
          encoding: "zstd",
          wave,
        });

        if (shard !== undefined) qs.set("shard", String(shard));

        if (shards !== undefined) qs.set("shards", String(shards));

        if (includeWave0) qs.set("includeWave0", "1");

        if (expectedRev !== undefined) qs.set("revision", String(expectedRev));

        if (input.sendFilterQueryParams && filter) {
          for (const g of filter.includeGlobs) qs.append("includeGlob", g);

          for (const g of filter.excludeGlobs) qs.append("excludeGlob", g);
        }

        let resp: Response | null;

        try {
          resp = await options.authedFetch({
            environmentId: input.environmentId,
            method: "GET",
            path: `${C.LOCAL_MIRROR_PACK_ROUTE}?${qs.toString()}`,
            signal: abort.signal,
          });
        } catch (e) {
          return session.cancelled || (e instanceof Error && e.name === "AbortError")
            ? mapHttpErr(null, true)
            : S.fail("sync-failed", e instanceof Error ? e.message : "Failed to fetch pack.");
        }

        if (!resp?.ok) return mapHttpErr(resp, session.cancelled);
        const revHdr = resp.headers.get(C.LOCAL_MIRROR_PACK_REVISION_HEADER)?.trim();
        const rev = revHdr && /^\d+$/.test(revHdr) ? Number(revHdr) : undefined;

        if (rev !== undefined) {
          if (expectedRev === undefined) expectedRev = rev;
          else if (expectedRev !== rev)
            return S.fail(
              "sync-failed",
              `Pack revision changed mid-transfer (${expectedRev} -> ${rev}).`,
            );
        }

        const inFlight = new Set<Promise<void>>();
        let firstErr: Error | null = null;

        const waitWrites = async () => {
          while (inFlight.size) await Promise.all(inFlight);
        };

        const decoder = Pack.createStreamingPackDecoder({
          onControlFrame: async (kind, payload) => {
            if (kind === FK.META) {
              const txt = dec.decode(payload);

              for (const s of Option.getOrNull(decodeSuppressed(txt))?.suppressedBasePaths ?? [])
                suppressed.add(FsT.canonicalizeLocalMirrorPath(s));
              const m = Option.getOrNull(decodeMeta(txt));

              if (!m) return;
              packMeta = m;

              if (m.revision !== undefined && expectedRev === undefined) expectedRev = m.revision;

              if (m.appliedFilter)
                filter = appliedFilter = Filter.normalizeLocalMirrorFilterOverrides(
                  m.appliedFilter,
                );
              [skippedLarge, totalFiles, w1Total] = [
                m.skippedLargeFiles.length,
                m.totalFiles,
                m.wave1WireBytes ?? 0,
              ];
              const root = rootPhase === "staging" ? stageDir : input.localPath;
              const accepted: string[] = [];

              for (const rel of m.prodLeafDirs?.length ? [...m.prodLeafDirs, ...m.dirs] : m.dirs) {
                if (Filter.isExcludedLocalMirrorDirectory(rel, filter)) continue;
                const c = childPath(input.localPath, rel);

                if (!c.ok) continue;

                const col = caseSensitive
                  ? null
                  : FsT.findCaseCollidingSibling(c.normalizedRelativePath, input.ancestor.keys());

                if (col !== null) {
                  await input.onCaseCollision?.({
                    relativePath: c.normalizedRelativePath,
                    collidingPath: col,
                    isDir: true,
                  });
                  continue;
                }

                accepted.push(c.normalizedRelativePath);

                if (!input.ancestor.has(c.normalizedRelativePath))
                  input.ancestor.set(c.normalizedRelativePath, { kind: "dir", mtimeMs: 0 });
              }

              const leaves = Pack.dedupeLeafDirectories(accepted);

              if (root === stageDir) {
                for (const rel of leaves) {
                  const c = childPath(root, rel);

                  if (!c.ok) continue;
                  NodeFS.mkdirSync(c.localPath, { recursive: true, mode: 0o700 });

                  for (
                    let cur = c.localPath;
                    cur !== stageDir && !createdStageDirs.has(cur);
                    cur = NodePath.dirname(cur)
                  )
                    createdStageDirs.add(cur);
                }
              } else {
                await S.runConcurrent(leaves, 32, async (rel) => {
                  const c = childPath(root, rel);

                  if (c.ok) {
                    await S.assertSafeLocalChildPath(root, c.localPath);
                    await S.mkdirp(c.localPath);
                  }
                });
              }
            } else if (kind === FK.OVERLAY_DELETES) {
              const dels = Option.getOrNull(decodeDeletes(dec.decode(payload)));

              if (!dels) return;
              await waitWrites();

              if (rootPhase === "renaming") await renameDone;
              const root = rootPhase === "staging" ? stageDir : input.localPath;

              for (const rel of dels) {
                const c = childPath(root, rel);

                if (!c.ok) continue;
                await S.assertSafeLocalChildPath(root, c.localPath).catch(() => null);
                await NodeFSP.unlink(c.localPath).catch(() => undefined);
                input.ancestor.delete(c.normalizedRelativePath);
                overlayWritten.add(c.normalizedRelativePath);
              }
            }
          },
          onRecord: (kind, record) => {
            if (wave === "0" && kind === FK.WAVE1) legacyCombined = true;

            if (firstErr) return;

            // Zero-Promise fast path for small staging files (Wave 0+1 launch path).
            if (
              rootPhase === "staging" &&
              !session.cancelled &&
              caseSensitive &&
              record.bytes.byteLength <= 65_536 &&
              record.paths.every((p) => /^[\x00-\x7f]+$/.test(p))
            ) {
              const isOverlay = kind === FK.OVERLAY;
              const mode = FsT.modeForExecutableBit(record.executable);
              const ts = nowMs();

              for (const rel of record.paths) {
                if (Filter.isExcludedLocalMirrorPath(rel, filter)) continue;
                const c = childPath(stageDir, rel);

                if (!c.ok) continue;
                const norm = c.normalizedRelativePath;

                if (!isOverlay && (suppressed.has(norm) || overlayWritten.has(norm))) continue;
                const dir = NodePath.dirname(c.localPath);

                if (!createdStageDirs.has(dir)) {
                  NodeFS.mkdirSync(dir, { recursive: true, mode: 0o700 });
                  createdStageDirs.add(dir);
                }

                NodeFS.writeFileSync(c.localPath, record.bytes, { mode });

                if (record.executable && supportsExec) NodeFS.chmodSync(c.localPath, mode);
                recordAncestor(norm, record, ts, isOverlay);
              }

              cacheHydratedBlob(record);

              if (++syncBatch >= 256) {
                syncBatch = 0;

                return new Promise<void>((r) => setImmediate(r));
              }

              return;
            }

            return (async () => {
              while (inFlight.size >= 24) await Promise.race(inFlight);

              if (firstErr) return;

              const p = writeRecord(kind, record)
                .catch((e) => void (firstErr ??= e instanceof Error ? e : new Error(String(e))))
                .finally(() => inFlight.delete(p));

              inFlight.add(p);
            })();
          },
        });

        try {
          const finished = await S.readResponseChunks(
            resp,
            async (chunk) => (onBytes(chunk.byteLength), await decoder.push(chunk)),
            () => session.cancelled,
          );

          if (!finished) {
            await waitWrites();

            return mapHttpErr(null, true);
          }

          await decoder.finish();
          await waitWrites();

          if (firstErr) throw firstErr;

          return { ok: true };
        } catch (e) {
          return session.cancelled || (e instanceof Error && e.name === "AbortError")
            ? mapHttpErr(null, true)
            : S.fail(
                "sync-failed",
                e instanceof Error ? e.message : "Failed to decode pack stream.",
              );
        }
      } finally {
        release();
      }
    };

    const okResult = (launchWave: 0 | 1, backgroundSyncing: boolean): HydrateResult => ({
      ok: true,
      launchWave,
      backgroundSyncing,
      skippedLargeFiles: skippedLarge,
      skippedLargeFileEntries: getMeta()?.skippedLargeFiles ?? [],
      skippedSymlinks: getMeta()?.skippedSymlinks ?? [],
      symlinks: getMeta()?.symlinks ?? [],
      totalFiles,
      appliedFilter,
      preservedDir,
    });

    const finishImmediate = async (): Promise<HydrateResult> => {
      await promote();
      emitProgress("complete", 0);
      finishSession();
      await input.onBackgroundComplete?.();

      return okResult(1, false);
    };

    const fetchWave1Shards = (shards: number, pipelined: boolean) =>
      Promise.all(
        Array.from({ length: shards }, (_, i) =>
          streamPack(
            "1",
            pipelined && i === 0,
            (n) => ((w1Bytes += n), evalGate()),
            i,
            shards,
            pipelined && i === 0,
          ),
        ),
      ).then((results) => {
        const bad = results.find((r) => !r.ok);

        if (bad && !bad.ok) {
          if (!gateResolved) {
            gateResolved = true;
            resolveGate("cancelled");
          }

          return bad;
        }

        if (pipelined) {
          const wc = getMeta()?.waveCounts;
          hasW2 = !input.stopAfterWave1 && (wc === undefined || (wc[2] ?? 0) > 0);
          hasW3 = !input.stopAfterWave1 && (wc === undefined || (wc[3] ?? 0) > 0);
          w0Done = true;
        }

        w1Done = true;
        options.diagnostics?.recordWaveTiming(1, Math.max(0, nowMs() - w1Start), {
          bytesTransferred: w1Bytes,
        });
        evalGate();

        return { ok: true as const };
      });

    let [hasW2, hasW3] = [!input.stopAfterWave1, !input.stopAfterWave1];
    let wave1Promise: Promise<{ readonly ok: true } | HydrateError>;
    const warmShards = input.preflightWarmWave1Shards;

    if (warmShards !== undefined && warmShards >= 1 && warmShards <= cap) {
      w1Start = w0Start;
      emitProgress("wave0", null);
      wave1Promise = fetchWave1Shards(warmShards, true);
    } else {
      emitProgress("wave0", null);
      const w0 = await streamPack("0", true, (n) => void (w0Bytes += n));

      if (!w0.ok) return failClean(w0);
      const w0Ms = Math.max(0, nowMs() - w0Start);
      options.diagnostics?.recordWaveTiming(0, w0Ms, { bytesTransferred: w0Bytes });

      if (w0Bytes > 0 && w0Ms > 0) w0Rate = (w0Bytes * 1000) / w0Ms;
      w0Done = true;
      const meta0 = getMeta();

      if (legacyCombined || meta0?.wave1Shards === undefined) {
        if (session.cancelled) return failClean(mapHttpErr(null, true));
        w1Done = true;
        options.diagnostics?.recordPackComplete(w0Ms, {
          fileCount: totalFiles,
          skippedLargeFiles: skippedLarge,
        });

        return finishImmediate();
      }

      const wc = meta0.waveCounts;
      const hasW1 = wc === undefined || (wc[1] ?? 0) > 0;
      hasW2 = !input.stopAfterWave1 && (wc === undefined || (wc[2] ?? 0) > 0);
      hasW3 = !input.stopAfterWave1 && (wc === undefined || (wc[3] ?? 0) > 0);

      if (!hasW1) w1Done = true;
      evalGate();
      w1Start = nowMs();
      wave1Promise = hasW1
        ? fetchWave1Shards(meta0.wave1Shards ?? C.LOCAL_MIRROR_DEFAULT_WAVE1_SHARDS, false)
        : Promise.resolve({ ok: true as const });
    }

    const resolveW1Fail = (o: { readonly ok: true } | HydrateError): HydrateError =>
      session.cancelled
        ? S.fail("cancelled", "Workspace open was cancelled.")
        : !o.ok
          ? o
          : S.fail("sync-failed", "Workspace pack transfer failed.");

    const gate = await gatePromise;

    if (gate === "cancelled" || session.cancelled)
      return failClean(resolveW1Fail(await wave1Promise));

    if (input.stopAfterWave1) {
      const w1 = await wave1Promise;

      return session.cancelled || !w1.ok ? failClean(resolveW1Fail(w1)) : finishImmediate();
    }

    await promote();
    const bgSync = !w1Done || hasW2 || hasW3;
    emitProgress(bgSync ? "background" : "complete", bgSync ? etaMs() : 0);
    trackBg(
      (async () => {
        try {
          const w1 = await wave1Promise;

          if (!w1.ok && !session.cancelled) input.onBackgroundError?.(w1.message);

          for (const [w, on] of [
            ["2", hasW2],
            ["3", hasW3],
          ] as const) {
            if (session.cancelled || !on) continue;
            const t0 = nowMs();
            let bytes = 0;
            const r = await streamPack(w, false, (n) => void (bytes += n));

            if (!r.ok && !session.cancelled) input.onBackgroundError?.(r.message);
            else if (r.ok)
              options.diagnostics?.recordWaveTiming(w === "2" ? 2 : 3, Math.max(0, nowMs() - t0), {
                bytesTransferred: bytes,
              });
          }

          if (!session.cancelled) {
            options.diagnostics?.recordPackComplete(Math.max(0, nowMs() - w0Start), {
              fileCount: totalFiles,
              skippedLargeFiles: skippedLarge,
            });
            emitProgress("complete", 0);
            await input.onBackgroundComplete?.();
          }
        } finally {
          finishSession();
        }
      })(),
    );

    return okResult(gate === "launch-0" ? 0 : 1, bgSync);
  };

  return {
    hydrateWorkspace,
    cancel,
    cancelWorkspace: (envId: C.EnvironmentId, root: string) => {
      const s = sessionsByWs.get(wsKeyOf(envId, root));

      if (s) cancel(s.id);
    },
    openNow: (id: string) => {
      const s = sessions.get(id);

      if (s && !s.cancelled) {
        s.openNow = true;
        s.onUpdate();
      }
    },
    runPriorityFetch: async <T>(
      envId: C.EnvironmentId,
      root: string,
      rel: string,
      fn: () => Promise<T>,
    ) => {
      sessionsByWs.get(wsKeyOf(envId, root))?.preempted.add(FsT.canonicalizeLocalMirrorPath(rel));
      const release = await acquireStream(envId, true);

      try {
        return await fn();
      } finally {
        release();
      }
    },
    awaitBackgroundWork: async () => {
      while (bgTasks.size > 0) await Promise.all(bgTasks);
    },
    cancelAll: () => {
      for (const id of sessions.keys()) cancel(id);
    },
  };
}
