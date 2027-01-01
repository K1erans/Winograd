// oxlint-disable effecttsgo/global-date, effecttsgo/global-timers, effecttsgo/node-builtin-import -- Shared Desktop UtilityProcess Local Mirror layout, connection, fs, containment, schema, and WS transport helpers.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { AuthFilesystemWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type * as Ipc from "@t3tools/contracts/ipc";
import * as C from "@t3tools/contracts/localMirror";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { decompressZstd, decompressZstdWithDictionary } from "@t3tools/shared/localMirrorDictDelta";
import {
  isExcludedLocalMirrorDirectory,
  isExcludedLocalMirrorPath,
} from "@t3tools/shared/localMirrorFilter";
import * as FsT from "@t3tools/shared/localMirrorFsTranslation";
import * as PathUtil from "@t3tools/shared/localMirrorPath";
import type { LocalMirrorEntrySnapshot } from "@t3tools/shared/localMirrorReconcile";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

const { join, dirname, resolve, relative, isAbsolute, sep, posix, win32 } = NodePath;
const { lstat, realpath, unlink, readFile, writeFile, chmod, mkdir, readdir } = NodeFSP;
const { errnoCode } = PathUtil;
const enc = new TextEncoder();
const isNoEnt = (e: Error) => errnoCode(e) === "ENOENT";
const hardenedRoots = new Set<string>();

const SUBDIRS =
  ",m,f,.meta,.meta/ancestors,.meta/blobs,.meta/mirrors,.meta/conflicts,.meta/stage".split(",");

export const decJson = <A>(s: Schema.Codec<A, unknown, never, never>) =>
  Schema.decodeUnknownOption(Schema.fromJsonString(s));

const decodeWsMsg = decJson(C.LocalMirrorWatchServerMessageSchema);

const decodeTls = decJson(
  Schema.Struct({ version: Schema.Literal(1), tlsEnvironmentIds: Schema.Array(Schema.String) }),
);

