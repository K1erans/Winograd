import { expect, it, vi } from "vite-plus/test";
import { DesktopVideo } from "./DesktopVideo.ts";
import { DesktopViewers } from "./DesktopViewers.ts";

it("drops stale input, releases held keys before takeover and never replays clipboard across owners", () => {
  const inputs: unknown[] = [];
  const outputs: unknown[] = [];

  const viewers = new DesktopViewers({
    input: (event) => inputs.push(event),
    stream: () => {},
    changed: () => {},
  });

  const laptop = viewers.join(() => {}, false);
  const phone = viewers.join((msg) => outputs.push(msg), false);
  laptop.receive({ type: "visible", enabled: true });
  phone.receive({ type: "visible", enabled: true });
  const press = { type: "key", code: "KeyA", down: true };
  laptop.receive({ ...press, generation: 1 });
  laptop.receive({ type: "copy", generation: 1 });
  phone.receive({ ...press, generation: 1 });
  phone.receive({ type: "take" });
  laptop.receive({ ...press, generation: 1 });
  phone.receive({ type: "copy", generation: 2 });
  viewers.emit({ type: "clipboard", transfer: 1, text: "secret" });
  viewers.emit({ type: "clipboard", transfer: 2, text: "ok" });
  phone.receive({ ...press, generation: 1 });
  phone.receive({ ...press, generation: 2 });
  phone.leave();
  expect(inputs).toEqual([
    press,
    { type: "copy", transfer: 1 },
    { type: "releaseKeys" },
    { type: "copy", transfer: 2 },
    press,
    { type: "releaseKeys" },
  ]);
  expect(outputs).not.toContainEqual(expect.objectContaining({ text: "secret" }));
  expect(outputs).toContainEqual(expect.objectContaining({ text: "ok" }));
  laptop.leave();
});

it("retains only the latest frame while waiting for an acknowledgement and pauses when hidden", () => {
  const frames: number[] = [];
  const viewers = new DesktopViewers({ input: () => {}, stream: () => {}, changed: () => {} });

  const connection = viewers.join((msg) => {
    if (msg instanceof Uint8Array) frames.push(msg[1]!);
  }, false);

  connection.receive({ type: "visible", enabled: true });

  for (const n of [1, 2, 3, 4]) viewers.emit(Uint8Array.of(1, n));
  connection.receive({ type: "ack" });
  connection.receive({ type: "visible", enabled: false });
  viewers.emit(Uint8Array.of(1, 5));
  expect(frames).toEqual([1, 4]);
  connection.leave();
});

it("waits for visibility and shares a still screen with a late spectator without restarting capture", () => {
  const changes: boolean[] = [];

  const viewers = new DesktopViewers({
    input: () => {},
    stream: (active) => changes.push(active),
    changed: () => {},
  });

  const frames: number[] = [];

  const receive: Parameters<DesktopViewers["join"]>[0] = (message) => {
    if (message instanceof Uint8Array) frames.push(message[1]!);
  };

  const first = viewers.join(receive, false);
  viewers.emit(Uint8Array.of(1, 9));
  expect(changes).toEqual([]);
  expect(frames).toEqual([]);
  first.receive({ type: "visible", enabled: true });
  viewers.emit(Uint8Array.of(1, 10));
  first.receive({ type: "ack" });
  viewers.emit(Uint8Array.of(1, 10));
  expect(frames).toEqual([10]);

  const spectator = viewers.join(receive, true);
  expect(frames).toEqual([10]);
  spectator.receive({ type: "visible", enabled: true });
  expect(frames).toEqual([10, 10]);
  spectator.leave();
  expect(changes).toEqual([true]);
  first.receive({ type: "visible", enabled: false });
  first.receive({ type: "visible", enabled: true });
  expect(frames).toEqual([10, 10]);
  viewers.emit(Uint8Array.of(1, 11));
  expect(frames).toEqual([10, 10, 11]);
  first.leave();
  expect(changes).toEqual([true, false, true, false]);
});

function capture(value: number, width = 1280) {
  return Buffer.from([
    1,
    0xff,
    0xd8,
    0xff,
    0xc0,
    0,
    11,
    8,
    2,
    208,
    width >> 8,
    width & 255,
    1,
    1,
    17,
    0,
    value,
  ]);
}

