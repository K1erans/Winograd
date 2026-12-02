#!/usr/bin/env node
// Isolated Node worker process driving a checkout's real Desktop Local Mirror engines
// (LocalMirrorSingleFileEngine, LocalMirrorWorkspaceEngine, LocalMirrorStandbyPool) so the
// parent benchmark can measure end-to-end latencies, zero-echo live sync, and exact worker
// RSS / idle CPU across 3 active mirrors.
// @effect-diagnostics nodeBuiltinImport:off globalFetch:off globalTimers:off globalConsole:off globalDate:off globalRandom:off -- Standalone benchmark worker process running outside the Effect server runtime.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";

import {
  EnvironmentId,
  LOCAL_MIRROR_FILE_ROUTE,
  LOCAL_MIRROR_OPS_ROUTE,
  LOCAL_MIRROR_PACK_CACHE_HEADER,
  LOCAL_MIRROR_PACK_ROUTE,
  LOCAL_MIRROR_TICKET_HEADER,
  LOCAL_MIRROR_WORKTREE_DELTA_ROUTE,
  type DesktopLocalMirrorAccessCredentials,
  type DesktopLocalMirrorFileStatus,
  type DesktopLocalMirrorMaterializeFileInput,
  type DesktopLocalMirrorMaterializeFileResult,
  type DesktopLocalMirrorOpenWorkspaceInput,
  type DesktopLocalMirrorOpenWorkspaceResult,
  type DesktopLocalMirrorWorkspaceStatus,
} from "@t3tools/contracts";

import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import { LocalMirrorProfileMetrics } from "./report.ts";

interface SingleFileEngineLike {
  readonly materializeFile: (
    input: DesktopLocalMirrorMaterializeFileInput,
  ) => Promise<DesktopLocalMirrorMaterializeFileResult>;
  readonly closeFile: (input: {
    readonly environmentId: EnvironmentId;
    readonly workspaceRoot: string;
    readonly relativePath: string;
  }) => Promise<void>;
  readonly listStatus: () => readonly DesktopLocalMirrorFileStatus[];
  readonly flushPending: () => Promise<void>;
  readonly dispose: () => Promise<void>;
}

interface WorkspaceEngineLike {
  readonly openWorkspace: (
    input: DesktopLocalMirrorOpenWorkspaceInput,
  ) => Promise<DesktopLocalMirrorOpenWorkspaceResult>;
  readonly stopMirror: (input: {
    readonly environmentId: EnvironmentId;
    readonly workspaceRoot: string;
    readonly removeFiles?: boolean;
  }) => Promise<boolean>;
  readonly listMirrors: () => readonly DesktopLocalMirrorWorkspaceStatus[];
  readonly flushPending: () => Promise<void>;
  readonly dispose: () => Promise<void>;
}

interface StandbyPoolLike {
  readonly hasStandby: (projectId: string) => boolean;
  readonly awaitPendingReplenishments: () => Promise<void>;
  readonly dispose: () => Promise<void>;
}

interface WebSocketEventLike {
  readonly data?: string | ArrayBuffer | Uint8Array;
  readonly code?: number;
}

interface WebSocketLike {
  readonly readyState: number;
  readonly addEventListener: (
    type: "open" | "message" | "close" | "error",
    listener: (event: WebSocketEventLike) => void,
  ) => void;
  readonly send: (data: string) => void;
  readonly close: () => void;
}

interface AccessRequestLike {
  readonly forceRefresh?: boolean;
}

interface SingleFileEngineOptionsLike {
  readonly cacheRoot: string;
  readonly fetchFn?: (input: string | URL, init?: RequestInit) => Promise<Response>;
  readonly createWebSocket?: (url: string) => WebSocketLike;
  readonly requestAccess: (
    request?: AccessRequestLike,
  ) => Promise<DesktopLocalMirrorAccessCredentials>;
}

interface StandbyPoolOptionsLike {
  readonly cacheRoot: string;
}

interface DiagnosticsLike {
  readonly getSnapshot?: () => object;
}

