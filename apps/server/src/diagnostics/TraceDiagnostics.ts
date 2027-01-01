import type {
  ServerTraceDiagnosticsErrorKind,
  ServerTraceDiagnosticsFailureSummary,
  ServerTraceDiagnosticsLogEvent,
  ServerTraceDiagnosticsRecentFailure,
  ServerTraceDiagnosticsResult,
  ServerTraceDiagnosticsSpanOccurrence,
  ServerTraceDiagnosticsSpanSummary,
} from "@t3tools/contracts/server";
import * as ByteSize from "effect/ByteSize";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { STREAMING_RPC_METHODS } from "../observability/RpcInstrumentation.ts";

interface TraceEventLike {
  readonly name?: unknown;
  readonly timeUnixNano?: unknown;
  readonly attributes?: unknown;
}

export interface TraceDiagnosticsOptions {
  readonly traceFilePath: string;
  readonly maxFiles: number;
  readonly slowSpanThresholdMs?: number;
  readonly readAt?: DateTime.Utc;
}

export class TraceFileReadError extends Schema.TaggedError<TraceFileReadError>()(
  "TraceFileReadError",
  {
    traceFilePath: Schema.String,
    causeTag: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to read local trace file '${this.traceFilePath}'.`;
  }
}

export class TraceDiagnostics extends Context.Service<
  TraceDiagnostics,
  {
    readonly read: (
      options: TraceDiagnosticsOptions,
    ) => Effect.Effect<ServerTraceDiagnosticsResult>;
  }
>()("wino/diagnostics/TraceDiagnostics") {}

interface TraceDiagnosticsErrorSummary {
  readonly kind: ServerTraceDiagnosticsErrorKind;
  readonly message: string;
}

const DEFAULT_SLOW_SPAN_THRESHOLD_MS = 1_000;
const TOP_LIMIT = 10;
const RECENT_LIMIT = 20;
const MAX_ARCHIVE_CACHE_ENTRIES = 64;
const MAX_ACTIVE_CACHE_ENTRIES = 16;

function splitDirAndBase(filePath: string): { readonly dir: string; readonly base: string } {
  const lastSlash = Math.max(filePath.lastIndexOf("/"), filePath.lastIndexOf("\\"));
  if (lastSlash === -1) return { dir: ".", base: filePath };
  if (lastSlash === 0) return { dir: filePath.slice(0, 1), base: filePath.slice(1) };
  if (lastSlash === 2 && filePath[1] === ":") {
    return { dir: filePath.slice(0, 3), base: filePath.slice(3) };
  }
  return { dir: filePath.slice(0, lastSlash), base: filePath.slice(lastSlash + 1) };
}

export function toRotatedTracePaths(
  traceFilePath: string,
  maxFiles: number,
): ReadonlyArray<string> {
  const backupCount = Math.max(0, Math.floor(maxFiles));
  const backups = Array.from(
    { length: backupCount },
    (_, index) => `${traceFilePath}.${backupCount - index}`,
  );
  return [...backups, traceFilePath];
}

function isRecordObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null;
}

function toStringValue(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function toNumberValue(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

const MAX_DATE_MILLIS = 8_640_000_000_000_000;
// 21 digits keep the millisecond prefix exact and below MAX_DATE_MILLIS.
const MAX_FAST_NANO_DIGITS = 21;

/** Epoch milliseconds of a unix-nano string, truncated toward zero, or null if it is not a valid date. */
function unixNanoToEpochMillis(value: unknown): number | null {
  const text = toStringValue(value);
  if (!text) return null;
  if (text.length <= MAX_FAST_NANO_DIGITS) {
    const millisDigits = text.length - 6;
    let millis = 0;
    let index = 0;
    for (; index < text.length; index += 1) {
      const digit = text.charCodeAt(index) - 48;
      if (digit < 0 || digit > 9) break;
      if (index < millisDigits) millis = millis * 10 + digit;
    }
    if (index === text.length) return millis;
  }
  try {
    const millis = Number(BigInt(text) / 1_000_000n);
    return Math.abs(millis) <= MAX_DATE_MILLIS ? millis : null;
  } catch {
    return null;
  }
}

function readExitTag(exit: unknown): string | null {
  if (!isRecordObject(exit) || !("_tag" in exit)) return null;
  return toStringValue(exit._tag);
}

function readExitCause(exit: unknown): string {
  if (!isRecordObject(exit) || !("cause" in exit)) return "Failure";
  return toStringValue(exit.cause)?.trim() ?? "Failure";
}

function isTraceEvent(value: unknown): value is TraceEventLike {
  return typeof value === "object" && value !== null;
}

function readEventAttributes(event: TraceEventLike): Readonly<Record<string, unknown>> {
  return typeof event.attributes === "object" && event.attributes !== null
    ? (event.attributes as Readonly<Record<string, unknown>>)
    : {};
}

function makeEmptyDiagnostics(input: {
  readonly traceFilePath: string;
  readonly scannedFilePaths: ReadonlyArray<string>;
  readonly readAt: DateTime.Utc;
  readonly slowSpanThresholdMs: number;
  readonly error?: TraceDiagnosticsErrorSummary;
  readonly partialFailure?: boolean;
}): ServerTraceDiagnosticsResult {
  return {
    traceFilePath: input.traceFilePath,
    scannedFilePaths: [...input.scannedFilePaths],
    readAt: input.readAt,
    recordCount: 0,
    parseErrorCount: 0,
    firstSpanAt: Option.none(),
    lastSpanAt: Option.none(),
    failureCount: 0,
    interruptionCount: 0,
    slowSpanThresholdMs: input.slowSpanThresholdMs,
    slowSpanCount: 0,
    logLevelCounts: {},
    topSpansByCount: [],
    slowestSpans: [],
    commonFailures: [],
    latestFailures: [],
    latestWarningAndErrorLogs: [],
    partialFailure: input.partialFailure ? Option.some(true) : Option.none(),
    error: Option.fromNullishOr(input.error),
  };
}

function isNotFoundError(error: PlatformError.PlatformError): boolean {
  return error.reason._tag === "NotFound";
}

function insertBounded<A>(
  items: A[],
  item: A,
  limit: number,
  order: (left: A, right: A) => number,
): void {
  if (items.length >= limit && order(item, items[items.length - 1]!) >= 0) {
    return;
  }

  items.push(item);
  items.sort(order);
  if (items.length > limit) {
    items.length = limit;
  }
}

const slowestFirst = (
  left: ServerTraceDiagnosticsSpanOccurrence,
  right: ServerTraceDiagnosticsSpanOccurrence,
) => right.durationMs - left.durationMs;

const latestEndedFirst = (
  left: ServerTraceDiagnosticsRecentFailure,
  right: ServerTraceDiagnosticsRecentFailure,
) => DateTime.toEpochMillis(right.endedAt) - DateTime.toEpochMillis(left.endedAt);

const latestSeenFirst = (
  left: ServerTraceDiagnosticsLogEvent,
  right: ServerTraceDiagnosticsLogEvent,
) => DateTime.toEpochMillis(right.seenAt) - DateTime.toEpochMillis(left.seenAt);

interface TraceDiagnosticsState {
  parseErrorCount: number;
  recordCount: number;
  failureCount: number;
  interruptionCount: number;
  slowSpanCount: number;
  firstSpanAtMs: number | null;
  lastSpanAtMs: number | null;
  readonly spansByName: Map<
    string,
    { count: number; failureCount: number; totalDurationMs: number; maxDurationMs: number }
  >;
  readonly failuresByKey: Map<string, ServerTraceDiagnosticsFailureSummary>;
  readonly latestFailures: ServerTraceDiagnosticsRecentFailure[];
  readonly slowestSpans: ServerTraceDiagnosticsSpanOccurrence[];
  readonly latestWarningAndErrorLogs: ServerTraceDiagnosticsLogEvent[];
  readonly logLevelCounts: Record<string, number>;
}

export function makeTraceDiagnosticsAggregator(
  slowSpanThresholdMs = DEFAULT_SLOW_SPAN_THRESHOLD_MS,
) {
  const state: TraceDiagnosticsState = {
    parseErrorCount: 0,
    recordCount: 0,
    failureCount: 0,
    interruptionCount: 0,
    slowSpanCount: 0,
    firstSpanAtMs: null,
    lastSpanAtMs: null,
    spansByName: new Map(),
    failuresByKey: new Map(),
    latestFailures: [],
    slowestSpans: [],
    latestWarningAndErrorLogs: [],
    logLevelCounts: {},
  };

  const addLine = (line: string) => {
    if (line.trim().length === 0) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      state.parseErrorCount += 1;
      return;
    }

    if (!isRecordObject(parsed)) {
      state.parseErrorCount += 1;
      return;
    }

    const name = toStringValue(parsed.name);
    const traceId = toStringValue(parsed.traceId);
    const spanId = toStringValue(parsed.spanId);
    const durationMs = toNumberValue(parsed.durationMs);
    const endedAtMs = unixNanoToEpochMillis(parsed.endTimeUnixNano);

    if (!name || !traceId || !spanId || durationMs === null || endedAtMs === null) {
      state.parseErrorCount += 1;
      return;
    }

    state.recordCount += 1;
    const startedAtMs = unixNanoToEpochMillis(parsed.startTimeUnixNano);
    if (
      startedAtMs !== null &&
      (state.firstSpanAtMs === null || startedAtMs < state.firstSpanAtMs)
    ) {
      state.firstSpanAtMs = startedAtMs;
    }
    if (state.lastSpanAtMs === null || endedAtMs > state.lastSpanAtMs) {
      state.lastSpanAtMs = endedAtMs;
    }
    // Most rows only feed counters, so their end date is built on first use.
    let endedAt: DateTime.Utc | null = null;

    const exitTag = readExitTag(parsed.exit);
    const status = isRecordObject(parsed.status) ? parsed.status : {};
    const attributes = isRecordObject(parsed.attributes) ? parsed.attributes : {};
    const isFailure = exitTag === "Failure" || status.code === "2";
    const isInterrupted =
      exitTag === "Interrupted" ||
      attributes["effect.fiber.interrupted"] === true ||
      (status.code === "1" && status.message === "Interrupted");
    if (isFailure) state.failureCount += 1;
    if (isInterrupted) state.interruptionCount += 1;

    const spanSummary = state.spansByName.get(name) ?? {
      count: 0,
      failureCount: 0,
      totalDurationMs: 0,
      maxDurationMs: 0,
    };
    spanSummary.count += 1;
    spanSummary.totalDurationMs += durationMs;
    spanSummary.maxDurationMs = Math.max(spanSummary.maxDurationMs, durationMs);
    if (isFailure) spanSummary.failureCount += 1;
    state.spansByName.set(name, spanSummary);

    // A subscription's span lasts until the client unsubscribes, so its duration is not latency.
    const isClosedSubscription =
      isInterrupted && STREAMING_RPC_METHODS.has(toStringValue(attributes["rpc.method"]) ?? "");
    if (!isClosedSubscription) {
      if (durationMs >= slowSpanThresholdMs) {
        state.slowSpanCount += 1;
      }
      if (
        state.slowestSpans.length < TOP_LIMIT ||
        durationMs > state.slowestSpans[state.slowestSpans.length - 1]!.durationMs
      ) {
        endedAt ??= DateTime.makeUnsafe(endedAtMs);
        insertBounded(
          state.slowestSpans,
          { name, durationMs, endedAt, traceId, spanId },
          TOP_LIMIT,
          slowestFirst,
        );
      }
    }

    if (isFailure) {
      endedAt ??= DateTime.makeUnsafe(endedAtMs);
      const cause =
        exitTag === "Failure"
          ? readExitCause(parsed.exit)
          : (toStringValue(status.message)?.trim() ?? "Failure");
      insertBounded(
        state.latestFailures,
        { name, durationMs, endedAt, traceId, spanId, cause },
        RECENT_LIMIT,
        latestEndedFirst,
      );

      const failureKey = `${name}\0${cause}`;
      const existing = state.failuresByKey.get(failureKey);
      const isLatestFailure = !existing || endedAtMs > DateTime.toEpochMillis(existing.lastSeenAt);
      state.failuresByKey.set(failureKey, {
        name,
        cause,
        count: (existing?.count ?? 0) + 1,
        lastSeenAt: isLatestFailure ? endedAt : existing!.lastSeenAt,
        traceId: isLatestFailure ? traceId : existing!.traceId,
        spanId: isLatestFailure ? spanId : existing!.spanId,
      });
    }

    if (Array.isArray(parsed.events)) {
      for (const rawEvent of parsed.events) {
        if (!isTraceEvent(rawEvent)) continue;
        const eventAttributes = readEventAttributes(rawEvent);
        const level = toStringValue(eventAttributes["effect.logLevel"]);
        if (!level) continue;

        state.logLevelCounts[level] = (state.logLevelCounts[level] ?? 0) + 1;
        const normalizedLevel = level.toLowerCase();
        if (
          normalizedLevel !== "warning" &&
          normalizedLevel !== "warn" &&
          normalizedLevel !== "error" &&
          normalizedLevel !== "fatal"
        ) {
          continue;
        }

        const seenAtMs = unixNanoToEpochMillis(rawEvent.timeUnixNano);
        const seenAt =
          seenAtMs === null
            ? (endedAt ??= DateTime.makeUnsafe(endedAtMs))
            : DateTime.makeUnsafe(seenAtMs);
        const message = toStringValue(rawEvent.name)?.trim() ?? "Log event";
        insertBounded(
          state.latestWarningAndErrorLogs,
          { spanName: name, level, message, seenAt, traceId, spanId },
          RECENT_LIMIT,
          latestSeenFirst,
        );
      }
    }
  };

  const merge = (other: TraceDiagnosticsState) => {
    state.parseErrorCount += other.parseErrorCount;
    state.recordCount += other.recordCount;
    state.failureCount += other.failureCount;
    state.interruptionCount += other.interruptionCount;
    state.slowSpanCount += other.slowSpanCount;
    if (
      other.firstSpanAtMs !== null &&
      (state.firstSpanAtMs === null || other.firstSpanAtMs < state.firstSpanAtMs)
    ) {
      state.firstSpanAtMs = other.firstSpanAtMs;
    }
    if (
      other.lastSpanAtMs !== null &&
      (state.lastSpanAtMs === null || other.lastSpanAtMs > state.lastSpanAtMs)
    ) {
      state.lastSpanAtMs = other.lastSpanAtMs;
    }
    for (const [name, span] of other.spansByName) {
      const existing = state.spansByName.get(name);
      if (existing === undefined) {
        state.spansByName.set(name, { ...span });
      } else {
        existing.count += span.count;
        existing.failureCount += span.failureCount;
        existing.totalDurationMs += span.totalDurationMs;
        existing.maxDurationMs = Math.max(existing.maxDurationMs, span.maxDurationMs);
      }
    }
    for (const [failureKey, failure] of other.failuresByKey) {
      const existing = state.failuresByKey.get(failureKey);
      const isLatestFailure =
        !existing ||
        DateTime.toEpochMillis(failure.lastSeenAt) > DateTime.toEpochMillis(existing.lastSeenAt);
      state.failuresByKey.set(failureKey, {
        name: failure.name,
        cause: failure.cause,
        count: (existing?.count ?? 0) + failure.count,
        lastSeenAt: isLatestFailure ? failure.lastSeenAt : existing.lastSeenAt,
        traceId: isLatestFailure ? failure.traceId : existing.traceId,
        spanId: isLatestFailure ? failure.spanId : existing.spanId,
      });
    }
    for (const item of other.slowestSpans) {
      insertBounded(state.slowestSpans, item, TOP_LIMIT, slowestFirst);
    }
    for (const item of other.latestFailures) {
      insertBounded(state.latestFailures, item, RECENT_LIMIT, latestEndedFirst);
    }
    for (const item of other.latestWarningAndErrorLogs) {
      insertBounded(state.latestWarningAndErrorLogs, item, RECENT_LIMIT, latestSeenFirst);
    }
    for (const [level, count] of Object.entries(other.logLevelCounts)) {
      state.logLevelCounts[level] = (state.logLevelCounts[level] ?? 0) + count;
    }
  };

  const finish = (input: {
    readonly traceFilePath: string;
    readonly scannedFilePaths: ReadonlyArray<string>;
    readonly readAt: DateTime.Utc;
    readonly error?: TraceDiagnosticsErrorSummary;
    readonly partialFailure?: boolean;
  }): ServerTraceDiagnosticsResult => {
    const topSpansByCount: ServerTraceDiagnosticsSpanSummary[] = [...state.spansByName.entries()]
      .map(([name, span]) => ({
        name,
        count: span.count,
        failureCount: span.failureCount,
        totalDurationMs: span.totalDurationMs,
        averageDurationMs: span.count > 0 ? span.totalDurationMs / span.count : 0,
        maxDurationMs: span.maxDurationMs,
      }))
      .toSorted(
        (left, right) => right.count - left.count || right.maxDurationMs - left.maxDurationMs,
      )
      .slice(0, TOP_LIMIT);

    return {
      traceFilePath: input.traceFilePath,
      scannedFilePaths: input.scannedFilePaths,
      readAt: input.readAt,
      recordCount: state.recordCount,
      parseErrorCount: state.parseErrorCount,
      firstSpanAt:
        state.firstSpanAtMs === null
          ? Option.none()
          : Option.some(DateTime.makeUnsafe(state.firstSpanAtMs)),
      lastSpanAt:
        state.lastSpanAtMs === null
          ? Option.none()
          : Option.some(DateTime.makeUnsafe(state.lastSpanAtMs)),
      failureCount: state.failureCount,
      interruptionCount: state.interruptionCount,
      slowSpanThresholdMs,
      slowSpanCount: state.slowSpanCount,
      logLevelCounts: { ...state.logLevelCounts },
      topSpansByCount,
      slowestSpans: [...state.slowestSpans],
      commonFailures: [...state.failuresByKey.values()]
        .toSorted(
          (left, right) =>
            right.count - left.count ||
            DateTime.toEpochMillis(right.lastSeenAt) - DateTime.toEpochMillis(left.lastSeenAt),
        )
        .slice(0, TOP_LIMIT),
      latestFailures: [...state.latestFailures],
      latestWarningAndErrorLogs: [...state.latestWarningAndErrorLogs],
      partialFailure: input.partialFailure ? Option.some(true) : Option.none(),
      error: Option.fromNullishOr(input.error),
    };
  };

  return { addLine, merge, finish, state };
}

type TraceDiagnosticsAggregator = ReturnType<typeof makeTraceDiagnosticsAggregator>;

const READ_CHUNK_BYTES = 64 * 1024;

interface OpenFileRangeResult {
  readonly bytesRead: bigint;
  readonly committedOffset: bigint;
  readonly trailingLine: string | undefined;
}

function concatUint8Arrays(chunks: ReadonlyArray<Uint8Array>, totalLength: number): Uint8Array {
  if (chunks.length === 1) return chunks[0]!;
  const merged = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

/**
 * Reads a byte range from an already-open trace file handle, emitting every newline-terminated line
 * to `onLine` and returning the byte offset immediately after the last newline plus any
 * unterminated trailing line.
 */
function readOpenTraceFileRange(
  file: FileSystem.File,
  path: string,
  offset: bigint,
  bytesToRead: bigint,
  onLine: (line: string) => void,
): Effect.Effect<OpenFileRangeResult, TraceFileReadError> {
  if (bytesToRead <= 0n) {
    return Effect.succeed({
      bytesRead: 0n,
      committedOffset: offset,
      trailingLine: undefined,
    });
  }

  return Effect.gen(function* () {
    if (offset > 0n) {
      yield* file.seek(offset, "start");
    }

    const decoder = new TextDecoder("utf-8");
    let pendingChunks: Array<Uint8Array> = [];
    let pendingBytes = 0;
    let totalBytesRead = 0n;
    let committedBytes = 0n;

    const emitPendingWithTail = (tail: Uint8Array) => {
      if (tail.byteLength > 0) {
        pendingChunks.push(tail);
        pendingBytes += tail.byteLength;
      }
      const lineBytes = concatUint8Arrays(pendingChunks, pendingBytes);
      pendingChunks = [];
      pendingBytes = 0;
      const end =
        lineBytes.byteLength > 0 && lineBytes[lineBytes.byteLength - 1] === 0x0d
          ? lineBytes.byteLength - 1
          : lineBytes.byteLength;
      onLine(decoder.decode(end === lineBytes.byteLength ? lineBytes : lineBytes.subarray(0, end)));
    };

    const handleChunk = (chunk: Uint8Array) => {
      if (chunk.byteLength === 0) return;
      const chunkStartByte = totalBytesRead;
      totalBytesRead += BigInt(chunk.byteLength);

      let lineStart = 0;
      while (lineStart < chunk.byteLength) {
        const newlineIndex = chunk.indexOf(0x0a, lineStart);
        if (newlineIndex === -1) break;
        if (pendingBytes > 0) {
          emitPendingWithTail(chunk.subarray(lineStart, newlineIndex));
        } else {
          const lineEnd =
            newlineIndex > lineStart && chunk[newlineIndex - 1] === 0x0d
              ? newlineIndex - 1
              : newlineIndex;
          onLine(decoder.decode(chunk.subarray(lineStart, lineEnd)));
        }
        lineStart = newlineIndex + 1;
        committedBytes = chunkStartByte + BigInt(lineStart);
      }

      if (lineStart < chunk.byteLength) {
        const remainder = chunk.slice(lineStart);
        pendingChunks.push(remainder);
        pendingBytes += remainder.byteLength;
      }
    };

    while (totalBytesRead < bytesToRead) {
      const remaining = bytesToRead - totalBytesRead;
      const nextSize = remaining < BigInt(READ_CHUNK_BYTES) ? Number(remaining) : READ_CHUNK_BYTES;
      const maybeChunk = yield* file.readAlloc(nextSize);
      if (Option.isNone(maybeChunk)) break;
      handleChunk(maybeChunk.value);
    }

    const trailingLine =
      pendingBytes > 0 ? decoder.decode(concatUint8Arrays(pendingChunks, pendingBytes)) : undefined;
    return {
      bytesRead: totalBytesRead,
      committedOffset: offset + committedBytes,
      trailingLine,
    };
  }).pipe(
    Effect.catchTags({
      PlatformError: (cause) =>
        Effect.fail(
          new TraceFileReadError({
            traceFilePath: path,
            causeTag: cause.reason._tag,
            cause,
          }),
        ),
    }),
  );
}

/** Succeeds with false if the file is absent. */
export function streamTraceFileLines(
  fileSystem: FileSystem.FileSystem,
  path: string,
  onLine: (line: string) => void,
): Effect.Effect<boolean, TraceFileReadError> {
  return fileSystem.stream(path).pipe(
    Stream.decodeText,
    Stream.splitLines,
    Stream.runForEachArray((lines) => Effect.sync(() => lines.forEach(onLine))),
    Effect.as(true),
    Effect.catchTags({
      PlatformError: (cause) =>
        isNotFoundError(cause)
          ? Effect.succeed(false)
          : Effect.fail(
              new TraceFileReadError({
                traceFilePath: path,
                causeTag: cause.reason._tag,
                cause,
              }),
            ),
    }),
  );
}

interface ArchiveCacheEntry {
  readonly traceFilePath: string;
  readonly slowSpanThresholdMs: number;
  readonly state: TraceDiagnosticsState;
}

interface ActiveCacheEntry {
  readonly dev: bigint;
  readonly ino: bigint | undefined;
  size: bigint;
  mtimeMs: number;
  committedOffset: bigint;
  readonly aggregator: TraceDiagnosticsAggregator;
  trailingLine: string | undefined;
}

interface FileFingerprint {
  readonly dev: bigint;
  readonly ino: bigint | undefined;
  readonly size: bigint;
  readonly mtimeMs: number | undefined;
}

function toFileFingerprint(info: FileSystem.File.Info): FileFingerprint {
  return {
    dev: info.dev,
    ino: Option.getOrUndefined(info.ino),
    size: ByteSize.toBigInt(info.size),
    mtimeMs: Option.match(info.mtime, {
      onNone: () => undefined,
      onSome: (mtime) => mtime.getTime(),
    }),
  };
}

function hasStableInode(fingerprint: FileFingerprint): boolean {
  return fingerprint.ino !== undefined && fingerprint.ino !== 0n;
}

function archiveCacheKey(
  path: string,
  fingerprint: FileFingerprint,
  slowSpanThresholdMs: number,
): string | undefined {
  if (fingerprint.mtimeMs === undefined) return undefined;
  if (hasStableInode(fingerprint)) {
    return `ino:${fingerprint.dev}:${fingerprint.ino}:${fingerprint.size}:${fingerprint.mtimeMs}:${slowSpanThresholdMs}`;
  }
  return `path:${path}\0${fingerprint.size}:${fingerprint.mtimeMs}:${slowSpanThresholdMs}`;
}

function setBoundedMapEntry<K, V>(map: Map<K, V>, key: K, value: V, maxEntries: number): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

/** @public */
export const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const readLock = Semaphore.makeUnsafe(1);
  const archiveCache = new Map<string, ArchiveCacheEntry>();
  const activeCache = new Map<string, ActiveCacheEntry>();

  const readFileInto = Effect.fnUntraced(function* (input: {
    readonly traceFilePath: string;
    readonly path: string;
    readonly isActive: boolean;
    readonly slowSpanThresholdMs: number;
    readonly merged: TraceDiagnosticsAggregator;
    readonly seenArchiveKeys: Set<string>;
  }) {
    const statResult = yield* fileSystem.stat(input.path).pipe(
      Effect.map((info): FileFingerprint | "not-found" => toFileFingerprint(info)),
      Effect.catchTags({
        PlatformError: (cause) =>
          isNotFoundError(cause)
            ? Effect.succeed("not-found" as const)
            : Effect.fail(
                new TraceFileReadError({
                  traceFilePath: input.path,
                  causeTag: cause.reason._tag,
                  cause,
                }),
              ),
      }),
    );

    if (statResult === "not-found") {
      if (input.isActive) {
        activeCache.delete(`${input.path}\0${input.slowSpanThresholdMs}`);
      }
      return false;
    }

    const fingerprint = statResult;

    if (!input.isActive) {
      const preOpenKey = archiveCacheKey(input.path, fingerprint, input.slowSpanThresholdMs);
      if (preOpenKey !== undefined) {
        const cached = archiveCache.get(preOpenKey);
        if (cached !== undefined) {
          input.seenArchiveKeys.add(preOpenKey);
          setBoundedMapEntry(archiveCache, preOpenKey, cached, MAX_ARCHIVE_CACHE_ENTRIES);
          input.merged.merge(cached.state);
          return true;
        }
      }

      // Open once and fstat the handle so rotation between stat() and open() never caches a
      // replacement file's summary under the rotated file's inode identity.
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const file = yield* fileSystem.open(input.path, { flag: "r" });
          const openFingerprint = toFileFingerprint(yield* file.stat);
          const openKey = archiveCacheKey(input.path, openFingerprint, input.slowSpanThresholdMs);
          if (openKey !== undefined) {
            const cached = archiveCache.get(openKey);
            if (cached !== undefined) {
              input.seenArchiveKeys.add(openKey);
              setBoundedMapEntry(archiveCache, openKey, cached, MAX_ARCHIVE_CACHE_ENTRIES);
              input.merged.merge(cached.state);
              return true;
            }
          }

          const fileAggregator = makeTraceDiagnosticsAggregator(input.slowSpanThresholdMs);
          const readResult = yield* readOpenTraceFileRange(
            file,
            input.path,
            0n,
            openFingerprint.size,
            fileAggregator.addLine,
          );
          if (readResult.trailingLine !== undefined) {
            fileAggregator.addLine(readResult.trailingLine);
          }
          if (openKey !== undefined && readResult.bytesRead === openFingerprint.size) {
            input.seenArchiveKeys.add(openKey);
            setBoundedMapEntry(
              archiveCache,
              openKey,
              {
                traceFilePath: input.traceFilePath,
                slowSpanThresholdMs: input.slowSpanThresholdMs,
                state: fileAggregator.state,
              },
              MAX_ARCHIVE_CACHE_ENTRIES,
            );
          }
          input.merged.merge(fileAggregator.state);
          return true;
        }),
      ).pipe(
        Effect.catchTags({
          PlatformError: (cause) =>
            isNotFoundError(cause)
              ? Effect.succeed(false)
              : Effect.fail(
                  new TraceFileReadError({
                    traceFilePath: input.path,
                    causeTag: cause.reason._tag,
                    cause,
                  }),
                ),
        }),
      );
    }

    const activeKey = `${input.path}\0${input.slowSpanThresholdMs}`;
    const cachedActive = activeCache.get(activeKey);

    if (
      cachedActive !== undefined &&
      fingerprint.mtimeMs !== undefined &&
      cachedActive.dev === fingerprint.dev &&
      cachedActive.ino === fingerprint.ino &&
      cachedActive.size === fingerprint.size &&
      cachedActive.mtimeMs === fingerprint.mtimeMs
    ) {
      setBoundedMapEntry(activeCache, activeKey, cachedActive, MAX_ACTIVE_CACHE_ENTRIES);
      input.merged.merge(cachedActive.aggregator.state);
      if (cachedActive.trailingLine !== undefined) {
        input.merged.addLine(cachedActive.trailingLine);
      }
      return true;
    }

    // Open once and fstat the handle so incremental tailing and active-file caching always match
    // the exact inode being read.
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const file = yield* fileSystem.open(input.path, { flag: "r" });
        const openFingerprint = toFileFingerprint(yield* file.stat);

        if (
          cachedActive !== undefined &&
          openFingerprint.mtimeMs !== undefined &&
          cachedActive.dev === openFingerprint.dev &&
          cachedActive.ino === openFingerprint.ino &&
          cachedActive.size === openFingerprint.size &&
          cachedActive.mtimeMs === openFingerprint.mtimeMs
        ) {
          setBoundedMapEntry(activeCache, activeKey, cachedActive, MAX_ACTIVE_CACHE_ENTRIES);
          input.merged.merge(cachedActive.aggregator.state);
          if (cachedActive.trailingLine !== undefined) {
            input.merged.addLine(cachedActive.trailingLine);
          }
          return true;
        }

        if (
          cachedActive !== undefined &&
          openFingerprint.mtimeMs !== undefined &&
          hasStableInode(openFingerprint) &&
          cachedActive.dev === openFingerprint.dev &&
          cachedActive.ino === openFingerprint.ino &&
          openFingerprint.size > cachedActive.size &&
          cachedActive.committedOffset <= openFingerprint.size
        ) {
          const expectedBytes = openFingerprint.size - cachedActive.committedOffset;
          const delta = makeTraceDiagnosticsAggregator(input.slowSpanThresholdMs);
          const incrementalResult = yield* readOpenTraceFileRange(
            file,
            input.path,
            cachedActive.committedOffset,
            expectedBytes,
            delta.addLine,
          ).pipe(
            Effect.tapError(() =>
              Effect.sync(() => {
                activeCache.delete(activeKey);
              }),
            ),
          );
          if (incrementalResult.bytesRead === expectedBytes) {
            cachedActive.aggregator.merge(delta.state);
            cachedActive.size = openFingerprint.size;
            cachedActive.mtimeMs = openFingerprint.mtimeMs;
            cachedActive.committedOffset = incrementalResult.committedOffset;
            cachedActive.trailingLine = incrementalResult.trailingLine;
            setBoundedMapEntry(activeCache, activeKey, cachedActive, MAX_ACTIVE_CACHE_ENTRIES);
            input.merged.merge(cachedActive.aggregator.state);
            if (cachedActive.trailingLine !== undefined) {
              input.merged.addLine(cachedActive.trailingLine);
            }
            return true;
          }
          // File shrank during the read; drop the stale offset and re-scan from byte 0.
          activeCache.delete(activeKey);
          yield* file.seek(0n, "start");
        }

        const fullAggregator = makeTraceDiagnosticsAggregator(input.slowSpanThresholdMs);
        const fullResult = yield* readOpenTraceFileRange(
          file,
          input.path,
          0n,
          openFingerprint.size,
          fullAggregator.addLine,
        );
        if (
          openFingerprint.mtimeMs !== undefined &&
          fullResult.bytesRead === openFingerprint.size
        ) {
          setBoundedMapEntry(
            activeCache,
            activeKey,
            {
              dev: openFingerprint.dev,
              ino: openFingerprint.ino,
              size: openFingerprint.size,
              mtimeMs: openFingerprint.mtimeMs,
              committedOffset: fullResult.committedOffset,
              aggregator: fullAggregator,
              trailingLine: fullResult.trailingLine,
            },
            MAX_ACTIVE_CACHE_ENTRIES,
          );
        } else {
          activeCache.delete(activeKey);
        }
        input.merged.merge(fullAggregator.state);
        if (fullResult.trailingLine !== undefined) {
          input.merged.addLine(fullResult.trailingLine);
        }
        return true;
      }),
    ).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          isNotFoundError(cause)
            ? Effect.sync(() => {
                activeCache.delete(activeKey);
                return false;
              })
            : Effect.fail(
                new TraceFileReadError({
                  traceFilePath: input.path,
                  causeTag: cause.reason._tag,
                  cause,
                }),
              ),
      }),
    );
  });

  const read: TraceDiagnostics["Service"]["read"] = Effect.fn("TraceDiagnostics.read")(
    function* (options) {
      return yield* readLock.withPermits(1)(
        Effect.gen(function* () {
          const readAt = options.readAt ?? (yield* DateTime.now);
          const slowSpanThresholdMs = options.slowSpanThresholdMs ?? DEFAULT_SLOW_SPAN_THRESHOLD_MS;
          const paths = toRotatedTracePaths(options.traceFilePath, options.maxFiles);
          const { dir } = splitDirAndBase(options.traceFilePath);
          const directoryEntries = yield* fileSystem.readDirectory(dir).pipe(
            Effect.map(
              (entries): ReadonlySet<string> | "not-found" | "fallback" => new Set(entries),
            ),
            Effect.catchTags({
              PlatformError: (cause) =>
                Effect.succeed(
                  isNotFoundError(cause) ? ("not-found" as const) : ("fallback" as const),
                ),
            }),
          );

          const activeKey = `${options.traceFilePath}\0${slowSpanThresholdMs}`;
          if (directoryEntries === "not-found") {
            activeCache.delete(activeKey);
            for (const [key, entry] of archiveCache) {
              if (entry.traceFilePath === options.traceFilePath) {
                archiveCache.delete(key);
              }
            }
            return makeEmptyDiagnostics({
              traceFilePath: options.traceFilePath,
              scannedFilePaths: paths,
              readAt,
              slowSpanThresholdMs,
              error: {
                kind: "trace-file-not-found",
                message: "No local trace files were found.",
              },
            });
          }

          const candidatePaths =
            directoryEntries === "fallback"
              ? paths
              : paths.filter((candidatePath) =>
                  directoryEntries.has(splitDirAndBase(candidatePath).base),
                );

          if (
            directoryEntries !== "fallback" &&
            !directoryEntries.has(splitDirAndBase(options.traceFilePath).base)
          ) {
            activeCache.delete(activeKey);
          }

          const aggregator = makeTraceDiagnosticsAggregator(slowSpanThresholdMs);
          const seenArchiveKeys = new Set<string>();
          const results = yield* Effect.forEach(
            candidatePaths,
            (path) =>
              readFileInto({
                traceFilePath: options.traceFilePath,
                path,
                isActive: path === options.traceFilePath,
                slowSpanThresholdMs,
                merged: aggregator,
                seenArchiveKeys,
              }).pipe(
                Effect.tapError((cause) =>
                  Effect.logWarning("Failed to read local trace file.").pipe(
                    Effect.annotateLogs({
                      traceFilePath: cause.traceFilePath,
                      errorTag: cause._tag,
                      causeTag: cause.causeTag,
                    }),
                  ),
                ),
                Effect.result,
              ),
            { concurrency: 1 },
          );

          // Evict stale rotated archive entries for this trace path when files rotate out or vanish.
          for (const [key, entry] of archiveCache) {
            if (
              entry.traceFilePath === options.traceFilePath &&
              entry.slowSpanThresholdMs === slowSpanThresholdMs &&
              !seenArchiveKeys.has(key)
            ) {
              archiveCache.delete(key);
            }
          }

          const foundFile = results.some((result) => Result.isSuccess(result) && result.success);
          const readFailure = results.find(Result.isFailure);
          const readFailureError = readFailure
            ? ({
                kind: "trace-file-read-failed",
                message: readFailure.failure.message,
              } satisfies TraceDiagnosticsErrorSummary)
            : undefined;

          if (!foundFile) {
            return makeEmptyDiagnostics({
              traceFilePath: options.traceFilePath,
              scannedFilePaths: paths,
              readAt,
              slowSpanThresholdMs,
              error:
                readFailureError ??
                ({
                  kind: "trace-file-not-found",
                  message: "No local trace files were found.",
                } satisfies TraceDiagnosticsErrorSummary),
            });
          }

          return aggregator.finish({
            traceFilePath: options.traceFilePath,
            scannedFilePaths: paths,
            readAt,
            ...(readFailureError ? { partialFailure: true, error: readFailureError } : {}),
          });
        }),
      );
    },
  );

  return TraceDiagnostics.of({ read });
});

export const layer = Layer.effect(TraceDiagnostics, make);

export const readTraceDiagnostics = Effect.fn("TraceDiagnostics.readTraceDiagnostics")(function* (
  options: TraceDiagnosticsOptions,
): Effect.fn.Return<ServerTraceDiagnosticsResult, never, TraceDiagnostics> {
  const diagnostics = yield* TraceDiagnostics;
  return yield* diagnostics.read(options);
});
