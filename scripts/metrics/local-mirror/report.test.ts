import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  compareLocalMirrorMetrics,
  evaluateBudgets,
  LOCAL_MIRROR_BUDGETS,
  LocalMirrorMetrics,
  summaryTable,
  workloadMismatch,
  type LocalMirrorProfileMetrics,
  type LocalMirrorRun,
} from "./report.ts";

const decodeMetrics = Schema.decodeSync(LocalMirrorMetrics);

const passingProfile = (rttMs: number): LocalMirrorProfileMetrics => ({
  rttMs,
  onDemandSingleFileMs: rttMs === 0 ? 12 : 95,
  warmMirrorOpenMs: rttMs === 0 ? 4 : 84,
  worktreeCowDeltaMs: rttMs === 0 ? 28 : 115,
  coldWave01Ms: rttMs === 0 ? 220 : 310,
  liveEditLocalToRemoteMs: rttMs === 0 ? 60 : 145,
  liveEditRemoteToLocalMs: rttMs === 0 ? 30 : 72,
  liveEditDuplicateEchoes: 0,
  wave1WireBytes: 2_400_000,
  worktreeDeltaWireBytes: 12_500,
});

const passingRun = (overrides: Partial<LocalMirrorRun> = {}): LocalMirrorRun => ({
  lan: passingProfile(0),
  relay: passingProfile(80),
  rustWarmScanMs: 18,
  rustRssMB: 14,
  rustScannedFiles: 10_000,
  workerRssMB: 96,
  workerIdleCpuPct: 0.2,
  workerActiveMirrors: 3,
  transferBudgetAddedBytes: 0,
  ...overrides,
});

const sampleMetrics = (
  runs: ReadonlyArray<LocalMirrorRun>,
  metaOverrides: Record<string, string | number | boolean | null> = {},
): LocalMirrorMetrics => ({
  meta: {
    commit: "abc1234",
    platform: "linux-x64",
    profile: "full",
    fixtureFiles: 10_000,
    cpus: 8,
    ...metaOverrides,
  },
  runs,
});

describe("LOCAL_MIRROR_BUDGETS & evaluateBudgets", () => {
  it("passes when every LAN, relay, Rust, worker, echo, and TransferBudget metric meets its spec ceiling", () => {
    const metrics = decodeMetrics(sampleMetrics([passingRun(), passingRun()]));
    const result = evaluateBudgets(metrics);

    expect(result.passed).toBe(true);
    expect(result.failures).toEqual([]);
    expect(result.checks.length).toBeGreaterThanOrEqual(19);
    expect(result.table).toContain("PASS");
    expect(result.table).not.toContain("FAIL");
  });

  it("treats values exactly equal to the spec ceiling as passing and values just above as failing", () => {
    const atCeiling = sampleMetrics([
      passingRun({
        lan: {
          rttMs: 0,
          onDemandSingleFileMs: LOCAL_MIRROR_BUDGETS.onDemandSingleFileMs.lan,
          warmMirrorOpenMs: LOCAL_MIRROR_BUDGETS.warmMirrorOpenMs.lan,
          worktreeCowDeltaMs: LOCAL_MIRROR_BUDGETS.worktreeCowDeltaMs.lan,
          coldWave01Ms: LOCAL_MIRROR_BUDGETS.coldWave01Ms.lan,
          liveEditLocalToRemoteMs: LOCAL_MIRROR_BUDGETS.liveEditLocalToRemoteMs.lan,
          liveEditRemoteToLocalMs: LOCAL_MIRROR_BUDGETS.liveEditRemoteToLocalMs.lan,
          liveEditDuplicateEchoes: 0,
          wave1WireBytes: 2_000_000,
          worktreeDeltaWireBytes: 10_000,
        },
        relay: {
          rttMs: 80,
          onDemandSingleFileMs: LOCAL_MIRROR_BUDGETS.onDemandSingleFileMs.relay,
          warmMirrorOpenMs: LOCAL_MIRROR_BUDGETS.warmMirrorOpenMs.relay,
          worktreeCowDeltaMs: LOCAL_MIRROR_BUDGETS.worktreeCowDeltaMs.relay,
          coldWave01Ms: LOCAL_MIRROR_BUDGETS.coldWave01Ms.relay,
          liveEditLocalToRemoteMs: LOCAL_MIRROR_BUDGETS.liveEditLocalToRemoteMs.relay,
          liveEditRemoteToLocalMs: LOCAL_MIRROR_BUDGETS.liveEditRemoteToLocalMs.relay,
          liveEditDuplicateEchoes: 0,
          wave1WireBytes: 2_000_000,
          worktreeDeltaWireBytes: 10_000,
        },
        rustWarmScanMs: LOCAL_MIRROR_BUDGETS.rustWarmScanMs,
        rustRssMB: LOCAL_MIRROR_BUDGETS.rustRssMB,
        workerRssMB: LOCAL_MIRROR_BUDGETS.workerRssMB,
        workerIdleCpuPct: LOCAL_MIRROR_BUDGETS.workerIdleCpuPct,
        transferBudgetAddedBytes: 0,
      }),
    ]);

    expect(evaluateBudgets(atCeiling).passed).toBe(true);

    const broken = sampleMetrics([
      passingRun({
        lan: { ...passingProfile(0), warmMirrorOpenMs: 10.1, liveEditDuplicateEchoes: 1 },
        relay: { ...passingProfile(80), coldWave01Ms: 405 },
        rustWarmScanMs: 42,
        workerRssMB: 185,
        workerIdleCpuPct: 1.4,
        transferBudgetAddedBytes: 64,
      }),
    ]);

    const evaluated = evaluateBudgets(broken);
    expect(evaluated.passed).toBe(false);
    expect(evaluated.failures.map((entry) => entry.metric)).toEqual([
      "lan.warmMirrorOpenMs",
      "lan.liveEditDuplicateEchoes",
      "relay.coldWave01Ms",
      "rustWarmScanMs",
      "workerRssMB",
      "workerIdleCpuPct",
      "transferBudgetAddedBytes",
    ]);
  });

  it("evaluates duplicate echoes by maximum across runs rather than median", () => {
    const metrics = sampleMetrics([
      passingRun({ lan: { ...passingProfile(0), liveEditDuplicateEchoes: 0 } }),
      passingRun({ lan: { ...passingProfile(0), liveEditDuplicateEchoes: 0 } }),
      passingRun({ lan: { ...passingProfile(0), liveEditDuplicateEchoes: 2 } }),
    ]);

    const evaluated = evaluateBudgets(metrics);
    expect(evaluated.passed).toBe(false);
    expect(evaluated.failures.map((entry) => entry.metric)).toEqual([
      "lan.liveEditDuplicateEchoes",
    ]);
  });
});

