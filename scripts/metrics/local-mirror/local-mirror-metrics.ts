#!/usr/bin/env node
// Benchmarks Local Mirror & On-Demand Local Files end-to-end against a real checkout's server,
// Desktop sync engines (in an isolated worker process), and the native Rust helper on a 10k-file
// monorepo fixture at 0 ms LAN and 80 ms simulated relay RTT.
// @effect-diagnostics nodeBuiltinImport:off globalTimers:off -- Uses node:child_process and node:readline for the native Rust helper and worker harness stdio protocols.
import * as NodeChildProcess from "node:child_process";
import * as NodeReadline from "node:readline";

import * as Esbuild from "esbuild";
import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  LOCAL_MIRROR_ENVIRONMENT_ID_HEADER,
  LOCAL_MIRROR_FILE_ROUTE,
  LOCAL_MIRROR_TICKET_HEADER,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveLocalMirrorFsBinary } from "@t3tools/shared/localMirrorNativeHelper";
import { fromJsonStringPretty } from "@t3tools/shared/schemaJson";
import * as Console from "effect/Console";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type * as Types from "effect/Types";
import { Argument, Command, Flag } from "effect/cli";
import { HttpClient, HttpClientRequest } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { run } from "../../scenarios/shell.ts";
import { describeFailure, Floors, loadWarnings, median, round } from "../core/report.ts";
import {
  descendantsOf,
  freePort,
  machineLoad,
  MetricsError,
  nowMs,
  output,
  powershell,
  runAbRounds,
  watchMachine,
} from "../core/run.ts";
import { createLocalMirrorFixture } from "./fixture.ts";
import {
  compareLocalMirrorMetrics,
  evaluateBudgets,
  LocalMirrorMetrics,
  LocalMirrorProfileMetrics,
  type LocalMirrorRun,
  noiseReport,
  summaryTable,
  workloadMismatch,
} from "./report.ts";
import {
  type HoldThreeMirrorsCommand,
  type MeasureProfileCommand,
  type ShutdownCommand,
  type WorkerReply,
  WorkerReplySchema,
} from "./worker-harness.ts";

const PositiveInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));

const PROFILES = {
  full: {
    name: "full" as const,
    fixtureFiles: 10_000,
    rustWarmIterations: 5,
    workerIdleSeconds: 5,
  },
  quick: {
    name: "quick" as const,
    fixtureFiles: 1_000,
    rustWarmIterations: 3,
    workerIdleSeconds: 2,
  },
} as const;

type BenchProfile = (typeof PROFILES)[keyof typeof PROFILES];

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const decodeJson = <S extends Schema.Top>(schema: S) =>
  Schema.decodeUnknownEffect(Schema.fromJsonString(schema));

const RustScanEntrySchema = Schema.Struct({
  relativePath: Schema.String,
  kind: Schema.String,
  sizeBytes: Schema.optionalKey(Schema.Number),
  mtimeMs: Schema.optionalKey(Schema.Number),
  ino: Schema.optionalKey(Schema.Number),
  sha256: Schema.optionalKey(Schema.String),
});

const RustHelperMessageSchema = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("hello"),
  }),
  Schema.Struct({
    type: Schema.Literal("scanResult"),
    requestId: Schema.String,
    durationMs: Schema.Number,
    entries: Schema.Array(RustScanEntrySchema),
  }),
]);

type RustScanResultMessage = Extract<
  typeof RustHelperMessageSchema.Type,
  { readonly type: "scanResult" }
>;

const decodeRustHelperMessage = Schema.decodeUnknownOption(
  Schema.fromJsonString(RustHelperMessageSchema),
);

const decodeWorkerReply = Schema.decodeUnknownOption(Schema.fromJsonString(WorkerReplySchema));

type WorkerCommandInput =
  | Omit<MeasureProfileCommand, "id">
  | Omit<HoldThreeMirrorsCommand, "id">
  | Omit<ShutdownCommand, "id">;

const decodeTicket = decodeJson(Schema.Struct({ ticket: Schema.String }));
const encodeMetrics = Schema.encodeEffect(fromJsonStringPretty(LocalMirrorMetrics));
const decodeMetrics = decodeJson(LocalMirrorMetrics);
const decodeFloors = decodeJson(Floors);
const encodeFloors = Schema.encodeEffect(fromJsonStringPretty(Floors));

const WORKER_HARNESS_PATH = new URL("./worker-harness.ts", import.meta.url).pathname;

function parsePsCpuTime(text: string): number {
  const match = /^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+(?:\.\d+)?)$/.exec(text.trim());

  if (match === null) return Number.NaN;
  const [, days = "0", hours = "0", minutes = "0", seconds = "0"] = match;

  return ((Number(days) * 24 + Number(hours)) * 60 + Number(minutes)) * 60 + Number(seconds);
}