interface WorkspaceEngineOptionsLike {
  readonly cacheRoot: string;
  readonly fetchFn?: (input: string | URL, init?: RequestInit) => Promise<Response>;
  readonly createWebSocket?: (url: string) => WebSocketLike;
  readonly requestAccess: (
    request?: AccessRequestLike,
  ) => Promise<DesktopLocalMirrorAccessCredentials>;
  readonly standbyPool?: StandbyPoolLike;
  readonly diagnostics?: DiagnosticsLike;
}

export interface CheckoutEngines {
  readonly createSingleFileEngine: (options: SingleFileEngineOptionsLike) => SingleFileEngineLike;
  readonly createWorkspaceEngine: (options: WorkspaceEngineOptionsLike) => WorkspaceEngineLike;
  readonly createStandbyPool: (options: StandbyPoolOptionsLike) => StandbyPoolLike;
  readonly createDiagnostics: () => DiagnosticsLike;
}

export const MeasureProfileCommandSchema = Schema.Struct({
  id: Schema.String,
  type: Schema.Literal("measureProfile"),
  profile: Schema.Literals(["lan", "relay"]),
  rttMs: Schema.Number,
  serverOrigin: Schema.String,
  token: Schema.String,
  environmentId: Schema.String,
  primaryRoot: Schema.String,
  worktreeRoot: Schema.String,
  baseCommitSha: Schema.String,
  worktreeCommitSha: Schema.String,
  sampleSingleFile: Schema.String,
  liveEditFile: Schema.String,
});

export const HoldThreeMirrorsCommandSchema = Schema.Struct({
  id: Schema.String,
  type: Schema.Literal("holdThreeMirrors"),
  serverOrigin: Schema.String,
  token: Schema.String,
  environmentId: Schema.String,
  primaryRoot: Schema.String,
  worktreeRoot: Schema.String,
  tertiaryWorktreeRoot: Schema.String,
  baseCommitSha: Schema.String,
  worktreeCommitSha: Schema.String,
  tertiaryCommitSha: Schema.String,
});

export const ShutdownCommandSchema = Schema.Struct({
  id: Schema.String,
  type: Schema.Literal("shutdown"),
});

export const WorkerCommandSchema = Schema.Union([
  MeasureProfileCommandSchema,
  HoldThreeMirrorsCommandSchema,
  ShutdownCommandSchema,
]);

export type MeasureProfileCommand = typeof MeasureProfileCommandSchema.Type;

export type HoldThreeMirrorsCommand = typeof HoldThreeMirrorsCommandSchema.Type;

export type ShutdownCommand = typeof ShutdownCommandSchema.Type;

export type WorkerCommand = typeof WorkerCommandSchema.Type;

export const WorkerReplySchema = Schema.Union([
  Schema.Struct({
    id: Schema.String,
    ok: Schema.Literal(true),
    metrics: Schema.optionalKey(LocalMirrorProfileMetrics),
    activeMirrors: Schema.optionalKey(Schema.Number),
  }),
  Schema.Struct({
    id: Schema.String,
    ok: Schema.Literal(false),
    error: Schema.String,
  }),
]);

export type WorkerReply = typeof WorkerReplySchema.Type;

const TicketResponseSchema = Schema.Struct({
  ticket: Schema.String,
  expiresAt: Schema.optionalKey(Schema.String),
});

const decodeWorkerCommand = Schema.decodeUnknownOption(Schema.fromJsonString(WorkerCommandSchema));
const decodeTicketResponse = Schema.decodeUnknownOption(TicketResponseSchema);

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const nowMs = () => Number(process.hrtime.bigint()) / 1e6;

interface TransportCounters {
  putCount: number;
  opsCount: number;
  wave1WireBytes: number;
  worktreeDeltaWireBytes: number;
}

