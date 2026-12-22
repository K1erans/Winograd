// oxlint-disable effecttsgo/node-builtin-import -- Tests real fs.watch events, tree scanning, and idle safety scheduler.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";
import * as W from "./localMirrorWatcher.ts";

describe("localMirrorWatcher", () => {
  it("watches atomic saves and scans trees with filtering, size caps, and warm stat cache", async () => {
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-watcher-test-"));
    const p = (rel: string) => NodePath.join(dir, rel);
    let resolveTarget!: () => void;
    const targetSeen = new Promise<void>((r) => (resolveTarget = r));

    const handle = W.createFsWorkspaceWatcher().watchDirectory(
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
      const scanner = W.createFsTreeScanner();
      const cold = await scanner.scanTree(dir, { maxFileBytes: 128 });

      const statCache = new Map<string, W.TreeScanStatCacheEntry>(
        cold.entries.map((e) => [
          e.relativePath,
          { sizeBytes: e.sizeBytes, mtimeMs: e.mtimeMs, ino: e.ino, sha256: e.sha256! },
        ]),
      );

      const warm = await scanner.scanTree(dir, { maxFileBytes: 128, statCache });
      expect(cold.entries.map((e) => e.relativePath)).toEqual(["src/hello.txt", "target.txt"]);
      expect(cold.entries[0]?.sha256).toBe(
        "a948904f2f0f479b8f8197694b30184b0d2ed1c1cd2a1ec0fb85d299a192a447",
      );
      expect(cold.skippedLarge).toEqual([
        { relativePath: "oversized.bin", sizeBytes: 256, reason: "exceeds_max_file_bytes" },
      ]);
      expect([warm.cacheHits, warm.hashedFiles]).toEqual([2, 0]);
    } finally {
      await handle.close();
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  });

  it("scales idle safety scan interval and reconciles on idle, overflow, and sleep/wake", async () => {
    const timers: Array<{ id: number; delayMs: number; cb: () => void; cleared: boolean }> = [];
    const reasons: string[] = [];

    const scheduler = W.createWorkspaceSafetyScanScheduler({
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
    scheduler.updateFileCount(20_000);
    timers[2]!.cb();
    await Promise.resolve();
    await scheduler.triggerReconcile("overflow");
    await scheduler.triggerReconcile("sleep_wake");
    scheduler.dispose();
    expect([0, 15_001, 50_001].map(W.resolveIdleSafetyScanIntervalMs)).toEqual([
      30_000, 60_000, 120_000,
    ]);
    expect([timers[0]?.cleared, timers[2]?.delayMs, reasons]).toEqual([
      true,
      60_000,
      ["idle", "overflow", "sleep_wake"],
    ]);
  });
});
