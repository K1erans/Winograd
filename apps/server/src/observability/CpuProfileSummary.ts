import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { parseCpuProfileFilename } from "./ContinuousCpuProfiler.ts";

export interface CpuProfileCallFrame {
  readonly functionName: string;
  readonly scriptId?: string;
  readonly url: string;
  readonly lineNumber: number;
  readonly columnNumber: number;
}

export interface CpuProfileNode {
  readonly id: number;
  readonly callFrame: CpuProfileCallFrame;
  readonly hitCount?: number;
  readonly children?: ReadonlyArray<number>;
}

export interface CpuProfileData {
  readonly nodes: ReadonlyArray<CpuProfileNode>;
  readonly startTime: number;
  readonly endTime: number;
  readonly samples?: ReadonlyArray<number>;
  readonly timeDeltas?: ReadonlyArray<number>;
}

export type CpuFunctionCategory = "js" | "program" | "gc";

export interface CpuCallerSummary {
  readonly functionName: string;
  readonly url: string;
  readonly line: number | null;
  readonly totalMs: number;
  readonly percentOfFunction: number;
}

export interface CpuCallPathSummary {
  readonly path: string;
  readonly selfMs: number;
  readonly percentOfFunction: number;
}

export interface CpuFunctionSummary {
  readonly functionName: string;
  readonly url: string;
  readonly line: number | null;
  readonly column: number | null;
  readonly category: CpuFunctionCategory;
  readonly selfMs: number;
  readonly selfPercentOfActive: number;
  readonly totalMs: number;
  readonly totalPercentOfActive: number;
  readonly selfSamples: number;
  readonly totalSamples: number;
  readonly topCallers: ReadonlyArray<CpuCallerSummary>;
  readonly topCallPaths: ReadonlyArray<CpuCallPathSummary>;
}

export interface CpuWindowFileSummary {
  readonly fileName: string;
  readonly startIso: string | null;
  readonly endIso: string | null;
  readonly profileSpanMs: number;
  readonly samples: number;
  readonly activeMs: number;
  readonly idleMs: number;
}

export interface CpuProfileSummaryResult {
  readonly directory?: string;
  readonly directoryExists: boolean;
  readonly sinceMs: number | null;
  readonly windows: {
    readonly count: number;
    readonly skippedCount: number;
    readonly firstStartIso: string | null;
    readonly lastEndIso: string | null;
    readonly wallSpanMs: number;
    readonly profileSpanMs: number;
    readonly files: ReadonlyArray<CpuWindowFileSummary>;
  };
  readonly totals: {
    readonly samples: number;
    readonly sampledMs: number;
    readonly activeMs: number;
    readonly activePercentOfSampled: number;
    readonly jsActiveMs: number;
    readonly jsActivePercentOfActive: number;
    readonly programMs: number;
    readonly programPercentOfActive: number;
    readonly gcMs: number;
    readonly gcPercentOfActive: number;
    readonly idleMs: number;
    readonly idlePercentOfSampled: number;
  };
  readonly totalUniqueFunctions: number;
  readonly topBySelf: ReadonlyArray<CpuFunctionSummary>;
  readonly topByTotal: ReadonlyArray<CpuFunctionSummary>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

const round1 = (value: number): number => Math.round(value * 10) / 10;
const round2 = (value: number): number => Math.round(value * 100) / 100;
const usToMs = (us: number): number => round2(us / 1_000);
const percentOf = (part: number, whole: number): number =>
  whole > 0 ? round2((part / whole) * 100) : 0;

export function parseCpuProfile(raw: string): CpuProfileData | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;
  if (
    !Array.isArray(parsed.nodes) ||
    !isFiniteNumber(parsed.startTime) ||
    !isFiniteNumber(parsed.endTime)
  ) {
    return undefined;
  }