const decodeForbidden = Schema.decodeUnknownOption(
  Schema.Struct({
    code: Schema.optional(Schema.String),
    requiredPermission: Schema.optional(Schema.String),
    requiredScope: Schema.optional(Schema.String),
  }),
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

export const decodeAncestorEntriesJson = decJson(
  Schema.Struct({ entries: Schema.Record(Schema.String, LocalMirrorEntrySchema) }),
);

export interface LocalMirrorWebSocketEvent {
  readonly data?: string | ArrayBuffer | Uint8Array;
  readonly code?: number;
}

export interface LocalMirrorWebSocketLike {
  readonly readyState: number;
  readonly addEventListener: (
    t: "open" | "message" | "close" | "error",
    fn: (e: LocalMirrorWebSocketEvent) => void,
  ) => void;
  readonly send: (data: string) => void;
  readonly close: () => void;
}

export interface LocalMirrorAccessRequest {
  readonly environmentId: EnvironmentId;
  readonly method: "GET" | "PUT" | "POST" | "DELETE" | "WS";
  readonly path: string;
  readonly forceRefresh?: boolean | undefined;
}

export const q = <T>(p: Promise<T>) => p.catch(() => undefined);

export const fail = <Code extends string>(code: Code, message: string) => ({
  ok: false as const,
  code,
  message,
});

export const sha256Hex = (d: Uint8Array | string) =>
  NodeCrypto.createHash("sha256").update(d).digest("hex");

export const shortHash4 = (v: string) => sha256Hex(v).slice(0, 4);

export const buildFileApiPath = (workspaceRoot: string, relativePath: string) =>
  `${C.LOCAL_MIRROR_FILE_ROUTE}?${new URLSearchParams({ workspaceRoot, relativePath }).toString()}`;

export const pathExists = (p: string) =>
  lstat(p).then(
    () => true,
    () => false,
  );

export const rmQuiet = (p: string) => q(NodeFSP.rm(p, { recursive: true, force: true }));
export const mkdirp = (p: string) => mkdir(p, { recursive: true, mode: 0o700 });
export const readDirs = (p: string) => readdir(p, { withFileTypes: true }).catch(() => []);

export const readOptionalBytes = (p: string) =>
  readFile(p).then(
    (b) => new Uint8Array(b),
    () => null,
  );

export const readJson = <A>(p: string, d: (raw: string) => Option.Option<A>) =>
  readFile(p, "utf8").then(
    (raw) => Option.getOrNull(d(raw)),
    () => null,
  );

export const assignDefined = <T extends object>(
  t: T,
  patch: { [K in keyof T]?: T[K] | undefined },
): T => (
  Object.entries(patch).forEach(([k, v]) => v !== undefined && Object.assign(t, { [k]: v })),
  t
);

export const removeEntryIfPresent = (p: string, isDir: boolean) =>
  (isDir ? NodeFSP.rmdir(p) : unlink(p)).then(
    () => true,
    (e) => e instanceof Error && isNoEnt(e),
  );

const defaultExec = (f: string, a: readonly string[]) =>
  new Promise<void>((res, rej) =>
    NodeChildProcess.execFile(f, [...a], { windowsHide: true, timeout: 5_000 }, (e) =>
      e ? rej(e) : res(),
    ),
  );

export function resolveLocalMirrorCacheRoot(i?: {
  readonly platform?: NodeJS.Platform;
  readonly homeDir?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}): string {
  const [plat, home, env] = [
    i?.platform ?? HostProcess.Platform.defaultValue(),
    i?.homeDir ?? NodeOS.homedir(),
    i?.env ?? process.env,
  ];

  if (plat === "darwin") return posix.join(home, "Library", "Caches", "Winograd");
  else if (plat === "win32")
    return win32.join(env.LOCALAPPDATA?.trim() || win32.join(home, "AppData", "Local"), "Winograd");

  return posix.join(env.XDG_CACHE_HOME?.trim() || posix.join(home, ".cache"), "winograd");
}

export async function ensureLocalMirrorCacheDirectories(
  cacheRoot: string,
  plat: NodeJS.Platform = HostProcess.Platform.defaultValue(),
  opts?: {
    readonly execFile?: (f: string, a: readonly string[]) => Promise<void>;
    readonly currentUserName?: () => string | null;
  },
) {
  for (const s of SUBDIRS) {
    const dir = s ? join(cacheRoot, ...s.split("/")) : cacheRoot;
    await mkdirp(dir);
    void (plat !== "win32" && (await chmod(dir, 0o700)));
  }

  void (
    plat === "darwin" &&
    (await q(writeFile(join(cacheRoot, ".meta", ".metadata_never_index"), "", { flag: "a" })))
  );
  const [execFile, useDefault] = [opts?.execFile ?? defaultExec, !opts?.execFile];

  if (useDefault && hardenedRoots.has(cacheRoot)) return;
  else if (plat === "darwin")
    await execFile("tmutil", ["addexclusion", cacheRoot]).catch(() =>
      q(
        execFile("xattr", [
          "-w",
          "com.apple.metadata:com_apple_backup_excludeItem",
          "com.apple.backupd",
          cacheRoot,
        ]),
      ),
    );
  else if (plat === "win32") {
    let user: string | null = null;

    try {
      user = opts?.currentUserName
        ? opts.currentUserName()
        : NodeOS.userInfo().username.trim() || null;
    } catch {}

    void (
      user &&
      /^[\w.-]+$/.test(user) &&
      (await q(execFile("icacls", [cacheRoot, "/inheritance:r", "/grant:r", `${user}:(OI)(CI)F`])))
    );
  }

  void (useDefault && (plat === "darwin" || plat === "win32") && hardenedRoots.add(cacheRoot));
}

const slugPair = (envId: string, envLabel: string | undefined, root: string, wsLabel?: string) => {
  const lbl =
    root
      .replace(/[\\/]+$/, "")
      .split(/[\\/]/)
      .filter(Boolean)
      .at(-1) ?? "workspace";

  return [
    `${PathUtil.toReadableSlug(envLabel ?? envId, "env", 20)}-${shortHash4(envId)}`,
    `${PathUtil.toReadableSlug(wsLabel ?? lbl, "root", 24)}-${shortHash4(root)}`,
  ] as const;
};

interface CachePathBase {
  readonly cacheRoot: string;
  readonly environmentId: string;
  readonly environmentLabel?: string | undefined;
  readonly workspaceRoot: string;
}

export function resolveSingleFileCachePaths(i: CachePathBase & { readonly relativePath: string }) {
  const v = PathUtil.validateUntrustedRelativePath(i.relativePath);

  if (!v.ok) return v;
  const [e, r] = slugPair(i.environmentId, i.environmentLabel, i.workspaceRoot);

  const [key, meta] = [
    sha256Hex(`${i.environmentId}\0${i.workspaceRoot}\0${v.normalized}`),
    join(i.cacheRoot, ".meta"),
  ];

  return {
    ok: true as const,
    normalizedRelativePath: v.normalized,
    localPath: join(i.cacheRoot, "f", e, r, ...v.segments),
    ancestorKey: key,
    ancestorFilePath: join(meta, "ancestors", `${key}.json`),
    conflictDirPath: join(meta, "conflicts", key),
    stagingDirPath: join(meta, "stage"),
  };
}

export const resolveWorkspaceMirrorKey = (envId: string, root: string) =>
  sha256Hex(`${envId}\0${root}`);

export function resolveWorkspaceMirrorCachePaths(
  i: CachePathBase & { readonly workspaceLabel?: string | undefined },
) {
  const [e, r] = slugPair(i.environmentId, i.environmentLabel, i.workspaceRoot, i.workspaceLabel);

  const [mirrorKey, meta] = [
    resolveWorkspaceMirrorKey(i.environmentId, i.workspaceRoot),
    join(i.cacheRoot, ".meta"),
  ];

  return {
    mirrorKey,
    localPath: join(i.cacheRoot, "m", e, r),
    ancestorDbPath: join(meta, "mirrors", mirrorKey, "ancestors.json"),
    ancestorBlobsDirPath: join(meta, "blobs"),
    conflictDirPath: join(meta, "conflicts", mirrorKey),
    stagingDirPath: join(meta, "stage"),
  };
}

export const resolveWorkspaceMirrorChildPath = (root: string, rel: string) => {
  const v = PathUtil.validateUntrustedRelativePath(rel);

  return v.ok
    ? {
        ok: true as const,
        normalizedRelativePath: v.normalized,
        localPath: join(root, ...v.segments),
      }
    : v;
};

type HttpMethod = "GET" | "PUT" | "POST" | "DELETE";

type FetchInit = {
  readonly headers?: Record<string, string> | undefined;
  readonly body?: BodyInit | Uint8Array | undefined;
  readonly signal?: AbortSignal | undefined;
};

const reject = <R extends string>(reason: R, message: string) => ({
  ok: false as const,
  reason,
  message,
});

const nul = <T>(): T | null => null;

export function createLocalMirrorConnectionManager(opts: {
  readonly requestAccess: (
    r: LocalMirrorAccessRequest,
  ) => Promise<Ipc.DesktopLocalMirrorAccessCredentials | null>;
  readonly fetchFn: (input: string | URL, init?: RequestInit) => Promise<Response>;
  readonly now?: (() => number) | undefined;
  readonly cacheRoot?: string | undefined;
}) {
  const now = opts.now ?? (() => Date.now());

  const mkS = (tls: boolean) => ({
    baseUrl: nul<string>(),
    tls,
    offline: false,
    readOnly: false,
    expMs: nul<number>(),
  });

  const states = new Map<EnvironmentId, ReturnType<typeof mkS>>();
  const [verified, tlsEnvs] = [new Set<string>(), new Set<string>()];
  const tlsPath = opts.cacheRoot ? join(opts.cacheRoot, ".meta", "tls-origins.json") : null;
  let tlsChain = Promise.resolve();

  if (tlsPath) {
    try {
      (
        Option.getOrNull(decodeTls(NodeFS.readFileSync(tlsPath, "utf8")))?.tlsEnvironmentIds ?? []
      ).forEach((id) => tlsEnvs.add(id));
    } catch {}
  }

  const getS = (envId: EnvironmentId) => {
    let s = states.get(envId);

    if (!s) states.set(envId, (s = mkS(tlsEnvs.has(envId))));

    return s;
  };

  const recordTls = (envId: EnvironmentId, s: ReturnType<typeof mkS>) => {
    s.tls = true;

    if (tlsEnvs.has(envId) || (tlsEnvs.add(envId), !tlsPath)) return;
    const data = JSON.stringify({ version: 1, tlsEnvironmentIds: [...tlsEnvs].sort() });
    tlsChain = tlsChain
      .then(async () => {
        await mkdirp(dirname(tlsPath));
        const tmp = `${tlsPath}.tmp-${NodeCrypto.randomUUID()}`;
        await writeFile(tmp, data, { encoding: "utf8", mode: 0o600 });
        await NodeFSP.rename(tmp, tlsPath).catch(() => q(unlink(tmp)));
      })
      .catch(() => undefined);
  };

  const validateOrigin = (
    envId: EnvironmentId,
    s: ReturnType<typeof mkS>,
    raw: string,
    reported?: EnvironmentId,
  ) => {
    if (reported !== undefined && reported !== envId)
      return reject("environment-id-mismatch", `Mismatched env '${reported}'.`);
    let u: URL;

    try {
      u = new URL(raw);
    } catch {
      return reject("invalid-url", `Invalid URL '${raw}'.`);
    }

    if (u.protocol !== "https:" && u.protocol !== "http:")
      return reject("invalid-url", `Invalid URL '${raw}'.`);
    const [isTls, h] = [u.protocol === "https:", u.hostname.toLowerCase()];

    return s.tls && !isTls
      ? reject("tls-downgrade", "Refused HTTPS-to-HTTP downgrade.")
      : {
          ok: true as const,
          normalized: raw.replace(/\/+$/, ""),
          isTls,
          isLoopback: h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "[::1]",
        };
  };

  const reqAccess = async (
    envId: EnvironmentId,
    method: HttpMethod | "WS",
    path: string,
    force: boolean,
  ) => {
    const s = getS(envId);
    const forceRefresh = force || (s.expMs !== null && s.expMs - now() <= 30_000) || undefined;

    const access = await opts
      .requestAccess({ environmentId: envId, method, path, forceRefresh })
      .catch(() => null);

    if (!access)
      return ((s.offline = true), reject("offline", "No authenticated connection available."));
    const v = validateOrigin(envId, s, access.httpBaseUrl, access.environmentId);

    if (!v.ok) return v;
    [s.offline, s.baseUrl, s.expMs] = [false, v.normalized, access.expiresAtMillis];
    void (
      v.isTls && recordTls(envId, s),
      access.readOnly !== undefined && (s.readOnly = access.readOnly)
    );

    return { ok: true as const, access, origin: v.normalized, isLoopback: v.isLoopback, state: s };
  };

  const runFetch = async (
    envId: EnvironmentId,
    method: HttpMethod,
    path: string,
    i: FetchInit | undefined,
    force: boolean,
  ) => {
    const a = await reqAccess(envId, method, path, force);

    if (!a.ok) return a;
    const headers = new Headers(i?.headers);
    headers.set(C.LOCAL_MIRROR_TICKET_HEADER, a.access.ticket);
    void (a.access.dpopProof && headers.set("DPoP", a.access.dpopProof));
    const init: RequestInit = { method, headers };
    void (
      i?.body !== undefined &&
        (init.body = i.body instanceof Uint8Array ? Buffer.from(i.body) : i.body),
      i?.signal && (init.signal = i.signal)
    );
    let r: Response;

    try {
      r = await opts.fetchFn(`${a.origin}${path}`, init);
    } catch (e) {
      if (i?.signal?.aborted || (e instanceof Error && e.name === "AbortError")) throw e;

      return (
        (a.state.offline = true),
        reject("network-error", e instanceof Error ? e.message : "Network error.")
      );
    }

    const [rEnv, oKey] = [
      r.headers.get(C.LOCAL_MIRROR_ENVIRONMENT_ID_HEADER)?.trim(),
      `${envId}\0${a.origin}`,
    ];

    if (rEnv && rEnv !== envId)
      return reject("environment-id-mismatch", `Server identity '${rEnv}' != '${envId}'.`);
    else if (rEnv === envId) verified.add(oKey);
    else if (r.status !== 401 && !a.isLoopback && !verified.has(oKey))
      return reject(
        "environment-id-mismatch",
        `Missing '${C.LOCAL_MIRROR_ENVIRONMENT_ID_HEADER}' header.`,
      );
    const wr = r.headers.get(C.LOCAL_MIRROR_WRITABLE_HEADER)?.trim();

    if (wr === "0") a.state.readOnly = true;
    else if (wr === "1" && a.access.readOnly !== true) a.state.readOnly = false;

    return { ok: true as const, response: r, readOnly: a.state.readOnly };
  };

  const inspectForbiddenScopeNarrowing = async (r: Response) => {
    if (r.status !== 403) return false;

    const d = decodeForbidden(
      await r
        .clone()
        .json()
        .catch(() => null),
    );

    return (
      Option.isSome(d) &&
      d.value.code === undefined &&
      (d.value.requiredPermission === AuthFilesystemWriteScope ||
        d.value.requiredScope === AuthFilesystemWriteScope)
    );
  };

  return {
    applyRouteUpdate: (i: Ipc.DesktopLocalMirrorRouteUpdateInput) => {
      const s = getS(i.environmentId);
      void (i.readOnly !== undefined && (s.readOnly = i.readOnly));

      if (i.httpBaseUrl === null) {
        const changed = !s.offline || s.baseUrl !== null;

        return (
          ([s.offline, s.baseUrl, s.expMs] = [true, null, null]),
          { ok: true as const, changed, origin: null, offline: true as const }
        );
      }

      const v = validateOrigin(i.environmentId, s, i.httpBaseUrl, i.verifiedEnvironmentId);

      if (!v.ok) return v;
      const changed = s.offline || s.baseUrl !== v.normalized;
      [s.offline, s.baseUrl] = [false, v.normalized];
      void (v.isTls && recordTls(i.environmentId, s), changed && (s.expMs = null));

      return { ok: true as const, changed, origin: v.normalized, offline: false as const };
    },
    authedFetch: async (envId: EnvironmentId, method: HttpMethod, path: string, i?: FetchInit) => {
      const first = await runFetch(envId, method, path, i, false);

      return !first.ok || first.response.status !== 401
        ? first
        : runFetch(envId, method, path, i, true);
    },
    resolveWebSocketUrl: async (
      envId: EnvironmentId,
      wsOpts?: { readonly forceRefresh?: boolean },
    ) => {
      const a = await reqAccess(
        envId,
        "WS",
        C.LOCAL_MIRROR_WS_ROUTE,
        wsOpts?.forceRefresh === true,
      );

      if (!a.ok) return a;
      const u = new URL(`${a.origin.replace(/^http/i, "ws")}${C.LOCAL_MIRROR_WS_ROUTE}`);
      void (
        u.searchParams.set("wsTicket", a.access.ticket),
        a.access.dpopProof && u.searchParams.set("dpop", a.access.dpopProof)
      );

      return {
        ok: true as const,
        wsUrl: u.toString(),
        origin: a.origin,
        readOnly: a.state.readOnly,
      };
    },
    inspectForbiddenScopeNarrowing,
    checkScopeNarrowed: async (envId: EnvironmentId, r: Response) =>
      (await inspectForbiddenScopeNarrowing(r)) ? ((getS(envId).readOnly = true), true) : false,
    flushPersistedTlsState: () => tlsChain,
    isReadOnly: (e: EnvironmentId) => states.get(e)?.readOnly === true,
    isOffline: (e: EnvironmentId) => states.get(e)?.offline === true,
    markOffline: (e: EnvironmentId) => void ([getS(e).offline, getS(e).expMs] = [true, null]),
    invalidateTicket: (e: EnvironmentId) => {
      const s = states.get(e);
      void (s && (s.expMs = null));
    },
  };
}

export type RawFetchFn = (
  envId: EnvironmentId,
  method: HttpMethod,
  path: string,
  i?: FetchInit,
) => Promise<Response | null>;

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

  for (const stack = [{ abs: rootDir, rel: "", raw: "" }]; stack.length;) {
    const cur = stack.pop()!;

    const entries = await readdir(cur.abs, { withFileTypes: true }).catch(
      (e) => (opts?.onIoError?.(cur.rel, e instanceof Error ? e : null), null),
    );

    if (!entries) continue;

    for (const d of entries) {
      if (d.isSymbolicLink()) continue;
      const rel = cur.rel ? `${cur.rel}/${d.name.normalize("NFC")}` : d.name.normalize("NFC");
      const [raw, abs] = [cur.raw ? `${cur.raw}/${d.name}` : d.name, join(cur.abs, d.name)];

      if (d.isDirectory()) {
        if (!isExcludedLocalMirrorDirectory(rel, filter))
          void (opts?.rawPaths?.push(raw), dirs.push({ rel, abs }), stack.push({ abs, rel, raw }));
      } else if (d.isFile() && !isExcludedLocalMirrorPath(rel, filter)) files.push({ rel, abs });
    }
  }

  return { dirs, files };
}