it("drops only unencoded captures under pressure, ignores stale acknowledgements and recovers on the latest still", () => {
  const packets: Buffer[] = [];
  const encoded: number[] = [];
  const ready: Array<() => void> = [];
  let stopped = 0;

  const video = new DesktopVideo(
    (packet) => packets.push(Buffer.from(packet)),
    () => 1,
    () => [
      ({ frame: deliver }) => ({
        write(jpeg) {
          const marker = jpeg.at(-1)!;
          encoded.push(marker);
          ready.push(() => deliver(Buffer.of(marker)));
        },
        close() {
          stopped++;
        },
      }),
    ],
  );

  video.negotiate("h264");

  for (let i = 1; i <= 4; i++) video.offer(capture(i));
  expect(encoded).toEqual([1, 2]);
  ready.shift()!();
  expect(encoded).toEqual([1, 2, 4]);
  ready.shift()!();
  ready.shift()!();

  for (let i = 5; i <= 7; i++) {
    video.offer(capture(i));
    ready.shift()!();
  }

  video.offer(capture(8));
  video.offer(capture(9));
  video.acknowledge();
  video.acknowledge(20);
  expect(encoded).toEqual([1, 2, 4, 5, 6, 7]);
  video.acknowledge(2);
  video.acknowledge(2);
  ready.shift()!();
  expect(packets.map((packet) => [packet[0], packet.readUInt32BE(1), packet.at(-1)])).toEqual([
    [3, 1, 1],
    [3, 2, 2],
    [3, 3, 4],
    [3, 4, 5],
    [3, 5, 6],
    [3, 6, 7],
    [3, 7, 9],
  ]);
  video.negotiate("jpeg");
  expect(packets.at(-1)).toEqual(capture(9));
  expect(stopped).toBe(1);
});

it("restarts on resize, pauses all encoding while hidden and tries the next encoder even for a single still", () => {
  const packets: Buffer[] = [];
  let closed = 0;
  let fail: () => void = () => {};

  const video = new DesktopVideo(
    (packet) => packets.push(Buffer.from(packet)),
    () => 0,
    () => [
      ({ failed }) => {
        fail = failed;

        return {
          write: () => {},
          close() {
            closed++;
          },
        };
      },
      ({ frame }) => ({
        write: () => frame(Buffer.of(42)),
        close() {
          closed++;
        },
      }),
    ],
  );

  video.negotiate("h264");
  video.offer(capture(1));
  fail();
  expect(packets).toHaveLength(1);
  expect(packets[0]!.readUInt16BE(5)).toBe(1280);
  video.offer(capture(2, 1279));
  expect(packets[1]!.readUInt16BE(5)).toBe(1279);
  expect(closed).toBe(2);
  video.pause();
  expect(closed).toBe(3);
  video.acknowledge(1);
  video.negotiate("jpeg");
  expect(packets).toHaveLength(2);
});

it("replays a still after codec fallback and refuses to cycle back to a failed encoder", () => {
  const tags: number[] = [];

  const video = new DesktopVideo(
    (packet) => tags.push(packet[0]!),
    () => 1,
    (av1) => [
      ({ frame }) => ({
        write: () => frame(Buffer.of(42), av1 ? 4 : 3),
        close: () => {},
      }),
    ],
  );

  video.negotiate("av1");
  video.offer(capture(1));
  video.negotiate("h264");
  video.negotiate("av1");
  video.acknowledge(1);
  video.offer(capture(2));
  video.negotiate("jpeg");
  video.negotiate("h264");
  expect(tags).toEqual([4, 3, 3, 1]);
  video.pause();
});

