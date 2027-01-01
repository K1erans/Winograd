#!/usr/bin/env node
// Benchmarks Local Mirror & On-Demand Local Files end-to-end against server, Desktop engines, and Rust helper.
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch, effecttsgo/global-timers, effecttsgo/global-console, effecttsgo/global-date, effecttsgo/global-random -- Standalone benchmark runner script.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

import * as Esbuild from "esbuild";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { DesktopLocalMirrorWorkspaceStatus } from "@t3tools/contracts/ipc";
import * as C from "@t3tools/contracts/localMirror";
import { resolveLocalMirrorFsBinary } from "@t3tools/shared/localMirrorNativeHelper";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as S from "effect/Schema";
import * as Report from "../core/report.ts";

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

type Split<A extends string> = A extends `${infer H} ${infer R}` ? H | Split<R> : A;

const same = <const K extends string, V>(keys: K, v: V) =>
  // SAFETY: Every space-separated key in `keys` maps to `v`.
  Object.fromEntries(keys.split(" ").map((k) => [k, v])) as { readonly [P in Split<K>]: V };

const { round, median, loadWarnings } = Report;
const N = S.Number;
const ON = S.optional(N);
const OS = S.optional(S.String);

const PROF_REQ =
  "rttMs onDemandSingleFileMs warmMirrorOpenMs worktreeCowDeltaMs coldWave01Ms liveEditLocalToRemoteMs liveEditRemoteToLocalMs liveEditDuplicateEchoes";

const PROF_OPT = "coldUnwarmedWave01Ms wave1WireBytes worktreeDeltaWireBytes";

const RUN_OPT =
  "rustWarmScanMs rustRssMB rustScannedFiles workerRssMB workerIdleCpuPct workerActiveMirrors transferBudgetAddedBytes";

export const LocalMirrorProfileMetrics = S.Struct({ ...same(PROF_REQ, N), ...same(PROF_OPT, ON) });

export type LocalMirrorProfileMetrics = typeof LocalMirrorProfileMetrics.Type;

export const LocalMirrorRun = S.Struct({
  machine: S.optional(Report.MachineState),
  lan: S.optional(LocalMirrorProfileMetrics),
  relay: S.optional(LocalMirrorProfileMetrics),
  ...same(RUN_OPT, ON),
});

export type LocalMirrorRun = typeof LocalMirrorRun.Type;

export const LocalMirrorMetrics = S.Struct({
  meta: S.Record(S.String, S.Union([S.String, N, S.Boolean, S.Null])),
  runs: S.Array(LocalMirrorRun),
});

export type LocalMirrorMetrics = typeof LocalMirrorMetrics.Type;

const LATENCY = [
  "onDemandSingleFileMs",
  "warmMirrorOpenMs",
  "worktreeCowDeltaMs",
  "coldWave01Ms",
  "liveEditLocalToRemoteMs",
  "liveEditRemoteToLocalMs",
] as const;

const SCALARS = [
  ["rustWarmScanMs", "ms", "median"],
  ["rustRssMB", "MB", "median"],
  ["workerRssMB", "MB", "median"],
  ["workerIdleCpuPct", "%", "median"],
  ["transferBudgetAddedBytes", "B", "max"],
] as const;

export function seriesOf(metrics: LocalMirrorMetrics) {
  const out = new Map<string, number[]>();

  const add = (k: string, v: number | undefined) =>
    void (v !== undefined && (out.get(k) ?? out.set(k, []).get(k)!).push(v));

  for (const r of metrics.runs) {
    for (const p of ["lan", "relay"] as const)
      if (r[p])
        for (const k of [
          ...LATENCY,
          "liveEditDuplicateEchoes",
          "coldUnwarmedWave01Ms",
          "wave1WireBytes",
          "worktreeDeltaWireBytes",
        ] as const)
          add(`${p}.${k}`, r[p][k]);

    for (const [k] of SCALARS) add(k, r[k]);
  }

  return out;
}

export function workloadMismatch(a: LocalMirrorMetrics, b: LocalMirrorMetrics) {
  const pa = String(a.meta.profile ?? "full");
  const pb = String(b.meta.profile ?? "full");

  if (pa !== pb) return `before is a ${pa} run and after is a ${pb} run`;
  const fa = a.meta.fixtureFiles;
  const fb = b.meta.fixtureFiles;

  return fa !== undefined && fb !== undefined && fa !== fb
    ? `before used ${fa} fixture files and after used ${fb}`
    : undefined;
}

