// @effect-diagnostics globalDate:off -- Runs inside the Electron UtilityProcess worker outside the Effect runtime.
import type * as C from "@t3tools/contracts";
import type * as Types from "effect/Types";
import { setIf } from "./localMirrorShared.ts";

export const DEFAULT_LOCAL_MIRROR_DIAGNOSTICS_CAPACITY = 200;

interface RecordInput {
  readonly kind: C.DesktopLocalMirrorDiagnosticsEventKind;
  readonly durationMs?: number;
  readonly rttMs?: number;
  readonly wave?: 0 | 1 | 2 | 3;
  readonly fileCount?: number;
  readonly bytesTransferred?: number;
  readonly skippedLargeFiles?: number;
  readonly conflictCount?: number;
  readonly reason?: C.DesktopLocalMirrorDiagnosticsReason;
}

const num = (v: number | undefined, trunc = false) =>
  v !== undefined && Number.isFinite(v)
    ? Math.max(0, trunc ? Math.trunc(v) : Math.round(v * 100) / 100)
    : undefined;

const WAVE_KEYS = ["wave0Ms", "wave1Ms", "wave2Ms", "wave3Ms"] as const;

const emptyWaves = (): Types.Mutable<C.DesktopLocalMirrorWaveTimings> => ({
  wave0Ms: null,
  wave1Ms: null,
  wave2Ms: null,
  wave3Ms: null,
  totalMs: null,
});

export function createLocalMirrorDiagnostics(options?: {
  readonly capacity?: number;
  readonly nowMs?: () => number;
}) {
  const capacity = Math.max(
    1,
    Math.trunc(options?.capacity ?? DEFAULT_LOCAL_MIRROR_DIAGNOSTICS_CAPACITY),
  );

  const nowMs = options?.nowMs ?? (() => Date.now());
  const ring: C.DesktopLocalMirrorDiagnosticsEntry[] = [];

  let [nextId, recordedCount, droppedCount, echoesAbsorbed, watcherOverflows, rttSum, rttSamples] =
    [1, 0, 0, 0, 0, 0, 0];

  let lastRttMs: number | null = null;
  let lastWaves: Types.Mutable<C.DesktopLocalMirrorWaveTimings> | null = null;

  const record = (i: RecordInput) => {
    const rtt = num(i.rttMs);

    if (rtt !== undefined) [lastRttMs, rttSum, rttSamples] = [rtt, rttSum + rtt, rttSamples + 1];

    if (i.kind === "echo-absorbed") echoesAbsorbed += 1;

    if (i.kind === "watcher-overflow") watcherOverflows += 1;

    const entry: Types.Mutable<C.DesktopLocalMirrorDiagnosticsEntry> = {
      id: nextId++,
      timestampMs: nowMs(),
      kind: i.kind,
    };

    setIf(entry, "durationMs", num(i.durationMs));
    setIf(entry, "rttMs", rtt);
    setIf(
      entry,
      "wave",
      i.wave === 0 || i.wave === 1 || i.wave === 2 || i.wave === 3 ? i.wave : undefined,
    );
    setIf(entry, "fileCount", num(i.fileCount, true));
    setIf(entry, "bytesTransferred", num(i.bytesTransferred, true));
    setIf(entry, "skippedLargeFiles", num(i.skippedLargeFiles, true));
    setIf(entry, "conflictCount", num(i.conflictCount, true));
    setIf(entry, "reason", i.reason);
    ring.push(entry);

    if (ring.length > capacity) {
      ring.shift();
      droppedCount += 1;
    }

    recordedCount += 1;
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
    snapshot: (live: {
      readonly activeMirrorCount: number;
      readonly activeSingleFileCount: number;
      readonly activeConflictCount: number;
      readonly totalSkippedLargeFiles: number;
    }): C.DesktopLocalMirrorDiagnosticsSnapshot => ({
      capacity,
      recordedCount,
      droppedCount,
      activeMirrorCount: num(live.activeMirrorCount, true) ?? 0,
      activeSingleFileCount: num(live.activeSingleFileCount, true) ?? 0,
      activeConflictCount: num(live.activeConflictCount, true) ?? 0,
      totalSkippedLargeFiles: num(live.totalSkippedLargeFiles, true) ?? 0,
      echoesAbsorbed,
      watcherOverflows,
      lastRttMs,
      avgRttMs: rttSamples > 0 ? Math.round((rttSum / rttSamples) * 100) / 100 : null,
      lastWaveTimings: lastWaves ? { ...lastWaves } : null,
      entries: ring.map((e) => ({ ...e })),
    }),
  };
}

export type LocalMirrorDiagnostics = ReturnType<typeof createLocalMirrorDiagnostics>;
