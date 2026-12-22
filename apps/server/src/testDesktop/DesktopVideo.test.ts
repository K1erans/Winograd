// oxlint-disable effecttsgo/global-timers -- Fake timers drive the encoder, the viewer and the still wait.
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { reduceBelowKbps, type EncoderFactory } from "./DesktopEncoder.ts";
import { DesktopVideo } from "./DesktopVideo.ts";

// A capture with a valid JPEG frame header. The last byte marks the picture.
function capture(value: number) {
  return Buffer.from([1, 0xff, 0xd8, 0xff, 0xc0, 0, 11, 8, 2, 208, 5, 0, 1, 1, 17, 0, value & 255]);
}

const big = (value: number, bytes: number) => Buffer.concat([capture(value), Buffer.alloc(bytes)]);

// Deterministic jitter so a failure replays exactly.
function random(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;

    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Link {
  readonly rttMs: number;
  readonly jitterMs: number;
  // Bottleneck rate at a given time, kb/s. Packets serialise through it in order.
  readonly kbps: (at: number) => number;
  // Old viewers acknowledge after decode and paint.
  readonly paintMs?: number;
}

interface Start {
  readonly at: number;
  readonly bitrate: number;
  readonly fps: number;
}

// A virtual clock, a fake encoder that spends bitrate / fps per picture (with a
// larger first keyframe), and a viewer behind a serialising bottleneck.
function simulate(options: {
  readonly seconds: number;
  readonly fps: number;
  readonly link: Link;
  // Whether the screen produces a capture at this time.
  readonly active?: (at: number) => boolean;
  readonly stills?: boolean;
  // Extra bytes in every capture, which a still carries in full.
  readonly bytes?: number;
}) {
  // Stills wait on real timers: step fake ones with the virtual clock.
  if (options.stills) vi.useFakeTimers();
  const events: Array<{ at: number; order: number; run: () => void }> = [];
  let now = 0;
  let order = 0;

  const schedule = (at: number, run: () => void) => {
    events.push({ at, order: order++, run });
  };

  const starts: Start[] = [];
  const rnd = random(7);
  let linkFree = 0;
  let sampled = false;
  let current = 3000;

  const factory: EncoderFactory = ({ bitrate, fps, frame }) => {
    const start = { at: now, bitrate, fps };
    let closed = false;
    let first = true;
    starts.push(start);

    return {
      maxBitrate: 3000,
      canPrewarm: true,
      write() {
        const size = Math.max(200, Math.round((bitrate * 125) / fps)) * (first ? 5 : 1);
        first = false;
        schedule(now + 5, () => {
          if (closed) return;
          current = bitrate;
          frame(Buffer.alloc(size));
        });
      },
      close() {
        closed = true;
      },
    };
  };

  const video = new DesktopVideo(
    (payload) => {
      if (payload[0] === 6) {
        sampled = true;

        return;
      }

      const id = Buffer.from(payload).readUInt32BE(1);
      const serialise = (payload.length * 8) / options.link.kbps(now);
      const depart = Math.max(now, linkFree) + serialise;
      linkFree = depart;
      const deliveryMs = sampled ? serialise : undefined;
      sampled = false;

      const ack =
        depart + options.link.rttMs + rnd() * options.link.jitterMs + (options.link.paintMs ?? 0);

      schedule(ack, () => video.acknowledge(id, deliveryMs));
    },
    () => now,
    () => [factory],
  );

  const interval = 1000 / options.fps;
  let below = 0;
  let lowest = Infinity;
  let window = 0;

  const tick = (i: number) => {
    if (i * interval >= options.seconds * 1000) return;
    schedule((i + 1) * interval, () => tick(i + 1));

    if (i % options.fps === 0) window = Math.max(window, video.stats().window);

    if (options.active?.(now) === false) return;
    video.offer(options.bytes ? big(i, options.bytes) : capture(i));
    lowest = Math.min(lowest, current);

    if (current < reduceBelowKbps) below += interval / 1000;
  };

  video.negotiate("h264", { stills: options.stills === true });
  schedule(0, () => tick(0));

  while (events.length) {
    let next = 0;

    for (let i = 1; i < events.length; i++) {
      const a = events[i]!;
      const b = events[next]!;

      if (a.at < b.at || (a.at === b.at && a.order < b.order)) next = i;
    }

    if (options.stills && events[next]!.at >= now + 1) {
      now = Math.floor(now) + 1;
      vi.advanceTimersByTime(1);
      continue;
    }

    const [event] = events.splice(next, 1);
    now = event!.at;
    event!.run();
  }

  video.pause();

  if (options.stills) vi.useRealTimers();

  return { starts, below, lowest, window };
}

const jitter: Link = { rttMs: 60, jitterMs: 60, kbps: () => Infinity };

describe("congestion control", () => {
  it("holds full quality through 0-60 ms of jitter on an unlimited link, without restarts", () => {
    for (const link of [jitter, { ...jitter, paintMs: 12 }]) {
      const result = simulate({ seconds: 60, fps: 60, link });
      expect(result.lowest).toBe(3000);
      expect(result.below).toBe(0);
      expect(result.starts).toHaveLength(1);
      expect(result.window).toBeGreaterThan(6);
    }
  });

  it("comes below a real bandwidth cap within a few seconds, halving resolution only when it lasts", () => {
    const capped = simulate({
      seconds: 20,
      fps: 60,
      link: { ...jitter, kbps: (at) => (at < 5000 ? Infinity : 1000) },
    });

    const settled = capped.starts.filter((start) => start.at > 5000);
    expect(settled.find((start) => start.bitrate < 1000)!.at).toBeLessThan(9000);
    expect(capped.lowest).toBeGreaterThanOrEqual(reduceBelowKbps);

    const blip = simulate({
      seconds: 20,
      fps: 60,
      link: { ...jitter, kbps: (at) => (at > 5000 && at < 6500 ? 250 : Infinity) },
    });

    expect(blip.lowest).toBeGreaterThanOrEqual(reduceBelowKbps);

    const narrow = simulate({
      seconds: 20,
      fps: 60,
      link: { ...jitter, kbps: (at) => (at < 5000 ? Infinity : 250) },
    });

    const halved = narrow.starts.find((start) => start.bitrate < reduceBelowKbps)!;
    expect(halved.at).toBeGreaterThan(7000);
    expect(narrow.lowest).toBeGreaterThanOrEqual(400);
  });

  it("raises quality again once the viewer receives video faster", () => {
    const recovered = simulate({
      seconds: 40,
      fps: 60,
      link: { ...jitter, kbps: (at) => (at > 5000 && at < 15000 ? 1000 : Infinity) },
    });

    const late = recovered.starts.filter((start) => start.at > 15000);
    expect(late.at(-1)!.bitrate).toBeGreaterThan(1000);
  });

  it("steps down under a cap and recovers with intermittent motion, stills on or off", () => {
    // 60 fps for half of every second; the link drops to 1000 kb/s from 3 s to 23 s.
    for (const stills of [false, true]) {
      const { starts } = simulate({
        seconds: 40,
        fps: 60,
        stills,
        bytes: 60_000,
        active: (at) => at % 1000 < 500,
        link: { ...jitter, kbps: (at) => (at >= 3000 && at < 23000 ? 1000 : Infinity) },
      });

      const capped = starts.filter((start) => start.at > 3000 && start.at < 23000);
      expect(capped.find((start) => start.bitrate < 2000)!.at, `stills ${stills}`).toBeLessThan(
        12000,
      );
      expect(starts.at(-1)!.bitrate, `stills ${stills}`).toBe(3000);
    }
  });
});

describe("capture rate", () => {
  it.each([15, 60])("declares a %i fps feed to the encoder", (fps) => {
    const { starts } = simulate({ seconds: 10, fps, link: jitter });
    expect(starts.at(-1)!.fps).toBeGreaterThanOrEqual(fps * 0.8);
    expect(starts.at(-1)!.fps).toBeLessThanOrEqual(fps * 1.2);
    expect(starts.length).toBeLessThanOrEqual(fps === 60 ? 1 : 2);
  });

  it("ignores idle gaps between bursts of motion", () => {
    const { starts } = simulate({
      seconds: 20,
      fps: 60,
      link: jitter,
      active: (at) => at % 2500 < 1000,
    });

    expect(starts).toHaveLength(1);
  });

  it("forgets a short slow spell across an idle gap", () => {
    // 2 s at 60 fps, 300 ms at 30 fps, 3 s idle, then 60 fps again.
    const { starts } = simulate({
      seconds: 8,
      fps: 60,
      link: jitter,
      active: (at) => at < 2000 || (at < 2300 && at % 33 < 16) || at >= 5300,
    });

    expect(starts).toHaveLength(1);
  });

  it("follows a burst of motion after typing up quickly", () => {
    // A key every 120 ms for 3 s, then a 60 fps scroll.
    const { starts } = simulate({
      seconds: 5,
      fps: 60,
      link: jitter,
      active: (at) => at >= 3000 || at % 120 < 1000 / 60,
    });

    expect(starts.find((start) => start.at < 3000 && start.fps <= 10)).toBeDefined();
    const scroll = starts.find((start) => start.at >= 3000)!;
    expect(scroll.at).toBeLessThan(3300);
    expect(scroll.fps).toBeGreaterThanOrEqual(48);
  });
});

describe("keyframe", () => {
  // Pictures come out only when the test flushes, like a real encoder's latency.
  function encoders() {
    const starts: number[] = [];
    const queued: Array<() => void> = [];

    const factories = (av1: boolean): EncoderFactory[] => [
      ({ frame }) => {
        const index = starts.push(starts.length) - 1;
        let open = true;

        return {
          write: () => queued.push(() => open && frame(Buffer.of(index), av1 ? 4 : 3)),
          close: () => {
            open = false;
          },
        };
      },
    ];

    const flush = () => {
      while (queued.length) queued.shift()!();
    };

    return { starts, factories, flush };
  }

  it("starts one fresh encoder on the same codec and sends its picture next", () => {
    const { starts, factories, flush } = encoders();
    const packets: Buffer[] = [];

    const video = new DesktopVideo(
      (packet) => packets.push(Buffer.from(packet)),
      () => 0,
      factories,
    );

    video.negotiate("av1");
    video.offer(capture(1));
    flush();
    video.offer(capture(2));
    video.keyframe();
    video.keyframe();
    flush();
    expect(starts).toHaveLength(2);
    expect(packets.map((packet) => [packet[0], packet.at(-1)])).toEqual([
      [4, 0],
      [4, 1],
    ]);
    video.keyframe();
    flush();
    expect(starts).toHaveLength(3);
    video.pause();
  });

  it("does nothing while a fresh encoder has yet to produce its first picture", () => {
    const { starts, factories, flush } = encoders();
    const packets: Buffer[] = [];

    const video = new DesktopVideo(
      (packet) => packets.push(Buffer.from(packet)),
      () => 0,
      factories,
    );

    video.negotiate("h264");
    video.offer(capture(1));
    video.keyframe();
    flush();
    expect(starts).toHaveLength(1);
    expect(packets).toHaveLength(1);
    video.pause();
  });

  it("does nothing after a warmed-up encoder takes over, until its first packet", () => {
    const starts: boolean[] = [];
    let queued: Array<() => void> = [];
    const acks: number[] = [];
    const sources: number[] = [];
    let now = 0;

    const factories = (): EncoderFactory[] => [
      ({ frame, prewarm }) => {
        const index = starts.push(!!prewarm) - 1;
        let open = true;

        return {
          canPrewarm: true,
          write: () => queued.push(() => open && frame(Buffer.of(index), 3)),
          close: () => {
            open = false;
          },
        };
      },
    ];

    const video = new DesktopVideo(
      (packet) => {
        if (packet[0] === 6) return;
        acks.push(Buffer.from(packet).readUInt32BE(1));
        sources.push(packet.at(-1)!);
      },
      () => now,
      factories,
    );

    // Runs the pictures the encoders owe so far, not the ones that writes them queue.
    const flush = () => {
      const run = queued;
      queued = [];

      for (const picture of run) picture();

      for (const id of acks.splice(0)) video.acknowledge(id);
    };

    video.negotiate("h264");

    // Capture slows to 10 fps, so the encoder is retuned through a warmed-up one.
    for (let i = 0; i < 40; i++) {
      video.offer(capture(i));

      if (starts.includes(true)) break;
      flush();
      now += 100;
    }

    expect(starts.at(-1)).toBe(true);
    // The warm-up picture swaps the encoders in, and the freshest capture goes to the new one.
    flush();
    const started = starts.length;
    video.keyframe();
    flush();
    expect(starts).toHaveLength(started);
    expect(sources.at(-1)).toBe(started - 1);
    video.pause();
  });

  it("does nothing in JPEG mode", () => {
    const { starts, factories } = encoders();
    const packets: Buffer[] = [];

    const video = new DesktopVideo(
      (packet) => packets.push(Buffer.from(packet)),
      () => 0,
      factories,
    );

    video.offer(capture(1));
    video.keyframe();
    expect(packets).toHaveLength(1);
    expect(starts).toHaveLength(0);
    video.pause();
  });
});

// A 1280x720 stream on fake timers: pictures come out 5 ms after a write and,
// the viewer acknowledges after ackMs (null: the test acknowledges by hand).
function stream(
  options: {
    readonly stills?: boolean;
    readonly maxBitrate?: number;
    readonly ackMs?: number | null;
  } = {},
) {
  vi.useFakeTimers();
  let now = 0;

  // Steps the virtual clock with the fake timers.
  const advance = (ms: number) => {
    for (let i = 0; i < ms; i++) {
      now++;
      vi.advanceTimersByTime(1);
    }
  };

  const packets: Array<{ at: number; tag: number; id: number; packet: Buffer }> = [];

  const factory: EncoderFactory = ({ frame }) => {
    let open = true;

    return {
      maxBitrate: options.maxBitrate ?? 6000,
      write: (jpeg) => {
        const picture = Buffer.concat([Buffer.alloc(99), jpeg.subarray(-1)]);
        setTimeout(() => open && frame(picture), 5);
      },
      close: () => {
        open = false;
      },
    };
  };

  const video = new DesktopVideo(
    (payload) => {
      if (payload[0] === 6) return;
      const packet = Buffer.from(payload);
      const id = packet.readUInt32BE(1);
      packets.push({ at: now, tag: packet[0]!, id, packet });
      const ackMs = options.ackMs === undefined ? 30 : options.ackMs;

      if (ackMs !== null) setTimeout(() => video.acknowledge(id), ackMs);
    },
    () => now,
    () => [factory],
  );

  video.negotiate("h264", { stills: options.stills ?? true });
  const stills = () => packets.filter((packet) => packet.tag === 7);

  return { video, packets, stills, advance, at: () => now };
}

describe("decode time", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("ignores a non-finite decode time and spaces pictures at most a second apart", () => {
    for (const [decodeMs, least, most] of [
      [Infinity, 150, 200],
      [1e300, 2, 4],
    ] as const) {
      const { video, packets, advance } = stream({ stills: false });
      video.timing(decodeMs);

      for (let i = 0; i < 200; i++) {
        video.offer(capture(i));
        advance(15);
      }

      expect(packets.length).toBeGreaterThanOrEqual(least);
      expect(packets.length).toBeLessThanOrEqual(most);
      video.pause();
    }
  });
});

