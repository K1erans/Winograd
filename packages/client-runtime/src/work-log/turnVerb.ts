import { mFallback, msg, type M, type Msg } from "gt-i18n";

interface TurnVerb {
  readonly working: string | Msg;
  readonly worked: string | Msg;
  readonly workedFor: (duration: string) => string | Msg;
}

const TURN_VERBS: ReadonlyArray<TurnVerb> = [
  {
    working: msg({ context: "agent turn status" })`Pondering`,
    worked: msg({ context: "agent turn status" })`Pondered`,
    workedFor: (duration) => msg`Pondered for ${{ duration }}`,
  },
  {
    working: msg({ context: "agent turn status" })`Tinkering`,
    worked: msg({ context: "agent turn status" })`Tinkered`,
    workedFor: (duration) => msg`Tinkered for ${{ duration }}`,
  },
  {
    working: msg({ context: "agent turn status" })`Mulling`,
    worked: msg({ context: "agent turn status" })`Mulled`,
    workedFor: (duration) => msg`Mulled for ${{ duration }}`,
  },
  {
    working: msg({ context: "agent turn status" })`Brewing`,
    worked: msg({ context: "agent turn status" })`Brewed`,
    workedFor: (duration) => msg`Brewed for ${{ duration }}`,
  },
  {
    working: msg({ context: "agent turn status" })`Noodling`,
    worked: msg({ context: "agent turn status" })`Noodled`,
    workedFor: (duration) => msg`Noodled for ${{ duration }}`,
  },
  {
    working: msg({ context: "agent turn status" })`Musing`,
    worked: msg({ context: "agent turn status" })`Mused`,
    workedFor: (duration) => msg`Mused for ${{ duration }}`,
  },
  {
    working: msg({ context: "agent turn status" })`Whittling`,
    worked: msg({ context: "agent turn status" })`Whittled`,
    workedFor: (duration) => msg`Whittled for ${{ duration }}`,
  },
  {
    working: msg({ context: "agent turn status" })`Simmering`,
    worked: msg({ context: "agent turn status" })`Simmered`,
    workedFor: (duration) => msg`Simmered for ${{ duration }}`,
  },
  {
    working: msg({ context: "agent turn status" })`Wrangling`,
    worked: msg({ context: "agent turn status" })`Wrangled`,
    workedFor: (duration) => msg`Wrangled for ${{ duration }}`,
  },
  {
    working: msg({ context: "agent turn status" })`Conjuring`,
    worked: msg({ context: "agent turn status" })`Conjured`,
    workedFor: (duration) => msg`Conjured for ${{ duration }}`,
  },
  {
    working: msg({ context: "agent turn status" })`Crafting`,
    worked: msg({ context: "agent turn status" })`Crafted`,
    workedFor: (duration) => msg`Crafted for ${{ duration }}`,
  },
  {
    working: msg({ context: "agent turn status" })`Churning`,
    worked: msg({ context: "agent turn status" })`Churned`,
    workedFor: (duration) => msg`Churned for ${{ duration }}`,
  },
];

// Seeded by the run so a turn keeps one verb from its live row to its finished fold.
function turnVerb(runId: string | null): TurnVerb {
  let hash = 0;

  for (const char of runId ?? "") hash = (hash * 31 + char.charCodeAt(0)) >>> 0;

  return TURN_VERBS[hash % TURN_VERBS.length]!;
}

export function workingTurnLabel(runId: string | null, resolve: M = mFallback) {
  return resolve(turnVerb(runId).working);
}

export function workedTurnLabel(
  runId: string | null,
  duration: string | null,
  resolve: M = mFallback,
) {
  const verb = turnVerb(runId);

  return resolve(duration === null ? verb.worked : verb.workedFor(duration));
}
