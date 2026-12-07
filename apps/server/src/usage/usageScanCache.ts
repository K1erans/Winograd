import type { UsageProviderKind } from "@t3tools/contracts";
import type {
  TranscriptUsageFormat,
  UsageRecord,
  UsageSpeed,
} from "@t3tools/provider-core/server/usage";
import * as Schema from "effect/Schema";
import type * as Types from "effect/Types";

import { CLAUDE_SYNTHETIC_MODEL } from "../provider/Drivers/claudeUsage.ts";
import { mergeUsageCopies } from "./usageAggregation.ts";
import { GUARD_LENGTH, type TranscriptParsePosition } from "./usageTranscriptReader.ts";
import { Predicate } from "effect";

const USAGE_SCAN_CACHE_VERSION = 18 as const;
const SPEED_COMPATIBLE_SINCE_VERSION = 4;

/**
 * An older server sharing that directory cannot read a newer cache and would
 * replace it, dropping saved usage for deleted transcripts. Separate files keep
 * the newer one; older files are removed once it is saved.
 */
export const SCAN_CACHE_FILE_NAME = "usage-scan-cache-v18.json";

export const LEGACY_SCAN_CACHE_FILE_NAMES = [
  "usage-scan-cache-v17.json",
  "usage-scan-cache-v16.json",
  "usage-scan-cache-v15.json",
  "usage-scan-cache-v14.json",
  "usage-scan-cache-v13.json",
  "usage-scan-cache-v12.json",
  "usage-scan-cache-v11.json",
  "usage-scan-cache-v10.json",
  "usage-scan-cache-v9.json",
  "usage-scan-cache-v8.json",
  "usage-scan-cache-v7.json",
  "usage-scan-cache-v6.json",
  "usage-scan-cache-v5.json",
  "usage-scan-cache.json",
] as const;

const SPEEDS: readonly UsageSpeed[] = ["standard", "fast", "ultrafast"];

export interface CachedFile {
  readonly size: number;
  readonly mtimeMs: number;
  readonly provider: UsageProviderKind;
  readonly records: readonly UsageRecord[];
  /** Unterminated tail records stay separate because incremental parsing rereads them. */
  readonly tailRecords: readonly UsageRecord[];
  /** Whole-file timestamps, including diagnostics from the tentative tail. */
  readonly malformedRecords: readonly number[];
  readonly position: TranscriptParsePosition;
}

export type ScanCache = Map<string, CachedFile>;

type SerializedRecord = readonly [
  timestampMs: number,
  modelIndex: number,
  sessionIndex: number,
  uncachedInputTokens: number,
  cachedInputTokens: number,
  cacheCreationTokens: number,
  outputTokens: number,
  reasoningTokens: number,
  dedupeKey: string | null,
  reportedCostUsd: number | null,
  speed: number,
  rateModelIndex?: number | null,
  unresolvedServiceTierTurnId?: string | null,
  cacheCreation1hTokens?: number,
  modelCalls?: number,
];

interface SerializedFile {
  readonly s: number;
  readonly m: number;
  readonly p: UsageProviderKind;
  readonly r: readonly SerializedRecord[];
  readonly t: readonly SerializedRecord[];
  readonly mr: number;
  readonly mt?: readonly number[];
  readonly fi?: string;
  readonly o: number;
  readonly gl: number;
  readonly gh: number;
  readonly cs: unknown;
}

interface SerializedCache {
  readonly version: number;
  readonly models: readonly string[];
  readonly sessions: readonly string[];
  readonly files: Readonly<Record<string, SerializedFile>>;
}

interface InternTables {
  readonly models: string[];
  readonly sessions: string[];
  readonly modelIndex: Map<string, number>;
  readonly sessionIndex: Map<string, number>;
}

function makeInternTables(): InternTables {
  return { models: [], sessions: [], modelIndex: new Map(), sessionIndex: new Map() };
}

function intern(table: string[], index: Map<string, number>, value: string): number {
  const existing = index.get(value);

  if (existing !== undefined) return existing;
  const next = table.length;
  table.push(value);
  index.set(value, next);

  return next;
}

