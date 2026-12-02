import { describe, expect, it } from "vite-plus/test";

import {
  canRunLocalMirrorPrewarm,
  createLocalMirrorPrewarmScheduler,
  createTokenBucketPacer,
  isMeteredConnection,
  LOCAL_MIRROR_PREWARM_DWELL_MS,
  LOCAL_MIRROR_PREWARM_MAX_BYTES_PER_SEC,
  LOCAL_MIRROR_PREWARM_MAX_CONCURRENCY,
  paceFetchResponse,
  shouldAbortPrewarmForSafetyValve,
  type PrewarmClock,
} from "./localMirrorPrewarm.ts";

interface ScheduledTimer {
  readonly id: number;
  readonly runAtMs: number;
  readonly fn: () => void;
  cancelled: boolean;
}

function createFakePrewarmClock(startMs = 0) {
  let nowMs = startMs;
  let nextId = 1;
  const timers: ScheduledTimer[] = [];

  const clock: PrewarmClock = {
    now: () => nowMs,
    setTimeout: (fn, delayMs) => {
      const id = nextId++;

      timers.push({
        id,
        runAtMs: nowMs + Math.max(0, delayMs),
        fn,
        cancelled: false,
      });

      return id;
    },
    clearTimeout: (handle) => {
      const timer = timers.find((entry) => entry.id === handle);

      if (timer !== undefined) {
        timer.cancelled = true;
      }
    },
  };

  const flushMicrotasks = async () => {
    for (let i = 0; i < 12; i += 1) {
      await Promise.resolve();
    }
  };

  const advance = async (deltaMs: number) => {
    const targetMs = nowMs + deltaMs;

    while (true) {
      await flushMicrotasks();

      const due = timers
        .filter((timer) => !timer.cancelled && timer.runAtMs <= targetMs)
        .toSorted((a, b) => a.runAtMs - b.runAtMs || a.id - b.id);

      const next = due[0];

      if (next === undefined) break;

      next.cancelled = true;
      nowMs = next.runAtMs;
      next.fn();
    }

    nowMs = targetMs;
    await flushMicrotasks();
  };

  return {
    clock,
    now: () => nowMs,
    advance,
    pendingTimers: () => timers.filter((timer) => !timer.cancelled).length,
  };
}

function createDeferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: Error) => void;

  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });

  return { promise, resolve, reject };
}

