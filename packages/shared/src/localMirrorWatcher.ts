// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers, effecttsgo/global-date -- Pure-TS fs.watch / tree scanner fallback and idle safety scheduler behind the WorkspaceWatcher seam.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as Predicate from "effect/Predicate";
import * as HostProcess from "./HostProcess.ts";
import { LOCAL_MIRROR_EXCLUDED_DIRS } from "./localMirrorFilter.ts";
import { errnoCode, isIgnoredLocalMirrorFileName } from "./localMirrorPath.ts";

export type WorkspaceWatchEvent =
  | { readonly kind: "change"; readonly fileName: string }
  | {
      readonly kind: "overflow";
      readonly reason: "watcher_overflow" | "watcher_error";
      readonly message?: string;
    };

export interface WorkspaceWatchHandle {
  readonly ready?: Promise<void>;
  readonly close: () => Promise<void> | void;
}

export interface WorkspaceWatcher {
  readonly watchDirectory: (
    directoryPath: string,
    onEvent: (event: WorkspaceWatchEvent) => void,
    options?: {
      readonly recursive?: boolean;
      readonly settleMs?: number;
      readonly ignoreDirs?: readonly string[];
      readonly pollIntervalMs?: number;
    },
  ) => WorkspaceWatchHandle;
}

export interface TreeScanStatCacheEntry {
  readonly sizeBytes: number;
  readonly mtimeMs: number;
  readonly ino: number;
  readonly sha256: string;
}

export interface TreeScanOptions {
  readonly statCache?: ReadonlyMap<string, TreeScanStatCacheEntry>;
  readonly maxFileBytes?: number;
  readonly ignoreDirs?: readonly string[];
  readonly computeSha256?: boolean;
}

export interface TreeScanResult {
  readonly entries: ReadonlyArray<{
    readonly relativePath: string;
    readonly kind: "file" | "symlink";
    readonly sizeBytes: number;
    readonly mtimeMs: number;
    readonly ino: number;
    readonly executable: boolean;
    readonly sha256?: string;
    readonly symlinkTarget?: string;
    readonly symlinkTargetKind?: "file" | "dir" | "dangling";
  }>;
  readonly skippedLarge: ReadonlyArray<{
    readonly relativePath: string;
    readonly sizeBytes: number;
    readonly reason: "exceeds_max_file_bytes";
  }>;
  readonly cacheHits: number;
  readonly hashedFiles: number;
  readonly durationMs: number;
}

export interface TreeScanner {
  readonly scanTree: (rootPath: string, options?: TreeScanOptions) => Promise<TreeScanResult>;
}

type ReconcileReason = "idle" | "overflow" | "sleep_wake" | "manual";

export interface WorkspaceSafetyScanSchedulerOptions<TimerHandle = ReturnType<typeof setTimeout>> {
  readonly initialFileCount?: number;
  readonly onReconcile: (reason: ReconcileReason) => Promise<void> | void;
  readonly scheduleTimer?: (callback: () => void, delayMs: number) => TimerHandle;
  readonly clearScheduledTimer?: (handle: TimerHandle) => void;
}

export interface WorkspaceSafetyScanScheduler {
  readonly markActivity: () => void;
  readonly updateFileCount: (fileCount: number) => void;
  readonly triggerReconcile: (reason: ReconcileReason) => Promise<void>;
  readonly dispose: () => void;
}

export const resolveIdleSafetyScanIntervalMs = (n: number): number =>
  n > 50_000 ? 120_000 : n > 15_000 ? 60_000 : 30_000;

export function createWorkspaceSafetyScanScheduler<TimerHandle = ReturnType<typeof setTimeout>>(
  options: WorkspaceSafetyScanSchedulerOptions<TimerHandle>,
): WorkspaceSafetyScanScheduler {
  const schedule =
    options.scheduleTimer ??
    ((cb: () => void, ms: number) => {
      const h = setTimeout(cb, ms);
      h.unref?.();

      // SAFETY: Default handle is ReturnType<typeof setTimeout> when custom hooks are omitted.
      return h as TimerHandle;
    });

  // SAFETY: Matches default schedule handle type when custom hooks are omitted.
  const clear =
    options.clearScheduledTimer ??
    ((h: TimerHandle) => clearTimeout(h as ReturnType<typeof setTimeout>));

  let disposed = false;
  let intervalMs = resolveIdleSafetyScanIntervalMs(Math.max(0, options.initialFileCount ?? 0));
  let timer: TimerHandle | undefined;
  let inFlight: Promise<void> | null = null;
  let queued: ReconcileReason | null = null;

  const stop = () => {
    if (timer !== undefined) {
      clear(timer);
      timer = undefined;
    }
  };

  const arm = () => {
    stop();

    if (!disposed)
      timer = schedule(() => ((timer = undefined), !disposed && void run("idle")), intervalMs);
  };

  const run = async (reason: ReconcileReason): Promise<void> => {
    if (disposed) return;

    if (inFlight !== null) {
      if (queued === null || queued === "idle") queued = reason;

      return inFlight;
    }

    stop();
    inFlight = (async () => {
      for (let cur: ReconcileReason | null = reason; cur !== null;) {
        try {
          await options.onReconcile(cur);
        } finally {
          [cur, queued] = [disposed ? null : queued, null];
        }
      }

      inFlight = null;

      if (!disposed) arm();
    })();

    return inFlight;
  };

  arm();

  return {
    markActivity: () => !disposed && inFlight === null && arm(),
    updateFileCount: (n) => {
      const next = resolveIdleSafetyScanIntervalMs(Math.max(0, n));

      if (next !== intervalMs) {
        intervalMs = next;

        if (!disposed && inFlight === null) arm();
      }
    },
    triggerReconcile: run,
    dispose: () => (([disposed, queued] = [true, null]), stop()),
  };
}

