import * as S from "effect/Schema";
import {
  NonNegativeInt as NI,
  PositiveInt as PI,
  TrimmedNonEmptyString as Str,
} from "./baseSchemas.ts";

const B = S.Boolean;
const N = S.Number;
const Opt = S.optional;
const OptK = S.optionalKey;
const Arr = S.Array;
const Lit = S.Literal;

type Split<A extends string> = A extends `${infer H} ${infer R}` ? H | Split<R> : A;

const same = <const K extends string, V>(keys: K, v: V) =>
  // SAFETY: Every space-separated key in `keys` maps to `v`.
  Object.fromEntries(keys.split(" ").map((k) => [k, v])) as { readonly [P in Split<K>]: V };

const lits = <const K extends string>(keys: K): S.Literals<readonly [Split<K>]> =>
  // SAFETY: Splitting a non-empty literal string produces the exact `Split<K>` literal union.
  S.Literals(keys.split(" ")) as never;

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

const Sha = S.String.check(S.isPattern(/^[0-9a-f]{64}$/));
const IfMatch = S.Union([Lit(LOCAL_MIRROR_IF_MATCH_NONE), Sha]);
const FileMeta = { relativePath: Str, sha256: Sha, sizeBytes: NI, mtimeMs: N, executable: B };
const DeltaCommit = same("baseWorkspaceRoot baseCommitSha targetCommitSha", OptK(Str));

const M0 = {
  FilterOverrides: S.Struct(same("includeGlobs excludeGlobs", Arr(Str))),
  HeavyDirectory: S.Struct({ path: Str, fileCount: NI, totalBytes: NI }),
  Sha256: Sha,
  IfMatch,
  FileMetadata: S.Struct(FileMeta),
  WatchRescanReason: lits("backpressure watcher_overflow watcher_error"),
  WatchDeltaEncoding: lits("raw gzip zstd zstd-dict"),
  ManifestFileEntry: S.Struct({ kind: Lit("file"), ...FileMeta }),
  ManifestDirEntry: S.Struct({ kind: Lit("dir"), relativePath: Str, mtimeMs: N }),
  ManifestSymlinkEntry: S.Struct({
    kind: Lit("symlink"),
    relativePath: Str,
    target: Str,
    mtimeMs: N,
  }),
  SkippedLargeFile: S.Struct({ relativePath: Str, sizeBytes: NI, mtimeMs: N, sha256: OptK(Sha) }),
  SkippedSymlinkReason: lits(
    "invalid_target absolute_target escapes_root vcs_metadata symlinks_unsupported",
  ),
  PackEncodingName: lits("zstd gzip"),
  PackSymlinkEntry: S.Struct({ relativePath: Str, target: Str }),
  PackWaveQuery: lits("0 1 2 3 all"),
  WorktreeDeltaBaseEntry: S.Struct({ relativePath: Str, sha256: Sha, executable: B }),
};

const M1 = {
  SafetyValveSummary: S.Struct({
    exceeded: B,
    ...same("totalFiles totalBytes maxFiles maxBytes", NI),
    topDirectories: Arr(M0.HeavyDirectory),
  }),
  ManifestEntry: S.Union([M0.ManifestFileEntry, M0.ManifestDirEntry, M0.ManifestSymlinkEntry]),
  SkippedSymlink: S.Struct({ relativePath: Str, reason: M0.SkippedSymlinkReason }),
};

