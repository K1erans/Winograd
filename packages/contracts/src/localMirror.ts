import * as S from "effect/Schema";
import {
  NonNegativeInt as NInt,
  PositiveInt as PInt,
  TrimmedNonEmptyString as Str,
} from "./baseSchemas.ts";

export const LOCAL_MIRROR_FILE_ROUTE = "/api/local-mirror/file" as const;
export const LOCAL_MIRROR_MANIFEST_ROUTE = "/api/local-mirror/manifest" as const;
export const LOCAL_MIRROR_PACK_ROUTE = "/api/local-mirror/pack" as const;
export const LOCAL_MIRROR_WORKTREE_DELTA_ROUTE = "/api/local-mirror/worktree-delta" as const;
export const LOCAL_MIRROR_OPS_ROUTE = "/api/local-mirror/ops" as const;
export const LOCAL_MIRROR_WS_ROUTE = "/ws/local-mirror" as const;

export const LOCAL_MIRROR_TICKET_HEADER = "x-t3-local-mirror-ticket" as const;
export const LOCAL_MIRROR_ENVIRONMENT_ID_HEADER = "x-t3-local-mirror-environment-id" as const;
export const LOCAL_MIRROR_WRITABLE_HEADER = "x-t3-local-mirror-writable" as const;
export const LOCAL_MIRROR_SHA256_HEADER = "x-local-mirror-sha256" as const;
export const LOCAL_MIRROR_EXECUTABLE_HEADER = "x-local-mirror-executable" as const;
export const LOCAL_MIRROR_SIZE_HEADER = "x-local-mirror-size" as const;
export const LOCAL_MIRROR_MTIME_HEADER = "x-local-mirror-mtime-ms" as const;
export const LOCAL_MIRROR_PACK_CACHE_HEADER = "x-local-mirror-pack-cache" as const;
export const LOCAL_MIRROR_PACK_REVISION_HEADER = "x-local-mirror-pack-revision" as const;
export const LOCAL_MIRROR_DELTA_ENCODING_HEADER = "x-local-mirror-delta" as const;
export const LOCAL_MIRROR_DELTA_COUNT_HEADER = "x-local-mirror-delta-count" as const;
export const LOCAL_MIRROR_ZSTD_DICT_ENCODING = "zstd-dict" as const;

export const LOCAL_MIRROR_DEFAULT_WAVE1_SHARDS = 4;
export const LOCAL_MIRROR_DEFAULT_BULK_FILE_BYTES = 10 * 1024 * 1024;
export const LOCAL_MIRROR_MAX_BULK_FILE_BYTES = 60 * 1024 * 1024;
export const LOCAL_MIRROR_MAX_SINGLE_FILE_BYTES = 100 * 1024 * 1024;
export const LOCAL_MIRROR_SAFETY_VALVE_MAX_FILES = 25_000;
export const LOCAL_MIRROR_SAFETY_VALVE_MAX_BYTES = 500 * 1024 * 1024;
export const LOCAL_MIRROR_SAFETY_VALVE_TOP_DIRS_LIMIT = 10;
export const LOCAL_MIRROR_INLINE_DELTA_MAX_BYTES = 64 * 1024;
export const LOCAL_MIRROR_WATCH_MAX_QUEUED_EVENTS = 500;
export const LOCAL_MIRROR_WATCH_MAX_QUEUED_BYTES = 2 * 1024 * 1024;
export const LOCAL_MIRROR_IF_MATCH_NONE = "NONE" as const;

export const LocalMirrorFilterOverridesSchema = S.Struct({
  includeGlobs: S.Array(Str),
  excludeGlobs: S.Array(Str),
});

export type LocalMirrorFilterOverrides = typeof LocalMirrorFilterOverridesSchema.Type;

export const DEFAULT_LOCAL_MIRROR_FILTER_OVERRIDES: LocalMirrorFilterOverrides = {
  includeGlobs: [],
  excludeGlobs: [],
};

export const LocalMirrorHeavyDirectorySchema = S.Struct({
  path: Str,
  fileCount: NInt,
  totalBytes: NInt,
});

export type LocalMirrorHeavyDirectory = typeof LocalMirrorHeavyDirectorySchema.Type;

