import { ANTIGRAVITY_DEFAULT_MODEL } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Exit from "effect/Exit";
import { Predicate } from "effect";

export type MetricAttributeValue = string;

export type MetricAttributes = Readonly<Record<string, MetricAttributeValue>>;

/** Values a caller may attach; nullish ones are dropped and the rest are stringified. */
export type MetricAttributeInput = string | number | boolean | bigint | null | undefined;

export type MetricAttributeInputs = Readonly<Record<string, MetricAttributeInput>>;

export type ObservabilityOutcome = "success" | "failure" | "interrupt";

export function compactMetricAttributes(attributes: MetricAttributeInputs): MetricAttributes {
  return Object.fromEntries(
    Object.entries(attributes).flatMap(([key, value]) => {
      if (value === undefined || value === null) {
        return [];
      }

      if (Predicate.isString(value)) {
        return [[key, value]];
      }

      if (Predicate.isNumber(value) || Predicate.isBoolean(value) || Predicate.isBigInt(value)) {
        return [[key, String(value)]];
      }

      return [];
    }),
  );
}

export function outcomeFromExit(exit: Exit.Exit<unknown, unknown>): ObservabilityOutcome {
  if (Exit.isSuccess(exit)) {
    return "success";
  }

  return Cause.hasInterruptsOnly(exit.cause) ? "interrupt" : "failure";
}

export function normalizeModelMetricLabel(model: string | null | undefined): string | undefined {
  const normalized = model?.trim().toLowerCase();

  if (!normalized) {
    return undefined;
  }

  if (normalized.includes("gpt")) {
    return "gpt";
  }

  if (normalized.includes("claude")) {
    return "claude";
  }

  // Antigravity's default alias names no model; its default is a Gemini model.
  if (normalized.includes("gemini") || normalized === ANTIGRAVITY_DEFAULT_MODEL) {
    return "gemini";
  }

  return "other";
}