export async function readLocalFile(localPath: string, supportsExecBit: boolean, ancExec: boolean) {
  try {
    const st = await lstat(localPath);

    if (!st.isFile()) return null;
    const bytes = new Uint8Array(await readFile(localPath));

    const executable = FsT.resolveLocalExecutableBit({
      mode: st.mode,
      supportsExecBit,
      ancestorExecutable: ancExec,
    });

    return {
      bytes,
      snapshot: {
        kind: "file" as const,
        sha256: sha256Hex(bytes),
        executable,
        sizeBytes: bytes.byteLength,
        mtimeMs: st.mtimeMs,
      },
    };
  } catch (e) {
    if (e instanceof Error && isNoEnt(e)) return null;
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

function wrapNativeWebSocket(url: string): LocalMirrorWebSocketLike {
  const ws = new globalThis.WebSocket(url);

  return {
    get readyState() {
      return ws.readyState;
    },
    addEventListener: (type, fn) =>
      ws.addEventListener(type, (ev) =>
        fn(
          "data" in ev && Predicate.isString(ev.data)
            ? { data: ev.data }
            : "code" in ev && Predicate.isNumber(ev.code)
              ? { code: ev.code }
              : {},
        ),
      ),
    send: (d) => ws.send(d),
    close: () => ws.close(),
  };
}

export const mapHttpStatusError = (s: number | null, notFound: string, fallback: string) =>
  s === null
    ? fail("no-access", "No authenticated connection available.")
    : s === 401 || s === 403
      ? fail(s === 401 ? "unauthorized" : "blocked", `Remote server denied access (${s}).`)
      : s === 404
        ? fail("not-found", notFound)
        : fail("sync-failed", fallback);

export async function readResponseChunks(
  resp: Response,
  onChunk: (chunk: Uint8Array) => void | Promise<void>,
  isCancelled?: () => boolean,
): Promise<boolean> {
  if (!resp.body)
    return isCancelled?.()
      ? false
      : (await onChunk(new Uint8Array(await resp.arrayBuffer())), !isCancelled?.());
  const reader = resp.body.getReader();

  for (;;) {
    if (isCancelled?.()) return (await q(reader.cancel()), false);
    const { done, value } = await reader.read();

    if (done) return true;
    else if (value?.byteLength) await onChunk(value);
  }
}

export async function fetchRemoteFileBytes(res: Response | null, rel: string) {
  if (!res?.ok)
    return res?.status === 413
      ? fail("too-large", "Remote file exceeds single-file limit.")
      : mapHttpStatusError(
          res?.status ?? null,
          `Remote file not found: ${rel}`,
          `HTTP ${res?.status ?? 0}.`,
        );
  const bytes = new Uint8Array(await res.arrayBuffer());
  const [computed, hdr] = [sha256Hex(bytes), res.headers.get(C.LOCAL_MIRROR_SHA256_HEADER)?.trim()];

  return {
    ok: true as const,
    bytes,
    sha256: hdr === computed ? hdr : computed,
    executable: res.headers.get(C.LOCAL_MIRROR_EXECUTABLE_HEADER) === "1",
    mtimeMs: Date.now(),
  };
}

export async function decodeVerifiedWsDeltaBytes(
  msg: Extract<C.LocalMirrorWatchServerMessage, { readonly type: "delta" }>,
  loadDict: (sha: string) => Promise<Uint8Array | null>,
): Promise<Uint8Array | null> {
  const raw = new Uint8Array(Buffer.from(msg.contentBase64, "base64"));

  const decoded =
    msg.encoding === "raw"
      ? raw
      : msg.encoding === "zstd"
        ? await decompressZstd(raw).catch(() => null)
        : msg.encoding === "zstd-dict" && msg.baseSha256 !== undefined
          ? await loadDict(msg.baseSha256).then((d) =>
              d ? decompressZstdWithDictionary(raw, d).catch(() => null) : null,
            )
          : null;

  return decoded && sha256Hex(decoded) === msg.sha256 ? decoded : null;
}

const isWithinRoot = (realRoot: string, cand: string) =>
  cand === realRoot || cand.startsWith(`${realRoot}${realRoot.endsWith(sep) ? "" : sep}`);

export async function assertSafeLocalChildPath(mirrorRoot: string, targetPath: string) {
  const [absRoot, rel] = [resolve(mirrorRoot), relative(resolve(mirrorRoot), resolve(targetPath))];

  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel))
    throw new Error(`Refused local mirror write outside root: ${targetPath}`);
  const realRoot = await realpath(absRoot);
  const segs = rel.split(sep).filter(Boolean);
  let [cursor, deepest] = [absRoot, absRoot];

  for (let i = 0; i < segs.length - 1; i += 1) {
    cursor = join(cursor, segs[i]!);

    try {
      const st = await lstat(cursor);

      if (st.isSymbolicLink() || !st.isDirectory())
        throw new Error(
          `Refused local mirror write through ${st.isSymbolicLink() ? "symlinked" : "non-directory"} ancestor: ${cursor}`,
        );
      deepest = cursor;
    } catch (e) {
      if (e instanceof Error && isNoEnt(e)) break;
      throw e;
    }
  }

  if (!isWithinRoot(realRoot, await realpath(deepest)))
    throw new Error(`Refused local mirror write escaping root realpath: ${targetPath}`);

  return realRoot;
}