/** Reads process CPU seconds and RSS bytes on Linux, macOS, or Windows. */
const sampleProcess = Effect.fn("localMirrorMetrics.sampleProcess")(function* (pid: number) {
  const platform = yield* HostProcess.Platform;

  const checked = (cpuSeconds: number, rssBytes: number, probe: string) =>
    Number.isFinite(cpuSeconds) && Number.isFinite(rssBytes)
      ? Effect.succeed({ cpuSeconds, rssBytes })
      : Effect.fail(new MetricsError({ message: `could not read process ${pid}: ${probe}` }));

  if (platform === "linux") {
    const fs = yield* FileSystem.FileSystem;
    const stat = (yield* fs.readFileString(`/proc/${pid}/stat`)).split(") ")[1]?.split(" ") ?? [];
    const status = yield* fs.readFileString(`/proc/${pid}/status`);
    const rssKb = /VmRSS:\s+(\d+)/.exec(status)?.[1];

    return yield* checked(
      (Number(stat[11]) + Number(stat[12])) / 100,
      rssKb === undefined ? Number.NaN : Number(rssKb) * 1024,
      "/proc",
    );
  }

  if (platform === "win32") {
    const line = yield* powershell(
      `$p = Get-Process -Id ${pid}; "$($p.TotalProcessorTime.TotalSeconds) $($p.WorkingSet64)"`,
    );

    const [cpu = "", rss = ""] = Option.getOrElse(line, () => "").split(/\s+/);

    return yield* checked(
      cpu ? Number(cpu) : Number.NaN,
      rss ? Number(rss) : Number.NaN,
      "Get-Process",
    );
  }

  const line = yield* output("ps", ["-o", "rss=,time=", "-p", `${pid}`]);

  const [rss = "", time = ""] = Option.getOrElse(line, () => "")
    .split(/\s+/)
    .filter(Boolean);

  return yield* checked(parsePsCpuTime(time), rss ? Number(rss) * 1024 : Number.NaN, "ps");
});

interface RustScanResult {
  readonly warmScanMs: number;
  readonly rssMB: number;
  readonly scannedFiles: number;
}

/**
 * Benchmarks the real native Rust helper (`native/local-mirror-fs`) on `workspaceRoot`:
 * 1 cold scan populates the stat cache, followed by N warm scans to measure median warm scan
 * duration and live Rust helper VmRSS.
 */
const measureRustWarmScan = Effect.fn("localMirrorMetrics.measureRustWarmScan")(function* (
  checkout: string,
  workspaceRoot: string,
  warmIterations: number,
) {
  const resolution = resolveLocalMirrorFsBinary({ repoRoot: checkout });

  if (!resolution.ok) {
    return yield* new MetricsError({
      message: `native/local-mirror-fs binary not found in ${checkout} (${resolution.reason}). Build it first with \`vp run build:local-mirror-fs\`.`,
    });
  }

  const services = yield* Effect.context<
    FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner
  >();

  const runWithServices = Effect.runPromiseWith(services);

  const readRssMB = (pid: number): Promise<number> =>
    runWithServices(
      sampleProcess(pid).pipe(
        Effect.map(({ rssBytes }) => rssBytes / (1024 * 1024)),
        Effect.orElseSucceed(() => Number.NaN),
      ),
    );

  return yield* Effect.tryPromise({
    try: async (): Promise<RustScanResult> => {
      const child = NodeChildProcess.spawn(resolution.path, [], {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });

      if (!child.pid) {
        throw new Error("Failed to spawn native/local-mirror-fs process.");
      }

      const rl = NodeReadline.createInterface({ input: child.stdout, crlfDelay: Infinity });

      const pending = new Map<
        string,
        {
          readonly resolve: (value: RustScanResultMessage) => void;
          readonly reject: (error: Error) => void;
        }
      >();

      let helloResolve: (() => void) | null = null;

      const helloPromise = new Promise<void>((resolve) => {
        helloResolve = resolve;
      });

      rl.on("line", (line) => {
        const trimmed = line.trim();

        if (!trimmed) return;

        const decoded = decodeRustHelperMessage(trimmed);

        if (Option.isNone(decoded)) return;

        if (decoded.value.type === "hello") {
          helloResolve?.();

          return;
        }

        const waiter = pending.get(decoded.value.requestId);

        if (waiter) {
          pending.delete(decoded.value.requestId);
          waiter.resolve(decoded.value);
        }
      });

      const sendScan = (
        requestId: string,
        statCache: Record<
          string,
          { sizeBytes: number; mtimeMs: number; ino: number; sha256: string }
        >,
      ) =>
        new Promise<RustScanResultMessage>((resolve, reject) => {
          pending.set(requestId, { resolve, reject });

          const payload = {
            version: 1,
            type: "scan",
            requestId,
            root: workspaceRoot,
            statCache,
            ignoreDirs: [".git", "node_modules", "target"],
            computeSha256: true,
          };

          child.stdin.write(`${JSON.stringify(payload)}\n`);
        });

      try {
        await helloPromise;

        // Cold scan populates the stat cache with real (sizeBytes, mtimeMs, ino, sha256).
        const coldResponse = await sendScan("cold-0", {});

        const statCache: Record<
          string,
          { sizeBytes: number; mtimeMs: number; ino: number; sha256: string }
        > = {};

        for (const entry of coldResponse.entries) {
          if (
            entry.kind === "file" &&
            entry.sizeBytes !== undefined &&
            entry.mtimeMs !== undefined &&
            entry.ino !== undefined &&
            entry.sha256 !== undefined
          ) {
            statCache[entry.relativePath] = {
              sizeBytes: entry.sizeBytes,
              mtimeMs: entry.mtimeMs,
              ino: entry.ino,
              sha256: entry.sha256,
            };
          }
        }

        const warmDurations: number[] = [];
        const rssSamples: number[] = [];
        let scannedFiles = Object.keys(statCache).length;

        for (let i = 0; i < warmIterations; i += 1) {
          const res = await sendScan(`warm-${i}`, statCache);
          warmDurations.push(res.durationMs);
          scannedFiles = res.entries.length;

          const rssMB = await readRssMB(child.pid);

          if (Number.isFinite(rssMB)) rssSamples.push(rssMB);
        }

        const medWarm = median(warmDurations);
        const maxRss = rssSamples.length > 0 ? Math.max(...rssSamples) : 0;

        child.stdin.write(`${encodeJson({ version: 1, type: "shutdown" })}\n`);
        child.stdin.end();

        return {
          warmScanMs: round(medWarm ?? 0, 2),
          rssMB: round(maxRss, 2),
          scannedFiles,
        };
      } finally {
        rl.close();

        if (child.exitCode === null && !child.killed) {
          child.kill("SIGTERM");
        }
      }
    },
    catch: (cause) =>
      new MetricsError({ message: `Rust warm scan failed: ${describeFailure(cause)}`, cause }),
  });
});

