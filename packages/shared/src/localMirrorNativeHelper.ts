// @effect-diagnostics nodeBuiltinImport:off globalTimers:off -- Binary discovery and stdio NDJSON client for native/local-mirror-fs with automatic pure-TS fallback.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as HostProcess from "./HostProcess.ts";
import {
  createFsTreeScanner,
  createFsWorkspaceWatcher,
  type TreeScanOptions,
  type TreeScanResult,
  type TreeScanner,
  type WorkspaceWatchEvent,
  type WorkspaceWatchHandle,
  type WorkspaceWatcher,
} from "./localMirrorWatcher.ts";

const V = 1;
const optS = Schema.optionalKey(Schema.String);
const optN = Schema.optionalKey(Schema.Number);

const RUST_TARGETS = new Map([
  ["darwin-arm64", "aarch64-apple-darwin"],
  ["darwin-x64", "x86_64-apple-darwin"],
  ["linux-arm64", "aarch64-unknown-linux-gnu"],
  ["linux-x64", "x86_64-unknown-linux-gnu"],
  ["win32-arm64", "aarch64-pc-windows-msvc"],
  ["win32-x64", "x86_64-pc-windows-msvc"],
]);

const HelperEventSchema = Schema.Struct({
  type: Schema.String,
  requestId: optS,
  watchId: optS,
  paths: Schema.optionalKey(Schema.Array(Schema.String)),
  reason: optS,
  message: optS,
  entries: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        relativePath: Schema.String,
        kind: Schema.Literals(["file", "symlink"]),
        sizeBytes: Schema.Number,
        mtimeMs: Schema.Number,
        ino: Schema.Number,
        executable: Schema.Boolean,
        sha256: optS,
        symlinkTarget: optS,
        symlinkTargetKind: Schema.optionalKey(Schema.Literals(["file", "dir", "dangling"])),
      }),
    ),
  ),
  skippedLarge: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        relativePath: Schema.String,
        sizeBytes: Schema.Number,
        reason: Schema.Literal("exceeds_max_file_bytes"),
      }),
    ),
  ),
  cacheHits: optN,
  hashedFiles: optN,
  durationMs: optN,
});

type HelperEvent = typeof HelperEventSchema.Type;

const decodeEvent = Schema.decodeUnknownOption(Schema.fromJsonString(HelperEventSchema));

type ResolveOpts = {
  readonly overridePath?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly platform?: NodeJS.Platform;
  readonly arch?: NodeJS.Architecture;
  readonly baseDir?: string;
  readonly resourcesPath?: string;
  readonly repoRoot?: string;
};

type ResolveResult =
  | { readonly ok: true; readonly path: string }
  | {
      readonly ok: false;
      readonly reason: "unsupported" | "not_found" | "not_executable";
      readonly candidates: readonly string[];
      readonly path?: string;
      readonly mode?: number;
    };

export function resolveLocalMirrorFsBinary(options?: ResolveOpts): ResolveResult {
  const platform = options?.platform ?? HostProcess.Platform.defaultValue();
  const key = `${platform}-${options?.arch ?? HostProcess.Architecture.defaultValue()}`;
  const env = options?.env ?? HostProcess.Environment.defaultValue();
  const exe = platform === "win32" ? "local-mirror-fs.exe" : "local-mirror-fs";
  const target = RUST_TARGETS.get(key);
  const baseDir = options?.baseDir ?? import.meta.dirname;
  const { join, resolve } = NodePath;

  const resPath =
    options?.resourcesPath ??
    (!options?.overridePath &&
    !options?.baseDir &&
    !options?.repoRoot &&
    "resourcesPath" in process &&
    Predicate.isString(process.resourcesPath)
      ? process.resourcesPath
      : undefined);

  const roots = options?.repoRoot
    ? [resolve(options.repoRoot, "native/local-mirror-fs")]
    : ["../../../native/local-mirror-fs", "../../../../native/local-mirror-fs"].map((r) =>
        resolve(baseDir, r),
      );

  const raw: Array<string | undefined> = [
    options?.overridePath,
    env.T3CODE_LOCAL_MIRROR_FS_PATH,
    env.WINO_LOCAL_MIRROR_FS_PATH,
    ...[resPath, baseDir]
      .filter(Predicate.isString)
      .flatMap((d) => [
        target ? join(d, "local-mirror-fs", key, exe) : undefined,
        join(d, "local-mirror-fs", exe),
      ]),
    resolve(baseDir, "../local-mirror-fs", exe),
    ...roots.flatMap((r) => [
      target ? join(r, "target", target, "release", exe) : undefined,
      join(r, "target/release", exe),
      join(r, "target/debug", exe),
    ]),
  ];

  const candidates = [
    ...new Set(
      raw
        .values()
        .filter(Predicate.isString)
        .map((p) => resolve(p)),
    ),
  ];

  for (const candidate of candidates) {
    let stat: NodeFS.Stats;

    try {
      stat = NodeFS.statSync(candidate);
    } catch {
      continue;
    }

    if (stat.isDirectory() || (platform !== "win32" && (stat.mode & 0o111) === 0)) {
      return { ok: false, reason: "not_executable", path: candidate, mode: stat.mode, candidates };
    }

    return { ok: true, path: candidate };
  }

  return { ok: false, reason: target ? "not_found" : "unsupported", candidates };
}

