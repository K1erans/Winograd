// @effect-diagnostics globalTimers:off globalDate:off -- Pure injectable-clock pre-warm scheduler & bandwidth pacer shared across web and desktop.
import {
  LOCAL_MIRROR_SAFETY_VALVE_MAX_BYTES,
  LOCAL_MIRROR_SAFETY_VALVE_MAX_FILES,
  type DesktopLocalMirrorPrewarmResult,
} from "@t3tools/contracts";

export const LOCAL_MIRROR_PREWARM_DWELL_MS = 3_000;
export const LOCAL_MIRROR_PREWARM_MAX_BYTES_PER_SEC = 10 * 1024 * 1024;

export type PrewarmTimerHandle = ReturnType<typeof setTimeout> | number;

export interface PrewarmClock {
  readonly now: () => number;
  readonly setTimeout: (fn: () => void, delayMs: number) => PrewarmTimerHandle;
  readonly clearTimeout: (handle: PrewarmTimerHandle) => void;
}

export const defaultPrewarmClock: PrewarmClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h),
};

export interface MeteredConnectionSnapshot {
  readonly saveData?: boolean;
  readonly effectiveType?: string;
  readonly type?: string;
}

export const canRunLocalMirrorPrewarm = (i: {
  readonly prewarmEnabled: boolean;
  readonly connection?: MeteredConnectionSnapshot | null;
}) => i.prewarmEnabled && !(i.connection?.saveData === true || i.connection?.type === "cellular");

export const shouldAbortPrewarmForSafetyValve = (v: {
  readonly exceeded?: boolean;
  readonly totalFiles: number;
  readonly totalBytes: number;
}) =>
  v.exceeded === true ||
  v.totalFiles > LOCAL_MIRROR_SAFETY_VALVE_MAX_FILES ||
  v.totalBytes > LOCAL_MIRROR_SAFETY_VALVE_MAX_BYTES;

const abortErr = () =>
  Object.assign(new Error("Pre-warm operation was aborted."), { name: "AbortError" });

export interface TokenBucketPacer {
  readonly maxBytesPerSec: number;
  readonly burstBytes: number;
  readonly consume: (bytes: number, signal?: AbortSignal) => Promise<void>;
}

