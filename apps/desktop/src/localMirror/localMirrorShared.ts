// @effect-diagnostics globalFetch:off globalDate:off globalTimers:off nodeBuiltinImport:off -- Shared Desktop UtilityProcess Local Mirror fs, containment, schema, and WS transport helpers.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as C from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { decompressZstd, decompressZstdWithDictionary } from "@t3tools/shared/localMirrorDictDelta";
import {
  isExcludedLocalMirrorDirectory,
  isExcludedLocalMirrorPath,
} from "@t3tools/shared/localMirrorFilter";
import * as FsT from "@t3tools/shared/localMirrorFsTranslation";
import { errnoCode } from "@t3tools/shared/localMirrorPath";
import type { LocalMirrorEntrySnapshot } from "@t3tools/shared/localMirrorReconcile";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import {
  createLocalMirrorConnectionManager,
  type LocalMirrorRouteDecision,
  type LocalMirrorWsAccessResult,
} from "./LocalMirrorConnectionManager.ts";

const enc = new TextEncoder();

const decodeWsMsg = Schema.decodeUnknownOption(
  Schema.fromJsonString(C.LocalMirrorWatchServerMessageSchema),
);

export const LocalMirrorEntrySchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("file"),
    sha256: Schema.String,
    executable: Schema.Boolean,
    sizeBytes: Schema.Number,
    mtimeMs: Schema.Number,
  }),
  Schema.Struct({ kind: Schema.Literal("dir"), mtimeMs: Schema.optionalKey(Schema.Number) }),
  Schema.Struct({
    kind: Schema.Literal("symlink"),
    target: Schema.String,
    mtimeMs: Schema.optionalKey(Schema.Number),
  }),
]);

export const decodeAncestorEntriesJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ entries: Schema.Record(Schema.String, LocalMirrorEntrySchema) }),
  ),
);

export interface LocalMirrorWebSocketEvent {
  readonly data?: string | ArrayBuffer | Uint8Array;
  readonly code?: number;
}

export interface LocalMirrorWebSocketLike {
  readonly readyState: number;
  readonly addEventListener: (
    type: "open" | "message" | "close" | "error",
    listener: (event: LocalMirrorWebSocketEvent) => void,
  ) => void;
  readonly send: (data: string) => void;
  readonly close: () => void;
}

export interface LocalMirrorAccessRequest {
  readonly environmentId: C.EnvironmentId;
  readonly method: "GET" | "PUT" | "POST" | "DELETE" | "WS";
  readonly path: string;
  readonly forceRefresh?: boolean | undefined;
}

export type FetchedRemoteFileResult =
  | {
      readonly ok: true;
      readonly bytes: Uint8Array;
      readonly sha256: string;
      readonly executable: boolean;
      readonly mtimeMs: number;
    }
  | {
      readonly ok: false;
      readonly code:
        | "no-access"
        | "not-found"
        | "too-large"
        | "blocked"
        | "unauthorized"
        | "sync-failed";
      readonly message: string;
    };

export const fail = <Code extends string>(code: Code, message: string) => ({
  ok: false as const,
  code,
  message,
});

export const sha256Hex = (data: Uint8Array | string) =>
  NodeCrypto.createHash("sha256").update(data).digest("hex");

export const shortHash4 = (value: string) => sha256Hex(value).slice(0, 4);

export const buildFileApiPath = (workspaceRoot: string, relativePath: string) =>
  `${C.LOCAL_MIRROR_FILE_ROUTE}?${new URLSearchParams({ workspaceRoot, relativePath }).toString()}`;

export const pathExists = (p: string) =>
  NodeFSP.lstat(p).then(
    () => true,
    () => false,
  );

export const rmQuiet = (p: string) =>
  NodeFSP.rm(p, { recursive: true, force: true }).catch(() => undefined);

export const mkdirp = (p: string) => NodeFSP.mkdir(p, { recursive: true, mode: 0o700 });

export const readDirs = (p: string) => NodeFSP.readdir(p, { withFileTypes: true }).catch(() => []);

