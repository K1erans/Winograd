// @effect-diagnostics nodeBuiltinImport:off globalFetchInEffect:off -- Shared Local Mirror test harness.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as PlatformNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as C from "@t3tools/contracts";
import * as Dict from "@t3tools/shared/localMirrorDictDelta";
import * as Pack from "@t3tools/shared/localMirrorPack";
import type { WorkspaceWatchEvent, WorkspaceWatcher } from "@t3tools/shared/localMirrorWatcher";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerInternalPaths from "../auth/serverInternalPaths.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerHttp from "../http.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as KnownWorkspaces from "../workspace/KnownWorkspaces.ts";
import * as FileSvc from "./LocalMirrorFileService.ts";
import * as LocalMirrorHttp from "./LocalMirrorHttp.ts";
import * as PackCache from "./LocalMirrorPackCache.ts";
import * as FilterResolver from "./LocalMirrorProjectFilterResolver.ts";
import * as Fence from "./LocalMirrorWorkspaceFence.ts";
import * as WtDelta from "./LocalMirrorWorktreeDelta.ts";
import * as WatchSvc from "./WorkspaceWatchService.ts";

const TEST_BOOTSTRAP_TOKEN = "desktop-bootstrap-token-for-local-mirror-tests";
const CLIENT_META = { label: "Local Mirror Test", deviceType: "desktop" as const, os: "linux" };
const noopWatcher: WorkspaceWatcher = { watchDirectory: () => ({ close: () => undefined }) };

export const decodePackMeta = Schema.decodeUnknownSync(
  Schema.fromJsonString(C.LocalMirrorPackMetaSchema),
);

const decodeDeltaMeta = Schema.decodeUnknownSync(
  Schema.fromJsonString(C.LocalMirrorWorktreeDeltaMetaSchema),
);

const decodeWatchMsg = Schema.decodeUnknownSync(
  Schema.fromJsonString(C.LocalMirrorWatchServerMessageSchema),
);

export const sha256Hex = (data: Uint8Array | string) =>
  NodeCrypto.createHash("sha256").update(data).digest("hex");

export const httpReq = (url: string, init?: RequestInit) => Effect.promise(() => fetch(url, init));

export const postJson = <T>(url: string, ticket: string, body: T, extra?: Record<string, string>) =>
  httpReq(url, {
    method: "POST",
    headers: {
      [C.LOCAL_MIRROR_TICKET_HEADER]: ticket,
      "Content-Type": "application/json",
      ...extra,
    },
    body: JSON.stringify(body),
  });

export async function writeFiles(
  root: string,
  files: Record<
    string,
    string | Uint8Array | { readonly body: string | Uint8Array; readonly mode?: number }
  >,
) {
  for (const [rel, spec] of Object.entries(files)) {
    const full = NodePath.join(root, rel);
    await NodeFSP.mkdir(NodePath.dirname(full), { recursive: true });

    if (Predicate.isString(spec) || spec instanceof Uint8Array) await NodeFSP.writeFile(full, spec);
    else
      await NodeFSP.writeFile(
        full,
        spec.body,
        spec.mode !== undefined ? { mode: spec.mode } : undefined,
      );
  }
}

export function unpackPackFiles(
  frames: readonly Pack.LocalMirrorPackFrame[],
  kinds: readonly number[],
) {
  const out = new Map<string, Uint8Array>();

  for (const f of frames) {
    if (!kinds.includes(f.kind)) continue;

    for (const rec of Pack.decodeDedupFileRecords(
      Pack.decodePackFramePayload(f.encoding, f.payload),
    ))
      for (const rel of rec.paths) out.set(rel, rec.bytes);
  }

  return out;
}

export function createManualWatcher() {
  const listeners = new Map<string, Set<(event: WorkspaceWatchEvent) => void>>();
  let watchCount = 0;

  const watcher: WorkspaceWatcher = {
    watchDirectory(dir, onEvent) {
      watchCount++;
      let set = listeners.get(dir);

      if (!set) listeners.set(dir, (set = new Set()));
      set.add(onEvent);

      return {
        close() {
          set?.delete(onEvent);

          if (set && !set.size) listeners.delete(dir);
        },
      };
    },
  };

  return {
    watcher,
    listeners,
    getWatchCount: () => watchCount,
    emit: (dir: string, ev: WorkspaceWatchEvent) => {
      for (const fn of listeners.get(dir) ?? []) fn(ev);
    },
  };
}

