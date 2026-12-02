import * as Schema from "effect/Schema";
import { NonNegativeInt, PositiveInt, TrimmedNonEmptyString } from "./baseSchemas.ts";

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
export const LOCAL_MIRROR_MAX_SINGLE_FILE_BYTES = 100 * 1024 * 1024;
export const LOCAL_MIRROR_SAFETY_VALVE_MAX_FILES = 25_000;
export const LOCAL_MIRROR_SAFETY_VALVE_MAX_BYTES = 500 * 1024 * 1024;
export const LOCAL_MIRROR_SAFETY_VALVE_TOP_DIRS_LIMIT = 10;
export const LOCAL_MIRROR_INLINE_DELTA_MAX_BYTES = 64 * 1024;
export const LOCAL_MIRROR_WATCH_MAX_QUEUED_EVENTS = 500;
export const LOCAL_MIRROR_WATCH_MAX_QUEUED_BYTES = 2 * 1024 * 1024;
export const LOCAL_MIRROR_IF_MATCH_NONE = "NONE" as const;

export const LocalMirrorFilterOverridesSchema = Schema.Struct({
  includeGlobs: Schema.Array(TrimmedNonEmptyString),
  excludeGlobs: Schema.Array(TrimmedNonEmptyString),
});

export type LocalMirrorFilterOverrides = typeof LocalMirrorFilterOverridesSchema.Type;

export const DEFAULT_LOCAL_MIRROR_FILTER_OVERRIDES: LocalMirrorFilterOverrides = {
  includeGlobs: [],
  excludeGlobs: [],
};

export const LocalMirrorHeavyDirectorySchema = Schema.Struct({
  path: TrimmedNonEmptyString,
  fileCount: NonNegativeInt,
  totalBytes: NonNegativeInt,
});

export type LocalMirrorHeavyDirectory = typeof LocalMirrorHeavyDirectorySchema.Type;

export const LocalMirrorSafetyValveSummarySchema = Schema.Struct({
  exceeded: Schema.Boolean,
  totalFiles: NonNegativeInt,
  totalBytes: NonNegativeInt,
  maxFiles: NonNegativeInt,
  maxBytes: NonNegativeInt,
  topDirectories: Schema.Array(LocalMirrorHeavyDirectorySchema),
});

export type LocalMirrorSafetyValveSummary = typeof LocalMirrorSafetyValveSummarySchema.Type;

export const LocalMirrorSha256 = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));

export type LocalMirrorSha256 = typeof LocalMirrorSha256.Type;

export const LocalMirrorIfMatch = Schema.Union([
  Schema.Literal(LOCAL_MIRROR_IF_MATCH_NONE),
  LocalMirrorSha256,
]);

export type LocalMirrorIfMatch = typeof LocalMirrorIfMatch.Type;

export const LocalMirrorFileMetadataSchema = Schema.Struct({
  relativePath: TrimmedNonEmptyString,
  sha256: LocalMirrorSha256,
  sizeBytes: NonNegativeInt,
  mtimeMs: Schema.Number,
  executable: Schema.Boolean,
});

export type LocalMirrorFileMetadata = typeof LocalMirrorFileMetadataSchema.Type;

export const LocalMirrorConflictResponseSchema = Schema.Struct({
  error: Schema.Literal("conflict"),
  expectedSha256: LocalMirrorIfMatch,
  remote: Schema.NullOr(LocalMirrorFileMetadataSchema),
});

export type LocalMirrorConflictResponse = typeof LocalMirrorConflictResponseSchema.Type;

export const LocalMirrorWatchRescanReason = Schema.Literals([
  "backpressure",
  "watcher_overflow",
  "watcher_error",
]);

export type LocalMirrorWatchRescanReason = typeof LocalMirrorWatchRescanReason.Type;

export const LocalMirrorWatchClientMessageSchema = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("subscribe"),
    watchId: TrimmedNonEmptyString,
    workspaceRoot: TrimmedNonEmptyString,
    /** When provided, watches only the listed workspace-relative file paths (On-Demand Local File). */
    paths: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
    /** When true, the server may emit per-file Zstd dictionary delta frames against prior known blobs. */
    supportsZstdDictDelta: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    type: Schema.Literal("unsubscribe"),
    watchId: TrimmedNonEmptyString,
  }),
  Schema.Struct({
    type: Schema.Literal("ping"),
  }),
]);