function wrapBodyByteCounter(response: Response, onBytes: (bytes: number) => void): Response {
  if (response.body === null) return response;

  const counterStream = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      onBytes(chunk.byteLength);
      controller.enqueue(chunk);
    },
  });

  const piped = response.body.pipeThrough(counterStream);

  return new Response(piped, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

function createMeasuredFetch(
  rttMs: number,
  counters: TransportCounters,
): (input: string | URL, init?: RequestInit) => Promise<Response> {
  const halfRtt = rttMs / 2;

  return async (input, init) => {
    const urlText = Predicate.isString(input) ? input : input.toString();
    const method = (init?.method ?? "GET").toUpperCase();

    if (method === "PUT" && urlText.includes(LOCAL_MIRROR_FILE_ROUTE)) {
      counters.putCount += 1;
    } else if (method === "POST" && urlText.includes(LOCAL_MIRROR_OPS_ROUTE)) {
      counters.opsCount += 1;
    }

    if (halfRtt > 0) {
      await delay(halfRtt);
    }

    const response = await globalThis.fetch(input, init);

    if (halfRtt > 0) {
      await delay(halfRtt);
    }

    if (
      method === "GET" &&
      urlText.includes(LOCAL_MIRROR_PACK_ROUTE) &&
      urlText.includes("wave=1")
    ) {
      return wrapBodyByteCounter(response, (bytes) => {
        counters.wave1WireBytes += bytes;
      });
    }

    if (method === "POST" && urlText.includes(LOCAL_MIRROR_WORKTREE_DELTA_ROUTE)) {
      return wrapBodyByteCounter(response, (bytes) => {
        counters.worktreeDeltaWireBytes += bytes;
      });
    }

    return response;
  };
}

function createMeasuredWebSocket(rttMs: number): (url: string) => WebSocketLike {
  const halfRtt = rttMs / 2;

  return (url) => {
    const nativeWs = new globalThis.WebSocket(url);
    let sendChain = Promise.resolve();
    let recvChain = Promise.resolve();

    return {
      get readyState() {
        return nativeWs.readyState;
      },
      addEventListener(type, listener) {
        nativeWs.addEventListener(type, (event) => {
          const payload: WebSocketEventLike =
            "data" in event && Predicate.isString(event.data) ? { data: event.data } : {};

          if (type === "message" && halfRtt > 0) {
            recvChain = recvChain.then(async () => {
              await delay(halfRtt);
              listener(payload);
            });

            return;
          }

          listener(payload);
        });
      },
      send(data) {
        if (halfRtt <= 0) {
          nativeWs.send(data);

          return;
        }

        sendChain = sendChain.then(async () => {
          await delay(halfRtt);

          if (nativeWs.readyState === globalThis.WebSocket.OPEN) {
            nativeWs.send(data);
          }
        });
      },
      close() {
        nativeWs.close();
      },
    };
  };
}

/**
 * Waits until `filePath` equals `expectedContent`, using an fs.watch listener on the parent
 * directory plus an immediate initial check so completion latency reflects real disk arrival.
 */
async function waitForFileContent(
  filePath: string,
  expectedContent: string,
  timeoutMs: number,
): Promise<number> {
  const check = async (): Promise<boolean> => {
    const text = await NodeFSP.readFile(filePath, "utf8").catch(() => null);

    return text === expectedContent;
  };

  if (await check()) {
    return nowMs();
  }

  return await new Promise<number>((resolve, reject) => {
    let settled = false;
    const parentDir = NodePath.dirname(filePath);

    const finish = (timestamp: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(fallback);
      watcher?.close();
      resolve(timestamp);
    };

    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(fallback);
      watcher?.close();
      reject(error);
    };

    const probe = () => {
      void check().then((matched) => {
        if (matched) finish(nowMs());
      });
    };

    let watcher: NodeFS.FSWatcher | null = null;

    try {
      watcher = NodeFS.watch(parentDir, { persistent: false }, () => {
        probe();
      });
    } catch {
      watcher = null;
    }

    const fallback = setInterval(probe, 10);

    const timer = setTimeout(() => {
      fail(new Error(`Timed out after ${timeoutMs} ms waiting for ${filePath} to converge.`));
    }, timeoutMs);
  });
}

async function atomicSaveText(filePath: string, content: string): Promise<void> {
  // Use standard editor atomic-save temp suffix (*~) so OS watchers ignore the transient staging file.
  const tempPath = `${filePath}.${process.pid}-${Math.floor(Math.random() * 1e9)}~`;
  await NodeFSP.writeFile(tempPath, content, "utf8");
  await NodeFSP.rename(tempPath, filePath);
}