export function evaluateBudgets(metrics: LocalMirrorMetrics) {
  const s = seriesOf(metrics);

  const checks: {
    metric: string;
    measured: number;
    ceiling: number;
    unit: string;
    passed: boolean;
  }[] = [];

  const check = (
    metric: string,
    ceiling: number,
    unit: string,
    agg: "median" | "max" = "median",
  ) => {
    const v = s.get(metric);

    if (!v?.length) return;
    const measured = agg === "max" ? Math.max(...v) : median(v)!;
    checks.push({ metric, measured, ceiling, unit, passed: measured <= ceiling });
  };

  for (const p of ["lan", "relay"] as const) {
    for (const k of LATENCY) check(`${p}.${k}`, LOCAL_MIRROR_BUDGETS[k][p], "ms");
    check(`${p}.liveEditDuplicateEchoes`, 0, "echoes", "max");
  }

  for (const [k, u, agg] of SCALARS) check(k, LOCAL_MIRROR_BUDGETS[k], u, agg);
  const failures = checks.filter((c) => !c.passed);

  return {
    passed: failures.length === 0 && checks.length > 0,
    checks,
    failures,
    table: [
      "| metric | measured | budget | status |",
      "| :-- | --: | --: | :-: |",
      ...checks.map(
        (c) =>
          `| ${c.metric} | ${round(c.measured, 2)} ${c.unit} | <= ${c.ceiling} ${c.unit} | ${c.passed ? "PASS" : "FAIL"} |`,
      ),
    ].join("\n"),
  };
}

export const summaryTable = (m: LocalMirrorMetrics) => {
  const warns = loadWarnings("run", m);

  return [
    "### Local Mirror performance summary",
    "",
    `commit \`${m.meta.commit ?? "unknown"}\` (${m.runs.length} runs), profile \`${m.meta.profile ?? "full"}\`, fixture \`${m.meta.fixtureFiles ?? "unknown"}\` files, ${m.meta.platform ?? "unknown"}`,
    "",
    evaluateBudgets(m).table,
    ...(warns.length ? ["", ...warns.map((w) => `> Warning: ${w}`)] : []),
  ].join("\n");
};

export const compareLocalMirrorMetrics = (
  a: LocalMirrorMetrics,
  b: LocalMirrorMetrics,
  threshold = 10,
  floors?: Report.Floors,
) => ({
  ...Report.compareSeries(
    seriesOf(a),
    seriesOf(b),
    [
      "### Local Mirror metrics (lower is better)",
      "",
      `before \`${a.meta.commit ?? "unknown"}\` (${a.runs.length} runs), after \`${b.meta.commit ?? "unknown"}\` (${b.runs.length} runs)`,
    ],
    threshold,
    floors,
  ),
  warnings: [...loadWarnings("before", a), ...loadWarnings("after", b)],
});

type OkRes =
  | { ok: true; localPath: string; hydrationSource?: string }
  | { ok: false; message: string };

type Pool = { awaitPendingReplenishments(): Promise<void>; dispose(): Promise<void> };

type BaseOpt = ReturnType<typeof makeTransport> & {
  cacheRoot: string;
  requestAccess: ReturnType<typeof makeTicketBroker>;
};

type EngMod = {
  createLocalMirrorSingleFileEngine: (o: BaseOpt) => {
    materializeFile(i: Record<string, string>): Promise<OkRes>;
    closeFile(i: Record<string, string>): Promise<void>;
    flushPending(): Promise<void>;
    dispose(): Promise<void>;
  };
  createLocalMirrorWorkspaceEngine: (
    o: BaseOpt & {
      standbyPool: Pool;
      diagnostics: object;
      onMirrorStateChange?: (mirrors: readonly DesktopLocalMirrorWorkspaceStatus[]) => void;
    },
  ) => {
    openWorkspace(i: Record<string, string>): Promise<OkRes>;
    stopMirror(i: {
      environmentId: EnvironmentId;
      workspaceRoot: string;
      removeFiles: boolean;
    }): Promise<boolean>;
    listMirrors(): readonly unknown[];
    flushPending(): Promise<void>;
    dispose(): Promise<void>;
  };
  createLocalMirrorStandbyPool: (o: { cacheRoot: string }) => Pool;
  createLocalMirrorDiagnostics: () => object;
};

const decMetrics = S.decodeUnknownSync(LocalMirrorMetrics);
const decFloors = S.decodeUnknownSync(Report.Floors);
const decTicket = S.decodeUnknownSync(S.Struct(same("ticket expiresAt", OS)));

const decHoldRes = S.decodeUnknownSync(
  S.Struct(same("workerRssMB workerIdleCpuPct workerActiveMirrors", N)),
);

const decScan = S.decodeUnknownOption(
  S.Struct({
    type: OS,
    durationMs: ON,
    entries: S.optional(
      S.Array(
        S.Struct({
          ...same("kind relativePath", OS),
          sha256: S.optional(S.NullOr(S.String)),
          ...same("sizeBytes mtimeMs ino", ON),
        }),
      ),
    ),
  }),
);

const j = NodePath.join;
const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const nowMs = () => Number(process.hrtime.bigint()) / 1e6;