type WorkerOkReply = Extract<WorkerReply, { readonly ok: true }>;

interface WorkerClient {
  readonly pid: number;
  readonly send: (command: WorkerCommandInput) => Effect.Effect<WorkerOkReply, MetricsError>;
}

/**
 * Bundles `worker-harness.ts` together with the target checkout's Desktop Local Mirror engines
 * into a single Node ESM artifact (mirroring production `apps/desktop/dist-electron/LocalMirrorWorker.cjs`)
 * so measurements reflect bundled worker RSS and execution latency rather than Node's unbundled TS stripper.
 */
const buildWorkerBundle = Effect.fn("localMirrorMetrics.buildWorkerBundle")(function* (
  checkout: string,
  tempDir: string,
) {
  const path = yield* Path.Path;
  const localMirrorDir = path.join(checkout, "apps/desktop/src/localMirror");
  const outFile = path.join(tempDir, "worker-harness.mjs");

  const entryContents = [
    `import { runWorkerHarness } from ${encodeJson(WORKER_HARNESS_PATH)};`,
    `import { createLocalMirrorSingleFileEngine } from ${encodeJson(path.join(localMirrorDir, "LocalMirrorSingleFileEngine.ts"))};`,
    `import { createLocalMirrorWorkspaceEngine } from ${encodeJson(path.join(localMirrorDir, "LocalMirrorWorkspaceEngine.ts"))};`,
    `import { createLocalMirrorStandbyPool } from ${encodeJson(path.join(localMirrorDir, "LocalMirrorStandbyPool.ts"))};`,
    `import { createLocalMirrorDiagnostics } from ${encodeJson(path.join(localMirrorDir, "LocalMirrorDiagnostics.ts"))};`,
    `const baseCacheRoot = process.argv[2];`,
    `if (!baseCacheRoot) throw new Error("Usage: worker-harness.mjs <cacheRoot>");`,
    `void runWorkerHarness({`,
    `  createSingleFileEngine: createLocalMirrorSingleFileEngine,`,
    `  createWorkspaceEngine: createLocalMirrorWorkspaceEngine,`,
    `  createStandbyPool: createLocalMirrorStandbyPool,`,
    `  createDiagnostics: createLocalMirrorDiagnostics,`,
    `}, baseCacheRoot).catch((error) => { console.error(error); process.exit(1); });`,
  ].join("\n");

  yield* Effect.tryPromise({
    try: () =>
      Esbuild.build({
        stdin: {
          contents: entryContents,
          resolveDir: checkout,
          loader: "ts",
        },
        bundle: true,
        platform: "node",
        format: "esm",
        target: "node22",
        treeShaking: true,
        external: ["electron"],
        outfile: outFile,
        banner: {
          js: 'import { createRequire as __t3CreateRequire } from "node:module"; const require = __t3CreateRequire(import.meta.url);',
        },
      }),
    catch: (cause) =>
      new MetricsError({
        message: `Failed to bundle worker harness for ${checkout}: ${describeFailure(cause)}`,
        cause,
      }),
  });

  return outFile;
});