describe("workloadMismatch & compareLocalMirrorMetrics", () => {
  it("refuses to compare quick vs full runs or different fixture file counts", () => {
    const full = sampleMetrics([passingRun()], { profile: "full", fixtureFiles: 10_000 });
    const quick = sampleMetrics([passingRun()], { profile: "quick", fixtureFiles: 1_000 });
    const differentFiles = sampleMetrics([passingRun()], { profile: "full", fixtureFiles: 5_000 });

    expect(workloadMismatch(full, full)).toBeUndefined();
    expect(workloadMismatch(full, quick)).toContain("quick");
    expect(workloadMismatch(full, differentFiles)).toContain("10000");
  });

  it("flags regressions and improvements when repeated runs clear the threshold and floor", () => {
    const before = sampleMetrics([
      passingRun({ lan: { ...passingProfile(0), coldWave01Ms: 210 } }),
      passingRun({ lan: { ...passingProfile(0), coldWave01Ms: 215 } }),
      passingRun({ lan: { ...passingProfile(0), coldWave01Ms: 212 } }),
    ]);

    const regressedAfter = sampleMetrics([
      passingRun({ lan: { ...passingProfile(0), coldWave01Ms: 310 } }),
      passingRun({ lan: { ...passingProfile(0), coldWave01Ms: 315 } }),
      passingRun({ lan: { ...passingProfile(0), coldWave01Ms: 312 } }),
    ]);

    const result = compareLocalMirrorMetrics(before, regressedAfter, 10);
    expect(result.regressed).toContain("lan.coldWave01Ms");
    expect(result.table).toContain("lan.coldWave01Ms");
  });

  it("renders a summary table with measured values and budget ceilings", () => {
    const table = summaryTable(sampleMetrics([passingRun()]));
    expect(table).toContain("lan.onDemandSingleFileMs");
    expect(table).toContain("relay.coldWave01Ms");
    expect(table).toContain("rustWarmScanMs");
    expect(table).toContain("workerRssMB");
    expect(table).toContain("transferBudgetAddedBytes");
  });
});