const execOut = (cmd: string, args: string[], cwd?: string, env?: NodeJS.ProcessEnv) =>
  NodeChildProcess.execFileSync(cmd, args, {
    cwd,
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();

const poll = async (
  ms: number,
  maxMs: number,
  check: () => Promise<boolean>,
  err?: string | (() => string),
) => {
  for (const end = nowMs() + maxMs; nowMs() < end;) {
    if (await check()) return;
    await delay(ms);
  }

  if (err) throw new Error(Predicate.isFunction(err) ? err() : err);
};

async function buildEnginesBundle(checkout: string, out: string): Promise<EngMod> {
  const lmDir = j(checkout, "apps/desktop/src/localMirror");
  await Esbuild.build({
    stdin: {
      contents: "SingleFileEngine WorkspaceEngine StandbyPool Diagnostics"
        .split(" ")
        .map((n) => `export * from ${JSON.stringify(j(lmDir, `LocalMirror${n}.ts`))};`)
        .join("\n"),
      resolveDir: checkout,
      loader: "ts",
    },
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    treeShaking: true,
    external: ["electron"],
    outfile: out,
    banner: {
      js: 'import { createRequire as __r } from "node:module"; const require = __r(import.meta.url);',
    },
  });

  // SAFETY: bundled checkout exports the 4 Desktop Local Mirror engine factories.
  return (await import(NodeURL.pathToFileURL(out).href)) as EngMod;
}

async function mintTicket(origin: string, token: string) {
  const res = await globalThis.fetch(`${origin}/api/auth/websocket-ticket/local-mirror`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: "{}",
  });

  if (!res.ok) throw new Error(`Ticket mint failed (HTTP ${res.status})`);
  const { ticket, expiresAt } = decTicket(await res.json());

  if (!ticket) throw new Error("Empty local-mirror ticket");
  const exp = expiresAt ? Date.parse(expiresAt) : Number.NaN;

  return { ticket, expiresAtMillis: Number.isFinite(exp) ? exp : Date.now() + 240_000 };
}

function makeTicketBroker(origin: string, token: string, envId: EnvironmentId) {
  let cached: { ticket: string; expiresAtMillis: number } | null = null;

  return async (req?: { forceRefresh?: boolean }) => {
    if (req?.forceRefresh || !cached || cached.expiresAtMillis - Date.now() < 30_000)
      cached = await mintTicket(origin, token);

    return { httpBaseUrl: origin, ...cached, environmentId: envId, readOnly: false };
  };
}

function makeTransport(
  rttMs: number,
  c: { putCount: number; wave1WireBytes: number; worktreeDeltaWireBytes: number },
  mbps?: number,
) {
  const half = rttMs / 2;
  const bps = mbps && mbps > 0 ? (mbps * 1e6) / 8_000 : 0;

  const fetchFn = async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();

    if (method === "PUT" && url.includes(C.LOCAL_MIRROR_FILE_ROUTE)) c.putCount += 1;

    if (half > 0) await delay(half);
    const res = await globalThis.fetch(input, init);

    if (half > 0) await delay(half);

    const key =
      method === "GET" && url.includes(C.LOCAL_MIRROR_PACK_ROUTE) && url.includes("wave=1")
        ? "wave1WireBytes"
        : method === "POST" && url.includes(C.LOCAL_MIRROR_WORKTREE_DELTA_ROUTE)
          ? "worktreeDeltaWireBytes"
          : null;

    if (!res.body || (!key && bps <= 0)) return res;
    let t0 = 0;
    let total = 0;

    return new Response(
      res.body.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          async transform(chunk, ctrl) {
            if (key) c[key] += chunk.byteLength;

            if (bps > 0) {
              t0 ||= nowMs();
              total += chunk.byteLength;
              const wait = total / bps - (nowMs() - t0);

              if (wait >= 1) await delay(wait);
            }

            ctrl.enqueue(chunk);
          },
        }),
      ),
      { status: res.status, statusText: res.statusText, headers: res.headers },
    );
  };

  return {
    fetchFn,
    ...(half > 0 && {
      createWebSocket: (url: string) => {
        const ws = new globalThis.WebSocket(url);

        return {
          get readyState() {
            return ws.readyState;
          },
          addEventListener: (type: string, fn: (ev: { readonly data?: string }) => void) =>
            ws.addEventListener(type, (ev) => {
              const p = "data" in ev && Predicate.isString(ev.data) ? { data: ev.data } : {};

              if (type === "message") setTimeout(() => fn(p), half);
              else fn(p);
            }),
          send: (data: string) => setTimeout(() => ws.readyState === 1 && ws.send(data), half),
          close: () => ws.close(),
        };
      },
    }),
  };
}