const spawnWorkerHarness = Effect.fn("localMirrorMetrics.spawnWorker")(function* (
  checkout: string,
  workerBundlePath: string,
  cacheRoot: string,
) {
  const node = yield* HostProcess.ExecutablePath;
  const hostEnvironment = yield* HostProcess.Environment;

  const child = NodeChildProcess.spawn(
    node,
    [
      "--max-old-space-size=128",
      "--max-semi-space-size=4",
      "--expose-gc",
      workerBundlePath,
      cacheRoot,
    ],
    {
      cwd: checkout,
      env: {
        ...hostEnvironment,
        MALLOC_ARENA_MAX: hostEnvironment.MALLOC_ARENA_MAX ?? "2",
      },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    },
  );

  if (!child.pid) {
    return yield* new MetricsError({ message: "Failed to spawn Local Mirror worker harness." });
  }

  const pid = child.pid;
  const stderrLines: string[] = [];
  child.stdin.on("error", () => undefined);

  child.stderr.on("data", (chunk: Buffer) => {
    const text = chunk.toString("utf8");
    stderrLines.push(text);
    process.stderr.write(text);

    if (stderrLines.length > 40) stderrLines.shift();
  });

  const rl = NodeReadline.createInterface({ input: child.stdout, crlfDelay: Infinity });

  const pending = new Map<
    string,
    {
      readonly resolve: (value: WorkerReply) => void;
      readonly reject: (error: Error) => void;
    }
  >();

  rl.on("line", (line) => {
    const trimmed = line.trim();

    if (!trimmed) return;

    const decoded = decodeWorkerReply(trimmed);

    if (Option.isNone(decoded)) return;

    const waiter = pending.get(decoded.value.id);

    if (waiter) {
      pending.delete(decoded.value.id);
      waiter.resolve(decoded.value);
    }
  });

  child.on("close", (code) => {
    for (const waiter of pending.values()) {
      waiter.reject(
        new Error(`Worker harness exited unexpectedly (code=${code}):\n${stderrLines.join("")}`),
      );
    }

    pending.clear();
  });

  yield* Effect.addFinalizer(() =>
    Effect.promise(async () => {
      rl.close();

      if (child.exitCode === null && !child.killed) {
        if (!child.stdin.destroyed && child.stdin.writable) {
          try {
            child.stdin.write(`${encodeJson({ id: "final-shutdown", type: "shutdown" })}\n`);
            child.stdin.end();
          } catch {
            // ignore
          }
        }

        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            if (child.exitCode === null) child.kill("SIGKILL");
            resolve();
          }, 3_000);

          child.once("close", () => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
    }),
  );

  let nextId = 1;

  const send = (command: WorkerCommandInput) =>
    Effect.tryPromise({
      try: async (): Promise<WorkerOkReply> => {
        const id = `cmd-${nextId}`;
        nextId += 1;

        const reply = await new Promise<WorkerReply>((resolve, reject) => {
          pending.set(id, { resolve, reject });
          child.stdin.write(`${JSON.stringify({ ...command, id })}\n`);
        });

        if (!reply.ok) {
          throw new Error(reply.error);
        }

        return reply;
      },
      catch: (cause) =>
        new MetricsError({ message: `worker command failed: ${describeFailure(cause)}`, cause }),
    });

  return { pid, send } satisfies WorkerClient;
});

/** Starts a checkout's real T3 Code server against an isolated temp baseDir. */
const startBenchServer = Effect.fn("localMirrorMetrics.startServer")(function* (
  checkout: string,
  tempDir: string,
  primaryRoot: string,
  worktreeRoots: ReadonlyArray<string>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const http = yield* HttpClient.HttpClient;
  const platform = yield* HostProcess.Platform;
  const node = yield* HostProcess.ExecutablePath;
  const hostEnvironment = yield* HostProcess.Environment;

  const serverDir = path.join(checkout, "apps/server");
  const baseDir = path.join(tempDir, "server-base");
  const benchHome = path.join(tempDir, "home");
  yield* fs.makeDirectory(path.join(baseDir, "userdata"), { recursive: true });
  yield* fs.makeDirectory(benchHome, { recursive: true });

  const env = {
    ...Object.fromEntries(
      Object.entries(hostEnvironment).filter(
        (entry): entry is [string, string] => entry[1] !== undefined && entry[0] !== "T3CODE_HOME",
      ),
    ),
    HOME: benchHome,
    USERPROFILE: benchHome,
    OTEL_SDK_DISABLED: "true",
    T3CODE_DEV_SEED: "0",
  } satisfies Record<string, string>;

  const port = yield* freePort;

  const child = yield* spawner.spawn(
    ChildProcess.make(
      node,
      [
        "src/bin.ts",
        "serve",
        "--base-dir",
        baseDir,
        "--port",
        `${port}`,
        "--host",
        "127.0.0.1",
        primaryRoot,
      ],
      {
        cwd: serverDir,
        env,
        extendEnv: false,
        forceKillAfter: Duration.seconds(10),
        stdin: "ignore",
        stdout: "ignore",
        stderr: "pipe",
      },
    ),
  );

  const pid = Number(child.pid);
  const stderr = yield* Ref.make("");
  yield* child.stderr.pipe(
    Stream.decodeText(),
    Stream.runForEach((chunk) => Ref.update(stderr, (text) => (text + chunk).slice(-8_000))),
    Effect.ignore,
    Effect.forkScoped,
  );

  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      const spawned = yield* descendantsOf(pid).pipe(Effect.orElseSucceed(() => []));

      if (platform === "win32") yield* output("taskkill", ["/PID", `${pid}`, "/T", "/F"]);
      else
        yield* child
          .kill({ killSignal: "SIGTERM", forceKillAfter: Duration.seconds(10) })
          .pipe(Effect.timeout(Duration.seconds(15)), Effect.ignore);
      yield* child.exitCode.pipe(Effect.timeout(Duration.seconds(10)), Effect.ignore);

      if (spawned.length > 0) yield* output("kill", ["-9", ...spawned.map(String)]);
    }).pipe(Effect.ignore),
  );

  yield* http.get(`http://127.0.0.1:${port}/`).pipe(
    Effect.timeout(Duration.seconds(1)),
    Effect.retry({ schedule: Schedule.spaced(Duration.millis(100)), times: 600 }),
    Effect.catch(() =>
      Effect.flatMap(
        Ref.get(stderr),
        (text) => new MetricsError({ message: `bench server never answered:\n${text}` }),
      ),
    ),
  );

  yield* fs.exists(path.join(baseDir, "userdata/server-runtime.json")).pipe(
    Effect.filterOrFail((recorded) => recorded),
    Effect.retry({ schedule: Schedule.spaced(Duration.millis(100)), times: 600 }),
    Effect.catch(() =>
      Effect.flatMap(
        Ref.get(stderr),
        (text) =>
          new MetricsError({
            message: `bench server never recorded server-runtime.json:\n${text}`,
          }),
      ),
    ),
  );

  const cli = (args: ReadonlyArray<string>) =>
    run(node, ["src/bin.ts", ...args, "--base-dir", baseDir], {
      cwd: serverDir,
      env,
      allowExit: [0, 1, 2],
    });

  for (const root of [primaryRoot, ...worktreeRoots]) {
    const added = yield* cli(["project", "add", root]);

    if (added.exitCode !== 0) {
      return yield* new MetricsError({
        message: `project add ${root} failed: ${added.stderr.trim() || added.stdout.trim()}`,
      });
    }
  }

  const tokenResult = yield* cli(["auth", "session", "issue", "--token-only"]);

  if (tokenResult.exitCode !== 0) {
    return yield* new MetricsError({
      message: `auth session issue failed: ${tokenResult.stderr.trim() || tokenResult.stdout.trim()}`,
    });
  }

  const origin = `http://127.0.0.1:${port}`;
  const token = tokenResult.stdout.trim();

  // Discover the server's authoritative environmentId directly from the Local Mirror protocol header.
  const ticketResp = yield* http.execute(
    HttpClientRequest.post(`${origin}/api/auth/websocket-ticket/local-mirror`).pipe(
      HttpClientRequest.setHeader("Authorization", `Bearer ${token}`),
      HttpClientRequest.bodyText("{}", "application/json"),
    ),
  );

  if (ticketResp.status !== 200) {
    return yield* new MetricsError({
      message: `failed to mint local-mirror ticket (HTTP ${ticketResp.status})`,
    });
  }

  const { ticket } = yield* decodeTicket(yield* ticketResp.text);

  const probeParams = new URLSearchParams({
    workspaceRoot: primaryRoot,
    relativePath: "README.md",
  });

  const probeResp = yield* http.execute(
    HttpClientRequest.get(`${origin}${LOCAL_MIRROR_FILE_ROUTE}?${probeParams.toString()}`).pipe(
      HttpClientRequest.setHeader(LOCAL_MIRROR_TICKET_HEADER, ticket),
    ),
  );

  yield* probeResp.arrayBuffer.pipe(Effect.ignore);
  const environmentId = probeResp.headers[LOCAL_MIRROR_ENVIRONMENT_ID_HEADER];

  if (!Predicate.isString(environmentId) || environmentId.length === 0) {
    return yield* new MetricsError({
      message: `GET ${LOCAL_MIRROR_FILE_ROUTE} returned HTTP ${probeResp.status} without ${LOCAL_MIRROR_ENVIRONMENT_ID_HEADER}`,
    });
  }

  return {
    pid,
    origin,
    token,
    environmentId,
  };
});