  const nodes: Array<CpuProfileNode> = [];
  for (const rawNode of parsed.nodes) {
    if (!isRecord(rawNode) || !isFiniteNumber(rawNode.id) || !isRecord(rawNode.callFrame)) {
      return undefined;
    }
    const cf = rawNode.callFrame;
    if (
      typeof cf.functionName !== "string" ||
      typeof cf.url !== "string" ||
      !isFiniteNumber(cf.lineNumber) ||
      !isFiniteNumber(cf.columnNumber)
    ) {
      return undefined;
    }
    if (rawNode.hitCount !== undefined && !isFiniteNumber(rawNode.hitCount)) {
      return undefined;
    }
    let children: Array<number> | undefined;
    if (rawNode.children !== undefined) {
      if (!Array.isArray(rawNode.children) || !rawNode.children.every(isFiniteNumber)) {
        return undefined;
      }
      children = rawNode.children;
    }
    nodes.push({
      id: rawNode.id,
      callFrame: {
        functionName: cf.functionName,
        ...(typeof cf.scriptId === "string" ? { scriptId: cf.scriptId } : {}),
        url: cf.url,
        lineNumber: cf.lineNumber,
        columnNumber: cf.columnNumber,
      },
      ...(rawNode.hitCount === undefined ? {} : { hitCount: rawNode.hitCount }),
      ...(children === undefined ? {} : { children }),
    });
  }

  let samples: Array<number> | undefined;
  if (parsed.samples !== undefined) {
    if (!Array.isArray(parsed.samples) || !parsed.samples.every(isFiniteNumber)) {
      return undefined;
    }
    samples = parsed.samples;
  }

  let timeDeltas: Array<number> | undefined;
  if (parsed.timeDeltas !== undefined) {
    if (!Array.isArray(parsed.timeDeltas) || !parsed.timeDeltas.every(isFiniteNumber)) {
      return undefined;
    }
    timeDeltas = parsed.timeDeltas;
  }

  return {
    nodes,
    startTime: parsed.startTime,
    endTime: parsed.endTime,
    ...(samples === undefined ? {} : { samples }),
    ...(timeDeltas === undefined ? {} : { timeDeltas }),
  };
}

type FrameClass = "root" | "idle" | CpuFunctionCategory;

function classifyFrame(frame: CpuProfileCallFrame): FrameClass {
  if (frame.url === "") {
    if (frame.functionName === "(root)") return "root";
    if (frame.functionName === "(idle)") return "idle";
    if (frame.functionName === "(program)") return "program";
    if (frame.functionName === "(garbage collector)") return "gc";
  }
  return "js";
}

interface FunctionIdentity {
  readonly key: string;
  readonly functionName: string;
  readonly url: string;
  readonly line: number | null;
  readonly column: number | null;
  readonly category: CpuFunctionCategory;
}

function toFunctionIdentity(
  frame: CpuProfileCallFrame,
  category: CpuFunctionCategory,
): FunctionIdentity {
  const functionName = frame.functionName.length > 0 ? frame.functionName : "(anonymous)";
  const line = frame.lineNumber >= 0 ? frame.lineNumber + 1 : null;
  const column = frame.columnNumber >= 0 ? frame.columnNumber + 1 : null;
  return {
    key: `${functionName}\0${frame.url}\0${line ?? -1}\0${column ?? -1}`,
    functionName,
    url: frame.url,
    line,
    column,
    category,
  };
}

function formatShortLocation(url: string, line: number | null): string {
  if (url.length === 0) return "";
  const withoutScheme = url.startsWith("file://") ? url.slice("file://".length) : url;
  const normalized = withoutScheme.replaceAll("\\", "/");
  const markers = ["/apps/", "/packages/", "/node_modules/"];
  let displayPath = normalized;
  for (const marker of markers) {
    const idx = normalized.lastIndexOf(marker);
    if (idx >= 0) {
      displayPath = normalized.slice(idx + 1);
      break;
    }
  }
  if (displayPath === normalized) {
    const parts = normalized.split("/").filter((part) => part.length > 0);
    if (parts.length > 3) {
      displayPath = parts.slice(-3).join("/");
    }
  }
  return line === null ? displayPath : `${displayPath}:${line}`;
}

const formatCallPathFrame = (identity: FunctionIdentity): string => {
  const loc = formatShortLocation(identity.url, identity.line);
  return loc.length > 0 ? `${identity.functionName} (${loc})` : identity.functionName;
};

