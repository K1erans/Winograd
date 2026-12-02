// @effect-diagnostics nodeBuiltinImport:off -- Binary discovery and stdio NDJSON client for native/local-mirror-fs with automatic pure-TS fallback.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type * as Types from "effect/Types";
import * as HostProcess from "./HostProcess.ts";
import {
  createFsTreeScanner,
  createFsWorkspaceWatcher,
  type TreeScanEntry,
  type TreeScanOptions,
  type TreeScanResult,
  type TreeScanSkippedEntry,
  type TreeScanStatCacheEntry,
  type TreeScanner,
  type WorkspaceWatchEvent,
  type WorkspaceWatchHandle,
  type WorkspaceWatchOptions,
  type WorkspaceWatcher,
} from "./localMirrorWatcher.ts";

const PROTOCOL_VERSION = 1;
const DEFAULT_SETTLE_MS = 10;

const NativeScanEntrySchema = Schema.Struct({
  relativePath: Schema.String,
  kind: Schema.Literals(["file", "symlink"]),
  sizeBytes: Schema.Number,
  mtimeMs: Schema.Number,
  ino: Schema.Number,
  executable: Schema.Boolean,
  sha256: Schema.optionalKey(Schema.String),
  symlinkTarget: Schema.optionalKey(Schema.String),
  symlinkTargetKind: Schema.optionalKey(Schema.Literals(["file", "dir", "dangling"])),
});

const NativeSkippedEntrySchema = Schema.Struct({
  relativePath: Schema.String,
  sizeBytes: Schema.Number,
  reason: Schema.String,
});

const NativeHelperEventSchema = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("hello"),
    version: Schema.Number,
  }),
  Schema.Struct({
    type: Schema.Literal("watchAck"),
    version: Schema.Number,
    requestId: Schema.optionalKey(Schema.String),
    watchId: Schema.String,
    mode: Schema.Literals(["native", "polling"]),
    warning: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("unwatchAck"),
    version: Schema.Number,
    requestId: Schema.optionalKey(Schema.String),
    watchId: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("changes"),
    version: Schema.Number,
    watchId: Schema.String,
    paths: Schema.Array(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("overflow"),
    version: Schema.Number,
    watchId: Schema.String,
    reason: Schema.String,
    message: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("scanResult"),
    version: Schema.Number,
    requestId: Schema.String,
    entries: Schema.Array(NativeScanEntrySchema),
    skippedLarge: Schema.Array(NativeSkippedEntrySchema),
    cacheHits: Schema.Number,
    hashedFiles: Schema.Number,
    durationMs: Schema.Number,
  }),
  Schema.Struct({
    type: Schema.Literal("opResult"),
    version: Schema.Number,
    requestId: Schema.String,
    ok: Schema.Boolean,
    cowUsed: Schema.optionalKey(Schema.Boolean),
    bytesWritten: Schema.optionalKey(Schema.Number),
    error: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("error"),
    version: Schema.Number,
    requestId: Schema.optionalKey(Schema.String),
    code: Schema.String,
    message: Schema.String,
  }),
]);

type NativeHelperEvent = typeof NativeHelperEventSchema.Type;

type NativeRpcResponseEvent = Extract<
  NativeHelperEvent,
  { readonly type: "scanResult" | "opResult" | "watchAck" | "unwatchAck" }
>;

type NativeHelperCommand =
  | {
      readonly version: number;
      readonly type: "watch";
      readonly requestId?: string;
      readonly watchId: string;
      readonly root: string;
      readonly recursive: boolean;
      readonly settleMs: number;
      readonly ignoreDirs: readonly string[];
      readonly pollIntervalMs?: number;
    }
  | {
      readonly version: number;
      readonly type: "unwatch";
      readonly requestId?: string;
      readonly watchId: string;
    }
  | {
      readonly version: number;
      readonly type: "scan";
      readonly requestId: string;
      readonly root: string;
      readonly statCache: Readonly<Record<string, TreeScanStatCacheEntry>>;
      readonly maxFileBytes?: number;
      readonly ignoreDirs: readonly string[];
      readonly computeSha256: boolean;
    }
  | {
      readonly version: number;
      readonly type: "cloneCow";
      readonly requestId: string;
      readonly src: string;
      readonly dst: string;
    }
  | {
      readonly version: number;
      readonly type: "writeAtomic";
      readonly requestId: string;
      readonly path: string;
      readonly contentBase64: string;
      readonly executable?: boolean;
    }
  | {
      readonly version: number;
      readonly type: "renameCaseSafe";
      readonly requestId: string;
      readonly from: string;
      readonly to: string;
    }
  | {
      readonly version: number;
      readonly type: "shutdown";
    };

