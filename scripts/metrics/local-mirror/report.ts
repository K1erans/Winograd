// The pure half of local-mirror-metrics.ts: result schema, spec-19 hard budget evaluation,
// summary tables, and A/B comparison built on scripts/metrics/core/report.ts.
import * as Schema from "effect/Schema";

import {
  compareSeries,
  type Floors,
  loadWarnings,
  MachineState,
  median,
  noiseOfSeries,
  round,
} from "../core/report.ts";

/** Hard GA budgets from Open Locally canonical spec (#19, §8) on a 10k-file monorepo. */
export const LOCAL_MIRROR_BUDGETS = {
  onDemandSingleFileMs: { lan: 30, relay: 120 },
  warmMirrorOpenMs: { lan: 10, relay: 100 },
  worktreeCowDeltaMs: { lan: 50, relay: 150 },
  coldWave01Ms: { lan: 400, relay: 400 },
  liveEditLocalToRemoteMs: { lan: 100, relay: 180 },
  liveEditRemoteToLocalMs: { lan: 50, relay: 90 },
  liveEditDuplicateEchoes: 0,
  rustWarmScanMs: 40,
  rustRssMB: 30,
  workerRssMB: 180,
  workerIdleCpuPct: 1,
  transferBudgetAddedBytes: 0,
} as const;

export const LocalMirrorProfileMetrics = Schema.Struct({
  rttMs: Schema.Number,
  onDemandSingleFileMs: Schema.Number,
  warmMirrorOpenMs: Schema.Number,
  worktreeCowDeltaMs: Schema.Number,
  coldWave01Ms: Schema.Number,
  liveEditLocalToRemoteMs: Schema.Number,
  liveEditRemoteToLocalMs: Schema.Number,
  liveEditDuplicateEchoes: Schema.Number,
  wave1WireBytes: Schema.optional(Schema.Number),
  worktreeDeltaWireBytes: Schema.optional(Schema.Number),
});

export type LocalMirrorProfileMetrics = typeof LocalMirrorProfileMetrics.Type;

export const LocalMirrorRun = Schema.Struct({
  machine: Schema.optional(MachineState),
  lan: Schema.optional(LocalMirrorProfileMetrics),
  relay: Schema.optional(LocalMirrorProfileMetrics),
  rustWarmScanMs: Schema.optional(Schema.Number),
  rustRssMB: Schema.optional(Schema.Number),
  rustScannedFiles: Schema.optional(Schema.Number),
  workerRssMB: Schema.optional(Schema.Number),
  workerIdleCpuPct: Schema.optional(Schema.Number),
  workerActiveMirrors: Schema.optional(Schema.Number),
  transferBudgetAddedBytes: Schema.optional(Schema.Number),
});

export type LocalMirrorRun = typeof LocalMirrorRun.Type;

export const LocalMirrorMetrics = Schema.Struct({
  meta: Schema.Record(
    Schema.String,
    Schema.Union([Schema.String, Schema.Number, Schema.Boolean, Schema.Null]),
  ),
  runs: Schema.Array(LocalMirrorRun),
});

export type LocalMirrorMetrics = typeof LocalMirrorMetrics.Type;

export interface BudgetCheck {
  readonly metric: string;
  readonly measured: number;
  readonly ceiling: number;
  readonly unit: string;
  readonly passed: boolean;
}

export interface BudgetEvaluation {
  readonly passed: boolean;
  readonly checks: ReadonlyArray<BudgetCheck>;
  readonly failures: ReadonlyArray<BudgetCheck>;
  readonly table: string;
}

const PROFILE_METRIC_KEYS = [
  "onDemandSingleFileMs",
  "warmMirrorOpenMs",
  "worktreeCowDeltaMs",
  "coldWave01Ms",
  "liveEditLocalToRemoteMs",
  "liveEditRemoteToLocalMs",
  "liveEditDuplicateEchoes",
] as const;

