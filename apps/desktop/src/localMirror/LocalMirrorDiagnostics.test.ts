import { describe, expect, it } from "vite-plus/test";

import {
  createLocalMirrorDiagnostics,
  DEFAULT_LOCAL_MIRROR_DIAGNOSTICS_CAPACITY,
  serializeLocalMirrorDiagnostics,
} from "./LocalMirrorDiagnostics.ts";

describe("LocalMirrorDiagnostics", () => {
  it("bounds recorded entries in a FIFO ring buffer and tracks dropped count", () => {
    let clock = 1_000;

    const diagnostics = createLocalMirrorDiagnostics({
      capacity: 3,
      nowMs: () => {
        clock += 10;

        return clock;
      },
    });

    for (let index = 0; index < 5; index += 1) {
      diagnostics.record({
        kind: "file-push",
        durationMs: 10 + index,
        fileCount: 1,
        bytesTransferred: 128 * (index + 1),
      });
    }

    const snapshot = diagnostics.snapshot({
      activeMirrorCount: 1,
      activeSingleFileCount: 0,
      activeConflictCount: 0,
      totalSkippedLargeFiles: 0,
    });

    expect(snapshot.capacity).toBe(3);
    expect(snapshot.recordedCount).toBe(5);
    expect(snapshot.droppedCount).toBe(2);
    expect(snapshot.entries).toHaveLength(3);
    expect(snapshot.entries.map((entry) => entry.id)).toEqual([3, 4, 5]);
    expect(snapshot.entries.map((entry) => entry.durationMs)).toEqual([12, 13, 14]);
  });

  it("tracks Wave 0-3 timings, RTT averages, echoes absorbed, watcher overflows, and live counts", () => {
    let clock = 5_000;

    const diagnostics = createLocalMirrorDiagnostics({
      nowMs: () => {
        clock += 5;

        return clock;
      },
    });

    diagnostics.recordWaveTiming(0, 42, { fileCount: 12, bytesTransferred: 4_096 });
    diagnostics.recordWaveTiming(1, 185, { fileCount: 300, bytesTransferred: 120_000 });
    diagnostics.recordWaveTiming(2, 90, { fileCount: 80, bytesTransferred: 32_000 });
    diagnostics.recordWaveTiming(3, 150, { fileCount: 10, bytesTransferred: 500_000 });
    diagnostics.recordPackComplete(467, { fileCount: 402, skippedLargeFiles: 2 });

    diagnostics.recordRtt(20);
    diagnostics.recordRtt(40);
    diagnostics.recordRtt(60);

    diagnostics.recordEchoAbsorbed();
    diagnostics.recordEchoAbsorbed();
    diagnostics.recordWatcherOverflow("watcher_overflow");
    diagnostics.record({ kind: "conflict-held", reason: "divergent-edit", conflictCount: 1 });

    const snapshot = diagnostics.snapshot({
      activeMirrorCount: 2,
      activeSingleFileCount: 1,
      activeConflictCount: 1,
      totalSkippedLargeFiles: 2,
    });

    expect(snapshot.capacity).toBe(DEFAULT_LOCAL_MIRROR_DIAGNOSTICS_CAPACITY);
    expect(snapshot.activeMirrorCount).toBe(2);
    expect(snapshot.activeSingleFileCount).toBe(1);
    expect(snapshot.activeConflictCount).toBe(1);
    expect(snapshot.totalSkippedLargeFiles).toBe(2);
    expect(snapshot.echoesAbsorbed).toBe(2);
    expect(snapshot.watcherOverflows).toBe(1);
    expect(snapshot.lastRttMs).toBe(60);
    expect(snapshot.avgRttMs).toBe(40);
    expect(snapshot.lastWaveTimings).toEqual({
      wave0Ms: 42,
      wave1Ms: 185,
      wave2Ms: 90,
      wave3Ms: 150,
      totalMs: 467,
    });
  });

  it("strictly excludes file paths, filenames, and file contents from snapshots and serialized JSON", () => {
    const diagnostics = createLocalMirrorDiagnostics({ nowMs: () => 10_000 });

    // Simulate a caller accidentally attaching extra path/content fields via structural typing.
    const unsafeEvent = {
      kind: "file-push" as const,
      durationMs: 18,
      rttMs: 14,
      fileCount: 1,
      bytesTransferred: 512,
      relativePath: "secrets/.env.production",
      localPath: "/Users/alice/Library/Caches/Winograd/m/prod/repo/secrets/.env.production",
      workspaceRoot: "/srv/private-customer-repo",
      content: "STRIPE_SECRET_KEY=sk_live_supersecret",
    };

    diagnostics.record(unsafeEvent);

    const snapshot = diagnostics.snapshot({
      activeMirrorCount: 1,
      activeSingleFileCount: 0,
      activeConflictCount: 0,
      totalSkippedLargeFiles: 0,
    });

    const serialized = serializeLocalMirrorDiagnostics(snapshot);

    expect(serialized).not.toContain(".env.production");
    expect(serialized).not.toContain("private-customer-repo");
    expect(serialized).not.toContain("STRIPE_SECRET_KEY");
    expect(serialized).not.toContain("/Users/alice");
    expect(Object.keys(snapshot.entries[0]!).toSorted()).toEqual([
      "bytesTransferred",
      "durationMs",
      "fileCount",
      "id",
      "kind",
      "rttMs",
      "timestampMs",
    ]);
  });
});