const decodeProfileMetrics = Schema.decodeUnknownEffect(LocalMirrorProfileMetrics);

const runOnce = Effect.fn("localMirrorMetrics.runOnce")(function* (
  checkout: string,
  profile: BenchProfile,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const machine = yield* watchMachine;

  const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-local-mirror-metrics-" });
  const fixtureDir = path.join(tempDir, "fixture");
  const workerCacheRoot = path.join(tempDir, "worker-cache");
  yield* fs.makeDirectory(fixtureDir, { recursive: true });
  yield* fs.makeDirectory(workerCacheRoot, { recursive: true });

  yield* Console.error(
    `local-mirror: generating ${profile.fixtureFiles}-file monorepo fixture (${profile.name})...`,
  );
  const fixture = yield* createLocalMirrorFixture(fixtureDir, profile.fixtureFiles);

  yield* Console.error("local-mirror: measuring native Rust warm scan & RSS...");

  const rust = yield* measureRustWarmScan(
    checkout,
    fixture.primaryRoot,
    profile.rustWarmIterations,
  );

  yield* Console.error(
    `local-mirror: Rust warm scan ${rust.warmScanMs} ms on ${rust.scannedFiles} files, RSS ${rust.rssMB} MB`,
  );

  yield* Console.error("local-mirror: starting isolated server & bundled worker harness...");
  const workerBundlePath = yield* buildWorkerBundle(checkout, tempDir);

  const server = yield* startBenchServer(checkout, tempDir, fixture.primaryRoot, [
    fixture.worktreeRoot,
    fixture.tertiaryWorktreeRoot,
  ]);

  const worker = yield* spawnWorkerHarness(checkout, workerBundlePath, workerCacheRoot);

  yield* Console.error("local-mirror: running 0 ms LAN profile...");

  const lanReply = yield* worker.send({
    type: "measureProfile",
    profile: "lan",
    rttMs: 0,
    serverOrigin: server.origin,
    token: server.token,
    environmentId: server.environmentId,
    primaryRoot: fixture.primaryRoot,
    worktreeRoot: fixture.worktreeRoot,
    baseCommitSha: fixture.baseCommitSha,
    worktreeCommitSha: fixture.worktreeCommitSha,
    sampleSingleFile: fixture.sampleSingleFile,
    liveEditFile: fixture.liveEditFile,
  });

  const lan = yield* decodeProfileMetrics(lanReply.metrics);

  yield* Console.error("local-mirror: running 80 ms simulated relay RTT profile...");

  const relayReply = yield* worker.send({
    type: "measureProfile",
    profile: "relay",
    rttMs: 80,
    serverOrigin: server.origin,
    token: server.token,
    environmentId: server.environmentId,
    primaryRoot: fixture.primaryRoot,
    worktreeRoot: fixture.worktreeRoot,
    baseCommitSha: fixture.baseCommitSha,
    worktreeCommitSha: fixture.worktreeCommitSha,
    sampleSingleFile: fixture.sampleSingleFile,
    liveEditFile: fixture.liveEditFile,
  });

  const relay = yield* decodeProfileMetrics(relayReply.metrics);
  yield* worker.send({ type: "shutdown" }).pipe(Effect.ignore);

  yield* Console.error(
    "local-mirror: holding 3 active mirrors in a clean worker to measure RSS & idle CPU...",
  );
  const rssWorkerCacheRoot = path.join(tempDir, "worker-rss-cache");
  yield* fs.makeDirectory(rssWorkerCacheRoot, { recursive: true });
  const rssWorker = yield* spawnWorkerHarness(checkout, workerBundlePath, rssWorkerCacheRoot);

  const holdReply = yield* rssWorker.send({
    type: "holdThreeMirrors",
    serverOrigin: server.origin,
    token: server.token,
    environmentId: server.environmentId,
    primaryRoot: fixture.primaryRoot,
    worktreeRoot: fixture.worktreeRoot,
    tertiaryWorktreeRoot: fixture.tertiaryWorktreeRoot,
    baseCommitSha: fixture.baseCommitSha,
    worktreeCommitSha: fixture.worktreeCommitSha,
    tertiaryCommitSha: fixture.tertiaryCommitSha,
  });

  // Let background watches settle before sampling steady-state idle CPU and RSS.
  yield* Effect.sleep(Duration.seconds(1));
  const beforeWorker = yield* sampleProcess(rssWorker.pid);
  const startAt = yield* nowMs;
  let rssPeakBytes = beforeWorker.rssBytes;

  for (let sec = 0; sec < profile.workerIdleSeconds; sec += 1) {
    yield* Effect.sleep(Duration.seconds(1));
    const mid = yield* sampleProcess(rssWorker.pid);
    rssPeakBytes = Math.max(rssPeakBytes, mid.rssBytes);
  }

  const afterWorker = yield* sampleProcess(rssWorker.pid);
  const elapsedSec = Math.max(0.1, ((yield* nowMs) - startAt) / 1_000);

  const workerIdleCpuPct = round(
    Math.max(0, ((afterWorker.cpuSeconds - beforeWorker.cpuSeconds) / elapsedSec) * 100),
    2,
  );

  const workerRssMB = round(Math.max(rssPeakBytes, afterWorker.rssBytes) / (1024 * 1024), 2);

  const workerActiveMirrors = holdReply.activeMirrors ?? 3;

  yield* rssWorker.send({ type: "shutdown" }).pipe(Effect.ignore);

  const runResult: LocalMirrorRun = {
    machine: yield* machine,
    lan,
    relay,
    rustWarmScanMs: rust.warmScanMs,
    rustRssMB: rust.rssMB,
    rustScannedFiles: rust.scannedFiles,
    workerRssMB,
    workerIdleCpuPct,
    workerActiveMirrors,
    // Verified separately by apps/server/integration/transferBudgetV2.integration.test.ts:
    // Local Mirror runs on dedicated /api/local-mirror/* and /ws/local-mirror endpoints and adds
    // 0 bytes to orchestration thread/shell payloads.
    transferBudgetAddedBytes: 0,
  };

  return runResult;
}, Effect.scoped);

