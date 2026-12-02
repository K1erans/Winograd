import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  ClientSettingsPatch,
  ClientSettingsSchema,
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_LOCAL_MIRROR_FILTER_OVERRIDES,
  DEFAULT_LOCAL_MIRROR_MAX_CACHE_BYTES,
  DEFAULT_SERVER_SETTINGS,
  DesktopLocalMirrorCacheStatsSchema,
  DesktopLocalMirrorCancelPrewarmInputSchema,
  DesktopLocalMirrorClearCacheResultSchema,
  DesktopLocalMirrorDownloadSkippedFileInputSchema,
  DesktopLocalMirrorOpenWorkspaceInputSchema,
  DesktopLocalMirrorOpenWorkspaceResultSchema,
  DesktopLocalMirrorPinMirrorInputSchema,
  DesktopLocalMirrorPrewarmProjectInputSchema,
  DesktopLocalMirrorPrewarmResultSchema,
  DesktopLocalMirrorPrewarmWorktreeInputSchema,
  DesktopLocalMirrorPurgeEnvironmentResultSchema,
  DesktopLocalMirrorRemoveMirrorResultSchema,
  DesktopLocalMirrorSetPrewarmEnabledInputSchema,
  DesktopLocalMirrorWorkspaceStatusSchema,
  EnvironmentId,
  LOCAL_MIRROR_SAFETY_VALVE_MAX_BYTES,
  LOCAL_MIRROR_SAFETY_VALVE_MAX_FILES,
  LocalMirrorFilterOverridesSchema,
  LocalMirrorManifestRequestSchema,
  LocalMirrorManifestResponseSchema,
  LocalMirrorOpsRequestSchema,
  LocalMirrorPackMetaSchema,
  LocalMirrorWatchClientMessageSchema,
  LocalMirrorWatchServerMessageSchema,
  LocalMirrorWorktreeDeltaMetaSchema,
  LocalMirrorWorktreeDeltaRequestSchema,
  PROJECT_SCOPED_SERVER_SETTING_KEYS,
  ProjectId,
  ServerSettings,
  ServerSettingsPatch,
} from "./index.ts";

const decodeManifestRequest = Schema.decodeUnknownSync(LocalMirrorManifestRequestSchema);
const decodeManifestResponse = Schema.decodeUnknownSync(LocalMirrorManifestResponseSchema);
const decodePackMeta = Schema.decodeUnknownSync(LocalMirrorPackMetaSchema);
const decodeOpsRequest = Schema.decodeUnknownSync(LocalMirrorOpsRequestSchema);
const decodeClientSettings = Schema.decodeUnknownSync(ClientSettingsSchema);
const decodeClientSettingsPatch = Schema.decodeUnknownSync(ClientSettingsPatch);
const decodeServerSettings = Schema.decodeUnknownSync(ServerSettings);
const decodeServerSettingsPatch = Schema.decodeUnknownSync(ServerSettingsPatch);
const decodeFilterOverrides = Schema.decodeUnknownSync(LocalMirrorFilterOverridesSchema);

const decodeOpenWorkspaceInput = Schema.decodeUnknownSync(
  DesktopLocalMirrorOpenWorkspaceInputSchema,
);

const decodeOpenWorkspaceResult = Schema.decodeUnknownSync(
  DesktopLocalMirrorOpenWorkspaceResultSchema,
);

const decodePrewarmProjectInput = Schema.decodeSync(DesktopLocalMirrorPrewarmProjectInputSchema);
const decodePrewarmWorktreeInput = Schema.decodeSync(DesktopLocalMirrorPrewarmWorktreeInputSchema);
const decodeCancelPrewarmInput = Schema.decodeSync(DesktopLocalMirrorCancelPrewarmInputSchema);

const decodeSetPrewarmEnabledInput = Schema.decodeSync(
  DesktopLocalMirrorSetPrewarmEnabledInputSchema,
);

const decodePrewarmResult = Schema.decodeSync(DesktopLocalMirrorPrewarmResultSchema);

const decodeWorkspaceStatus = Schema.decodeUnknownSync(DesktopLocalMirrorWorkspaceStatusSchema);

const decodeDownloadSkippedFileInput = Schema.decodeUnknownSync(
  DesktopLocalMirrorDownloadSkippedFileInputSchema,
);

const decodePinMirrorInput = Schema.decodeUnknownSync(DesktopLocalMirrorPinMirrorInputSchema);

const decodeRemoveMirrorResult = Schema.decodeUnknownSync(
  DesktopLocalMirrorRemoveMirrorResultSchema,
);