function createFixture(dir: string, totalFiles: number) {
  const primaryRoot = j(dir, "monorepo");
  const worktreeRoot = j(dir, "wt-delta");
  const tertiaryWorktreeRoot = j(dir, "wt-third");

  const write = (root: string, rel: string, body: string | Uint8Array) => (
    NodeFS.mkdirSync(NodePath.dirname(j(root, rel)), { recursive: true }),
    NodeFS.writeFileSync(j(root, rel), body)
  );

  const git = (cwd: string, ...args: string[]) =>
    execOut("git", ["-c", "user.name=Bench", "-c", "user.email=b@t3", ...args], cwd);

  const rem = Math.max(20, totalFiles - 2);
  const w1 = Math.max(10, Math.round(rem * 0.6));
  const w2 = Math.max(5, Math.round(rem * 0.3));
  const wave1: string[] = [];
  write(primaryRoot, "package.json", '{"name":"@bench/monorepo","private":true}');
  write(primaryRoot, "README.md", "# Bench\n");

  for (let i = 0; i < rem; i += 1) {
    const rel =
      i < w1
        ? `packages/pkg-${i % 10}/src/f-${i}.ts`
        : i < w1 + w2
          ? `packages/pkg-${i % 10}/src/f-${i}.test.ts`
          : `assets/b-${i % 20}/a-${i}.bin`;

    if (i < w1) wave1.push(rel);
    write(
      primaryRoot,
      rel,
      i < w1 + w2 ? `export const v_${i} = ${i};\n` : new Uint8Array(512).fill(i & 0xff),
    );
  }

  git(primaryRoot, "init", "-q", "-b", "main");
  git(primaryRoot, "add", "-A");
  git(primaryRoot, "commit", "-qm", "init");

  const addWt = (wt: string, branch: string, n: number, tag: string, withDelta = false) => {
    git(primaryRoot, "worktree", "add", "-q", "-b", branch, wt, "main");

    for (const [i, r] of wave1.slice(0, n).entries())
      NodeFS.appendFileSync(j(wt, r), `\nexport const ${tag}_${i} = ${i};\n`);

    if (withDelta) {
      for (const i of [0, 1, 2])
        write(wt, `packages/pkg-0/src/added-${i}.ts`, `export const a_${i} = ${i};\n`);

      for (const r of wave1.slice(-2)) NodeFS.rmSync(j(wt, r), { force: true });
    }

    git(wt, "add", "-A");
    git(wt, "commit", "-qm", branch);

    return git(wt, "rev-parse", "HEAD");
  };

  return {
    primaryRoot,
    worktreeRoot,
    tertiaryWorktreeRoot,
    baseCommitSha: git(primaryRoot, "rev-parse", "HEAD"),
    worktreeCommitSha: addWt(worktreeRoot, "feat/delta", Math.min(20, wave1.length - 2), "p", true),
    tertiaryCommitSha: addWt(tertiaryWorktreeRoot, "feat/third", Math.min(5, wave1.length), "t"),
    sampleSingleFile: wave1[0] ?? "README.md",
    liveEditFile: wave1[1] ?? "README.md",
  };
}

async function measureRustWarmScan(checkout: string, root: string, iters: number) {
  const bin = resolveLocalMirrorFsBinary({ repoRoot: checkout });

  if (!bin.ok) throw new Error(`native/local-mirror-fs not found (${bin.reason}).`);

  const child = NodeChildProcess.spawn(bin.path, [], {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });

  if (!child.pid) throw new Error("Failed to spawn native/local-mirror-fs");

  let stderrTail = "";
  child.stderr.on(
    "data",
    (c: Buffer) => void (stderrTail = (stderrTail + c.toString("utf8")).slice(-4000)),
  );

  const exited = new Promise<string>((resolve) =>
    child.once("exit", (code, signal) => resolve(`code=${String(code)} signal=${String(signal)}`)),
  );

  const rl = NodeReadline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  const iter = rl[Symbol.asyncIterator]();

  const recv = async (want: string) => {
    for (;;) {
      const { value, done } = await iter.next();

      if (done) throw new Error(`Rust helper closed unexpectedly (${await exited})\n${stderrTail}`);
      const m = decScan(JSON.parse(value));

      if (Option.isSome(m) && m.value.type === want) return m.value;
    }
  };

  const cache = new Map<
    string,
    { sizeBytes: number; mtimeMs: number; ino: number; sha256: string }
  >();

  const scan = (requestId: string) => (
    child.stdin.write(
      `${JSON.stringify({ version: 1, type: "scan", requestId, root, statCache: Object.fromEntries(cache), ignoreDirs: [".git", "node_modules", "target"], computeSha256: true })}\n`,
    ),
    recv("scanResult")
  );

  try {
    await recv("hello");

    for (const e of (await scan("cold-0")).entries ?? []) {
      const { kind, relativePath, sha256, sizeBytes, mtimeMs, ino } = e;

      if (
        kind === "file" &&
        relativePath &&
        sha256 &&
        sizeBytes != null &&
        mtimeMs != null &&
        ino != null
      )
        cache.set(relativePath, { sizeBytes, mtimeMs, ino, sha256 });
    }

    const durations: number[] = [];
    let peakRss = 0;
    let scannedFiles = cache.size;
    // oxlint-disable-next-line t3code/no-global-process-runtime -- standalone non-Effect benchmark script
    const isLinux = NodeOS.platform() === "linux";

    for (let i = 0; i < iters; i += 1) {
      const r = await scan(`warm-${i}`);
      durations.push(r.durationMs ?? 0);
      scannedFiles = r.entries?.length ?? scannedFiles;

      const kb = isLinux
        ? /VmRSS:\s+(\d+)/.exec(NodeFS.readFileSync(`/proc/${child.pid}/status`, "utf8"))?.[1]
        : execOut("ps", ["-o", "rss=", "-p", `${child.pid}`]);

      if (kb) peakRss = Math.max(peakRss, Number(kb) / 1024);
    }

    child.stdin.end('{"version":1,"type":"shutdown"}\n');

    return { warmScanMs: round(median(durations) ?? 0, 2), rssMB: round(peakRss, 2), scannedFiles };
  } finally {
    rl.close();

    if (child.exitCode === null && !child.killed) child.kill("SIGTERM");
  }
}

