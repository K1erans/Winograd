// @effect-diagnostics globalTimers:off globalDate:off -- Pure injectable-clock pre-warm scheduler & bandwidth pacer shared across web and desktop.
import {
  LOCAL_MIRROR_SAFETY_VALVE_MAX_BYTES,
  LOCAL_MIRROR_SAFETY_VALVE_MAX_FILES,
  type DesktopLocalMirrorPrewarmResult,
} from "@t3tools/contracts";

export const LOCAL_MIRROR_PREWARM_DWELL_MS = 3_000;
export const LOCAL_MIRROR_PREWARM_MAX_BYTES_PER_SEC = 10 * 1024 * 1024;
export const LOCAL_MIRROR_PREWARM_MAX_CONCURRENCY = 1;
const LOCAL_MIRROR_PREWARM_DEFAULT_BURST_BYTES = 512 * 1024;
const LOCAL_MIRROR_PREWARM_DEFAULT_CHUNK_BYTES = 256 * 1024;

export type PrewarmTimerHandle = ReturnType<typeof setTimeout> | number;

export interface PrewarmClock {
  readonly now: () => number;
  readonly setTimeout: (fn: () => void, delayMs: number) => PrewarmTimerHandle;
  readonly clearTimeout: (handle: PrewarmTimerHandle) => void;
}

export const defaultPrewarmClock: PrewarmClock = {
  now: () => Date.now(),
  setTimeout: (fn, delayMs) => setTimeout(fn, delayMs),
  clearTimeout: (handle) => clearTimeout(handle),
};

export interface MeteredConnectionSnapshot {
  readonly saveData?: boolean;
  readonly effectiveType?: string;
  readonly type?: string;
}

export function isMeteredConnection(connection?: MeteredConnectionSnapshot | null): boolean {
  if (connection === null || connection === undefined) {
    return false;
  }

  return connection.saveData === true || connection.type === "cellular";
}

export function canRunLocalMirrorPrewarm(input: {
  readonly prewarmEnabled: boolean;
  readonly connection?: MeteredConnectionSnapshot | null;
}): boolean {
  return input.prewarmEnabled && !isMeteredConnection(input.connection);
}

export function shouldAbortPrewarmForSafetyValve(safetyValve: {
  readonly exceeded?: boolean;
  readonly totalFiles: number;
  readonly totalBytes: number;
}): boolean {
  return (
    safetyValve.exceeded === true ||
    safetyValve.totalFiles > LOCAL_MIRROR_SAFETY_VALVE_MAX_FILES ||
    safetyValve.totalBytes > LOCAL_MIRROR_SAFETY_VALVE_MAX_BYTES
  );
}

function createAbortError(): Error {
  const error = new Error("Pre-warm operation was aborted.");
  error.name = "AbortError";

  return error;
}

export interface TokenBucketPacerOptions {
  readonly maxBytesPerSec?: number;
  readonly burstBytes?: number;
  readonly clock?: PrewarmClock;
}

export interface TokenBucketPacer {
  readonly maxBytesPerSec: number;
  readonly burstBytes: number;
  readonly consume: (bytes: number, signal?: AbortSignal) => Promise<void>;
}

