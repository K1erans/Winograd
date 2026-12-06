import type { SDKResultMessage } from "@anthropic-ai/claude-agent-sdk";
import type { RuntimeTurnState, TurnTokenUsage } from "@t3tools/contracts";
import { Predicate, type Types } from "effect";

/** One segment's `usage` as the SDK reports it; counters are re-validated before use. */
export interface ClaudeSegmentUsage {
  readonly input_tokens?: number | null | undefined;
  readonly cache_read_input_tokens?: number | null | undefined;
  readonly cache_creation_input_tokens?: number | null | undefined;
  readonly output_tokens?: number | null | undefined;
  readonly output_tokens_details?:
    | { readonly thinking_tokens?: number | null | undefined }
    | null
    | undefined;
}

/** The SDK's per-model `modelUsage` ledger. */
export interface ClaudeModelUsage {
  readonly [model: string]: ClaudeModelUsageEntry | null | undefined;
}

interface ClaudeModelUsageEntry {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cacheReadInputTokens?: number;
  readonly cacheCreationInputTokens?: number;
  readonly contextWindow?: number;
}

type ClaudeUsageCount = number | null | undefined;

function finiteNonNegativeInteger(value: ClaudeUsageCount): number | undefined {
  return Predicate.isNumber(value) && Number.isFinite(value) && value >= 0
    ? Math.round(value)
    : undefined;
}

const BILLED_USAGE_FIELDS = [
  "input_tokens",
  "cache_read_input_tokens",
  "cache_creation_input_tokens",
  "output_tokens",
] as const;

function addKnownCount(
  finalCount: ClaudeUsageCount,
  earlierCounts: ReadonlyArray<ClaudeUsageCount>,
): ClaudeUsageCount {
  const counts = [finalCount, ...earlierCounts].flatMap((count) => {
    const known = finiteNonNegativeInteger(count);

    return known === undefined ? [] : [known];
  });

  return counts.length === 0 ? finalCount : counts.reduce((sum, count) => sum + count, 0);
}

// Steering aborts the current segment; each SDK result reports only that segment's usage.
function withEarlierSegmentUsage(
  usage: ClaudeSegmentUsage,
  earlierSegmentUsage: ReadonlyArray<ClaudeSegmentUsage | null | undefined>,
): ClaudeSegmentUsage {
  if (earlierSegmentUsage.length === 0) return usage;
  const segments = earlierSegmentUsage.map((segment) => segment ?? {});

  const total = (field: (typeof BILLED_USAGE_FIELDS)[number]) =>
    addKnownCount(
      usage[field],
      segments.map((segment) => segment[field]),
    );

  const outputDetails = usage.output_tokens_details;

  return {
    ...usage,
    input_tokens: total("input_tokens"),
    cache_read_input_tokens: total("cache_read_input_tokens"),
    cache_creation_input_tokens: total("cache_creation_input_tokens"),
    output_tokens: total("output_tokens"),
    output_tokens_details: {
      ...outputDetails,
      thinking_tokens: addKnownCount(
        outputDetails?.thinking_tokens,
        segments.map((segment) => segment.output_tokens_details?.thinking_tokens),
      ),
    },
  };
}

/** Per-model totals from the SDK's `modelUsage`, which grows for the life of one CLI process. */
export type ClaudeModelLedger = ReadonlyMap<
  string,
  { readonly input: number; readonly output: number }
>;

export interface ClaudeLedgerUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
}

/** Unknown when absent or empty: a process that did model work never reports an empty ledger. */
export function claudeModelLedger(
  modelUsage: ClaudeModelUsage | undefined,
): ClaudeModelLedger | undefined {
  if (Predicate.isNullish(modelUsage)) return undefined;

  if (Object.keys(modelUsage).length === 0) return undefined;
  const ledger = new Map<string, { readonly input: number; readonly output: number }>();

  for (const [model, entry] of Object.entries(modelUsage)) {
    const fields = entry ?? {};
    const input = finiteNonNegativeInteger(fields.inputTokens);
    const output = finiteNonNegativeInteger(fields.outputTokens);

    if (input === undefined || output === undefined) return undefined;
    const cacheRead = finiteNonNegativeInteger(fields.cacheReadInputTokens) ?? 0;
    const cacheWrite = finiteNonNegativeInteger(fields.cacheCreationInputTokens) ?? 0;
    ledger.set(model, { input: input + cacheRead + cacheWrite, output });
  }

  return ledger;
}