const HOLD_SCRIPT = `import * as fs from "node:fs";import * as fsp from "node:fs/promises";import * as url from "node:url";
const c=JSON.parse(process.argv[2]),e=await import(url.pathToFileURL(c.bundle).href),sl=(m)=>new Promise((r)=>setTimeout(r,m)),ms=()=>Number(process.hrtime.bigint())/1e6;
let tk=null;const requestAccess=async(q)=>{if(q?.forceRefresh||!tk||tk.expiresAtMillis-Date.now()<3e4){const b=await(await fetch(c.origin+"/api/auth/websocket-ticket/local-mirror",{method:"POST",headers:{Authorization:"Bearer "+c.token,"Content-Type":"application/json"},body:"{}"})).json();tk={ticket:b.ticket,expiresAtMillis:Date.parse(b.expiresAt)||Date.now()+24e4};}return{httpBaseUrl:c.origin,...tk,environmentId:c.envId,readOnly:false};};
fs.mkdirSync(c.cacheRoot,{recursive:true,mode:0o700});const p=e.createLocalMirrorStandbyPool({cacheRoot:c.cacheRoot}),w=e.createLocalMirrorWorkspaceEngine({cacheRoot:c.cacheRoot,fetchFn:fetch,requestAccess,standbyPool:p,diagnostics:e.createLocalMirrorDiagnostics()});
try{for(const[workspaceRoot,workspaceLabel,s]of c.roots){const r=await w.openWorkspace({environmentId:c.envId,environmentLabel:"bench-env",projectId:"bench-monorepo",baseCommitSha:c.baseCommitSha,workspaceRoot,workspaceLabel,...(s?{targetCommitSha:s}:undefined)});if(!r.ok)throw new Error("Hold open failed: "+r.message);await Promise.all([w.flushPending(),p.awaitPendingReplenishments()]);}
await sl(1e3);const u0=process.cpuUsage(),t0=ms();let pk=process.memoryUsage().rss;for(let s=0;s<c.idleSecs;s++){await sl(1e3);pk=Math.max(pk,process.memoryUsage().rss);}const u=process.cpuUsage(u0);
console.log(JSON.stringify({workerRssMB:Math.round(pk/1048576*100)/100,workerIdleCpuPct:Math.round((u.user+u.system)/1e4/Math.max(0.1,(ms()-t0)/1e3)*100)/100,workerActiveMirrors:w.listMirrors().length}));}finally{await Promise.all([w.dispose(),p.dispose()]);await fsp.rm(c.cacheRoot,{recursive:true,force:true}).catch(()=>undefined);}`;