export const createFsWorkspaceWatcher = (): WorkspaceWatcher => ({
  watchDirectory(directoryPath, onEvent, options) {
    let closed = false;
    let watcher: NodeFS.FSWatcher | null = null;

    try {
      watcher = NodeFS.watch(
        directoryPath,
        { persistent: false, recursive: options?.recursive ?? false },
        (_t, raw) => {
          if (closed) return;

          if (raw == null)
            return onEvent({
              kind: "overflow",
              reason: "watcher_overflow",
              message: "OS watcher omitted filename",
            });
          const s = Predicate.isString(raw) ? raw : Buffer.from(raw).toString("utf8");
          onEvent({ kind: "change", fileName: s.replace(/\\/g, "/") });
        },
      );
      watcher.on("error", (err) => {
        if (closed) return;
        const c = errnoCode(err);
        onEvent({
          kind: "overflow",
          reason: c === "ENOSPC" || c === "EMFILE" ? "watcher_overflow" : "watcher_error",
          message: err.message,
        });
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      queueMicrotask(
        () => !closed && onEvent({ kind: "overflow", reason: "watcher_error", message }),
      );
    }

    return {
      close: () => {
        closed = true;
        watcher?.close();
        watcher = null;
      },
    };
  },
});

export const createFsTreeScanner = (): TreeScanner => ({
  async scanTree(rootPath, options) {
    const t0 = Date.now();
    const maxBytes = options?.maxFileBytes ?? 10 * 1024 * 1024;
    const computeSha = options?.computeSha256 ?? true;
    const extra = new Set(options?.ignoreDirs ?? []);
    const isUnix = HostProcess.Platform.defaultValue() !== "win32";
    const entries: Array<TreeScanResult["entries"][number]> = [];
    const skippedLarge: Array<TreeScanResult["skippedLarge"][number]> = [];
    let cacheHits = 0;
    let hashedFiles = 0;
    const stack: Array<readonly [string, string]> = [[rootPath, ""]];

    while (stack.length > 0) {
      const [absDir, pfx] = stack.pop()!;
      const dirents = await NodeFSP.readdir(absDir, { withFileTypes: true }).catch(() => null);

      if (!dirents) continue;

      for (const d of dirents) {
        const { name } = d;

        if (!name || isIgnoredLocalMirrorFileName(name)) continue;
        const relativePath = pfx ? `${pfx}/${name}` : name;
        const absPath = NodePath.join(absDir, name);

        if (d.isDirectory()) {
          if (
            !LOCAL_MIRROR_EXCLUDED_DIRS.has(name) &&
            !extra.has(name) &&
            !(pfx === ".yarn" && name === "cache")
          )
            stack.push([absPath, relativePath]);
          continue;
        }

        const stat = await NodeFSP.lstat(absPath).catch(() => null);

        if (!stat) continue;
        const mtimeMs = Math.trunc(stat.mtimeMs);
        const ino = isUnix ? Math.trunc(stat.ino) : 0;
        const meta = { relativePath, sizeBytes: stat.size, mtimeMs, ino };

        if (stat.isSymbolicLink()) {
          const tgt = await NodeFSP.readlink(absPath).catch(() => null);

          if (tgt === null) continue;

          entries.push({
            ...meta,
            kind: "symlink",
            executable: false,
            symlinkTarget: tgt.replace(/\\/g, "/"),
            symlinkTargetKind: await NodeFSP.stat(absPath).then(
              (s) => (s.isDirectory() ? ("dir" as const) : ("file" as const)),
              () => "dangling" as const,
            ),
          });
          continue;
        }

        if (!stat.isFile()) continue;

        if (maxBytes > 0 && stat.size > maxBytes) {
          skippedLarge.push({
            relativePath,
            sizeBytes: stat.size,
            reason: "exceeds_max_file_bytes",
          });
          continue;
        }

        let sha256: string | undefined;

        if (computeSha) {
          const c = options?.statCache?.get(relativePath);

          if (
            c &&
            c.sizeBytes === stat.size &&
            c.mtimeMs === mtimeMs &&
            (!isUnix || (c.ino !== 0 && c.ino === ino))
          ) {
            sha256 = c.sha256;
            cacheHits += 1;
          } else {
            const digest = await NodeFSP.readFile(absPath).then(
              (b) => NodeCrypto.createHash("sha256").update(b).digest("hex"),
              () => null,
            );

            if (digest === null) continue;
            sha256 = digest;
            hashedFiles += 1;
          }
        }

        entries.push({
          ...meta,
          kind: "file",
          executable: isUnix ? (stat.mode & 0o111) !== 0 : false,
          ...(sha256 !== undefined && { sha256 }),
        });
      }
    }

    const cmp = (a: { readonly relativePath: string }, b: { readonly relativePath: string }) =>
      a.relativePath.localeCompare(b.relativePath);

    entries.sort(cmp);
    skippedLarge.sort(cmp);

    return {
      entries,
      skippedLarge,
      cacheHits,
      hashedFiles,
      durationMs: Math.max(0, Date.now() - t0),
    };
  },
});
