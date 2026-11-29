import type { SDKControlGetUsageResponse, SDKRateLimitInfo } from "@anthropic-ai/claude-agent-sdk";
import type {
  ProviderUsageLimitsUpdate,
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts";
import type * as Types from "effect/Types";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";

const SESSION_MINS = 5 * 60;
const WEEK_MINS = 7 * 24 * 60;

const WINDOW_IDS = ["five_hour", "seven_day"] as const;

type WindowId = (typeof WINDOW_IDS)[number];

const WINDOWS = {
  five_hour: { kind: "session", label: "Session", windowDurationMins: SESSION_MINS },
  seven_day: { kind: "weekly", label: "Weekly", windowDurationMins: WEEK_MINS },
} as const satisfies Readonly<
  Record<WindowId, Pick<ServerProviderUsageWindow, "kind" | "label" | "windowDurationMins">>
>;

function isWindowId(type: string): type is WindowId {
  return type in WINDOWS;
}

/** Reuse probed display names for streamed bucket types so mid-turn updates target the same row. */
const OVERAGE_INCLUDED_EVENT_TYPE = "seven_day_overage_included";

// The SDK does not yet type the spend budget returned by `get_usage`.
const SpendMoney = Schema.Struct({
  amount_minor: Schema.Natural,
  currency: Schema.NonEmptyString,
  exponent: Schema.Natural,
});

const decodeSpendBudget = Schema.decodeUnknownOption(
  Schema.Struct({ enabled: Schema.Boolean, used: SpendMoney, limit: SpendMoney }),
);

export interface ClaudeScopedLimitNames {
  readonly overageIncluded: string | undefined;
}

export const createClaudeScopedLimitNames = Ref.make<ClaudeScopedLimitNames>({
  overageIncluded: undefined,
});

const SCOPED_WINDOW_PREFIX = "seven_day_";
const scopeToken = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, "_");

function scopedWindowId(displayName: string): string {
  return `${SCOPED_WINDOW_PREFIX}${scopeToken(displayName)}`;
}

/** A model-scoped weekly allowance blocks only its own model; an unknown model is not blocked. */
export function windowLimitsModel(
  window: Pick<ServerProviderUsageWindow, "id">,
  model: string | null,
): boolean {
  if (!window.id.startsWith(SCOPED_WINDOW_PREFIX)) return true;

  return model !== null && scopeToken(model).includes(window.id.slice(SCOPED_WINDOW_PREFIX.length));
}

function scopedWindow(
  displayName: string,
  usedPercent: number,
  resetsAt: string | undefined,
): ServerProviderUsageWindow {
  const window: Types.Mutable<ServerProviderUsageWindow> = {
    id: scopedWindowId(displayName),
    kind: "weekly",
    label: `Weekly · ${displayName}`,
    windowDurationMins: WEEK_MINS,
    usedPercent: clampPercent(usedPercent),
  };

  if (resetsAt) window.resetsAt = resetsAt;

  return window;
}

function percentFromAmounts(used: number | null | undefined, limit: number | null | undefined) {
  if (
    !Predicate.isNumber(used) ||
    !Predicate.isNumber(limit) ||
    !Number.isFinite(used) ||
    !Number.isFinite(limit) ||
    used < 0 ||
    limit <= 0
  ) {
    return undefined;
  }

  const percent = (used / limit) * 100;

  return Number.isFinite(percent) ? clampPercent(percent) : undefined;
}

function readSpendPercent(rateLimits: NonNullable<SDKControlGetUsageResponse["rate_limits"]>) {
  const spend = Option.getOrUndefined(
    decodeSpendBudget("spend" in rateLimits ? rateLimits.spend : undefined),
  );

  // Minor-unit ratios require matching currency and scale; spend.percent is rounded.
  if (
    spend?.enabled &&
    spend.used.currency.trim().length > 0 &&
    spend.used.currency.trim() === spend.limit.currency.trim() &&
    spend.used.exponent === spend.limit.exponent
  ) {
    const percent = percentFromAmounts(spend.used.amount_minor, spend.limit.amount_minor);

    if (percent !== undefined) return percent;
  }

  const extra = rateLimits.extra_usage;

  if (extra?.is_enabled !== true) return undefined;
  const percent = percentFromAmounts(extra.used_credits, extra.monthly_limit) ?? extra.utilization;

  return Predicate.isNumber(percent) && Number.isFinite(percent) && percent >= 0
    ? clampPercent(percent)
    : undefined;
}

/**
 * `model_scoped` shipped in the CLI after the SDK typings we pin, so it is
 * read structurally until the `.d.ts` catches up.
 */
interface ModelScopedWindow {
  readonly display_name: string;
  readonly utilization: number | null;
  readonly resets_at: string | null;
}

