// @effect-diagnostics globalDate:off -- Runs inside the Electron UtilityProcess worker outside the Effect runtime.
import type {
  DesktopLocalMirrorDiagnosticsEntry,
  DesktopLocalMirrorDiagnosticsEventKind,
  DesktopLocalMirrorDiagnosticsReason,
  DesktopLocalMirrorDiagnosticsSnapshot,
  DesktopLocalMirrorWaveTimings,
} from "@t3tools/contracts";
import type * as Types from "effect/Types";

export const DEFAULT_LOCAL_MIRROR_DIAGNOSTICS_CAPACITY = 200;

export interface LocalMirrorDiagnosticsRecordInput {
  readonly kind: DesktopLocalMirrorDiagnosticsEventKind;
  readonly durationMs?: number;
  readonly rttMs?: number;
  readonly wave?: 0 | 1 | 2 | 3;
  readonly fileCount?: number;
  readonly bytesTransferred?: number;
  readonly skippedLargeFiles?: number;
  readonly conflictCount?: number;
  readonly reason?: DesktopLocalMirrorDiagnosticsReason;
}

export interface LocalMirrorDiagnosticsLiveCounts {
  readonly activeMirrorCount: number;
  readonly activeSingleFileCount: number;
  readonly activeConflictCount: number;
  readonly totalSkippedLargeFiles: number;
}

export interface LocalMirrorDiagnostics {
  readonly record: (input: LocalMirrorDiagnosticsRecordInput) => void;
  readonly recordWaveTiming: (
    wave: 0 | 1 | 2 | 3,
    durationMs: number,
    meta?: { readonly fileCount?: number; readonly bytesTransferred?: number },
  ) => void;
  readonly recordPackComplete: (
    totalMs: number,
    meta?: {
      readonly fileCount?: number;
      readonly bytesTransferred?: number;
      readonly skippedLargeFiles?: number;
    },
  ) => void;
  readonly recordRtt: (rttMs: number) => void;
  readonly recordEchoAbsorbed: () => void;
  readonly recordWatcherOverflow: (
    reason: "backpressure" | "watcher_overflow" | "watcher_error",
  ) => void;
  readonly snapshot: (
    liveCounts: LocalMirrorDiagnosticsLiveCounts,
  ) => DesktopLocalMirrorDiagnosticsSnapshot;
}

function sanitizeNonNegativeNumber(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value)) return undefined;

  return Math.max(0, Math.round(value * 100) / 100);
}

function sanitizeNonNegativeInt(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value)) return undefined;

  return Math.max(0, Math.trunc(value));
}

