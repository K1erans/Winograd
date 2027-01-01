// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch-in-effect -- Shared Local Mirror test harness.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as PlatformNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as C from "@t3tools/contracts/localMirror";
import * as Dict from "@t3tools/shared/localMirrorDictDelta";
import * as Pack from "@t3tools/shared/localMirrorPack";
import type { WorkspaceWatchEvent, WorkspaceWatcher } from "@t3tools/shared/localMirrorWatcher";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import * as S from "effect/Schema";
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
import * as GitObjects from "./LocalMirrorGitObjects.ts";
import * as LocalMirrorHttp from "./LocalMirrorHttp.ts";
import * as PackCache from "./LocalMirrorPackCache.ts";
import * as FilterResolver from "./LocalMirrorProjectFilterResolver.ts";
import * as Fence from "./LocalMirrorWorkspaceFence.ts";
import * as WtDelta from "./LocalMirrorWorktreeDelta.ts";
import * as WatchSvc from "./WorkspaceWatchService.ts";

const TEST_BOOTSTRAP_TOKEN = "desktop-bootstrap-token-for-local-mirror-tests";
const CLIENT_META = { label: "Local Mirror Test", deviceType: "desktop" as const, os: "linux" };
const noopWatcher: WorkspaceWatcher = { watchDirectory: () => ({ close: () => undefined }) };
const utf8Dec = new TextDecoder();
const utf8Enc = new TextEncoder();
const decPackMeta = S.decodeUnknownSync(S.fromJsonString(C.LocalMirrorPackMetaSchema));
const decDeltaMeta = S.decodeUnknownSync(S.fromJsonString(C.LocalMirrorWorktreeDeltaMetaSchema));
const decWatchMsg = S.decodeUnknownSync(S.fromJsonString(C.LocalMirrorWatchServerMessageSchema));
export const decUtf8 = (b?: Uint8Array) => utf8Dec.decode(b);
export const encUtf8 = (s: string) => utf8Enc.encode(s);

export const decMeta = (f: Pack.LocalMirrorPackFrame) =>
  decPackMeta(decUtf8(Pack.decodePackFramePayload(f.encoding, f.payload)));

export const sha256Hex = (data: Uint8Array | string) =>
  NodeCrypto.createHash("sha256").update(data).digest("hex");

export const tk = (t: string, extra?: Record<string, string>) => ({
  [C.LOCAL_MIRROR_TICKET_HEADER]: t,
  ...extra,
});

export const flipTag = <A, E extends { readonly _tag: string }, R>(eff: Effect.Effect<A, E, R>) =>
  Effect.flip(eff).pipe(Effect.map((e) => e._tag));

export const httpReq = (url: string, init?: RequestInit) => Effect.promise(() => fetch(url, init));

export const httpBuf = (r: Response) =>
  Effect.promise(() => r.arrayBuffer()).pipe(Effect.map((b) => new Uint8Array(b)));

export const httpJson = (r: Response) => Effect.promise(() => r.json());

export const postJson = <T>(url: string, ticket: string, body: T, extra?: Record<string, string>) =>
  httpReq(url, {
    method: "POST",
    headers: tk(ticket, { "Content-Type": "application/json", ...extra }),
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

export const wf = (root: string, files: Parameters<typeof writeFiles>[1]) =>
  Effect.promise(() => writeFiles(root, files));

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
      const set = listeners.get(dir) ?? listeners.set(dir, new Set()).get(dir)!;
      set.add(onEvent);

      return { close: () => void (set.delete(onEvent), !set.size && listeners.delete(dir)) };
    },
  };

  return {
    watcher,
    listeners,
    getWatchCount: () => watchCount,
    emit: (dir: string, ev: WorkspaceWatchEvent) => listeners.get(dir)?.forEach((fn) => fn(ev)),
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
  const deps = Layer.mergeAll(core, fence, GitObjects.layer.pipe(Layer.provide(core)));
  const watch = WatchSvc.layer({ watcher: opts?.watcher ?? noopWatcher }).pipe(Layer.provide(deps));

  const packCache = PackCache.layer(opts?.packCacheOptions).pipe(
    Layer.provide(opts?.connectWatchToPackCache ? Layer.mergeAll(deps, watch) : deps),
  );

  const withPack = Layer.mergeAll(deps, packCache);

  const fileSvc = FileSvc.layer(
    opts?.maxSingleFileBytes !== undefined
      ? { maxSingleFileBytes: opts.maxSingleFileBytes }
      : undefined,
  ).pipe(Layer.provide(withPack));

  const wtDelta = WtDelta.layer.pipe(Layer.provide(withPack));

  return Layer.mergeAll(core, internal, fence, watch, packCache, fileSvc, wtDelta);
}