/** Numeric metrics recorded in a single run, keyed by dotted path for A/B series comparison. */
export function flattenRun(run: LocalMirrorRun): Map<string, number> {
  const values = new Map<string, number>();

  for (const profileName of ["lan", "relay"] as const) {
    const profile = run[profileName];

    if (profile === undefined) continue;

    for (const key of PROFILE_METRIC_KEYS) {
      values.set(`${profileName}.${key}`, profile[key]);
    }

    if (profile.wave1WireBytes !== undefined) {
      values.set(`${profileName}.wave1WireBytes`, profile.wave1WireBytes);
    }

    if (profile.worktreeDeltaWireBytes !== undefined) {
      values.set(`${profileName}.worktreeDeltaWireBytes`, profile.worktreeDeltaWireBytes);
    }
  }

  if (run.rustWarmScanMs !== undefined) values.set("rustWarmScanMs", run.rustWarmScanMs);

  if (run.rustRssMB !== undefined) values.set("rustRssMB", run.rustRssMB);

  if (run.workerRssMB !== undefined) values.set("workerRssMB", run.workerRssMB);

  if (run.workerIdleCpuPct !== undefined) values.set("workerIdleCpuPct", run.workerIdleCpuPct);

  if (run.transferBudgetAddedBytes !== undefined) {
    values.set("transferBudgetAddedBytes", run.transferBudgetAddedBytes);
  }

  return values;
}

/** Per-run series map suitable for `compareSeries` and `noiseOfSeries` in `core/report.ts`. */
export function seriesOf(metrics: LocalMirrorMetrics): Map<string, number[]> {
  const series = new Map<string, number[]>();

  for (const run of metrics.runs) {
    for (const [metric, value] of flattenRun(run)) {
      series.set(metric, [...(series.get(metric) ?? []), value]);
    }
  }

  return series;
}

/** Rejects comparing quick runs against full runs or mismatched fixture file counts. */
export function workloadMismatch(
  before: LocalMirrorMetrics,
  after: LocalMirrorMetrics,
): string | undefined {
  const beforeProfile = String(before.meta.profile ?? "full");
  const afterProfile = String(after.meta.profile ?? "full");

  if (beforeProfile !== afterProfile) {
    return `before is a ${beforeProfile} run and after is a ${afterProfile} run; compare matching profiles only`;
  }

  const beforeFiles = before.meta.fixtureFiles;
  const afterFiles = after.meta.fixtureFiles;

  if (beforeFiles !== undefined && afterFiles !== undefined && beforeFiles !== afterFiles) {
    return `before used ${beforeFiles} fixture files and after used ${afterFiles}; compare matching fixtures only`;
  }

  return undefined;
}

const formatBudgetRow = (check: BudgetCheck) =>
  `| ${check.metric} | ${round(check.measured, 2)} ${check.unit} | <= ${check.ceiling} ${check.unit} | ${check.passed ? "PASS" : "FAIL"} |`;

/**
 * Evaluates every measured metric in `metrics` against the canonical spec-19 hard ceilings.
 * Latencies/RSS/CPU use the median across runs; duplicate echoes and TransferBudget deltas use
 * the maximum so a single offending run always fails the gate.
 */