const decodeHelperEvent = Schema.decodeUnknownOption(
  Schema.fromJsonString(NativeHelperEventSchema),
);

export type LocalMirrorFsBinaryResolution =
  | {
      readonly ok: true;
      readonly path: string;
    }
  | {
      readonly ok: false;
      readonly reason: "unsupported" | "not_found" | "not_executable";
      readonly candidates: readonly string[];
      readonly path?: string;
      readonly mode?: number;
    };

export interface ResolveLocalMirrorFsBinaryOptions {
  readonly overridePath?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly platform?: NodeJS.Platform;
  readonly arch?: NodeJS.Architecture;
  readonly baseDir?: string;
  readonly resourcesPath?: string;
  readonly repoRoot?: string;
}

function binaryFileName(platform: NodeJS.Platform): string {
  return platform === "win32" ? "local-mirror-fs.exe" : "local-mirror-fs";
}

function platformKeyFor(platform: NodeJS.Platform, arch: NodeJS.Architecture): string | undefined {
  if (
    (platform !== "darwin" && platform !== "linux" && platform !== "win32") ||
    (arch !== "arm64" && arch !== "x64")
  ) {
    return undefined;
  }

  return `${platform}-${arch}`;
}

function rustTargetFor(platform: NodeJS.Platform, arch: NodeJS.Architecture): string | undefined {
  if (platform === "darwin") {
    return Match.value(arch).pipe(
      Match.when("arm64", () => "aarch64-apple-darwin"),
      Match.when("x64", () => "x86_64-apple-darwin"),
      Match.orElse(() => undefined),
    );
  }

  if (platform === "linux") {
    return Match.value(arch).pipe(
      Match.when("arm64", () => "aarch64-unknown-linux-gnu"),
      Match.when("x64", () => "x86_64-unknown-linux-gnu"),
      Match.orElse(() => undefined),
    );
  }

  if (platform === "win32") {
    return Match.value(arch).pipe(
      Match.when("arm64", () => "aarch64-pc-windows-msvc"),
      Match.when("x64", () => "x86_64-pc-windows-msvc"),
      Match.orElse(() => undefined),
    );
  }

  return undefined;
}

function buildLocalMirrorFsBinaryCandidates(
  options?: ResolveLocalMirrorFsBinaryOptions,
): readonly string[] {
  const platform = options?.platform ?? HostProcess.Platform.defaultValue();
  const arch = options?.arch ?? HostProcess.Architecture.defaultValue();
  const env = options?.env ?? HostProcess.Environment.defaultValue();
  const executable = binaryFileName(platform);
  const platformKey = platformKeyFor(platform, arch);
  const rustTarget = rustTargetFor(platform, arch);

  const candidates: string[] = [];

  const pushUnique = (candidate: string | undefined) => {
    if (!candidate || candidate.length === 0) return;

    const resolved = NodePath.resolve(candidate);

    if (!candidates.includes(resolved)) {
      candidates.push(resolved);
    }
  };

  pushUnique(options?.overridePath);
  pushUnique(env.T3CODE_LOCAL_MIRROR_FS_PATH);
  pushUnique(env.WINO_LOCAL_MIRROR_FS_PATH);

  if (options?.resourcesPath) {
    if (platformKey) {
      pushUnique(NodePath.join(options.resourcesPath, "local-mirror-fs", platformKey, executable));
    }

    pushUnique(NodePath.join(options.resourcesPath, "local-mirror-fs", executable));
  }

  const baseDir = options?.baseDir ?? import.meta.dirname;

  if (platformKey) {
    pushUnique(NodePath.resolve(baseDir, "local-mirror-fs", platformKey, executable));
  }

  pushUnique(NodePath.resolve(baseDir, "local-mirror-fs", executable));
  pushUnique(NodePath.resolve(baseDir, "../local-mirror-fs", executable));

  const cargoOutputDirs =
    rustTarget === undefined
      ? [NodePath.join("target", "release"), NodePath.join("target", "debug")]
      : [
          NodePath.join("target", rustTarget, "release"),
          NodePath.join("target", "release"),
          NodePath.join("target", "debug"),
        ];

  const crateRoots =
    options?.repoRoot !== undefined
      ? [NodePath.resolve(options.repoRoot, "native", "local-mirror-fs")]
      : [
          NodePath.resolve(baseDir, "../../../native/local-mirror-fs"),
          NodePath.resolve(baseDir, "../../../../native/local-mirror-fs"),
        ];

  for (const crateRoot of crateRoots) {
    for (const outDir of cargoOutputDirs) {
      pushUnique(NodePath.join(crateRoot, outDir, executable));
    }
  }

  return candidates;
}