const M = {
  ...M0,
  ...M1,
  ConflictResponse: S.Struct({
    error: Lit("conflict"),
    expectedSha256: IfMatch,
    remote: S.NullOr(M0.FileMetadata),
  }),
  WatchClientMessage: S.Union([
    S.Struct({
      type: Lit("subscribe"),
      watchId: Str,
      workspaceRoot: Str,
      paths: Opt(Arr(Str)),
      supportsZstdDictDelta: Opt(B),
    }),
    S.Struct({ type: Lit("unsubscribe"), watchId: Str }),
    S.Struct({ type: Lit("ping") }),
  ]),
  WatchServerMessage: S.Union([
    S.Struct({ type: Lit("subscribed"), watchId: Str }),
    S.Struct({ type: Lit("unsubscribed"), watchId: Str }),
    S.Struct({
      type: Lit("delta"),
      watchId: Str,
      ...FileMeta,
      baseSha256: Opt(Sha),
      encoding: M0.WatchDeltaEncoding,
      contentBase64: S.String,
    }),
    S.Struct({
      type: Lit("invalidate"),
      watchId: Str,
      relativePath: Str,
      kind: lits("modified deleted"),
      entryKind: Opt(lits("file dir symlink")),
      sha256: Opt(Sha),
      sizeBytes: Opt(NI),
      mtimeMs: Opt(N),
      executable: Opt(B),
      symlinkTarget: Opt(Str),
    }),
    S.Struct({ type: Lit("rescan_required"), watchId: Str, reason: M0.WatchRescanReason }),
    S.Struct({ type: Lit("error"), watchId: Opt(Str), code: Str, message: S.String }),
    S.Struct({ type: Lit("pong") }),
  ]),
  ManifestRequest: S.Struct({
    workspaceRoot: Str,
    ...same("maxBulkFileBytes safetyValveMaxFiles safetyValveMaxBytes", OptK(NI)),
    summaryOnly: OptK(B),
    filterOverrides: OptK(M0.FilterOverrides),
  }),
  ManifestResponse: S.Struct({
    workspaceRoot: Str,
    entries: Arr(M1.ManifestEntry),
    skippedLargeFiles: Arr(M0.SkippedLargeFile),
    skippedSymlinks: OptK(Arr(M1.SkippedSymlink)),
    ...same("totalFiles totalBytes", NI),
    safetyValve: OptK(M1.SafetyValveSummary),
    appliedFilter: OptK(M0.FilterOverrides),
  }),
  PackMeta: S.Struct({
    workspaceRoot: Str,
    dirs: Arr(Str),
    symlinks: OptK(Arr(M0.PackSymlinkEntry)),
    skippedLargeFiles: Arr(M0.SkippedLargeFile),
    skippedSymlinks: OptK(Arr(M1.SkippedSymlink)),
    ...same("totalFiles totalBytes", NI),
    ...same("revision wave1WireBytes", OptK(NI)),
    ...same("waveCounts waveBytes", OptK(Arr(NI))),
    wave1Shards: OptK(PI),
    ...same("leafDirs prodLeafDirs suppressedBasePaths", OptK(Arr(Str))),
    appliedFilter: OptK(M0.FilterOverrides),
  }),
  DeleteFileResponse: S.Struct({ deleted: B, relativePath: Str }),
  OpsRequest: S.Union([
    S.Struct({ op: Lit("mkdir"), workspaceRoot: Str, relativePath: Str }),
    S.Struct({ op: Lit("rmdir"), workspaceRoot: Str, relativePath: Str }),
    S.Struct({
      op: Lit("rename"),
      ...same("workspaceRoot fromRelativePath toRelativePath", Str),
      expectedFromSha256: Opt(Sha),
      expectedToSha256: Opt(IfMatch),
    }),
    S.Struct({ op: Lit("symlink"), ...same("workspaceRoot relativePath target", Str) }),
  ]),
  OpsResponse: S.Struct({ ok: Lit(true), op: lits("mkdir rmdir rename symlink") }),
  WorktreeDeltaRequest: S.Struct({
    workspaceRoot: Str,
    ...DeltaCommit,
    ...same("baseManifestRev maxBulkFileBytes", OptK(NI)),
    baseEntries: OptK(Arr(M0.WorktreeDeltaBaseEntry)),
  }),
  WorktreeDeltaMeta: S.Struct({
    workspaceRoot: Str,
    ...DeltaCommit,
    ...same("baseManifestRev targetManifestRev", OptK(NI)),
    deltaCount: NI,
    skippedLargeFiles: Arr(M0.SkippedLargeFile),
    dirs: Arr(Str),
    appliedFilter: OptK(M0.FilterOverrides),
  }),
};

export const LocalMirrorFilterOverridesSchema = M.FilterOverrides;

export const DEFAULT_LOCAL_MIRROR_FILTER_OVERRIDES: LocalMirrorFilterOverrides = {
  includeGlobs: [],
  excludeGlobs: [],
};

