import * as Schema from "effect/Schema";
import { NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const LOCAL_MIRROR_FILE_ROUTE = "/api/local-mirror/file" as const;
export const LOCAL_MIRROR_WS_ROUTE = "/ws/local-mirror" as const;

export const LOCAL_MIRROR_TICKET_HEADER = "x-t3-local-mirror-ticket" as const;
export const LOCAL_MIRROR_SHA256_HEADER = "x-local-mirror-sha256" as const;
export const LOCAL_MIRROR_EXECUTABLE_HEADER = "x-local-mirror-executable" as const;
export const LOCAL_MIRROR_SIZE_HEADER = "x-local-mirror-size" as const;
export const LOCAL_MIRROR_MTIME_HEADER = "x-local-mirror-mtime-ms" as const;

export const LOCAL_MIRROR_MAX_SINGLE_FILE_BYTES = 100 * 1024 * 1024;
export const LOCAL_MIRROR_INLINE_DELTA_MAX_BYTES = 64 * 1024;
export const LOCAL_MIRROR_WATCH_MAX_QUEUED_EVENTS = 500;
export const LOCAL_MIRROR_WATCH_MAX_QUEUED_BYTES = 2 * 1024 * 1024;
export const LOCAL_MIRROR_IF_MATCH_NONE = "NONE" as const;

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
    sizeBytes: NonNegativeInt,
    mtimeMs: Schema.Number,
    executable: Schema.Boolean,
    encoding: Schema.Literals(["raw", "gzip"]),
    contentBase64: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("invalidate"),
    watchId: TrimmedNonEmptyString,
    relativePath: TrimmedNonEmptyString,
    kind: Schema.Literals(["modified", "deleted"]),
    sha256: Schema.optional(LocalMirrorSha256),
    sizeBytes: Schema.optional(NonNegativeInt),
    mtimeMs: Schema.optional(Schema.Number),
    executable: Schema.optional(Schema.Boolean),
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