export function evaluateBudgets(metrics: LocalMirrorMetrics): BudgetEvaluation {
  const series = seriesOf(metrics);
  const checks: BudgetCheck[] = [];

  const checkMedian = (metric: string, ceiling: number, unit: string) => {
    const values = series.get(metric);

    if (values === undefined || values.length === 0) return;
    const measured = median(values)!;
    checks.push({ metric, measured, ceiling, unit, passed: measured <= ceiling });
  };

  const checkMax = (metric: string, ceiling: number, unit: string) => {
    const values = series.get(metric);

    if (values === undefined || values.length === 0) return;
    const measured = Math.max(...values);
    checks.push({ metric, measured, ceiling, unit, passed: measured <= ceiling });
  };

  for (const profileName of ["lan", "relay"] as const) {
    checkMedian(
      `${profileName}.onDemandSingleFileMs`,
      LOCAL_MIRROR_BUDGETS.onDemandSingleFileMs[profileName],
      "ms",
    );
    checkMedian(
      `${profileName}.warmMirrorOpenMs`,
      LOCAL_MIRROR_BUDGETS.warmMirrorOpenMs[profileName],
      "ms",
    );
    checkMedian(
      `${profileName}.worktreeCowDeltaMs`,
      LOCAL_MIRROR_BUDGETS.worktreeCowDeltaMs[profileName],
      "ms",
    );
    checkMedian(
      `${profileName}.coldWave01Ms`,
      LOCAL_MIRROR_BUDGETS.coldWave01Ms[profileName],
      "ms",
    );
    checkMedian(
      `${profileName}.liveEditLocalToRemoteMs`,
      LOCAL_MIRROR_BUDGETS.liveEditLocalToRemoteMs[profileName],
      "ms",
    );
    checkMedian(
      `${profileName}.liveEditRemoteToLocalMs`,
      LOCAL_MIRROR_BUDGETS.liveEditRemoteToLocalMs[profileName],
      "ms",
    );
    checkMax(
      `${profileName}.liveEditDuplicateEchoes`,
      LOCAL_MIRROR_BUDGETS.liveEditDuplicateEchoes,
      "echoes",
    );
  }

  checkMedian("rustWarmScanMs", LOCAL_MIRROR_BUDGETS.rustWarmScanMs, "ms");
  checkMedian("rustRssMB", LOCAL_MIRROR_BUDGETS.rustRssMB, "MB");
  checkMedian("workerRssMB", LOCAL_MIRROR_BUDGETS.workerRssMB, "MB");
  checkMedian("workerIdleCpuPct", LOCAL_MIRROR_BUDGETS.workerIdleCpuPct, "%");
  checkMax("transferBudgetAddedBytes", LOCAL_MIRROR_BUDGETS.transferBudgetAddedBytes, "B");

  const failures = checks.filter((entry) => !entry.passed);

  const lines = [
    "| metric | measured | budget | status |",
    "| :-- | --: | --: | :-: |",
    ...checks.map(formatBudgetRow),
  ];

  return {
    passed: failures.length === 0 && checks.length > 0,
    checks,
    failures,
    table: lines.join("\n"),
  };
}

export function summaryTable(metrics: LocalMirrorMetrics): string {
  const evaluation = evaluateBudgets(metrics);

  const header = [
    "### Local Mirror performance summary",
    "",
    `commit \`${metrics.meta.commit ?? "unknown"}\` (${metrics.runs.length} run${metrics.runs.length === 1 ? "" : "s"}), profile \`${metrics.meta.profile ?? "full"}\`, fixture \`${metrics.meta.fixtureFiles ?? "unknown"}\` files, ${metrics.meta.platform ?? "unknown"}`,
    "",
  ];

  const warnings = loadWarnings("run", metrics);

  const tail =
    warnings.length > 0 ? ["", ...warnings.map((warning) => `> Warning: ${warning}`)] : [];

  return [...header, evaluation.table, ...tail].join("\n");
}

export function compareLocalMirrorMetrics(
  before: LocalMirrorMetrics,
  after: LocalMirrorMetrics,
  threshold = 10,
  floors?: Floors,
) {
  const header = [
    "### Local Mirror metrics (lower is better)",
    "",
    `before \`${before.meta.commit ?? "unknown"}\` (${before.runs.length} runs), after \`${after.meta.commit ?? "unknown"}\` (${after.runs.length} runs), profile \`${after.meta.profile ?? "full"}\`, ${after.meta.platform ?? "unknown"}`,
  ];

  const comparison = compareSeries(seriesOf(before), seriesOf(after), header, threshold, floors);
  const warnings = [...loadWarnings("before", before), ...loadWarnings("after", after)];

  return { ...comparison, warnings };
}

export function noiseReport(
  pairs: ReadonlyArray<readonly [LocalMirrorMetrics, LocalMirrorMetrics]>,
  platform: string,
) {
  return noiseOfSeries(
    pairs.map(([a, b]) => [seriesOf(a), seriesOf(b)] as const),
    platform,
  );
}