export const LocalMirrorHeavyDirectorySchema = M.HeavyDirectory;
export const LocalMirrorSafetyValveSummarySchema = M.SafetyValveSummary;
export const LocalMirrorSha256 = M.Sha256;
export const LocalMirrorIfMatch = M.IfMatch;
export const LocalMirrorFileMetadataSchema = M.FileMetadata;
export const LocalMirrorConflictResponseSchema = M.ConflictResponse;
export const LocalMirrorWatchRescanReason = M.WatchRescanReason;
export const LocalMirrorWatchClientMessageSchema = M.WatchClientMessage;
export const LocalMirrorWatchDeltaEncoding = M.WatchDeltaEncoding;
export const LocalMirrorWatchServerMessageSchema = M.WatchServerMessage;
export const LocalMirrorManifestRequestSchema = M.ManifestRequest;
export const LocalMirrorManifestFileEntrySchema = M.ManifestFileEntry;
export const LocalMirrorManifestDirEntrySchema = M.ManifestDirEntry;
export const LocalMirrorManifestSymlinkEntrySchema = M.ManifestSymlinkEntry;
export const LocalMirrorManifestEntrySchema = M.ManifestEntry;
export const LocalMirrorSkippedLargeFileSchema = M.SkippedLargeFile;
export const LocalMirrorSkippedSymlinkReason = M.SkippedSymlinkReason;
export const LocalMirrorSkippedSymlinkSchema = M.SkippedSymlink;
export const LocalMirrorManifestResponseSchema = M.ManifestResponse;
export const LocalMirrorPackEncodingName = M.PackEncodingName;
export const LocalMirrorPackSymlinkEntrySchema = M.PackSymlinkEntry;
export const LocalMirrorPackWaveQuery = M.PackWaveQuery;
export const LocalMirrorPackMetaSchema = M.PackMeta;
export const LocalMirrorDeleteFileResponseSchema = M.DeleteFileResponse;
export const LocalMirrorOpsRequestSchema = M.OpsRequest;
export const LocalMirrorOpsResponseSchema = M.OpsResponse;
export const LocalMirrorWorktreeDeltaBaseEntrySchema = M.WorktreeDeltaBaseEntry;
export const LocalMirrorWorktreeDeltaRequestSchema = M.WorktreeDeltaRequest;
export const LocalMirrorWorktreeDeltaMetaSchema = M.WorktreeDeltaMeta;

type MT<K extends keyof typeof M> = (typeof M)[K]["Type"];

export type LocalMirrorFilterOverrides = MT<"FilterOverrides">;

export type LocalMirrorHeavyDirectory = MT<"HeavyDirectory">;

export type LocalMirrorSafetyValveSummary = MT<"SafetyValveSummary">;

export type LocalMirrorSha256 = MT<"Sha256">;

export type LocalMirrorIfMatch = MT<"IfMatch">;

export type LocalMirrorFileMetadata = MT<"FileMetadata">;

export type LocalMirrorConflictResponse = MT<"ConflictResponse">;

export type LocalMirrorWatchRescanReason = MT<"WatchRescanReason">;

export type LocalMirrorWatchClientMessage = MT<"WatchClientMessage">;

export type LocalMirrorWatchDeltaEncoding = MT<"WatchDeltaEncoding">;

export type LocalMirrorWatchServerMessage = MT<"WatchServerMessage">;

export type LocalMirrorManifestRequest = MT<"ManifestRequest">;

export type LocalMirrorManifestFileEntry = MT<"ManifestFileEntry">;

export type LocalMirrorManifestDirEntry = MT<"ManifestDirEntry">;

export type LocalMirrorManifestSymlinkEntry = MT<"ManifestSymlinkEntry">;

export type LocalMirrorManifestEntry = MT<"ManifestEntry">;

export type LocalMirrorSkippedLargeFile = MT<"SkippedLargeFile">;

export type LocalMirrorSkippedSymlinkReason = MT<"SkippedSymlinkReason">;

export type LocalMirrorSkippedSymlink = MT<"SkippedSymlink">;

export type LocalMirrorManifestResponse = MT<"ManifestResponse">;

export type LocalMirrorPackEncodingName = MT<"PackEncodingName">;

export type LocalMirrorPackSymlinkEntry = MT<"PackSymlinkEntry">;

export type LocalMirrorPackWaveQuery = MT<"PackWaveQuery">;

export type LocalMirrorPackMeta = MT<"PackMeta">;

export type LocalMirrorDeleteFileResponse = MT<"DeleteFileResponse">;

export type LocalMirrorOpsRequest = MT<"OpsRequest">;

export type LocalMirrorOpsResponse = MT<"OpsResponse">;

export type LocalMirrorWorktreeDeltaBaseEntry = MT<"WorktreeDeltaBaseEntry">;

export type LocalMirrorWorktreeDeltaRequest = MT<"WorktreeDeltaRequest">;

export type LocalMirrorWorktreeDeltaMeta = MT<"WorktreeDeltaMeta">;
