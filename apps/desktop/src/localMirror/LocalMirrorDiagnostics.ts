// oxlint-disable effecttsgo/global-date -- Runs inside the Electron UtilityProcess worker outside the Effect runtime.
import type * as C from "@t3tools/contracts/ipc";
import type * as Types from "effect/Types";
import { assignDefined } from "./localMirrorShared.ts";

const DEFAULT_LOCAL_MIRROR_DIAGNOSTICS_CAPACITY = 200;
const WAVE_KEYS = ["wave0Ms", "wave1Ms", "wave2Ms", "wave3Ms"] as const;

const num = (v: number | undefined, trunc = false) =>
  v !== undefined && Number.isFinite(v)
    ? Math.max(0, trunc ? Math.trunc(v) : Math.round(v * 100) / 100)
    : undefined;

const emptyWaves = (): Types.Mutable<C.DesktopLocalMirrorWaveTimings> => ({
  wave0Ms: null,
  wave1Ms: null,
  wave2Ms: null,
  wave3Ms: null,
  totalMs: null,
});

export function createLocalMirrorDiagnostics(opts?: {
  readonly capacity?: number;
  readonly nowMs?: () => number;
}) {
  const cap = Math.max(1, Math.trunc(opts?.capacity ?? DEFAULT_LOCAL_MIRROR_DIAGNOSTICS_CAPACITY));
  const nowMs = opts?.nowMs ?? (() => Date.now());
  const ring: C.DesktopLocalMirrorDiagnosticsEntry[] = [];
  let [nextId, recorded, dropped, echoes, overflows, rttSum, rttN] = [1, 0, 0, 0, 0, 0, 0];
  let lastRttMs: number | null = null;
  let lastWaves: Types.Mutable<C.DesktopLocalMirrorWaveTimings> | null = null;

  const record = (i: Omit<C.DesktopLocalMirrorDiagnosticsEntry, "id" | "timestampMs">) => {
    const rtt = num(i.rttMs);

    if (rtt !== undefined) [lastRttMs, rttSum, rttN] = [rtt, rttSum + rtt, rttN + 1];

    if (i.kind === "echo-absorbed") echoes += 1;
    else if (i.kind === "watcher-overflow") overflows += 1;
    ring.push(
      assignDefined<Types.Mutable<C.DesktopLocalMirrorDiagnosticsEntry>>(
        { id: nextId++, timestampMs: nowMs(), kind: i.kind },
        {
          durationMs: num(i.durationMs),
          rttMs: rtt,
          wave: i.wave,
          fileCount: num(i.fileCount, true),
          bytesTransferred: num(i.bytesTransferred, true),
          skippedLargeFiles: num(i.skippedLargeFiles, true),
          conflictCount: num(i.conflictCount, true),
          reason: i.reason,
        },
      ),
    );

    if (ring.length > cap) void (ring.shift(), (dropped += 1));
    recorded += 1;
  };

  return {
    record,
    recordWaveTiming: (
      wave: 0 | 1 | 2 | 3,
      ms: number,
      meta?: { readonly fileCount?: number; readonly bytesTransferred?: number },
    ) => {
      const v = num(ms) ?? 0;

      if (!lastWaves || wave === 0) lastWaves = emptyWaves();
      lastWaves[WAVE_KEYS[wave]] = v;
      record({ kind: "wave-complete", wave, durationMs: v, ...meta });
    },
    recordPackComplete: (
      ms: number,
      meta?: {
        readonly fileCount?: number;
        readonly bytesTransferred?: number;
        readonly skippedLargeFiles?: number;
      },
    ) => {
      const v = num(ms) ?? 0;
      (lastWaves ??= emptyWaves()).totalMs = v;
      record({ kind: "pack-hydrate", durationMs: v, ...meta });
    },
    recordEchoAbsorbed: () => record({ kind: "echo-absorbed" }),
    recordWatcherOverflow: (reason: "backpressure" | "watcher_overflow" | "watcher_error") =>
      record({ kind: "watcher-overflow", reason }),
    snapshot: (
      l: Pick<
        C.DesktopLocalMirrorDiagnosticsSnapshot,
        | "activeMirrorCount"
        | "activeSingleFileCount"
        | "activeConflictCount"
        | "totalSkippedLargeFiles"
      >,
    ): C.DesktopLocalMirrorDiagnosticsSnapshot => ({
      capacity: cap,
      recordedCount: recorded,
      droppedCount: dropped,
      activeMirrorCount: num(l.activeMirrorCount, true) ?? 0,
      activeSingleFileCount: num(l.activeSingleFileCount, true) ?? 0,
      activeConflictCount: num(l.activeConflictCount, true) ?? 0,
      totalSkippedLargeFiles: num(l.totalSkippedLargeFiles, true) ?? 0,
      echoesAbsorbed: echoes,
      watcherOverflows: overflows,
      lastRttMs,
      avgRttMs: rttN > 0 ? Math.round((rttSum / rttN) * 100) / 100 : null,
      lastWaveTimings: lastWaves ? { ...lastWaves } : null,
      entries: ring.map((e) => ({ ...e })),
    }),
  };
}

export type LocalMirrorDiagnostics = ReturnType<typeof createLocalMirrorDiagnostics>;