export const readOptionalBytes = (p: string) =>
  NodeFSP.readFile(p).then(
    (b) => new Uint8Array(b),
    () => null,
  );

export const readJson = async <A>(
  p: string,
  decode: (raw: string) => Option.Option<A>,
): Promise<A | null> => {
  const raw = await NodeFSP.readFile(p, "utf8").catch(() => null);

  return raw !== null ? Option.getOrNull(decode(raw)) : null;
};

export const setIf = <T, K extends keyof T>(target: T, key: K, value: T[K] | undefined) => {
  if (value !== undefined) target[key] = value;
};

export const removeEntryIfPresent = async (p: string, isDir: boolean) => {
  try {
    await (isDir ? NodeFSP.rmdir(p) : NodeFSP.unlink(p));

    return true;
  } catch (e) {
    return e instanceof Error && errnoCode(e) === "ENOENT";
  }
};

export async function walkCleanTree(
  rootDir: string,
  filter?: C.LocalMirrorFilterOverrides,
  opts?: {
    readonly onIoError?: (prefix: string, err: Error | null) => void;
    readonly rawPaths?: string[];
  },
) {
  const dirs: Array<{ rel: string; abs: string }> = [];
  const files: Array<{ rel: string; abs: string }> = [];
  const stack = [{ abs: rootDir, rel: "", raw: "" }];

  while (stack.length) {
    const cur = stack.pop()!;
    let entries;

    try {
      entries = await NodeFSP.readdir(cur.abs, { withFileTypes: true });
    } catch (e) {
      opts?.onIoError?.(cur.rel, e instanceof Error ? e : null);
      continue;
    }

    for (const d of entries) {
      if (d.isSymbolicLink()) continue;
      const rel = cur.rel ? `${cur.rel}/${d.name.normalize("NFC")}` : d.name.normalize("NFC");
      const raw = cur.raw ? `${cur.raw}/${d.name}` : d.name;
      const abs = NodePath.join(cur.abs, d.name);

      if (d.isDirectory()) {
        if (!isExcludedLocalMirrorDirectory(rel, filter)) {
          opts?.rawPaths?.push(raw);
          dirs.push({ rel, abs });
          stack.push({ abs, rel, raw });
        }
      } else if (d.isFile() && !isExcludedLocalMirrorPath(rel, filter)) files.push({ rel, abs });
    }
  }

  return { dirs, files };
}

export async function readLocalFile(localPath: string, supportsExecBit: boolean, ancExec: boolean) {
  try {
    const st = await NodeFSP.lstat(localPath);

    if (!st.isFile()) return null;
    const bytes = new Uint8Array(await NodeFSP.readFile(localPath));

    return {
      bytes,
      snapshot: {
        kind: "file" as const,
        sha256: sha256Hex(bytes),
        executable: FsT.resolveLocalExecutableBit({
          mode: st.mode,
          supportsExecBit,
          ancestorExecutable: ancExec,
        }),
        sizeBytes: bytes.byteLength,
        mtimeMs: st.mtimeMs,
      },
    };
  } catch (e) {
    if (e instanceof Error && errnoCode(e) === "ENOENT") return null;
    throw e;
  }
}

export const estimateAncestorBytes = (ancestor: ReadonlyMap<string, LocalMirrorEntrySnapshot>) => {
  let total = 0;

  for (const e of ancestor.values()) if (e.kind === "file") total += Math.max(0, e.sizeBytes);

  return total;
};

export async function runConcurrent<T>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T) => Promise<void>,
) {
  if (!items.length) return;
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(Math.max(1, concurrency), items.length) }, async () => {
      while (i < items.length) await fn(items[i++]!);
    }),
  );
}

export function wrapNativeWebSocket(url: string): LocalMirrorWebSocketLike {
  const ws = new globalThis.WebSocket(url);

  return {
    get readyState() {
      return ws.readyState;
    },
    addEventListener: (type, listener) =>
      ws.addEventListener(type, (ev) =>
        listener(
          "data" in ev && Predicate.isString(ev.data)
            ? { data: ev.data }
            : "code" in ev && Predicate.isNumber(ev.code)
              ? { code: ev.code }
              : {},
        ),
      ),
    send: (data) => ws.send(data),
    close: () => ws.close(),
  };
}