export type LocalMirrorWatchClientMessage = typeof LocalMirrorWatchClientMessageSchema.Type;

export const LocalMirrorWatchDeltaEncoding = Schema.Literals(["raw", "gzip", "zstd", "zstd-dict"]);

export type LocalMirrorWatchDeltaEncoding = typeof LocalMirrorWatchDeltaEncoding.Type;

export const LocalMirrorWatchServerMessageSchema = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("subscribed"),
    watchId: TrimmedNonEmptyString,
  }),
  Schema.Struct({
    type: Schema.Literal("unsubscribed"),
    watchId: TrimmedNonEmptyString,
  }),
  Schema.Struct({
    type: Schema.Literal("delta"),
    watchId: TrimmedNonEmptyString,
    relativePath: TrimmedNonEmptyString,
    sha256: LocalMirrorSha256,
    baseSha256: Schema.optional(LocalMirrorSha256),
    sizeBytes: NonNegativeInt,
    mtimeMs: Schema.Number,
    executable: Schema.Boolean,
    encoding: LocalMirrorWatchDeltaEncoding,
    contentBase64: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("invalidate"),
    watchId: TrimmedNonEmptyString,
    relativePath: TrimmedNonEmptyString,
    kind: Schema.Literals(["modified", "deleted"]),
    entryKind: Schema.optional(Schema.Literals(["file", "dir", "symlink"])),
    sha256: Schema.optional(LocalMirrorSha256),
    sizeBytes: Schema.optional(NonNegativeInt),
    mtimeMs: Schema.optional(Schema.Number),
    executable: Schema.optional(Schema.Boolean),
    symlinkTarget: Schema.optional(TrimmedNonEmptyString),
  }),
  Schema.Struct({
    type: Schema.Literal("rescan_required"),
    watchId: TrimmedNonEmptyString,
    reason: LocalMirrorWatchRescanReason,
  }),
  Schema.Struct({
    type: Schema.Literal("error"),
    watchId: Schema.optional(TrimmedNonEmptyString),
    code: TrimmedNonEmptyString,
    message: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("pong"),
  }),
]);

export type LocalMirrorWatchServerMessage = typeof LocalMirrorWatchServerMessageSchema.Type;

export const LocalMirrorManifestRequestSchema = Schema.Struct({
  workspaceRoot: TrimmedNonEmptyString,
  maxBulkFileBytes: Schema.optionalKey(NonNegativeInt),
  summaryOnly: Schema.optionalKey(Schema.Boolean),
  filterOverrides: Schema.optionalKey(LocalMirrorFilterOverridesSchema),
  safetyValveMaxFiles: Schema.optionalKey(NonNegativeInt),
  safetyValveMaxBytes: Schema.optionalKey(NonNegativeInt),
});

export type LocalMirrorManifestRequest = typeof LocalMirrorManifestRequestSchema.Type;

export const LocalMirrorManifestFileEntrySchema = Schema.Struct({
  kind: Schema.Literal("file"),
  relativePath: TrimmedNonEmptyString,
  sha256: LocalMirrorSha256,
  sizeBytes: NonNegativeInt,
  mtimeMs: Schema.Number,
  executable: Schema.Boolean,
});

export type LocalMirrorManifestFileEntry = typeof LocalMirrorManifestFileEntrySchema.Type;

export const LocalMirrorManifestDirEntrySchema = Schema.Struct({
  kind: Schema.Literal("dir"),
  relativePath: TrimmedNonEmptyString,
  mtimeMs: Schema.Number,
});

export type LocalMirrorManifestDirEntry = typeof LocalMirrorManifestDirEntrySchema.Type;

export const LocalMirrorManifestSymlinkEntrySchema = Schema.Struct({
  kind: Schema.Literal("symlink"),
  relativePath: TrimmedNonEmptyString,
  target: TrimmedNonEmptyString,
  mtimeMs: Schema.Number,
});