describe("still", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("sends the latest capture once after motion stops, never while captures flow", () => {
    const { video, packets, stills, advance, at } = stream();
    let lastAt = 0;

    for (let i = 0; i < 120; i++) {
      lastAt = at();
      video.offer(capture(i));
      advance(16);
    }

    expect(stills()).toEqual([]);
    advance(3000);
    expect(stills()).toHaveLength(1);
    const [still] = stills();
    expect(still!.at - lastAt).toBeLessThanOrEqual(500);
    expect(still!.at - lastAt).toBeGreaterThanOrEqual(250);
    expect(still!.packet.readUInt32BE(5)).toBe(1280 * 65536 + 720);
    expect(still!.packet.subarray(9)).toEqual(capture(119).subarray(1));
    const encoded = packets.filter((packet) => packet.tag !== 7);
    expect(still!.id).toBe(encoded.at(-1)!.id + 1);
    video.pause();
  });

  it("waits for the link to go idle, then sends once", () => {
    const { video, stills, advance } = stream({ ackMs: 400 });
    video.offer(capture(1));
    advance(380);
    expect(stills()).toEqual([]);
    advance(3000);
    expect(stills()).toHaveLength(1);
    video.pause();
  });

  it("sends nothing at top quality or without the viewer's opt-in", () => {
    for (const options of [{ maxBitrate: 3000 }, { stills: false }]) {
      const { video, packets, stills, advance } = stream(options);
      video.offer(capture(1));
      advance(3000);
      expect(packets).toHaveLength(1);
      expect(stills()).toEqual([]);
      video.pause();
    }
  });

  it("restarts the wait on a new capture and sends only that capture", () => {
    const { video, stills, advance } = stream();
    video.offer(capture(1));
    advance(200);
    video.offer(capture(2));
    advance(250);
    expect(stills()).toEqual([]);
    advance(3000);
    expect(stills().map((still) => still.packet.at(-1))).toEqual([2]);
    video.pause();
  });

  it("skips a still that would take longer than 500 ms at the target bitrate", () => {
    // 3000 kb/s moves 187.5 kB in 500 ms.
    for (const [bytes, count] of [
      [200_000, 0],
      [150_000, 1],
    ] as const) {
      const { video, stills, advance } = stream();
      video.offer(big(1, bytes));
      advance(3000);
      expect(stills()).toHaveLength(count);
      video.pause();
    }
  });

  it("holds a window slot until the still is acknowledged", () => {
    const { video, packets, stills, advance } = stream({ ackMs: null });
    video.offer(capture(1));
    advance(5);
    video.acknowledge(packets[0]!.id);
    advance(400);
    expect(stills()).toHaveLength(1);

    // The initial window is six packets; the still takes one of them.
    for (let i = 2; i < 8; i++) {
      video.offer(capture(i));
      advance(5);
    }

    expect(packets.map((packet) => packet.packet.at(-1))).toEqual([1, 1, 2, 3, 4, 5, 6]);
    video.acknowledge(stills()[0]!.id);
    advance(5);
    expect(packets.at(-1)!.packet.at(-1)).toBe(7);
    video.pause();
  });
});
