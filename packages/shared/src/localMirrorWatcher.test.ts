// @effect-diagnostics nodeBuiltinImport:off -- Tests real fs.watch events, tree scanning, and idle safety scheduler.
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
} from "./localMirrorWatcher.ts";

describe("localMirrorWatcher", () => {
  it("watches atomic saves and scans trees with filtering, size caps, and warm stat cache", async () => {
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-watcher-test-"));
    const p = (rel: string) => NodePath.join(dir, rel);
    let resolveTarget!: () => void;
    const targetSeen = new Promise<void>((r) => (resolveTarget = r));

    const handle = createFsWorkspaceWatcher().watchDirectory(
      dir,
      (ev) => ev.kind === "change" && ev.fileName === "target.txt" && resolveTarget(),
    );

    try {
      await NodeFSP.writeFile(p(".wino-stage-1"), "atomic save");
      await NodeFSP.rename(p(".wino-stage-1"), p("target.txt"));
      await targetSeen;
      await Promise.all(
        ["src", "node_modules/pkg", ".git"].map((d) => NodeFSP.mkdir(p(d), { recursive: true })),
      );
      await Promise.all([
        NodeFSP.writeFile(p("src/hello.txt"), "hello world\n"),
        NodeFSP.writeFile(p("src/.#hello.txt"), "lock"),
        NodeFSP.writeFile(p("node_modules/pkg/i.js"), "ignored"),
        NodeFSP.writeFile(p(".git/HEAD"), "ref\n"),
        NodeFSP.writeFile(p("oversized.bin"), Buffer.alloc(256, 7)),
      ]);
      const scanner = createFsTreeScanner();
      const cold = await scanner.scanTree(dir, { maxFileBytes: 128 });
      expect(cold.entries.map((e) => e.relativePath)).toEqual(["src/hello.txt", "target.txt"]);
      expect(cold.entries[0]?.sha256).toBe(
        "a948904f2f0f479b8f8197694b30184b0d2ed1c1cd2a1ec0fb85d299a192a447",
      );
      expect(cold.skippedLarge).toEqual([
        { relativePath: "oversized.bin", sizeBytes: 256, reason: "exceeds_max_file_bytes" },
      ]);

      const statCache = new Map<string, TreeScanStatCacheEntry>(
        cold.entries.map((e) => [
          e.relativePath,
          { sizeBytes: e.sizeBytes, mtimeMs: e.mtimeMs, ino: e.ino, sha256: e.sha256! },
        ]),
      );

      const warm = await scanner.scanTree(dir, { maxFileBytes: 128, statCache });
      expect([warm.cacheHits, warm.hashedFiles]).toEqual([2, 0]);
    } finally {
      await handle.close();
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  });

  it("scales idle safety scan interval and reconciles on idle, overflow, and sleep/wake", async () => {
    expect([
      resolveIdleSafetyScanIntervalMs(0),
      resolveIdleSafetyScanIntervalMs(15_001),
      resolveIdleSafetyScanIntervalMs(50_001),
    ]).toEqual([30_000, 60_000, 120_000]);
    const timers: Array<{ id: number; delayMs: number; cb: () => void; cleared: boolean }> = [];
    const reasons: string[] = [];

    const scheduler = createWorkspaceSafetyScanScheduler({
      initialFileCount: 500,
      onReconcile: (r) => void reasons.push(r),
      scheduleTimer: (cb, delayMs) =>
        timers.push({ id: timers.length + 1, delayMs, cb, cleared: false }),
      clearScheduledTimer: (id) => {
        const found = timers.find((t) => t.id === id);

        if (found) found.cleared = true;
      },
    });

    scheduler.markActivity();
    expect(timers[0]?.cleared).toBe(true);
    scheduler.updateFileCount(20_000);
    expect(timers[2]?.delayMs).toBe(60_000);
    timers[2]!.cb();
    await Promise.resolve();
    await scheduler.triggerReconcile("overflow");
    await scheduler.triggerReconcile("sleep_wake");
    expect(reasons).toEqual(["idle", "overflow", "sleep_wake"]);
    scheduler.dispose();
  });
});