export type LocalMirrorManifestSymlinkEntry = typeof LocalMirrorManifestSymlinkEntrySchema.Type;

export const LocalMirrorManifestEntrySchema = Schema.Union([
  LocalMirrorManifestFileEntrySchema,
  LocalMirrorManifestDirEntrySchema,
  LocalMirrorManifestSymlinkEntrySchema,
]);

export type LocalMirrorManifestEntry = typeof LocalMirrorManifestEntrySchema.Type;

export const LocalMirrorSkippedLargeFileSchema = Schema.Struct({
  relativePath: TrimmedNonEmptyString,
  sizeBytes: NonNegativeInt,
  mtimeMs: Schema.Number,
  sha256: Schema.optionalKey(LocalMirrorSha256),
});

export type LocalMirrorSkippedLargeFile = typeof LocalMirrorSkippedLargeFileSchema.Type;

export const LocalMirrorSkippedSymlinkReason = Schema.Literals([
  "invalid_target",
  "absolute_target",
  "escapes_root",
  "vcs_metadata",
  "symlinks_unsupported",
]);

export type LocalMirrorSkippedSymlinkReason = typeof LocalMirrorSkippedSymlinkReason.Type;

export const LocalMirrorSkippedSymlinkSchema = Schema.Struct({
  relativePath: TrimmedNonEmptyString,
  reason: LocalMirrorSkippedSymlinkReason,
});

export type LocalMirrorSkippedSymlink = typeof LocalMirrorSkippedSymlinkSchema.Type;

export const LocalMirrorManifestResponseSchema = Schema.Struct({
  workspaceRoot: TrimmedNonEmptyString,
  entries: Schema.Array(LocalMirrorManifestEntrySchema),
  skippedLargeFiles: Schema.Array(LocalMirrorSkippedLargeFileSchema),
  skippedSymlinks: Schema.optionalKey(Schema.Array(LocalMirrorSkippedSymlinkSchema)),
  totalFiles: NonNegativeInt,
  totalBytes: NonNegativeInt,
  safetyValve: Schema.optionalKey(LocalMirrorSafetyValveSummarySchema),
  appliedFilter: Schema.optionalKey(LocalMirrorFilterOverridesSchema),
});

export type LocalMirrorManifestResponse = typeof LocalMirrorManifestResponseSchema.Type;

export const LocalMirrorPackEncodingName = Schema.Literals(["zstd", "gzip"]);

export type LocalMirrorPackEncodingName = typeof LocalMirrorPackEncodingName.Type;

export const LocalMirrorPackSymlinkEntrySchema = Schema.Struct({
  relativePath: TrimmedNonEmptyString,
  target: TrimmedNonEmptyString,
});

export type LocalMirrorPackSymlinkEntry = typeof LocalMirrorPackSymlinkEntrySchema.Type;

export const LocalMirrorPackWaveQuery = Schema.Literals(["0", "1", "2", "3", "all"]);

export type LocalMirrorPackWaveQuery = typeof LocalMirrorPackWaveQuery.Type;

export const LocalMirrorPackMetaSchema = Schema.Struct({
  workspaceRoot: TrimmedNonEmptyString,
  dirs: Schema.Array(TrimmedNonEmptyString),
  symlinks: Schema.optionalKey(Schema.Array(LocalMirrorPackSymlinkEntrySchema)),
  skippedLargeFiles: Schema.Array(LocalMirrorSkippedLargeFileSchema),
  skippedSymlinks: Schema.optionalKey(Schema.Array(LocalMirrorSkippedSymlinkSchema)),
  totalFiles: NonNegativeInt,
  totalBytes: NonNegativeInt,
  revision: Schema.optionalKey(NonNegativeInt),
  waveCounts: Schema.optionalKey(Schema.Array(NonNegativeInt)),
  waveBytes: Schema.optionalKey(Schema.Array(NonNegativeInt)),
  wave1WireBytes: Schema.optionalKey(NonNegativeInt),
  wave1Shards: Schema.optionalKey(PositiveInt),
  leafDirs: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
  prodLeafDirs: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
  appliedFilter: Schema.optionalKey(LocalMirrorFilterOverridesSchema),
});