interface MutableFunctionStats {
  readonly identity: FunctionIdentity;
  selfTimeUs: number;
  totalTimeUs: number;
  selfSamples: number;
  totalSamples: number;
  readonly callers: Map<
    string,
    {
      readonly functionName: string;
      readonly url: string;
      readonly line: number | null;
      totalTimeUs: number;
    }
  >;
  readonly callPaths: Map<string, number>;
}

const MAX_CALL_PATH_FRAMES = 4;
const MAX_TOP_CALLERS = 3;
const MAX_TOP_CALL_PATHS = 3;

export function makeCpuProfileAggregator(options?: {
  readonly directory?: string;
  readonly directoryExists?: boolean;
  readonly sinceMs?: number | null;
}) {
  const functions = new Map<string, MutableFunctionStats>();
  const files: Array<CpuWindowFileSummary> = [];
  let windowCount = 0;
  let skippedCount = 0;
  let firstStartMs: number | undefined;
  let lastEndMs: number | undefined;
  let profileSpanUs = 0;
  let totalSamples = 0;
  let sampledTimeUs = 0;
  let idleTimeUs = 0;
  let programTimeUs = 0;
  let gcTimeUs = 0;
  let jsActiveTimeUs = 0;

  const getOrCreateFunction = (identity: FunctionIdentity): MutableFunctionStats => {
    let stats = functions.get(identity.key);
    if (!stats) {
      stats = {
        identity,
        selfTimeUs: 0,
        totalTimeUs: 0,
        selfSamples: 0,
        totalSamples: 0,
        callers: new Map(),
        callPaths: new Map(),
      };
      functions.set(identity.key, stats);
    }
    return stats;
  };

  const addSkippedFile = () => {
    skippedCount += 1;
  };

  const addProfile = (
    profile: CpuProfileData,
    meta?: {
      readonly fileName?: string;
      readonly startMs?: number;
      readonly endMs?: number;
    },
  ) => {
    windowCount += 1;
    const spanUs = Math.max(0, profile.endTime - profile.startTime);
    profileSpanUs += spanUs;

    if (meta?.startMs !== undefined) {
      firstStartMs =
        firstStartMs === undefined ? meta.startMs : Math.min(firstStartMs, meta.startMs);
    }
    if (meta?.endMs !== undefined) {
      lastEndMs = lastEndMs === undefined ? meta.endMs : Math.max(lastEndMs, meta.endMs);
    }

    const nodeById = new Map<number, CpuProfileNode>();
    const parentById = new Map<number, number>();
    for (const node of profile.nodes) {
      nodeById.set(node.id, node);
    }
    for (const node of profile.nodes) {
      if (!node.children) continue;
      for (const childId of node.children) {
        if (!parentById.has(childId)) {
          parentById.set(childId, node.id);
        }
      }
    }

    const nodeSelfUs = new Map<number, number>();
    const nodeSampleCount = new Map<number, number>();

    if (
      profile.samples !== undefined &&
      profile.timeDeltas !== undefined &&
      profile.samples.length > 0 &&
      profile.timeDeltas.length > 0
    ) {
      // V8's timeDeltas[0] is the Profiler.start init gap before sample[0], so attribute
      // timeDeltas[i + 1] to sample[i] (and endTime - lastTimestamp to the final sample).
      const len = Math.min(profile.samples.length, profile.timeDeltas.length);
      let timestampUs = profile.startTime;
      for (let i = 0; i < len; i += 1) {
        timestampUs += Math.max(0, profile.timeDeltas[i]!);
        const nodeId = profile.samples[i]!;
        const durationUs =
          i + 1 < len
            ? Math.max(0, profile.timeDeltas[i + 1]!)
            : Math.max(0, profile.endTime - timestampUs);
        nodeSelfUs.set(nodeId, (nodeSelfUs.get(nodeId) ?? 0) + durationUs);
        nodeSampleCount.set(nodeId, (nodeSampleCount.get(nodeId) ?? 0) + 1);
      }
    } else {
      let totalHits = 0;
      for (const node of profile.nodes) {
        if (node.hitCount !== undefined && node.hitCount > 0) {
          totalHits += node.hitCount;
        }
      }
      if (totalHits > 0) {
        const avgUs = spanUs / totalHits;
        for (const node of profile.nodes) {
          if (node.hitCount !== undefined && node.hitCount > 0) {
            nodeSelfUs.set(node.id, node.hitCount * avgUs);
            nodeSampleCount.set(node.id, node.hitCount);
          }
        }
      }
    }

    let windowSamples = 0;
    let windowActiveUs = 0;
    let windowIdleUs = 0;

    for (const [nodeId, sampleCount] of nodeSampleCount) {
      const selfUs = nodeSelfUs.get(nodeId) ?? 0;
      const leafNode = nodeById.get(nodeId);
      if (!leafNode) continue;

      windowSamples += sampleCount;
      totalSamples += sampleCount;

      const leafClass = classifyFrame(leafNode.callFrame);
      if (leafClass === "root") continue;

      sampledTimeUs += selfUs;
      if (leafClass === "idle") {
        idleTimeUs += selfUs;
        windowIdleUs += selfUs;
        continue;
      }

      windowActiveUs += selfUs;
      if (leafClass === "program") {
        programTimeUs += selfUs;
      } else if (leafClass === "gc") {
        gcTimeUs += selfUs;
      } else {
        jsActiveTimeUs += selfUs;
      }

      // Build ancestor stack from leaf up to (excluding) root/idle, guarding against cycles.
      const stack: Array<FunctionIdentity> = [];
      const visitedNodeIds = new Set<number>();
      let cursor: number | undefined = nodeId;
      while (cursor !== undefined && !visitedNodeIds.has(cursor)) {
        visitedNodeIds.add(cursor);
        const current = nodeById.get(cursor);
        if (!current) break;
        const frameClass = classifyFrame(current.callFrame);
        if (frameClass === "root" || frameClass === "idle") break;
        stack.push(toFunctionIdentity(current.callFrame, frameClass));
        cursor = parentById.get(cursor);
      }

      if (stack.length === 0) continue;

      const leafStats = getOrCreateFunction(stack[0]!);
      leafStats.selfTimeUs += selfUs;
      leafStats.selfSamples += sampleCount;

      const callPath = stack
        .slice(0, MAX_CALL_PATH_FRAMES)
        .toReversed()
        .map(formatCallPathFrame)
        .join(" -> ");
      leafStats.callPaths.set(callPath, (leafStats.callPaths.get(callPath) ?? 0) + selfUs);

      // Deduplicate inclusive totals and caller edges separately so recursive functions
      // do not double-count total time while still crediting external callers.
      const seenKeys = new Set<string>();
      const seenCallerEdges = new Set<string>();
      for (let idx = 0; idx < stack.length; idx += 1) {
        const frame = stack[idx]!;
        const stats = getOrCreateFunction(frame);
        if (!seenKeys.has(frame.key)) {
          seenKeys.add(frame.key);
          stats.totalTimeUs += selfUs;
          stats.totalSamples += sampleCount;
        }

        const caller = stack[idx + 1];
        if (caller !== undefined) {
          const edgeKey = `${frame.key}\0${caller.key}`;
          if (!seenCallerEdges.has(edgeKey)) {
            seenCallerEdges.add(edgeKey);
            const existingCaller = stats.callers.get(caller.key);
            if (existingCaller) {
              existingCaller.totalTimeUs += selfUs;
            } else {
              stats.callers.set(caller.key, {
                functionName: caller.functionName,
                url: caller.url,
                line: caller.line,
                totalTimeUs: selfUs,
              });
            }
          }
        }
      }
    }

    if (meta?.fileName !== undefined) {
      files.push({
        fileName: meta.fileName,
        startIso:
          meta.startMs === undefined ? null : DateTime.formatIso(DateTime.makeUnsafe(meta.startMs)),
        endIso:
          meta.endMs === undefined ? null : DateTime.formatIso(DateTime.makeUnsafe(meta.endMs)),
        profileSpanMs: usToMs(spanUs),
        samples: windowSamples,
        activeMs: usToMs(windowActiveUs),
        idleMs: usToMs(windowIdleUs),
      });
    }
  };

  const finish = (limit = 25): CpuProfileSummaryResult => {
    const activeTimeUs = jsActiveTimeUs + programTimeUs + gcTimeUs;

    const toSummary = (stats: MutableFunctionStats): CpuFunctionSummary => {
      const topCallers: ReadonlyArray<CpuCallerSummary> = [...stats.callers.values()]
        .toSorted(
          (left, right) =>
            right.totalTimeUs - left.totalTimeUs ||
            left.functionName.localeCompare(right.functionName),
        )
        .slice(0, MAX_TOP_CALLERS)
        .map((caller) => ({
          functionName: caller.functionName,
          url: caller.url,
          line: caller.line,
          totalMs: usToMs(caller.totalTimeUs),
          percentOfFunction: percentOf(caller.totalTimeUs, stats.totalTimeUs),
        }));

      const topCallPaths: ReadonlyArray<CpuCallPathSummary> = [...stats.callPaths.entries()]
        .toSorted((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
        .slice(0, MAX_TOP_CALL_PATHS)
        .map(([callPath, pathSelfUs]) => ({
          path: callPath,
          selfMs: usToMs(pathSelfUs),
          percentOfFunction: percentOf(pathSelfUs, stats.selfTimeUs),
        }));

      return {
        functionName: stats.identity.functionName,
        url: stats.identity.url,
        line: stats.identity.line,
        column: stats.identity.column,
        category: stats.identity.category,
        selfMs: usToMs(stats.selfTimeUs),
        selfPercentOfActive: percentOf(stats.selfTimeUs, activeTimeUs),
        totalMs: usToMs(stats.totalTimeUs),
        totalPercentOfActive: percentOf(stats.totalTimeUs, activeTimeUs),
        selfSamples: stats.selfSamples,
        totalSamples: stats.totalSamples,
        topCallers,
        topCallPaths,
      };
    };

    const allFunctions = [...functions.values()];

    const topBySelf = allFunctions
      .filter((entry) => entry.selfTimeUs > 0 || entry.selfSamples > 0)
      .toSorted(
        (left, right) =>
          right.selfTimeUs - left.selfTimeUs ||
          right.totalTimeUs - left.totalTimeUs ||
          left.identity.functionName.localeCompare(right.identity.functionName) ||
          left.identity.url.localeCompare(right.identity.url),
      )
      .slice(0, limit)
      .map(toSummary);

    const topByTotal = allFunctions
      .filter((entry) => entry.totalTimeUs > 0 || entry.totalSamples > 0)
      .toSorted(
        (left, right) =>
          right.totalTimeUs - left.totalTimeUs ||
          right.selfTimeUs - left.selfTimeUs ||
          left.identity.functionName.localeCompare(right.identity.functionName) ||
          left.identity.url.localeCompare(right.identity.url),
      )
      .slice(0, limit)
      .map(toSummary);

    const wallSpanMs =
      firstStartMs !== undefined && lastEndMs !== undefined
        ? Math.max(0, lastEndMs - firstStartMs)
        : usToMs(profileSpanUs);

    return {
      ...(options?.directory === undefined ? {} : { directory: options.directory }),
      directoryExists: options?.directoryExists ?? true,
      sinceMs: options?.sinceMs ?? null,
      windows: {
        count: windowCount,
        skippedCount,
        firstStartIso:
          firstStartMs === undefined ? null : DateTime.formatIso(DateTime.makeUnsafe(firstStartMs)),
        lastEndIso:
          lastEndMs === undefined ? null : DateTime.formatIso(DateTime.makeUnsafe(lastEndMs)),
        wallSpanMs,
        profileSpanMs: usToMs(profileSpanUs),
        files,
      },
      totals: {
        samples: totalSamples,
        sampledMs: usToMs(sampledTimeUs),
        activeMs: usToMs(activeTimeUs),
        activePercentOfSampled: percentOf(activeTimeUs, sampledTimeUs),
        jsActiveMs: usToMs(jsActiveTimeUs),
        jsActivePercentOfActive: percentOf(jsActiveTimeUs, activeTimeUs),
        programMs: usToMs(programTimeUs),
        programPercentOfActive: percentOf(programTimeUs, activeTimeUs),
        gcMs: usToMs(gcTimeUs),
        gcPercentOfActive: percentOf(gcTimeUs, activeTimeUs),
        idleMs: usToMs(idleTimeUs),
        idlePercentOfSampled: percentOf(idleTimeUs, sampledTimeUs),
      },
      totalUniqueFunctions: allFunctions.length,
      topBySelf,
      topByTotal,
    };
  };

  return { addProfile, addSkippedFile, finish };
}

export const summarizeCpuProfileDirectory = Effect.fn("CpuProfileSummary.summarizeDirectory")(
  function* (input: {
    readonly directory: string;
    readonly nowMs: number;
    readonly since?: Duration.Duration;
    readonly limit: number;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const sinceMs =
      input.since !== undefined && Duration.isFinite(input.since)
        ? Duration.toMillis(input.since)
        : null;
    const cutoffMs = sinceMs !== null ? input.nowMs - sinceMs : -Infinity;
    const untilMs = input.nowMs + 1;

    const exists = yield* fs.exists(input.directory).pipe(Effect.orElseSucceed(() => false));
    if (!exists) {
      return makeCpuProfileAggregator({
        directory: input.directory,
        directoryExists: false,
        sinceMs,
      }).finish(input.limit);
    }

    const entries = yield* fs.readDirectory(input.directory);
    const profileFiles = entries
      .filter((entry) => entry.endsWith(".cpuprofile") && !entry.startsWith("."))
      .toSorted((left, right) => left.localeCompare(right));

    const aggregator = makeCpuProfileAggregator({
      directory: input.directory,
      directoryExists: true,
      sinceMs,
    });

    for (const fileName of profileFiles) {
      const fullPath = path.join(input.directory, fileName);
      const parsedName = parseCpuProfileFilename(fileName);
      let startMs = parsedName?.startMs;
      let endMs = parsedName?.endMs;

      if (endMs === undefined) {
        const stat = yield* fs.stat(fullPath).pipe(Effect.option);
        if (Option.isSome(stat) && Option.isSome(stat.value.mtime)) {
          endMs = stat.value.mtime.value.getTime();
        }
      }

      if (endMs !== undefined && endMs < cutoffMs) continue;
      if (startMs !== undefined && startMs > untilMs) continue;

      const raw = yield* fs.readFileString(fullPath).pipe(Effect.option);
      if (Option.isNone(raw)) {
        aggregator.addSkippedFile();
        continue;
      }

      const profile = parseCpuProfile(raw.value);
      if (profile === undefined) {
        aggregator.addSkippedFile();
        continue;
      }

      if (startMs === undefined && endMs !== undefined) {
        const spanMs = Math.round(Math.max(0, profile.endTime - profile.startTime) / 1_000);
        startMs = Math.max(0, endMs - spanMs);
      }

      aggregator.addProfile(profile, {
        fileName,
        ...(startMs === undefined ? {} : { startMs }),
        ...(endMs === undefined ? {} : { endMs }),
      });
    }

    return aggregator.finish(input.limit);
  },
);

const formatDurationMs = (ms: number): string => {
  if (ms < 1_000) return `${round1(ms)}ms`;
  if (ms < 60_000) return `${round1(ms / 1_000)}s`;
  return `${round1(ms / 60_000)}m`;
};

const formatPercent = (value: number): string => `${value.toFixed(1)}%`;

const formatTable = (
  rows: ReadonlyArray<ReadonlyArray<string>>,
  rightAlignColumns: ReadonlySet<number>,
) => {
  const widths = rows[0]!.map((_, column) =>
    rows.reduce((max, row) => Math.max(max, row[column]!.length), 0),
  );
  return rows.map((row) =>
    row
      .map((cell, column) =>
        rightAlignColumns.has(column)
          ? cell.padStart(widths[column]!)
          : cell.padEnd(widths[column]!),
      )
      .join("  "),
  );
};

const formatTopCallerCell = (entry: CpuFunctionSummary): string => {
  const caller = entry.topCallers[0];
  if (!caller) return "-";
  const loc = formatShortLocation(caller.url, caller.line);
  const label = loc.length > 0 ? `${caller.functionName} (${loc})` : caller.functionName;
  return `${label} ${formatPercent(caller.percentOfFunction)}`;
};

export function formatCpuProfileSummary(summary: CpuProfileSummaryResult, limit: number): string {
  const lines: Array<string> = [];
  const { windows, totals } = summary;
  const spanLabel =
    windows.firstStartIso && windows.lastEndIso
      ? `${windows.firstStartIso} to ${windows.lastEndIso} (${formatDurationMs(windows.wallSpanMs)})`
      : formatDurationMs(windows.profileSpanMs);

  lines.push(
    `${windows.count} ${windows.count === 1 ? "window" : "windows"} covering ${spanLabel} | ${totals.samples} samples`,
  );
  if (windows.skippedCount > 0) {
    lines.push(
      `Skipped ${windows.skippedCount} unreadable or invalid ${windows.skippedCount === 1 ? "file" : "files"}.`,
    );
  }

  lines.push(
    `Sampled: ${formatDurationMs(totals.sampledMs)} | Active CPU: ${formatDurationMs(totals.activeMs)} (${formatPercent(totals.activePercentOfSampled)}) | Idle: ${formatDurationMs(totals.idleMs)} (${formatPercent(totals.idlePercentOfSampled)})`,
  );
  lines.push(
    `Active breakdown: JS ${formatDurationMs(totals.jsActiveMs)} (${formatPercent(totals.jsActivePercentOfActive)}) | (program) ${formatDurationMs(totals.programMs)} (${formatPercent(totals.programPercentOfActive)}) | (garbage collector) ${formatDurationMs(totals.gcMs)} (${formatPercent(totals.gcPercentOfActive)})`,
  );

  const rightAlign = new Set([0, 1, 2, 3, 4, 5]);

  if (summary.topBySelf.length > 0) {
    lines.push("", "Top functions by self time:");
    const rows: Array<ReadonlyArray<string>> = [
      ["#", "self", "self%", "total", "total%", "samples", "function", "location", "top caller"],
      ...summary.topBySelf
        .slice(0, limit)
        .map((entry, idx) => [
          String(idx + 1),
          formatDurationMs(entry.selfMs),
          formatPercent(entry.selfPercentOfActive),
          formatDurationMs(entry.totalMs),
          formatPercent(entry.totalPercentOfActive),
          String(entry.selfSamples),
          entry.functionName,
          formatShortLocation(entry.url, entry.line) || "-",
          formatTopCallerCell(entry),
        ]),
    ];
    lines.push(...formatTable(rows, rightAlign));
  }

  if (summary.topByTotal.length > 0) {
    lines.push("", "Top functions by total (inclusive) time:");
    const rows: Array<ReadonlyArray<string>> = [
      ["#", "total", "total%", "self", "self%", "samples", "function", "location", "top caller"],
      ...summary.topByTotal
        .slice(0, limit)
        .map((entry, idx) => [
          String(idx + 1),
          formatDurationMs(entry.totalMs),
          formatPercent(entry.totalPercentOfActive),
          formatDurationMs(entry.selfMs),
          formatPercent(entry.selfPercentOfActive),
          String(entry.totalSamples),
          entry.functionName,
          formatShortLocation(entry.url, entry.line) || "-",
          formatTopCallerCell(entry),
        ]),
    ];
    lines.push(...formatTable(rows, rightAlign));
  }

  const hiddenCount = summary.totalUniqueFunctions - limit;
  if (hiddenCount > 0) {
    lines.push(
      "",
      `${hiddenCount} more ${hiddenCount === 1 ? "function" : "functions"}. Use --limit to show more.`,
    );
  }

  return lines.join("\n");
}