async function runOnce(
  checkout: string,
  profile: { files: number; rustIters: number; idleSecs: number },
  opts: { relayMbps?: number; coldServerPack?: boolean },
): Promise<LocalMirrorRun> {
  const startedAt = nowMs();
  const tempDir = await NodeFSP.mkdtemp(j(NodeOS.tmpdir(), "t3-lm-metrics-"));
  const fixtureDir = j(tempDir, "fx");
  const cacheDir = j(tempDir, "c");
  const serverBase = j(tempDir, "sb");
  const benchHome = j(tempDir, "h");
  let serverChild: NodeChildProcess.ChildProcess | null = null;

  try {
    for (const d of [fixtureDir, cacheDir, j(serverBase, "userdata"), benchHome])
      NodeFS.mkdirSync(d, { recursive: true });
    const fx = createFixture(fixtureDir, profile.files);
    const rust = await measureRustWarmScan(checkout, fx.primaryRoot, profile.rustIters);
    const bundlePath = j(tempDir, "engines-bundle.mjs");
    const eng = await buildEnginesBundle(checkout, bundlePath);
    const serverDir = j(checkout, "apps/server");

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: benchHome,
      USERPROFILE: benchHome,
      OTEL_SDK_DISABLED: "true",
      T3CODE_DEV_SEED: "0",
    };

    delete env.T3CODE_HOME;

    const port = await new Promise<number>((res, rej) => {
      const s = NodeNet.createServer()
        .once("error", rej)
        .listen(0, "127.0.0.1", () => {
          const a = s.address();
          s.close(() => res(Predicate.isObject(a) && Predicate.isNumber(a.port) ? a.port : 0));
        });
    });

    serverChild = NodeChildProcess.spawn(
      process.execPath,
      [
        "src/bin.ts",
        "serve",
        "--base-dir",
        serverBase,
        "--port",
        `${port}`,
        "--host",
        "127.0.0.1",
        fx.primaryRoot,
      ],
      { cwd: serverDir, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
    );
    let srvOut = "";
    serverChild.stdout?.on("data", (c: Buffer) => (srvOut = `${srvOut}${c}`.slice(-4_000)));
    serverChild.stderr?.on("data", (c: Buffer) => (srvOut = `${srvOut}${c}`.slice(-8_000)));
    const origin = `http://127.0.0.1:${port}`;
    await poll(
      100,
      60_000,
      async () => {
        if (serverChild && serverChild.exitCode !== null)
          throw new Error(`bench server exited (${serverChild.exitCode}):\n${srvOut}`);

        return (
          (await globalThis.fetch(`${origin}/`).then(
            (r) => (void r.body?.cancel(), r.status > 0),
            () => false,
          )) && NodeFS.existsSync(j(serverBase, "userdata/server-runtime.json"))
        );
      },
      () => `bench server never ready:\n${srvOut}`,
    );

    const cli = (...args: string[]) =>
      execOut(process.execPath, ["src/bin.ts", ...args, "--base-dir", serverBase], serverDir, env);

    for (const r of [fx.primaryRoot, fx.worktreeRoot, fx.tertiaryWorktreeRoot])
      cli("project", "add", r);
    const token = cli("auth", "session", "issue", "--token-only");
    const adminTicket = (await mintTicket(origin, token)).ticket;

    const probeQ = new URLSearchParams({
      workspaceRoot: fx.primaryRoot,
      relativePath: "README.md",
    });

    const probe = await globalThis.fetch(`${origin}${C.LOCAL_MIRROR_FILE_ROUTE}?${probeQ}`, {
      headers: { [C.LOCAL_MIRROR_TICKET_HEADER]: adminTicket },
    });

    await probe.arrayBuffer();
    const rawEnvId = probe.headers.get(C.LOCAL_MIRROR_ENVIRONMENT_ID_HEADER);

    if (!rawEnvId) throw new Error(`Missing ${C.LOCAL_MIRROR_ENVIRONMENT_ID_HEADER}`);
    const envId = EnvironmentId.make(rawEnvId);
    const packWarmUrl = `${origin}${C.LOCAL_MIRROR_PACK_ROUTE}?${new URLSearchParams({ workspaceRoot: fx.primaryRoot, encoding: "zstd", wave: "0", shards: "4" })}`;

    const measure = async (kind: "lan" | "relay", rttMs: number, mbps?: number) => {
      const cacheRoot = j(cacheDir, `${kind}-${Date.now()}`);
      const c = { putCount: 0, wave1WireBytes: 0, worktreeDeltaWireBytes: 0 };
      const transport = makeTransport(rttMs, c, mbps);
      const requestAccess = makeTicketBroker(origin, token, envId);
      NodeFS.mkdirSync(cacheRoot, { recursive: true, mode: 0o700 });
      const pool = eng.createLocalMirrorStandbyPool({ cacheRoot });
      const base = { cacheRoot, ...transport, requestAccess };

      const stLog: string[] = [];

      const ws = eng.createLocalMirrorWorkspaceEngine({
        ...base,
        onMirrorStateChange: (mirrors) =>
          void stLog.push(`${nowMs().toFixed(1)} ${JSON.stringify(mirrors)}`),
        standbyPool: pool,
        diagnostics: eng.createLocalMirrorDiagnostics(),
      });

      const sf = eng.createLocalMirrorSingleFileEngine(base);

      const open = async (
        workspaceRoot: string,
        workspaceLabel: string,
        targetCommitSha?: string,
        flush = false,
      ) => {
        const t0 = nowMs();

        const r = await ws.openWorkspace({
          environmentId: envId,
          environmentLabel: "bench-env",
          projectId: "bench-monorepo",
          baseCommitSha: fx.baseCommitSha,
          workspaceRoot,
          workspaceLabel,
          ...(targetCommitSha && { targetCommitSha }),
        });

        const ms = nowMs() - t0;

        if (!r.ok) throw new Error(`Mirror open (${workspaceLabel}) failed: ${r.message}`);

        if (flush) await Promise.all([ws.flushPending(), pool.awaitPendingReplenishments()]);

        return [ms, r] as const;
      };

      try {
        let coldUnwarmedWave01Ms: number | undefined;

        if (opts.coldServerPack) {
          coldUnwarmedWave01Ms = round((await open(fx.primaryRoot, "monorepo"))[0], 1);
          await ws.stopMirror({
            environmentId: envId,
            workspaceRoot: fx.primaryRoot,
            removeFiles: true,
          });
          await ws.flushPending();
        }

        await poll(
          250,
          30_000,
          async () => {
            const r = await globalThis.fetch(packWarmUrl, {
              headers: { [C.LOCAL_MIRROR_TICKET_HEADER]: adminTicket },
            });

            await r.arrayBuffer();

            return r.headers.get(C.LOCAL_MIRROR_PACK_CACHE_HEADER) === "warm";
          },
          "Server pack cache did not warm",
        );
        await requestAccess();

        const sfBase = {
          environmentId: envId,
          environmentLabel: "bench-env",
          workspaceRoot: fx.primaryRoot,
        };

        await sf.materializeFile({ ...sfBase, relativePath: "README.md" });
        await sf.flushPending();
        const tSf = nowMs();

        const singleRes = await sf.materializeFile({
          ...sfBase,
          relativePath: fx.sampleSingleFile,
        });

        const onDemandSingleFileMs = round(nowMs() - tSf, 1);

        if (!singleRes.ok) throw new Error(`Single-file open failed: ${singleRes.message}`);

        for (const relativePath of ["README.md", fx.sampleSingleFile])
          await sf.closeFile({ ...sfBase, relativePath });
        await sf.flushPending();
        c.wave1WireBytes = 0;
        const [coldWave01Ms, coldRes] = await open(fx.primaryRoot, "monorepo", undefined, true);
        const stMark = stLog.length;

        const [warmMirrorOpenMs, warmRes] = await open(fx.primaryRoot, "monorepo");

        // An unexplained 21 s warm open was seen once; dump the state transitions if it recurs.
        if (warmMirrorOpenMs > 1000)
          process.stderr.write(
            `\nslow warm open ${kind} ${warmMirrorOpenMs}ms\n${stLog.slice(Math.max(0, stMark - 8)).join("\n")}\n`,
          );

        if (warmRes.hydrationSource !== "warm") throw new Error("Warm mirror open failed");
        c.worktreeDeltaWireBytes = 0;

        const [worktreeCowDeltaMs] = await open(
          fx.worktreeRoot,
          "monorepo-wt-delta",
          fx.worktreeCommitSha,
          true,
        );

        await delay(290 + rttMs);
        const localPath = j(coldRes.localPath, fx.liveEditFile);
        const remotePath = j(fx.primaryRoot, fx.liveEditFile);
        const original = await NodeFSP.readFile(remotePath, "utf8");

        const edit = async (src: string, dst: string, body: string, puts: number) => {
          c.putCount = 0;
          const t0 = nowMs();
          const tmp = `${src}.${process.pid}-${Math.floor(Math.random() * 1e9)}~`;
          await NodeFSP.writeFile(tmp, body, "utf8");
          await NodeFSP.rename(tmp, src);
          await poll(5, 10_000, () =>
            NodeFSP.readFile(dst, "utf8").then(
              (t) => t === body,
              () => false,
            ),
          );
          const ms = round(nowMs() - t0, 1);
          await delay(300 + rttMs * 2);

          return { ms, echoes: Math.max(0, c.putCount - puts) };
        };

        try {
          const localBody = `${original}\n// bench-l2r-${kind}-${Date.now()}\n`;
          const l2r = await edit(localPath, remotePath, localBody, 1);

          const r2l = await edit(
            remotePath,
            localPath,
            `${localBody}// bench-r2l-${kind}-${Date.now()}\n`,
            0,
          );

          return {
            rttMs,
            onDemandSingleFileMs,
            warmMirrorOpenMs: round(warmMirrorOpenMs, 1),
            worktreeCowDeltaMs: round(worktreeCowDeltaMs, 1),
            coldWave01Ms: round(coldWave01Ms, 1),
            ...(coldUnwarmedWave01Ms !== undefined && { coldUnwarmedWave01Ms }),
            liveEditLocalToRemoteMs: l2r.ms,
            liveEditRemoteToLocalMs: r2l.ms,
            liveEditDuplicateEchoes: l2r.echoes + r2l.echoes,
            wave1WireBytes: c.wave1WireBytes,
            worktreeDeltaWireBytes: c.worktreeDeltaWireBytes,
          };
        } finally {
          await NodeFSP.writeFile(remotePath, original, "utf8").catch(() => undefined);
        }
      } finally {
        await Promise.all([ws.dispose(), sf.dispose(), pool.dispose()]);
        await NodeFSP.rm(cacheRoot, { recursive: true, force: true }).catch(() => undefined);
      }
    };

    const lan = await measure("lan", 0);
    const relay = await measure("relay", 80, opts.relayMbps);
    const holdFile = j(tempDir, "hold-rss.mjs");
    NodeFS.writeFileSync(holdFile, HOLD_SCRIPT, "utf8");

    const holdCfg = JSON.stringify({
      bundle: bundlePath,
      origin,
      token,
      envId,
      cacheRoot: j(cacheDir, "hold-rss"),
      idleSecs: profile.idleSecs,
      baseCommitSha: fx.baseCommitSha,
      roots: [
        [fx.primaryRoot, "monorepo", null],
        [fx.worktreeRoot, "monorepo-wt-delta", fx.worktreeCommitSha],
        [fx.tertiaryWorktreeRoot, "monorepo-wt-third", fx.tertiaryCommitSha],
      ],
    });

    const idleOut = execOut(
      process.execPath,
      ["--max-old-space-size=128", "--max-semi-space-size=4", holdFile, holdCfg],
      checkout,
    );

    return {
      machine: {
        load1: round(NodeOS.loadavg()[0] ?? 0, 2),
        otherCpuCores: null,
        minutes: round((nowMs() - startedAt) / 60_000, 1),
      },
      lan,
      relay,
      rustWarmScanMs: rust.warmScanMs,
      rustRssMB: rust.rssMB,
      rustScannedFiles: rust.scannedFiles,
      ...decHoldRes(JSON.parse(idleOut.split("\n").pop() ?? "{}")),
      transferBudgetAddedBytes: 0,
    };
  } finally {
    if (serverChild && serverChild.exitCode === null && !serverChild.killed)
      serverChild.kill("SIGTERM");
    await NodeFSP.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function main() {
  const [sub, ...rest] = process.argv.slice(2);

  const { values: f, positionals: pos } = NodeUtil.parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      quick: { type: "boolean", default: false },
      out: { type: "string" },
      checkout: { type: "string" },
      repeat: { type: "string", default: "1" },
      "no-budgets": { type: "boolean", default: false },
      "relay-mbps": { type: "string" },
      "cold-pack": { type: "boolean", default: false },
      threshold: { type: "string", default: "10" },
      floors: { type: "string" },
    },
  });

  const readJson = (file: string) => JSON.parse(NodeFS.readFileSync(file, "utf8"));
  const read = (file: string) => decMetrics(readJson(file));

  if (sub === "run") {
    const profile = f.quick
      ? { name: "quick", files: 1_000, rustIters: 3, idleSecs: 2 }
      : { name: "full", files: 10_000, rustIters: 5, idleSecs: 5 };

    const checkout = NodePath.resolve(f.checkout ?? j(import.meta.dirname, "../../.."));

    const runOpts = {
      ...(f["relay-mbps"] && { relayMbps: Number(f["relay-mbps"]) }),
      ...(f["cold-pack"] && { coldServerPack: true }),
    };

    const runs: LocalMirrorRun[] = [];

    for (let i = 0; i < Math.max(1, Number(f.repeat) || 1); i += 1)
      runs.push(await runOnce(checkout, profile, runOpts));

    const git = (...args: string[]) =>
      NodeChildProcess.spawnSync("git", args, { cwd: checkout, encoding: "utf8" }).stdout?.trim() ||
      null;

    const metrics: LocalMirrorMetrics = {
      meta: {
        commit: git("rev-parse", "--short", "HEAD"),
        dirty: Boolean(git("status", "--porcelain")),
        // oxlint-disable-next-line t3code/no-global-process-runtime -- standalone non-Effect benchmark script
        platform: `${NodeOS.platform()}-${NodeOS.arch()}`,
        profile: profile.name,
        fixtureFiles: profile.files,
        cpus: NodeOS.cpus().length || null,
      },
      runs,
    };

    const txt = `${JSON.stringify(metrics, null, 2)}\n`;

    if (f.out) {
      NodeFS.mkdirSync(NodePath.dirname(NodePath.resolve(f.out)), { recursive: true });
      NodeFS.writeFileSync(f.out, txt, "utf8");
    } else console.log(txt);
    console.error(`\n${summaryTable(metrics)}\n`);
    const ev = evaluateBudgets(metrics);

    if (!f["no-budgets"] && !ev.passed)
      throw new Error(
        `budget check failed: ${ev.failures.map((x) => `${x.metric}=${x.measured}${x.unit}`).join(", ")}`,
      );
  } else if (sub === "compare") {
    const [a, b] = [read(pos[0]!), read(pos[1]!)];
    const mismatch = workloadMismatch(a, b);

    if (mismatch) throw new Error(mismatch);
    const floors = f.floors ? decFloors(readJson(f.floors)) : undefined;
    const res = compareLocalMirrorMetrics(a, b, Number(f.threshold) || 10, floors);
    console.log(res.table);

    for (const w of res.warnings) console.error(`Warning: ${w}`);

    if (res.regressed.length > 0) throw new Error(`regressed: ${res.regressed.join(", ")}`);
  } else if (sub === "summary") console.log(summaryTable(read(pos[0]!)));
  else throw new Error("Usage: local-mirror-metrics <run|compare|summary> [options]");
}

if (import.meta.main) {
  void main().catch((err) => {
    console.error(`local-mirror-metrics: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
}