export function resolveLocalMirrorFsBinary(
  options?: ResolveLocalMirrorFsBinaryOptions,
): LocalMirrorFsBinaryResolution {
  const platform = options?.platform ?? HostProcess.Platform.defaultValue();
  const arch = options?.arch ?? HostProcess.Architecture.defaultValue();
  const candidates = buildLocalMirrorFsBinaryCandidates(options);

  if (candidates.length === 0) {
    return { ok: false, reason: "unsupported", candidates };
  }

  for (const candidate of candidates) {
    let stat: NodeFS.Stats;

    try {
      stat = NodeFS.statSync(candidate);
    } catch {
      continue;
    }

    // Windows skips POSIX exec-bit checks, so directories would otherwise pass until spawn.
    const unusable = stat.isDirectory() || (platform !== "win32" && (stat.mode & 0o111) === 0);

    if (unusable) {
      return {
        ok: false,
        reason: "not_executable",
        path: candidate,
        mode: stat.mode,
        candidates,
      };
    }

    return { ok: true, path: candidate };
  }

  const supported = platformKeyFor(platform, arch) !== undefined;

  return {
    ok: false,
    reason: supported ? "not_found" : "unsupported",
    candidates,
  };
}

export interface NativeCloneCowResult {
  readonly cowUsed: boolean;
  readonly bytesWritten: number;
}

export interface NativeWriteAtomicResult {
  readonly bytesWritten: number;
}

export interface LocalMirrorNativeHelperClient extends WorkspaceWatcher, TreeScanner {
  readonly cloneCow: (srcPath: string, dstPath: string) => Promise<NativeCloneCowResult>;
  readonly writeAtomic: (
    filePath: string,
    content: Uint8Array,
    executable?: boolean,
  ) => Promise<NativeWriteAtomicResult>;
  readonly renameCaseSafe: (fromPath: string, toPath: string) => Promise<void>;
  readonly isRunning: () => boolean;
  readonly dispose: () => Promise<void>;
}

interface ActiveNativeWatch {
  readonly watchId: string;
  readonly directoryPath: string;
  readonly onEvent: (event: WorkspaceWatchEvent) => void;
  readonly resolveReady: () => void;
  options?: WorkspaceWatchOptions;
  closed: boolean;
}

interface PendingRpc {
  readonly resolve: (payload: NativeRpcResponseEvent) => void;
  readonly reject: (error: Error) => void;
}

export interface CreateLocalMirrorNativeHelperClientOptions {
  readonly binaryPath: string;
  readonly autoShutdownWhenIdle?: boolean;
  readonly onUnexpectedExit?: (
    message: string,
    activeWatches: readonly {
      readonly directoryPath: string;
      readonly onEvent: (event: WorkspaceWatchEvent) => void;
      readonly options?: WorkspaceWatchOptions;
    }[],
  ) => void;
}

