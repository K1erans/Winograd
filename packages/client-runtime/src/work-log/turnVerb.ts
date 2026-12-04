import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

interface TurnVerb {
  readonly working: string;
  readonly worked: string;
  readonly workedFor: (duration: string) => string;
}

const TURN_VERBS: ReadonlyArray<TurnVerb> = [
  {
    working: msg("Pondering", { $context: "agent turn status" }),
    worked: msg("Pondered", { $context: "agent turn status" }),
    workedFor: (duration) => msg("Pondered for {duration}", { duration }),
  },
  {
    working: msg("Tinkering", { $context: "agent turn status" }),
    worked: msg("Tinkered", { $context: "agent turn status" }),
    workedFor: (duration) => msg("Tinkered for {duration}", { duration }),
  },
  {
    working: msg("Mulling", { $context: "agent turn status" }),
    worked: msg("Mulled", { $context: "agent turn status" }),
    workedFor: (duration) => msg("Mulled for {duration}", { duration }),
  },
  {
    working: msg("Brewing", { $context: "agent turn status" }),
    worked: msg("Brewed", { $context: "agent turn status" }),
    workedFor: (duration) => msg("Brewed for {duration}", { duration }),
  },
  {
    working: msg("Noodling", { $context: "agent turn status" }),
    worked: msg("Noodled", { $context: "agent turn status" }),
    workedFor: (duration) => msg("Noodled for {duration}", { duration }),
  },
  {
    working: msg("Musing", { $context: "agent turn status" }),
    worked: msg("Mused", { $context: "agent turn status" }),
    workedFor: (duration) => msg("Mused for {duration}", { duration }),
  },
  {
    working: msg("Whittling", { $context: "agent turn status" }),
    worked: msg("Whittled", { $context: "agent turn status" }),
    workedFor: (duration) => msg("Whittled for {duration}", { duration }),
  },
  {
    working: msg("Simmering", { $context: "agent turn status" }),
    worked: msg("Simmered", { $context: "agent turn status" }),
    workedFor: (duration) => msg("Simmered for {duration}", { duration }),
  },
  {
    working: msg("Wrangling", { $context: "agent turn status" }),
    worked: msg("Wrangled", { $context: "agent turn status" }),
    workedFor: (duration) => msg("Wrangled for {duration}", { duration }),
  },
  {
    working: msg("Conjuring", { $context: "agent turn status" }),
    worked: msg("Conjured", { $context: "agent turn status" }),
    workedFor: (duration) => msg("Conjured for {duration}", { duration }),
  },
  {
    working: msg("Crafting", { $context: "agent turn status" }),
    worked: msg("Crafted", { $context: "agent turn status" }),
    workedFor: (duration) => msg("Crafted for {duration}", { duration }),
  },
  {
    working: msg("Churning", { $context: "agent turn status" }),
    worked: msg("Churned", { $context: "agent turn status" }),
    workedFor: (duration) => msg("Churned for {duration}", { duration }),
  },
];

// Seeded by the run so a turn keeps one verb from its live row to its finished fold.
function turnVerb(runId: string | null): TurnVerb {
  let hash = 0;

  for (const char of runId ?? "") hash = (hash * 31 + char.charCodeAt(0)) >>> 0;

  return TURN_VERBS[hash % TURN_VERBS.length]!;
}

export function workingTurnLabel(runId: string | null, resolve: MFunctionType = mFallback) {
  return resolve(turnVerb(runId).working);
}

export function workedTurnLabel(
  runId: string | null,
  duration: string | null,
  resolve: MFunctionType = mFallback,
) {
  const verb = turnVerb(runId);

  return resolve(duration === null ? verb.worked : verb.workedFor(duration));
}
