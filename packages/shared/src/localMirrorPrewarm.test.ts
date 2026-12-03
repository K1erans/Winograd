import { describe, expect, it } from "vite-plus/test";
import * as P from "./localMirrorPrewarm.ts";

function fakeClock(start = 0) {
  let [now, seq] = [start, 1];
  const timers: Array<{ id: number; at: number; fn: () => void; off: boolean }> = [];

  const flush = async () => {
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
  };

  return {
    now: () => now,
    pending: () => timers.filter((t) => !t.off).length,
    clock: {
      now: () => now,
      setTimeout: (fn: () => void, ms: number) => {
        const id = seq++;
        timers.push({ id, at: now + Math.max(0, ms), fn, off: false });

        return id;
      },
      clearTimeout: (h: P.PrewarmTimerHandle) => {
        const t = timers.find((x) => x.id === h);

        if (t) t.off = true;
      },
    } satisfies P.PrewarmClock,
    advance: async (dt: number) => {
      const target = now + dt;

      for (;;) {
        await flush();

        const next = timers
          .filter((t) => !t.off && t.at <= target)
          .toSorted((a, b) => a.at - b.at || a.id - b.id)[0];

        if (!next) break;
        next.off = true;
        now = next.at;
        next.fn();
      }

      now = target;
      await flush();
    },
  };
}

describe("localMirrorPrewarm", () => {
  it("guards metered connections, safety valve, pacing, dwell timer, concurrency=1, and abort", async () => {
    expect([
      P.canRunLocalMirrorPrewarm({ prewarmEnabled: true, connection: { saveData: false } }),
      P.canRunLocalMirrorPrewarm({ prewarmEnabled: false, connection: null }),
      P.canRunLocalMirrorPrewarm({ prewarmEnabled: true, connection: { saveData: true } }),
      P.canRunLocalMirrorPrewarm({ prewarmEnabled: true, connection: { type: "cellular" } }),
      P.shouldAbortPrewarmForSafetyValve({ exceeded: false, totalFiles: 25_000, totalBytes: 5e8 }),
      P.shouldAbortPrewarmForSafetyValve({ exceeded: false, totalFiles: 25_001, totalBytes: 100 }),
      P.shouldAbortPrewarmForSafetyValve({ exceeded: true, totalFiles: 1, totalBytes: 1 }),
    ]).toEqual([true, false, false, false, false, true, true]);

    const [fc, MB] = [fakeClock(1_000), 1024 * 1024];

    const pacer = P.createTokenBucketPacer({
      maxBytesPerSec: 10 * MB,
      burstBytes: MB,
      clock: fc.clock,
    });

    const paced = P.paceFetchResponse(
      new Response(
        new ReadableStream<Uint8Array>({
          start(c) {
            for (let i = 0; i < 20; i += 1) c.enqueue(new Uint8Array(MB));
            c.close();
          },
        }),
      ),
      pacer,
      { maxChunkBytes: MB },
    );

    let received = 0;

    const done = (async () => {
      const r = paced.body!.getReader();

      for (let x = await r.read(); !x.done; x = await r.read()) received += x.value.byteLength;
    })();

    await fc.advance(0);
    expect(received).toBe(MB);
    await fc.advance(2_000);
    await done;
    expect(received === 20 * MB && fc.now() - 1_000 >= 1_900).toBe(true);

    const ac = new AbortController();
    const pending = pacer.consume(5 * MB, ac.signal);
    await Promise.resolve();
    ac.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(fc.pending()).toBe(0);

    const sched = P.createLocalMirrorPrewarmScheduler({ clock: fc.clock });
    const started: string[] = [];

    const job = (p: string, run?: P.PrewarmScheduleInput["run"]): P.PrewarmScheduleInput => ({
      key: `e:${p}`,
      environmentId: "e",
      projectId: p,
      workspaceRoot: `/s/${p}`,
      run: run ?? (async () => (started.push(p), { status: "warmed" as const })),
    });

    void sched.scheduleProjectPrewarm(job("p1"));
    await fc.advance(2_999);
    sched.cancel({ projectId: "p1" });
    await fc.advance(5_000);
    expect(started).toEqual([]);
    const p2 = sched.scheduleProjectPrewarm(job("p2"));
    await fc.advance(3_000);
    await expect(p2).resolves.toEqual({ status: "warmed" });

    let [active, peak, abortedC] = [0, 0, false];
    let rA!: () => void;
    const gA = new Promise<void>((r) => void (rA = r));

    const tA = sched.scheduleWorktreePrewarm(
      job("a", async () => {
        peak = Math.max(peak, ++active);
        await gA;
        active -= 1;

        return { status: "warmed" };
      }),
    );

    const tB = sched.scheduleWorktreePrewarm(job("b"));
    await Promise.resolve();
    expect([active, peak, started.includes("b")]).toEqual([1, 1, false]);
    rA();
    await expect(Promise.all([tA, tB])).resolves.toEqual([
      { status: "warmed" },
      { status: "warmed" },
    ]);

    const tC = sched.scheduleWorktreePrewarm(
      job(
        "c",
        (sig) =>
          new Promise((res) =>
            sig.addEventListener("abort", () => ((abortedC = true), res({ status: "cancelled" }))),
          ),
      ),
    );

    await Promise.resolve();
    sched.setEnabled(false);
    expect(abortedC).toBe(true);
    await expect(tC).resolves.toEqual({ status: "cancelled" });
    expect(await sched.scheduleWorktreePrewarm(job("d"))).toEqual({ status: "skipped-disabled" });
  });
});