export const mapHttpStatusError = (
  status: number | null,
  notFoundMsg: string,
  fallbackMsg: string,
) => {
  if (status === null)
    return fail("no-access", "No authenticated connection is available for this environment.");

  if (status === 401 || status === 403)
    return fail(
      status === 401 ? "unauthorized" : "blocked",
      `Remote server denied Local Mirror access (${status}).`,
    );

  if (status === 404) return fail("not-found", notFoundMsg);

  return fail("sync-failed", fallbackMsg);
};

export async function readResponseChunks(
  resp: Response,
  onChunk: (chunk: Uint8Array) => void | Promise<void>,
  isCancelled?: () => boolean,
): Promise<boolean> {
  if (!resp.body) {
    if (isCancelled?.()) return false;
    await onChunk(new Uint8Array(await resp.arrayBuffer()));

    return !isCancelled?.();
  }

  const reader = resp.body.getReader();

  for (;;) {
    if (isCancelled?.()) {
      await reader.cancel().catch(() => undefined);

      return false;
    }

    const { done, value } = await reader.read();

    if (done) return true;

    if (value?.byteLength) await onChunk(value);
  }
}

export async function fetchRemoteFileBytes(
  res: Response | null,
  relativePath: string,
): Promise<FetchedRemoteFileResult> {
  if (!res || !res.ok)
    return res?.status === 413
      ? fail("too-large", "Remote file exceeds single-file limit.")
      : mapHttpStatusError(
          res?.status ?? null,
          `Remote file not found: ${relativePath}`,
          `Remote server returned HTTP ${res?.status ?? 0}.`,
        );
  const bytes = new Uint8Array(await res.arrayBuffer());
  const computed = sha256Hex(bytes);
  const header = res.headers.get(C.LOCAL_MIRROR_SHA256_HEADER)?.trim();

  return {
    ok: true,
    bytes,
    sha256: header === computed ? header : computed,
    executable: res.headers.get(C.LOCAL_MIRROR_EXECUTABLE_HEADER) === "1",
    mtimeMs: Date.now(),
  };
}

export async function decodeVerifiedWsDeltaBytes(
  msg: Extract<C.LocalMirrorWatchServerMessage, { readonly type: "delta" }>,
  loadBaseDict: (baseSha256: string) => Promise<Uint8Array | null>,
): Promise<Uint8Array | null> {
  const raw = new Uint8Array(Buffer.from(msg.contentBase64, "base64"));
  let decoded: Uint8Array | null = null;

  if (msg.encoding === "raw") decoded = raw;
  else if (msg.encoding === "zstd") decoded = await decompressZstd(raw).catch(() => null);
  else if (msg.encoding === "zstd-dict" && msg.baseSha256 !== undefined) {
    const dict = await loadBaseDict(msg.baseSha256);

    if (dict) decoded = await decompressZstdWithDictionary(raw, dict).catch(() => null);
  }

  return decoded && sha256Hex(decoded) === msg.sha256 ? decoded : null;
}

const isWithinRoot = (realRoot: string, candidate: string) =>
  candidate === realRoot ||
  candidate.startsWith(`${realRoot}${realRoot.endsWith(NodePath.sep) ? "" : NodePath.sep}`);

export async function assertSafeLocalChildPath(mirrorRoot: string, targetPath: string) {
  const absRoot = NodePath.resolve(mirrorRoot);
  const rel = NodePath.relative(absRoot, NodePath.resolve(targetPath));

  if (!rel || rel === ".." || rel.startsWith(`..${NodePath.sep}`) || NodePath.isAbsolute(rel))
    throw new Error(`Refused local mirror write outside root: ${targetPath}`);
  const realRoot = await NodeFSP.realpath(absRoot);
  const segs = rel.split(NodePath.sep).filter(Boolean);
  let [cursor, deepest] = [absRoot, absRoot];

  for (let i = 0; i < segs.length - 1; i += 1) {
    cursor = NodePath.join(cursor, segs[i]!);

    try {
      const st = await NodeFSP.lstat(cursor);

      if (st.isSymbolicLink() || !st.isDirectory())
        throw new Error(
          `Refused local mirror write through ${st.isSymbolicLink() ? "symlinked" : "non-directory"} ancestor: ${cursor}`,
        );
      deepest = cursor;
    } catch (e) {
      if (e instanceof Error && errnoCode(e) === "ENOENT") break;
      throw e;
    }
  }

  if (!isWithinRoot(realRoot, await NodeFSP.realpath(deepest)))
    throw new Error(`Refused local mirror write escaping root realpath: ${targetPath}`);

  return realRoot;
}