function serializeFile(entry: CachedFile, tables: InternTables): SerializedFile {
  const serializeRecord = (record: UsageRecord): SerializedRecord => [
    record.timestampMs,
    intern(tables.models, tables.modelIndex, record.model),
    intern(tables.sessions, tables.sessionIndex, record.sessionId),
    record.totals.uncachedInputTokens,
    record.totals.cachedInputTokens,
    record.totals.cacheCreationTokens,
    record.totals.outputTokens,
    record.totals.reasoningTokens,
    record.dedupeKey,
    record.reportedCostUsd,
    SPEEDS.indexOf(record.speed),
    record.rateModel === undefined
      ? null
      : intern(tables.models, tables.modelIndex, record.rateModel),
    ...(record.modelCalls !== undefined && record.modelCalls > 1
      ? ([
          record.unresolvedServiceTierTurnId ?? null,
          record.cacheCreation1hTokens ?? 0,
          record.modelCalls,
        ] as const)
      : record.cacheCreation1hTokens !== undefined
        ? ([record.unresolvedServiceTierTurnId ?? null, record.cacheCreation1hTokens] as const)
        : record.unresolvedServiceTierTurnId !== undefined
          ? ([record.unresolvedServiceTierTurnId] as const)
          : ([] as const)),
  ];

  const serialized: Types.Mutable<SerializedFile> = {
    s: entry.size,
    m: entry.mtimeMs,
    p: entry.provider,
    r: entry.records.map(serializeRecord),
    t: entry.tailRecords.map(serializeRecord),
    mr: entry.malformedRecords.length,
    o: entry.position.resumeOffset,
    gl: entry.position.guardLength,
    gh: entry.position.guardHash,
    cs: entry.position.state,
  };

  if (entry.malformedRecords.length > 0) serialized.mt = entry.malformedRecords;

  if (entry.position.fileId !== undefined) serialized.fi = entry.position.fileId;

  return serialized;
}

/** Top-level fields saved beside the files, such as the sources the files were read from. */
type ScanCacheExtraFields = { readonly [field: string]: Schema.Json };

/** Yields the document in pieces so large caches never become one string; growing intern tables preserve indexes, retaining unused strings until restart. */
export function createScanCacheWriter(): (
  cache: ScanCache,
  extra: ScanCacheExtraFields,
) => Iterable<string> {
  const tables = makeInternTables();

  function* encode(
    entries: readonly (readonly [string, CachedFile])[],
    extra: ScanCacheExtraFields,
  ) {
    yield '{"files":{';

    for (const [index, [path, entry]] of entries.entries()) {
      yield `${index === 0 ? "" : ","}${JSON.stringify(path)}:${JSON.stringify(serializeFile(entry, tables))}`;
    }

    // Encoded after the files, which may have added to the intern tables.
    const tail = JSON.stringify({
      ...extra,
      version: USAGE_SCAN_CACHE_VERSION,
      models: tables.models,
      sessions: tables.sessions,
    });

    yield `},${tail.slice(1)}`;
  }

  // Snapshot now: the encoding runs later, while the file is written.
  return (cache, extra) => encode([...cache], extra);
}

function isRecordArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

