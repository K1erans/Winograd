import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as NetService from "@t3tools/shared/Net";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as TestClock from "effect/testing/TestClock";
import * as TestConsole from "effect/testing/TestConsole";

import { runCliWith } from "../binCli.ts";
import * as ContinuousCpuProfiler from "./ContinuousCpuProfiler.ts";
import {
  type CpuProfileData,
  formatCpuProfileSummary,
  makeCpuProfileAggregator,
  parseCpuProfile,
  summarizeCpuProfileDirectory,
} from "./CpuProfileSummary.ts";

const encodeJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

function makeSampleProfile(options: {
  readonly startTime?: number;
  readonly endTime?: number;
  readonly hotFnName?: string;
  readonly hotUs?: number;
  readonly idleUs?: number;
}): ContinuousCpuProfiler.V8CpuProfile {
  const startTime = options.startTime ?? 1_000_000;
  const hotUs = options.hotUs ?? 4_000;
  const idleUs = options.idleUs ?? 6_000;
  const endTime = options.endTime ?? startTime + hotUs + idleUs;
  return {
    startTime,
    endTime,
    nodes: [
      {
        id: 1,
        callFrame: {
          functionName: "(root)",
          scriptId: "0",
          url: "",
          lineNumber: -1,
          columnNumber: -1,
        },
        hitCount: 0,
        children: [2, 3],
      },
      {
        id: 2,
        callFrame: {
          functionName: options.hotFnName ?? "hotWork",
          scriptId: "10",
          url: "file:///repo/apps/server/src/work.ts",
          lineNumber: 41,
          columnNumber: 4,
        },
        hitCount: 2,
      },
      {
        id: 3,
        callFrame: {
          functionName: "(idle)",
          scriptId: "0",
          url: "",
          lineNumber: -1,
          columnNumber: -1,
        },
        hitCount: 3,
      },
    ],
    samples: [2, 2, 3, 3, 3],
    // timeDeltas[0] is the initial offset from startTime to sample[0];
    // each sample[i] gets timeDeltas[i + 1], and the final sample gets endTime - lastTimestamp.
    timeDeltas: [0, hotUs / 2, hotUs / 2, idleUs / 3, idleUs / 3],
  };
}

function makeFakeDriver(options?: {
  readonly failStart?: boolean;
  readonly onProfile?: (
    kind: "restart" | "stop",
    count: number,
  ) => ContinuousCpuProfiler.V8CpuProfile;
}) {
  const events: Array<string> = [];
  let samplingIntervalUs: number | undefined;
  let produced = 0;

  const driver: ContinuousCpuProfiler.CpuProfilerDriver = {
    start: (interval) =>
      Effect.suspend(() => {
        samplingIntervalUs = interval;
        events.push(`start:${interval}`);
        if (options?.failStart) {
          return Effect.fail(
            new ContinuousCpuProfiler.CpuProfilerSessionError({
              operation: "start",
              cause: new Error("inspector disabled"),
            }),
          );
        }
        return Effect.void;
      }),
    restart: Effect.sync(() => {
      produced += 1;
      events.push(`restart:${produced}`);
      return (
        options?.onProfile?.("restart", produced) ??
        makeSampleProfile({ hotFnName: `windowWork_${produced}` })
      );
    }),
    stop: Effect.sync(() => {
      produced += 1;
      events.push(`stop:${produced}`);
      return (
        options?.onProfile?.("stop", produced) ??
        makeSampleProfile({ hotFnName: `finalWork_${produced}` })
      );
    }),
    close: Effect.sync(() => {
      events.push("close");
    }),
  };

  return {
    driver,
    events,
    getSamplingIntervalUs: () => samplingIntervalUs,
  };
}