export async function assertSafeIncomingSymlinkTarget(
  mirrorRoot: string,
  linkAbsPath: string,
  rawTarget: string,
) {
  if (!rawTarget || NodePath.isAbsolute(rawTarget) || /^[a-zA-Z]:/.test(rawTarget)) return false;
  const realRoot = await assertSafeLocalChildPath(mirrorRoot, linkAbsPath).catch(() => null);

  const realParent = realRoot
    ? await NodeFSP.realpath(NodePath.dirname(NodePath.resolve(linkAbsPath))).catch(() => null)
    : null;

  if (!realRoot || !realParent || !isWithinRoot(realRoot, realParent)) return false;
  const resolved = NodePath.resolve(realParent, rawTarget);

  if (!isWithinRoot(realRoot, resolved)) return false;

  for (let probe = resolved; ;) {
    try {
      return isWithinRoot(realRoot, await NodeFSP.realpath(probe));
    } catch (e) {
      const next =
        e instanceof Error && errnoCode(e) === "ENOENT" ? NodePath.dirname(probe) : probe;

      if (next === probe) return false;
      probe = next;
    }
  }
}

export async function atomicWriteBytes(i: {
  readonly targetPath: string;
  readonly stagingDirPath: string;
  readonly bytes: Uint8Array;
  readonly executable?: boolean | undefined;
  readonly supportsExecBit: boolean;
  readonly platform: NodeJS.Platform;
  readonly renameOptions?: FsT.RenameWithRetryOptions | undefined;
  readonly containWithinRoot?: string | undefined;
}) {
  if (i.containWithinRoot !== undefined)
    await assertSafeLocalChildPath(i.containWithinRoot, i.targetPath);
  await mkdirp(NodePath.dirname(i.targetPath));
  await mkdirp(i.stagingDirPath);

  if (i.containWithinRoot !== undefined)
    await assertSafeLocalChildPath(i.containWithinRoot, i.targetPath);
  const retry: FsT.RenameWithRetryOptions = { ...i.renameOptions, platform: i.platform };

  const writeTemp = async (dir: string) => {
    const tmp = NodePath.join(dir, `.wino-stage-${NodeCrypto.randomUUID()}`);
    await NodeFSP.writeFile(tmp, i.bytes, { mode: 0o600 });

    if (i.supportsExecBit && i.executable !== undefined)
      await NodeFSP.chmod(tmp, FsT.modeForExecutableBit(i.executable));

    return tmp;
  };

  const stagePath = await writeTemp(i.stagingDirPath);

  try {
    try {
      await FsT.renameWithRetry(stagePath, i.targetPath, retry);
    } catch (e) {
      if (!(e instanceof Error) || errnoCode(e) !== "EXDEV") throw e;
      const sameDir = await writeTemp(NodePath.dirname(i.targetPath));

      try {
        await FsT.renameWithRetry(sameDir, i.targetPath, retry);
      } catch (inner) {
        await NodeFSP.unlink(sameDir).catch(() => undefined);
        throw inner;
      } finally {
        await NodeFSP.unlink(stagePath).catch(() => undefined);
      }
    }

    return { mtimeMs: (await NodeFSP.lstat(i.targetPath)).mtimeMs };
  } catch (e) {
    await NodeFSP.unlink(stagePath).catch(() => undefined);
    throw e;
  }
}

