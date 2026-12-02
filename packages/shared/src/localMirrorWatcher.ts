// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off -- Pure-TS fs.watch / tree scanner fallback and idle safety scheduler behind the WorkspaceWatcher seam.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as Predicate from "effect/Predicate";
import type * as Types from "effect/Types";
import * as HostProcess from "./HostProcess.ts";
import { isIgnoredLocalMirrorFileName } from "./localMirrorPath.ts";

const DEFAULT_TREE_SCAN_MAX_FILE_BYTES = 10 * 1024 * 1024;
const IDLE_SAFETY_SCAN_DEFAULT_MS = 30_000;
const IDLE_SAFETY_SCAN_MEDIUM_MS = 60_000;
const IDLE_SAFETY_SCAN_LARGE_MS = 120_000;
const IDLE_SAFETY_SCAN_MEDIUM_FILE_THRESHOLD = 15_000;
const IDLE_SAFETY_SCAN_LARGE_FILE_THRESHOLD = 50_000;

const DEFAULT_IGNORED_DIR_SET = new Set([
  "node_modules",
  "target",
  ".venv",
  "venv",
  "__pycache__",
  "dist",
  "build",
  ".next",
  ".nuxt",
  ".turbo",
  ".cache",
  ".gradle",
  "Pods",
  "DerivedData",
  "coverage",
  ".terraform",
  ".vite",
  ".parcel-cache",
  ".pnpm-store",
]);

export type WorkspaceWatchEvent =
  | {
      readonly kind: "change";
      readonly fileName: string;
    }
  | {
      readonly kind: "overflow";
      readonly reason: "watcher_overflow" | "watcher_error";
      readonly message?: string;
    };

export interface WorkspaceWatchOptions {
  readonly recursive?: boolean;
  readonly settleMs?: number;
  readonly ignoreDirs?: readonly string[];
  readonly pollIntervalMs?: number;
}

export interface WorkspaceWatchHandle {
  readonly ready?: Promise<void>;
  readonly close: () => Promise<void> | void;
}

/**
 * Seam for directory watching shared by server `WorkspaceWatchService` and Desktop sync engine.
 * Ships with a pure-TS `fs.watch` fallback and the native Rust helper behind this exact interface.
 */
export interface WorkspaceWatcher {
  readonly watchDirectory: (
    directoryPath: string,
    onEvent: (event: WorkspaceWatchEvent) => void,
    options?: WorkspaceWatchOptions,
  ) => WorkspaceWatchHandle;
}

export interface TreeScanStatCacheEntry {
  readonly sizeBytes: number;
  readonly mtimeMs: number;
  readonly ino: number;
  readonly sha256: string;
}

export interface TreeScanEntry {
  readonly relativePath: string;
  readonly kind: "file" | "symlink";
  readonly sizeBytes: number;
  readonly mtimeMs: number;
  readonly ino: number;
  readonly executable: boolean;
  readonly sha256?: string;
  readonly symlinkTarget?: string;
  readonly symlinkTargetKind?: "file" | "dir" | "dangling";
}

export interface TreeScanSkippedEntry {
  readonly relativePath: string;
  readonly sizeBytes: number;
  readonly reason: "exceeds_max_file_bytes";
}

export interface TreeScanOptions {
  readonly statCache?: ReadonlyMap<string, TreeScanStatCacheEntry>;
  readonly maxFileBytes?: number;
  readonly ignoreDirs?: readonly string[];
  readonly computeSha256?: boolean;
}

export interface TreeScanResult {
  readonly entries: readonly TreeScanEntry[];
  readonly skippedLarge: readonly TreeScanSkippedEntry[];
  readonly cacheHits: number;
  readonly hashedFiles: number;
  readonly durationMs: number;
}

/**
 * Seam for warm stat-cache workspace scanning shared by server and Desktop sync engines.
 */
export interface TreeScanner {
  readonly scanTree: (rootPath: string, options?: TreeScanOptions) => Promise<TreeScanResult>;
}

export type WorkspaceReconcileReason = "idle" | "overflow" | "sleep_wake" | "manual";

export interface WorkspaceSafetyScanSchedulerOptions<TimerHandle = ReturnType<typeof setTimeout>> {
  readonly initialFileCount?: number;
  readonly onReconcile: (reason: WorkspaceReconcileReason) => Promise<void> | void;
  readonly scheduleTimer?: (callback: () => void, delayMs: number) => TimerHandle;
  readonly clearScheduledTimer?: (handle: TimerHandle) => void;
}

export interface WorkspaceSafetyScanScheduler {
  readonly markActivity: () => void;
  readonly updateFileCount: (fileCount: number) => void;
  readonly triggerReconcile: (reason: WorkspaceReconcileReason) => Promise<void>;
  readonly dispose: () => void;
}

export function resolveIdleSafetyScanIntervalMs(fileCount: number): number {
  if (fileCount > IDLE_SAFETY_SCAN_LARGE_FILE_THRESHOLD) {
    return IDLE_SAFETY_SCAN_LARGE_MS;
  }

  if (fileCount > IDLE_SAFETY_SCAN_MEDIUM_FILE_THRESHOLD) {
    return IDLE_SAFETY_SCAN_MEDIUM_MS;
  }

  return IDLE_SAFETY_SCAN_DEFAULT_MS;
}

