import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";
import {
  compareLocalMirrorMetrics,
  evaluateBudgets,
  LocalMirrorMetrics,
  seriesOf,
  summaryTable,
  workloadMismatch,
  type LocalMirrorProfileMetrics,
  type LocalMirrorRun,
} from "./local-mirror-metrics.ts";

const decode = Schema.decodeSync(LocalMirrorMetrics);

const prof = (rtt: number, ov?: Partial<LocalMirrorProfileMetrics>): LocalMirrorProfileMetrics => ({
  rttMs: rtt,
  onDemandSingleFileMs: rtt ? 95 : 12,
  warmMirrorOpenMs: rtt ? 84 : 4,
  worktreeCowDeltaMs: rtt ? 115 : 28,
  coldWave01Ms: rtt ? 310 : 220,
  liveEditLocalToRemoteMs: rtt ? 145 : 60,
  liveEditRemoteToLocalMs: rtt ? 72 : 30,
  liveEditDuplicateEchoes: 0,
  ...ov,
});

const run = (ov?: Partial<LocalMirrorRun>): LocalMirrorRun => ({
  lan: prof(0),
  relay: prof(80),
  rustWarmScanMs: 18,
  rustRssMB: 14,
  workerRssMB: 96,
  workerIdleCpuPct: 0.2,
  transferBudgetAddedBytes: 0,
  ...ov,
});

const wrap = (
  runs: ReadonlyArray<LocalMirrorRun>,
  meta?: Record<string, string | number | boolean | null>,
): LocalMirrorMetrics => ({
  meta: {
    commit: "abc1234",
    platform: "linux-x64",
    profile: "full",
    fixtureFiles: 10_000,
    ...meta,
  },
  runs,
});

describe("local-mirror report", () => {
  it("enforces all 19+ budgets, checks echoes by max, tracks coldUnwarmedWave01Ms, and compares runs", () => {
    const ok = evaluateBudgets(decode(wrap([run(), run()])));
    const full = wrap([run()]);
    expect(ok.passed && ok.checks.length >= 19 && !ok.table.includes("FAIL")).toBe(true);
    expect(
      evaluateBudgets(
        wrap([
          run({
            lan: prof(0, { warmMirrorOpenMs: 10.1, liveEditDuplicateEchoes: 1 }),
            relay: prof(80, { coldWave01Ms: 405 }),
            rustWarmScanMs: 42,
            workerRssMB: 185,
            workerIdleCpuPct: 1.4,
            transferBudgetAddedBytes: 64,
          }),
        ]),
      ).failures.map((e) => e.metric),
    ).toEqual([
      "lan.warmMirrorOpenMs",
      "lan.liveEditDuplicateEchoes",
      "relay.coldWave01Ms",
      "rustWarmScanMs",
      "workerRssMB",
      "workerIdleCpuPct",
      "transferBudgetAddedBytes",
    ]);
    expect(
      evaluateBudgets(
        wrap([run(), run(), run({ lan: prof(0, { liveEditDuplicateEchoes: 2 }) })]),
      ).failures.map((e) => e.metric),
    ).toEqual(["lan.liveEditDuplicateEchoes"]);
    expect(
      seriesOf(decode(wrap([run({ relay: prof(80, { coldUnwarmedWave01Ms: 740 }) })]))).get(
        "relay.coldUnwarmedWave01Ms",
      ),
    ).toEqual([740]);
    expect([
      workloadMismatch(full, full),
      workloadMismatch(full, wrap([run()], { profile: "quick" })),
      workloadMismatch(full, wrap([run()], { fixtureFiles: 5_000 })),
    ]).toEqual([undefined, expect.stringContaining("quick"), expect.stringContaining("10000")]);
    expect(
      compareLocalMirrorMetrics(
        wrap([210, 215, 212].map((coldWave01Ms) => run({ lan: prof(0, { coldWave01Ms }) }))),
        wrap([310, 315, 312].map((coldWave01Ms) => run({ lan: prof(0, { coldWave01Ms }) }))),
        10,
      ).regressed,
    ).toContain("lan.coldWave01Ms");
    expect(summaryTable(full)).toMatch(
      /lan\.onDemandSingleFileMs[\s\S]*relay\.coldWave01Ms[\s\S]*transferBudgetAddedBytes/,
    );
  });
});