export function createLocalMirrorNativeHelperClient(
  options: CreateLocalMirrorNativeHelperClientOptions,
): LocalMirrorNativeHelperClient {
  const autoShutdownWhenIdle = options.autoShutdownWhenIdle ?? false;
  let child: NodeChildProcess.ChildProcess | null = null;
  let stdoutRemainder = "";
  let shuttingDown = false;
  let disposed = false;
  let nextWatchSeq = 1;
  let nextReqSeq = 1;

  const activeWatches = new Map<string, ActiveNativeWatch>();
  const pendingRpcs = new Map<string, PendingRpc>();

  const failPendingRpcs = (message: string) => {
    for (const pending of pendingRpcs.values()) {
      pending.reject(new Error(message));
    }

    pendingRpcs.clear();
  };

  const handleLine = (line: string) => {
    const trimmed = line.trim();

    if (trimmed.length === 0) return;

    const decoded = decodeHelperEvent(trimmed);

    if (Option.isNone(decoded)) return;

    const event = decoded.value;

    if (event.type === "changes") {
      const watch = activeWatches.get(event.watchId);

      if (!watch || watch.closed) return;

      for (const relPath of event.paths) {
        if (!watch.closed) {
          watch.onEvent({ kind: "change", fileName: relPath });
        }
      }

      return;
    }

    if (event.type === "overflow") {
      const watch = activeWatches.get(event.watchId);

      if (!watch || watch.closed) return;

      const overflowEvent: Types.Mutable<Extract<WorkspaceWatchEvent, { kind: "overflow" }>> = {
        kind: "overflow",
        reason: event.reason === "watcher_error" ? "watcher_error" : "watcher_overflow",
      };

      if (event.message !== undefined) {
        overflowEvent.message = event.message;
      }

      watch.onEvent(overflowEvent);

      return;
    }

    if (event.type === "watchAck") {
      const watch = activeWatches.get(event.watchId);
      watch?.resolveReady();

      if (!event.requestId) return;
    }

    if (event.type === "hello") return;

    const requestId = event.requestId;

    if (!requestId) return;

    const pending = pendingRpcs.get(requestId);

    if (!pending) return;

    pendingRpcs.delete(requestId);

    if (event.type === "error") {
      pending.reject(new Error(event.message));

      return;
    }

    pending.resolve(event);
  };

  const stopChildCleanly = () => {
    const current = child;

    if (!current) return;

    shuttingDown = true;
    child = null;
    stdoutRemainder = "";

    try {
      const shutdownCmd: NativeHelperCommand = { version: PROTOCOL_VERSION, type: "shutdown" };
      current.stdin?.write(`${JSON.stringify(shutdownCmd)}\n`);
      current.stdin?.end();
    } catch {
      // Ignore write failures if stdin is already closed.
    }

    current.unref?.();
  };

  const maybeAutoShutdown = () => {
    if (autoShutdownWhenIdle && activeWatches.size === 0 && pendingRpcs.size === 0) {
      stopChildCleanly();
    }
  };

  const ensureSpawned = (): NodeChildProcess.ChildProcess => {
    if (disposed) {
      throw new Error("LocalMirrorNativeHelperClient has been disposed.");
    }

    if (child && child.exitCode === null && !child.killed) {
      return child;
    }

    shuttingDown = false;
    stdoutRemainder = "";

    const spawned = NodeChildProcess.spawn(options.binaryPath, [], {
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
    });

    child = spawned;

    spawned.stdout?.on("data", (chunk: Buffer | string) => {
      const text = Predicate.isString(chunk) ? chunk : chunk.toString("utf8");
      stdoutRemainder += text;

      while (true) {
        const newlineIndex = stdoutRemainder.indexOf("\n");

        if (newlineIndex < 0) break;
        const line = stdoutRemainder.slice(0, newlineIndex);
        stdoutRemainder = stdoutRemainder.slice(newlineIndex + 1);
        handleLine(line);
      }
    });

    const handleCrash = (reason: string) => {
      if (child === spawned) {
        child = null;
      }

      stdoutRemainder = "";

      if (shuttingDown || disposed) return;

      failPendingRpcs(reason);

      const orphaned = Array.from(activeWatches.values()).filter((watch) => !watch.closed);
      activeWatches.clear();

      for (const watch of orphaned) {
        watch.resolveReady();
      }

      if (orphaned.length > 0) {
        if (options.onUnexpectedExit) {
          options.onUnexpectedExit(reason, orphaned);
        } else {
          for (const watch of orphaned) {
            watch.onEvent({ kind: "overflow", reason: "watcher_error", message: reason });
          }
        }
      }
    };

    spawned.on("error", (error) => {
      handleCrash(`Native local-mirror-fs spawn error: ${error.message}`);
    });

    spawned.on("close", (code, signal) => {
      handleCrash(
        `Native local-mirror-fs exited unexpectedly (code=${String(code)}, signal=${String(signal)})`,
      );
    });

    return spawned;
  };

  const sendCommand = (command: NativeHelperCommand) => {
    const proc = ensureSpawned();

    if (!proc.stdin || proc.stdin.destroyed) {
      throw new Error("Native local-mirror-fs stdin is unavailable.");
    }

    proc.stdin.write(`${JSON.stringify(command)}\n`);
  };

  const sendRpc = (
    buildCommand: (requestId: string) => NativeHelperCommand,
  ): Promise<NativeRpcResponseEvent> => {
    const requestId = `req-${nextReqSeq++}`;

    return new Promise<NativeRpcResponseEvent>((resolve, reject) => {
      pendingRpcs.set(requestId, { resolve, reject });

      try {
        sendCommand(buildCommand(requestId));
      } catch (error) {
        pendingRpcs.delete(requestId);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  };

  return {
    watchDirectory(directoryPath, onEvent, watchOptions): WorkspaceWatchHandle {
      const watchId = `w-${nextWatchSeq++}`;
      let resolveReady!: () => void;

      const ready = new Promise<void>((resolve) => {
        resolveReady = resolve;
      });

      const record: ActiveNativeWatch = {
        watchId,
        directoryPath,
        onEvent,
        resolveReady,
        closed: false,
      };

      if (watchOptions !== undefined) {
        record.options = watchOptions;
      }

      activeWatches.set(watchId, record);

      try {
        const command: Types.Mutable<Extract<NativeHelperCommand, { type: "watch" }>> = {
          version: PROTOCOL_VERSION,
          type: "watch",
          watchId,
          root: directoryPath,
          recursive: watchOptions?.recursive ?? false,
          settleMs: watchOptions?.settleMs ?? DEFAULT_SETTLE_MS,
          ignoreDirs: watchOptions?.ignoreDirs ? [...watchOptions.ignoreDirs] : [],
        };

        if (watchOptions?.pollIntervalMs !== undefined) {
          command.pollIntervalMs = watchOptions.pollIntervalMs;
        }

        sendCommand(command);
      } catch (error) {
        activeWatches.delete(watchId);
        resolveReady();
        queueMicrotask(() => {
          if (record.closed) return;

          onEvent({
            kind: "overflow",
            reason: "watcher_error",
            message: error instanceof Error ? error.message : String(error),
          });
        });
      }

      return {
        ready,
        close() {
          if (record.closed) return;
          record.closed = true;
          resolveReady();
          const wasActive = activeWatches.delete(watchId);

          if (wasActive && child && child.exitCode === null && !child.killed) {
            try {
              const unwatchCmd: NativeHelperCommand = {
                version: PROTOCOL_VERSION,
                type: "unwatch",
                watchId,
              };

              child.stdin?.write(`${JSON.stringify(unwatchCmd)}\n`);
            } catch {
              // Ignore write error during teardown.
            }
          }

          maybeAutoShutdown();
        },
      };
    },

    async scanTree(rootPath: string, scanOptions?: TreeScanOptions): Promise<TreeScanResult> {
      const statCacheRecord: Record<string, TreeScanStatCacheEntry> = {};

      if (scanOptions?.statCache) {
        for (const [relPath, entry] of scanOptions.statCache.entries()) {
          statCacheRecord[relPath] = entry;
        }
      }

      const response = await sendRpc((requestId) => {
        const command: Types.Mutable<Extract<NativeHelperCommand, { type: "scan" }>> = {
          version: PROTOCOL_VERSION,
          type: "scan",
          requestId,
          root: rootPath,
          statCache: statCacheRecord,
          ignoreDirs: scanOptions?.ignoreDirs ? [...scanOptions.ignoreDirs] : [],
          computeSha256: scanOptions?.computeSha256 ?? true,
        };

        if (scanOptions?.maxFileBytes !== undefined) {
          command.maxFileBytes = scanOptions.maxFileBytes;
        }

        return command;
      });

      if (response.type !== "scanResult") {
        throw new Error(`Unexpected response type for scan: ${response.type}`);
      }

      const entries: TreeScanEntry[] = response.entries.map((entry) => {
        const mapped: Types.Mutable<TreeScanEntry> = {
          relativePath: entry.relativePath,
          kind: entry.kind,
          sizeBytes: entry.sizeBytes,
          mtimeMs: entry.mtimeMs,
          ino: entry.ino,
          executable: entry.executable,
        };

        if (entry.sha256 !== undefined) {
          mapped.sha256 = entry.sha256;
        }

        if (entry.symlinkTarget !== undefined) {
          mapped.symlinkTarget = entry.symlinkTarget;
        }

        if (entry.symlinkTargetKind !== undefined) {
          mapped.symlinkTargetKind = entry.symlinkTargetKind;
        }

        return mapped;
      });

      const skippedLarge: TreeScanSkippedEntry[] = response.skippedLarge.map((entry) => ({
        relativePath: entry.relativePath,
        sizeBytes: entry.sizeBytes,
        reason: "exceeds_max_file_bytes",
      }));

      return {
        entries,
        skippedLarge,
        cacheHits: response.cacheHits,
        hashedFiles: response.hashedFiles,
        durationMs: response.durationMs,
      };
    },

    async cloneCow(srcPath: string, dstPath: string): Promise<NativeCloneCowResult> {
      const response = await sendRpc((requestId) => ({
        version: PROTOCOL_VERSION,
        type: "cloneCow",
        requestId,
        src: srcPath,
        dst: dstPath,
      }));

      if (response.type !== "opResult") {
        throw new Error(`Unexpected response type for cloneCow: ${response.type}`);
      }

      if (!response.ok) {
        throw new Error(response.error ?? "cloneCow failed");
      }

      return {
        cowUsed: response.cowUsed ?? false,
        bytesWritten: response.bytesWritten ?? 0,
      };
    },

    async writeAtomic(
      filePath: string,
      content: Uint8Array,
      executable?: boolean,
    ): Promise<NativeWriteAtomicResult> {
      const response = await sendRpc((requestId) => {
        const command: Types.Mutable<Extract<NativeHelperCommand, { type: "writeAtomic" }>> = {
          version: PROTOCOL_VERSION,
          type: "writeAtomic",
          requestId,
          path: filePath,
          contentBase64: Buffer.from(content).toString("base64"),
        };

        if (executable !== undefined) {
          command.executable = executable;
        }

        return command;
      });

      if (response.type !== "opResult") {
        throw new Error(`Unexpected response type for writeAtomic: ${response.type}`);
      }

      if (!response.ok) {
        throw new Error(response.error ?? "writeAtomic failed");
      }

      return {
        bytesWritten: response.bytesWritten ?? content.byteLength,
      };
    },

    async renameCaseSafe(fromPath: string, toPath: string): Promise<void> {
      const response = await sendRpc((requestId) => ({
        version: PROTOCOL_VERSION,
        type: "renameCaseSafe",
        requestId,
        from: fromPath,
        to: toPath,
      }));

      if (response.type !== "opResult") {
        throw new Error(`Unexpected response type for renameCaseSafe: ${response.type}`);
      }

      if (!response.ok) {
        throw new Error(response.error ?? "renameCaseSafe failed");
      }
    },

    isRunning() {
      return child !== null && child.exitCode === null && !child.killed;
    },

    async dispose() {
      if (disposed) return;
      disposed = true;
      activeWatches.clear();
      failPendingRpcs("LocalMirrorNativeHelperClient disposed.");

      const current = child;

      if (!current) return;

      const exited = new Promise<void>((resolve) => {
        if (current.exitCode !== null) {
          resolve();

          return;
        }

        current.once("close", () => resolve());
      });

      stopChildCleanly();
      await exited;
    },
  };
}

export interface DisposableWorkspaceWatcher extends WorkspaceWatcher {
  readonly dispose: () => Promise<void>;
}

export interface DisposableTreeScanner extends TreeScanner {
  readonly dispose: () => Promise<void>;
}

interface ManagedWatchEntry {
  readonly directoryPath: string;
  readonly onEvent: (event: WorkspaceWatchEvent) => void;
  options?: WorkspaceWatchOptions;
  handle: WorkspaceWatchHandle;
  closed: boolean;
}

export function createNativeOrFallbackWorkspaceWatcher(
  options?: ResolveLocalMirrorFsBinaryOptions,
): DisposableWorkspaceWatcher {
  const fallback = createFsWorkspaceWatcher();
  const resolution = resolveLocalMirrorFsBinary(options);

  if (!resolution.ok) {
    return {
      watchDirectory: (directoryPath, onEvent, watchOptions) =>
        fallback.watchDirectory(directoryPath, onEvent, watchOptions),
      dispose: async () => undefined,
    };
  }

  let useFallbackOnly = false;
  const managedWatches = new Set<ManagedWatchEntry>();

  const nativeClient = createLocalMirrorNativeHelperClient({
    binaryPath: resolution.path,
    autoShutdownWhenIdle: true,
    onUnexpectedExit: (reason) => {
      useFallbackOnly = true;

      for (const entry of managedWatches) {
        if (entry.closed) continue;

        entry.onEvent({
          kind: "overflow",
          reason: "watcher_error",
          message: reason,
        });

        // Re-attach seamlessly onto the pure-TS fallback so subsequent edits are never dropped.
        entry.handle = fallback.watchDirectory(entry.directoryPath, entry.onEvent, entry.options);
      }
    },
  });

  return {
    watchDirectory(directoryPath, onEvent, watchOptions): WorkspaceWatchHandle {
      if (useFallbackOnly) {
        return fallback.watchDirectory(directoryPath, onEvent, watchOptions);
      }

      const handle = nativeClient.watchDirectory(directoryPath, onEvent, watchOptions);

      const entry: ManagedWatchEntry = {
        directoryPath,
        onEvent,
        handle,
        closed: false,
      };

      if (watchOptions !== undefined) {
        entry.options = watchOptions;
      }

      managedWatches.add(entry);

      return {
        ready: entry.handle.ready ?? Promise.resolve(),
        async close() {
          if (entry.closed) return;
          entry.closed = true;
          managedWatches.delete(entry);
          await entry.handle.close();
        },
      };
    },

    async dispose() {
      for (const entry of managedWatches) {
        entry.closed = true;
        await entry.handle.close();
      }

      managedWatches.clear();
      await nativeClient.dispose();
    },
  };
}

export function createNativeOrFallbackTreeScanner(
  options?: ResolveLocalMirrorFsBinaryOptions,
): DisposableTreeScanner {
  const fallback = createFsTreeScanner();
  const resolution = resolveLocalMirrorFsBinary(options);

  if (!resolution.ok) {
    return {
      scanTree: (rootPath, scanOptions) => fallback.scanTree(rootPath, scanOptions),
      dispose: async () => undefined,
    };
  }

  let nativeClient: LocalMirrorNativeHelperClient | null = createLocalMirrorNativeHelperClient({
    binaryPath: resolution.path,
    autoShutdownWhenIdle: true,
  });

  return {
    async scanTree(rootPath, scanOptions) {
      if (nativeClient) {
        try {
          return await nativeClient.scanTree(rootPath, scanOptions);
        } catch {
          const failed = nativeClient;
          nativeClient = null;
          void failed.dispose();
        }
      }

      return fallback.scanTree(rootPath, scanOptions);
    },

    async dispose() {
      const current = nativeClient;
      nativeClient = null;

      if (current) {
        await current.dispose();
      }
    },
  };
}
