// oxlint-disable effecttsgo/global-date, effecttsgo/node-builtin-import -- Runs inside the Electron UtilityProcess sync engine for 4-stream H2/H3 pack hydration.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { DesktopLocalMirrorOpenProgress } from "@t3tools/contracts/ipc";
import * as C from "@t3tools/contracts/localMirror";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Filter from "@t3tools/shared/localMirrorFilter";
import * as FsT from "@t3tools/shared/localMirrorFsTranslation";
import * as Gate from "@t3tools/shared/localMirrorLaunchGate";
import * as Pack from "@t3tools/shared/localMirrorPack";
import type { LocalMirrorEntrySnapshot } from "@t3tools/shared/localMirrorReconcile";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { LocalMirrorDiagnostics } from "./LocalMirrorDiagnostics.ts";
import * as S from "./localMirrorShared.ts";

const { join, dirname } = NodePath;
const { resolveWorkspaceMirrorChildPath: childPath, decJson } = S;
const FK = Pack.LOCAL_MIRROR_PACK_FRAME_KIND;
const dec = new TextDecoder();
const decodeMeta = decJson(C.LocalMirrorPackMetaSchema);
const decodeDeletes = decJson(Schema.Array(Schema.String));

const decodeSuppressed = decJson(
  Schema.Struct({ suppressedBasePaths: Schema.Array(Schema.String) }),
);

const isAbort = (e: Error | string) => e instanceof Error && e.name === "AbortError";
const wsKeyOf = (e: EnvironmentId, r: string) => `${e}\0${r}`;

const mapErr = (resp: Response | null, cancelled: boolean) =>
  cancelled
    ? S.fail("cancelled" as const, "Workspace open was cancelled.")
    : S.mapHttpStatusError(
        resp?.status ?? null,
        "Remote workspace not found.",
        `Pack transfer failed (HTTP ${resp?.status ?? 0}).`,
      );

type Opt<T> = { readonly [K in keyof T]?: T[K] | undefined };

type HydrateErr = ReturnType<typeof mapErr>;

type DedupRec = Pack.LocalMirrorPackDedupRecord;

type Collision = {
  readonly relativePath: string;
  readonly collidingPath: string;
  readonly isDir: boolean;
} & Opt<{ bytes: Uint8Array; sha256: string; executable: boolean }>;

type HydrateOpts = Opt<{
  target: Gate.LocalMirrorEditorLaunchTarget;
  caseSensitive: boolean;
  supportsExecBit: boolean;
  renameOptions: FsT.RenameWithRetryOptions;
  filterOverrides: C.LocalMirrorFilterOverrides;
  sendFilterQueryParams: boolean;
  preflightWarmWave1Shards: number;
  preserveExistingDirTo: string;
  onFileBlobHydrated: (sha256: string, bytes: Uint8Array) => void | Promise<void>;
  onCaseCollision: (c: Collision) => void | Promise<void>;
  onBackgroundComplete: () => void | Promise<void>;
  onBackgroundError: (message: string) => void;
  stopAfterWave1: boolean;
  signal: AbortSignal;
  emitProgress: boolean;
}>;