function sleepWithAbort(clock: PrewarmClock, delayMs: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError());
  }

  if (delayMs <= 0) {
    return Promise.resolve();
  }

  return new Promise<void>((resolve, reject) => {
    let settled = false;

    const onAbort = () => {
      if (settled) return;
      settled = true;
      clock.clearTimeout(timer);
      reject(createAbortError());
    };

    const timer = clock.setTimeout(() => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);

    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function createTokenBucketPacer(options?: TokenBucketPacerOptions): TokenBucketPacer {
  const maxBytesPerSec = Math.max(
    1,
    Math.floor(options?.maxBytesPerSec ?? LOCAL_MIRROR_PREWARM_MAX_BYTES_PER_SEC),
  );

  const burstBytes = Math.max(
    1,
    Math.min(
      maxBytesPerSec,
      Math.floor(options?.burstBytes ?? LOCAL_MIRROR_PREWARM_DEFAULT_BURST_BYTES),
    ),
  );

  const clock = options?.clock ?? defaultPrewarmClock;

  let tokens = burstBytes;
  let lastRefillMs = clock.now();
  let queueTail: Promise<void> = Promise.resolve();

  const refill = () => {
    const now = clock.now();
    const elapsedMs = Math.max(0, now - lastRefillMs);

    if (elapsedMs > 0) {
      tokens = Math.min(burstBytes, tokens + (elapsedMs / 1000) * maxBytesPerSec);
      lastRefillMs = now;
    }
  };

  const consumeSequential = async (bytes: number, signal?: AbortSignal): Promise<void> => {
    if (signal?.aborted) {
      throw createAbortError();
    }

    let remaining = Math.max(0, bytes);

    while (remaining > 0) {
      if (signal?.aborted) {
        throw createAbortError();
      }

      refill();

      if (tokens >= remaining) {
        tokens -= remaining;

        return;
      }

      if (tokens >= 1) {
        const take = Math.min(remaining, Math.floor(tokens));
        tokens -= take;
        remaining -= take;

        if (remaining <= 0) {
          return;
        }
      }

      const targetChunk = Math.min(remaining, burstBytes);
      const deficit = Math.max(0, targetChunk - tokens);
      const waitMs = Math.max(1, Math.ceil((deficit / maxBytesPerSec) * 1000));
      await sleepWithAbort(clock, waitMs, signal);
    }
  };

  const consume = (bytes: number, signal?: AbortSignal): Promise<void> => {
    if (signal?.aborted) {
      return Promise.reject(createAbortError());
    }

    if (bytes <= 0) {
      return Promise.resolve();
    }

    const task = queueTail.then(() => consumeSequential(bytes, signal));
    // Keep the serialization chain alive even if an individual caller aborts.
    queueTail = task.catch(() => undefined);

    return task;
  };

  return {
    maxBytesPerSec,
    burstBytes,
    consume,
  };
}

export interface PaceStreamOptions {
  readonly signal?: AbortSignal;
  readonly maxChunkBytes?: number;
}

function paceReadableStream(
  source: ReadableStream<Uint8Array>,
  pacer: TokenBucketPacer,
  options?: PaceStreamOptions,
): ReadableStream<Uint8Array> {
  const signal = options?.signal;

  const maxChunkBytes = Math.max(
    1,
    Math.floor(options?.maxChunkBytes ?? LOCAL_MIRROR_PREWARM_DEFAULT_CHUNK_BYTES),
  );

  const reader = source.getReader();

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        if (signal?.aborted) {
          await reader.cancel().catch(() => undefined);
          controller.error(createAbortError());

          return;
        }

        const { done, value } = await reader.read();

        if (done) {
          controller.close();

          return;
        }

        if (value === undefined || value.byteLength === 0) {
          return;
        }

        for (let offset = 0; offset < value.byteLength; offset += maxChunkBytes) {
          const end = Math.min(value.byteLength, offset + maxChunkBytes);

          const slice =
            offset === 0 && end === value.byteLength ? value : value.subarray(offset, end);

          await pacer.consume(slice.byteLength, signal);

          if (signal?.aborted) {
            await reader.cancel().catch(() => undefined);
            controller.error(createAbortError());

            return;
          }

          controller.enqueue(slice);
        }
      } catch (error) {
        await reader.cancel().catch(() => undefined);
        controller.error(error);
      }
    },
    async cancel(reason) {
      await reader.cancel(reason).catch(() => undefined);
    },
  });
}

