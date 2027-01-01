import type * as NodeInspectorPromises from "node:inspector/promises";

import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";

const DEFAULT_CPU_PROFILE_WINDOW_MS = 60_000;
const DEFAULT_CPU_PROFILE_RETENTION_MS = 60 * 60_000;
const DEFAULT_CPU_PROFILE_SAMPLING_INTERVAL_US = 2_000;

const MIN_CPU_PROFILE_WINDOW_MS = 1_000;
const MIN_CPU_PROFILE_SAMPLING_INTERVAL_US = 100;
const CPU_PROFILE_EXTENSION = ".cpuprofile";

const CPU_PROFILE_FILENAME_PATTERN =
  /^cpu-(?<start>\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.\d{3}Z)_(?<end>\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.\d{3}Z)_pid(?<pid>\d+)_w(?<sequence>\d+)\.cpuprofile$/;

const CPU_PROFILE_TMP_FILENAME_PATTERN =
  /^\.cpu-(?<start>\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.\d{3}Z)_(?<end>\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.\d{3}Z)_pid(?<pid>\d+)_w(?<sequence>\d+)\.cpuprofile\.tmp$/;

export const cpuProfileDirConfig = Config.String("T3CODE_CPU_PROFILE_DIR").pipe(
  Config.option,
  Config.map(Option.getOrUndefined),
);

const ContinuousCpuProfilerEnvConfig = Config.all({
  enabled: Config.Boolean("T3CODE_CONTINUOUS_CPU_PROFILE").pipe(Config.withDefault(false)),
  directory: cpuProfileDirConfig,
  windowMs: Config.Int("T3CODE_CPU_PROFILE_WINDOW_MS").pipe(
    Config.withDefault(DEFAULT_CPU_PROFILE_WINDOW_MS),
  ),
  retentionMs: Config.Int("T3CODE_CPU_PROFILE_RETENTION_MS").pipe(
    Config.withDefault(DEFAULT_CPU_PROFILE_RETENTION_MS),
  ),
  samplingIntervalUs: Config.Int("T3CODE_CPU_PROFILE_SAMPLING_INTERVAL_US").pipe(
    Config.withDefault(DEFAULT_CPU_PROFILE_SAMPLING_INTERVAL_US),
  ),
});

export type V8CpuProfile = NodeInspectorPromises.Profiler.Profile;

const encodeProfileJson = Schema.encodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

