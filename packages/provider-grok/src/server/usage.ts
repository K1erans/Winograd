import type { UsageTokenTotals } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import {
  tokenCount,
  totalTokens,
  type ProviderUsageReader,
  type TranscriptUsageFormat,
  type UsageRecord,
} from "@t3tools/provider-core/server/usage";

import type { GrokSettings } from "../settings.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { Predicate } from "effect";

export const GROK_COST_USD_TICKS_PER_DOLLAR = 10_000_000_000;

function grokCostTicksToUsd(ticks: number | null): number | null {
  if (ticks === null || !Number.isFinite(ticks) || ticks < 0) return null;

  return ticks / GROK_COST_USD_TICKS_PER_DOLLAR;
}

interface GrokUsageTotals {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedReadTokens: number;
  readonly cacheCreationTokens: number;
  readonly reasoningTokens: number;
  readonly modelCalls: number;
  readonly costUsdTicks: number | null;
}

const GrokUsageTotalsSchema = Schema.Struct({
  inputTokens: Schema.optional(Schema.Unknown),
  outputTokens: Schema.optional(Schema.Unknown),
  cachedReadTokens: Schema.optional(Schema.Unknown),
  cacheCreationTokens: Schema.optional(Schema.Unknown),
  reasoningTokens: Schema.optional(Schema.Unknown),
  modelCalls: Schema.optional(Schema.Unknown),
  costUsdTicks: Schema.optional(Schema.Unknown),
});

type RawGrokUsageTotals = typeof GrokUsageTotalsSchema.Type;

const GrokUsageMetaSchema = Schema.Struct({
  agentTimestampMs: Schema.optional(Schema.Unknown),
});

const GrokUsageRecordSchema = Schema.Struct({
  timestamp: Schema.optional(Schema.Unknown),
  params: Schema.Struct({
    sessionId: Schema.optional(Schema.Unknown),
    _meta: Schema.optional(Schema.Unknown),
    update: Schema.Struct({
      sessionUpdate: Schema.Literal("turn_completed"),
      prompt_id: Schema.optional(Schema.Unknown),
      usage: Schema.Struct({
        inputTokens: Schema.optional(Schema.Unknown),
        outputTokens: Schema.optional(Schema.Unknown),
        cachedReadTokens: Schema.optional(Schema.Unknown),
        cacheCreationTokens: Schema.optional(Schema.Unknown),
        reasoningTokens: Schema.optional(Schema.Unknown),
        modelCalls: Schema.optional(Schema.Unknown),
        costUsdTicks: Schema.optional(Schema.Unknown),
        modelUsage: Schema.optional(Schema.Unknown),
      }),
    }),
  }),
});

type RawGrokUsageRecord = typeof GrokUsageRecordSchema.Type;

const decodeGrokUsageLine = Schema.decodeUnknownOption(
  Schema.fromJsonString(GrokUsageRecordSchema),
);

const decodeGrokUsageRecord = Schema.decodeUnknownOption(GrokUsageRecordSchema);
const decodeGrokUsageMeta = Schema.decodeUnknownOption(GrokUsageMetaSchema);
const decodeGrokUsageTotals = Schema.decodeUnknownOption(GrokUsageTotalsSchema);

const decodeGrokModelUsage = Schema.decodeUnknownOption(
  Schema.Record(Schema.String, Schema.Unknown),
);

function readGrokUsageTotals(record: RawGrokUsageTotals): GrokUsageTotals {
  return {
    inputTokens: tokenCount(record.inputTokens),
    outputTokens: tokenCount(record.outputTokens),
    cachedReadTokens: tokenCount(record.cachedReadTokens),
    cacheCreationTokens: tokenCount(record.cacheCreationTokens),
    reasoningTokens: tokenCount(record.reasoningTokens),
    modelCalls: tokenCount(record.modelCalls),
    costUsdTicks:
      Predicate.isNumber(record.costUsdTicks) && Number.isFinite(record.costUsdTicks)
        ? record.costUsdTicks
        : null,
  };
}

function grokTotalsToUsage(totals: GrokUsageTotals): UsageTokenTotals {
  const cachedInputTokens = totals.cachedReadTokens;
  const cacheCreationTokens = totals.cacheCreationTokens;

  // Grok reports `inputTokens` inclusive of the cached portion, matching Codex.
  const uncachedInputTokens = Math.max(
    0,
    totals.inputTokens - cachedInputTokens - cacheCreationTokens,
  );

  const outputTokens = totals.outputTokens;

  return {
    uncachedInputTokens,
    cachedInputTokens,
    cacheCreationTokens,
    outputTokens,
    reasoningTokens: Math.min(outputTokens, totals.reasoningTokens),
  };
}

export function parseGrokLine(line: string): readonly UsageRecord[] {
  const parsed = decodeGrokUsageLine(line);

  return Option.isSome(parsed) ? parseGrokRecord(parsed.value) : [];
}

