import type { ClaudeSettings } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import {
  parseTimestampMs,
  tokenCount,
  type ProviderUsageReader,
  type TranscriptUsageFormat,
  type UsageRecord,
} from "@t3tools/provider-core/server/usage";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { Predicate, type Types } from "effect";

// Claude Code uses this model for local placeholders that never reached the API.
export const CLAUDE_SYNTHETIC_MODEL = "<synthetic>";

/**
 * Claude Code repeats a message's `dedupeKey` for each assistant content block.
 * Subagent blocks can progress from stream-start to final usage, so callers
 * must count each key once using the maximum of each token channel.
 */
export function parseClaudeLine(line: string): readonly UsageRecord[] {
  let parsed: unknown;

  try {
    parsed = JSON.parse(line);
  } catch {
    return [];
  }

  return parseClaudeRecord(parsed);
}

// Transcript lines are untrusted JSON: every field stays `unknown` until it is read and checked.
interface ClaudeTranscriptLine {
  readonly type?: unknown;
  readonly message?: unknown;
  readonly timestamp?: unknown;
  readonly requestId?: unknown;
  readonly sessionId?: unknown;
  readonly costUSD?: unknown;
}

interface ClaudeTranscriptMessage {
  readonly id?: unknown;
  readonly model?: unknown;
  readonly usage?: unknown;
}

/** Top-level `usage` and each `iterations` entry share these counters. */
interface ClaudeTranscriptUsage {
  readonly type?: unknown;
  readonly model?: unknown;
  readonly input_tokens?: unknown;
  readonly cache_read_input_tokens?: unknown;
  readonly cache_creation_input_tokens?: unknown;
  readonly output_tokens?: unknown;
  readonly cache_creation?: unknown;
  readonly speed?: unknown;
  readonly iterations?: unknown;
}

interface ClaudeCacheCreationSplit {
  readonly ephemeral_1h_input_tokens?: unknown;
}

function isClaudeTranscriptLine<Value>(value: Value): value is Value & ClaudeTranscriptLine {
  return Predicate.isObjectOrArray(value);
}

function isClaudeTranscriptMessage(value: unknown): value is ClaudeTranscriptMessage {
  return Predicate.isObjectOrArray(value);
}

function isClaudeTranscriptUsage(value: unknown): value is ClaudeTranscriptUsage {
  return Predicate.isObjectOrArray(value);
}

function isClaudeCacheCreationSplit(value: unknown): value is ClaudeCacheCreationSplit {
  return Predicate.isObjectOrArray(value);
}

function cacheCreation1hTokens(usage: ClaudeTranscriptUsage): number | undefined {
  const split = usage.cache_creation;

  if (!isClaudeCacheCreationSplit(split)) return undefined;
  const tokens = tokenCount(split.ephemeral_1h_input_tokens);

  return tokens > 0 ? tokens : undefined;
}

function parseClaudeRecord<Parsed>(parsed: Parsed): readonly UsageRecord[] {
  if (!isClaudeTranscriptLine(parsed)) return [];

  const record: ClaudeTranscriptLine = parsed;

  if (record.type !== "assistant") return [];

  const message = record.message;

  if (!isClaudeTranscriptMessage(message)) return [];

  const usage = message.usage;

  if (!isClaudeTranscriptUsage(usage)) return [];

  const timestampMs = parseTimestampMs(record.timestamp);

  if (timestampMs === null) return [];

  const model = Predicate.isString(message.model) ? message.model : "";

  if (model.length === 0 || model === CLAUDE_SYNTHETIC_MODEL) return [];

  const messageId = Predicate.isString(message.id) ? message.id : null;
  const requestId = Predicate.isString(record.requestId) ? record.requestId : null;

  const dedupeKey =
    messageId === null && requestId === null ? null : `${messageId ?? ""}:${requestId ?? ""}`;

  const cost = record.costUSD;

  const executor: Types.Mutable<UsageRecord> = {
    provider: "claude",
    timestampMs,
    model,
    sessionId: Predicate.isString(record.sessionId) ? record.sessionId : "",
    totals: {
      uncachedInputTokens: tokenCount(usage.input_tokens),
      cachedInputTokens: tokenCount(usage.cache_read_input_tokens),
      cacheCreationTokens: tokenCount(usage.cache_creation_input_tokens),
      outputTokens: tokenCount(usage.output_tokens),
      // Anthropic folds thinking tokens into output and does not break them out.
      reasoningTokens: 0,
    },
    reportedCostUsd: Predicate.isNumber(cost) && Number.isFinite(cost) ? cost : null,
    speed: usage.speed === "fast" ? "fast" : "standard",
    dedupeKey,
  };

  const executorCacheCreation1h = cacheCreation1hTokens(usage);

  if (executorCacheCreation1h !== undefined) {
    executor.cacheCreation1hTokens = executorCacheCreation1h;
  }

  // Top-level `usage` is the executor's alone. Advisor calls run on another model at its own rates
  // and appear only in `iterations`, so each one is its own record under that model.
  const records: UsageRecord[] = [executor];

  const iterations: readonly unknown[] = Array.isArray(usage.iterations) ? usage.iterations : [];

  for (const [index, advisor] of iterations.entries()) {
    if (!isClaudeTranscriptUsage(advisor)) continue;

    if (advisor.type !== "advisor_message") continue;

    const advisorModel = Predicate.isString(advisor.model) ? advisor.model : "";

    if (advisorModel.length === 0 || advisorModel === CLAUDE_SYNTHETIC_MODEL) continue;

    const advisorRecord: Types.Mutable<UsageRecord> = {
      provider: "claude",
      timestampMs,
      model: advisorModel,
      sessionId: executor.sessionId,
      totals: {
        uncachedInputTokens: tokenCount(advisor.input_tokens),
        cachedInputTokens: tokenCount(advisor.cache_read_input_tokens),
        cacheCreationTokens: tokenCount(advisor.cache_creation_input_tokens),
        outputTokens: tokenCount(advisor.output_tokens),
        reasoningTokens: 0,
      },
      reportedCostUsd: null,
      speed: executor.speed,
      dedupeKey: dedupeKey === null ? null : `${dedupeKey}:advisor:${index}`,
    };

    const advisorCacheCreation1h = cacheCreation1hTokens(advisor);

    if (advisorCacheCreation1h !== undefined) {
      advisorRecord.cacheCreation1hTokens = advisorCacheCreation1h;
    }

    records.push(advisorRecord);
  }

  return records;
}

export const claudeUsageFormat: TranscriptUsageFormat<void> = {
  selectFields: {
    type: true,
    timestamp: true,
    requestId: true,
    sessionId: true,
    costUSD: true,
    message: { id: true, model: true, usage: true },
  },
  usageMarkers: ['"usage"'],
  parseLine: (line) => parseClaudeLine(line),
  parseProjected: (projected) => parseClaudeRecord(projected),
};

export const claudeUsageReader: ProviderUsageReader<ClaudeSettings, Path.Path> = {
  kind: "transcripts",
  provider: "claude",
  format: claudeUsageFormat,
  directories: Effect.fn("claudeUsageReader.directories")(function* ({ config, environment }) {
    if (config === undefined) return [];
    const path = yield* Path.Path;
    const homeDirectory = yield* HostProcess.HomeDirectory;
    const configured = config.homePath.trim();

    const home = configured
      ? expandHomePath(configured, homeDirectory)
      : environment.CLAUDE_CONFIG_DIR?.trim() || path.join(homeDirectory, ".claude");

    return [{ dir: path.resolve(home, "projects") }];
  }),
};
