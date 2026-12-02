import type {
  DesktopLocalMirrorCacheStats,
  DesktopLocalMirrorDiagnosticsSnapshot,
  DesktopLocalMirrorWorkspaceStatus,
  EnvironmentId,
  LocalMirrorSkippedLargeFile,
} from "@t3tools/contracts";

const GIB = 1024 * 1024 * 1024;

export const LOCAL_MIRROR_CACHE_CAP_PRESETS: ReadonlyArray<{
  readonly bytes: number;
  readonly gb: number;
}> = [
  { bytes: 1 * GIB, gb: 1 },
  { bytes: 2 * GIB, gb: 2 },
  { bytes: 5 * GIB, gb: 5 },
  { bytes: 10 * GIB, gb: 10 },
  { bytes: 20 * GIB, gb: 20 },
  { bytes: 50 * GIB, gb: 50 },
];

export function computeCacheUsagePercent(totalBytes: number, effectiveCapBytes: number): number {
  if (effectiveCapBytes <= 0 || totalBytes <= 0) return 0;

  return Math.min(100, Math.round((totalBytes / effectiveCapBytes) * 100));
}

export function isCacheCapClamped(stats: DesktopLocalMirrorCacheStats): boolean {
  return stats.freeDiskBytes !== null && stats.effectiveCapBytes < stats.configuredCapBytes;
}

export interface SkippedLargeFileRow {
  readonly environmentId: EnvironmentId;
  readonly workspaceRoot: string;
  readonly relativePath: string;
  readonly sizeBytes: number;
  readonly mtimeMs: number;
}

export interface CollectedSkippedLargeFiles {
  readonly totalCount: number;
  readonly rows: readonly SkippedLargeFileRow[];
}

export function collectSkippedLargeFiles(
  mirrors: readonly DesktopLocalMirrorWorkspaceStatus[],
): CollectedSkippedLargeFiles {
  let totalCount = 0;
  const rows: SkippedLargeFileRow[] = [];

  for (const mirror of mirrors) {
    totalCount += mirror.skippedLargeFiles;
    const entries: readonly LocalMirrorSkippedLargeFile[] = mirror.skippedLargeFileEntries ?? [];

    for (const entry of entries) {
      rows.push({
        environmentId: mirror.environmentId,
        workspaceRoot: mirror.workspaceRoot,
        relativePath: entry.relativePath,
        sizeBytes: entry.sizeBytes,
        mtimeMs: entry.mtimeMs,
      });
    }
  }

  return { totalCount, rows };
}

export function formatDiagnosticsMs(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "-";

  if (value >= 1000) {
    return `${(value / 1000).toFixed(2)} s`;
  }

  return `${Math.round(value)} ms`;
}

/**
 * Formats a strictly PII-safe JSON diagnostics payload (zero file paths, filenames,
 * workspace roots, environment names, or file contents).
 */
export function formatLocalMirrorDiagnosticsReport(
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