export async function assertSafeIncomingSymlinkTarget(
  mirrorRoot: string,
  linkAbs: string,
  rawTarget: string,
) {
  if (!rawTarget || isAbsolute(rawTarget) || /^[a-zA-Z]:/.test(rawTarget)) return false;
  const realRoot = await assertSafeLocalChildPath(mirrorRoot, linkAbs).catch(() => null);
  const realParent = realRoot ? await realpath(dirname(resolve(linkAbs))).catch(() => null) : null;

  if (!realRoot || !realParent || !isWithinRoot(realRoot, realParent)) return false;
  const resolved = resolve(realParent, rawTarget);

  if (!isWithinRoot(realRoot, resolved)) return false;

  for (let probe = resolved; ;) {
    try {
      return isWithinRoot(realRoot, await realpath(probe));
    } catch (e) {
      const next = e instanceof Error && isNoEnt(e) ? dirname(probe) : probe;

      if (next === probe) return false;
      probe = next;
    }
  }
}

export async function atomicWriteBytes(
  target: string,
  stage: string,
  bytes: Uint8Array,
  plat: NodeJS.Platform,
  exec?: boolean,
  execBit = false,
  retryOpts?: FsT.RenameWithRetryOptions,
  root?: string,
) {
  if (root !== undefined) await assertSafeLocalChildPath(root, target);
  await Promise.all([mkdirp(dirname(target)), mkdirp(stage)]);

  if (root !== undefined) await assertSafeLocalChildPath(root, target);
  const retry: FsT.RenameWithRetryOptions = { ...retryOpts, platform: plat };

  const writeTemp = async (dir: string) => {
    const tmp = join(dir, `.wino-stage-${NodeCrypto.randomUUID()}`);
    await writeFile(tmp, bytes, { mode: 0o600 });
    void (execBit && exec !== undefined && (await chmod(tmp, FsT.modeForExecutableBit(exec))));

    return tmp;
  };

  const stagePath = await writeTemp(stage);

  try {
    try {
      await FsT.renameWithRetry(stagePath, target, retry);
    } catch (e) {
      if (!(e instanceof Error) || errnoCode(e) !== "EXDEV") throw e;
      const sameDir = await writeTemp(dirname(target));

      try {
        await FsT.renameWithRetry(sameDir, target, retry);
      } catch (inner) {
        await q(unlink(sameDir));
        throw inner;
      } finally {
        await q(unlink(stagePath));
      }
    }

    return { mtimeMs: (await lstat(target)).mtimeMs };
  } catch (e) {
    await q(unlink(stagePath));
    throw e;
  }
}