export function createLocalMirrorPackHydrator(
  opts: { readonly authedFetch: S.RawFetchFn } & Opt<{
    maxConcurrentStreamsPerEnv: number;
    onOpenProgress: (p: DesktopLocalMirrorOpenProgress) => void;
    diagnostics: LocalMirrorDiagnostics;
    platform: NodeJS.Platform;
    nowMs: () => number;
  }>,
) {
  const [plat, nowMs, cap, diag] = [
    opts.platform ?? HostProcess.Platform.defaultValue(),
    opts.nowMs ?? (() => Date.now()),
    Math.max(1, opts.maxConcurrentStreamsPerEnv ?? 4),
    opts.diagnostics,
  ];

  const [active, queues] = [
    new Map<EnvironmentId, number>(),
    new Map<EnvironmentId, Array<{ hi: boolean; resolve: () => void }>>(),
  ];

  const sessions = new Map<
    string,
    {
      id: string;
      abort: AbortController;
      preempted: Set<string>;
      openNow: boolean;
      cancelled: boolean;
      onUpdate: () => void;
    }
  >();

  const [byWs, bgTasks] = [
    new Map<string, { id: string; preempted: Set<string> }>(),
    new Set<Promise<void>>(),
  ];

  const acquire = async (envId: EnvironmentId, hi: boolean) => {
    const cur = active.get(envId) ?? 0;

    if (cur < cap) active.set(envId, cur + 1);
    else
      await new Promise<void>((resolve) => {
        const q = queues.get(envId) ?? [];
        queues.set(envId, q);
        const i = hi ? q.findIndex((w) => !w.hi) : -1;
        void (i === -1 ? q.push({ hi, resolve }) : q.splice(i, 0, { hi, resolve }));
      });

    return () => {
      const next = queues.get(envId)?.shift();

      if (next) return next.resolve();
      const rem = (active.get(envId) ?? 1) - 1;
      void (rem <= 0 ? (active.delete(envId), queues.delete(envId)) : active.set(envId, rem));
    };
  };

  const trackBg = (p: Promise<void>) => void (bgTasks.add(p), p.finally(() => bgTasks.delete(p)));

  const cancel = (id: string) => {
    const s = sessions.get(id);
    void (s && !s.cancelled && ((s.cancelled = true), s.abort.abort(), s.onUpdate()));
  };

  const preempt = (e: EnvironmentId, r: string, rel: string) =>
    void byWs.get(wsKeyOf(e, r))?.preempted.add(FsT.canonicalizeLocalMirrorPath(rel));

  const hydrateWorkspace = async (
    sid: string,
    envId: EnvironmentId,
    wsRoot: string,
    dir: string,
    stgRoot: string,
    anc: Map<string, LocalMirrorEntrySnapshot>,
    inp: HydrateOpts = {},
  ) => {
    if (inp.signal?.aborted) return mapErr(null, true);

    const [target, caseSens, execBit] = [
      inp.target ?? {},
      inp.caseSensitive ?? true,
      inp.supportsExecBit ?? plat !== "win32",
    ];

    const retryOpts: FsT.RenameWithRetryOptions = { ...inp.renameOptions, platform: plat };

    const [editorClass, abort, wsKey] = [
      Gate.classifyLocalMirrorEditorProfile(target),
      new AbortController(),
      wsKeyOf(envId, wsRoot),
    ];

    const [preempted, suppressed, ovSet, stgDirs] = [
      new Set<string>(),
      new Set<string>(),
      new Set<string>(),
      new Set<string>(),
    ];

    let filter = inp.filterOverrides
      ? Filter.normalizeLocalMirrorFilterOverrides(inp.filterOverrides)
      : undefined;

    const stageDir = join(stgRoot, `.stage-${NodeCrypto.randomUUID()}`);
    await S.mkdirp(stageDir);
    void (stgDirs.add(stageDir), plat !== "win32" && (await NodeFSP.chmod(stageDir, 0o700)));

    let phase: "staging" | "renaming" | "live" = "staging";
    let [stageWrites, syncBatch] = [0, 0];
    let wakeDrain: (() => void) | null = null;
    let wakeRename!: () => void;
    const renameDone = new Promise<void>((r) => void (wakeRename = r));
    let packMeta: C.LocalMirrorPackMeta | null = null;
    const getMeta = (): C.LocalMirrorPackMeta | null => packMeta;

    let [expectedRev, preservedDir, appliedFilter, w0Rate]: [
      number | undefined,
      string | undefined,
      C.LocalMirrorFilterOverrides | undefined,
      number | undefined,
    ] = [undefined, undefined, undefined, undefined];

    let [skippedLarge, totalFiles, completedFiles, cachedBlobs] = [0, 0, 0, 0];
    let [w0Bytes, w1Total, w1Bytes, w1Start] = [0, 0, 0, 0];
    let [w0Done, w1Done, legacyCombined, gateResolved] = [false, false, false, false];
    const w0Start = nowMs();
    let resolveGate!: (o: "launch-0" | "launch-1" | "cancelled") => void;

    const gatePromise = new Promise<"launch-0" | "launch-1" | "cancelled">(
      (r) => void (resolveGate = r),
    );

    const emitProg = (
      ph: DesktopLocalMirrorOpenProgress["phase"],
      etaMs: number | null,
      d?: Gate.LocalMirrorLaunchGateDecision,
    ) =>
      void (
        opts.onOpenProgress &&
        inp.emitProgress !== false &&
        opts.onOpenProgress({
          openSessionId: sid,
          environmentId: envId,
          workspaceRoot: wsRoot,
          phase: ph,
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
        })
      );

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
      else if (ses.cancelled) return void ((gateResolved = true), resolveGate("cancelled"));
      const eta = etaMs();

      const d = Gate.evaluateLocalMirrorLaunchGate({
        target,
        wave0Complete: w0Done,
        wave1Complete: w1Done,
        wave1EtaMs: eta,
        openNowOverride: ses.openNow,
      });

      return d.action === "launch"
        ? void (
            (gateResolved = true),
            emitProg("launching", eta, d),
            resolveGate(d.launchWave === 0 ? "launch-0" : "launch-1")
          )
        : emitProg(w0Done ? "wave1" : "wave0", eta, d);
    };

    const ses = { id: sid, abort, preempted, openNow: false, cancelled: false, onUpdate: evalGate };
    const onAbort = () => cancel(ses.id);
    void (
      sessions.set(ses.id, ses),
      byWs.set(wsKey, ses),
      inp.signal?.addEventListener("abort", onAbort, { once: true })
    );

    const finishSession = () =>
      void (
        inp.signal?.removeEventListener("abort", onAbort),
        sessions.delete(ses.id),
        byWs.get(wsKey) === ses && byWs.delete(wsKey)
      );

    const failClean = async (err: HydrateErr) => (
      emitProg(err.code === "cancelled" ? "cancelled" : "error", null),
      finishSession(),
      phase !== "live" && (await S.rmQuiet(stageDir)),
      err
    );

    const promote = async () => {
      if (phase === "live") return;
      else if (phase === "renaming") return renameDone;
      phase = "renaming";

      if (stageWrites > 0) await new Promise<void>((r) => void (wakeDrain = r));
      await S.mkdirp(dirname(dir));

      // Audit 3 H2: never rm -rf an existing local mirror on promotion; preserve it in recovery.
      if (await S.pathExists(dir)) {
        const rec =
          inp.preserveExistingDirTo ??
          join(
            dirname(stgRoot),
            "recovery",
            `preserved-${nowMs()}-${NodeCrypto.randomUUID().slice(0, 8)}`,
          );

        await S.mkdirp(dirname(rec));
        await FsT.renameWithRetry(dir, rec, retryOpts);
        preservedDir = rec;
      }

      await FsT.renameWithRetry(stageDir, dir, retryOpts);
      void (
        plat !== "win32" && (await NodeFSP.chmod(dir, 0o700).catch(() => undefined)),
        (phase = "live"),
        wakeRename()
      );
    };

    const cacheBlob = (rec: DedupRec) =>
      void (
        inp.onFileBlobHydrated &&
        totalFiles <= 256 &&
        cachedBlobs < 256 &&
        ((cachedBlobs += 1),
        trackBg(
          Promise.resolve(inp.onFileBlobHydrated(rec.sha256, rec.bytes)).catch(() => undefined),
        ))
      );

    const recordAnc = (norm: string, rec: DedupRec, mtimeMs: number, isOv: boolean) => {
      void (isOv && ovSet.add(norm), (completedFiles += 1));
      anc.set(norm, {
        kind: "file",
        sha256: rec.sha256,
        executable: rec.executable,
        sizeBytes: rec.bytes.byteLength,
        mtimeMs,
      });
    };

    const handleMeta = async (payload: Uint8Array) => {
      const txt = dec.decode(payload);
      (Option.getOrNull(decodeSuppressed(txt))?.suppressedBasePaths ?? []).forEach((s) =>
        suppressed.add(FsT.canonicalizeLocalMirrorPath(s)),
      );
      const m = Option.getOrNull(decodeMeta(txt));

      if (!m) return;
      packMeta = m;
      void (m.revision !== undefined && expectedRev === undefined && (expectedRev = m.revision));
      void (
        m.appliedFilter &&
        (filter = appliedFilter = Filter.normalizeLocalMirrorFilterOverrides(m.appliedFilter))
      );
      [skippedLarge, totalFiles, w1Total] = [
        m.skippedLargeFiles.length,
        m.totalFiles,
        m.wave1WireBytes ?? 0,
      ];
      const root = phase === "staging" ? stageDir : dir;
      const accepted: string[] = [];

      for (const rel of m.prodLeafDirs?.length ? [...m.prodLeafDirs, ...m.dirs] : m.dirs) {
        if (Filter.isExcludedLocalMirrorDirectory(rel, filter)) continue;
        const c = childPath(dir, rel);

        if (!c.ok) continue;
        const norm = c.normalizedRelativePath;
        const col = caseSens ? null : FsT.findCaseCollidingSibling(norm, anc.keys());

        if (col !== null) {
          await inp.onCaseCollision?.({ relativePath: norm, collidingPath: col, isDir: true });
          continue;
        }

        void (accepted.push(norm), !anc.has(norm) && anc.set(norm, { kind: "dir", mtimeMs: 0 }));
      }

      const leaves = Pack.dedupeLeafDirectories(accepted);

      if (root === stageDir) {
        for (const rel of leaves) {
          const c = childPath(root, rel);

          if (!c.ok) continue;
          NodeFS.mkdirSync(c.localPath, { recursive: true, mode: 0o700 });

          for (let cur = c.localPath; cur !== stageDir && !stgDirs.has(cur); cur = dirname(cur))
            stgDirs.add(cur);
        }
      } else {
        await S.runConcurrent(leaves, 32, async (rel) => {
          const c = childPath(root, rel);

          if (c.ok)
            void (await S.assertSafeLocalChildPath(root, c.localPath), await S.mkdirp(c.localPath));
        });
      }
    };

    const writeRecord = async (kind: number, rec: DedupRec) => {
      if (ses.cancelled) return;
      const [isOv, isBg] = [kind === FK.OVERLAY, kind === FK.WAVE2 || kind === FK.WAVE3];
      const isBase = kind === FK.WAVE0 || kind === FK.WAVE1 || isBg;
      const valid: string[] = [];

      for (const rel of rec.paths) {
        if (Filter.isExcludedLocalMirrorPath(rel, filter)) continue;
        const c = childPath(dir, rel);

        if (!c.ok) continue;
        const norm = c.normalizedRelativePath;

        if ((isBg && preempted.has(norm)) || (isBase && (suppressed.has(norm) || ovSet.has(norm))))
          continue;

        const col = caseSens
          ? null
          : (FsT.findCaseCollidingSibling(norm, anc.keys()) ??
            FsT.findCaseCollidingSibling(norm, valid));

        if (col !== null) {
          await inp.onCaseCollision?.({
            relativePath: norm,
            collidingPath: col,
            isDir: false,
            bytes: rec.bytes,
            sha256: rec.sha256,
            executable: rec.executable,
          });
          continue;
        }

        valid.push(norm);
      }

      if (!valid.length) return;
      else if (phase === "renaming") await renameDone;
      const staging = phase === "staging";
      void (staging && (stageWrites += 1));

      try {
        const mode = FsT.modeForExecutableBit(rec.executable);

        for (const rel of valid) {
          if (ses.cancelled) return;
          let mtimeMs: number;

          if (staging) {
            const abs = join(stageDir, ...rel.split("/"));
            const d = dirname(abs);

            if (!stgDirs.has(d))
              void (
                await S.assertSafeLocalChildPath(stageDir, d),
                await S.mkdirp(d),
                stgDirs.add(d)
              );
            await NodeFSP.writeFile(abs, rec.bytes, { mode });
            void (rec.executable && execBit && (await NodeFSP.chmod(abs, mode)));
            mtimeMs = nowMs();
          } else {
            const c = childPath(dir, rel);

            if (!c.ok) continue;
            mtimeMs = (
              await S.atomicWriteBytes(
                c.localPath,
                stgRoot,
                rec.bytes,
                plat,
                rec.executable,
                execBit,
                retryOpts,
                dir,
              )
            ).mtimeMs;
          }

          recordAnc(rel, rec, mtimeMs, isOv);
        }

        cacheBlob(rec);
      } finally {
        if (staging && --stageWrites === 0 && wakeDrain) {
          const w = wakeDrain;
          void ((wakeDrain = null), w());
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
    ): Promise<{ readonly ok: true } | HydrateErr> => {
      const release = await acquire(envId, hi);

      try {
        if (ses.cancelled) return mapErr(null, true);
        const qs = new URLSearchParams({ workspaceRoot: wsRoot, encoding: "zstd", wave });
        (
          [
            ["shard", shard],
            ["shards", shards],
            ["includeWave0", includeWave0 ? 1 : undefined],
            ["revision", expectedRev],
          ] as const
        ).forEach(([k, v]) => void (v !== undefined && qs.set(k, String(v))));

        if (inp.sendFilterQueryParams && filter) {
          filter.includeGlobs.forEach((g) => qs.append("includeGlob", g));
          filter.excludeGlobs.forEach((g) => qs.append("excludeGlob", g));
        }

        let resp: Response | null;

        try {
          resp = await opts.authedFetch(
            envId,
            "GET",
            `${C.LOCAL_MIRROR_PACK_ROUTE}?${qs.toString()}`,
            { signal: abort.signal },
          );
        } catch (e) {
          return ses.cancelled || isAbort(e instanceof Error ? e : "")
            ? mapErr(null, true)
            : S.fail("sync-failed", e instanceof Error ? e.message : "Failed to fetch pack.");
        }

        if (!resp?.ok) return mapErr(resp, ses.cancelled);
        const revHdr = resp.headers.get(C.LOCAL_MIRROR_PACK_REVISION_HEADER)?.trim();
        const rev = revHdr && /^\d+$/.test(revHdr) ? Number(revHdr) : undefined;

        if (rev !== undefined) {
          if (expectedRev === undefined) expectedRev = rev;
          else if (expectedRev !== rev)
            return S.fail("sync-failed", `Pack revision changed (${expectedRev} -> ${rev}).`);
        }

        const inFlight = new Set<Promise<void>>();
        let firstErr: Error | null = null;

        const waitWrites = async () => {
          while (inFlight.size) await Promise.all(inFlight);
        };

        const decoder = Pack.createStreamingPackDecoder({
          onControlFrame: async (kind, payload) => {
            if (kind === FK.META) return handleMeta(payload);
            else if (kind !== FK.OVERLAY_DELETES) return;
            const dels = Option.getOrNull(decodeDeletes(dec.decode(payload)));

            if (!dels) return;
            await waitWrites();

            if (phase === "renaming") await renameDone;
            const root = phase === "staging" ? stageDir : dir;

            for (const rel of dels) {
              const c = childPath(root, rel);

              if (!c.ok) continue;
              await S.assertSafeLocalChildPath(root, c.localPath).catch(() => null);
              await NodeFSP.unlink(c.localPath).catch(() => undefined);
              void (anc.delete(c.normalizedRelativePath), ovSet.add(c.normalizedRelativePath));
            }
          },
          onRecord: (kind, rec) => {
            void (wave === "0" && kind === FK.WAVE1 && (legacyCombined = true));

            if (firstErr) return;

            // Zero-Promise fast path for small staging files (Wave 0+1 launch path).
            if (
              phase === "staging" &&
              !ses.cancelled &&
              caseSens &&
              rec.bytes.byteLength <= 65_536 &&
              rec.paths.every((p) => /^[\x00-\x7f]+$/.test(p))
            ) {
              const [isOv, mode, ts] = [
                kind === FK.OVERLAY,
                FsT.modeForExecutableBit(rec.executable),
                nowMs(),
              ];

              for (const rel of rec.paths) {
                if (Filter.isExcludedLocalMirrorPath(rel, filter)) continue;
                const c = childPath(stageDir, rel);

                if (!c.ok) continue;
                const norm = c.normalizedRelativePath;

                if (!isOv && (suppressed.has(norm) || ovSet.has(norm))) continue;
                const d = dirname(c.localPath);
                void (
                  !stgDirs.has(d) &&
                  (NodeFS.mkdirSync(d, { recursive: true, mode: 0o700 }), stgDirs.add(d))
                );
                NodeFS.writeFileSync(c.localPath, rec.bytes, { mode });
                void (rec.executable && execBit && NodeFS.chmodSync(c.localPath, mode));
                recordAnc(norm, rec, ts, isOv);
              }

              cacheBlob(rec);

              return ++syncBatch >= 256
                ? ((syncBatch = 0), new Promise<void>((r) => setImmediate(r)))
                : undefined;
            }

            return (async () => {
              while (inFlight.size >= 24) await Promise.race(inFlight);

              if (firstErr) return;

              const p = writeRecord(kind, rec)
                .catch((e) => void (firstErr ??= e instanceof Error ? e : new Error(String(e))))
                .finally(() => inFlight.delete(p));

              inFlight.add(p);
            })();
          },
        });

        try {
          const ok = await S.readResponseChunks(
            resp,
            async (chunk) => (onBytes(chunk.byteLength), await decoder.push(chunk)),
            () => ses.cancelled,
          );

          if (!ok) return (await waitWrites(), mapErr(null, true));
          await decoder.finish();
          await waitWrites();

          if (firstErr) throw firstErr;

          return { ok: true };
        } catch (e) {
          return ses.cancelled || isAbort(e instanceof Error ? e : "")
            ? mapErr(null, true)
            : S.fail(
                "sync-failed",
                e instanceof Error ? e.message : "Failed to decode pack stream.",
              );
        }
      } finally {
        release();
      }
    };

    const okResult = (launchWave: 0 | 1, backgroundSyncing: boolean) => ({
      ok: true as const,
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

    const finishImmediate = async () => (
      await promote(),
      emitProg("complete", 0),
      finishSession(),
      await inp.onBackgroundComplete?.(),
      okResult(1, false)
    );

    let [hasW2, hasW3] = [!inp.stopAfterWave1, !inp.stopAfterWave1];

    const setBgWaves = (wc?: Readonly<Record<number, number>>) =>
      void (
        (hasW2 = !inp.stopAfterWave1 && (wc === undefined || (wc[2] ?? 0) > 0)),
        (hasW3 = !inp.stopAfterWave1 && (wc === undefined || (wc[3] ?? 0) > 0))
      );

    const fetchWave1 = (shards: number, pipe: boolean) =>
      Promise.all(
        Array.from({ length: shards }, (_, i) =>
          streamPack(
            "1",
            pipe && i === 0,
            (n) => ((w1Bytes += n), evalGate()),
            i,
            shards,
            pipe && i === 0,
          ),
        ),
      ).then((results) => {
        const bad = results.find((r) => !r.ok);

        if (bad && !bad.ok)
          return (!gateResolved && ((gateResolved = true), resolveGate("cancelled")), bad);
        void (pipe && (setBgWaves(getMeta()?.waveCounts), (w0Done = true)), (w1Done = true));
        diag?.recordWaveTiming(1, Math.max(0, nowMs() - w1Start), { bytesTransferred: w1Bytes });

        return (evalGate(), { ok: true as const });
      });

    let wave1Promise: Promise<{ readonly ok: true } | HydrateErr>;
    const warmShards = inp.preflightWarmWave1Shards;
    emitProg("wave0", null);

    if (warmShards !== undefined && warmShards >= 1 && warmShards <= cap) {
      w1Start = w0Start;
      wave1Promise = fetchWave1(warmShards, true);
    } else {
      const w0 = await streamPack("0", true, (n) => void (w0Bytes += n));

      if (!w0.ok) return failClean(w0);
      const w0Ms = Math.max(0, nowMs() - w0Start);
      diag?.recordWaveTiming(0, w0Ms, { bytesTransferred: w0Bytes });
      void (w0Bytes > 0 && w0Ms > 0 && (w0Rate = (w0Bytes * 1000) / w0Ms), (w0Done = true));
      const meta0 = getMeta();

      if (legacyCombined || meta0?.wave1Shards === undefined) {
        if (ses.cancelled) return failClean(mapErr(null, true));
        void (
          (w1Done = true),
          diag?.recordPackComplete(w0Ms, { fileCount: totalFiles, skippedLargeFiles: skippedLarge })
        );

        return finishImmediate();
      }

      const hasW1 = meta0.waveCounts === undefined || (meta0.waveCounts[1] ?? 0) > 0;
      void (
        setBgWaves(meta0.waveCounts),
        !hasW1 && (w1Done = true),
        evalGate(),
        (w1Start = nowMs())
      );
      wave1Promise = hasW1
        ? fetchWave1(meta0.wave1Shards ?? C.LOCAL_MIRROR_DEFAULT_WAVE1_SHARDS, false)
        : Promise.resolve({ ok: true as const });
    }

    const w1Fail = (o: { readonly ok: true } | HydrateErr): HydrateErr =>
      ses.cancelled
        ? S.fail("cancelled", "Workspace open was cancelled.")
        : !o.ok
          ? o
          : S.fail("sync-failed", "Pack transfer failed.");

    const gate = await gatePromise;

    if (gate === "cancelled" || ses.cancelled) return failClean(w1Fail(await wave1Promise));
    else if (inp.stopAfterWave1) {
      const w1 = await wave1Promise;

      return ses.cancelled || !w1.ok ? failClean(w1Fail(w1)) : finishImmediate();
    }

    await promote();
    const bgSync = !w1Done || hasW2 || hasW3;
    emitProg(bgSync ? "background" : "complete", bgSync ? etaMs() : 0);
    trackBg(
      (async () => {
        try {
          const w1 = await wave1Promise;
          void (!w1.ok && !ses.cancelled && inp.onBackgroundError?.(w1.message));

          for (const [w, on] of [
            ["2", hasW2],
            ["3", hasW3],
          ] as const) {
            if (ses.cancelled || !on) continue;
            const t0 = nowMs();
            let bytes = 0;
            const r = await streamPack(w, false, (n) => void (bytes += n));

            if (!r.ok && !ses.cancelled) inp.onBackgroundError?.(r.message);
            else if (r.ok)
              diag?.recordWaveTiming(w === "2" ? 2 : 3, Math.max(0, nowMs() - t0), {
                bytesTransferred: bytes,
              });
          }

          if (!ses.cancelled) {
            diag?.recordPackComplete(Math.max(0, nowMs() - w0Start), {
              fileCount: totalFiles,
              skippedLargeFiles: skippedLarge,
            });
            emitProg("complete", 0);
            await inp.onBackgroundComplete?.();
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
    preempt,
    cancel,
    cancelWorkspace: (e: EnvironmentId, r: string) => {
      const s = byWs.get(wsKeyOf(e, r));
      void (s && cancel(s.id));
    },
    openNow: (id: string) => {
      const s = sessions.get(id);
      void (s && !s.cancelled && ((s.openNow = true), s.onUpdate()));
    },
    runPriorityFetch: async <T>(e: EnvironmentId, r: string, rel: string, fn: () => Promise<T>) => {
      preempt(e, r, rel);
      const release = await acquire(e, true);

      try {
        return await fn();
      } finally {
        release();
      }
    },
    awaitBackgroundWork: async () => {
      while (bgTasks.size > 0) await Promise.all(bgTasks);
    },
    cancelAll: () => [...sessions.keys()].forEach(cancel),
  };
}