/** The window each model in the SDK's `modelUsage` is measured against, as Claude Code resolved it. */
export function claudeReportedContextWindows(
  modelUsage: ClaudeModelUsage | undefined,
): ReadonlyMap<string, number> {
  const windows = new Map<string, number>();

  if (Predicate.isNullish(modelUsage)) return windows;

  for (const [model, entry] of Object.entries(modelUsage)) {
    const window = finiteNonNegativeInteger(entry?.contextWindow);

    if (window !== undefined && window > 0) windows.set(model, window);
  }

  return windows;
}

const CLAUDE_1M_SUFFIX = /\[1m\]$/i;

/**
 * The window Claude Code reported for `apiModelId`. Claude Code drops the `[1m]` suffix from a
 * Claude model id before sending it, so `anthropic/claude-opus-5-5[1m]` reports usage under
 * `anthropic/claude-opus-5-5`, while other ids keep the suffix.
 */
export function claudeReportedContextWindow(
  windows: ReadonlyMap<string, number>,
  apiModelId: string,
): number | undefined {
  const exact = windows.get(apiModelId);

  if (exact !== undefined || !CLAUDE_1M_SUFFIX.test(apiModelId)) return exact;

  return windows.get(apiModelId.replace(CLAUDE_1M_SUFFIX, ""));
}

/** Ledger growth since `previous`. Unknown without a baseline or when a counter goes backwards. */
export function claudeLedgerDelta(
  previous: ClaudeModelLedger | undefined,
  current: ClaudeModelLedger | undefined,
): ClaudeLedgerUsage | undefined {
  if (previous === undefined || current === undefined) return undefined;
  let inputTokens = 0;
  let outputTokens = 0;

  for (const [model, before] of previous) {
    const after = current.get(model);

    if (after === undefined || after.input < before.input || after.output < before.output) {
      return undefined;
    }
  }

  for (const [model, after] of current) {
    const before = previous.get(model);
    inputTokens += after.input - (before?.input ?? 0);
    outputTokens += after.output - (before?.output ?? 0);
  }

  return { inputTokens, outputTokens };
}

export function addClaudeLedgerUsage(
  left: ClaudeLedgerUsage | undefined,
  right: ClaudeLedgerUsage | undefined,
): ClaudeLedgerUsage | undefined {
  return left === undefined || right === undefined
    ? undefined
    : {
        inputTokens: left.inputTokens + right.inputTokens,
        outputTokens: left.outputTokens + right.outputTokens,
      };
}

export interface ClaudeTurnObservations {
  // Models on the turn's root assistant messages.
  readonly rootModels?: ReadonlySet<string>;
  // Ledger growth across every result this turn consumed, including steered segments.
  readonly ledger?: ClaudeLedgerUsage | undefined;
}