export const writeJsonAtomic = <T>(
  t: string,
  st: string,
  v: T,
  p: NodeJS.Platform,
  r?: FsT.RenameWithRetryOptions,
) =>
  atomicWriteBytes(
    t,
    st,
    enc.encode(Predicate.isString(v) ? v : JSON.stringify(v)),
    p,
    undefined,
    false,
    r,
  );

export interface MirrorEngineBaseOptions {
  readonly cacheRoot: string;
  readonly requestAccess: (
    r: LocalMirrorAccessRequest,
  ) => Promise<Ipc.DesktopLocalMirrorAccessCredentials | null>;
  readonly fetchFn?: ((input: string | URL, init?: RequestInit) => Promise<Response>) | undefined;
  readonly createWebSocket?: ((url: string) => LocalMirrorWebSocketLike) | undefined;
  readonly onSessionRevoked?: ((environmentId: EnvironmentId) => void) | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly fsCapabilities?: FsT.LocalMirrorFsCapabilities | undefined;
  readonly renameOptions?: FsT.RenameWithRetryOptions | undefined;
  readonly now?: (() => number) | undefined;
}

export function createMirrorRuntime(o: MirrorEngineBaseOptions) {
  const [platform, now] = [
    o.platform ?? HostProcess.Platform.defaultValue(),
    o.now ?? (() => Date.now()),
  ];

  const conn = createLocalMirrorConnectionManager({
    requestAccess: o.requestAccess,
    fetchFn: o.fetchFn ?? globalThis.fetch.bind(globalThis),
    now,
    cacheRoot: o.cacheRoot,
  });

  let fsCaps: FsT.LocalMirrorFsCapabilities | null = o.fsCapabilities ?? null;
  const pendingWork = new Set<Promise<unknown>>();

  const ensureCaps = async (): Promise<FsT.LocalMirrorFsCapabilities> =>
    (fsCaps ??= await FsT.probeFsCapabilities(o.cacheRoot, { platform }).catch(() => ({
      dev: 0,
      caseSensitive: platform === "linux",
      supportsSymlinks: platform !== "win32",
      supportsExecBit: platform !== "win32",
      supportsClone: false,
    })));

  const track = <T>(p: Promise<T>): Promise<T> => (
    pendingWork.add(p),
    void p.finally(() => pendingWork.delete(p)),
    p
  );

  return {
    platform,
    now,
    conn,
    pendingWork,
    ensureCaps,
    track,
    flushPending: async () => {
      while (pendingWork.size) await Promise.all(pendingWork);
    },
    enqueue: <T extends { queue: Promise<void> }>(item: T, fn: () => Promise<void>) =>
      track((item.queue = item.queue.then(fn, fn).catch(() => undefined))),
    writeAtom: (
      stage: string,
      target: string,
      bytes: Uint8Array,
      exec?: boolean,
      supportsExec = false,
      root?: string,
    ) =>
      atomicWriteBytes(target, stage, bytes, platform, exec, supportsExec, o.renameOptions, root),
    writeJson: <T>(t: string, st: string, v: T) =>
      writeJsonAtomic(t, st, v, platform, o.renameOptions),
  };
}