export const LocalMirrorSafetyValveSummarySchema = S.Struct({
  exceeded: S.Boolean,
  totalFiles: NInt,
  totalBytes: NInt,
  maxFiles: NInt,
  maxBytes: NInt,
  topDirectories: S.Array(LocalMirrorHeavyDirectorySchema),
});

export type LocalMirrorSafetyValveSummary = typeof LocalMirrorSafetyValveSummarySchema.Type;

export const LocalMirrorSha256 = S.String.check(S.isPattern(/^[0-9a-f]{64}$/));

export type LocalMirrorSha256 = typeof LocalMirrorSha256.Type;

export const LocalMirrorIfMatch = S.Union([
  S.Literal(LOCAL_MIRROR_IF_MATCH_NONE),
  LocalMirrorSha256,
]);

export type LocalMirrorIfMatch = typeof LocalMirrorIfMatch.Type;

export const LocalMirrorFileMetadataSchema = S.Struct({
  relativePath: Str,
  sha256: LocalMirrorSha256,
  sizeBytes: NInt,
  mtimeMs: S.Number,
  executable: S.Boolean,
});

export type LocalMirrorFileMetadata = typeof LocalMirrorFileMetadataSchema.Type;

export const LocalMirrorConflictResponseSchema = S.Struct({
  error: S.Literal("conflict"),
  expectedSha256: LocalMirrorIfMatch,
  remote: S.NullOr(LocalMirrorFileMetadataSchema),
});

export type LocalMirrorConflictResponse = typeof LocalMirrorConflictResponseSchema.Type;

export const LocalMirrorWatchRescanReason = S.Literals([
  "backpressure",
  "watcher_overflow",
  "watcher_error",
]);

export type LocalMirrorWatchRescanReason = typeof LocalMirrorWatchRescanReason.Type;

export const LocalMirrorWatchClientMessageSchema = S.Union([
  S.Struct({
    type: S.Literal("subscribe"),
    watchId: Str,
    workspaceRoot: Str,
    paths: S.optional(S.Array(Str)),
    supportsZstdDictDelta: S.optional(S.Boolean),
  }),
  S.Struct({ type: S.Literal("unsubscribe"), watchId: Str }),
  S.Struct({ type: S.Literal("ping") }),
]);

export type LocalMirrorWatchClientMessage = typeof LocalMirrorWatchClientMessageSchema.Type;

export const LocalMirrorWatchDeltaEncoding = S.Literals(["raw", "gzip", "zstd", "zstd-dict"]);

export type LocalMirrorWatchDeltaEncoding = typeof LocalMirrorWatchDeltaEncoding.Type;

export const LocalMirrorWatchServerMessageSchema = S.Union([
  S.Struct({ type: S.Literal("subscribed"), watchId: Str }),
  S.Struct({ type: S.Literal("unsubscribed"), watchId: Str }),
  S.Struct({
    type: S.Literal("delta"),
    watchId: Str,
    relativePath: Str,
    sha256: LocalMirrorSha256,
    baseSha256: S.optional(LocalMirrorSha256),
    sizeBytes: NInt,
    mtimeMs: S.Number,
    executable: S.Boolean,
    encoding: LocalMirrorWatchDeltaEncoding,
    contentBase64: S.String,
  }),
  S.Struct({
    type: S.Literal("invalidate"),
    watchId: Str,
    relativePath: Str,
    kind: S.Literals(["modified", "deleted"]),
    entryKind: S.optional(S.Literals(["file", "dir", "symlink"])),
    sha256: S.optional(LocalMirrorSha256),
    sizeBytes: S.optional(NInt),
    mtimeMs: S.optional(S.Number),
    executable: S.optional(S.Boolean),
    symlinkTarget: S.optional(Str),
  }),
  S.Struct({
    type: S.Literal("rescan_required"),
    watchId: Str,
    reason: LocalMirrorWatchRescanReason,
  }),
  S.Struct({ type: S.Literal("error"), watchId: S.optional(Str), code: Str, message: S.String }),
  S.Struct({ type: S.Literal("pong") }),
]);

export type LocalMirrorWatchServerMessage = typeof LocalMirrorWatchServerMessageSchema.Type;