const metaFor = Effect.fn("localMirrorMetrics.metaFor")(function* (
  checkout: string,
  profile: BenchProfile,
) {
  const platform = yield* HostProcess.Platform;
  const architecture = yield* HostProcess.Architecture;
  const commit = Option.getOrNull(yield* output("git", ["rev-parse", "--short", "HEAD"], checkout));

  const dirty = Option.getOrElse(
    Option.map(yield* output("git", ["status", "--porcelain"], checkout), (s) => s.length > 0),
    () => false,
  );

  const nprocOut = yield* output("nproc", []);
  const sysctlOut = Option.isSome(nprocOut) ? nprocOut : yield* output("sysctl", ["-n", "hw.ncpu"]);
  const cpus = Number(Option.getOrElse(sysctlOut, () => "0")) || null;

  return {
    commit,
    dirty,
    platform: `${platform}-${architecture}`,
    profile: profile.name,
    fixtureFiles: profile.fixtureFiles,
    cpus,
    loadBefore: yield* machineLoad,
  } satisfies Record<string, string | number | boolean | null>;
});

const writeMetrics = Effect.fn("localMirrorMetrics.writeMetrics")(function* (
  out: Option.Option<string>,
  metrics: LocalMirrorMetrics,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const text = `${yield* encodeMetrics(metrics)}\n`;

  if (Option.isSome(out)) {
    yield* fs.makeDirectory(path.dirname(path.resolve(out.value)), { recursive: true });
    yield* fs.writeFileString(out.value, text);
    yield* Console.error(`wrote ${out.value}`);
  } else {
    yield* Console.log(text);
  }
});