export function paceFetchResponse(
  response: Response,
  pacer: TokenBucketPacer,
  options?: PaceStreamOptions,
): Response {
  if (response.body === null) {
    return response;
  }

  const pacedBody = paceReadableStream(response.body, pacer, options);

  return new Response(pacedBody, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

export type PrewarmTaskKind = "project" | "worktree";

export interface PrewarmScheduleInput {
  readonly key: string;
  readonly environmentId: string;
  readonly projectId: string;
  readonly workspaceRoot: string;
  readonly dwellMs?: number;
  readonly run: (signal: AbortSignal) => Promise<DesktopLocalMirrorPrewarmResult>;
}

export interface PrewarmCancelFilter {
  readonly environmentId?: string;
  readonly projectId?: string;
  readonly workspaceRoot?: string;
  readonly kind?: PrewarmTaskKind | "all";
}

export interface LocalMirrorPrewarmSchedulerOptions {
  readonly clock?: PrewarmClock;
  readonly dwellMs?: number;
  readonly initialEnabled?: boolean;
}

interface PrewarmTaskMeta {
  readonly kind: PrewarmTaskKind;
  readonly key: string;
  readonly environmentId: string;
  readonly projectId: string;
  readonly workspaceRoot: string;
}

interface PendingDwell extends PrewarmTaskMeta {
  timerHandle: PrewarmTimerHandle | null;
  readonly promise: Promise<DesktopLocalMirrorPrewarmResult>;
  readonly resolve: (result: DesktopLocalMirrorPrewarmResult) => void;
  cancelled: boolean;
}

interface QueuedTask extends PrewarmTaskMeta {
  readonly run: (signal: AbortSignal) => Promise<DesktopLocalMirrorPrewarmResult>;
  readonly promise: Promise<DesktopLocalMirrorPrewarmResult>;
  readonly resolve: (result: DesktopLocalMirrorPrewarmResult) => void;
}

interface ActiveTask extends PrewarmTaskMeta {
  readonly abortController: AbortController;
  readonly promise: Promise<DesktopLocalMirrorPrewarmResult>;
}

function matchesFilter(meta: PrewarmTaskMeta, filter?: PrewarmCancelFilter): boolean {
  if (filter === undefined) return true;

  if (filter.kind !== undefined && filter.kind !== "all" && meta.kind !== filter.kind) {
    return false;
  }

  if (filter.environmentId !== undefined && meta.environmentId !== filter.environmentId) {
    return false;
  }

  if (filter.projectId !== undefined && meta.projectId !== filter.projectId) {
    return false;
  }

  if (filter.workspaceRoot !== undefined && meta.workspaceRoot !== filter.workspaceRoot) {
    return false;
  }

  return true;
}

export function createLocalMirrorPrewarmScheduler(options?: LocalMirrorPrewarmSchedulerOptions) {
  const clock = options?.clock ?? defaultPrewarmClock;
  const defaultDwellMs = Math.max(0, options?.dwellMs ?? LOCAL_MIRROR_PREWARM_DWELL_MS);
  let enabled = options?.initialEnabled ?? true;

  let pendingDwell: PendingDwell | null = null;
  let activeTask: ActiveTask | null = null;
  const queuedTasks: QueuedTask[] = [];

  const pumpQueue = () => {
    if (!enabled || activeTask !== null) {
      return;
    }

    const next = queuedTasks.shift();

    if (next === undefined) {
      return;
    }

    const abortController = new AbortController();

    const active: ActiveTask = {
      kind: next.kind,
      key: next.key,
      environmentId: next.environmentId,
      projectId: next.projectId,
      workspaceRoot: next.workspaceRoot,
      abortController,
      promise: next.promise,
    };

    activeTask = active;

    void (async () => {
      let result: DesktopLocalMirrorPrewarmResult;

      try {
        result = await next.run(abortController.signal);
      } catch (error) {
        if (
          abortController.signal.aborted ||
          (error instanceof Error && error.name === "AbortError")
        ) {
          result = { status: "cancelled" };
        } else {
          result = {
            status: "failed",
            reason: error instanceof Error ? error.message : "Pre-warm failed.",
          };
        }
      }

      if (abortController.signal.aborted && result.status !== "cancelled") {
        result = { status: "cancelled" };
      }

      if (activeTask === active) {
        activeTask = null;
      }

      next.resolve(result);
      pumpQueue();
    })();
  };

  const enqueueTask = (
    kind: PrewarmTaskKind,
    input: PrewarmScheduleInput,
    existingResolve?: (result: DesktopLocalMirrorPrewarmResult) => void,
    existingPromise?: Promise<DesktopLocalMirrorPrewarmResult>,
  ): Promise<DesktopLocalMirrorPrewarmResult> => {
    if (!enabled) {
      const disabledResult: DesktopLocalMirrorPrewarmResult = { status: "skipped-disabled" };
      existingResolve?.(disabledResult);

      return existingPromise ?? Promise.resolve(disabledResult);
    }

    if (activeTask !== null && activeTask.key === input.key) {
      if (existingResolve !== undefined) {
        void activeTask.promise.then(existingResolve);

        return existingPromise ?? activeTask.promise;
      }

      return activeTask.promise;
    }

    const alreadyQueued = queuedTasks.find((task) => task.key === input.key);

    if (alreadyQueued !== undefined) {
      if (existingResolve !== undefined) {
        void alreadyQueued.promise.then(existingResolve);

        return existingPromise ?? alreadyQueued.promise;
      }

      return alreadyQueued.promise;
    }

    let resolve!: (result: DesktopLocalMirrorPrewarmResult) => void;
    let promise: Promise<DesktopLocalMirrorPrewarmResult>;

    if (existingResolve !== undefined && existingPromise !== undefined) {
      resolve = existingResolve;
      promise = existingPromise;
    } else {
      promise = new Promise<DesktopLocalMirrorPrewarmResult>((res) => {
        resolve = res;
      });
    }

    queuedTasks.push({
      kind,
      key: input.key,
      environmentId: input.environmentId,
      projectId: input.projectId,
      workspaceRoot: input.workspaceRoot,
      run: input.run,
      promise,
      resolve,
    });

    pumpQueue();

    return promise;
  };

  const scheduleProjectPrewarm = (
    input: PrewarmScheduleInput,
  ): Promise<DesktopLocalMirrorPrewarmResult> => {
    if (!enabled) {
      return Promise.resolve({ status: "skipped-disabled" });
    }

    if (activeTask !== null && activeTask.key === input.key) {
      return activeTask.promise;
    }

    const alreadyQueued = queuedTasks.find((task) => task.key === input.key);

    if (alreadyQueued !== undefined) {
      return alreadyQueued.promise;
    }

    if (pendingDwell !== null && pendingDwell.key === input.key) {
      return pendingDwell.promise;
    }

    if (pendingDwell !== null) {
      const previous = pendingDwell;
      pendingDwell = null;
      previous.cancelled = true;

      if (previous.timerHandle !== null) {
        clock.clearTimeout(previous.timerHandle);
      }

      previous.resolve({ status: "cancelled" });
    }

    const dwellMs = Math.max(0, input.dwellMs ?? defaultDwellMs);

    if (dwellMs === 0) {
      return enqueueTask("project", input);
    }

    let resolve!: (result: DesktopLocalMirrorPrewarmResult) => void;

    const promise = new Promise<DesktopLocalMirrorPrewarmResult>((res) => {
      resolve = res;
    });

    const dwell: PendingDwell = {
      kind: "project",
      key: input.key,
      environmentId: input.environmentId,
      projectId: input.projectId,
      workspaceRoot: input.workspaceRoot,
      timerHandle: null,
      promise,
      resolve,
      cancelled: false,
    };

    dwell.timerHandle = clock.setTimeout(() => {
      if (dwell.cancelled) return;

      if (pendingDwell === dwell) {
        pendingDwell = null;
      }

      void enqueueTask("project", input, resolve, promise);
    }, dwellMs);

    pendingDwell = dwell;

    return promise;
  };

  const scheduleWorktreePrewarm = (
    input: PrewarmScheduleInput,
  ): Promise<DesktopLocalMirrorPrewarmResult> => enqueueTask("worktree", input);

  const cancel = (filter?: PrewarmCancelFilter): void => {
    if (pendingDwell !== null && matchesFilter(pendingDwell, filter)) {
      const target = pendingDwell;
      pendingDwell = null;
      target.cancelled = true;

      if (target.timerHandle !== null) {
        clock.clearTimeout(target.timerHandle);
      }

      target.resolve({ status: "cancelled" });
    }

    for (let index = queuedTasks.length - 1; index >= 0; index -= 1) {
      const queued = queuedTasks[index]!;

      if (matchesFilter(queued, filter)) {
        queuedTasks.splice(index, 1);
        queued.resolve({ status: "cancelled" });
      }
    }

    if (activeTask !== null && matchesFilter(activeTask, filter)) {
      activeTask.abortController.abort();
    }
  };

  const setEnabled = (nextEnabled: boolean): void => {
    enabled = nextEnabled;

    if (!enabled) {
      cancel({ kind: "all" });
    }
  };

  const isEnabled = (): boolean => enabled;

  const hasActiveTask = (): boolean => activeTask !== null;

  const dispose = (): void => {
    setEnabled(false);
  };

  return {
    scheduleProjectPrewarm,
    scheduleWorktreePrewarm,
    cancel,
    setEnabled,
    isEnabled,
    hasActiveTask,
    dispose,
  };
}
