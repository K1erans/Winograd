// @effect-diagnostics nodeBuiltinImport:off -- Tests real OS filesystem atomic rename, trash sweeper, standby recycling, and revocation recovery.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { createLocalMirrorCacheManager } from "./LocalMirrorCacheManager.ts";

const ENV_1 = EnvironmentId.make("env-1");
const ENV_2 = EnvironmentId.make("env-2");
const HOUR_MS = 60 * 60 * 1000;
const GB = 1024 * 1024 * 1024;

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await NodeFSP.lstat(filePath);

    return true;
  } catch {
    return false;
  }
}

async function createTempCacheRoot(): Promise<{
  readonly tmpRoot: string;
  readonly cacheRoot: string;
  readonly cleanup: () => Promise<void>;
}> {
  const tmpRoot = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-cache-mgr-"));
  const cacheRoot = NodePath.join(tmpRoot, "cache");

  return {
    tmpRoot,
    cacheRoot,
    cleanup: () => NodeFSP.rm(tmpRoot, { recursive: true, force: true }),
  };
}

describe("LocalMirrorCacheManager", () => {
  it("performs O(1) atomic rename into .meta/.trash-* and unlinks asynchronously with Windows EBUSY retry backoff", async () => {
    const fixture = await createTempCacheRoot();

    try {
      const retryDelays: number[] = [];
      let transientFailuresRemaining = 2;

      const manager = createLocalMirrorCacheManager({
        cacheRoot: fixture.cacheRoot,
        platform: "win32",
        unlinkConcurrency: 16,
        sleepFn: async (ms) => {
          retryDelays.push(ms);
        },
        unlinkFileFn: async (filePath) => {
          if (filePath.endsWith("locked.txt") && transientFailuresRemaining > 0) {
            transientFailuresRemaining -= 1;
            const err = Object.assign(new Error("EBUSY"), { code: "EBUSY" });
            throw err;
          }

          await NodeFSP.unlink(filePath);
        },
      });

      await manager.initialize();

      const targetDir = NodePath.join(fixture.cacheRoot, "m", "env-1", "repo-1");
      await NodeFSP.mkdir(NodePath.join(targetDir, "nested"), { recursive: true });
      await NodeFSP.writeFile(NodePath.join(targetDir, "nested", "locked.txt"), "hello");
      await NodeFSP.writeFile(NodePath.join(targetDir, "other.txt"), "world");

      // Rename completes immediately into .meta/.trash-* before background unlink runs
      const trashPath = await manager.fastTrashPath(targetDir, { deferUnlink: true });
      expect(trashPath).not.toBeNull();
      expect(NodePath.basename(trashPath!)).toMatch(/^\.trash-/);
      expect(await pathExists(targetDir)).toBe(false);
      expect(await pathExists(trashPath!)).toBe(true);

      await manager.drainTrashQueue();

      expect(await pathExists(trashPath!)).toBe(false);
      expect(retryDelays).toEqual([20, 50]);
    } finally {
      await fixture.cleanup();
    }
  });

  it("creates .metadata_never_index on macOS and sweeps startup crash-orphan .stage-* and .trash-* without harming valid mirrors", async () => {
    const fixture = await createTempCacheRoot();

    try {
      const metaDir = NodePath.join(fixture.cacheRoot, ".meta");
      const stageDir = NodePath.join(metaDir, "stage");
      const validMirrorDir = NodePath.join(fixture.cacheRoot, "m", "env-a", "repo-a");
      const validStandbyDir = NodePath.join(metaDir, ".standby-proj-1");
      const orphanTrashDir = NodePath.join(metaDir, ".trash-orphan-1");
      const orphanStageDir = NodePath.join(metaDir, ".stage-orphan-2");
      const orphanStageFile = NodePath.join(stageDir, ".wino-stage-orphan-3");

      await NodeFSP.mkdir(validMirrorDir, { recursive: true });
      await NodeFSP.writeFile(NodePath.join(validMirrorDir, "index.ts"), "export const ok = 1;");
      await NodeFSP.mkdir(validStandbyDir, { recursive: true });
      await NodeFSP.writeFile(NodePath.join(validStandbyDir, "base.ts"), "export const base = 1;");
      await NodeFSP.mkdir(orphanTrashDir, { recursive: true });
      await NodeFSP.writeFile(NodePath.join(orphanTrashDir, "stale.txt"), "trash");
      await NodeFSP.mkdir(orphanStageDir, { recursive: true });
      await NodeFSP.writeFile(NodePath.join(orphanStageDir, "partial.txt"), "stage");
      await NodeFSP.mkdir(stageDir, { recursive: true });
      await NodeFSP.writeFile(orphanStageFile, "partial-file");

      const manager = createLocalMirrorCacheManager({
        cacheRoot: fixture.cacheRoot,
        platform: "darwin",
      });

      const report = await manager.initialize();
      await manager.drainTrashQueue();

      expect(report.sweptOrphans).toBe(3);
      expect(await pathExists(NodePath.join(metaDir, ".metadata_never_index"))).toBe(true);
      expect(await pathExists(orphanTrashDir)).toBe(false);
      expect(await pathExists(orphanStageDir)).toBe(false);
      expect(await pathExists(orphanStageFile)).toBe(false);
      // Valid mirror & valid standby slot remain completely intact
      expect(await NodeFSP.readFile(NodePath.join(validMirrorDir, "index.ts"), "utf8")).toBe(
        "export const ok = 1;",
      );
      expect(await NodeFSP.readFile(NodePath.join(validStandbyDir, "base.ts"), "utf8")).toBe(
        "export const base = 1;",
      );
    } finally {
      await fixture.cleanup();
    }
  });

  it("persists cache-index.json across restarts, recycles clean worktrees into empty .meta/.standby-<projectId>/ slots, and trashes when occupied", async () => {
    const fixture = await createTempCacheRoot();

    try {
      let nowMs = 1_800_000_000_000;

      const mgr1 = createLocalMirrorCacheManager({
        cacheRoot: fixture.cacheRoot,
        nowFn: () => nowMs,
        getFreeDiskBytes: async () => 100 * GB,
      });

      await mgr1.initialize();

      const wt1Dir = NodePath.join(fixture.cacheRoot, "m", "env-1", "wt-1");
      const wt2Dir = NodePath.join(fixture.cacheRoot, "m", "env-1", "wt-2");
      await NodeFSP.mkdir(wt1Dir, { recursive: true });
      await NodeFSP.writeFile(NodePath.join(wt1Dir, "app.ts"), "wt1-content");
      await NodeFSP.mkdir(wt2Dir, { recursive: true });
      await NodeFSP.writeFile(NodePath.join(wt2Dir, "app.ts"), "wt2-content");

      await mgr1.recordOpen({
        kind: "mirror",
        environmentId: ENV_1,
        environmentLabel: "Prod",
        workspaceRoot: "/srv/proj/wt-1",
        projectId: "proj-alpha",
        localPath: wt1Dir,
        sizeBytes: 2048,
      });
      await mgr1.recordOpen({
        kind: "mirror",
        environmentId: ENV_1,
        environmentLabel: "Prod",
        workspaceRoot: "/srv/proj/wt-2",
        projectId: "proj-alpha",
        localPath: wt2Dir,
        sizeBytes: 4096,
      });

      // Second manager instance reads persisted index from disk (openCount & metadata survive restart)
      const mgr2 = createLocalMirrorCacheManager({
        cacheRoot: fixture.cacheRoot,
        nowFn: () => nowMs,
        getFreeDiskBytes: async () => 100 * GB,
      });

      await mgr2.initialize();

      expect(await mgr2.pinMirror({ environmentId: ENV_1, workspaceRoot: "/srv/proj/wt-2" })).toBe(
        true,
      );
      expect(
        await mgr2.unpinMirror({ environmentId: ENV_1, workspaceRoot: "/srv/proj/wt-2" }),
      ).toBe(true);

      // Remote worktree deletion of clean wt-1 immediately recycles into empty .meta/.standby-<projectId>/
      const deletedRes = await mgr2.notifyWorktreeDeleted({
        environmentId: ENV_1,
        workspaceRoot: "/srv/proj/wt-1",
      });

      expect(deletedRes.removed).toBe(true);
      expect(deletedRes.action).toBe("recycled");
      expect(deletedRes.standbyPath).toBeDefined();
      expect(await pathExists(wt1Dir)).toBe(false);
      expect(await NodeFSP.readFile(NodePath.join(deletedRes.standbyPath!, "app.ts"), "utf8")).toBe(
        "wt1-content",
      );
      expect(await mgr2.hasStandbySlot("proj-alpha")).toBe(true);

      // Removing wt-2 for the same project sees occupied standby slot and falls back to O(1) trash
      const removedRes = await mgr2.removeMirror({
        environmentId: ENV_1,
        workspaceRoot: "/srv/proj/wt-2",
      });

      expect(removedRes.removed).toBe(true);
      expect(removedRes.action).toBe("trashed");
      expect(await pathExists(wt2Dir)).toBe(false);
      await mgr2.drainTrashQueue();

      // Standby slot is claimable in O(1) by #31's Standby CoW Pool
      const claimedDir = NodePath.join(fixture.cacheRoot, "m", "env-1", "wt-3");
      const claimed = await mgr2.acquireStandbySlot("proj-alpha", claimedDir);
      expect(claimed).toBe(true);
      expect(await NodeFSP.readFile(NodePath.join(claimedDir, "app.ts"), "utf8")).toBe(
        "wt1-content",
      );
      expect(await mgr2.hasStandbySlot("proj-alpha")).toBe(false);
    } finally {
      await fixture.cleanup();
    }
  });

  it("enforces policy sweep, pin/dirty protection, clearCache, and getCacheStats", async () => {
    const fixture = await createTempCacheRoot();

    try {
      let nowMs = 1_800_000_000_000;
      const stoppedMirrors: string[] = [];

      const mgr = createLocalMirrorCacheManager({
        cacheRoot: fixture.cacheRoot,
        nowFn: () => nowMs,
        getFreeDiskBytes: async () => 20 * GB, // clamps 5 GB default cap down to 2 GB
        onStopMirror: async (input) => {
          stoppedMirrors.push(input.workspaceRoot);
        },
      });

      await mgr.initialize();

      const oldMirrorDir = NodePath.join(fixture.cacheRoot, "m", "env-1", "old-mirror");
      const pinnedMirrorDir = NodePath.join(fixture.cacheRoot, "m", "env-1", "pinned-mirror");
      const dirtyMirrorDir = NodePath.join(fixture.cacheRoot, "m", "env-1", "dirty-mirror");
      const singleFilePath = NodePath.join(fixture.cacheRoot, "f", "env-1", "repo", "notes.md");

      await NodeFSP.mkdir(oldMirrorDir, { recursive: true });
      await NodeFSP.writeFile(NodePath.join(oldMirrorDir, "a.ts"), "a");
      await NodeFSP.mkdir(pinnedMirrorDir, { recursive: true });
      await NodeFSP.writeFile(NodePath.join(pinnedMirrorDir, "b.ts"), "b");
      await NodeFSP.mkdir(dirtyMirrorDir, { recursive: true });
      await NodeFSP.writeFile(NodePath.join(dirtyMirrorDir, "c.ts"), "c");
      await NodeFSP.mkdir(NodePath.dirname(singleFilePath), { recursive: true });
      await NodeFSP.writeFile(singleFilePath, "notes");

      await mgr.recordOpen({
        kind: "mirror",
        environmentId: ENV_1,
        workspaceRoot: "/srv/old",
        localPath: oldMirrorDir,
        sizeBytes: 5000,
        markActive: false,
      });
      await mgr.recordOpen({
        kind: "mirror",
        environmentId: ENV_1,
        workspaceRoot: "/srv/pinned",
        localPath: pinnedMirrorDir,
        sizeBytes: 6000,
        markActive: false,
      });
      await mgr.recordOpen({
        kind: "mirror",
        environmentId: ENV_1,
        workspaceRoot: "/srv/dirty",
        localPath: dirtyMirrorDir,
        sizeBytes: 7000,
        markActive: false,
      });
      await mgr.recordOpen({
        kind: "single-file",
        environmentId: ENV_1,
        workspaceRoot: "/srv/old",
        relativePath: "notes.md",
        localPath: singleFilePath,
        sizeBytes: 1000,
        markActive: false,
      });

      await mgr.pinMirror({ environmentId: ENV_1, workspaceRoot: "/srv/pinned" });
      await mgr.updateMirrorState({
        environmentId: ENV_1,
        workspaceRoot: "/srv/dirty",
        dirty: true,
      });

      // Advance 25 hours -> single-file (2h TTL) and low-freq old-mirror (24h TTL) evict; pinned & dirty survive
      nowMs += 25 * HOUR_MS;
      const sweep = await mgr.runEvictionSweep();
      await mgr.drainTrashQueue();

      expect(sweep.evictedCount).toBe(2);
      expect(await pathExists(oldMirrorDir)).toBe(false);
      expect(await pathExists(singleFilePath)).toBe(false);
      expect(await pathExists(pinnedMirrorDir)).toBe(true);
      expect(await pathExists(dirtyMirrorDir)).toBe(true);

      // removeMirror refuses dirty mirror unless force: true
      const refused = await mgr.removeMirror({
        environmentId: ENV_1,
        workspaceRoot: "/srv/dirty",
      });

      expect(refused.removed).toBe(false);
      expect(refused.action).toBe("protected");
      expect(await pathExists(dirtyMirrorDir)).toBe(true);

      const stats = await mgr.getCacheStats();
      expect(stats.configuredCapBytes).toBe(5 * GB);
      expect(stats.effectiveCapBytes).toBe(2 * GB);
      expect(stats.pinnedCount).toBe(1);
      expect(stats.dirtyCount).toBe(1);
      expect(stats.totalBytes).toBe(13000);

      // clearCache without includePinned skips both pinned and dirty
      const clearDefault = await mgr.clearCache();
      expect(clearDefault.removedCount).toBe(0);
      expect(clearDefault.skippedCount).toBe(2);

      // clearCache with includePinned removes pinned mirror but STILL preserves dirty mirror
      const clearWithPinned = await mgr.clearCache({ includePinned: true });
      await mgr.drainTrashQueue();
      expect(clearWithPinned.removedCount).toBe(1);
      expect(clearWithPinned.skippedCount).toBe(1);
      expect(await pathExists(pinnedMirrorDir)).toBe(false);
      expect(await pathExists(dirtyMirrorDir)).toBe(true);
      expect(stoppedMirrors).toContain("/srv/pinned");
    } finally {
      await fixture.cleanup();
    }
  });

  it("purges clean caches on auth revocation/unlink without standby recycling while preserving dirty/conflicted edits in recovery", async () => {
    const fixture = await createTempCacheRoot();

    try {
      const nowMs = 1_800_000_000_000;
      const stoppedEnvs: EnvironmentId[] = [];

      const mgr = createLocalMirrorCacheManager({
        cacheRoot: fixture.cacheRoot,
        nowFn: () => nowMs,
        onStopEnvironmentSync: async (environmentId) => {
          stoppedEnvs.push(environmentId);
        },
      });

      await mgr.initialize();

      const cleanEnv1Dir = NodePath.join(fixture.cacheRoot, "m", "env-1", "clean-repo");
      const dirtyEnv1Dir = NodePath.join(fixture.cacheRoot, "m", "env-1", "dirty-repo");

      const conflictedEnv1File = NodePath.join(fixture.cacheRoot, "f", "env-1", "docs", "draft.md");

      const conflictArtifactsDir = NodePath.join(fixture.cacheRoot, ".meta", "conflicts", "c-1");
      const otherEnv2Dir = NodePath.join(fixture.cacheRoot, "m", "env-2", "other-repo");

      await NodeFSP.mkdir(cleanEnv1Dir, { recursive: true });
      await NodeFSP.writeFile(NodePath.join(cleanEnv1Dir, "secret.ts"), "clean-synced-secret");
      await NodeFSP.mkdir(dirtyEnv1Dir, { recursive: true });
      await NodeFSP.writeFile(NodePath.join(dirtyEnv1Dir, "wip.ts"), "unpushed-local-work");
      await NodeFSP.mkdir(NodePath.dirname(conflictedEnv1File), { recursive: true });
      await NodeFSP.writeFile(conflictedEnv1File, "conflicted-local-draft");
      await NodeFSP.mkdir(conflictArtifactsDir, { recursive: true });
      await NodeFSP.writeFile(NodePath.join(conflictArtifactsDir, "remote.bin"), "remote-draft");
      await NodeFSP.mkdir(otherEnv2Dir, { recursive: true });
      await NodeFSP.writeFile(NodePath.join(otherEnv2Dir, "keep.ts"), "other-env");

      await mgr.recordOpen({
        kind: "mirror",
        environmentId: ENV_1,
        environmentLabel: "Prod Box",
        workspaceRoot: "/srv/clean",
        projectId: "proj-revoked",
        localPath: cleanEnv1Dir,
        sizeBytes: 3000,
      });
      await mgr.recordOpen({
        kind: "mirror",
        environmentId: ENV_1,
        environmentLabel: "Prod Box",
        workspaceRoot: "/srv/dirty",
        projectId: "proj-revoked",
        localPath: dirtyEnv1Dir,
        sizeBytes: 4000,
      });
      await mgr.recordOpen({
        kind: "single-file",
        environmentId: ENV_1,
        environmentLabel: "Prod Box",
        workspaceRoot: "/srv/docs",
        relativePath: "draft.md",
        localPath: conflictedEnv1File,
        conflictDirPath: conflictArtifactsDir,
        sizeBytes: 500,
      });
      await mgr.recordOpen({
        kind: "mirror",
        environmentId: ENV_2,
        environmentLabel: "Dev Box",
        workspaceRoot: "/srv/other",
        localPath: otherEnv2Dir,
        sizeBytes: 2000,
      });

      await mgr.updateMirrorState({
        environmentId: ENV_1,
        workspaceRoot: "/srv/dirty",
        dirty: true,
      });
      await mgr.updateSingleFileState({
        environmentId: ENV_1,
        workspaceRoot: "/srv/docs",
        relativePath: "draft.md",
        conflictCount: 1,
      });

      const result = await mgr.purgeEnvironmentOnRevocation({
        environmentId: ENV_1,
        environmentLabel: "Prod Box",
        reason: "revoked",
      });

      await mgr.drainTrashQueue();

      expect(stoppedEnvs).toEqual([ENV_1]);
      expect(result.purgedCount).toBe(1);
      expect(result.reclaimedBytes).toBe(3000);
      expect(result.preservedCount).toBe(2);
      expect(result.recoveryDirPath).not.toBeNull();
      expect(result.warning).toContain("2");

      // Clean files for revoked env are completely purged and NEVER recycled into standby
      expect(await pathExists(cleanEnv1Dir)).toBe(false);
      expect(await mgr.hasStandbySlot("proj-revoked")).toBe(false);

      // Dirty mirror & conflicted file were moved safely into recovery folder with manifest
      expect(await pathExists(dirtyEnv1Dir)).toBe(false);
      expect(await pathExists(conflictedEnv1File)).toBe(false);

      const dirtyRecovery = result.preservedEntries.find((e) => e.workspaceRoot === "/srv/dirty");

      const conflictRecovery = result.preservedEntries.find((e) => e.relativePath === "draft.md");

      expect(dirtyRecovery?.reason).toBe("dirty");
      expect(conflictRecovery?.reason).toBe("conflicted");
      expect(
        await NodeFSP.readFile(NodePath.join(dirtyRecovery!.recoveryPath, "wip.ts"), "utf8"),
      ).toBe("unpushed-local-work");
      expect(await NodeFSP.readFile(conflictRecovery!.recoveryPath, "utf8")).toBe(
        "conflicted-local-draft",
      );
      expect(
        await pathExists(NodePath.join(result.recoveryDirPath!, "recovery-manifest.json")),
      ).toBe(true);

      // Unrelated environment's mirror is untouched
      expect(await NodeFSP.readFile(NodePath.join(otherEnv2Dir, "keep.ts"), "utf8")).toBe(
        "other-env",
      );
      const stats = await mgr.getCacheStats();
      expect(stats.entries.map((e) => e.environmentId)).toEqual([ENV_2]);
    } finally {
      await fixture.cleanup();
    }
  });
});