export function createEngineBridge<
  TItem extends {
    readonly environmentId: EnvironmentId;
    readonly watchId: string;
    readonly state: string;
    readonly pendingLocalChanges: number;
    readOnly: boolean;
    queue: Promise<void>;
    readonly stopped?: boolean;
  },
>(cfg: {
  readonly rt: ReturnType<typeof createMirrorRuntime>;
  readonly options: MirrorEngineBaseOptions;
  readonly listItems: () => readonly TItem[];
  readonly buildSubscribe: (item: TItem) => string;
  readonly onMessage: (
    envId: EnvironmentId,
    subs: ReadonlyMap<string, TItem>,
    msg: C.LocalMirrorWatchServerMessage,
  ) => void;
  readonly onAccessFailed?: (envId: EnvironmentId, reason: string, message: string) => void;
  readonly markDisconnected: (item: TItem) => Promise<void>;
  readonly reconcileItem: (item: TItem, sleepWake: boolean) => Promise<boolean>;
  readonly isDisposed: () => boolean;
  readonly emit: () => void;
  readonly autoReconnect?: boolean;
  readonly reconnectBaseDelayMs?: number | undefined;
}) {
  const { rt } = cfg;
  const createWs = cfg.options.createWebSocket ?? wrapNativeWebSocket;

  const mkSock = () => ({
    ws: nul<LocalMirrorWebSocketLike>(),
    conn: nul<Promise<LocalMirrorWebSocketLike | null>>(),
    tm: nul<ReturnType<typeof setTimeout>>(),
    att: 0,
    subs: new Map<string, TItem>(),
  });

  type EnvSock = ReturnType<typeof mkSock>;

  const sockets = new Map<EnvironmentId, EnvSock>();
  const intentional = new WeakSet<LocalMirrorWebSocketLike>();
  let disposed = false;

  const closeWs = (w: LocalMirrorWebSocketLike | null) =>
    void (w && (intentional.add(w), w.close()));

  const clearTm = (s: EnvSock) => void (s.tm && (clearTimeout(s.tm), (s.tm = null)));

  const syncRO = (envId: EnvironmentId) => {
    const ro = rt.conn.isReadOnly(envId);
    cfg.listItems().forEach((item) => void (item.environmentId === envId && (item.readOnly = ro)));
  };

  const scheduleReconnect = (envId: EnvironmentId, s: EnvSock) => {
    if (disposed || !cfg.autoReconnect || !s.subs.size || s.tm) return;
    const exp = Math.min(30_000, (cfg.reconnectBaseDelayMs ?? 500) * 2 ** s.att);
    const jitter = 0.8 + ((NodeCrypto.randomBytes(1)[0] ?? 128) / 255) * 0.4;
    s.att = Math.min(s.att + 1, 10);
    s.tm = setTimeout(
      () => {
        s.tm = null;
        void (
          !disposed &&
          s.subs.size &&
          rt
            .track(reconnectEnv(envId, false))
            .then(
              (ok) =>
                !ok &&
                !disposed &&
                s.subs.size &&
                s.ws?.readyState !== 1 &&
                scheduleReconnect(envId, s),
            )
        );
      },
      Math.max(1, Math.round(exp * jitter)),
    );
    s.tm.unref?.();
  };

  const ensureSocket = async (
    envId: EnvironmentId,
    wsOpts?: { readonly forceRefresh?: boolean },
  ) => {
    let s = sockets.get(envId);

    if (!s) sockets.set(envId, (s = mkSock()));

    if (s.ws?.readyState === 1) return s;
    else if (s.conn) return (await s.conn, s);
    s.conn = (async () => {
      const a = await rt.conn.resolveWebSocketUrl(envId, wsOpts);

      if (!a.ok || disposed)
        return (!a.ok && cfg.onAccessFailed?.(envId, a.reason, a.message), null);
      syncRO(envId);
      const rawWs = (s.ws = createWs(a.wsUrl));
      rawWs.addEventListener("message", (ev) => {
        const d = Predicate.isString(ev.data) && ev.data ? decodeWsMsg(ev.data) : Option.none();
        void (Option.isSome(d) && cfg.onMessage(envId, s.subs, d.value));
      });
      rawWs.addEventListener("close", (ev) => {
        if (s.ws !== rawWs) return;
        s.ws = null;

        if (disposed || intentional.has(rawWs)) return;
        rt.conn.markOffline(envId);

        if (ev.code === 4401)
          return void (
            clearTm(s),
            rt.conn.invalidateTicket(envId),
            cfg.options.onSessionRevoked?.(envId)
          );
        cfg
          .listItems()
          .forEach((item) => void (item.environmentId === envId && cfg.markDisconnected(item)));
        scheduleReconnect(envId, s);
      });
      await new Promise<void>((r) =>
        rawWs.readyState === 1
          ? r()
          : (["open", "error", "close"] as const).forEach((ev) =>
              rawWs.addEventListener(ev, () => r()),
            ),
      );

      if (disposed || rawWs.readyState !== 1)
        return (s.ws === rawWs && (s.ws = null), closeWs(rawWs), null);
      void (
        clearTm(s),
        (s.att = 0),
        [...s.subs.values()].forEach((sub) => rawWs.send(cfg.buildSubscribe(sub)))
      );

      return rawWs;
    })();

    try {
      await s.conn;
    } finally {
      s.conn = null;
    }

    return s;
  };

  const ws = {
    isConnected: (envId: EnvironmentId) => sockets.get(envId)?.ws?.readyState === 1,
    subscribe: async (
      envId: EnvironmentId,
      watchId: string,
      sub: TItem,
      wsOpts?: { readonly forceRefresh?: boolean },
    ) => {
      const s = await ensureSocket(envId, wsOpts);
      void (s.subs.set(watchId, sub), s.ws?.readyState === 1 && s.ws.send(cfg.buildSubscribe(sub)));
    },
    subscribeFastIfOpen: (envId: EnvironmentId, watchId: string, sub: TItem) => {
      const s = sockets.get(envId);

      return s?.ws?.readyState === 1
        ? (s.subs.set(watchId, sub), s.ws.send(cfg.buildSubscribe(sub)), true)
        : false;
    },
    unsubscribe: (envId: EnvironmentId, watchId: string, closeIfEmpty: boolean) => {
      const s = sockets.get(envId);

      if (!s) return;
      void (
        s.subs.delete(watchId),
        s.ws?.readyState === 1 && s.ws.send(JSON.stringify({ type: "unsubscribe", watchId }))
      );
      void (closeIfEmpty && !s.subs.size && (clearTm(s), closeWs(s.ws), sockets.delete(envId)));
    },
    closeEnv: (envId: EnvironmentId) => {
      const s = sockets.get(envId);
      void (s && (clearTm(s), closeWs(s.ws), (s.ws = null)));
    },
    dispose: () =>
      void (
        (disposed = true),
        [...sockets.values()].forEach((s) => void (clearTm(s), closeWs(s.ws))),
        sockets.clear()
      ),
  };

  const reconnectEnv = async (envId: EnvironmentId, sleepWake: boolean): Promise<boolean> => {
    if (cfg.isDisposed()) return false;
    const list = cfg.listItems().filter((x) => x.environmentId === envId && !x.stopped);

    if (!list.length) return true;
    ws.closeEnv(envId);
    let ok = true;

    for (const item of list) if (!(await cfg.reconcileItem(item, sleepWake))) ok = false;

    if (ok)
      for (const item of list)
        await ws.subscribe(envId, item.watchId, item, { forceRefresh: true });

    return ok;
  };

  return {
    ws,
    syncRO,
    lifecycle: {
      handleRouteChange: async (i: Ipc.DesktopLocalMirrorRouteUpdateInput) => {
        const dec = rt.conn.applyRouteUpdate(i);
        syncRO(i.environmentId);

        if (!dec.ok) return dec;
        const list = cfg.listItems().filter((x) => x.environmentId === i.environmentId);

        if (dec.offline) {
          ws.closeEnv(i.environmentId);

          for (const x of list) await cfg.markDisconnected(x);

          return dec;
        }

        const needRec =
          dec.changed ||
          list.some(
            (x) =>
              x.state === "disconnected" || (i.readOnly === false && x.pendingLocalChanges > 0),
          );

        if (list.length && needRec) await reconnectEnv(i.environmentId, false);
        else if (i.readOnly !== undefined && list.length) cfg.emit();

        return dec;
      },
      handleSystemSuspend: async () => {
        const items = cfg.listItems();
        new Set(items.map((x) => x.environmentId)).forEach(
          (e) => void (rt.conn.markOffline(e), ws.closeEnv(e)),
        );

        for (const x of items) await cfg.markDisconnected(x);
      },
      handleSystemResume: async () => {
        for (const e of new Set(cfg.listItems().map((x) => x.environmentId)))
          void (rt.conn.invalidateTicket(e), await reconnectEnv(e, true));
      },
    },
  };
}