export const writeJsonAtomic = <T>(
  targetPath: string,
  stagingDirPath: string,
  value: T,
  platform: NodeJS.Platform,
  renameOptions?: FsT.RenameWithRetryOptions,
) =>
  atomicWriteBytes({
    targetPath,
    stagingDirPath,
    bytes: enc.encode(Predicate.isString(value) ? value : JSON.stringify(value)),
    supportsExecBit: false,
    platform,
    renameOptions,
  });

export interface MirrorEngineBaseOptions {
  readonly cacheRoot: string;
  readonly requestAccess: (
    r: LocalMirrorAccessRequest,
  ) => Promise<C.DesktopLocalMirrorAccessCredentials | null>;
  readonly fetchFn?: ((input: string | URL, init?: RequestInit) => Promise<Response>) | undefined;
  readonly createWebSocket?: ((url: string) => LocalMirrorWebSocketLike) | undefined;
  readonly onSessionRevoked?: ((environmentId: C.EnvironmentId) => void) | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly fsCapabilities?: FsT.LocalMirrorFsCapabilities | undefined;
  readonly renameOptions?: FsT.RenameWithRetryOptions | undefined;
  readonly now?: (() => number) | undefined;
}

export function createMirrorRuntime(options: MirrorEngineBaseOptions) {
  const platform = options.platform ?? HostProcess.Platform.defaultValue();
  const fetchFn = options.fetchFn ?? globalThis.fetch.bind(globalThis);
  const now = options.now ?? (() => Date.now());

  const conn = createLocalMirrorConnectionManager({
    requestAccess: options.requestAccess,
    fetchFn,
    now,
    cacheRoot: options.cacheRoot,
  });

  let fsCaps: FsT.LocalMirrorFsCapabilities | null = options.fsCapabilities ?? null;
  const pendingWork = new Set<Promise<unknown>>();

  const ensureCaps = async (): Promise<FsT.LocalMirrorFsCapabilities> =>
    (fsCaps ??= await FsT.probeFsCapabilities(options.cacheRoot, { platform }).catch(() => ({
      dev: 0,
      caseSensitive: platform === "linux",
      supportsSymlinks: platform !== "win32",
      supportsExecBit: platform !== "win32",
      supportsClone: false,
    })));

  const track = <T>(p: Promise<T>): Promise<T> => {
    pendingWork.add(p);
    void p.finally(() => pendingWork.delete(p));

    return p;
  };

  return {
    platform,
    now,
    conn,
    pendingWork,
    ensureCaps,
    track,
    enqueue: <T extends { queue: Promise<void> }>(item: T, fn: () => Promise<void>) =>
      track((item.queue = item.queue.then(fn, fn).catch(() => undefined))),
    writeAtom: (
      stagingDirPath: string,
      targetPath: string,
      bytes: Uint8Array,
      executable?: boolean,
      supportsExecBit = false,
      containWithinRoot?: string,
    ) =>
      atomicWriteBytes({
        targetPath,
        stagingDirPath,
        bytes,
        executable,
        supportsExecBit,
        platform,
        renameOptions: options.renameOptions,
        containWithinRoot,
      }),
    writeJson: <T>(targetPath: string, stagingDirPath: string, value: T) =>
      writeJsonAtomic(targetPath, stagingDirPath, value, platform, options.renameOptions),
  };
}