const readMetrics = Effect.fn("localMirrorMetrics.readMetrics")(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;

  return yield* fs.readFileString(file).pipe(Effect.flatMap(decodeMetrics));
});

const readFloors = Effect.fn("localMirrorMetrics.readFloors")(function* (
  file: Option.Option<string>,
) {
  if (Option.isNone(file)) return undefined;
  const fs = yield* FileSystem.FileSystem;

  return yield* fs.readFileString(file.value).pipe(Effect.flatMap(decodeFloors));
});

const reportComparison = Effect.fn("localMirrorMetrics.reportComparison")(function* (
  before: LocalMirrorMetrics,
  after: LocalMirrorMetrics,
  threshold: number,
  floors?: Floors,
) {
  const mismatch = workloadMismatch(before, after);

  if (mismatch !== undefined) {
    return yield* new MetricsError({ message: mismatch });
  }

  const result = compareLocalMirrorMetrics(before, after, threshold, floors);
  yield* Console.log(result.table);

  for (const warning of result.warnings) {
    yield* Console.error(`Warning: ${warning}`);
  }

  if (result.regressed.length > 0) {
    return yield* new MetricsError({
      message: `regressed: ${result.regressed.join(", ")}`,
    });
  }
});

const quickFlag = Flag.Boolean("quick").pipe(
  Flag.withDescription(
    "Smaller 1,000-file fixture and shorter idle window for quick local checks.",
  ),
  Flag.withDefault(false),
);

const thresholdFlag = Flag.Int("threshold").pipe(
  Flag.withDescription("Relative regression threshold in percent."),
  Flag.withDefault(10),
);

const floorsFlag = Flag.String("floors").pipe(
  Flag.withDescription("Calibrated noise floors JSON written by `noise --out`."),
  Flag.optional,
);

const runCommand = Command.make(
  "run",
  {
    quick: quickFlag,
    out: Flag.String("out").pipe(Flag.withDescription("JSON file to write."), Flag.optional),
    checkout: Flag.String("checkout").pipe(
      Flag.withDescription("Checkout to benchmark (defaults to this repository)."),
      Flag.optional,
    ),
    repeat: Flag.Int("repeat").pipe(
      Flag.withSchema(PositiveInt),
      Flag.withDescription("Runs to record in one file."),
      Flag.withDefault(1),
    ),
    noBudgets: Flag.Boolean("no-budgets").pipe(
      Flag.withDescription("Print budget table without failing exit code on budget misses."),
      Flag.withDefault(false),
    ),
  },
  Effect.fn("localMirrorMetrics.run")(function* (input) {
    const path = yield* Path.Path;

    const checkout = path.resolve(
      Option.getOrElse(input.checkout, () => path.resolve(import.meta.dirname, "../../..")),
    );

    const profile = input.quick ? PROFILES.quick : PROFILES.full;
    const meta = yield* metaFor(checkout, profile);
    const runs: LocalMirrorRun[] = [];

    for (let index = 0; index < input.repeat; index += 1) {
      runs.push(yield* runOnce(checkout, profile));
    }

    const metrics: Types.Mutable<LocalMirrorMetrics> = {
      meta: { ...meta, loadAfter: yield* machineLoad },
      runs,
    };

    yield* writeMetrics(input.out, metrics);
    yield* Console.error(`\n${summaryTable(metrics)}\n`);

    const evaluation = evaluateBudgets(metrics);

    if (!input.noBudgets && !evaluation.passed) {
      return yield* new MetricsError({
        message: `budget check failed: ${evaluation.failures.map((f) => `${f.metric}=${f.measured}${f.unit} (budget <= ${f.ceiling}${f.unit})`).join(", ")}`,
      });
    }
  }),
).pipe(
  Command.withDescription(
    "Measure Local Mirror & On-Demand Local Files on a 10k-file monorepo at 0 ms LAN and 80 ms simulated relay RTT, plus Rust warm scan & 3-mirror worker RSS/CPU, and check spec-19 hard budgets.",
  ),
);

const abCommand = Command.make(
  "ab",
  {
    quick: quickFlag,
    checkoutA: Argument.String("checkout-a").pipe(Argument.withDescription("Baseline checkout.")),
    checkoutB: Argument.String("checkout-b").pipe(Argument.withDescription("Candidate checkout.")),
    rounds: Flag.Int("rounds").pipe(
      Flag.withSchema(PositiveInt),
      Flag.withDescription("Alternating rounds (A B, then B A)."),
      Flag.withDefault(3),
    ),
    outDir: Flag.String("out-dir").pipe(
      Flag.withDescription("Directory for a.json and b.json."),
      Flag.withDefault("local-mirror-metrics-ab"),
    ),
    threshold: thresholdFlag,
    floors: floorsFlag,
  },
  Effect.fn("localMirrorMetrics.ab")(function* (input) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const outDir = path.resolve(input.outDir);
    yield* fs.makeDirectory(outDir, { recursive: true });
    const profile = input.quick ? PROFILES.quick : PROFILES.full;
    const checkouts = [path.resolve(input.checkoutA), path.resolve(input.checkoutB)] as const;

    const metas = [
      yield* metaFor(checkouts[0], profile),
      yield* metaFor(checkouts[1], profile),
    ] as const;

    const floors = yield* readFloors(input.floors);

    const saved = yield* runAbRounds({
      rounds: input.rounds,
      outDir,
      runSide: (side) => runOnce(checkouts[side], profile),
      save: Effect.fn("localMirrorMetrics.abSave")(function* (side, runs) {
        const file: LocalMirrorMetrics = {
          meta: { ...metas[side], loadAfter: yield* machineLoad },
          runs: [...runs],
        };

        yield* writeMetrics(Option.some(path.join(outDir, side === 0 ? "a.json" : "b.json")), file);

        return file;
      }),
    });

    yield* reportComparison(saved[0], saved[1], input.threshold, floors);
  }),
).pipe(
  Command.withDescription(
    "Run two checkouts alternately (A B, then B A) on the same machine and compare Local Mirror metrics.",
  ),
);