export function normalizeClaudeTurnTokenUsage(
  result:
    | {
        readonly subtype: SDKResultMessage["subtype"];
        readonly usage?: ClaudeSegmentUsage | null | undefined;
        readonly local_command?: string | null | undefined;
      }
    | undefined,
  hasSubagents: boolean,
  terminalStatus: RuntimeTurnState,
  earlierSegmentUsage: ReadonlyArray<ClaudeSegmentUsage | null | undefined> = [],
  observed: ClaudeTurnObservations = {},
): TurnTokenUsage {
  const observedFields: Types.Mutable<Pick<TurnTokenUsage, "models" | "localCommand">> = {};

  if (observed.rootModels !== undefined && observed.rootModels.size > 0) {
    observedFields.models = [...observed.rootModels];
  }

  if (Predicate.isString(result?.local_command) && result.local_command.length > 0) {
    observedFields.localCommand = true;
  }

  const finalUsage = result?.usage ?? undefined;
  const usage = withEarlierSegmentUsage(finalUsage ?? {}, earlierSegmentUsage);
  const uncachedInputTokens = finiteNonNegativeInteger(usage.input_tokens);
  const cachedInputTokens = finiteNonNegativeInteger(usage.cache_read_input_tokens);
  const cacheCreationTokens = finiteNonNegativeInteger(usage.cache_creation_input_tokens);
  const rawOutputTokens = finiteNonNegativeInteger(usage.output_tokens);
  const outputDetails = usage.output_tokens_details;
  const thinkingTokens = finiteNonNegativeInteger(outputDetails?.thinking_tokens);
  const cachedInputContribution = usage.cache_read_input_tokens == null ? 0 : cachedInputTokens;

  const cacheCreationContribution =
    usage.cache_creation_input_tokens == null ? 0 : cacheCreationTokens;

  const inputTokens =
    uncachedInputTokens !== undefined &&
    cachedInputContribution !== undefined &&
    cacheCreationContribution !== undefined
      ? uncachedInputTokens + cachedInputContribution + cacheCreationContribution
      : undefined;

  const hasKnownUsage =
    uncachedInputTokens !== undefined ||
    cachedInputTokens !== undefined ||
    cacheCreationTokens !== undefined ||
    rawOutputTokens !== undefined;

  const hasPositiveUsage =
    (uncachedInputTokens ?? 0) +
      (cachedInputTokens ?? 0) +
      (cacheCreationTokens ?? 0) +
      (rawOutputTokens ?? 0) >
    0;

  if (!hasKnownUsage || (result?.subtype !== "success" && !hasPositiveUsage)) {
    return {
      usageStatus: "unavailable",
      usageScope: "main_agent",
      hasSubagents,
      ...observedFields,
    };
  }

  // The result omits subagent and compaction work that the process-wide ledger records.
  const otherUsage =
    observed.ledger !== undefined &&
    inputTokens !== undefined &&
    rawOutputTokens !== undefined &&
    observed.ledger.inputTokens >= inputTokens &&
    observed.ledger.outputTokens >= rawOutputTokens
      ? {
          inputTokens: observed.ledger.inputTokens - inputTokens,
          outputTokens: observed.ledger.outputTokens - rawOutputTokens,
        }
      : undefined;

  const commonUsage: Types.Mutable<
    Omit<TurnTokenUsage, "usageStatus" | "inputTokens" | "outputTokens">
  > = { ...observedFields, usageScope: "main_agent", hasSubagents };

  if (otherUsage !== undefined) commonUsage.otherUsage = otherUsage;

  if (cachedInputTokens !== undefined) commonUsage.cachedInputTokens = cachedInputTokens;

  if (cacheCreationTokens !== undefined) commonUsage.cacheCreationTokens = cacheCreationTokens;

  if (thinkingTokens !== undefined && rawOutputTokens !== undefined) {
    commonUsage.reasoningTokens = Math.min(rawOutputTokens, thinkingTokens);
  }

  if (
    terminalStatus === "completed" &&
    result?.subtype === "success" &&
    finiteNonNegativeInteger(finalUsage?.input_tokens) !== undefined &&
    finiteNonNegativeInteger(finalUsage?.output_tokens) !== undefined &&
    inputTokens !== undefined &&
    rawOutputTokens !== undefined &&
    BILLED_USAGE_FIELDS.every(
      (field) =>
        finalUsage?.[field] == null || finiteNonNegativeInteger(finalUsage[field]) !== undefined,
    )
  ) {
    return {
      ...commonUsage,
      usageStatus: "complete",
      inputTokens,
      outputTokens: rawOutputTokens,
    };
  }

  const partialUsage: Types.Mutable<
    Extract<TurnTokenUsage, { readonly usageStatus: "partial" | "unavailable" }>
  > = { ...commonUsage, usageStatus: "partial" };

  if (inputTokens !== undefined) partialUsage.inputTokens = inputTokens;

  if (rawOutputTokens !== undefined) partialUsage.outputTokens = rawOutputTokens;

  return partialUsage;
}