export function createWorkspaceSafetyScanScheduler<TimerHandle = ReturnType<typeof setTimeout>>(
  options: WorkspaceSafetyScanSchedulerOptions<TimerHandle>,
): WorkspaceSafetyScanScheduler {
  const scheduleTimer =
    options.scheduleTimer ??
    ((callback: () => void, delayMs: number) => {
      const handle = setTimeout(callback, delayMs);
      handle.unref?.();

      // SAFETY: Default timer handle matches ReturnType<typeof setTimeout> when custom hooks are omitted.
      return handle as TimerHandle;
    });

  const clearScheduledTimer =
    options.clearScheduledTimer ??
    ((handle: TimerHandle) => {
      // SAFETY: Matches default scheduleTimer handle type when custom hooks are omitted.
      clearTimeout(handle as ReturnType<typeof setTimeout>);
    });

  let disposed = false;
  let fileCount = Math.max(0, options.initialFileCount ?? 0);
  let intervalMs = resolveIdleSafetyScanIntervalMs(fileCount);
  let timer: TimerHandle | undefined;
  let inFlight: Promise<void> | null = null;
  let queuedReason: WorkspaceReconcileReason | null = null;

  const clearTimer = () => {
    if (timer !== undefined) {
      clearScheduledTimer(timer);
      timer = undefined;
    }
  };

  const armIdleTimer = () => {
    clearTimer();

    if (disposed) return;

    timer = scheduleTimer(() => {
      timer = undefined;

      if (disposed) return;
      void runReconcile("idle");
    }, intervalMs);
  };

  const runReconcile = async (reason: WorkspaceReconcileReason): Promise<void> => {
    if (disposed) return;

    if (inFlight !== null) {
      // Prioritize urgent overflow / sleep-wake reasons over an idle follow-up.
      if (queuedReason === null || queuedReason === "idle") {
        queuedReason = reason;
      }

      await inFlight;

      return;
    }

    clearTimer();

    const run = (async () => {
      let currentReason: WorkspaceReconcileReason | null = reason;

      while (currentReason !== null) {
        try {
          await options.onReconcile(currentReason);
        } finally {
          currentReason = disposed ? null : queuedReason;
          queuedReason = null;
        }
      }

      inFlight = null;

      if (!disposed) {
        armIdleTimer();
      }
    })();

    inFlight = run;
    await run;
  };

  armIdleTimer();

  return {
    markActivity() {
      if (disposed || inFlight !== null) return;
      armIdleTimer();
    },
    updateFileCount(nextFileCount: number) {
      fileCount = Math.max(0, nextFileCount);
      const nextInterval = resolveIdleSafetyScanIntervalMs(fileCount);

      if (nextInterval !== intervalMs) {
        intervalMs = nextInterval;

        if (!disposed && inFlight === null) {
          armIdleTimer();
        }
      }
    },
    triggerReconcile(reason: WorkspaceReconcileReason) {
      return runReconcile(reason);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      queuedReason = null;
      clearTimer();
    },
  };
}

function readErrnoCode(error: Error): string | undefined {
  return "code" in error && Predicate.isString(error.code) ? error.code : undefined;
}

export function createFsWorkspaceWatcher(): WorkspaceWatcher {
  return {
    watchDirectory(directoryPath, onEvent, options) {
      let closed = false;
      let watcher: NodeFS.FSWatcher | null = null;

      try {
        watcher = NodeFS.watch(
          directoryPath,
          { persistent: false, recursive: options?.recursive ?? false },
          (_eventType, rawName) => {
            if (closed) return;

            if (rawName === null || rawName === undefined) {
              onEvent({
                kind: "overflow",
                reason: "watcher_overflow",
                message: "OS watcher omitted filename",
              });

              return;
            }

            const fileName = (
              Predicate.isString(rawName) ? rawName : Buffer.from(rawName).toString("utf8")
            ).replace(/\\/g, "/");

            onEvent({ kind: "change", fileName });
          },
        );

        watcher.on("error", (error) => {
          if (closed) return;

          const code = readErrnoCode(error);

          onEvent({
            kind: "overflow",
            reason: code === "ENOSPC" || code === "EMFILE" ? "watcher_overflow" : "watcher_error",
            message: error.message,
          });
        });
      } catch (error) {
        queueMicrotask(() => {
          if (closed) return;

          onEvent({
            kind: "overflow",
            reason: "watcher_error",
            message: error instanceof Error ? error.message : String(error),
          });
        });
      }

      return {
        close() {
          if (closed) return;
          closed = true;
          watcher?.close();
          watcher = null;
        },
      };
    },
  };
}

function isIgnoredScanDirectory(
  name: string,
  relPrefix: string,
  extraIgnored: ReadonlySet<string>,
): boolean {
  if (isIgnoredLocalMirrorFileName(name)) return true;

  if (DEFAULT_IGNORED_DIR_SET.has(name) || extraIgnored.has(name)) return true;

  if (relPrefix === ".yarn" && name === "cache") return true;

  return false;
}