type WatchRec = {
  id: string;
  onEvent: (e: WorkspaceWatchEvent) => void;
  ready: () => void;
  closed: boolean;
};

type Child = {
  proc: NodeChildProcess.ChildProcess;
  stop: boolean;
  dead: boolean;
  kill: ReturnType<typeof setTimeout> | null;
};

type Rpc = {
  resolve: (v: HelperEvent) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

const isAlive = (c: Child | null): c is Child =>
  c !== null && c.proc.exitCode === null && !c.proc.killed;

const writeLine = (c: Child | null, line: string): boolean => {
  const s = c?.proc.stdin;

  if (!isAlive(c) || !s || s.destroyed || !s.writable) return false;

  try {
    s.write(`${line}\n`);

    return true;
  } catch {
    return false;
  }
};

export function createLocalMirrorNativeHelperClient({
  binaryPath,
  autoShutdownWhenIdle = false,
  rpcTimeoutMs = 30_000,
  shutdownGraceMs = 1_500,
  onUnexpectedExit,
}: {
  readonly binaryPath: string;
  readonly autoShutdownWhenIdle?: boolean;
  readonly rpcTimeoutMs?: number;
  readonly shutdownGraceMs?: number;
  readonly onUnexpectedExit?: (message: string) => void;
}): WorkspaceWatcher &
  TreeScanner & { readonly isRunning: () => boolean; readonly dispose: () => Promise<void> } {
  let cur: Child | null = null;
  let disposed = false;
  let seq = 1;
  const watches = new Map<string, WatchRec>();
  const rpcs = new Map<string, Rpc>();

  const emitErr = (w: WatchRec, message: string) =>
    !w.closed && w.onEvent({ kind: "overflow", reason: "watcher_error", message });

  const stopChild = (t: Child | null = cur) => {
    if (!t) return;
    t.stop = true;

    if (cur === t) cur = null;

    if (writeLine(t, `{"version":${V},"type":"shutdown"}`)) {
      try {
        t.proc.stdin?.end();
      } catch {}
    }

    if (isAlive(t) && t.kill === null) {
      t.kill = setTimeout(() => {
        t.kill = null;

        try {
          if (isAlive(t)) t.proc.kill("SIGKILL");
        } catch {}
      }, shutdownGraceMs);
      t.kill.unref?.();
    }

    t.proc.unref?.();
  };

  const maybeStop = () =>
    autoShutdownWhenIdle && watches.size === 0 && rpcs.size === 0 && stopChild();

  const settle = (id: string, err: Error | null, val?: HelperEvent) => {
    const p = rpcs.get(id);

    if (!p) return;
    clearTimeout(p.timer);
    rpcs.delete(id);

    if (err) p.reject(err);
    else if (val) p.resolve(val);
    maybeStop();
  };

  const handleLine = (line: string) => {
    const decoded = line.trim() ? decodeEvent(line.trim()) : Option.none();

    if (Option.isNone(decoded)) return;
    const ev = decoded.value;
    const w = ev.watchId ? watches.get(ev.watchId) : undefined;

    if (ev.type === "changes" && w && !w.closed && ev.paths) {
      for (const fileName of ev.paths) if (!w.closed) w.onEvent({ kind: "change", fileName });
    } else if (ev.type === "overflow" && w && !w.closed) {
      const reason = ev.reason === "watcher_error" ? "watcher_error" : "watcher_overflow";
      w.onEvent(
        ev.message !== undefined
          ? { kind: "overflow", reason, message: ev.message }
          : { kind: "overflow", reason },
      );
    } else if (ev.type === "watchAck" && w) {
      w.ready();
    } else if (ev.type === "error") {
      const ew = w ?? (ev.requestId ? watches.get(ev.requestId) : undefined);

      if (ew) {
        watches.delete(ew.id);
        ew.ready();
        emitErr(ew, ev.message ?? "watch failed");
        maybeStop();
      }

      if (ev.requestId) settle(ev.requestId, new Error(ev.message ?? "helper error"));
    } else if (ev.type === "scanResult" && ev.requestId) {
      settle(ev.requestId, null, ev);
    }
  };

  const spawn = (): Child => {
    if (disposed) throw new Error("LocalMirrorNativeHelperClient has been disposed.");

    if (isAlive(cur)) return cur;

    const proc = NodeChildProcess.spawn(binaryPath, [], {
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
    });

    const inst: Child = { proc, stop: false, dead: false, kill: null };
    cur = inst;
    // Per-child streaming UTF-8 line decoder (H3 restart isolation, H4 UTF-8 safety, L2 O(n) scan).
    let chunks: string[] = [];
    proc.stdout?.setEncoding("utf8");
    proc.stdout?.on("data", (chunk: string) => {
      if (cur !== inst || inst.stop || disposed) return;
      let start = 0;

      for (let nl = chunk.indexOf("\n", start); nl >= 0; nl = chunk.indexOf("\n", start)) {
        const piece = chunk.slice(start, nl);
        const line = chunks.length > 0 ? (chunks.push(piece), chunks.join("")) : piece;
        chunks = [];
        start = nl + 1;
        handleLine(line);
      }

      if (start < chunk.length) chunks.push(start === 0 ? chunk : chunk.slice(start));
    });

    const onCrash = (reason: string) => {
      if (inst.dead) return;
      inst.dead = true;

      if (inst.kill !== null) {
        clearTimeout(inst.kill);
        inst.kill = null;
      }

      if (inst.stop || disposed || cur !== inst) return;
      cur = null;

      for (const id of rpcs.keys()) settle(id, new Error(reason));
      const orphaned = [...watches.values()].filter((w) => !w.closed);
      watches.clear();

      for (const w of orphaned) w.ready();

      if (orphaned.length === 0) return;

      if (onUnexpectedExit) onUnexpectedExit(reason);
      else for (const w of orphaned) emitErr(w, reason);
    };

    // Guard stdin/stdout stream errors so EPIPE never crashes the host process (H2).
    proc.stdin?.on("error", (e) => onCrash(`stdin error: ${e.message}`));
    proc.stdout?.on("error", (e) => onCrash(`stdout error: ${e.message}`));
    proc.on("error", (e) => onCrash(`spawn error: ${e.message}`));
    proc.on("close", (code, sig) =>
      onCrash(`exited (code=${String(code)}, signal=${String(sig)})`),
    );

    return inst;
  };

  const send = (line: string) => {
    if (!writeLine(spawn(), line)) throw new Error("Helper stdin unavailable.");
  };

  return {
    watchDirectory(root, onEvent, opts): WorkspaceWatchHandle {
      const id = `w-${seq++}`;
      let resolveReady!: () => void;
      const ready = new Promise<void>((r) => (resolveReady = r));
      const rec: WatchRec = { id, onEvent, ready: resolveReady, closed: false };
      watches.set(id, rec);

      try {
        send(
          JSON.stringify({
            version: V,
            type: "watch",
            requestId: id,
            watchId: id,
            root,
            recursive: opts?.recursive ?? false,
            settleMs: opts?.settleMs ?? 10,
            ignoreDirs: opts?.ignoreDirs ? [...opts.ignoreDirs] : [],
            pollIntervalMs: opts?.pollIntervalMs,
          }),
        );
      } catch (err) {
        watches.delete(id);
        resolveReady();
        const m = err instanceof Error ? err.message : String(err);
        queueMicrotask(() => emitErr(rec, m));
      }

      return {
        ready,
        close() {
          if (rec.closed) return;
          rec.closed = true;
          resolveReady();

          if (watches.delete(id))
            writeLine(cur, `{"version":${V},"type":"unwatch","watchId":${JSON.stringify(id)}}`);
          maybeStop();
        },
      };
    },

    async scanTree(root: string, opts?: TreeScanOptions): Promise<TreeScanResult> {
      const requestId = `req-${seq++}`;

      const res = await new Promise<HelperEvent>((resolve, reject) => {
        const timer = setTimeout(
          () => settle(requestId, new Error(`Helper RPC timed out after ${rpcTimeoutMs}ms`)),
          rpcTimeoutMs,
        );

        timer.unref?.();
        rpcs.set(requestId, { resolve, reject, timer });

        try {
          send(
            JSON.stringify({
              version: V,
              type: "scan",
              requestId,
              root,
              statCache: opts?.statCache ? Object.fromEntries(opts.statCache) : {},
              ignoreDirs: opts?.ignoreDirs ? [...opts.ignoreDirs] : [],
              computeSha256: opts?.computeSha256 ?? true,
              maxFileBytes: opts?.maxFileBytes,
            }),
          );
        } catch (e) {
          settle(requestId, e instanceof Error ? e : new Error(String(e)));
        }
      });

      return {
        entries: res.entries ?? [],
        skippedLarge: res.skippedLarge ?? [],
        cacheHits: res.cacheHits ?? 0,
        hashedFiles: res.hashedFiles ?? 0,
        durationMs: res.durationMs ?? 0,
      };
    },

    isRunning: () => isAlive(cur),

    async dispose() {
      if (disposed) return;
      disposed = true;

      for (const w of watches.values()) w.ready();
      watches.clear();

      for (const id of rpcs.keys()) settle(id, new Error("Client disposed."));
      const t = cur;

      if (!t) return;

      const exited = new Promise<void>((r) => {
        if (t.proc.exitCode !== null) r();
        else {
          t.proc.once("exit", () => r());
          t.proc.once("close", () => r());
        }
      });

      stopChild(t);
      await exited;
    },
  };
}

export function createNativeOrFallbackWorkspaceWatcher(
  options?: ResolveOpts,
): WorkspaceWatcher & { readonly dispose: () => Promise<void> } {
  const fallback = createFsWorkspaceWatcher();
  const res = resolveLocalMirrorFsBinary(options);

  if (!res.ok) return { watchDirectory: fallback.watchDirectory, dispose: async () => undefined };
  let fallbackOnly = false;
  const managed = new Set<{ failover: (msg: string) => void; close: () => Promise<void> }>();

  const nativeClient = createLocalMirrorNativeHelperClient({
    binaryPath: res.path,
    autoShutdownWhenIdle: true,
    onUnexpectedExit: (message) => {
      fallbackOnly = true;

      for (const item of managed) item.failover(message);
    },
  });

  return {
    watchDirectory(directoryPath, onEvent, watchOptions) {
      if (fallbackOnly) return fallback.watchDirectory(directoryPath, onEvent, watchOptions);
      let handle = nativeClient.watchDirectory(directoryPath, onEvent, watchOptions);
      let closed = false;

      const item = {
        failover: (message: string) => {
          if (closed) return;
          onEvent({ kind: "overflow", reason: "watcher_error", message });
          handle = fallback.watchDirectory(directoryPath, onEvent, watchOptions);
        },
        close: async () => {
          if (closed) return;
          closed = true;
          managed.delete(item);
          await handle.close();
        },
      };

      managed.add(item);

      return { ready: handle.ready ?? Promise.resolve(), close: item.close };
    },
    async dispose() {
      for (const item of managed) await item.close();
      await nativeClient.dispose();
    },
  };
}

export function createNativeOrFallbackTreeScanner(
  options?: ResolveOpts,
): TreeScanner & { readonly dispose: () => Promise<void> } {
  const fallback = createFsTreeScanner();
  const res = resolveLocalMirrorFsBinary(options);

  let client = res.ok
    ? createLocalMirrorNativeHelperClient({ binaryPath: res.path, autoShutdownWhenIdle: true })
    : null;

  return {
    async scanTree(rootPath, scanOptions) {
      if (!client) return fallback.scanTree(rootPath, scanOptions);

      try {
        return await client.scanTree(rootPath, scanOptions);
      } catch {
        void client.dispose();
        client = null;

        return fallback.scanTree(rootPath, scanOptions);
      }
    },
    async dispose() {
      const c = client;
      client = null;
      await c?.dispose();
    },
  };
}