export class CpuProfilerSessionError extends Schema.TaggedError<CpuProfilerSessionError>()(
  "CpuProfilerSessionError",
  {
    operation: Schema.Literals(["start", "stop", "restart"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `CPU profiler session failed during ${this.operation}.`;
  }
}

export class CpuProfilerWriteError extends Schema.TaggedError<CpuProfilerWriteError>()(
  "CpuProfilerWriteError",
  {
    path: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Could not write CPU profile window to ${this.path}.`;
  }
}

export type CpuProfilerError = CpuProfilerSessionError | CpuProfilerWriteError;

export interface CpuProfilerDriver {
  readonly start: (samplingIntervalUs: number) => Effect.Effect<void, CpuProfilerSessionError>;
  readonly restart: Effect.Effect<V8CpuProfile, CpuProfilerSessionError>;
  readonly stop: Effect.Effect<V8CpuProfile, CpuProfilerSessionError>;
  readonly close: Effect.Effect<void>;
}

export interface ContinuousCpuProfilerOptions {
  readonly enabled: boolean;
  readonly directory: string;
  readonly windowMs: number;
  readonly retentionMs: number;
  readonly samplingIntervalUs: number;
}

export interface ParsedCpuProfileFilename {
  readonly startMs: number;
  readonly endMs: number;
  readonly pid: number;
  readonly sequence: number;
}

const formatFilenameTimestamp = (epochMs: number): string =>
  DateTime.formatIso(DateTime.makeUnsafe(epochMs)).replaceAll(":", "-");

const parseFilenameTimestamp = (value: string): number | undefined => {
  const iso = value.replace(/T(\d{2})-(\d{2})-(\d{2})/, "T$1:$2:$3");
  const parsed = DateTime.make(iso);
  return Option.isSome(parsed) ? DateTime.toEpochMillis(parsed.value) : undefined;
};

export function formatCpuProfileFilename(input: ParsedCpuProfileFilename): string {
  return `cpu-${formatFilenameTimestamp(input.startMs)}_${formatFilenameTimestamp(input.endMs)}_pid${input.pid}_w${input.sequence}${CPU_PROFILE_EXTENSION}`;
}

function parseMatchedFilename(
  groups: Record<string, string | undefined> | undefined,
): ParsedCpuProfileFilename | undefined {
  if (!groups) return undefined;
  const startRaw = groups.start;
  const endRaw = groups.end;
  const pidRaw = groups.pid;
  const seqRaw = groups.sequence;
  if (!startRaw || !endRaw || !pidRaw || !seqRaw) return undefined;
  const startMs = parseFilenameTimestamp(startRaw);
  const endMs = parseFilenameTimestamp(endRaw);
  const pid = Number.parseInt(pidRaw, 10);
  const sequence = Number.parseInt(seqRaw, 10);
  if (
    startMs === undefined ||
    endMs === undefined ||
    !Number.isSafeInteger(pid) ||
    !Number.isSafeInteger(sequence)
  ) {
    return undefined;
  }
  return { startMs, endMs, pid, sequence };
}

export function parseCpuProfileFilename(fileName: string): ParsedCpuProfileFilename | undefined {
  return parseMatchedFilename(CPU_PROFILE_FILENAME_PATTERN.exec(fileName)?.groups);
}

const parseTmpCpuProfileFilename = (fileName: string): ParsedCpuProfileFilename | undefined =>
  parseMatchedFilename(CPU_PROFILE_TMP_FILENAME_PATTERN.exec(fileName)?.groups);

const normalizeOptions = (options: ContinuousCpuProfilerOptions): ContinuousCpuProfilerOptions => {
  const windowMs = Math.max(MIN_CPU_PROFILE_WINDOW_MS, Math.trunc(options.windowMs));
  const retentionMs = Math.max(windowMs, Math.trunc(options.retentionMs));
  const samplingIntervalUs = Math.max(
    MIN_CPU_PROFILE_SAMPLING_INTERVAL_US,
    Math.trunc(options.samplingIntervalUs),
  );
  return {
    enabled: options.enabled,
    directory: options.directory,
    windowMs,
    retentionMs,
    samplingIntervalUs,
  };
};

const makeNodeInspectorDriver = Effect.sync((): CpuProfilerDriver => {
  let session: NodeInspectorPromises.Session | undefined;
  let started = false;

  const start = Effect.fn("ContinuousCpuProfiler.driver.start")(function* (
    samplingIntervalUs: number,
  ) {
    yield* Effect.tryPromise({
      try: async () => {
        const { Session } = await import("node:inspector/promises");
        const next = new Session();
        session = next;
        next.connect();
        await next.post("Profiler.enable");
        await next.post("Profiler.setSamplingInterval", { interval: samplingIntervalUs });
        await next.post("Profiler.start");
        started = true;
      },
      catch: (cause) => new CpuProfilerSessionError({ operation: "start", cause }),
    }).pipe(
      Effect.tapError(() =>
        Effect.sync(() => {
          started = false;
          try {
            session?.disconnect();
          } catch {
            // Best-effort cleanup after partial startup failure.
          }
          session = undefined;
        }),
      ),
    );
  });

  const restart = Effect.fn("ContinuousCpuProfiler.driver.restart")(function* () {
    return yield* Effect.tryPromise({
      try: async () => {
        if (!session || !started) {
          throw new Error("Inspector profiler session is not active.");
        }
        const { profile } = await session.post("Profiler.stop");
        // Restart immediately before disk I/O to minimize gaps between consecutive windows.
        await session.post("Profiler.start");
        return profile;
      },
      catch: (cause) => new CpuProfilerSessionError({ operation: "restart", cause }),
    });
  });

  const stop = Effect.fn("ContinuousCpuProfiler.driver.stop")(function* () {
    return yield* Effect.tryPromise({
      try: async () => {
        if (!session || !started) {
          throw new Error("Inspector profiler session is not active.");
        }
        started = false;
        const { profile } = await session.post("Profiler.stop");
        return profile;
      },
      catch: (cause) => new CpuProfilerSessionError({ operation: "stop", cause }),
    });
  });

  const close = Effect.fn("ContinuousCpuProfiler.driver.close")(function* () {
    const activeSession = session;
    session = undefined;
    started = false;
    if (!activeSession) return;
    yield* Effect.tryPromise({
      try: async () => {
        try {
          await activeSession.post("Profiler.disable");
        } finally {
          activeSession.disconnect();
        }
      },
      catch: () => undefined,
    }).pipe(Effect.ignore);
  });

  return { start, restart: restart(), stop: stop(), close: close() };
});

export class ContinuousCpuProfiler extends Context.Service<
  ContinuousCpuProfiler,
  {
    readonly enabled: boolean;
    readonly directory: string;
    readonly rotateNow: Effect.Effect<string | undefined, CpuProfilerError>;
  }
>()("wino/observability/ContinuousCpuProfiler") {}

const makeDisabledService = (directory: string): ContinuousCpuProfiler["Service"] =>
  ContinuousCpuProfiler.of({
    enabled: false,
    directory,
    rotateNow: Effect.undefined,
  });

const make = Effect.fn("ContinuousCpuProfiler.make")(function* (
  rawOptions: ContinuousCpuProfilerOptions,
  makeDriver: Effect.Effect<CpuProfilerDriver> = makeNodeInspectorDriver,
) {
  const options = normalizeOptions(rawOptions);
  if (!options.enabled) {
    return makeDisabledService(options.directory);
  }

  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const gate = yield* Semaphore.make(1);

  const ensureDirectory = fs
    .makeDirectory(options.directory, { recursive: true })
    .pipe(
      Effect.mapError((cause) => new CpuProfilerWriteError({ path: options.directory, cause })),
    );

  const directoryReady = yield* ensureDirectory.pipe(
    Effect.as(true),
    Effect.catch((cause) =>
      Effect.logWarning("Continuous CPU profiler directory unavailable; disabling.", {
        directory: options.directory,
        cause,
      }).pipe(Effect.as(false)),
    ),
  );
  if (!directoryReady) {
    return makeDisabledService(options.directory);
  }

  const writeWindow = Effect.fn("ContinuousCpuProfiler.writeWindow")(function* (input: {
    readonly profile: V8CpuProfile;
    readonly startMs: number;
    readonly endMs: number;
    readonly sequence: number;
  }) {
    const fileName = formatCpuProfileFilename({
      startMs: input.startMs,
      endMs: input.endMs,
      pid: process.pid,
      sequence: input.sequence,
    });
    const finalPath = path.join(options.directory, fileName);
    const tmpPath = path.join(options.directory, `.${fileName}.tmp`);
    const serialized = yield* encodeProfileJson(input.profile).pipe(
      Effect.mapError((cause) => new CpuProfilerWriteError({ path: finalPath, cause })),
    );

    yield* fs.writeFileString(tmpPath, serialized).pipe(
      Effect.andThen(fs.rename(tmpPath, finalPath)),
      Effect.mapError((cause) => new CpuProfilerWriteError({ path: finalPath, cause })),
      Effect.tapError(() => fs.remove(tmpPath, { force: true }).pipe(Effect.ignore)),
    );

    return finalPath;
  });

  const pruneExpired = Effect.fn("ContinuousCpuProfiler.pruneExpired")(function* (nowMs: number) {
    const cutoffMs = nowMs - options.retentionMs;
    const entries = yield* fs
      .readDirectory(options.directory)
      .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));

    let removed = 0;
    for (const entry of entries) {
      const parsed = parseCpuProfileFilename(entry) ?? parseTmpCpuProfileFilename(entry);
      if (parsed === undefined || parsed.endMs >= cutoffMs) continue;
      yield* fs.remove(path.join(options.directory, entry), { force: true }).pipe(
        Effect.tap(() => Effect.sync(() => (removed += 1))),
        Effect.ignore,
      );
    }
    return removed;
  });

  let active = false;
  let windowStartMs = yield* Clock.currentTimeMillis;
  let sequence = 0;

  // Acquire and register shutdown finalizer before forking the rotation loop:
  // Effect Scope runs finalizers LIFO, so the rotation fiber is interrupted before final flush.
  const driver = yield* Effect.acquireRelease(
    Effect.gen(function* () {
      const instance = yield* makeDriver;
      yield* instance.start(options.samplingIntervalUs);
      windowStartMs = yield* Clock.currentTimeMillis;
      active = true;
      return instance;
    }),
    (instance) =>
      gate.withPermits(1)(
        Effect.gen(function* () {
          if (active) {
            active = false;
            const endMs = yield* Clock.currentTimeMillis;
            const startMs = windowStartMs;
            const nextSequence = sequence + 1;
            sequence = nextSequence;
            // Prune expired windows before flushing so a full disk cannot block cleanup.
            yield* pruneExpired(endMs);
            yield* instance.stop.pipe(
              Effect.flatMap((profile) =>
                writeWindow({
                  profile,
                  startMs,
                  endMs: Math.max(startMs, endMs),
                  sequence: nextSequence,
                }),
              ),
              Effect.catch((cause) =>
                Effect.logWarning("Failed to flush final continuous CPU profile window.", {
                  directory: options.directory,
                  cause,
                }),
              ),
            );
          }
          yield* instance.close;
        }),
      ),
  ).pipe(
    Effect.catch((cause) =>
      Effect.logWarning("Continuous CPU profiler unavailable; disabling.", {
        directory: options.directory,
        cause,
      }).pipe(Effect.as(undefined)),
    ),
  );

  if (driver === undefined) {
    return makeDisabledService(options.directory);
  }

  // Once rotation begins, protect restart + state advance + write from shutdown interruption
  // so an in-flight completed window is never dropped; prune before writing to free space first.
  const rotateNow = Effect.uninterruptible(
    Effect.gen(function* () {
      if (!active) return undefined;
      const profile = yield* driver.restart;
      const nowMs = yield* Clock.currentTimeMillis;
      const startMs = windowStartMs;
      const endMs = Math.max(startMs, nowMs);
      windowStartMs = endMs;
      const nextSequence = sequence + 1;
      sequence = nextSequence;
      yield* pruneExpired(endMs);
      const writtenPath = yield* writeWindow({
        profile,
        startMs,
        endMs,
        sequence: nextSequence,
      });
      yield* Effect.logDebug("Rotated continuous CPU profile window.", {
        path: writtenPath,
        sequence: nextSequence,
      });
      return writtenPath;
    }),
  ).pipe(Effect.withSpan("ContinuousCpuProfiler.rotate"), gate.withPermits(1));

  // Clean any stale windows left over from a previous run outside the retention period.
  yield* pruneExpired(windowStartMs);

  yield* Effect.sleep(Duration.millis(options.windowMs)).pipe(
    Effect.andThen(
      rotateNow.pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Continuous CPU profile rotation failed.", {
            directory: options.directory,
            cause,
          }),
        ),
      ),
    ),
    Effect.forever,
    Effect.forkScoped,
  );

  yield* Effect.logInfo("Continuous CPU profiler enabled.", {
    directory: options.directory,
    windowMs: options.windowMs,
    retentionMs: options.retentionMs,
    samplingIntervalUs: options.samplingIntervalUs,
  });

  return ContinuousCpuProfiler.of({
    enabled: true,
    directory: options.directory,
    rotateNow,
  });
});

export const layerWith = (
  options: ContinuousCpuProfilerOptions,
  makeDriver: Effect.Effect<CpuProfilerDriver> = makeNodeInspectorDriver,
) => Layer.effect(ContinuousCpuProfiler, make(options, makeDriver));

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const serverConfig = yield* ServerConfig.ServerConfig;
    const env = yield* ContinuousCpuProfilerEnvConfig.pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Invalid continuous CPU profiler configuration; disabling.", {
          cause,
        }).pipe(
          Effect.as({
            enabled: false,
            directory: undefined,
            windowMs: DEFAULT_CPU_PROFILE_WINDOW_MS,
            retentionMs: DEFAULT_CPU_PROFILE_RETENTION_MS,
            samplingIntervalUs: DEFAULT_CPU_PROFILE_SAMPLING_INTERVAL_US,
          }),
        ),
      ),
    );
    const directory =
      env.directory !== undefined && env.directory.trim().length > 0
        ? env.directory.trim()
        : serverConfig.cpuProfilesDir;

    return layerWith({
      enabled: env.enabled,
      directory,
      windowMs: env.windowMs,
      retentionMs: env.retentionMs,
      samplingIntervalUs: env.samplingIntervalUs,
    });
  }),
);