describe("localMirrorPrewarm", () => {
  it("guards metered connections, disabled settings, and the 25k-file / 500 MB safety valve", () => {
    expect(LOCAL_MIRROR_PREWARM_DWELL_MS).toBe(3_000);
    expect(LOCAL_MIRROR_PREWARM_MAX_BYTES_PER_SEC).toBe(10 * 1024 * 1024);
    expect(LOCAL_MIRROR_PREWARM_MAX_CONCURRENCY).toBe(1);

    expect(isMeteredConnection(null)).toBe(false);
    expect(isMeteredConnection({ saveData: false, type: "wifi" })).toBe(false);
    expect(isMeteredConnection({ saveData: true })).toBe(true);
    expect(isMeteredConnection({ type: "cellular" })).toBe(true);

    expect(
      canRunLocalMirrorPrewarm({ prewarmEnabled: true, connection: { saveData: false } }),
    ).toBe(true);
    expect(canRunLocalMirrorPrewarm({ prewarmEnabled: false, connection: null })).toBe(false);
    expect(canRunLocalMirrorPrewarm({ prewarmEnabled: true, connection: { saveData: true } })).toBe(
      false,
    );
    expect(
      canRunLocalMirrorPrewarm({ prewarmEnabled: true, connection: { type: "cellular" } }),
    ).toBe(false);

    expect(
      shouldAbortPrewarmForSafetyValve({
        exceeded: false,
        totalFiles: 25_000,
        totalBytes: 500 * 1024 * 1024,
      }),
    ).toBe(false);
    expect(
      shouldAbortPrewarmForSafetyValve({
        exceeded: true,
        totalFiles: 100,
        totalBytes: 1000,
      }),
    ).toBe(true);
    expect(
      shouldAbortPrewarmForSafetyValve({
        exceeded: false,
        totalFiles: 25_001,
        totalBytes: 1000,
      }),
    ).toBe(true);
    expect(
      shouldAbortPrewarmForSafetyValve({
        exceeded: false,
        totalFiles: 100,
        totalBytes: 500 * 1024 * 1024 + 1,
      }),
    ).toBe(true);
  });

  it("paces streaming bytes to <= 10 MB/s with deterministic token bucket and immediate abort", async () => {
    const fakeClock = createFakePrewarmClock(1_000);

    const pacer = createTokenBucketPacer({
      maxBytesPerSec: LOCAL_MIRROR_PREWARM_MAX_BYTES_PER_SEC,
      burstBytes: 1 * 1024 * 1024,
      clock: fakeClock.clock,
    });

    const controller = new AbortController();
    const totalBytes = 20 * 1024 * 1024;
    const chunkSize = 1 * 1024 * 1024;

    const source = new ReadableStream<Uint8Array>({
      start(streamController) {
        for (let offset = 0; offset < totalBytes; offset += chunkSize) {
          streamController.enqueue(new Uint8Array(chunkSize));
        }

        streamController.close();
      },
    });

    const pacedResponse = paceFetchResponse(new Response(source, { status: 200 }), pacer, {
      signal: controller.signal,
      maxChunkBytes: chunkSize,
    });

    let received = 0;

    const readDone = (async () => {
      const reader = pacedResponse.body!.getReader();

      while (true) {
        const { done, value } = await reader.read();

        if (done) break;
        received += value.byteLength;
      }
    })();

    // Initial 1 MB burst arrives immediately at t=1000ms.
    await fakeClock.advance(0);
    expect(received).toBe(1 * 1024 * 1024);

    // After 1 second of pacing, at most 11 MB (1 MB initial burst + 10 MB/s refill) has passed.
    await fakeClock.advance(1_000);
    expect(received).toBeLessThanOrEqual(11 * 1024 * 1024);
    expect(received).toBeGreaterThanOrEqual(10 * 1024 * 1024);

    // Remaining 9 MB completes within the next 1 second.
    await fakeClock.advance(1_000);
    await readDone;
    expect(received).toBe(totalBytes);
    expect(fakeClock.now() - 1_000).toBeGreaterThanOrEqual(1_900);

    // Verify abort cancels a waiting pacer call immediately without waiting for timer refill.
    const abortController = new AbortController();
    const pendingConsume = pacer.consume(5 * 1024 * 1024, abortController.signal);
    await Promise.resolve();
    expect(fakeClock.pendingTimers()).toBe(1);
    abortController.abort();
    await expect(pendingConsume).rejects.toMatchObject({ name: "AbortError" });
    expect(fakeClock.pendingTimers()).toBe(0);
  });

  it("enforces the > 3 s project dwell timer and cancels cleanly if user leaves early", async () => {
    const fakeClock = createFakePrewarmClock(0);
    const scheduler = createLocalMirrorPrewarmScheduler({ clock: fakeClock.clock });
    const started: string[] = [];

    scheduler.scheduleProjectPrewarm({
      key: "env-1:proj-1",
      environmentId: "env-1",
      projectId: "proj-1",
      workspaceRoot: "/srv/repo",
      run: async () => {
        started.push("proj-1");

        return { status: "warmed" };
      },
    });

    await fakeClock.advance(2_999);
    expect(started).toEqual([]);

    // User leaves before 3 s elapse -> cancelled, never starts.
    scheduler.cancel({ projectId: "proj-1" });
    await fakeClock.advance(5_000);
    expect(started).toEqual([]);

    // User stays > 3 s -> triggers once at 3_000 ms.
    const second = scheduler.scheduleProjectPrewarm({
      key: "env-1:proj-2",
      environmentId: "env-1",
      projectId: "proj-2",
      workspaceRoot: "/srv/repo2",
      run: async () => {
        started.push("proj-2");

        return { status: "warmed" };
      },
    });

    await fakeClock.advance(2_999);
    expect(started).toEqual([]);
    await fakeClock.advance(1);
    await expect(second).resolves.toEqual({ status: "warmed" });
    expect(started).toEqual(["proj-2"]);
  });

  it("caps background warms strictly to max 1 concurrent and aborts immediately when disabled or cancelled", async () => {
    const fakeClock = createFakePrewarmClock(0);
    const scheduler = createLocalMirrorPrewarmScheduler({ clock: fakeClock.clock });

    let activeCount = 0;
    let peakConcurrency = 0;
    const gateA = createDeferred();
    const gateB = createDeferred();
    let abortedA = false;
    let startedB = false;

    const taskA = scheduler.scheduleWorktreePrewarm({
      key: "env-1:wt-a",
      environmentId: "env-1",
      projectId: "proj-1",
      workspaceRoot: "/srv/wt-a",
      run: async (signal) => {
        activeCount += 1;
        peakConcurrency = Math.max(peakConcurrency, activeCount);

        signal.addEventListener("abort", () => {
          abortedA = true;
          gateA.resolve();
        });

        try {
          await gateA.promise;

          return signal.aborted ? { status: "cancelled" } : { status: "warmed" };
        } finally {
          activeCount -= 1;
        }
      },
    });

    const taskB = scheduler.scheduleWorktreePrewarm({
      key: "env-1:wt-b",
      environmentId: "env-1",
      projectId: "proj-1",
      workspaceRoot: "/srv/wt-b",
      run: async (signal) => {
        startedB = true;
        activeCount += 1;
        peakConcurrency = Math.max(peakConcurrency, activeCount);

        try {
          await gateB.promise;

          return signal.aborted ? { status: "cancelled" } : { status: "warmed" };
        } finally {
          activeCount -= 1;
        }
      },
    });

    await Promise.resolve();
    expect(activeCount).toBe(1);
    expect(peakConcurrency).toBe(1);
    expect(startedB).toBe(false);

    // Complete task A -> task B starts, still peakConcurrency === 1.
    gateA.resolve();
    await expect(taskA).resolves.toEqual({ status: "warmed" });
    await Promise.resolve();
    expect(startedB).toBe(true);
    expect(activeCount).toBe(1);
    expect(peakConcurrency).toBe(1);

    // Finish task B, then start a new transfer and disable pre-warming -> immediately aborts!
    gateB.resolve();
    await expect(taskB).resolves.toEqual({ status: "warmed" });

    let abortedC = false;
    const gateC = createDeferred();

    const taskC = scheduler.scheduleWorktreePrewarm({
      key: "env-1:wt-c",
      environmentId: "env-1",
      projectId: "proj-1",
      workspaceRoot: "/srv/wt-c",
      run: async (signal) => {
        signal.addEventListener("abort", () => {
          abortedC = true;
          gateC.resolve();
        });
        await gateC.promise;

        return signal.aborted ? { status: "cancelled" } : { status: "warmed" };
      },
    });

    await Promise.resolve();
    scheduler.setEnabled(false);
    expect(abortedC).toBe(true);
    expect(abortedA).toBe(false);
    await expect(taskC).resolves.toEqual({ status: "cancelled" });

    // Future requests while disabled return skipped-disabled immediately.
    let ranWhileDisabled = false;

    const skipped = await scheduler.scheduleWorktreePrewarm({
      key: "env-1:wt-d",
      environmentId: "env-1",
      projectId: "proj-1",
      workspaceRoot: "/srv/wt-d",
      run: async () => {
        ranWhileDisabled = true;

        return { status: "warmed" };
      },
    });

    expect(skipped).toEqual({ status: "skipped-disabled" });
    expect(ranWhileDisabled).toBe(false);
  });
});
