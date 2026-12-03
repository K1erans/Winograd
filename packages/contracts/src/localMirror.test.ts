import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import * as C from "./index.ts";

const dec = Schema.decodeSync;
const decServerSettings = Schema.decodeUnknownSync(C.ServerSettings);

describe("localMirror contracts & settings", () => {
  it("decodes manifest, pack meta (suppressedBasePaths), ops (expectedToSha256), and ClientSettings scoping", () => {
    const shaA = "a".repeat(64);
    const shaB = "b".repeat(64);
    const big = { relativePath: "data/big.bin", sizeBytes: 15_000_000, mtimeMs: 300 };

    const m = dec(C.LocalMirrorManifestResponseSchema)({
      workspaceRoot: "/work/repo",
      entries: [
        { kind: "dir", relativePath: "src", mtimeMs: 100 },
        {
          kind: "file",
          relativePath: "src/index.ts",
          sha256: shaA,
          sizeBytes: 42,
          mtimeMs: 200,
          executable: false,
        },
      ],
      skippedLargeFiles: [big],
      totalFiles: 1,
      totalBytes: 42,
    });

    expect([m.entries.length, m.skippedLargeFiles.length]).toEqual([2, 1]);

    const pm = dec(C.LocalMirrorPackMetaSchema)({
      workspaceRoot: "/work/repo",
      dirs: ["src"],
      skippedLargeFiles: [],
      totalFiles: 1,
      totalBytes: 42,
      suppressedBasePaths: ["src/dirty.ts"],
    });

    expect(pm.suppressedBasePaths).toEqual(["src/dirty.ts"]);

    const op = dec(C.LocalMirrorOpsRequestSchema)({
      op: "rename",
      workspaceRoot: "/work/repo",
      fromRelativePath: "src/a.ts",
      toRelativePath: "src/b.ts",
      expectedFromSha256: shaB,
      expectedToSha256: "NONE",
    });

    expect(op.op).toBe("rename");

    const d = C.DEFAULT_CLIENT_SETTINGS;
    expect([
      d.preferSshOpen,
      C.DEFAULT_LOCAL_MIRROR_MAX_CACHE_BYTES,
      d.localMirrorAutoEvict,
    ]).toEqual([false, 5 * 1024 ** 3, true]);
    expect([d.localMirrorSweepSingleFilesOnQuit, d.localMirrorPrewarmEnabled]).toEqual([
      true,
      true,
    ]);

    const cs = dec(C.ClientSettingsSchema)({
      preferSshOpen: true,
      localMirrorMaxCacheBytes: 2 * 1024 ** 3,
      localMirrorAutoEvict: false,
      localMirrorSweepSingleFilesOnQuit: false,
      localMirrorPrewarmEnabled: false,
    });

    expect(cs.preferSshOpen).toBe(true);
    expect(
      dec(C.ClientSettingsPatch)({ preferSshOpen: true, localMirrorAutoEvict: false })
        .preferSshOpen,
    ).toBe(true);

    const srv = decServerSettings({
      preferSshOpen: true,
      localMirrorMaxCacheBytes: 1024,
      localMirrorAutoEvict: false,
    });

    expect(["preferSshOpen" in srv, "localMirrorMaxCacheBytes" in srv]).toEqual([false, false]);
  });

  it("decodes safety valve, project filters, cache/prewarm IPC, worktree-delta, and watch schemas", () => {
    const empty = { includeGlobs: [], excludeGlobs: [] };
    expect([C.LOCAL_MIRROR_SAFETY_VALVE_MAX_FILES, C.LOCAL_MIRROR_SAFETY_VALVE_MAX_BYTES]).toEqual([
      25_000,
      500 * 1024 * 1024,
    ]);
    expect([
      C.DEFAULT_LOCAL_MIRROR_FILTER_OVERRIDES,
      C.DEFAULT_SERVER_SETTINGS.localMirrorFilter,
    ]).toEqual([empty, empty]);
    expect(C.PROJECT_SCOPED_SERVER_SETTING_KEYS).toContain("localMirrorFilter");

    const filter = dec(C.LocalMirrorFilterOverridesSchema)({
      includeGlobs: ["dist/public/**"],
      excludeGlobs: ["datasets/**"],
    });

    const pid = C.ProjectId.make("proj-1");
    const eid = C.EnvironmentId.make("env-1");

    const sv = {
      exceeded: true,
      totalFiles: 30_000,
      totalBytes: 600 * 1024 * 1024,
      maxFiles: 25_000,
      maxBytes: 500 * 1024 * 1024,
      topDirectories: [{ path: "datasets", fileCount: 28_000, totalBytes: 550 * 1024 * 1024 }],
    };

    const big = { relativePath: "data/big.bin", sizeBytes: 15_000_000, mtimeMs: 300 };

    const sp = dec(C.ServerSettingsPatch)({
      localMirrorFilter: filter,
      projectSettingsOverrides: { [pid]: { localMirrorFilter: filter } },
    });

    expect(sp.projectSettingsOverrides?.[pid]?.localMirrorFilter).toEqual(filter);
    expect(
      dec(C.LocalMirrorManifestRequestSchema)({
        workspaceRoot: "/r",
        summaryOnly: true,
        filterOverrides: filter,
        safetyValveMaxFiles: 100,
        safetyValveMaxBytes: 1024,
      }).summaryOnly,
    ).toBe(true);
    expect(
      dec(C.LocalMirrorManifestResponseSchema)({
        workspaceRoot: "/r",
        entries: [],
        skippedLargeFiles: [{ ...big, sha256: "c".repeat(64) }],
        totalFiles: 30_000,
        totalBytes: 600 * 1024 * 1024,
        safetyValve: sv,
        appliedFilter: filter,
      }).safetyValve?.topDirectories[0]?.path,
    ).toBe("datasets");
    expect(
      dec(C.DesktopLocalMirrorOpenWorkspaceInputSchema)({
        environmentId: eid,
        workspaceRoot: "/r",
        proceedDespiteSafetyValve: true,
        filterOverrides: filter,
      }).proceedDespiteSafetyValve,
    ).toBe(true);
    expect(
      dec(C.DesktopLocalMirrorOpenWorkspaceResultSchema)({
        ok: false,
        code: "safety-valve-exceeded",
        message: "exceeded",
        safetyValve: sv,
      }).ok,
    ).toBe(false);
    expect(
      dec(C.DesktopLocalMirrorWorkspaceStatusSchema)({
        environmentId: eid,
        workspaceRoot: "/r",
        localPath: "/c/r",
        state: "synced",
        syncedFiles: 10,
        skippedLargeFiles: 1,
        skippedLargeFileEntries: [big],
        conflicts: [],
      }).skippedLargeFileEntries,
    ).toHaveLength(1);
    expect(
      dec(C.DesktopLocalMirrorDownloadSkippedFileInputSchema)({
        environmentId: eid,
        workspaceRoot: "/r",
        relativePath: "data/big.bin",
      }).relativePath,
    ).toBe("data/big.bin");
    expect(
      dec(C.DesktopLocalMirrorPinMirrorInputSchema)({
        environmentId: "env-1",
        workspaceRoot: "/r",
        pinned: true,
      }).pinned,
    ).toBe(true);
    expect(
      dec(C.DesktopLocalMirrorRemoveMirrorResultSchema)({
        removed: true,
        action: "recycled",
        reclaimedBytes: 4096,
        standbyPath: "/c/.s",
      }).action,
    ).toBe("recycled");
    expect(
      dec(C.DesktopLocalMirrorClearCacheResultSchema)({
        removedCount: 2,
        recycledCount: 1,
        skippedCount: 1,
        reclaimedBytes: 8192,
      }).removedCount,
    ).toBe(2);

    const stats = dec(C.DesktopLocalMirrorCacheStatsSchema)({
      totalBytes: 4096,
      configuredCapBytes: C.DEFAULT_LOCAL_MIRROR_MAX_CACHE_BYTES,
      effectiveCapBytes: 2 * 1024 ** 3,
      freeDiskBytes: 20 * 1024 ** 3,
      mirrorCount: 1,
      singleFileCount: 0,
      pinnedCount: 1,
      dirtyCount: 0,
      conflictedCount: 0,
      standbyCount: 1,
      pendingTrashCount: 0,
      entries: [
        {
          key: "k1",
          kind: "mirror",
          environmentId: "env-1",
          workspaceRoot: "/r",
          localPath: "/c/r",
          openCount: 3,
          lastOpenedAt: 1000,
          lastActivityAt: 1200,
          sizeBytes: 4096,
          pinned: true,
          active: false,
          dirty: false,
          conflictCount: 0,
        },
      ],
    });

    expect(stats.entries).toHaveLength(1);

    const purge = dec(C.DesktopLocalMirrorPurgeEnvironmentResultSchema)({
      environmentId: "env-1",
      purgedCount: 2,
      reclaimedBytes: 4096,
      preservedCount: 1,
      recoveryDirPath: "/c/rec",
      preservedEntries: [
        {
          key: "d1",
          kind: "mirror",
          workspaceRoot: "/r",
          reason: "dirty",
          recoveryPath: "/c/rec/r",
        },
      ],
      warning: "Preserved 1.",
    });

    expect(purge.preservedEntries).toHaveLength(1);

    const sha40 = "a".repeat(40);
    const sha64 = "b".repeat(64);
    expect(
      dec(C.LocalMirrorWorktreeDeltaRequestSchema)({
        workspaceRoot: "/wt",
        baseWorkspaceRoot: "/m",
        baseCommitSha: sha40,
        baseManifestRev: 4,
        baseEntries: [{ relativePath: "src/app.ts", sha256: sha64, executable: false }],
      }).baseEntries,
    ).toHaveLength(1);
    expect(
      dec(C.LocalMirrorWorktreeDeltaMetaSchema)({
        workspaceRoot: "/wt",
        baseCommitSha: sha40,
        targetCommitSha: sha40,
        baseManifestRev: 4,
        targetManifestRev: 5,
        deltaCount: 3,
        skippedLargeFiles: [],
        dirs: ["src"],
        appliedFilter: filter,
      }).appliedFilter?.excludeGlobs,
    ).toEqual(["datasets/**"]);
    expect(
      dec(C.LocalMirrorWatchClientMessageSchema)({
        type: "subscribe",
        watchId: "w1",
        workspaceRoot: "/wt",
        supportsZstdDictDelta: true,
      }).type,
    ).toBe("subscribe");
    expect(
      dec(C.LocalMirrorWatchServerMessageSchema)({
        type: "delta",
        watchId: "w1",
        relativePath: "src/app.ts",
        sha256: sha64,
        baseSha256: sha64,
        sizeBytes: 1200,
        mtimeMs: 500,
        executable: false,
        encoding: "zstd-dict",
        contentBase64: "AAAA",
      }).type,
    ).toBe("delta");
    expect(
      dec(C.DesktopLocalMirrorPrewarmProjectInputSchema)({
        environmentId: "env-1",
        projectId: "proj-1",
        workspaceRoot: "/r",
        environmentLabel: "Prod",
      }).projectId,
    ).toBe("proj-1");
    expect(
      dec(C.DesktopLocalMirrorPrewarmWorktreeInputSchema)({
        environmentId: "env-1",
        projectId: "proj-1",
        workspaceRoot: "/wt",
        targetCommitSha: sha40,
      }).workspaceRoot,
    ).toBe("/wt");
    expect(
      dec(C.DesktopLocalMirrorCancelPrewarmInputSchema)({
        environmentId: "env-1",
        kind: "worktree",
      }).kind,
    ).toBe("worktree");
    expect(dec(C.DesktopLocalMirrorSetPrewarmEnabledInputSchema)({ enabled: false }).enabled).toBe(
      false,
    );
    expect(
      dec(C.DesktopLocalMirrorPrewarmResultSchema)({
        status: "skipped-safety-valve",
        reason: "exceeded",
      }).status,
    ).toBe("skipped-safety-valve");
  });
});