describe("ContinuousCpuProfiler", () => {
  it.layer(NodeServices.layer)("lifecycle, rotation, and retention", (it) => {
    it.effect("stays disabled without touching disk or starting a driver", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cpu-prof-disabled-" });
        const dir = path.join(root, "cpu-profiles");
        const fake = makeFakeDriver();

        const service = yield* ContinuousCpuProfiler.ContinuousCpuProfiler.pipe(
          Effect.provide(
            ContinuousCpuProfiler.layerWith(
              {
                enabled: false,
                directory: dir,
                windowMs: 60_000,
                retentionMs: 3_600_000,
                samplingIntervalUs: 2_000,
              },
              Effect.succeed(fake.driver),
            ),
          ),
        );

        assert.isFalse(service.enabled);
        assert.strictEqual(service.directory, dir);
        assert.deepStrictEqual(fake.events, []);
        assert.isFalse(yield* fs.exists(dir));
        assert.isUndefined(yield* service.rotateNow);
      }),
    );

    it.effect("rotates windows on schedule, prunes expired windows, and flushes on shutdown", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cpu-prof-rotate-" });
        const dir = path.join(root, "cpu-profiles");
        const fake = makeFakeDriver();

        const baseMs = Date.UTC(2027, 0, 1, 12, 0, 0);
        yield* TestClock.setTime(baseMs);

        // Pre-seed an unrelated file and an already-expired stale temp file to verify pruning rules.
        yield* fs.makeDirectory(dir, { recursive: true });
        yield* fs.writeFileString(path.join(dir, "keep-me.txt"), "user note");
        const staleTmp = `.${ContinuousCpuProfiler.formatCpuProfileFilename({
          startMs: baseMs - 600_000,
          endMs: baseMs - 540_000,
          pid: 1,
          sequence: 99,
        })}.tmp`;
        yield* fs.writeFileString(path.join(dir, staleTmp), "{partial");

        const rotated = yield* Queue.unbounded<void>();
        const rotationObserverLayer = Layer.mergeAll(
          Logger.layer([
            Logger.make((options) => {
              const first = Array.isArray(options.message) ? options.message[0] : options.message;
              if (first === "Rotated continuous CPU profile window.") {
                Queue.offerUnsafe(rotated, undefined);
              }
            }),
          ]),
          Layer.succeed(References.MinimumLogLevel, "Debug"),
        );

        const scope = yield* Scope.make();
        const env = yield* Layer.buildWithScope(
          ContinuousCpuProfiler.layerWith(
            {
              enabled: true,
              directory: dir,
              windowMs: 60_000,
              retentionMs: 120_000,
              samplingIntervalUs: 2_500,
            },
            Effect.succeed(fake.driver),
          ).pipe(Layer.provide(rotationObserverLayer)),
          scope,
        );
        const service = Context.get(env, ContinuousCpuProfiler.ContinuousCpuProfiler);

        assert.isTrue(service.enabled);
        assert.strictEqual(fake.getSamplingIntervalUs(), 2_500);
        // Stale temp file was pruned on startup; unrelated file remains.
        assert.deepStrictEqual(yield* fs.readDirectory(dir), ["keep-me.txt"]);

        // Advance through 4 windows (minutes 1..4). Retention is 2 minutes (120_000ms).
        for (let minute = 1; minute <= 4; minute += 1) {
          yield* TestClock.adjust(Duration.millis(60_000));
          yield* Queue.take(rotated);
          yield* Effect.yieldNow;
        }

        const after4Rotations = (yield* fs.readDirectory(dir)).toSorted();
        // At minute 4 (12:04), cutoff is 12:02.
        // w1 (12:00..12:01) pruned; w2 (12:01..12:02) kept (endMs === cutoff); w3 (12:02..12:03) kept; w4 (12:03..12:04) kept.
        const profileNamesAfter4 = after4Rotations.filter((entry) => entry.endsWith(".cpuprofile"));
        assert.strictEqual(profileNamesAfter4.length, 3);
        assert.include(after4Rotations, "keep-me.txt");
        assert.isFalse(after4Rotations.some((entry) => entry.endsWith(".tmp")));

        const parsedAfter4 = profileNamesAfter4.map((name) =>
          ContinuousCpuProfiler.parseCpuProfileFilename(name),
        );
        assert.deepStrictEqual(
          parsedAfter4.map((entry) => entry?.sequence),
          [2, 3, 4],
        );

        // Advance 15s into window 5, then close the scope to verify clean final flush + disconnect.
        yield* TestClock.adjust(Duration.millis(15_000));
        yield* Scope.close(scope, Exit.void);

        const afterShutdown = (yield* fs.readDirectory(dir))
          .filter((entry) => entry.endsWith(".cpuprofile"))
          .toSorted();
        const sequencesAfterShutdown = afterShutdown.map(
          (name) => ContinuousCpuProfiler.parseCpuProfileFilename(name)?.sequence,
        );
        // At 12:04:15, cutoff is 12:02:15 -> w2 (ends 12:02:00) pruned, w3/w4/w5 kept.
        assert.deepStrictEqual(sequencesAfterShutdown, [3, 4, 5]);
        assert.strictEqual(fake.events.at(-2), "stop:5");
        assert.strictEqual(fake.events.at(-1), "close");

        // Verify the flushed file is valid V8 CPU profile JSON.
        const finalRaw = yield* fs.readFileString(path.join(dir, afterShutdown.at(-1)!));
        const finalParsed = parseCpuProfile(finalRaw);
        assert.isDefined(finalParsed);
        assert.strictEqual(finalParsed.nodes[1]?.callFrame.functionName, "finalWork_5");
      }),
    );

    it.effect("degrades gracefully when the inspector session cannot start", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cpu-prof-unavail-" });
        const dir = path.join(root, "cpu-profiles");
        const fake = makeFakeDriver({ failStart: true });

        const service = yield* ContinuousCpuProfiler.ContinuousCpuProfiler.pipe(
          Effect.provide(
            ContinuousCpuProfiler.layerWith(
              {
                enabled: true,
                directory: dir,
                windowMs: 60_000,
                retentionMs: 3_600_000,
                samplingIntervalUs: 2_000,
              },
              Effect.succeed(fake.driver),
            ),
          ),
        );

        assert.isFalse(service.enabled);
        assert.isUndefined(yield* service.rotateNow);
      }),
    );
  });
});