function parseGrokRecord(record: RawGrokUsageRecord): readonly UsageRecord[] {
  const paramsRecord = record.params;
  const updateRecord = paramsRecord.update;
  const usageRecord = updateRecord.usage;

  const sessionId = Predicate.isString(paramsRecord.sessionId) ? paramsRecord.sessionId : "";
  // T3's prompt ids restart with each Grok process, so a resumed session reuses them.
  const promptId = Predicate.isString(updateRecord.prompt_id) ? updateRecord.prompt_id : null;

  const decodedMeta = decodeGrokUsageMeta(paramsRecord._meta);
  let timestampMs: number | null = null;

  if (Option.isSome(decodedMeta)) {
    const agentTimestampMs = decodedMeta.value.agentTimestampMs;

    if (Predicate.isNumber(agentTimestampMs) && Number.isFinite(agentTimestampMs)) {
      timestampMs = agentTimestampMs;
    }
  }

  if (timestampMs === null) {
    const timestamp = record.timestamp;

    if (Predicate.isNumber(timestamp) && Number.isFinite(timestamp)) {
      timestampMs = timestamp > 1e12 ? timestamp : timestamp * 1000;
    }
  }

  if (timestampMs === null) return [];

  const topLevel = readGrokUsageTotals(usageRecord);
  const decodedModelUsage = decodeGrokModelUsage(usageRecord.modelUsage);
  const modelEntries: Array<{ model: string; totals: GrokUsageTotals }> = [];

  if (Option.isSome(decodedModelUsage)) {
    for (const [model, raw] of Object.entries(decodedModelUsage.value)) {
      if (model.length === 0) continue;
      const decodedTotals = decodeGrokUsageTotals(raw);

      if (Option.isNone(decodedTotals)) continue;
      modelEntries.push({ model, totals: readGrokUsageTotals(decodedTotals.value) });
    }
  }

  if (modelEntries.length === 0) {
    const totals = grokTotalsToUsage(topLevel);

    if (totalTokens(totals) === 0) return [];

    // No prompt id means we cannot tell two same-second updates apart.
    const dedupeKey = promptId === null ? null : `${sessionId}:${promptId}:${timestampMs}:grok`;
    const reportedCostUsd = grokCostTicksToUsd(topLevel.costUsdTicks);

    return [
      topLevel.modelCalls > 1
        ? {
            provider: "grok",
            timestampMs,
            model: "grok",
            sessionId,
            totals,
            reportedCostUsd,
            speed: "standard",
            modelCalls: topLevel.modelCalls,
            dedupeKey,
          }
        : {
            provider: "grok",
            timestampMs,
            model: "grok",
            sessionId,
            totals,
            reportedCostUsd,
            speed: "standard",
            dedupeKey,
          },
    ];
  }

  const topLevelCostUsd = grokCostTicksToUsd(topLevel.costUsdTicks);
  let usedTickedCostUsd = 0;
  let untickedTokenDenominator = 0;

  for (const entry of modelEntries) {
    const tokens = totalTokens(grokTotalsToUsage(entry.totals));

    if (tokens === 0) continue;

    if (entry.totals.costUsdTicks !== null) {
      usedTickedCostUsd += grokCostTicksToUsd(entry.totals.costUsdTicks) ?? 0;
    } else {
      untickedTokenDenominator += tokens;
    }
  }

  const remainingCostUsd =
    topLevelCostUsd === null ? null : Math.max(0, topLevelCostUsd - usedTickedCostUsd);

  const results: UsageRecord[] = [];

  for (const entry of modelEntries) {
    const totals = grokTotalsToUsage(entry.totals);

    if (totalTokens(totals) === 0) continue;

    let reportedCostUsd = grokCostTicksToUsd(entry.totals.costUsdTicks);

    if (reportedCostUsd === null && remainingCostUsd !== null && untickedTokenDenominator > 0) {
      reportedCostUsd = remainingCostUsd * (totalTokens(totals) / untickedTokenDenominator);
    }

    const calls =
      entry.totals.modelCalls > 0
        ? entry.totals.modelCalls
        : modelEntries.length === 1
          ? topLevel.modelCalls
          : 1;

    results.push(
      calls > 1
        ? {
            provider: "grok",
            timestampMs,
            model: entry.model,
            sessionId,
            totals,
            reportedCostUsd,
            speed: "standard",
            modelCalls: calls,
            dedupeKey:
              promptId === null ? null : `${sessionId}:${promptId}:${timestampMs}:${entry.model}`,
          }
        : {
            provider: "grok",
            timestampMs,
            model: entry.model,
            sessionId,
            totals,
            reportedCostUsd,
            speed: "standard",
            dedupeKey:
              promptId === null ? null : `${sessionId}:${promptId}:${timestampMs}:${entry.model}`,
          },
    );
  }

  return results;
}

export const grokUsageFormat: TranscriptUsageFormat<void> = {
  selectFields: {
    timestamp: true,
    params: {
      sessionId: true,
      _meta: { agentTimestampMs: true },
      update: { sessionUpdate: true, prompt_id: true, usage: true },
    },
  },
  usageMarkers: ['"turn_completed"'],
  parseLine: (line) => parseGrokLine(line),
  parseProjected: (projected) => {
    const parsed = decodeGrokUsageRecord(projected);

    return Option.isSome(parsed) ? parseGrokRecord(parsed.value) : [];
  },
};

export const grokUsageReader: ProviderUsageReader<GrokSettings, Path.Path> = {
  kind: "transcripts",
  provider: "grok",
  format: grokUsageFormat,
  directories: Effect.fn("grokUsageReader.directories")(function* ({ environment }) {
    const path = yield* Path.Path;
    const homeDirectory = yield* HostProcess.HomeDirectory;

    const home = expandHomePath(
      environment.GROK_HOME?.trim() || path.join(homeDirectory, ".grok"),
      homeDirectory,
    );

    // Only updates.jsonl carries usage; skip large chat_history and events logs.
    return [{ dir: path.resolve(home, "sessions"), fileName: "updates.jsonl" }];
  }),
};