it("keeps the current stream active while switching to the capture rate and discards the warm-up picture", () => {
  let now = 1;
  let closed = 0;
  let ready: (() => void) | undefined;
  const ids: number[] = [];
  const pictures: number[] = [];

  const video = new DesktopVideo(
    (packet) => {
      if (packet[0] === 6) return;
      ids.push(Buffer.from(packet).readUInt32BE(1));
      pictures.push(packet.at(-1)!);
    },
    () => now,
    () => [
      ({ frame, prewarm }) => {
        let starting = prewarm;

        return {
          canPrewarm: true,
          write(jpeg) {
            const marker = jpeg.at(-1)!;

            if (starting) {
              starting = false;
              ready = () => frame(Buffer.of(marker), 4);
            } else frame(Buffer.of(marker), 4);
          },
          close() {
            closed++;
          },
        };
      },
    ],
  );

  video.negotiate("av1");

  // A 15 fps feed against the 60 fps the first encoder was told.
  for (let i = 0; i < 100; i++) {
    if (ready) break;
    video.offer(capture(i));
    now += 67;
    video.acknowledge(ids.shift()!);
  }

  video.offer(capture(90));
  expect(pictures.at(-1)).toBe(90);
  expect(closed).toBe(0);
  ready?.();
  expect(closed).toBe(1);
  video.offer(capture(91));
  expect(pictures.slice(-2)).toEqual([90, 91]);
  video.pause();
  expect(closed).toBe(2);
});

it("routes keyframe requests, bare acknowledgements and ping timing, and answers pings with stats", () => {
  let now = 0;
  let starts = 0;
  const written: number[] = [];
  const messages: unknown[] = [];

  const viewers = new DesktopViewers(
    { input: () => {}, stream: () => {}, changed: () => {} },
    () => now,
    () => [
      ({ frame }) => {
        starts++;

        return {
          write: (jpeg) => {
            written.push(now);
            frame(Buffer.of(jpeg.at(-1)!));
          },
          close: () => {},
        };
      },
    ],
  );

  const connection = viewers.join((message) => {
    if (message instanceof Uint8Array) connection.receive(Buffer.from(message).readUInt32BE(1));
    else messages.push(message);
  }, false);

  viewers.capture("screencopy");
  connection.receive({ type: "video", codec: "h264" });
  connection.receive({ type: "visible", enabled: true });

  for (let i = 0; i < 60; i++) {
    viewers.emit(capture(i % 30));
    now += 1000 / 60;
  }

  connection.receive({ type: "keyframe" });
  expect(starts).toBe(2);
  connection.receive({ type: "ping", time: 5, decodeMs: 50, paintMs: 2 });
  expect(messages.at(-1)).toEqual({
    type: "pong",
    time: 5,
    stats: {
      captureFps: 60,
      encodeFps: 61,
      bitrateKbps: 3000,
      window: 6,
      reduced: false,
      capturePath: "screencopy",
      queueMs: 0,
    },
  });

  // A viewer that decodes slower than capture gets pictures no faster than it decodes.
  written.length = 0;

  for (let i = 0; i < 60; i++) {
    viewers.emit(capture(100 + (i % 30)));
    now += 1000 / 60;
  }

  expect(written.length).toBeGreaterThanOrEqual(15);
  expect(written.length).toBeLessThanOrEqual(21);
  connection.leave();
});

it("sends a sharpening still only to the viewer that asked for stills", () => {
  vi.useFakeTimers();
  let now = 0;

  const advance = (ms: number) => {
    for (let i = 0; i < ms; i++) {
      now++;
      vi.advanceTimersByTime(1);
    }
  };

  const stills = new Map<string, number>();

  const viewers = new DesktopViewers(
    { input: () => {}, stream: () => {}, changed: () => {} },
    () => now,
    () => [
      ({ frame }) => ({
        maxBitrate: 6000,
        write: () => frame(Buffer.of(0)),
        close: () => {},
      }),
    ],
  );

  const join = (name: string, optIn: boolean) => {
    const connection = viewers.join((message) => {
      if (!(message instanceof Uint8Array)) return;

      if (message[0] === 7) stills.set(name, (stills.get(name) ?? 0) + 1);
      connection.receive(Buffer.from(message).readUInt32BE(1));
    }, true);

    connection.receive(
      optIn ? { type: "video", codec: "h264", stills: true } : { type: "video", codec: "h264" },
    );
    connection.receive({ type: "visible", enabled: true });

    return connection;
  };

  const current = join("current", true);
  const old = join("old", false);
  viewers.emit(capture(1));
  advance(1000);
  viewers.emit(capture(1));
  advance(1000);
  expect(Object.fromEntries(stills)).toEqual({ current: 1 });
  current.leave();
  old.leave();
  vi.useRealTimers();
});