export function createEnvWatchSocketManager<TSub>(opts: {
  readonly createWebSocket: (url: string) => LocalMirrorWebSocketLike;
  readonly resolveWsUrl: (
    envId: C.EnvironmentId,
    o?: { readonly forceRefresh?: boolean },
  ) => Promise<LocalMirrorWsAccessResult>;
  readonly buildSubscribe: (sub: TSub) => string;
  readonly onMessage: (
    envId: C.EnvironmentId,
    subs: ReadonlyMap<string, TSub>,
    msg: C.LocalMirrorWatchServerMessage,
  ) => void;
  readonly onAccessFailed?: (envId: C.EnvironmentId, reason: string, message: string) => void;
  readonly onConnected?: (envId: C.EnvironmentId) => void;
  readonly onUnexpectedClose: (envId: C.EnvironmentId, code: number | undefined) => void;
  readonly onReconnectTick?: (envId: C.EnvironmentId) => Promise<boolean>;
  readonly reconnectBaseDelayMs?: number | undefined;
}) {
  interface EnvSock {
    ws: LocalMirrorWebSocketLike | null;
    connecting: Promise<LocalMirrorWebSocketLike | null> | null;
    reconnectTimer: ReturnType<typeof setTimeout> | null;
    reconnectAttempt: number;
    readonly subscriptions: Map<string, TSub>;
  }

  const sockets = new Map<C.EnvironmentId, EnvSock>();
  let disposed = false;

  const clearTimer = (s: EnvSock) => {
    if (s.reconnectTimer) {
      clearTimeout(s.reconnectTimer);
      s.reconnectTimer = null;
    }
  };

  const scheduleReconnect = (envId: C.EnvironmentId, s: EnvSock) => {
    if (disposed || !opts.onReconnectTick || !s.subscriptions.size || s.reconnectTimer) return;
    const exp = Math.min(30_000, (opts.reconnectBaseDelayMs ?? 500) * 2 ** s.reconnectAttempt);
    const jitter = 0.8 + ((NodeCrypto.randomBytes(1)[0] ?? 128) / 255) * 0.4;
    s.reconnectAttempt = Math.min(s.reconnectAttempt + 1, 10);
    s.reconnectTimer = setTimeout(
      () => {
        s.reconnectTimer = null;

        if (!disposed && s.subscriptions.size)
          void opts.onReconnectTick!(envId).then((ok) => {
            if (!ok && !disposed && s.subscriptions.size && s.ws?.readyState !== 1)
              scheduleReconnect(envId, s);
          });
      },
      Math.max(1, Math.round(exp * jitter)),
    );
    s.reconnectTimer.unref?.();
  };

  const ensureSocket = async (
    envId: C.EnvironmentId,
    wsOpts?: { readonly forceRefresh?: boolean },
  ) => {
    const s = sockets.get(envId) ?? {
      ws: null,
      connecting: null,
      reconnectTimer: null,
      reconnectAttempt: 0,
      subscriptions: new Map(),
    };

    sockets.set(envId, s);

    if (s.ws?.readyState === 1) return s;

    if (s.connecting) {
      await s.connecting;

      return s;
    }

    s.connecting = (async () => {
      const access = await opts.resolveWsUrl(envId, wsOpts);

      if (!access.ok || disposed) {
        if (!access.ok) opts.onAccessFailed?.(envId, access.reason, access.message);

        return null;
      }

      opts.onConnected?.(envId);
      const ws = opts.createWebSocket(access.wsUrl);
      let intentional = false;

      const tracked: LocalMirrorWebSocketLike = {
        get readyState() {
          return ws.readyState;
        },
        addEventListener: ws.addEventListener.bind(ws),
        send: ws.send.bind(ws),
        close() {
          intentional = true;
          ws.close();
        },
      };

      s.ws = tracked;
      ws.addEventListener("message", (ev) => {
        const dec = Predicate.isString(ev.data) && ev.data ? decodeWsMsg(ev.data) : Option.none();

        if (Option.isSome(dec)) opts.onMessage(envId, s.subscriptions, dec.value);
      });
      ws.addEventListener("close", (ev) => {
        if (s.ws !== tracked) return;
        s.ws = null;

        if (disposed || intentional) return;

        if (ev.code === 4401) clearTimer(s);
        opts.onUnexpectedClose(envId, ev.code);

        if (ev.code !== 4401) scheduleReconnect(envId, s);
      });
      await new Promise<void>((r) => {
        if (ws.readyState === 1) return r();

        for (const ev of ["open", "error", "close"] as const) ws.addEventListener(ev, () => r());
      });

      if (disposed || ws.readyState !== 1) {
        if (s.ws === tracked) s.ws = null;
        tracked.close();

        return null;
      }

      clearTimer(s);
      s.reconnectAttempt = 0;

      for (const sub of s.subscriptions.values()) tracked.send(opts.buildSubscribe(sub));

      return tracked;
    })();

    try {
      await s.connecting;
    } finally {
      s.connecting = null;
    }

    return s;
  };

  return {
    isConnected: (envId: C.EnvironmentId) => sockets.get(envId)?.ws?.readyState === 1,
    subscribe: async (
      envId: C.EnvironmentId,
      watchId: string,
      sub: TSub,
      wsOpts?: { readonly forceRefresh?: boolean },
    ) => {
      const s = await ensureSocket(envId, wsOpts);
      s.subscriptions.set(watchId, sub);

      if (s.ws?.readyState === 1) s.ws.send(opts.buildSubscribe(sub));
    },
    subscribeFastIfOpen: (envId: C.EnvironmentId, watchId: string, sub: TSub) => {
      const s = sockets.get(envId);

      if (s?.ws?.readyState !== 1) return false;
      s.subscriptions.set(watchId, sub);
      s.ws.send(opts.buildSubscribe(sub));

      return true;
    },
    unsubscribe: (envId: C.EnvironmentId, watchId: string, closeIfEmpty: boolean) => {
      const s = sockets.get(envId);

      if (!s) return;
      s.subscriptions.delete(watchId);

      if (s.ws?.readyState === 1) s.ws.send(JSON.stringify({ type: "unsubscribe", watchId }));

      if (closeIfEmpty && !s.subscriptions.size) {
        clearTimer(s);
        s.ws?.close();
        sockets.delete(envId);
      }
    },
    closeEnv: (envId: C.EnvironmentId) => {
      const s = sockets.get(envId);

      if (!s) return;
      clearTimer(s);
      const ws = s.ws;
      s.ws = null;
      ws?.close();
    },
    dispose: () => {
      disposed = true;

      for (const s of sockets.values()) {
        clearTimer(s);
        s.ws?.close();
      }

      sockets.clear();
    },
  };
}