async function ensureServerPackWarm(
  serverOrigin: string,
  sessionToken: string,
  workspaceRoot: string,
): Promise<void> {
  const { ticket } = await mintLocalMirrorTicket(serverOrigin, sessionToken);

  const params = new URLSearchParams({
    workspaceRoot,
    encoding: "zstd",
    wave: "0",
    shards: "4",
  });

  const url = `${serverOrigin}${LOCAL_MIRROR_PACK_ROUTE}?${params.toString()}`;
  const headers = { [LOCAL_MIRROR_TICKET_HEADER]: ticket };

  for (let attempt = 0; attempt < 120; attempt += 1) {
    const response = await globalThis.fetch(url, { headers });
    const cacheStatus = response.headers.get(LOCAL_MIRROR_PACK_CACHE_HEADER);
    await response.arrayBuffer();

    if (cacheStatus === "warm") return;
    await delay(250);
  }

  throw new Error(`Server pack cache for ${workspaceRoot} did not become warm in time.`);
}

async function mintLocalMirrorTicket(
  serverOrigin: string,
  sessionToken: string,
): Promise<{ readonly ticket: string; readonly expiresAtMillis: number }> {
  const response = await globalThis.fetch(
    `${serverOrigin}/api/auth/websocket-ticket/local-mirror`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${sessionToken}`,
        "Content-Type": "application/json",
      },
      body: "{}",
    },
  );

  if (!response.ok) {
    throw new Error(`Failed to mint local-mirror ticket (HTTP ${response.status}).`);
  }

  const parsedBody = decodeTicketResponse(await response.json());

  if (Option.isNone(parsedBody) || parsedBody.value.ticket.length === 0) {
    throw new Error("Server returned empty local-mirror ticket.");
  }

  const body = parsedBody.value;

  const parsedExpires =
    body.expiresAt !== undefined ? Date.parse(body.expiresAt) : Date.now() + 240_000;

  return {
    ticket: body.ticket,
    expiresAtMillis: Number.isFinite(parsedExpires) ? parsedExpires : Date.now() + 240_000,
  };
}

function createTicketBroker(
  serverOrigin: string,
  sessionToken: string,
  environmentId: EnvironmentId,
) {
  let cached: { readonly ticket: string; readonly expiresAtMillis: number } | null = null;

  return async (request?: {
    readonly forceRefresh?: boolean;
  }): Promise<DesktopLocalMirrorAccessCredentials> => {
    if (
      request?.forceRefresh === true ||
      cached === null ||
      cached.expiresAtMillis - Date.now() < 30_000
    ) {
      cached = await mintLocalMirrorTicket(serverOrigin, sessionToken);
    }

    return {
      httpBaseUrl: serverOrigin,
      ticket: cached.ticket,
      expiresAtMillis: cached.expiresAtMillis,
      environmentId,
      readOnly: false,
    };
  };
}

async function runProfileMeasurement(
  engines: CheckoutEngines,
  baseCacheRoot: string,
  cmd: MeasureProfileCommand,
): Promise<LocalMirrorProfileMetrics> {
  const envId = EnvironmentId.make(cmd.environmentId);
  const profileCacheRoot = NodePath.join(baseCacheRoot, `profile-${cmd.profile}-${Date.now()}`);
  await NodeFSP.mkdir(profileCacheRoot, { recursive: true, mode: 0o700 });

  const counters: TransportCounters = {
    putCount: 0,
    opsCount: 0,
    wave1WireBytes: 0,
    worktreeDeltaWireBytes: 0,
  };

  const fetchFn = createMeasuredFetch(cmd.rttMs, counters);
  const createWebSocket = createMeasuredWebSocket(cmd.rttMs);
  const diagnostics = engines.createDiagnostics();
  const requestAccess = createTicketBroker(cmd.serverOrigin, cmd.token, envId);

  const singleFileEngine = engines.createSingleFileEngine({
    cacheRoot: profileCacheRoot,
    fetchFn,
    createWebSocket,
    requestAccess,
  });

  const standbyPool = engines.createStandbyPool({
    cacheRoot: profileCacheRoot,
  });

  const workspaceEngine = engines.createWorkspaceEngine({
    cacheRoot: profileCacheRoot,
    fetchFn,
    createWebSocket,
    requestAccess,
    standbyPool,
    diagnostics,
  });

  try {
    // Warm server HTTP keep-alive, ticket broker, FS capabilities & server pack cache before timing.
    await ensureServerPackWarm(cmd.serverOrigin, cmd.token, cmd.primaryRoot);
    const access = await requestAccess();
    const probeUrl = `${cmd.serverOrigin}${LOCAL_MIRROR_FILE_ROUTE}?${new URLSearchParams({ workspaceRoot: cmd.primaryRoot, relativePath: "README.md" }).toString()}`;

    const probeResp = await globalThis.fetch(probeUrl, {
      headers: { [LOCAL_MIRROR_TICKET_HEADER]: access.ticket },
    });

    await probeResp.arrayBuffer();

    // Pre-warm single-file engine JIT & native watcher once on README.md (matching a live Desktop UtilityProcess).
    // Keep README.md open until after Step 1 so the native watcher isn't auto-shutdown between warmup and measurement.
    const warmup = await singleFileEngine.materializeFile({
      environmentId: envId,
      environmentLabel: "bench-env",
      workspaceRoot: cmd.primaryRoot,
      relativePath: "README.md",
    });

    // 1. On-Demand single-file cold open (fresh uncached file)
    const singleStart = nowMs();

    const singleResult = await singleFileEngine.materializeFile({
      environmentId: envId,
      environmentLabel: "bench-env",
      workspaceRoot: cmd.primaryRoot,
      relativePath: cmd.sampleSingleFile,
    });

    const onDemandSingleFileMs = nowMs() - singleStart;

    if (!singleResult.ok) {
      throw new Error(`On-Demand single-file open failed: ${singleResult.message}`);
    }

    if (warmup.ok) {
      await singleFileEngine.closeFile({
        environmentId: envId,
        workspaceRoot: cmd.primaryRoot,
        relativePath: "README.md",
      });
    }

    await singleFileEngine.closeFile({
      environmentId: envId,
      workspaceRoot: cmd.primaryRoot,
      relativePath: cmd.sampleSingleFile,
    });
    await singleFileEngine.flushPending();

    // 2. First-ever cold Project open (Wave 0+1 launch gate against warm server pack)
    counters.wave1WireBytes = 0;
    const coldStart = nowMs();

    const coldResult = await workspaceEngine.openWorkspace({
      environmentId: envId,
      environmentLabel: "bench-env",
      workspaceRoot: cmd.primaryRoot,
      workspaceLabel: "monorepo",
      projectId: "bench-monorepo",
      baseCommitSha: cmd.baseCommitSha,
    });

    const coldWave01Ms = nowMs() - coldStart;

    if (!coldResult.ok) {
      throw new Error(`Cold project open failed: ${coldResult.message}`);
    }

    // Drain background Wave 2+3 hydration and standby pool replenishment before warm/worktree tests.
    await workspaceEngine.flushPending();
    await standbyPool.awaitPendingReplenishments();

    // 3. Warm cached mirror open
    const warmStart = nowMs();

    const warmResult = await workspaceEngine.openWorkspace({
      environmentId: envId,
      environmentLabel: "bench-env",
      workspaceRoot: cmd.primaryRoot,
      workspaceLabel: "monorepo",
      projectId: "bench-monorepo",
      baseCommitSha: cmd.baseCommitSha,
    });

    const warmMirrorOpenMs = nowMs() - warmStart;

    if (!warmResult.ok || warmResult.hydrationSource !== "warm") {
      throw new Error(
        `Warm mirror open failed (ok=${warmResult.ok}, source=${warmResult.ok ? warmResult.hydrationSource : "n/a"})`,
      );
    }

    // 4. Cold new Worktree open (Standby CoW + per-file Zstd dict-delta)
    counters.worktreeDeltaWireBytes = 0;
    const wtStart = nowMs();

    const wtResult = await workspaceEngine.openWorkspace({
      environmentId: envId,
      environmentLabel: "bench-env",
      workspaceRoot: cmd.worktreeRoot,
      workspaceLabel: "monorepo-wt-delta",
      projectId: "bench-monorepo",
      baseCommitSha: cmd.baseCommitSha,
      targetCommitSha: cmd.worktreeCommitSha,
    });

    const worktreeCowDeltaMs = nowMs() - wtStart;

    if (!wtResult.ok) {
      throw new Error(`Worktree CoW dict-delta open failed: ${wtResult.message}`);
    }

    await workspaceEngine.flushPending();
    // Wait for deferred standby replenishment to finish before measuring live-edit latency so
    // background 10k-file CoW copying doesn't compete with Step 5/6 disk/event-loop timing.
    await delay(40);
    await standbyPool.awaitPendingReplenishments();

    // Allow watch subscriptions on both ends to finish settling before live-edit measurements.
    await delay(250 + cmd.rttMs);

    const localEditPath = NodePath.join(coldResult.localPath, cmd.liveEditFile);
    const remoteEditPath = NodePath.join(cmd.primaryRoot, cmd.liveEditFile);
    const originalContent = await NodeFSP.readFile(remoteEditPath, "utf8");
    let duplicateEchoes = 0;

    try {
      // 5. Live edit Local -> Remote (atomic save, measure arrival + assert 0 duplicate echoes)
      counters.putCount = 0;
      const localEditContent = `${originalContent}\n// bench-local-to-remote-${cmd.profile}-${Date.now()}\n`;
      const localStart = nowMs();
      const remoteArrivedPromise = waitForFileContent(remoteEditPath, localEditContent, 10_000);
      await atomicSaveText(localEditPath, localEditContent);
      const remoteArrivedAt = await remoteArrivedPromise;
      const liveEditLocalToRemoteMs = remoteArrivedAt - localStart;

      // Wait past watcher settle + RTT to confirm zero duplicate PUT echoes.
      await delay(300 + cmd.rttMs * 2);
      duplicateEchoes += Math.max(0, counters.putCount - 1);

      // 6. Live edit Remote -> Local inline (/ws/local-mirror <=64KB inline delta, 0 upload echoes)
      counters.putCount = 0;
      const remoteEditContent = `${localEditContent}// bench-remote-to-local-${cmd.profile}-${Date.now()}\n`;
      const remoteStart = nowMs();
      const localArrivedPromise = waitForFileContent(localEditPath, remoteEditContent, 10_000);
      await atomicSaveText(remoteEditPath, remoteEditContent);
      const localArrivedAt = await localArrivedPromise;
      const liveEditRemoteToLocalMs = localArrivedAt - remoteStart;

      // Wait past watcher settle + RTT to confirm state-based echo absorption emits 0 uploads.
      await delay(300 + cmd.rttMs * 2);
      duplicateEchoes += counters.putCount;

      return {
        rttMs: cmd.rttMs,
        onDemandSingleFileMs: Math.round(onDemandSingleFileMs * 10) / 10,
        warmMirrorOpenMs: Math.round(warmMirrorOpenMs * 10) / 10,
        worktreeCowDeltaMs: Math.round(worktreeCowDeltaMs * 10) / 10,
        coldWave01Ms: Math.round(coldWave01Ms * 10) / 10,
        liveEditLocalToRemoteMs: Math.round(liveEditLocalToRemoteMs * 10) / 10,
        liveEditRemoteToLocalMs: Math.round(liveEditRemoteToLocalMs * 10) / 10,
        liveEditDuplicateEchoes: duplicateEchoes,
        wave1WireBytes: counters.wave1WireBytes,
        worktreeDeltaWireBytes: counters.worktreeDeltaWireBytes,
      };
    } finally {
      // Restore remote fixture file so subsequent profiles / runs see identical git content.
      await atomicSaveText(remoteEditPath, originalContent).catch(() => undefined);
    }
  } finally {
    await workspaceEngine.dispose();
    await singleFileEngine.dispose();
    await standbyPool.dispose();
    await NodeFSP.rm(profileCacheRoot, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function runWorkerHarness(
  engines: CheckoutEngines,
  baseCacheRoot: string,
): Promise<void> {
  let heldWorkspaceEngine: WorkspaceEngineLike | null = null;
  let heldStandbyPool: StandbyPoolLike | null = null;
  let heldCacheRoot: string | null = null;

  const reply = (payload: WorkerReply) => {
    process.stdout.write(`${JSON.stringify(payload)}\n`);
  };

  const rl = NodeReadline.createInterface({ input: process.stdin, crlfDelay: Infinity });

  for await (const line of rl) {
    const trimmed = line.trim();

    if (trimmed.length === 0) continue;

    const decodedCmd = decodeWorkerCommand(trimmed);

    if (Option.isNone(decodedCmd)) {
      reply({ id: "unknown", ok: false, error: `Invalid worker command: ${trimmed}` });
      continue;
    }

    const cmd = decodedCmd.value;

    try {
      if (cmd.type === "measureProfile") {
        const metrics = await runProfileMeasurement(engines, baseCacheRoot, cmd);
        reply({ id: cmd.id, ok: true, metrics });
      } else if (cmd.type === "holdThreeMirrors") {
        if (heldWorkspaceEngine !== null) {
          await heldWorkspaceEngine.dispose();
          heldWorkspaceEngine = null;
        }

        if (heldStandbyPool !== null) {
          await heldStandbyPool.dispose();
          heldStandbyPool = null;
        }

        heldCacheRoot = NodePath.join(baseCacheRoot, `three-mirrors-${Date.now()}`);
        await NodeFSP.mkdir(heldCacheRoot, { recursive: true, mode: 0o700 });
        const envId = EnvironmentId.make(cmd.environmentId);
        const requestAccess = createTicketBroker(cmd.serverOrigin, cmd.token, envId);

        heldStandbyPool = engines.createStandbyPool({ cacheRoot: heldCacheRoot });
        heldWorkspaceEngine = engines.createWorkspaceEngine({
          cacheRoot: heldCacheRoot,
          requestAccess,
          standbyPool: heldStandbyPool,
          diagnostics: engines.createDiagnostics(),
        });

        await ensureServerPackWarm(cmd.serverOrigin, cmd.token, cmd.primaryRoot);

        const r1 = await heldWorkspaceEngine.openWorkspace({
          environmentId: envId,
          environmentLabel: "bench-env",
          workspaceRoot: cmd.primaryRoot,
          workspaceLabel: "monorepo",
          projectId: "bench-monorepo",
          baseCommitSha: cmd.baseCommitSha,
        });

        if (!r1.ok) throw new Error(`Mirror 1 open failed: ${r1.message}`);
        await heldWorkspaceEngine.flushPending();
        await heldStandbyPool.awaitPendingReplenishments();

        const r2 = await heldWorkspaceEngine.openWorkspace({
          environmentId: envId,
          environmentLabel: "bench-env",
          workspaceRoot: cmd.worktreeRoot,
          workspaceLabel: "monorepo-wt-delta",
          projectId: "bench-monorepo",
          baseCommitSha: cmd.baseCommitSha,
          targetCommitSha: cmd.worktreeCommitSha,
        });

        if (!r2.ok) throw new Error(`Mirror 2 open failed: ${r2.message}`);
        await heldWorkspaceEngine.flushPending();
        await heldStandbyPool.awaitPendingReplenishments();

        const r3 = await heldWorkspaceEngine.openWorkspace({
          environmentId: envId,
          environmentLabel: "bench-env",
          workspaceRoot: cmd.tertiaryWorktreeRoot,
          workspaceLabel: "monorepo-wt-third",
          projectId: "bench-monorepo",
          baseCommitSha: cmd.baseCommitSha,
          targetCommitSha: cmd.tertiaryCommitSha,
        });

        if (!r3.ok) throw new Error(`Mirror 3 open failed: ${r3.message}`);
        await heldWorkspaceEngine.flushPending();
        await heldStandbyPool.awaitPendingReplenishments();

        const activeMirrors = heldWorkspaceEngine.listMirrors().length;

        // Let V8 reclaim transient hydration buffers before measuring steady-state idle RSS.
        if (Predicate.isFunction(globalThis.gc)) {
          globalThis.gc();
          globalThis.gc();
        }

        reply({ id: cmd.id, ok: true, activeMirrors });
      } else if (cmd.type === "shutdown") {
        if (heldWorkspaceEngine !== null) {
          await heldWorkspaceEngine.dispose();
          heldWorkspaceEngine = null;
        }

        if (heldStandbyPool !== null) {
          await heldStandbyPool.dispose();
          heldStandbyPool = null;
        }

        if (heldCacheRoot !== null) {
          await NodeFSP.rm(heldCacheRoot, { recursive: true, force: true }).catch(() => undefined);
          heldCacheRoot = null;
        }

        reply({ id: cmd.id, ok: true });
        process.exit(0);
      }
    } catch (error) {
      reply({
        id: cmd.id,
        ok: false,
        error: error instanceof Error ? `${error.message}\n${error.stack ?? ""}` : String(error),
      });
    }
  }
}
