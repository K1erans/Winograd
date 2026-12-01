// @effect-diagnostics nodeBuiltinImport:off -- Tests real fs.watch events and tree scanning in temporary directories.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";
import {
  createFsTreeScanner,
  createFsWorkspaceWatcher,
  createWorkspaceSafetyScanScheduler,
  resolveIdleSafetyScanIntervalMs,
  type TreeScanStatCacheEntry,
  type WorkspaceReconcileReason,
  type WorkspaceWatchEvent,
} from "./localMirrorWatcher.ts";

describe("createFsWorkspaceWatcher", () => {
  it("detects in-place writes and atomic temp+rename saves in a watched parent directory", async () => {
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-watcher-test-"));
    const watcher = createFsWorkspaceWatcher();
    const seen = new Set<string>();
    let resolveTarget!: () => void;

    const targetSeen = new Promise<void>((resolve) => {
      resolveTarget = resolve;
    });

    const handle = watcher.watchDirectory(dir, (event: WorkspaceWatchEvent) => {
      if (event.kind === "change" && event.fileName === "target.txt") {
        seen.add(event.fileName);
        resolveTarget();
      }
    });

    try {
      const tempPath = NodePath.join(dir, ".wino-stage-1");
      const targetPath = NodePath.join(dir, "target.txt");
      await NodeFSP.writeFile(tempPath, "atomic save");
      await NodeFSP.rename(tempPath, targetPath);

      await targetSeen;
      expect(seen.has("target.txt")).toBe(true);
    } finally {
      await handle.close();
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  });
});

describe("createFsTreeScanner", () => {
  it("scans nested files, filters ignored entries, skips oversized files, and uses warm stat cache", async () => {
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-scanner-test-"));
    const scanner = createFsTreeScanner();

    try {
      await NodeFSP.mkdir(NodePath.join(dir, "src"), { recursive: true });
      await NodeFSP.mkdir(NodePath.join(dir, "node_modules/pkg"), { recursive: true });
      await NodeFSP.mkdir(NodePath.join(dir, ".git"), { recursive: true });

      await NodeFSP.writeFile(NodePath.join(dir, "src/hello.txt"), "hello world\n");
      await NodeFSP.writeFile(NodePath.join(dir, "src/.#hello.txt"), "lock");
      await NodeFSP.writeFile(NodePath.join(dir, "node_modules/pkg/index.js"), "ignored");
      await NodeFSP.writeFile(NodePath.join(dir, ".git/HEAD"), "ref: refs/heads/main\n");
      await NodeFSP.writeFile(NodePath.join(dir, "oversized.bin"), Buffer.alloc(256, 7));

      const cold = await scanner.scanTree(dir, { maxFileBytes: 128 });
      expect(cold.entries.map((entry) => entry.relativePath)).toEqual(["src/hello.txt"]);
      // Known-good SHA-256 of "hello world\n"
      expect(cold.entries[0]?.sha256).toBe(
        "a948904f2f0f479b8f8197694b30184b0d2ed1c1cd2a1ec0fb85d299a192a447",
      );
      expect(cold.cacheHits).toBe(0);
      expect(cold.hashedFiles).toBe(1);
      expect(cold.skippedLarge).toEqual([
        {
          relativePath: "oversized.bin",
          sizeBytes: 256,
          reason: "exceeds_max_file_bytes",
        },
      ]);

      const first = cold.entries[0]!;

      const statCache = new Map<string, TreeScanStatCacheEntry>([
        [
          first.relativePath,
          {
            sizeBytes: first.sizeBytes,
            mtimeMs: first.mtimeMs,
            ino: first.ino,
            sha256: first.sha256!,
          },
        ],
      ]);

      const warm = await scanner.scanTree(dir, { maxFileBytes: 128, statCache });
      expect(warm.cacheHits).toBe(1);
      expect(warm.hashedFiles).toBe(0);
      expect(warm.entries[0]?.sha256).toBe(first.sha256);
    } finally {
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  });
});

describe("workspace idle safety scan scheduler", () => {
  it("selects 30s default and scales to 60s–120s above 15k files", () => {
    expect(resolveIdleSafetyScanIntervalMs(0)).toBe(30_000);
    expect(resolveIdleSafetyScanIntervalMs(15_000)).toBe(30_000);
    expect(resolveIdleSafetyScanIntervalMs(15_001)).toBe(60_000);
    expect(resolveIdleSafetyScanIntervalMs(50_000)).toBe(60_000);
    expect(resolveIdleSafetyScanIntervalMs(50_001)).toBe(120_000);
  });

  it("schedules idle safety scans, resets on activity, and reconciles immediately on overflow or sleep/wake", async () => {
    const scheduled: Array<{
      id: number;
      delayMs: number;
      callback: () => void;
      cleared: boolean;
    }> = [];

    let nextTimerId = 1;
    const reasons: WorkspaceReconcileReason[] = [];

    const scheduler = createWorkspaceSafetyScanScheduler({
      initialFileCount: 500,
      onReconcile: (reason) => {
        reasons.push(reason);
      },
      scheduleTimer: (callback, delayMs) => {
        const record = { id: nextTimerId++, delayMs, callback, cleared: false };
        scheduled.push(record);

        return record.id;
      },
      clearScheduledTimer: (handle) => {
        const found = scheduled.find((item) => item.id === handle);

        if (found) found.cleared = true;
      },
    });

    expect(scheduled).toHaveLength(1);
    expect(scheduled[0]?.delayMs).toBe(30_000);

    // Activity resets the idle timer.
    scheduler.markActivity();
    expect(scheduled[0]?.cleared).toBe(true);
    expect(scheduled).toHaveLength(2);
    expect(scheduled[1]?.delayMs).toBe(30_000);

    // Growing above 15k files scales interval to 60s.
    scheduler.updateFileCount(20_000);
    expect(scheduled[1]?.cleared).toBe(true);
    expect(scheduled[2]?.delayMs).toBe(60_000);

    // Firing the scheduled idle timer triggers an idle reconcile.
    scheduled[2]!.callback();
    await Promise.resolve();
    expect(reasons).toEqual(["idle"]);

    // Overflow & sleep/wake trigger immediate reconciliation.
    await scheduler.triggerReconcile("overflow");
    await scheduler.triggerReconcile("sleep_wake");
    expect(reasons).toEqual(["idle", "overflow", "sleep_wake"]);

    scheduler.dispose();
  });
});