export function createRouteLifecycle<
  T extends {
    readonly environmentId: C.EnvironmentId;
    readonly state: string;
    readonly pendingLocalChanges: number;
  },
>(opts: {
  readonly conn: {
    readonly applyRouteUpdate: (
      i: C.DesktopLocalMirrorRouteUpdateInput,
    ) => LocalMirrorRouteDecision;
    readonly markOffline: (envId: C.EnvironmentId) => void;
    readonly invalidateTicket: (envId: C.EnvironmentId) => void;
  };
  readonly ws: { readonly closeEnv: (envId: C.EnvironmentId) => void };
  readonly listItems: () => readonly T[];
  readonly syncReadOnly: (envId: C.EnvironmentId) => void;
  readonly markDisconnected: (item: T) => Promise<void>;
  readonly reconnectEnv: (envId: C.EnvironmentId, resume: boolean) => Promise<boolean>;
  readonly emit: () => void;
}) {
  return {
    handleRouteChange: async (
      i: C.DesktopLocalMirrorRouteUpdateInput,
    ): Promise<LocalMirrorRouteDecision> => {
      const dec = opts.conn.applyRouteUpdate(i);
      opts.syncReadOnly(i.environmentId);

      if (!dec.ok) return dec;
      const list = opts.listItems().filter((x) => x.environmentId === i.environmentId);

      if (dec.offline) {
        opts.ws.closeEnv(i.environmentId);

        for (const x of list) await opts.markDisconnected(x);

        return dec;
      }

      if (
        list.length &&
        (dec.changed ||
          list.some(
            (x) =>
              x.state === "disconnected" || (i.readOnly === false && x.pendingLocalChanges > 0),
          ))
      )
        await opts.reconnectEnv(i.environmentId, false);
      else if (i.readOnly !== undefined && list.length) opts.emit();

      return dec;
    },
    handleSystemSuspend: async () => {
      const items = opts.listItems();

      for (const envId of new Set(items.map((x) => x.environmentId))) {
        opts.conn.markOffline(envId);
        opts.ws.closeEnv(envId);
      }

      for (const x of items) await opts.markDisconnected(x);
    },
    handleSystemResume: async () => {
      for (const envId of new Set(opts.listItems().map((x) => x.environmentId))) {
        opts.conn.invalidateTicket(envId);
        await opts.reconnectEnv(envId, true);
      }
    },
  };
}