const makeBaseCore = (roots: readonly string[], prefix: string, opts?: MirrorTestLayerOptions) =>
  Layer.mergeAll(
    NodeServices.layer,
    PlatformNodeCrypto.layer,
    makeAllowedWorkspacesLayer(roots),
    opts?.filter ? FilterResolver.layerStatic(opts.filter) : FilterResolver.layerEmpty,
    ServerConfig.layerTest(roots[0] ?? NodeOS.tmpdir(), opts?.configBaseDir ?? { prefix }).pipe(
      Layer.provide(NodeServices.layer),
    ),
  );

export const makeMirrorServicesLayer = (roots: readonly string[], opts?: MirrorTestLayerOptions) =>
  buildMirrorStack(makeBaseCore(roots, "wino-lm-test-", opts), opts);

export function makeMirrorHttpLayer(roots: readonly string[], opts?: MirrorTestLayerOptions) {
  const base = makeBaseCore(roots, "wino-lm-http-", opts);

  const cfg = Layer.effect(
    ServerConfig.ServerConfig,
    Effect.map(ServerConfig.ServerConfig, (c) => ({
      ...c,
      mode: "desktop" as const,
      desktopBootstrapToken: TEST_BOOTSTRAP_TOKEN,
    })),
  ).pipe(Layer.provide(base));

  const core = EnvironmentAuth.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        ManagedPolicy.layerTest(),
        SqlitePersistence.layerMemory,
        ServerSecretStore.layer,
        ServerEnvironment.layerIdentity,
      ),
    ),
    Layer.provideMerge(Layer.mergeAll(base, cfg)),
  );

  return HttpRouter.serve(
    LocalMirrorHttp.routeLayer.pipe(Layer.provide(ServerHttp.layerHttpCompression)),
  ).pipe(
    Layer.provideMerge(NodeHttpServer.layer(NodeHttp.createServer, { port: 0, host: "127.0.0.1" })),
    Layer.provideMerge(buildMirrorStack(core, opts)),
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

export const openWatchWs = (baseUrl: string, ticket: string) =>
  Effect.promise(async () => {
    const ws = new WebSocket(
      `${baseUrl.replace("http://", "ws://")}${C.LOCAL_MIRROR_WS_ROUTE}?wsTicket=${encodeURIComponent(ticket)}`,
    );

    const backlog: C.LocalMirrorWatchServerMessage[] = [];
    const waiters: Array<(msg: C.LocalMirrorWatchServerMessage) => void> = [];
    let resolveClosed!: (code: number) => void;
    const closed = new Promise<number>((r) => (resolveClosed = r));
    ws.addEventListener("message", (ev) => {
      const txt = Predicate.isString(ev.data)
        ? ev.data
        : decUtf8(
            ev.data instanceof ArrayBuffer
              ? new Uint8Array(ev.data)
              : new Uint8Array(Buffer.from(String(ev.data))),
          );

      const msg = decWatchMsg(txt);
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
      closed: Effect.promise(() => closed),
      send: (m: C.LocalMirrorWatchClientMessage) => ws.send(JSON.stringify(m)),
      next: () =>
        Effect.promise(() => {
          const q = backlog.shift();

          return q !== undefined
            ? Promise.resolve(q)
            : new Promise<C.LocalMirrorWatchServerMessage>((r) => waiters.push(r));
        }),
    };
  });

export const collectPackFrames = <E>(stream: Stream.Stream<Uint8Array, E>) =>
  Stream.runCollect(stream).pipe(
    Effect.map((chunks) => {
      const dec = Pack.createPackFrameDecoder();
      const frames = [];

      for (const c of chunks) frames.push(...dec.push(c));

      if (dec.pendingBytes() !== 0) throw new Error(`Trailing pack bytes: ${dec.pendingBytes()}`);

      return frames;
    }),
  );

export function decodeDeltaBytes(bytes: Uint8Array) {
  const dec = Dict.createWorktreeDeltaFrameDecoder();
  const frames = dec.push(bytes);

  if (dec.pendingBytes() !== 0) throw new Error(`Trailing delta bytes: ${dec.pendingBytes()}`);
  let meta: ReturnType<typeof decDeltaMeta> | null = null;
  const records: Dict.LocalMirrorWorktreeDeltaRecord[] = [];
  let sawDone = false;

  for (const f of frames) {
    const body = Dict.decodeWorktreeDeltaFramePayload(f.encoding, f.payload);

    if (f.kind === Dict.LOCAL_MIRROR_WORKTREE_DELTA_FRAME_KIND.META)
      meta = decDeltaMeta(decUtf8(body));
    else if (f.kind === Dict.LOCAL_MIRROR_WORKTREE_DELTA_FRAME_KIND.RECORDS)
      records.push(...Dict.decodeWorktreeDeltaRecords(body));
    else if (f.kind === Dict.LOCAL_MIRROR_WORKTREE_DELTA_FRAME_KIND.DONE) sawDone = true;
  }

  return { meta, records, sawDone };
}

export const runGit = (cwd: string, args: readonly string[]): string =>
  NodeChildProcess.execFileSync("git", args, {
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