describe("CpuProfileSummary", () => {
  it("merges multi-window profiles, deduplicates recursive inclusive time, and separates meta frames", () => {
    // Window 1: startup gap 150ms (timeDeltas[0], must NOT be attributed to sample 0!)
    // + root -> handler -> recurse -> recurse (leaf 20ms) + helper (leaf 10ms) + (idle) 50ms + (gc) 5ms + (program) 5ms
    const window1: CpuProfileData = {
      startTime: 0,
      endTime: 240_000,
      nodes: [
        {
          id: 1,
          callFrame: { functionName: "(root)", url: "", lineNumber: -1, columnNumber: -1 },
          children: [2, 6, 7, 8],
        },
        {
          id: 2,
          callFrame: {
            functionName: "handleRequest",
            url: "file:///workspace/apps/server/src/http.ts",
            lineNumber: 99,
            columnNumber: 2,
          },
          children: [3, 5],
        },
        {
          id: 3,
          callFrame: {
            functionName: "walkTree",
            url: "file:///workspace/apps/server/src/tree.ts",
            lineNumber: 19,
            columnNumber: 0,
          },
          children: [4],
        },
        {
          id: 4,
          callFrame: {
            functionName: "walkTree",
            url: "file:///workspace/apps/server/src/tree.ts",
            lineNumber: 19,
            columnNumber: 0,
          },
        },
        {
          id: 5,
          callFrame: {
            functionName: "serializeRow",
            url: "file:///workspace/apps/server/src/tree.ts",
            lineNumber: 49,
            columnNumber: 0,
          },
        },
        {
          id: 6,
          callFrame: { functionName: "(idle)", url: "", lineNumber: -1, columnNumber: -1 },
        },
        {
          id: 7,
          callFrame: {
            functionName: "(garbage collector)",
            url: "",
            lineNumber: -1,
            columnNumber: -1,
          },
        },
        {
          id: 8,
          callFrame: { functionName: "(program)", url: "", lineNumber: -1, columnNumber: -1 },
        },
      ],
      samples: [4, 4, 5, 6, 7, 8],
      // timeDeltas[0] = 150_000 (Profiler.start init delay); sample[i] duration is timeDeltas[i+1], last gets endTime - ts = 5_000.
      timeDeltas: [150_000, 10_000, 10_000, 10_000, 50_000, 5_000],
    };

    // Window 2: DIFFERENT node IDs, same functions: root -> handleRequest -> serializeRow (30ms) + (idle) 20ms
    const window2: CpuProfileData = {
      startTime: 100_000,
      endTime: 150_000,
      nodes: [
        {
          id: 10,
          callFrame: { functionName: "(root)", url: "", lineNumber: -1, columnNumber: -1 },
          children: [20, 30],
        },
        {
          id: 20,
          callFrame: {
            functionName: "handleRequest",
            url: "file:///workspace/apps/server/src/http.ts",
            lineNumber: 99,
            columnNumber: 2,
          },
          children: [21],
        },
        {
          id: 21,
          callFrame: {
            functionName: "serializeRow",
            url: "file:///workspace/apps/server/src/tree.ts",
            lineNumber: 49,
            columnNumber: 0,
          },
        },
        {
          id: 30,
          callFrame: { functionName: "(idle)", url: "", lineNumber: -1, columnNumber: -1 },
        },
      ],
      samples: [21, 21, 21, 30],
      timeDeltas: [0, 10_000, 10_000, 10_000],
    };

    const agg = makeCpuProfileAggregator();
    agg.addProfile(window1, { fileName: "w1.cpuprofile", startMs: 1_000, endMs: 61_000 });
    agg.addProfile(window2, { fileName: "w2.cpuprofile", startMs: 61_000, endMs: 121_000 });
    const summary = agg.finish(10);

    // Totals: sampled = 140ms, idle = 70ms (50%), active = 70ms (50%: JS 60ms, GC 5ms, program 5ms)
    assert.strictEqual(summary.windows.count, 2);
    assert.strictEqual(summary.windows.wallSpanMs, 120_000);
    assert.strictEqual(summary.totals.samples, 10);
    assert.strictEqual(summary.totals.sampledMs, 140);
    assert.strictEqual(summary.totals.activeMs, 70);
    assert.strictEqual(summary.totals.activePercentOfSampled, 50);
    assert.strictEqual(summary.totals.jsActiveMs, 60);
    assert.strictEqual(summary.totals.gcMs, 5);
    assert.strictEqual(summary.totals.programMs, 5);
    assert.strictEqual(summary.totals.idleMs, 70);
    assert.strictEqual(summary.totals.idlePercentOfSampled, 50);

    // Top by self: serializeRow (40ms across both windows) > walkTree (20ms) > (garbage collector) / (program) (5ms each)
    assert.deepStrictEqual(
      summary.topBySelf.map((fn) => [fn.functionName, fn.selfMs, fn.totalMs, fn.line]),
      [
        ["serializeRow", 40, 40, 50],
        ["walkTree", 20, 20, 20],
        ["(garbage collector)", 5, 5, null],
        ["(program)", 5, 5, null],
      ],
    );

    // Top by total: handleRequest (60ms inclusive, 0ms self) > serializeRow (40ms) > walkTree (20ms — NOT 40ms despite recursion!)
    assert.deepStrictEqual(
      summary.topByTotal.map((fn) => [fn.functionName, fn.totalMs, fn.selfMs]),
      [
        ["handleRequest", 60, 0],
        ["serializeRow", 40, 40],
        ["walkTree", 20, 20],
        ["(garbage collector)", 5, 5],
        ["(program)", 5, 5],
      ],
    );

    // Caller & call-path context for serializeRow
    const serializeRow = summary.topBySelf[0]!;
    assert.strictEqual(serializeRow.topCallers[0]?.functionName, "handleRequest");
    assert.strictEqual(serializeRow.topCallers[0]?.totalMs, 40);
    assert.strictEqual(serializeRow.topCallers[0]?.percentOfFunction, 100);
    assert.include(serializeRow.topCallPaths[0]?.path ?? "", "handleRequest");
    assert.include(serializeRow.topCallPaths[0]?.path ?? "", "serializeRow");

    // Recursive walkTree must still credit its external caller handleRequest.
    const walkTree = summary.topBySelf[1]!;
    const walkTreeExternalCaller = walkTree.topCallers.find(
      (caller) => caller.functionName === "handleRequest",
    );
    assert.isDefined(walkTreeExternalCaller);
    assert.strictEqual(walkTreeExternalCaller.totalMs, 20);
    assert.strictEqual(walkTreeExternalCaller.percentOfFunction, 100);

    // Human-readable formatter includes coverage, breakdown, and both tables.
    const formatted = formatCpuProfileSummary(summary, 10);
    assert.include(formatted, "2 windows covering");
    assert.include(formatted, "Top functions by self time:");
    assert.include(formatted, "Top functions by total (inclusive) time:");
    assert.include(formatted, "serializeRow");
    assert.include(formatted, "handleRequest");
  });

  it("falls back to hitCount when samples/timeDeltas are absent", () => {
    const agg = makeCpuProfileAggregator();
    agg.addProfile({
      startTime: 0,
      endTime: 100_000,
      nodes: [
        {
          id: 1,
          callFrame: { functionName: "(root)", url: "", lineNumber: -1, columnNumber: -1 },
          hitCount: 0,
          children: [2, 3],
        },
        {
          id: 2,
          callFrame: {
            functionName: "parsePayload",
            url: "file:///repo/apps/server/src/codec.ts",
            lineNumber: 9,
            columnNumber: 0,
          },
          hitCount: 3,
        },
        {
          id: 3,
          callFrame: { functionName: "(idle)", url: "", lineNumber: -1, columnNumber: -1 },
          hitCount: 1,
        },
      ],
    });
    const summary = agg.finish(5);
    assert.strictEqual(summary.totals.samples, 4);
    assert.strictEqual(summary.totals.activeMs, 75);
    assert.strictEqual(summary.totals.idleMs, 25);
    assert.strictEqual(summary.topBySelf[0]?.functionName, "parsePayload");
    assert.strictEqual(summary.topBySelf[0]?.selfMs, 75);
  });

  it.layer(NodeServices.layer)("directory window filtering and CLI summary", (it) => {
    it.effect(
      "filters by --since, skips corrupt files, and outputs valid JSON via `wino profile summary`",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cpu-prof-summary-" });

          const nowMs = Date.UTC(2027, 0, 1, 14, 0, 0);
          yield* TestClock.setTime(nowMs);

          // Old window (outside 60m)
          const oldName = ContinuousCpuProfiler.formatCpuProfileFilename({
            startMs: nowMs - 120 * 60_000,
            endMs: nowMs - 119 * 60_000,
            pid: 100,
            sequence: 1,
          });
          yield* fs.writeFileString(
            path.join(dir, oldName),
            encodeJson(makeSampleProfile({ hotFnName: "tooOldWork", hotUs: 50_000, idleUs: 0 })),
          );

          // Recent window 1 (inside 60m)
          const recent1 = ContinuousCpuProfiler.formatCpuProfileFilename({
            startMs: nowMs - 10 * 60_000,
            endMs: nowMs - 9 * 60_000,
            pid: 100,
            sequence: 2,
          });
          yield* fs.writeFileString(
            path.join(dir, recent1),
            encodeJson(makeSampleProfile({ hotFnName: "recentHot", hotUs: 12_000, idleUs: 8_000 })),
          );

          // Recent window 2 (inside 60m)
          const recent2 = ContinuousCpuProfiler.formatCpuProfileFilename({
            startMs: nowMs - 2 * 60_000,
            endMs: nowMs - 1 * 60_000,
            pid: 100,
            sequence: 3,
          });
          yield* fs.writeFileString(
            path.join(dir, recent2),
            encodeJson(makeSampleProfile({ hotFnName: "recentHot", hotUs: 18_000, idleUs: 2_000 })),
          );

          // Corrupt recent file
          const corrupt = ContinuousCpuProfiler.formatCpuProfileFilename({
            startMs: nowMs - 60_000,
            endMs: nowMs,
            pid: 100,
            sequence: 4,
          });
          yield* fs.writeFileString(path.join(dir, corrupt), "{not valid json");

          const summary = yield* summarizeCpuProfileDirectory({
            directory: dir,
            nowMs,
            since: Duration.minutes(60),
            limit: 10,
          });

          assert.strictEqual(summary.windows.count, 2);
          assert.strictEqual(summary.windows.skippedCount, 1);
          assert.strictEqual(summary.totals.activeMs, 30);
          assert.strictEqual(summary.totals.idleMs, 10);
          assert.strictEqual(summary.topBySelf[0]?.functionName, "recentHot");
          assert.strictEqual(summary.topBySelf[0]?.selfMs, 30);

          // Exercise CLI command with --json
          const cliLayer = Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            NetService.layer,
            FetchHttpClient.layer,
            Layer.fresh(TestConsole.layer),
          );
          const cliOutput = yield* Effect.gen(function* () {
            yield* runCliWith(["profile", "summary", "--dir", dir, "--since", "60m", "--json"], {
              version: "0.0.0",
            });
            return (yield* TestConsole.logLines).map(String).join("\n");
          }).pipe(Effect.provide(cliLayer));

          // SAFETY: `wino profile summary --json` serializes the exact `CpuProfileSummaryResult` object.
          const parsedJson = decodeJson(cliOutput) as typeof summary;
          assert.strictEqual(parsedJson.windows.count, 2);
          assert.strictEqual(parsedJson.windows.skippedCount, 1);
          assert.strictEqual(parsedJson.topBySelf[0]?.functionName, "recentHot");
          assert.strictEqual(parsedJson.topBySelf[0]?.selfMs, 30);
        }),
    );
  });
});
