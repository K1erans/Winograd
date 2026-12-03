import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";
import * as C from "./index.ts";

const j = <S extends Schema.Decoder<unknown>>(s: S, raw: string) =>
  Schema.decodeSync(Schema.fromJsonString(s))(raw);

const c = (s: Schema.Decoder<unknown>, raw: string, want: string) =>
  expect(JSON.stringify(j(s, raw))).toContain(want);

const s40 = `"${"a".repeat(40)}"`;
const sA = `"${"a".repeat(64)}"`;
const sB = `"${"b".repeat(64)}"`;
const big = '{"relativePath":"data/big.bin","sizeBytes":15000000,"mtimeMs":300}';
const flt = '{"includeGlobs":["dist/public/**"],"excludeGlobs":["datasets/**"]}';

const sv =
  '{"exceeded":true,"totalFiles":30000,"totalBytes":600000000,"maxFiles":25000,"maxBytes":500000000,"topDirectories":[{"path":"datasets","fileCount":28000,"totalBytes":550000000}]}';

const ws = '"environmentId":"env-1","workspaceRoot":"/r"';

describe("localMirror contracts & settings", () => {
  it("decodes localMirror, IPC, worktree-delta, watch, and ClientSettings/ServerSettings contracts", () => {
    const d = C.DEFAULT_CLIENT_SETTINGS;
    const empty = { includeGlobs: [], excludeGlobs: [] };

    const srv = j(
      C.ServerSettings,
      '{"preferSshOpen":true,"localMirrorMaxCacheBytes":1024,"localMirrorAutoEvict":false}',
    );

    expect([
      d.preferSshOpen,
      C.DEFAULT_LOCAL_MIRROR_MAX_CACHE_BYTES,
      d.localMirrorAutoEvict,
      d.localMirrorSweepSingleFilesOnQuit,
      d.localMirrorPrewarmEnabled,
    ]).toEqual([false, 5 * 1024 ** 3, true, true, true]);
    expect(["preferSshOpen" in srv, "localMirrorMaxCacheBytes" in srv]).toEqual([false, false]);
    expect([C.LOCAL_MIRROR_SAFETY_VALVE_MAX_FILES, C.LOCAL_MIRROR_SAFETY_VALVE_MAX_BYTES]).toEqual([
      25_000,
      500 * 1024 ** 2,
    ]);
    expect([
      C.DEFAULT_LOCAL_MIRROR_FILTER_OVERRIDES,
      C.DEFAULT_SERVER_SETTINGS.localMirrorFilter,
    ]).toEqual([empty, empty]);
    expect(C.PROJECT_SCOPED_SERVER_SETTING_KEYS.includes("localMirrorFilter")).toBe(true);

    c(
      C.LocalMirrorManifestResponseSchema,
      `{"workspaceRoot":"/work/repo","entries":[{"kind":"dir","relativePath":"src","mtimeMs":100},{"kind":"file","relativePath":"src/index.ts","sha256":${sA},"sizeBytes":42,"mtimeMs":200,"executable":false}],"skippedLargeFiles":[${big}],"totalFiles":1,"totalBytes":42}`,
      '"relativePath":"data/big.bin"',
    );
    c(
      C.LocalMirrorPackMetaSchema,
      '{"workspaceRoot":"/work/repo","dirs":["src"],"skippedLargeFiles":[],"totalFiles":1,"totalBytes":42,"suppressedBasePaths":["src/dirty.ts"]}',
      '"suppressedBasePaths":["src/dirty.ts"]',
    );
    c(
      C.LocalMirrorOpsRequestSchema,
      `{"op":"rename","workspaceRoot":"/work/repo","fromRelativePath":"src/a.ts","toRelativePath":"src/b.ts","expectedFromSha256":${sB},"expectedToSha256":"NONE"}`,
      '"expectedToSha256":"NONE"',
    );
    c(
      C.ClientSettingsSchema,
      '{"preferSshOpen":true,"localMirrorMaxCacheBytes":2147483648,"localMirrorAutoEvict":false,"localMirrorSweepSingleFilesOnQuit":false,"localMirrorPrewarmEnabled":false}',
      '"preferSshOpen":true',
    );
    c(
      C.ClientSettingsPatch,
      '{"preferSshOpen":true,"localMirrorAutoEvict":false}',
      '"preferSshOpen":true',
    );
    c(
      C.ServerSettingsPatch,
      `{"localMirrorFilter":${flt},"projectSettingsOverrides":{"proj-1":{"localMirrorFilter":${flt}}}}`,
      '"datasets/**"',
    );
    c(
      C.LocalMirrorManifestRequestSchema,
      `{"workspaceRoot":"/r","summaryOnly":true,"filterOverrides":${flt},"safetyValveMaxFiles":100,"safetyValveMaxBytes":1024}`,
      '"summaryOnly":true',
    );
    c(
      C.LocalMirrorManifestResponseSchema,
      `{"workspaceRoot":"/r","entries":[],"skippedLargeFiles":[{"relativePath":"data/big.bin","sizeBytes":15000000,"mtimeMs":300,"sha256":"${"c".repeat(64)}"}],"totalFiles":30000,"totalBytes":600000000,"safetyValve":${sv},"appliedFilter":${flt}}`,
      '"path":"datasets"',
    );
    c(
      C.DesktopLocalMirrorOpenWorkspaceInputSchema,
      `{${ws},"proceedDespiteSafetyValve":true,"filterOverrides":${flt}}`,
      '"proceedDespiteSafetyValve":true',
    );
    c(
      C.DesktopLocalMirrorOpenWorkspaceResultSchema,
      `{"ok":false,"code":"safety-valve-exceeded","message":"exceeded","safetyValve":${sv}}`,
      '"code":"safety-valve-exceeded"',
    );
    c(
      C.DesktopLocalMirrorWorkspaceStatusSchema,
      `{${ws},"localPath":"/c/r","state":"synced","syncedFiles":10,"skippedLargeFiles":1,"skippedLargeFileEntries":[${big}],"conflicts":[]}`,
      '"skippedLargeFileEntries"',
    );
    c(
      C.DesktopLocalMirrorDownloadSkippedFileInputSchema,
      `{${ws},"relativePath":"data/big.bin"}`,
      '"relativePath":"data/big.bin"',
    );
    c(C.DesktopLocalMirrorPinMirrorInputSchema, `{${ws},"pinned":true}`, '"pinned":true');
    c(
      C.DesktopLocalMirrorRemoveMirrorResultSchema,
      '{"removed":true,"action":"recycled","reclaimedBytes":4096,"standbyPath":"/c/.s"}',
      '"action":"recycled"',
    );
    c(
      C.DesktopLocalMirrorClearCacheResultSchema,
      '{"removedCount":2,"recycledCount":1,"skippedCount":1,"reclaimedBytes":8192}',
      '"removedCount":2',
    );
    c(
      C.DesktopLocalMirrorCacheStatsSchema,
      `{"totalBytes":4096,"configuredCapBytes":${C.DEFAULT_LOCAL_MIRROR_MAX_CACHE_BYTES},"effectiveCapBytes":2147483648,"freeDiskBytes":21474836480,"mirrorCount":1,"singleFileCount":0,"pinnedCount":1,"dirtyCount":0,"conflictedCount":0,"standbyCount":1,"pendingTrashCount":0,"entries":[{"key":"k1","kind":"mirror",${ws},"localPath":"/c/r","openCount":3,"lastOpenedAt":1000,"lastActivityAt":1200,"sizeBytes":4096,"pinned":true,"active":false,"dirty":false,"conflictCount":0}]}`,
      '"key":"k1"',
    );
    c(
      C.DesktopLocalMirrorPurgeEnvironmentResultSchema,
      '{"environmentId":"env-1","purgedCount":2,"reclaimedBytes":4096,"preservedCount":1,"recoveryDirPath":"/c/rec","preservedEntries":[{"key":"d1","kind":"mirror","workspaceRoot":"/r","reason":"dirty","recoveryPath":"/c/rec/r"}],"warning":"Preserved 1."}',
      '"key":"d1"',
    );
    c(
      C.LocalMirrorWorktreeDeltaRequestSchema,
      `{"workspaceRoot":"/wt","baseWorkspaceRoot":"/m","baseCommitSha":${s40},"baseManifestRev":4,"baseEntries":[{"relativePath":"src/app.ts","sha256":${sB},"executable":false}]}`,
      '"baseEntries"',
    );
    c(
      C.LocalMirrorWorktreeDeltaMetaSchema,
      `{"workspaceRoot":"/wt","baseCommitSha":${s40},"targetCommitSha":${s40},"baseManifestRev":4,"targetManifestRev":5,"deltaCount":3,"skippedLargeFiles":[],"dirs":["src"],"appliedFilter":${flt}}`,
      '"excludeGlobs":["datasets/**"]',
    );
    c(
      C.LocalMirrorWatchClientMessageSchema,
      '{"type":"subscribe","watchId":"w1","workspaceRoot":"/wt","supportsZstdDictDelta":true}',
      '"type":"subscribe"',
    );
    c(
      C.LocalMirrorWatchServerMessageSchema,
      `{"type":"delta","watchId":"w1","relativePath":"src/app.ts","sha256":${sB},"baseSha256":${sB},"sizeBytes":1200,"mtimeMs":500,"executable":false,"encoding":"zstd-dict","contentBase64":"AAAA"}`,
      '"type":"delta"',
    );
    c(
      C.DesktopLocalMirrorPrewarmProjectInputSchema,
      `{${ws},"projectId":"proj-1","environmentLabel":"Prod"}`,
      '"projectId":"proj-1"',
    );
    c(
      C.DesktopLocalMirrorPrewarmWorktreeInputSchema,
      `{"environmentId":"env-1","projectId":"proj-1","workspaceRoot":"/wt","targetCommitSha":${s40}}`,
      '"workspaceRoot":"/wt"',
    );
    c(
      C.DesktopLocalMirrorCancelPrewarmInputSchema,
      '{"environmentId":"env-1","kind":"worktree"}',
      '"kind":"worktree"',
    );
    c(C.DesktopLocalMirrorSetPrewarmEnabledInputSchema, '{"enabled":false}', '"enabled":false');
    c(
      C.DesktopLocalMirrorPrewarmResultSchema,
      '{"status":"skipped-safety-valve","reason":"exceeded"}',
      '"status":"skipped-safety-valve"',
    );
  });
});