export type LocalMirrorPackMeta = typeof LocalMirrorPackMetaSchema.Type;

export const LocalMirrorDeleteFileResponseSchema = Schema.Struct({
  deleted: Schema.Boolean,
  relativePath: TrimmedNonEmptyString,
});

export type LocalMirrorDeleteFileResponse = typeof LocalMirrorDeleteFileResponseSchema.Type;

export const LocalMirrorOpsRequestSchema = Schema.Union([
  Schema.Struct({
    op: Schema.Literal("mkdir"),
    workspaceRoot: TrimmedNonEmptyString,
    relativePath: TrimmedNonEmptyString,
  }),
  Schema.Struct({
    op: Schema.Literal("rmdir"),
    workspaceRoot: TrimmedNonEmptyString,
    relativePath: TrimmedNonEmptyString,
  }),
  Schema.Struct({
    op: Schema.Literal("rename"),
    workspaceRoot: TrimmedNonEmptyString,
    fromRelativePath: TrimmedNonEmptyString,
    toRelativePath: TrimmedNonEmptyString,
    expectedFromSha256: Schema.optional(LocalMirrorSha256),
  }),
  Schema.Struct({
    op: Schema.Literal("symlink"),
    workspaceRoot: TrimmedNonEmptyString,
    relativePath: TrimmedNonEmptyString,
    target: TrimmedNonEmptyString,
  }),
]);

export type LocalMirrorOpsRequest = typeof LocalMirrorOpsRequestSchema.Type;

export const LocalMirrorOpsResponseSchema = Schema.Struct({
  ok: Schema.Literal(true),
  op: Schema.Literals(["mkdir", "rmdir", "rename", "symlink"]),
});

export type LocalMirrorOpsResponse = typeof LocalMirrorOpsResponseSchema.Type;

export const LocalMirrorWorktreeDeltaBaseEntrySchema = Schema.Struct({
  relativePath: TrimmedNonEmptyString,
  sha256: LocalMirrorSha256,
  executable: Schema.Boolean,
});

export type LocalMirrorWorktreeDeltaBaseEntry = typeof LocalMirrorWorktreeDeltaBaseEntrySchema.Type;

export const LocalMirrorWorktreeDeltaRequestSchema = Schema.Struct({
  workspaceRoot: TrimmedNonEmptyString,
  baseWorkspaceRoot: Schema.optionalKey(TrimmedNonEmptyString),
  baseCommitSha: Schema.optionalKey(TrimmedNonEmptyString),
  targetCommitSha: Schema.optionalKey(TrimmedNonEmptyString),
  baseManifestRev: Schema.optionalKey(NonNegativeInt),
  baseEntries: Schema.optionalKey(Schema.Array(LocalMirrorWorktreeDeltaBaseEntrySchema)),
  maxBulkFileBytes: Schema.optionalKey(NonNegativeInt),
});

export type LocalMirrorWorktreeDeltaRequest = typeof LocalMirrorWorktreeDeltaRequestSchema.Type;

export const LocalMirrorWorktreeDeltaMetaSchema = Schema.Struct({
  workspaceRoot: TrimmedNonEmptyString,
  baseWorkspaceRoot: Schema.optionalKey(TrimmedNonEmptyString),
  baseCommitSha: Schema.optionalKey(TrimmedNonEmptyString),
  targetCommitSha: Schema.optionalKey(TrimmedNonEmptyString),
  baseManifestRev: Schema.optionalKey(NonNegativeInt),
  targetManifestRev: Schema.optionalKey(NonNegativeInt),
  deltaCount: NonNegativeInt,
  skippedLargeFiles: Schema.Array(LocalMirrorSkippedLargeFileSchema),
  dirs: Schema.Array(TrimmedNonEmptyString),
});

export type LocalMirrorWorktreeDeltaMeta = typeof LocalMirrorWorktreeDeltaMetaSchema.Type;