function makeAllowedWorkspacesLayer(roots: readonly string[]) {
  const ok = (c: string) => {
    const res = NodePath.resolve(c);

    return roots.some((r) => {
      const a = NodePath.resolve(r);

      return res === a || res.startsWith(`${a}${NodePath.sep}`);
    });
  };

  return Layer.mock(KnownWorkspaces.KnownWorkspaces)({
    contains: Effect.fn("KnownWorkspaces.contains")((c) => Effect.sync(() => ok(c))),
    assertContains: Effect.fn("KnownWorkspaces.assertContains")(function* (c) {
      if (!ok(c)) return yield* new KnownWorkspaces.UnknownWorkspaceError({ cwd: c });
    }),
  });
}

export interface MirrorTestLayerOptions {
  readonly watcher?: WorkspaceWatcher;
  readonly filter?: C.LocalMirrorFilterOverrides;
  readonly maxSingleFileBytes?: number;
  readonly packCacheOptions?: PackCache.LocalMirrorPackCacheOptions;
  readonly configBaseDir?: string;
  readonly connectWatchToPackCache?: boolean;
}

function buildMirrorStack<R, E>(
  core: Layer.Layer<
    | ServerConfig.ServerConfig
    | KnownWorkspaces.KnownWorkspaces
    | FilterResolver.LocalMirrorProjectFilterResolver
    | R,
    E,
    never
  >,
  opts?: MirrorTestLayerOptions,
) {
  const internal = ServerInternalPaths.layer.pipe(Layer.provide(core));
  const fence = Fence.layer.pipe(Layer.provide(Layer.mergeAll(core, internal)));
  const deps = Layer.mergeAll(core, fence);
  const watch = WatchSvc.layer({ watcher: opts?.watcher ?? noopWatcher }).pipe(Layer.provide(deps));

  const packCache = PackCache.layer(opts?.packCacheOptions).pipe(
    Layer.provide(opts?.connectWatchToPackCache ? Layer.mergeAll(deps, watch) : deps),
  );

  const fileSvc = FileSvc.layer(
    opts?.maxSingleFileBytes !== undefined
      ? { maxSingleFileBytes: opts.maxSingleFileBytes }
      : undefined,
  ).pipe(Layer.provide(Layer.mergeAll(deps, packCache)));

  const wtDelta = WtDelta.layer.pipe(Layer.provide(Layer.mergeAll(deps, packCache)));

  return Layer.mergeAll(core, internal, fence, watch, packCache, fileSvc, wtDelta);
}

export function makeMirrorServicesLayer(roots: readonly string[], opts?: MirrorTestLayerOptions) {
  const core = Layer.mergeAll(
    NodeServices.layer,
    PlatformNodeCrypto.layer,
    ServerConfig.layerTest(
      roots[0] ?? NodeOS.tmpdir(),
      opts?.configBaseDir ?? { prefix: "wino-lm-test-" },
    ).pipe(Layer.provide(NodeServices.layer)),
    makeAllowedWorkspacesLayer(roots),
    opts?.filter ? FilterResolver.layerStatic(opts.filter) : FilterResolver.layerEmpty,
  );

  return buildMirrorStack(core, opts);
}

export function makeMirrorHttpLayer(roots: readonly string[], opts?: MirrorTestLayerOptions) {
  const cfg = Layer.effect(
    ServerConfig.ServerConfig,
    Effect.map(ServerConfig.ServerConfig, (c) => ({
      ...c,
      mode: "desktop" as const,
      desktopBootstrapToken: TEST_BOOTSTRAP_TOKEN,
    })),
  ).pipe(
    Layer.provide(
      ServerConfig.layerTest(
        roots[0] ?? NodeOS.tmpdir(),
        opts?.configBaseDir ?? { prefix: "wino-lm-http-" },
      ),
    ),
  );

  const core = Layer.empty.pipe(
    Layer.provideMerge(EnvironmentAuth.layer),
    Layer.provideMerge(ManagedPolicy.layerTest()),
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provideMerge(ServerSecretStore.layer),
    Layer.provideMerge(ServerEnvironment.layerIdentity),
    Layer.provideMerge(cfg),
    Layer.provideMerge(makeAllowedWorkspacesLayer(roots)),
    Layer.provideMerge(
      opts?.filter ? FilterResolver.layerStatic(opts.filter) : FilterResolver.layerEmpty,
    ),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, PlatformNodeCrypto.layer)),
  );

  const stack = buildMirrorStack(core, opts);

  return HttpRouter.serve(
    LocalMirrorHttp.routeLayer.pipe(Layer.provide(ServerHttp.layerHttpCompression)),
  ).pipe(
    Layer.provideMerge(NodeHttpServer.layer(NodeHttp.createServer, { port: 0, host: "127.0.0.1" })),
    Layer.provideMerge(stack),
  );
}