function statCacheMatches(
  cached: TreeScanStatCacheEntry,
  sizeBytes: number,
  mtimeMs: number,
  ino: number,
  isUnix: boolean,
): boolean {
  if (cached.sizeBytes !== sizeBytes || cached.mtimeMs !== mtimeMs) {
    return false;
  }

  return isUnix ? cached.ino !== 0 && cached.ino === ino : true;
}

async function hashFileSha256(filePath: string): Promise<string> {
  const hash = NodeCrypto.createHash("sha256");
  const handle = await NodeFSP.open(filePath, "r");
  const buffer = Buffer.allocUnsafe(64 * 1024);

  try {
    let offset = 0;

    while (true) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);

      if (bytesRead === 0) break;
      hash.update(buffer.subarray(0, bytesRead));
      offset += bytesRead;
    }
  } finally {
    await handle.close();
  }

  return hash.digest("hex");
}

export function createFsTreeScanner(): TreeScanner {
  return {
    async scanTree(rootPath, options) {
      const startedAt = Date.now();
      const maxFileBytes = options?.maxFileBytes ?? DEFAULT_TREE_SCAN_MAX_FILE_BYTES;
      const computeSha256 = options?.computeSha256 ?? true;
      const statCache = options?.statCache;
      const extraIgnored = new Set(options?.ignoreDirs ?? []);
      const isUnix = HostProcess.Platform.defaultValue() !== "win32";

      const entries: TreeScanEntry[] = [];
      const skippedLarge: TreeScanSkippedEntry[] = [];
      let cacheHits = 0;
      let hashedFiles = 0;

      const stack: Array<{ readonly absDir: string; readonly relPrefix: string }> = [
        { absDir: rootPath, relPrefix: "" },
      ];

      while (stack.length > 0) {
        const current = stack.pop()!;
        let dirents: NodeFS.Dirent[];

        try {
          dirents = await NodeFSP.readdir(current.absDir, { withFileTypes: true });
        } catch {
          continue;
        }

        for (const dirent of dirents) {
          const name = dirent.name;

          if (name.length === 0) continue;

          const relPath = current.relPrefix.length === 0 ? name : `${current.relPrefix}/${name}`;
          const absPath = NodePath.join(current.absDir, name);

          if (dirent.isDirectory()) {
            if (isIgnoredScanDirectory(name, current.relPrefix, extraIgnored)) {
              continue;
            }

            stack.push({ absDir: absPath, relPrefix: relPath });
            continue;
          }

          if (isIgnoredLocalMirrorFileName(name)) continue;

          let stat: NodeFS.Stats;

          try {
            stat = await NodeFSP.lstat(absPath);
          } catch {
            continue;
          }

          const mtimeMs = Math.trunc(stat.mtimeMs);
          const ino = isUnix ? Math.trunc(stat.ino) : 0;

          if (stat.isSymbolicLink()) {
            let symlinkTarget: string;

            try {
              symlinkTarget = (await NodeFSP.readlink(absPath)).replace(/\\/g, "/");
            } catch {
              continue;
            }

            let symlinkTargetKind: "file" | "dir" | "dangling" = "dangling";

            try {
              const targetStat = await NodeFSP.stat(absPath);
              symlinkTargetKind = targetStat.isDirectory() ? "dir" : "file";
            } catch {
              symlinkTargetKind = "dangling";
            }

            entries.push({
              relativePath: relPath,
              kind: "symlink",
              sizeBytes: stat.size,
              mtimeMs,
              ino,
              executable: false,
              symlinkTarget,
              symlinkTargetKind,
            });
            continue;
          }

          if (!stat.isFile()) continue;

          if (maxFileBytes > 0 && stat.size > maxFileBytes) {
            skippedLarge.push({
              relativePath: relPath,
              sizeBytes: stat.size,
              reason: "exceeds_max_file_bytes",
            });
            continue;
          }

          let sha256: string | undefined;

          if (computeSha256) {
            const cached = statCache?.get(relPath);

            if (cached && statCacheMatches(cached, stat.size, mtimeMs, ino, isUnix)) {
              sha256 = cached.sha256;
              cacheHits += 1;
            } else {
              try {
                sha256 = await hashFileSha256(absPath);
                hashedFiles += 1;
              } catch {
                continue;
              }
            }
          }

          const entry: Types.Mutable<TreeScanEntry> = {
            relativePath: relPath,
            kind: "file",
            sizeBytes: stat.size,
            mtimeMs,
            ino,
            executable: isUnix ? (stat.mode & 0o111) !== 0 : false,
          };

          if (sha256 !== undefined) {
            entry.sha256 = sha256;
          }

          entries.push(entry);
        }
      }

      entries.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
      skippedLarge.sort((a, b) => a.relativePath.localeCompare(b.relativePath));

      return {
        entries,
        skippedLarge,
        cacheHits,
        hashedFiles,
        durationMs: Math.max(0, Date.now() - startedAt),
      };
    },
  };
}