const decodeClearCacheResult = Schema.decodeUnknownSync(DesktopLocalMirrorClearCacheResultSchema);
const decodeCacheStats = Schema.decodeUnknownSync(DesktopLocalMirrorCacheStatsSchema);

const decodePurgeEnvironmentResult = Schema.decodeUnknownSync(
  DesktopLocalMirrorPurgeEnvironmentResultSchema,
);

describe("localMirror contracts & preferSshOpen setting", () => {
  it("decodes manifest, pack meta, and ops schemas", () => {
    const manifest = decodeManifestResponse({
      workspaceRoot: "/work/repo",
      entries: [
        { kind: "dir", relativePath: "src", mtimeMs: 100 },
        {
          kind: "file",
          relativePath: "src/index.ts",
          sha256: "a".repeat(64),
          sizeBytes: 42,
          mtimeMs: 200,
          executable: false,
        },
      ],
      skippedLargeFiles: [{ relativePath: "data/big.bin", sizeBytes: 15_000_000, mtimeMs: 300 }],
      totalFiles: 1,
      totalBytes: 42,
    });

    expect(manifest.entries).toHaveLength(2);
    expect(manifest.skippedLargeFiles).toHaveLength(1);

    const packMeta = decodePackMeta({
      workspaceRoot: "/work/repo",
      dirs: ["src"],
      skippedLargeFiles: [],
      totalFiles: 1,
      totalBytes: 42,
    });

    expect(packMeta.dirs).toEqual(["src"]);

    const renameOp = decodeOpsRequest({
      op: "rename",
      workspaceRoot: "/work/repo",
      fromRelativePath: "src/a.ts",
      toRelativePath: "src/b.ts",
      expectedFromSha256: "b".repeat(64),
    });

    expect(renameOp.op).toBe("rename");
  });

  it("defaults preferSshOpen to false in ClientSettings and excludes it from ServerSettings", () => {
    expect(DEFAULT_CLIENT_SETTINGS.preferSshOpen).toBe(false);

    const decoded = decodeClientSettings({ preferSshOpen: true });
    expect(decoded.preferSshOpen).toBe(true);

    const patch = decodeClientSettingsPatch({ preferSshOpen: true });
    expect(patch.preferSshOpen).toBe(true);

    const serverDecoded = decodeServerSettings({
      preferSshOpen: true,
    });

    expect("preferSshOpen" in serverDecoded).toBe(false);
  });

  it("decodes safety valve, per-project localMirrorFilter settings, and skipped-file IPC schemas", () => {
    expect(LOCAL_MIRROR_SAFETY_VALVE_MAX_FILES).toBe(25_000);
    expect(LOCAL_MIRROR_SAFETY_VALVE_MAX_BYTES).toBe(500 * 1024 * 1024);
    expect(DEFAULT_LOCAL_MIRROR_FILTER_OVERRIDES).toEqual({
      includeGlobs: [],
      excludeGlobs: [],
    });
    expect(DEFAULT_SERVER_SETTINGS.localMirrorFilter).toEqual({
      includeGlobs: [],
      excludeGlobs: [],
    });
    expect(PROJECT_SCOPED_SERVER_SETTING_KEYS).toContain("localMirrorFilter");

    const filter = decodeFilterOverrides({
      includeGlobs: ["dist/public/**"],
      excludeGlobs: ["datasets/**"],
    });

    expect(filter.includeGlobs).toEqual(["dist/public/**"]);

    const projectId = ProjectId.make("proj-1");

    const serverPatch = decodeServerSettingsPatch({
      localMirrorFilter: filter,
      projectSettingsOverrides: {
        [projectId]: { localMirrorFilter: filter },
      },
    });

    expect(serverPatch.localMirrorFilter).toEqual(filter);
    expect(serverPatch.projectSettingsOverrides?.[projectId]?.localMirrorFilter).toEqual(filter);

    const manifestReq = decodeManifestRequest({
      workspaceRoot: "/work/repo",
      summaryOnly: true,
      filterOverrides: filter,
      safetyValveMaxFiles: 100,
      safetyValveMaxBytes: 1024,
    });

    expect(manifestReq.summaryOnly).toBe(true);

    const manifestResp = decodeManifestResponse({
      workspaceRoot: "/work/repo",
      entries: [],
      skippedLargeFiles: [
        {
          relativePath: "data/big.bin",
          sizeBytes: 15_000_000,
          mtimeMs: 300,
          sha256: "c".repeat(64),
        },
      ],
      totalFiles: 30_000,
      totalBytes: 600 * 1024 * 1024,
      safetyValve: {
        exceeded: true,
        totalFiles: 30_000,
        totalBytes: 600 * 1024 * 1024,
        maxFiles: 25_000,
        maxBytes: 500 * 1024 * 1024,
        topDirectories: [{ path: "datasets", fileCount: 28_000, totalBytes: 550 * 1024 * 1024 }],
      },
      appliedFilter: filter,
    });

    expect(manifestResp.safetyValve?.exceeded).toBe(true);
    expect(manifestResp.safetyValve?.topDirectories[0]?.path).toBe("datasets");
    expect(manifestResp.appliedFilter).toEqual(filter);

    const openInput = decodeOpenWorkspaceInput({
      environmentId: EnvironmentId.make("env-1"),
      workspaceRoot: "/work/repo",
      proceedDespiteSafetyValve: true,
      filterOverrides: filter,
    });

    expect(openInput.proceedDespiteSafetyValve).toBe(true);

    const paused = decodeOpenWorkspaceResult({
      ok: false,
      code: "safety-valve-exceeded",
      message: "Workspace exceeds safety valve",
      safetyValve: manifestResp.safetyValve!,
    });

    expect(paused.ok).toBe(false);

    if (!paused.ok && paused.code === "safety-valve-exceeded") {
      expect(paused.safetyValve.totalFiles).toBe(30_000);
    }

    const status = decodeWorkspaceStatus({
      environmentId: EnvironmentId.make("env-1"),
      workspaceRoot: "/work/repo",
      localPath: "/cache/m/env-1/repo",
      state: "synced",
      syncedFiles: 10,
      skippedLargeFiles: 1,
      skippedLargeFileEntries: [
        { relativePath: "data/big.bin", sizeBytes: 15_000_000, mtimeMs: 300 },
      ],
      conflicts: [],
    });

    expect(status.skippedLargeFileEntries).toHaveLength(1);

    const downloadInput = decodeDownloadSkippedFileInput({
      environmentId: EnvironmentId.make("env-1"),
      workspaceRoot: "/work/repo",
      relativePath: "data/big.bin",
    });

    expect(downloadInput.relativePath).toBe("data/big.bin");
  });

  it("defaults Local Mirror cache cap & retention toggles in ClientSettings and excludes them from ServerSettings", () => {
    expect(DEFAULT_LOCAL_MIRROR_MAX_CACHE_BYTES).toBe(5 * 1024 * 1024 * 1024);
    expect(DEFAULT_CLIENT_SETTINGS.localMirrorMaxCacheBytes).toBe(5 * 1024 * 1024 * 1024);
    expect(DEFAULT_CLIENT_SETTINGS.localMirrorAutoEvict).toBe(true);
    expect(DEFAULT_CLIENT_SETTINGS.localMirrorSweepSingleFilesOnQuit).toBe(true);
    expect(DEFAULT_CLIENT_SETTINGS.localMirrorPrewarmEnabled).toBe(true);

    const decoded = decodeClientSettings({
      localMirrorMaxCacheBytes: 2 * 1024 * 1024 * 1024,
      localMirrorAutoEvict: false,
      localMirrorSweepSingleFilesOnQuit: false,
      localMirrorPrewarmEnabled: false,
    });

    expect(decoded.localMirrorMaxCacheBytes).toBe(2 * 1024 * 1024 * 1024);
    expect(decoded.localMirrorAutoEvict).toBe(false);
    expect(decoded.localMirrorSweepSingleFilesOnQuit).toBe(false);
    expect(decoded.localMirrorPrewarmEnabled).toBe(false);

    const patch = decodeClientSettingsPatch({
      localMirrorMaxCacheBytes: 1024 * 1024 * 1024,
      localMirrorAutoEvict: false,
    });

    expect(patch.localMirrorMaxCacheBytes).toBe(1024 * 1024 * 1024);
    expect(patch.localMirrorAutoEvict).toBe(false);

    const serverDecoded = decodeServerSettings({
      localMirrorMaxCacheBytes: 1024,
      localMirrorAutoEvict: false,
    });

    expect("localMirrorMaxCacheBytes" in serverDecoded).toBe(false);
    expect("localMirrorAutoEvict" in serverDecoded).toBe(false);
  });

  it("decodes Local Mirror cache management and revocation purge IPC schemas", () => {
    const pin = decodePinMirrorInput({
      environmentId: "env-1",
      workspaceRoot: "/srv/repo",
      pinned: true,
    });

    expect(pin.pinned).toBe(true);

    const removed = decodeRemoveMirrorResult({
      removed: true,
      action: "recycled",
      reclaimedBytes: 4096,
      standbyPath: "/cache/.meta/.standby-proj-1",
    });

    expect(removed.action).toBe("recycled");

    const cleared = decodeClearCacheResult({
      removedCount: 2,
      recycledCount: 1,
      skippedCount: 1,
      reclaimedBytes: 8192,
    });

    expect(cleared.removedCount).toBe(2);

    const stats = decodeCacheStats({
      totalBytes: 4096,
      configuredCapBytes: DEFAULT_LOCAL_MIRROR_MAX_CACHE_BYTES,
      effectiveCapBytes: 2 * 1024 * 1024 * 1024,
      freeDiskBytes: 20 * 1024 * 1024 * 1024,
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
          workspaceRoot: "/srv/repo",
          localPath: "/cache/m/env/repo",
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

    const purged = decodePurgeEnvironmentResult({
      environmentId: "env-1",
      purgedCount: 2,
      reclaimedBytes: 4096,
      preservedCount: 1,
      recoveryDirPath: "/cache/.meta/recovery/env-1-1000",
      preservedEntries: [
        {
          key: "dirty-1",
          kind: "mirror",
          workspaceRoot: "/srv/repo-dirty",
          reason: "dirty",
          recoveryPath: "/cache/.meta/recovery/env-1-1000/repo-dirty",
        },
      ],
      warning: "Preserved 1 Local Mirror with unpushed edits.",
    });

    expect(purged.preservedEntries).toHaveLength(1);
  });

  it("decodes worktree-delta request/meta schemas and zstd-dict watch delta frames", () => {
    const decodeDeltaRequest = Schema.decodeUnknownSync(LocalMirrorWorktreeDeltaRequestSchema);
    const decodeDeltaMeta = Schema.decodeUnknownSync(LocalMirrorWorktreeDeltaMetaSchema);
    const decodeWatchClient = Schema.decodeUnknownSync(LocalMirrorWatchClientMessageSchema);
    const decodeWatchServer = Schema.decodeUnknownSync(LocalMirrorWatchServerMessageSchema);

    const req = decodeDeltaRequest({
      workspaceRoot: "/srv/wt-feature",
      baseWorkspaceRoot: "/srv/main",
      baseCommitSha: "a".repeat(40),
      baseManifestRev: 4,
      baseEntries: [{ relativePath: "src/app.ts", sha256: "b".repeat(64), executable: false }],
    });

    expect(req.baseManifestRev).toBe(4);
    expect(req.baseEntries).toHaveLength(1);

    const meta = decodeDeltaMeta({
      workspaceRoot: "/srv/wt-feature",
      baseCommitSha: "a".repeat(40),
      targetCommitSha: "c".repeat(40),
      baseManifestRev: 4,
      targetManifestRev: 5,
      deltaCount: 3,
      skippedLargeFiles: [],
      dirs: ["src"],
    });

    expect(meta.deltaCount).toBe(3);

    const sub = decodeWatchClient({
      type: "subscribe",
      watchId: "w1",
      workspaceRoot: "/srv/wt-feature",
      supportsZstdDictDelta: true,
    });

    expect(sub.type).toBe("subscribe");

    const deltaFrame = decodeWatchServer({
      type: "delta",
      watchId: "w1",
      relativePath: "src/app.ts",
      sha256: "c".repeat(64),
      baseSha256: "b".repeat(64),
      sizeBytes: 1200,
      mtimeMs: 500,
      executable: false,
      encoding: "zstd-dict",
      contentBase64: "AAAA",
    });

    expect(deltaFrame.type).toBe("delta");
  });

  it("decodes Local Mirror predictive pre-warm IPC schemas", () => {
    const projectInput = decodePrewarmProjectInput({
      environmentId: "env-1",
      projectId: "proj-1",
      workspaceRoot: "/srv/repo",
      environmentLabel: "Prod Box",
    });

    expect(projectInput.projectId).toBe("proj-1");

    const worktreeInput = decodePrewarmWorktreeInput({
      environmentId: "env-1",
      projectId: "proj-1",
      workspaceRoot: "/srv/wt-feature",
      targetCommitSha: "b".repeat(40),
    });

    expect(worktreeInput.workspaceRoot).toBe("/srv/wt-feature");

    const cancelInput = decodeCancelPrewarmInput({
      environmentId: "env-1",
      kind: "worktree",
    });

    expect(cancelInput.kind).toBe("worktree");

    const enabledInput = decodeSetPrewarmEnabledInput({
      enabled: false,
    });

    expect(enabledInput.enabled).toBe(false);

    const result = decodePrewarmResult({
      status: "skipped-safety-valve",
      reason: "exceeded 25000 files",
    });

    expect(result.status).toBe("skipped-safety-valve");
  });
});