export function decodeScanCache(
  document: Schema.Json,
  formats: ReadonlyMap<UsageProviderKind, TranscriptUsageFormat<unknown>>,
): ScanCache {
  const cache: ScanCache = new Map();
  const isValidState = makeStateValidators(formats);

  if (!Predicate.isObjectOrArray(document)) return cache;

  // SAFETY: every field is read as possibly absent and checked below before it is used.
  const root = document as Partial<SerializedCache>;
  const version = root.version;

  if (
    !Predicate.isNumber(version) ||
    version < SPEED_COMPATIBLE_SINCE_VERSION ||
    version > USAGE_SCAN_CACHE_VERSION
  ) {
    return cache;
  }

  if (!isRecordArray(root.models) || !isRecordArray(root.sessions)) return cache;

  if (!Predicate.isObjectOrArray(root.files)) return cache;

  if (!root.models.every((value) => Predicate.isString(value))) return cache;

  if (!root.sessions.every((value) => Predicate.isString(value))) return cache;
  // SAFETY: both arrays were just checked to hold only strings.
  const models = root.models as readonly string[];
  // SAFETY: both arrays were just checked to hold only strings.
  const sessions = root.sessions as readonly string[];

  // Reject entire corrupt entries; partial survivors would appear warm and hide usage until the file changes.
  const decodeRecords = (
    rows: readonly unknown[],
    provider: UsageProviderKind,
  ): UsageRecord[] | null => {
    const records: UsageRecord[] = [];
    const isClaude = provider === "claude";
    const isLegacyGrok = provider === "grok" && version < 17;
    const supportsUnresolvedTier = version >= 7;

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];

      if (!isRecordArray(row) || row.length < 11) return null;

      // SAFETY: each field is checked below before the record is kept; a bad row rejects its file.
      const fields = row as SerializedRecord;
      const timestampMs = fields[0];
      const modelIndex = fields[1];
      const sessionIndex = fields[2];
      const uncached = fields[3];
      const cached = fields[4];
      const cacheCreation = fields[5];
      const output = fields[6];
      const reasoning = fields[7];
      const dedupeKey = fields[8];
      const reportedCostUsd = fields[9];
      const speedIndex = fields[10];
      const rateModelIndex = fields[11];
      const unresolvedServiceTierTurnId = fields[12];
      const cacheCreation1h = fields.length > 13 && fields[13] !== undefined ? fields[13] : 0;
      const modelCalls = fields.length > 14 && fields[14] !== undefined ? fields[14] : 1;

      const speed = Predicate.isNumber(speedIndex) ? SPEEDS[speedIndex] : undefined;

      const model = Predicate.isNumber(modelIndex) ? models[modelIndex] : undefined;
      const rateModel = Predicate.isNumber(rateModelIndex) ? models[rateModelIndex] : undefined;

      if (
        !Predicate.isNumber(timestampMs) ||
        !Number.isFinite(timestampMs) ||
        model === undefined ||
        (unresolvedServiceTierTurnId != null && !Predicate.isString(unresolvedServiceTierTurnId)) ||
        !Predicate.isNumber(cacheCreation1h) ||
        !Number.isFinite(cacheCreation1h) ||
        !Predicate.isNumber(modelCalls) ||
        !Number.isFinite(modelCalls) ||
        modelCalls < 0 ||
        (rateModelIndex != null && rateModel === undefined) ||
        !Predicate.isNumber(uncached) ||
        !Number.isFinite(uncached) ||
        !Predicate.isNumber(cached) ||
        !Number.isFinite(cached) ||
        !Predicate.isNumber(cacheCreation) ||
        !Number.isFinite(cacheCreation) ||
        !Predicate.isNumber(output) ||
        !Number.isFinite(output) ||
        !Predicate.isNumber(reasoning) ||
        !Number.isFinite(reasoning) ||
        speed === undefined
      ) {
        return null;
      }

      // Unchanged and deleted transcripts may only exist in the cache, so the
      // parser cannot remove their previously saved local placeholders.
      if (isClaude && model === CLAUDE_SYNTHETIC_MODEL) continue;

      const calls = Math.trunc(modelCalls);

      const record: Types.Mutable<UsageRecord> = {
        provider,
        timestampMs,
        model,
        sessionId: (Predicate.isNumber(sessionIndex) ? sessions[sessionIndex] : undefined) ?? "",
        totals: {
          uncachedInputTokens: uncached,
          cachedInputTokens: cached,
          cacheCreationTokens: cacheCreation,
          outputTokens: output,
          reasoningTokens: reasoning,
        },
        reportedCostUsd: Predicate.isNumber(reportedCostUsd) ? reportedCostUsd : null,
        speed,
        dedupeKey: !Predicate.isString(dedupeKey)
          ? null
          : // Saved copies of moved transcripts must still match the re-parsed v17 key.
            isLegacyGrok &&
              dedupeKey.endsWith(`:${model}`) &&
              !dedupeKey.endsWith(`:${timestampMs}:${model}`)
            ? `${dedupeKey.slice(0, -model.length)}${timestampMs}:${model}`
            : dedupeKey,
      };

      if (rateModel !== undefined) record.rateModel = rateModel;

      if (cacheCreation1h > 0) record.cacheCreation1hTokens = cacheCreation1h;

      if (calls > 1) record.modelCalls = calls;

      if (supportsUnresolvedTier && unresolvedServiceTierTurnId != null) {
        record.unresolvedServiceTierTurnId = unresolvedServiceTierTurnId;
      }

      records.push(record);
    }

    return records;
  };

  for (const [path, raw] of Object.entries(root.files)) {
    if (!Predicate.isObjectOrArray(raw)) continue;
    // SAFETY: every field is read as possibly absent and checked before it is used.
    const entry = raw as Partial<SerializedFile>;

    if (!Predicate.isNumber(entry.s) || !Predicate.isNumber(entry.m)) continue;

    if (entry.p === undefined) continue;
    const format = formats.get(entry.p);

    if (format === undefined) continue;

    if (!isRecordArray(entry.r) || !isRecordArray(entry.t)) continue;
    const malformedCount = entry.mr === undefined ? 0 : entry.mr;

    if (!Number.isSafeInteger(malformedCount) || malformedCount < 0) continue;
    const malformedRecords = entry.mt ?? (malformedCount === 0 ? [] : undefined);

    if (
      malformedRecords !== undefined &&
      (!Array.isArray(malformedRecords) ||
        malformedRecords.length !== malformedCount ||
        !malformedRecords.every(Number.isFinite))
    )
      continue;
    // A count saved without dates cannot be limited to a window, so the file re-parses whole.
    const undated = malformedRecords === undefined;

    // Position fields feed byte offsets and a Buffer allocation in the reader,
    // so anything outside their real ranges must reject the entry: a bogus
    // guard length would otherwise fail every parse of the file, silently
    // dropping its usage instead of costing the documented cold re-parse.
    if (
      !Predicate.isNumber(entry.o) ||
      !Number.isSafeInteger(entry.o) ||
      entry.o < 0 ||
      !Predicate.isNumber(entry.gl) ||
      !Number.isSafeInteger(entry.gl) ||
      entry.gl < 0 ||
      entry.gl > GUARD_LENGTH ||
      entry.gl > entry.o ||
      !Predicate.isNumber(entry.gh) ||
      !Number.isFinite(entry.gh)
    ) {
      continue;
    }

    // Keep history for deleted rollouts, but re-parse incompatible reducer state:
    // v13 1h cache writes, v14 Codex ledgers, v15 rewound Codex counters,
    // v17 time-keyed Grok turns, v18 Grok modelCalls for per-call context tiers.
    const legacy =
      (entry.p === "claude" && version < 13) ||
      (entry.p === "grok" && version < 18) ||
      (format.state !== undefined &&
        (version < 6 ||
          (entry.p === "codex" && (version < 14 || (version < 15 && malformedCount > 0)))));

    // A corrupt state disqualifies the entry: resuming with it would attach
    // appended usage to the wrong model or replay fork-copied history.
    if (!legacy && !isValidState.get(entry.p)?.(entry.cs)) continue;
    // Before v16 a Codex baseline can lack the time of its latest move, or carry an older one,
    // and that time keeps a re-emitted older snapshot from billing twice. A grown file re-parses
    // whole instead of resuming.
    const resumable = !legacy && !undated && !(entry.p === "codex" && version < 16);

    const provider = entry.p;
    const records = decodeRecords(entry.r, provider);
    const tailRecords = decodeRecords(entry.t, provider);

    if (records === null || tailRecords === null) continue;

    const resumedPosition = {
      resumeOffset: entry.o,
      guardLength: entry.gl,
      guardHash: entry.gh,
      state: entry.cs,
    };

    cache.set(path, {
      size: legacy || undated ? -1 : entry.s,
      mtimeMs: entry.m,
      provider,
      records,
      tailRecords,
      malformedRecords: malformedRecords ?? [],
      position: resumable
        ? Predicate.isString(entry.fi)
          ? { fileId: entry.fi, ...resumedPosition }
          : resumedPosition
        : { resumeOffset: 0, guardLength: 0, guardHash: 0, state: null },
    });
  }

  return cache;
}

function makeStateValidators(
  formats: ReadonlyMap<UsageProviderKind, TranscriptUsageFormat<unknown>>,
): ReadonlyMap<UsageProviderKind, (value: unknown) => boolean> {
  return new Map(
    [...formats].map(([provider, format]) => {
      const isState = format.state === undefined ? undefined : Schema.is(format.state.schema);

      return [
        provider,
        (value: unknown) => value === null || (isState !== undefined && isState(value)),
      ] as const;
    }),
  );
}

/** Pass only newline-terminated records: an unterminated tail can still change, so the aggregator merges it per scan. */
export function dedupeWithinFile(records: readonly UsageRecord[]): readonly UsageRecord[] {
  const kept: UsageRecord[] = [];
  const firstIndex = new Map<string, number>();

  for (const record of records) {
    if (record.dedupeKey !== null) {
      const index = firstIndex.get(record.dedupeKey);

      if (index !== undefined) {
        kept[index] = mergeUsageCopies(kept[index]!, record);
        continue;
      }

      firstIndex.set(record.dedupeKey, kept.length);
    }

    kept.push(record);
  }

  return kept;
}