export function createTokenBucketPacer(opts?: {
  readonly maxBytesPerSec?: number | undefined;
  readonly burstBytes?: number | undefined;
  readonly clock?: PrewarmClock | undefined;
}): TokenBucketPacer {
  const maxBytesPerSec = Math.max(
    1,
    Math.floor(opts?.maxBytesPerSec ?? LOCAL_MIRROR_PREWARM_MAX_BYTES_PER_SEC),
  );

  const burstBytes = Math.max(1, Math.min(maxBytesPerSec, Math.floor(opts?.burstBytes ?? 524_288)));
  const clock = opts?.clock ?? defaultPrewarmClock;
  let [tokens, lastRefill] = [burstBytes, clock.now()];
  let tail = Promise.resolve();

  const consumeSeq = async (bytes: number, signal?: AbortSignal) => {
    for (let rem = Math.max(0, bytes); rem > 0;) {
      if (signal?.aborted) throw abortErr();
      const now = clock.now();
      const dt = Math.max(0, now - lastRefill);

      if (dt > 0) {
        tokens = Math.min(burstBytes, tokens + (dt / 1000) * maxBytesPerSec);
        lastRefill = now;
      }

      if (tokens >= rem) {
        tokens -= rem;

        return;
      }

      if (tokens >= 1) {
        const take = Math.min(rem, Math.floor(tokens));
        tokens -= take;
        rem -= take;

        if (rem <= 0) return;
      }

      const ms = Math.max(
        1,
        Math.ceil((Math.max(0, Math.min(rem, burstBytes) - tokens) / maxBytesPerSec) * 1000),
      );

      await new Promise<void>((resolve, reject) => {
        let done = false;

        const finish = (ok: boolean) => {
          if (done) return;
          done = true;

          if (ok) {
            signal?.removeEventListener("abort", onAbort);
            resolve();
          } else {
            clock.clearTimeout(timer);
            reject(abortErr());
          }
        };

        const onAbort = () => finish(false);
        const timer = clock.setTimeout(() => finish(true), ms);
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    }
  };

  return {
    maxBytesPerSec,
    burstBytes,
    consume: (bytes, signal) => {
      if (signal?.aborted) return Promise.reject(abortErr());

      if (bytes <= 0) return Promise.resolve();
      const task = tail.then(() => consumeSeq(bytes, signal));
      tail = task.catch(() => undefined);

      return task;
    },
  };
}

export function paceFetchResponse(
  response: Response,
  pacer: TokenBucketPacer,
  opts?: { readonly signal?: AbortSignal | undefined; readonly maxChunkBytes?: number | undefined },
): Response {
  if (!response.body) return response;
  const signal = opts?.signal;
  const maxChunk = Math.max(1, Math.floor(opts?.maxChunkBytes ?? 262_144));
  const reader = response.body.getReader();

  return new Response(
    new ReadableStream<Uint8Array>({
      async pull(ctrl) {
        try {
          if (signal?.aborted) throw abortErr();
          const { done, value } = await reader.read();

          if (done) return ctrl.close();

          if (!value?.byteLength) return;

          for (let off = 0; off < value.byteLength; off += maxChunk) {
            const slice = value.subarray(off, Math.min(value.byteLength, off + maxChunk));
            await pacer.consume(slice.byteLength, signal);

            if (signal?.aborted) throw abortErr();
            ctrl.enqueue(slice);
          }
        } catch (e) {
          await reader.cancel().catch(() => undefined);
          ctrl.error(e);
        }
      },
      cancel: (r) => reader.cancel(r).catch(() => undefined),
    }),
    { status: response.status, statusText: response.statusText, headers: response.headers },
  );
}

export interface PrewarmScheduleInput {
  readonly key: string;
  readonly environmentId: string;
  readonly projectId: string;
  readonly workspaceRoot: string;
  readonly dwellMs?: number;
  readonly run: (signal: AbortSignal) => Promise<DesktopLocalMirrorPrewarmResult>;
}

interface PrewarmCancelFilter {
  readonly environmentId?: string | undefined;
  readonly projectId?: string | undefined;
  readonly workspaceRoot?: string | undefined;
  readonly kind?: "project" | "worktree" | "all" | undefined;
}

type R = DesktopLocalMirrorPrewarmResult;

type TaskMeta = Pick<
  PrewarmScheduleInput,
  "key" | "environmentId" | "projectId" | "workspaceRoot"
> & {
  readonly kind: "project" | "worktree";
};

const matches = (m: TaskMeta, f?: PrewarmCancelFilter) =>
  !f ||
  ((!f.kind || f.kind === "all" || m.kind === f.kind) &&
    (!f.environmentId || m.environmentId === f.environmentId) &&
    (!f.projectId || m.projectId === f.projectId) &&
    (!f.workspaceRoot || m.workspaceRoot === f.workspaceRoot));

export function createLocalMirrorPrewarmScheduler(opts?: {
  readonly clock?: PrewarmClock | undefined;
  readonly dwellMs?: number | undefined;
  readonly initialEnabled?: boolean | undefined;
}) {
  const clock = opts?.clock ?? defaultPrewarmClock;
  const defaultDwell = Math.max(0, opts?.dwellMs ?? LOCAL_MIRROR_PREWARM_DWELL_MS);
  let enabled = opts?.initialEnabled ?? true;

  let dwell:
    | (TaskMeta & {
        timer: PrewarmTimerHandle | null;
        promise: Promise<R>;
        resolve: (r: R) => void;
        cancelled: boolean;
      })
    | null = null;

  let active: (TaskMeta & { abort: AbortController; promise: Promise<R> }) | null = null;

  const queue: Array<
    TaskMeta & { run: PrewarmScheduleInput["run"]; promise: Promise<R>; resolve: (r: R) => void }
  > = [];

  const clearDwell = () => {
    if (!dwell) return;
    const prev = dwell;
    dwell = null;
    prev.cancelled = true;

    if (prev.timer !== null) clock.clearTimeout(prev.timer);
    prev.resolve({ status: "cancelled" });
  };

  const pump = () => {
    if (!enabled || active) return;
    const next = queue.shift();

    if (!next) return;
    const abort = new AbortController();
    const cur = { ...next, abort };
    active = cur;
    void next
      .run(abort.signal)
      .catch<R>((e) =>
        abort.signal.aborted || (e instanceof Error && e.name === "AbortError")
          ? { status: "cancelled" }
          : { status: "failed", reason: e instanceof Error ? e.message : "Pre-warm failed." },
      )
      .then((res) => {
        if (active === cur) active = null;
        next.resolve(abort.signal.aborted ? { status: "cancelled" } : res);
        pump();
      });
  };

  const enqueue = (
    kind: "project" | "worktree",
    i: PrewarmScheduleInput,
    resolve?: (r: R) => void,
    promise?: Promise<R>,
  ): Promise<R> => {
    if (!enabled) {
      const res: R = { status: "skipped-disabled" };
      resolve?.(res);

      return promise ?? Promise.resolve(res);
    }

    const dup = active?.key === i.key ? active : queue.find((t) => t.key === i.key);

    if (dup) {
      if (resolve) void dup.promise.then(resolve);

      return promise ?? dup.promise;
    }

    let resFn = resolve!;
    const p = promise ?? new Promise<R>((r) => void (resFn = r));
    queue.push({ ...i, kind, promise: p, resolve: resFn });
    pump();

    return p;
  };

  const cancel = (f?: PrewarmCancelFilter) => {
    if (dwell && matches(dwell, f)) clearDwell();

    for (let i = queue.length - 1; i >= 0; i -= 1)
      if (matches(queue[i]!, f)) queue.splice(i, 1)[0]!.resolve({ status: "cancelled" });

    if (active && matches(active, f)) active.abort.abort();
  };

  const setEnabled = (v: boolean) => {
    enabled = v;

    if (!v) cancel({ kind: "all" });
  };

  return {
    scheduleProjectPrewarm: (i: PrewarmScheduleInput) => {
      if (!enabled) return Promise.resolve<R>({ status: "skipped-disabled" });

      const existing =
        active?.key === i.key
          ? active
          : (queue.find((t) => t.key === i.key) ?? (dwell?.key === i.key ? dwell : null));

      if (existing) return existing.promise;
      clearDwell();
      const ms = Math.max(0, i.dwellMs ?? defaultDwell);

      if (ms === 0) return enqueue("project", i);
      let resolve!: (r: R) => void;
      const promise = new Promise<R>((r) => void (resolve = r));

      const d: NonNullable<typeof dwell> = {
        ...i,
        kind: "project",
        timer: null,
        promise,
        resolve,
        cancelled: false,
      };

      d.timer = clock.setTimeout(() => {
        if (!d.cancelled) {
          if (dwell === d) dwell = null;
          void enqueue("project", i, resolve, promise);
        }
      }, ms);
      dwell = d;

      return promise;
    },
    scheduleWorktreePrewarm: (i: PrewarmScheduleInput) => enqueue("worktree", i),
    cancel,
    setEnabled,
    isEnabled: () => enabled,
    dispose: () => setEnabled(false),
  };
}