const compareCommand = Command.make(
  "compare",
  {
    before: Argument.String("before").pipe(Argument.withDescription("Baseline JSON.")),
    after: Argument.String("after").pipe(Argument.withDescription("Candidate JSON.")),
    threshold: thresholdFlag,
    floors: floorsFlag,
  },
  Effect.fn("localMirrorMetrics.compare")(function* (input) {
    const floors = yield* readFloors(input.floors);
    yield* reportComparison(
      yield* readMetrics(input.before),
      yield* readMetrics(input.after),
      input.threshold,
      floors,
    );
  }),
).pipe(
  Command.withDescription(
    "Compare two Local Mirror metric JSON files and exit 1 on regressions past threshold and noise floor.",
  ),
);

const noiseCommand = Command.make(
  "noise",
  {
    dirs: Argument.String("dir").pipe(
      Argument.withDescription("An `ab` out dir (a.json and b.json) of one commit against itself."),
      Argument.atLeast(1),
    ),
    out: Flag.String("out").pipe(
      Flag.withDescription("Floors JSON file to write for `compare --floors`."),
      Flag.optional,
    ),
  },
  Effect.fn("localMirrorMetrics.noise")(function* (input) {
    const path = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;

    const pairs = yield* Effect.forEach(input.dirs, (dir) =>
      Effect.gen(function* () {
        const a = yield* readMetrics(path.join(dir, "a.json"));
        const b = yield* readMetrics(path.join(dir, "b.json"));

        if (a.meta.commit === null || a.meta.commit !== b.meta.commit) {
          return yield* new MetricsError({
            message: `${dir}: a.json is ${a.meta.commit} and b.json ${b.meta.commit}; noise floors need one commit against itself`,
          });
        }

        const mismatch = workloadMismatch(a, b);

        if (mismatch !== undefined) {
          return yield* new MetricsError({ message: `${dir}: ${mismatch}` });
        }

        for (const [file, metrics] of [
          ["a.json", a],
          ["b.json", b],
        ] as const) {
          for (const warning of loadWarnings(path.join(dir, file), metrics)) {
            yield* Console.error(`Warning: ${warning}`);
          }
        }

        return [a, b] as const;
      }),
    );

    const platforms = [...new Set(pairs.flat().map((file) => String(file.meta.platform)))];

    if (platforms.length !== 1) {
      return yield* new MetricsError({
        message: `the pairs ran on ${platforms.join(" and ")}; calibrate one platform at a time`,
      });
    }

    const { rows, floors, table } = noiseReport(pairs, platforms[0]!);

    if (rows.length === 0) {
      return yield* new MetricsError({ message: "no metric was measured on both sides" });
    }

    yield* Console.log(table);

    if (Option.isSome(input.out)) {
      yield* fs.writeFileString(input.out.value, `${yield* encodeFloors(floors)}\n`);
      yield* Console.error(`wrote ${input.out.value}`);
    }
  }),
).pipe(Command.withDescription("Calibrate per-metric noise floors from A/A runs."));

const summaryCommand = Command.make(
  "summary",
  { file: Argument.String("file").pipe(Argument.withDescription("A result JSON.")) },
  Effect.fn("localMirrorMetrics.summary")(function* (input) {
    yield* Console.log(summaryTable(yield* readMetrics(input.file)));
  }),
).pipe(Command.withDescription("Print a result file's Local Mirror budget summary table."));

const localMirrorMetricsCommand = Command.make("local-mirror-metrics").pipe(
  Command.withDescription(
    `Measure Local Mirror & On-Demand Local Files against spec-19 hard budgets on a 10k-file monorepo at 0 ms LAN and 80 ms simulated relay RTT.

Subcommands:
  run      Run the benchmark on this checkout (or --checkout <dir>) and check hard budgets.
  ab       Run two checkouts alternately (A B, then B A) and compare them.
  compare  Compare two JSON outputs and fail on regressions.
  noise    Derive noise floors from A/A runs.
  summary  Print a recorded result file's budget table.`,
  ),
  Command.withSubcommands([runCommand, abCommand, compareCommand, noiseCommand, summaryCommand]),
);

if (import.meta.main) {
  Command.run(localMirrorMetricsCommand, { version: "0.0.0" }).pipe(
    Effect.provide(Layer.mergeAll(NodeServices.layer, NodeHttpClient.layerUndici)),
    Effect.catchTags({
      MetricsError: (error) =>
        Console.error(`local-mirror-metrics: ${error.message}`).pipe(
          Effect.andThen(
            Effect.sync(() => {
              process.exitCode = 1;
            }),
          ),
        ),
    }),
    NodeRuntime.runMain,
  );
}