function isModelScopedWindow(entry: unknown): entry is ModelScopedWindow {
  return (
    Predicate.isObjectOrArray(entry) &&
    Predicate.hasProperty(entry, "display_name") &&
    Predicate.isString(entry.display_name)
  );
}

function readModelScoped(
  rateLimits: NonNullable<SDKControlGetUsageResponse["rate_limits"]>,
): ReadonlyArray<ModelScopedWindow> {
  const raw = "model_scoped" in rateLimits ? rateLimits.model_scoped : undefined;

  if (!Array.isArray(raw)) return [];

  return raw.filter(isModelScopedWindow);
}

function isoFromEpochSeconds(value: number | undefined): string | undefined {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return undefined;
  const dt = DateTime.make(value * 1000);

  return Option.isSome(dt) ? DateTime.formatIso(dt.value) : undefined;
}

function isoFromString(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const dt = DateTime.make(value);

  return Option.isSome(dt) ? DateTime.formatIso(dt.value) : undefined;
}

function makeWindow(
  id: WindowId,
  usedPercent: number,
  resetsAt: string | undefined,
): ServerProviderUsageWindow {
  const window: Types.Mutable<ServerProviderUsageWindow> = {
    id,
    ...WINDOWS[id],
    usedPercent: clampPercent(usedPercent),
  };

  if (resetsAt) window.resetsAt = resetsAt;

  return window;
}

/** Stream utilization is 0-1. Drop unnamed overage buckets until probed to avoid unreconcilable rows. */
export function claudeRateLimitEventToUpdate(
  info: SDKRateLimitInfo,
  names: ClaudeScopedLimitNames,
): ProviderUsageLimitsUpdate | undefined {
  const type: string | undefined = info.rateLimitType;

  if (!type || !Predicate.isNumber(info.utilization)) {
    return undefined;
  }

  const usedPercent = info.utilization * 100;
  const resetsAt = isoFromEpochSeconds(info.resetsAt);

  if (isWindowId(type)) {
    return { windows: [makeWindow(type, usedPercent, resetsAt)] };
  }

  if (type === OVERAGE_INCLUDED_EVENT_TYPE && names.overageIncluded) {
    return { windows: [scopedWindow(names.overageIncluded, usedPercent, resetsAt)] };
  }

  return undefined;
}

export interface ClaudeUsageLimitsResult {
  readonly limits: ServerProviderUsageLimits;
  readonly names: ClaudeScopedLimitNames;
}

/** get_usage percentages are already 0-100. */
export function claudeUsageResponseToLimits(input: {
  readonly response: Pick<SDKControlGetUsageResponse, "rate_limits_available" | "rate_limits">;
  readonly checkedAt: string;
}): ClaudeUsageLimitsResult {
  const { response, checkedAt } = input;

  if (!response.rate_limits_available || !response.rate_limits) {
    return {
      limits: makeUnavailableUsageLimits({
        checkedAt,
        reason: response.rate_limits_available ? "probeFailed" : "unsupported",
      }),
      names: { overageIncluded: undefined },
    };
  }

  const windows: ServerProviderUsageWindow[] = [];

  for (const id of WINDOW_IDS) {
    const window = response.rate_limits[id];

    if (!window || !Predicate.isNumber(window.utilization)) continue;
    windows.push(makeWindow(id, window.utilization, isoFromString(window.resets_at)));
  }

  // The CLI's overage allowlist currently has one model; events refer to its first entry.
  let overageIncluded: string | undefined;

  for (const entry of readModelScoped(response.rate_limits)) {
    if (!Predicate.isNumber(entry.utilization)) continue;
    windows.push(
      scopedWindow(entry.display_name, entry.utilization, isoFromString(entry.resets_at)),
    );
    overageIncluded ??= entry.display_name;
  }

  const spendPercent = readSpendPercent(response.rate_limits);
  const extra = response.rate_limits.extra_usage;

  if (spendPercent !== undefined) {
    windows.push({
      id: "monthly_spend",
      kind: "monthly",
      label: "Monthly spend",
      usedPercent: spendPercent,
    });
  }

  const limits: Types.Mutable<ServerProviderUsageLimits> = {
    ...makeUsageLimits({ checkedAt, windows }),
  };

  if (extra?.is_enabled && extra.monthly_limit === 0) limits.zeroSpendCap = true;

  return { limits, names: { overageIncluded } };
}

export const recordClaudeUsageResponse = (
  namesRef: Ref.Ref<ClaudeScopedLimitNames>,
  input: Parameters<typeof claudeUsageResponseToLimits>[0],
): Effect.Effect<ServerProviderUsageLimits> => {
  const { limits, names } = claudeUsageResponseToLimits(input);

  return Ref.set(namesRef, names).pipe(Effect.as(limits));
};