export const getTestBaseUrl = Effect.gen(function* () {
  const addr = (yield* HttpServer.HttpServer).address;

  if (!("port" in addr)) throw new Error("Expected TCP server address");

  return `http://127.0.0.1:${addr.port}`;
});

type ScopeArg = Parameters<
  EnvironmentAuth.EnvironmentAuth["Service"]["exchangeBootstrapCredentialForAccessToken"]
>[1];

export const mintTestTicket = Effect.fnUntraced(function* (scopes: ScopeArg) {
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const sessions = yield* SessionStore.SessionStore;

  const issued = yield* auth.exchangeBootstrapCredentialForAccessToken(
    TEST_BOOTSTRAP_TOKEN,
    scopes,
    CLIENT_META,
  );

  const session = yield* sessions.verify(issued.access_token);
  const ticket = yield* auth.issueWebSocketTicket(session, { use: "local-mirror" });

  return { session, ticket: Redacted.value(ticket.ticket) };
});

export async function openWatchWs(url: string) {
  const ws = new WebSocket(url);
  const backlog: C.LocalMirrorWatchServerMessage[] = [];
  const waiters: Array<(msg: C.LocalMirrorWatchServerMessage) => void> = [];
  let resolveClosed!: (code: number) => void;

  const closed = new Promise<number>((r) => {
    resolveClosed = r;
  });

  ws.addEventListener("message", (ev) => {
    const txt = Predicate.isString(ev.data)
      ? ev.data
      : new TextDecoder().decode(
          ev.data instanceof ArrayBuffer
            ? new Uint8Array(ev.data)
            : new Uint8Array(Buffer.from(String(ev.data))),
        );

    const msg = decodeWatchMsg(txt);
    const w = waiters.shift();

    if (w) w(msg);
    else backlog.push(msg);
  });
  ws.addEventListener("close", (e) => resolveClosed(e.code));
  await new Promise<void>((res, rej) => {
    ws.addEventListener("open", () => res(), { once: true });
    ws.addEventListener("error", (e) => rej(e), { once: true });
  });

  return {
    ws,
    closed,
    nextMessage: () => {
      const q = backlog.shift();

      return q !== undefined
        ? Promise.resolve(q)
        : new Promise<C.LocalMirrorWatchServerMessage>((r) => waiters.push(r));
    },
  };
}

export function collectPackFrames<E>(stream: Stream.Stream<Uint8Array, E>) {
  return Stream.runCollect(stream).pipe(
    Effect.map((chunks) => {
      const dec = Pack.createPackFrameDecoder();
      const frames = [];

      for (const c of chunks) frames.push(...dec.push(c));

      if (dec.pendingBytes() !== 0) throw new Error(`Trailing pack bytes: ${dec.pendingBytes()}`);

      return frames;
    }),
  );
}

export function decodeDeltaBytes(bytes: Uint8Array) {
  const dec = Dict.createWorktreeDeltaFrameDecoder();
  const frames = dec.push(bytes);

  if (dec.pendingBytes() !== 0) throw new Error(`Trailing delta bytes: ${dec.pendingBytes()}`);
  let meta: ReturnType<typeof decodeDeltaMeta> | null = null;
  const records: Dict.LocalMirrorWorktreeDeltaRecord[] = [];
  let sawDone = false;

  for (const f of frames) {
    if (f.kind === Dict.LOCAL_MIRROR_WORKTREE_DELTA_FRAME_KIND.META)
      meta = decodeDeltaMeta(
        new TextDecoder().decode(Dict.decodeWorktreeDeltaFramePayload(f.encoding, f.payload)),
      );
    else if (f.kind === Dict.LOCAL_MIRROR_WORKTREE_DELTA_FRAME_KIND.RECORDS)
      records.push(
        ...Dict.decodeWorktreeDeltaRecords(
          Dict.decodeWorktreeDeltaFramePayload(f.encoding, f.payload),
        ),
      );
    else if (f.kind === Dict.LOCAL_MIRROR_WORKTREE_DELTA_FRAME_KIND.DONE) sawDone = true;
  }

  return { meta, records, sawDone };
}

export function runGit(cwd: string, args: readonly string[]): string {
  return NodeChildProcess.execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  }).trim();
}

export const withTempDir = Effect.fnUntraced(function* <A, E, R>(
  prefix: string,
  fn: (realDir: string) => Effect.Effect<A, E, R>,
) {
  const raw = yield* Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), prefix)));
  const real = yield* Effect.promise(() => NodeFSP.realpath(raw));

  return yield* fn(real).pipe(
    Effect.ensuring(Effect.promise(() => NodeFSP.rm(raw, { recursive: true, force: true }))),
  );
});