export const LocalMirrorManifestRequestSchema = S.Struct({
  workspaceRoot: Str,
  maxBulkFileBytes: S.optionalKey(NInt),
  summaryOnly: S.optionalKey(S.Boolean),
  filterOverrides: S.optionalKey(LocalMirrorFilterOverridesSchema),
  safetyValveMaxFiles: S.optionalKey(NInt),
  safetyValveMaxBytes: S.optionalKey(NInt),
});

export type LocalMirrorManifestRequest = typeof LocalMirrorManifestRequestSchema.Type;

export const LocalMirrorManifestFileEntrySchema = S.Struct({
  kind: S.Literal("file"),
  relativePath: Str,
  sha256: LocalMirrorSha256,
  sizeBytes: NInt,
  mtimeMs: S.Number,
  executable: S.Boolean,
});

export type LocalMirrorManifestFileEntry = typeof LocalMirrorManifestFileEntrySchema.Type;

export const LocalMirrorManifestDirEntrySchema = S.Struct({
  kind: S.Literal("dir"),
  relativePath: Str,
  mtimeMs: S.Number,
});

export type LocalMirrorManifestDirEntry = typeof LocalMirrorManifestDirEntrySchema.Type;

export const LocalMirrorManifestSymlinkEntrySchema = S.Struct({
  kind: S.Literal("symlink"),
  relativePath: Str,
  target: Str,
  mtimeMs: S.Number,
});

export type LocalMirrorManifestSymlinkEntry = typeof LocalMirrorManifestSymlinkEntrySchema.Type;

export const LocalMirrorManifestEntrySchema = S.Union([
  LocalMirrorManifestFileEntrySchema,
  LocalMirrorManifestDirEntrySchema,
  LocalMirrorManifestSymlinkEntrySchema,
]);

export type LocalMirrorManifestEntry = typeof LocalMirrorManifestEntrySchema.Type;

export const LocalMirrorSkippedLargeFileSchema = S.Struct({
  relativePath: Str,
  sizeBytes: NInt,
  mtimeMs: S.Number,
  sha256: S.optionalKey(LocalMirrorSha256),
});

export type LocalMirrorSkippedLargeFile = typeof LocalMirrorSkippedLargeFileSchema.Type;

export const LocalMirrorSkippedSymlinkReason = S.Literals([
  "invalid_target",
  "absolute_target",
  "escapes_root",
  "vcs_metadata",
  "symlinks_unsupported",
]);

export type LocalMirrorSkippedSymlinkReason = typeof LocalMirrorSkippedSymlinkReason.Type;

export const LocalMirrorSkippedSymlinkSchema = S.Struct({
  relativePath: Str,
  reason: LocalMirrorSkippedSymlinkReason,
});

export type LocalMirrorSkippedSymlink = typeof LocalMirrorSkippedSymlinkSchema.Type;

export const LocalMirrorManifestResponseSchema = S.Struct({
  workspaceRoot: Str,
  entries: S.Array(LocalMirrorManifestEntrySchema),
  skippedLargeFiles: S.Array(LocalMirrorSkippedLargeFileSchema),
  skippedSymlinks: S.optionalKey(S.Array(LocalMirrorSkippedSymlinkSchema)),
  totalFiles: NInt,
  totalBytes: NInt,
  safetyValve: S.optionalKey(LocalMirrorSafetyValveSummarySchema),
  appliedFilter: S.optionalKey(LocalMirrorFilterOverridesSchema),
});

export type LocalMirrorManifestResponse = typeof LocalMirrorManifestResponseSchema.Type;

export const LocalMirrorPackEncodingName = S.Literals(["zstd", "gzip"]);

export type LocalMirrorPackEncodingName = typeof LocalMirrorPackEncodingName.Type;

export const LocalMirrorPackSymlinkEntrySchema = S.Struct({ relativePath: Str, target: Str });

export type LocalMirrorPackSymlinkEntry = typeof LocalMirrorPackSymlinkEntrySchema.Type;

export const LocalMirrorPackWaveQuery = S.Literals(["0", "1", "2", "3", "all"]);

export type LocalMirrorPackWaveQuery = typeof LocalMirrorPackWaveQuery.Type;

