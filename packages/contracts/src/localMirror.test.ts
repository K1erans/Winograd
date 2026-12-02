import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  ClientSettingsPatch,
  ClientSettingsSchema,
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_LOCAL_MIRROR_MAX_CACHE_BYTES,
  DesktopLocalMirrorCacheStatsSchema,
  DesktopLocalMirrorClearCacheResultSchema,
  DesktopLocalMirrorPinMirrorInputSchema,
  DesktopLocalMirrorPurgeEnvironmentResultSchema,
  DesktopLocalMirrorRemoveMirrorResultSchema,
  LocalMirrorManifestResponseSchema,
  LocalMirrorOpsRequestSchema,
  LocalMirrorPackMetaSchema,
  LocalMirrorWatchClientMessageSchema,
  LocalMirrorWatchServerMessageSchema,
  LocalMirrorWorktreeDeltaMetaSchema,
  LocalMirrorWorktreeDeltaRequestSchema,
  ServerSettings,
} from "./index.ts";

const decodeManifestResponse = Schema.decodeUnknownSync(LocalMirrorManifestResponseSchema);
const decodePackMeta = Schema.decodeUnknownSync(LocalMirrorPackMetaSchema);
const decodeOpsRequest = Schema.decodeUnknownSync(LocalMirrorOpsRequestSchema);
const decodeClientSettings = Schema.decodeUnknownSync(ClientSettingsSchema);
const decodeClientSettingsPatch = Schema.decodeUnknownSync(ClientSettingsPatch);
const decodeServerSettings = Schema.decodeUnknownSync(ServerSettings);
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
});