export function createLocalMirrorDiagnostics(options?: {
  readonly capacity?: number;
  readonly nowMs?: () => number;
}): LocalMirrorDiagnostics {
  const capacity = Math.max(
    1,
    Math.trunc(options?.capacity ?? DEFAULT_LOCAL_MIRROR_DIAGNOSTICS_CAPACITY),
  );

  const nowMs = options?.nowMs ?? (() => Date.now());

  const ring: Array<DesktopLocalMirrorDiagnosticsEntry | undefined> = Array.from(
    { length: capacity },
    () => undefined,
  );

  let writeIndex = 0;
  let count = 0;
  let nextId = 1;
  let recordedCount = 0;
  let droppedCount = 0;
  let echoesAbsorbed = 0;
  let watcherOverflows = 0;
  let lastRttMs: number | null = null;
  let rttSum = 0;
  let rttSamples = 0;
  let lastWaveTimings: Types.Mutable<DesktopLocalMirrorWaveTimings> | null = null;

  const appendEntry = (input: LocalMirrorDiagnosticsRecordInput) => {
    // Allowlist only scalar numeric/enum telemetry fields so paths or contents can never enter the ring.
    const entry: Types.Mutable<DesktopLocalMirrorDiagnosticsEntry> = {
      id: nextId,
      timestampMs: nowMs(),
      kind: input.kind,
    };

    nextId += 1;

    const durationMs = sanitizeNonNegativeNumber(input.durationMs);

    if (durationMs !== undefined) entry.durationMs = durationMs;

    const rttMs = sanitizeNonNegativeNumber(input.rttMs);

    if (rttMs !== undefined) entry.rttMs = rttMs;

    if (input.wave === 0 || input.wave === 1 || input.wave === 2 || input.wave === 3) {
      entry.wave = input.wave;
    }

    const fileCount = sanitizeNonNegativeInt(input.fileCount);

    if (fileCount !== undefined) entry.fileCount = fileCount;

    const bytesTransferred = sanitizeNonNegativeInt(input.bytesTransferred);

    if (bytesTransferred !== undefined) entry.bytesTransferred = bytesTransferred;

    const skippedLargeFiles = sanitizeNonNegativeInt(input.skippedLargeFiles);

    if (skippedLargeFiles !== undefined) entry.skippedLargeFiles = skippedLargeFiles;

    const conflictCount = sanitizeNonNegativeInt(input.conflictCount);

    if (conflictCount !== undefined) entry.conflictCount = conflictCount;

    if (input.reason !== undefined) {
      entry.reason = input.reason;
    }

    if (count === capacity) {
      droppedCount += 1;
    } else {
      count += 1;
    }

    ring[writeIndex] = entry;
    writeIndex = (writeIndex + 1) % capacity;
    recordedCount += 1;
  };

  const recordRtt = (rttMs: number) => {
    const clean = sanitizeNonNegativeNumber(rttMs);

    if (clean === undefined) return;
    lastRttMs = clean;
    rttSum += clean;
    rttSamples += 1;
  };

  const record = (input: LocalMirrorDiagnosticsRecordInput) => {
    if (input.rttMs !== undefined) {
      recordRtt(input.rttMs);
    }

    if (input.kind === "echo-absorbed") {
      echoesAbsorbed += 1;
    }

    if (input.kind === "watcher-overflow") {
      watcherOverflows += 1;
    }

    appendEntry(input);
  };

  const recordWaveTiming = (
    wave: 0 | 1 | 2 | 3,
    durationMs: number,
    meta?: { readonly fileCount?: number; readonly bytesTransferred?: number },
  ) => {
    const clean = sanitizeNonNegativeNumber(durationMs) ?? 0;

    if (lastWaveTimings === null || wave === 0) {
      lastWaveTimings = {
        wave0Ms: null,
        wave1Ms: null,
        wave2Ms: null,
        wave3Ms: null,
        totalMs: null,
      };
    }

    if (wave === 0) lastWaveTimings.wave0Ms = clean;
    else if (wave === 1) lastWaveTimings.wave1Ms = clean;
    else if (wave === 2) lastWaveTimings.wave2Ms = clean;
    else lastWaveTimings.wave3Ms = clean;

    const entryInput: Types.Mutable<LocalMirrorDiagnosticsRecordInput> = {
      kind: "wave-complete",
      wave,
      durationMs: clean,
    };

    if (meta?.fileCount !== undefined) entryInput.fileCount = meta.fileCount;

    if (meta?.bytesTransferred !== undefined) entryInput.bytesTransferred = meta.bytesTransferred;

    appendEntry(entryInput);
  };

  const recordPackComplete = (
    totalMs: number,
    meta?: {
      readonly fileCount?: number;
      readonly bytesTransferred?: number;
      readonly skippedLargeFiles?: number;
    },
  ) => {
    const clean = sanitizeNonNegativeNumber(totalMs) ?? 0;

    if (lastWaveTimings === null) {
      lastWaveTimings = {
        wave0Ms: null,
        wave1Ms: null,
        wave2Ms: null,
        wave3Ms: null,
        totalMs: clean,
      };
    } else {
      lastWaveTimings.totalMs = clean;
    }

    const entryInput: Types.Mutable<LocalMirrorDiagnosticsRecordInput> = {
      kind: "pack-hydrate",
      durationMs: clean,
    };

    if (meta?.fileCount !== undefined) entryInput.fileCount = meta.fileCount;

    if (meta?.bytesTransferred !== undefined) entryInput.bytesTransferred = meta.bytesTransferred;

    if (meta?.skippedLargeFiles !== undefined) {
      entryInput.skippedLargeFiles = meta.skippedLargeFiles;
    }

    appendEntry(entryInput);
  };

  const recordEchoAbsorbed = () => {
    echoesAbsorbed += 1;
    appendEntry({ kind: "echo-absorbed" });
  };

  const recordWatcherOverflow = (reason: "backpressure" | "watcher_overflow" | "watcher_error") => {
    watcherOverflows += 1;
    appendEntry({ kind: "watcher-overflow", reason });
  };

  const snapshot = (
    liveCounts: LocalMirrorDiagnosticsLiveCounts,
  ): DesktopLocalMirrorDiagnosticsSnapshot => {
    const entries: DesktopLocalMirrorDiagnosticsEntry[] = [];
    const startIndex = count === capacity ? writeIndex : 0;

    for (let offset = 0; offset < count; offset += 1) {
      const entry = ring[(startIndex + offset) % capacity];

      if (entry !== undefined) {
        entries.push({ ...entry });
      }
    }

    return {
      capacity,
      recordedCount,
      droppedCount,
      activeMirrorCount: sanitizeNonNegativeInt(liveCounts.activeMirrorCount) ?? 0,
      activeSingleFileCount: sanitizeNonNegativeInt(liveCounts.activeSingleFileCount) ?? 0,
      activeConflictCount: sanitizeNonNegativeInt(liveCounts.activeConflictCount) ?? 0,
      totalSkippedLargeFiles: sanitizeNonNegativeInt(liveCounts.totalSkippedLargeFiles) ?? 0,
      echoesAbsorbed,
      watcherOverflows,
      lastRttMs,
      avgRttMs: rttSamples > 0 ? Math.round((rttSum / rttSamples) * 100) / 100 : null,
      lastWaveTimings: lastWaveTimings ? { ...lastWaveTimings } : null,
      entries,
    };
  };

  return {
    record,
    recordWaveTiming,
    recordPackComplete,
    recordRtt,
    recordEchoAbsorbed,
    recordWatcherOverflow,
    snapshot,
  };
}

export function serializeLocalMirrorDiagnostics(
  snapshot: DesktopLocalMirrorDiagnosticsSnapshot,
): string {
  return JSON.stringify(
    {
      piiRedacted: true,
      summary: {
        activeMirrorCount: snapshot.activeMirrorCount,
        activeSingleFileCount: snapshot.activeSingleFileCount,
        activeConflictCount: snapshot.activeConflictCount,
        totalSkippedLargeFiles: snapshot.totalSkippedLargeFiles,
        echoesAbsorbed: snapshot.echoesAbsorbed,
        watcherOverflows: snapshot.watcherOverflows,
        lastRttMs: snapshot.lastRttMs,
        avgRttMs: snapshot.avgRttMs,
        lastWaveTimings: snapshot.lastWaveTimings,
        ringBuffer: {
          capacity: snapshot.capacity,
          recordedCount: snapshot.recordedCount,
          droppedCount: snapshot.droppedCount,
          retainedCount: snapshot.entries.length,
        },
      },
      entries: snapshot.entries,
    },
    null,
    2,
  );
}