export const LocalMirrorPackMetaSchema = S.Struct({
  workspaceRoot: Str,
  dirs: S.Array(Str),
  symlinks: S.optionalKey(S.Array(LocalMirrorPackSymlinkEntrySchema)),
  skippedLargeFiles: S.Array(LocalMirrorSkippedLargeFileSchema),
  skippedSymlinks: S.optionalKey(S.Array(LocalMirrorSkippedSymlinkSchema)),
  totalFiles: NInt,
  totalBytes: NInt,
  revision: S.optionalKey(NInt),
  waveCounts: S.optionalKey(S.Array(NInt)),
  waveBytes: S.optionalKey(S.Array(NInt)),
  wave1WireBytes: S.optionalKey(NInt),
  wave1Shards: S.optionalKey(PInt),
  leafDirs: S.optionalKey(S.Array(Str)),
  prodLeafDirs: S.optionalKey(S.Array(Str)),
  appliedFilter: S.optionalKey(LocalMirrorFilterOverridesSchema),
  suppressedBasePaths: S.optionalKey(S.Array(Str)),
});

export type LocalMirrorPackMeta = typeof LocalMirrorPackMetaSchema.Type;

export const LocalMirrorDeleteFileResponseSchema = S.Struct({
  deleted: S.Boolean,
  relativePath: Str,
});

export type LocalMirrorDeleteFileResponse = typeof LocalMirrorDeleteFileResponseSchema.Type;

export const LocalMirrorOpsRequestSchema = S.Union([
  S.Struct({ op: S.Literal("mkdir"), workspaceRoot: Str, relativePath: Str }),
  S.Struct({ op: S.Literal("rmdir"), workspaceRoot: Str, relativePath: Str }),
  S.Struct({
    op: S.Literal("rename"),
    workspaceRoot: Str,
    fromRelativePath: Str,
    toRelativePath: Str,
    expectedFromSha256: S.optional(LocalMirrorSha256),
    expectedToSha256: S.optional(LocalMirrorIfMatch),
  }),
  S.Struct({ op: S.Literal("symlink"), workspaceRoot: Str, relativePath: Str, target: Str }),
]);

export type LocalMirrorOpsRequest = typeof LocalMirrorOpsRequestSchema.Type;

export const LocalMirrorOpsResponseSchema = S.Struct({
  ok: S.Literal(true),
  op: S.Literals(["mkdir", "rmdir", "rename", "symlink"]),
});

export type LocalMirrorOpsResponse = typeof LocalMirrorOpsResponseSchema.Type;

export const LocalMirrorWorktreeDeltaBaseEntrySchema = S.Struct({
  relativePath: Str,
  sha256: LocalMirrorSha256,
  executable: S.Boolean,
});

export type LocalMirrorWorktreeDeltaBaseEntry = typeof LocalMirrorWorktreeDeltaBaseEntrySchema.Type;

export const LocalMirrorWorktreeDeltaRequestSchema = S.Struct({
  workspaceRoot: Str,
  baseWorkspaceRoot: S.optionalKey(Str),
  baseCommitSha: S.optionalKey(Str),
  targetCommitSha: S.optionalKey(Str),
  baseManifestRev: S.optionalKey(NInt),
  baseEntries: S.optionalKey(S.Array(LocalMirrorWorktreeDeltaBaseEntrySchema)),
  maxBulkFileBytes: S.optionalKey(NInt),
});

export type LocalMirrorWorktreeDeltaRequest = typeof LocalMirrorWorktreeDeltaRequestSchema.Type;

export const LocalMirrorWorktreeDeltaMetaSchema = S.Struct({
  workspaceRoot: Str,
  baseWorkspaceRoot: S.optionalKey(Str),
  baseCommitSha: S.optionalKey(Str),
  targetCommitSha: S.optionalKey(Str),
  baseManifestRev: S.optionalKey(NInt),
  targetManifestRev: S.optionalKey(NInt),
  deltaCount: NInt,
  skippedLargeFiles: S.Array(LocalMirrorSkippedLargeFileSchema),
  dirs: S.Array(Str),
  appliedFilter: S.optionalKey(LocalMirrorFilterOverridesSchema),
});

export type LocalMirrorWorktreeDeltaMeta = typeof LocalMirrorWorktreeDeltaMetaSchema.Type;
