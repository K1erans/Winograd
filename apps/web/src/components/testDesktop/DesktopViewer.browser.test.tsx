import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { DesktopInput, DesktopSession } from "@t3tools/contracts/testDesktop";
import { ConfirmDialogHost } from "~/components/ConfirmDialogHost";
import {
  releaseConfirmDialogContainer,
  requestConfirmDialog,
  resetConfirmDialogForTests,
} from "~/confirmDialog";
import { DesktopScreen } from "./DesktopScreen";
import { DeviceDesktop } from "./DeviceDesktop";
import { DesktopKeyboard } from "./DesktopKeyboard";
import { CaptureReview } from "./CaptureReview";
import {
  createDesktopViewer,
  type DesktopViewerState,
} from "@t3tools/client-runtime/test-desktop/viewer";
import { DesktopStreamStats } from "./DesktopStreamStats";
import { act, fakeTimers, render, stubGlobal } from "../../../test/render";
import { useDesktopWindow } from "./useDesktopWindow";

// These tests drive stubbed sockets and decoders, which a stream worker can't see; without
// Worker the viewer runs the same stream session on the main thread.
const mainThreadStream = () => stubGlobal("Worker", undefined);

it("drops spectator and stale input after a handoff or reconnect", async () => {
  await using _screen = await render(<canvas data-testid="screen" tabIndex={0} />);
  const canvas = document.querySelector("canvas");

  if (!canvas) throw new Error("Missing desktop canvas");
  const sent: unknown[] = [];
  let opened = Promise.withResolvers<Socket>();

  class Socket {
    static OPEN = 1;
    readyState = 1;
    onmessage?: (event: { data: string }) => void;
    readonly url: string;
    constructor(url: string) {
      this.url = url;
      opened.resolve(this);
    }
    control(owner: string, generation: number) {
      this.onmessage?.({
        data: JSON.stringify({ type: "control", viewer: "me", owner, generation }),
      });
    }
    send(data: string) {
      sent.push(JSON.parse(data));
    }
    close() {}
  }

  using _socket = stubGlobal("WebSocket", Socket);
  using _worker = mainThreadStream();

  const viewer = createDesktopViewer({
    canvas,
    access: async () => "ws://host/desktop",
    onState: () => {},
    onError: () => {},
  });

  try {
    const first = await opened.promise;
    first.control("me", 1);
    viewer.input({ type: "key", code: "ControlLeft", down: true });
    const transfer = viewer.prepareTransfer();
    first.control("other", 2);
    viewer.input({ type: "text", text: "private" });
    opened = Promise.withResolvers<Socket>();
    viewer.reconnect();
    first.control("me", 3);
    viewer.input({ type: "text", text: "stale" });
    const second = await opened.promise;
    expect(new URL(second.url).searchParams.get("watch")).toBe("1");
    second.control("me", 4);
    transfer({ type: "paste", text: "sensitive" });
    viewer.input({ type: "text", text: "new" });
    expect(sent).toEqual([
      { type: "key", code: "ControlLeft", down: true, generation: 1 },
      { type: "text", text: "new", generation: 4 },
    ]);
  } finally {
    viewer.dispose();
  }
});

it("keeps the recording available for saving until the composer accepts it", async () => {
  const file = new File(["capture"], "desktop.webm", { type: "video/webm" });
  let attempts = 0;
  let dismissed = false;

  await using _screen = await render(
    <CaptureReview
      file={file}
      dismiss={() => {
        dismissed = true;
      }}
      onAttachFile={async (read, accepted) => {
        expect(await read()).toBe(file);

        if (++attempts === 2) accepted?.();
      }}
    />,
  );

  const attach = page.getByRole("button", { name: "Attach to thread" });
  await attach.click();
  expect(dismissed).toBe(false);
  await attach.click();
  expect(dismissed).toBe(true);
});

it("ends device control, clears pixels and never reuses a grant when sharing ends", async () => {
  await using _screen = await render(<canvas tabIndex={0} />);
  const canvas = document.querySelector("canvas");

  if (!canvas) throw new Error("Missing desktop canvas");
  const opened = Promise.withResolvers<Socket>();
  const sent: unknown[] = [];
  let requests = 0;
  let ended = false;
  let oversized = false;

  class Socket {
    static OPEN = 1;
    readyState = 1;
    onclose?: () => void;
    onmessage?: (event: { data: string }) => void;
    constructor() {
      opened.resolve(this);
    }
    send(data: string) {
      sent.push(JSON.parse(data));
    }
    close() {}
  }

  using _socket = stubGlobal("WebSocket", Socket);
  using _worker = mainThreadStream();

  const viewer = createDesktopViewer({
    canvas,
    access: async () => {
      requests++;

      return "ws://host/device-ticket";
    },
    onState: () => {},
    onError: () => {},
    device: {
      disconnect: () => {
        ended = true;
      },
      textLimit: () => {
        oversized = true;
      },
    },
  });

  try {
    const socket = await opened.promise;

    const grant = {
      data: JSON.stringify({ type: "control", viewer: "me", owner: "me", generation: 1 }),
    };

    socket.onmessage?.(grant);
    viewer.input({ type: "text", text: "x".repeat(257) });
    expect(oversized).toBe(true);
    viewer.input({ type: "text", text: "hello" });
    viewer.input({ type: "copy" });
    const ctx = canvas.getContext("2d");

    if (!ctx) throw new Error("Missing canvas context");
    ctx.fillStyle = "red";
    ctx.fillRect(0, 0, 1, 1);
    socket.onclose?.();
    socket.onmessage?.(grant);
    viewer.input({ type: "text", text: "late" });
    viewer.reconnect();
    expect(ended).toBe(true);
    expect(requests).toBe(1);
    expect(ctx.getImageData(0, 0, 1, 1).data[0]).toBe(0);
    expect(sent).toEqual([{ type: "text", text: "hello", generation: 1 }]);
  } finally {
    viewer.dispose();
  }
});

vi.mock("~/state/testDesktop", () => ({
  desktopUrl: async (_host: string, id: string) => "ws://fixture/" + id,
}));

it("requires approval and an explicit connection to the displayed host monitor", async () => {
  const requests: unknown[] = [];
  const id = "device-bdc6938e-41c0-4bdb-933c-26dc9c0e3bc3";
  const opened = Promise.withResolvers<string>();
  let switchedTabs = false;
  let trusted = false;
  let closed = false;

  class Socket {
    constructor(url: string) {
      opened.resolve(url);
    }
    close() {
      closed = true;
    }
  }

  using _socket = stubGlobal("WebSocket", Socket);
  using _worker = mainThreadStream();

  await using _screen = await render(
    <DeviceDesktop
      host="Fixture"
      environmentId={EnvironmentId.make("local")}
      pending={false}
      error={null}
      run={async (action) => {
        requests.push(action);
        const device = { code: "123456", display: "eDP-1", detail: "" };

        if (action.kind === "deviceAccess") return { device: { ...device, status: "busy" } };

        if (action.kind === "deviceConnect") {
          if (!switchedTabs) {
            switchedTabs = true;
            document.dispatchEvent(new Event("visibilitychange"));
          }

          return { id };
        }

        return { device: { ...device, status: trusted ? "ready" : "approval" } };
      }}
    />,
  );

  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await expect.element(page.getByText("Fixture · eDP-1")).toBeVisible();
  await expect.element(page.getByText("123456")).toBeVisible();
  expect(button("Connect").query()).toBeNull();
  await button("Open permissions on host").click();
  trusted = true;
  await button("Check again").click();
  await expect.element(button("Connect")).toBeVisible();
  expect(requests).toEqual([
    { kind: "deviceStatus" },
    { kind: "deviceAccess" },
    { kind: "deviceStatus" },
  ]);
  await button("Connect").click();
  expect(switchedTabs).toBe(true);
  expect(document.querySelector("canvas")).toBeNull();
  await button("Connect").click();
  expect(await opened.promise).toBe("ws://fixture/" + id);
  expect(requests.at(-1)).toEqual({ kind: "deviceConnect", display: "eDP-1" });
  expect(button("Desktop tools").query()).toBeNull();
  await button("Disconnect").click();
  await expect.element(page.getByText("Device Desktop disconnected.")).toBeVisible();
  expect(closed).toBe(true);
  expect(document.querySelector("canvas")).toBeNull();
});

// A 31x24 picture with a 9-byte header. AVC keyframes carry an SPS and an IDR slice.
function videoPacket(tag: number, id: number, payload: readonly number[]) {
  const packet = new Uint8Array(9 + payload.length);
  const header = new DataView(packet.buffer);
  header.setUint8(0, tag);
  header.setUint32(1, id);
  header.setUint16(5, 31);
  header.setUint16(7, 24);
  packet.set(payload, 9);

  return packet.buffer;
}

const avcKey = (id: number) =>
  videoPacket(3, id, [0, 0, 1, 0x67, 0x42, 0xe0, 0x1e, 0, 0, 1, 0x65, 1]);

const av1Key = (id: number) => videoPacket(4, id, [0x12, 0, 0x0a]);
const av1Delta = (id: number) => videoPacket(5, id, [0x12, 0, 0x32]);

function picture(color: string, width: number, height: number, timestamp: number) {
  const source = document.createElement("canvas");
  source.width = width;
  source.height = height;
  const ctx = source.getContext("2d")!;
  ctx.fillStyle = color;
  ctx.fillRect(0, 0, width, height);

  return new VideoFrame(source, { timestamp });
}

// A WebCodecs decoder that records chunks and lets the test produce output and errors.
function fakeDecoders({ hardwareAV1 = true } = {}) {
  const decoders: FakeDecoder[] = [];

  class FakeDecoder {
    state: CodecState = "unconfigured";
    codec = "";
    readonly chunks: { type: string; timestamp: number }[] = [];
    readonly init: VideoDecoderInit;
    static isConfigSupported(config: VideoDecoderConfig) {
      return Promise.resolve({
        supported: hardwareAV1 || config.hardwareAcceleration !== "prefer-hardware",
      });
    }
    constructor(init: VideoDecoderInit) {
      this.init = init;
      decoders.push(this);
    }
    configure({ codec }: VideoDecoderConfig) {
      this.codec = codec;
      this.state = "configured";
    }
    decode(chunk: EncodedVideoChunk) {
      this.chunks.push({ type: chunk.type, timestamp: chunk.timestamp });
    }
    fail() {
      this.state = "closed";
      this.init.error(new DOMException("Decoding failed", "EncodingError"));
    }
    close() {
      this.state = "closed";
    }
  }

  return { FakeDecoder, decoders };
}

async function openVideoViewer(
  canvas: HTMLCanvasElement,
  Decoder: ReturnType<typeof fakeDecoders>["FakeDecoder"],
) {
  const stack = new DisposableStack();
  const sent: unknown[] = [];
  const states: DesktopViewerState[] = [];
  const opened = Promise.withResolvers<Socket>();

  class Socket {
    static OPEN = 1;
    readyState = 1;
    onopen?: () => void;
    onmessage?: (event: { data: ArrayBuffer | string }) => void;
    constructor() {
      opened.resolve(this);
    }
    send(data: string) {
      sent.push(JSON.parse(data));
    }
    close() {}
  }

  stack.use(stubGlobal("WebSocket", Socket));
  stack.use(stubGlobal("VideoDecoder", Decoder));
  stack.use(mainThreadStream());

  const viewer = createDesktopViewer({
    canvas,
    video: true,
    access: async () => "ws://host/desktop",
    onState: (state) => states.push(state),
    onError: () => {},
  });

  stack.defer(() => viewer.dispose());

  const socket = await opened.promise;
  socket.onopen?.();
  await vi.waitFor(() =>
    expect(sent).toContainEqual({ type: "video", codec: expect.any(String), stills: true }),
  );

  const receive = (data: ArrayBuffer | string) => socket.onmessage?.({ data });

  return { sent, states, receive, viewer, [Symbol.dispose]: () => stack.dispose() };
}

it("acknowledges video on receipt and paints only the latest frame once per refresh", async () => {
  await using _screen = await render(<canvas data-testid="video" />);
  const canvas = document.querySelector("canvas");

  if (!canvas) throw new Error("Missing canvas");
  using _timers = fakeTimers();
  const { FakeDecoder, decoders } = fakeDecoders();
  using stream = await openVideoViewer(canvas, FakeDecoder);
  const { sent, receive } = stream;
  expect(sent).toContainEqual({ type: "video", codec: "av1", stills: true });

  receive(avcKey(9));
  expect(sent.at(-1)).toBe(9);
  expect(decoders[0]?.chunks).toEqual([{ type: "key", timestamp: 9 }]);
  receive(Uint8Array.of(6).buffer);
  receive(videoPacket(3, 10, [0, 0, 1, 0x41, 1]));
  expect(sent.at(-1)).toEqual({ type: "ack", frame: 10, deliveryMs: expect.any(Number) });
  // A packet without a picture is acknowledged and skipped.
  receive(videoPacket(3, 11, []));
  expect(sent.at(-1)).toBe(11);

  const superseded = picture("red", 32, 24, 9);
  decoders[0]?.init.output(superseded);
  decoders[0]?.init.output(picture("blue", 16, 12, 10));
  expect(superseded.codedWidth).toBe(0);
  expect(canvas.width).not.toBe(31);
  vi.advanceTimersToNextFrame();
  expect(canvas.width).toBe(31);
  expect(canvas.getContext("2d")!.getImageData(30, 23, 1, 1).data[2]).toBe(255);
  vi.advanceTimersByTime(2000);
  expect(sent.at(-1)).toEqual({
    type: "ping",
    time: expect.any(Number),
    decodeMs: expect.any(Number),
    paintMs: expect.any(Number),
  });
  expect(sent).not.toContainEqual({ type: "video", codec: "h264" });

  receive(JSON.stringify({ type: "control", viewer: "me", owner: "me", generation: 1 }));
  const box = canvas.getBoundingClientRect();
  canvas.dispatchEvent(
    new PointerEvent("pointermove", {
      clientX: box.right,
      clientY: box.bottom,
      pointerType: "mouse",
    }),
  );
  // A move goes out on the next animation frame.
  vi.advanceTimersToNextFrame();
  expect(sent.at(-1)).toMatchObject({ type: "pointer", x: 30, y: 23 });
});

it("recovers from a decoder error on the same codec and downgrades only after repeated failures", async () => {
  await using _screen = await render(<canvas data-testid="video" />);
  const canvas = document.querySelector("canvas");

  if (!canvas) throw new Error("Missing canvas");
  const { FakeDecoder, decoders } = fakeDecoders();
  using stream = await openVideoViewer(canvas, FakeDecoder);
  const { sent, receive } = stream;
  let start = sent.length;

  receive(av1Key(1));
  decoders[0]?.init.output(picture("red", 31, 24, 1));
  receive(av1Delta(2));
  decoders[0]?.fail();
  receive(av1Delta(3));
  receive(av1Key(4));
  expect(sent.slice(start)).toEqual([1, 2, { type: "keyframe" }, 3, 4]);
  expect(decoders[1]?.codec).toBe("av01.0.09M.08");
  expect(decoders[1]?.chunks).toEqual([{ type: "key", timestamp: 4 }]);
  decoders[1]?.init.output(picture("red", 31, 24, 4));

  // Two failures on fresh keyframes give up the codec.
  decoders[1]?.fail();
  receive(av1Key(5));
  decoders[2]?.fail();
  start = sent.length;
  receive(av1Key(6));
  decoders[3]?.fail();
  expect(sent.slice(start)).toEqual([6, { type: "video", codec: "h264" }]);

  // A server that ignores the request falls back after a bounded wait.
  using _timers = fakeTimers();
  start = sent.length;
  receive(avcKey(7));
  decoders[4]?.fail();
  receive(videoPacket(3, 8, [0, 0, 1, 0x41, 1]));
  expect(decoders[4]?.chunks).toEqual([{ type: "key", timestamp: 7 }]);
  vi.advanceTimersByTime(2000);
  expect(sent.slice(start)).toEqual([7, { type: "keyframe" }, 8, { type: "video", codec: "jpeg" }]);
});

it("acknowledges on receipt behind a slow decoder until a server without stats answers a ping", async () => {
  await using _screen = await render(<canvas data-testid="video" />);
  const canvas = document.querySelector("canvas");

  if (!canvas) throw new Error("Missing canvas");
  using _timers = fakeTimers();
  const { FakeDecoder, decoders } = fakeDecoders();
  using stream = await openVideoViewer(canvas, FakeDecoder);
  const { sent, receive } = stream;
  const start = sent.length;

  const stats = {
    captureFps: 60,
    encodeFps: 60,
    bitrateKbps: 3000,
    window: 8,
    reduced: false,
    capturePath: null,
    queueMs: 4,
  };

  // A current server paces from the ping's decode time and reads a held ack as link delay.
  receive(av1Key(1));

  for (let id = 2; id <= 24; id++) {
    if (id === 12) receive(JSON.stringify({ type: "pong", time: 0, stats }));
    vi.advanceTimersByTime(30);
    receive(av1Delta(id));
    expect(sent.at(-1)).toBe(id);
  }

  expect(sent.slice(start).filter(Number.isInteger)).toEqual(
    Array.from({ length: 24 }, (_, i) => i + 1),
  );
  expect(decoders).toHaveLength(1);
  expect(decoders[0]?.chunks).toHaveLength(24);
  expect(sent).not.toContainEqual({ type: "keyframe" });
  expect(JSON.stringify(sent).match(/"codec"/g)).toHaveLength(1);
});

it("holds acknowledgements behind a slow decoder against a server without stats, keeping the codec", async () => {
  await using _screen = await render(<canvas data-testid="video" />);
  const canvas = document.querySelector("canvas");

  if (!canvas) throw new Error("Missing canvas");
  using _timers = fakeTimers();
  const { FakeDecoder, decoders } = fakeDecoders();
  using stream = await openVideoViewer(canvas, FakeDecoder);
  const { sent, receive } = stream;

  // A server that predates stats also predates the decode-rate cap, and sends at capture rate.
  receive(JSON.stringify({ type: "pong", time: 0 }));
  const start = sent.length;
  receive(av1Key(1));

  for (let id = 2; id <= 24; id++) {
    vi.advanceTimersByTime(30);
    receive(av1Delta(id));
  }

  const acks = () => sent.slice(start).filter(Number.isInteger);
  const held = acks().length;
  expect(held).toBe(6);
  expect(decoders).toHaveLength(1);
  expect(decoders[0]?.chunks).toHaveLength(24);

  // Each decoded picture releases one held acknowledgement, oldest first.
  decoders[0]?.init.output(picture("red", 31, 24, 1));
  expect(acks()).toEqual(Array.from({ length: held + 1 }, (_, i) => i + 1));
  expect(sent).not.toContainEqual({ type: "keyframe" });
  expect(JSON.stringify(sent).match(/"codec"/g)).toHaveLength(1);
});

it("gives up a codec whose decoder keeps failing between keyframes", async () => {
  await using _screen = await render(<canvas data-testid="video" />);
  const canvas = document.querySelector("canvas");

  if (!canvas) throw new Error("Missing canvas");
  using _timers = fakeTimers();
  const { FakeDecoder, decoders } = fakeDecoders();
  using stream = await openVideoViewer(canvas, FakeDecoder);
  const { sent, receive } = stream;

  // Every keyframe decodes and every delta after it fails.
  for (let cycle = 0; cycle < 6; cycle++) {
    receive(av1Key(cycle * 2 + 1));
    decoders.at(-1)?.init.output(picture("red", 31, 24, cycle * 2 + 1));
    vi.advanceTimersByTime(500);
    receive(av1Delta(cycle * 2 + 2));
    decoders.at(-1)?.fail();
  }

  expect(sent).toContainEqual({ type: "video", codec: "h264" });
});

it("asks for a keyframe on resume without risking the codec", async () => {
  await using _screen = await render(<canvas data-testid="video" />);
  const canvas = document.querySelector("canvas");

  if (!canvas) throw new Error("Missing canvas");
  using _timers = fakeTimers();
  const { FakeDecoder, decoders } = fakeDecoders();
  using stream = await openVideoViewer(canvas, FakeDecoder);
  const { sent, receive, viewer } = stream;

  receive(av1Key(1));
  decoders[0]?.init.output(picture("red", 31, 24, 1));
  viewer.visible(false);
  viewer.visible(true);
  expect(sent.at(-1)).toEqual({ type: "keyframe" });

  // A slow capture restart: deltas wait for the keyframe, however long it takes.
  receive(av1Delta(2));
  vi.advanceTimersByTime(5000);
  receive(av1Key(3));
  expect(decoders.at(-1)?.chunks).toEqual([{ type: "key", timestamp: 3 }]);
  expect(JSON.stringify(sent).match(/"codec"/g)).toHaveLength(1);
});

it("paints JPEGs that arrive faster than they decode", async () => {
  await using _screen = await render(<canvas data-testid="video" />);
  const canvas = document.querySelector("canvas");

  if (!canvas) throw new Error("Missing canvas");
  const { FakeDecoder } = fakeDecoders();
  using stream = await openVideoViewer(canvas, FakeDecoder);
  const { receive } = stream;
  const decodeImage = globalThis.createImageBitmap.bind(globalThis);
  const decodes: Array<(image: ImageBitmap) => void> = [];

  const bitmap = async (color: string) => {
    const frame = picture(color, 31, 24, 0);

    try {
      return await decodeImage(frame);
    } finally {
      frame.close();
    }
  };

  using _bitmaps = stubGlobal("createImageBitmap", () => {
    const { promise, resolve } = Promise.withResolvers<ImageBitmap>();
    decodes.push(resolve);

    return promise;
  });

  using _timers = fakeTimers();

  const settle = async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
    vi.advanceTimersToNextFrame();
  };

  const pixel = () =>
    Array.from(canvas.getContext("2d")!.getImageData(30, 23, 1, 1).data.slice(0, 3));

  const jpeg = Uint8Array.of(1, 0xff, 0xd8, 0xff, 0xd9);
  receive(jpeg.slice().buffer);
  receive(jpeg.slice().buffer);
  decodes[0]?.(await bitmap("blue"));
  await settle();
  expect(pixel()).toEqual([0, 0, 255]);
  receive(jpeg.slice().buffer);
  decodes[1]?.(await bitmap("lime"));
  await settle();
  expect(pixel()).toEqual([0, 255, 0]);
});

it("offers H.264 when the browser would decode AV1 in software", async () => {
  await using _screen = await render(<canvas data-testid="video" />);
  const canvas = document.querySelector("canvas");

  if (!canvas) throw new Error("Missing canvas");

  using _capabilities = vi.spyOn(navigator.mediaCapabilities, "decodingInfo").mockResolvedValue({
    supported: true,
    smooth: true,
    powerEfficient: false,
    keySystemAccess: null,
  });

  const { FakeDecoder } = fakeDecoders({ hardwareAV1: false });
  using stream = await openVideoViewer(canvas, FakeDecoder);
  expect(stream.sent).toContainEqual({ type: "video", codec: "h264", stills: true });
});

it("paints a sharpening still once, without touching the video decoder", async () => {
  await using _screen = await render(<canvas data-testid="video" />);
  const canvas = document.querySelector("canvas");

  if (!canvas) throw new Error("Missing canvas");
  const { FakeDecoder, decoders } = fakeDecoders();
  using stream = await openVideoViewer(canvas, FakeDecoder);
  const { sent, receive } = stream;

  // Each still's decode finishes when the test supplies its picture.
  const decodeImage = globalThis.createImageBitmap.bind(globalThis);

  const bitmap = async (color: string) => {
    const frame = picture(color, 16, 12, 0);

    try {
      return await decodeImage(frame);
    } finally {
      frame.close();
    }
  };

  const decodes: Array<{ blob: Blob; done: (image: ImageBitmap) => void }> = [];

  using _bitmaps = stubGlobal("createImageBitmap", (blob: Blob) => {
    const { promise, resolve } = Promise.withResolvers<ImageBitmap>();
    decodes.push({ blob, done: resolve });

    return promise;
  });

  using _timers = fakeTimers();

  const settle = async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
    vi.advanceTimersToNextFrame();
  };

  const pixel = () =>
    Array.from(canvas.getContext("2d")!.getImageData(30, 23, 1, 1).data.slice(0, 3));

  const blue = [0, 0, 255];
  const jpeg = [0xff, 0xd8, 0xff, 0xd9];

  // A still before any video paints, scaled to the header's size.
  receive(videoPacket(7, 1, jpeg));
  expect(sent.at(-1)).toBe(1);
  expect(decodes[0]?.blob.size).toBe(4);
  decodes[0]?.done(await bitmap("blue"));
  await settle();
  expect(canvas.width).toBe(31);
  expect(pixel()).toEqual(blue);

  receive(av1Key(2));
  decoders[0]?.init.output(picture("red", 31, 24, 2));
  vi.advanceTimersToNextFrame();
  receive(videoPacket(7, 3, jpeg));
  expect(sent.at(-1)).toBe(3);
  decodes[1]?.done(await bitmap("blue"));
  await settle();
  expect(pixel()).toEqual(blue);

  // The next delta decodes on the same decoder, with no keyframe request or downgrade.
  receive(av1Delta(4));
  expect(decoders).toHaveLength(1);
  expect(decoders[0]?.chunks).toEqual([
    { type: "key", timestamp: 2 },
    { type: "delta", timestamp: 4 },
  ]);

  // A still overtaken by newer video is dropped.
  receive(videoPacket(7, 5, jpeg));
  receive(av1Delta(6));
  decodes[2]?.done(await bitmap("lime"));
  await settle();
  expect(pixel()).toEqual(blue);

  // Malformed and zero-size stills are acknowledged and ignored.
  receive(videoPacket(7, 7, []));
  const zero = new Uint8Array(videoPacket(7, 8, jpeg));
  zero.fill(0, 5, 9);
  receive(zero.buffer);
  expect(sent.slice(-2)).toEqual([7, 8]);
  expect(decodes).toHaveLength(3);
  expect(sent).not.toContainEqual({ type: "keyframe" });
  expect(JSON.stringify(sent).match(/"codec"/g)).toHaveLength(1);
});

it("reports an idle stream and shows the server's stats in the diagnostics overlay", async () => {
  await using _screen = await render(<canvas data-testid="video" />);
  const canvas = document.querySelector("canvas");

  if (!canvas) throw new Error("Missing canvas");
  const { FakeDecoder } = fakeDecoders();
  using stream = await openVideoViewer(canvas, FakeDecoder);
  const { states, receive } = stream;

  const stats = {
    captureFps: 0,
    encodeFps: 0,
    bitrateKbps: 2400,
    window: 8,
    reduced: false,
    capturePath: "screencopy",
    queueMs: 4,
  };

  receive(JSON.stringify({ type: "control", viewer: "me", owner: null, generation: 1 }));
  receive(JSON.stringify({ type: "pong", time: 0, stats: { ...stats, captureFps: "60" } }));
  expect(states.at(-1)).toMatchObject({
    idle: true,
    frameAgeMs: null,
    diagnostics: { server: null },
  });
  receive(JSON.stringify({ type: "pong", time: 0 }));
  expect(states.at(-1)?.diagnostics?.server).toBeNull();
  receive(JSON.stringify({ type: "pong", time: 0, stats }));
  const idle = states.at(-1);
  expect(idle).toMatchObject({ idle: true, diagnostics: { server: stats } });

  if (!idle) throw new Error("Missing viewer state");
  await using _stats = await render(<DesktopStreamStats state={{ ...idle, codec: "AV1" }} />);
  const line = page.getByRole("button", { name: "idle" });
  await expect.element(line).toBeVisible();
  expect(page.getByText("screencopy").query()).toBeNull();
  await line.click();
  await expect.element(page.getByText("screencopy")).toBeVisible();
  await expect.element(page.getByText("2,400 kb/s")).toBeVisible();
});

it("confirms remote revocation and refreshes desktop approvals without connecting", async () => {
  const requests: unknown[] = [];
  const id = "a".repeat(64);

  await using _screen = await render(
    <DeviceDesktop
      host="Fixture"
      environmentId={EnvironmentId.make("local")}
      pending={false}
      error={null}
      run={async (action) => {
        requests.push(action);
        const device = { code: "", display: "fixture", detail: "" };

        return action.kind === "deviceStatus"
          ? {
              device: {
                ...device,
                status: "ready",
                clients: [{ id, name: "Laptop", current: true }],
              },
            }
          : { device: { ...device, status: "disabled" } };
      }}
    />,
  );

  const revoke = page.getByRole("button", { name: "Revoke access" });
  await expect.element(page.getByText("Laptop · This device")).toBeVisible();
  await revoke.click();
  await page.getByRole("button", { name: "Cancel" }).click();
  expect(requests).toHaveLength(1);
  await revoke.click();
  await revoke.click();
  await expect.element(page.getByText("Trusted desktop clients")).not.toBeInTheDocument();
  expect(requests).toEqual([{ kind: "deviceStatus" }, { kind: "deviceRevoke", id }]);
});

it("sends the desktop decision only after the approver submits the requesting device code", async () => {
  const requests: unknown[] = [];
  const id = "868140ec-422c-4e7a-bf79-395138ccb846";

  await using _screen = await render(
    <DeviceDesktop
      host="Fixture"
      environmentId={EnvironmentId.make("local")}
      pending={false}
      error={null}
      run={async (action) => {
        requests.push(action);

        return {
          device: {
            status: "ready",
            display: "fixture",
            code: "",
            detail: "",
            requests: action.kind === "deviceStatus" ? [{ id, name: "Phone" }] : [],
          },
        };
      }}
    />,
  );

  const code = page.getByRole("textbox", { name: "Client code" });
  await code.fill("1234-5678-ABCD");
  expect(requests).toEqual([{ kind: "deviceStatus" }]);
  await page.getByRole("button", { name: "Approve access" }).click();
  await expect.element(page.getByText("Desktop access requests (0)")).toBeVisible();
  expect(requests.at(-1)).toEqual({ kind: "deviceApprove", id, code: "1234-5678-ABCD" });
});

it("shows a pending remote request separately from local approval and never starts a stream", async () => {
  const actions: string[] = [];

  await using _screen = await render(
    <DeviceDesktop
      host="Fixture"
      environmentId={EnvironmentId.make("local")}
      pending={false}
      error={null}
      run={async ({ kind }) => {
        actions.push(kind);
        const pending = kind === "deviceRequest";

        return {
          device: {
            status: "approval",
            display: "fixture",
            detail: "",
            remote: pending ? "pending" : "available",
            code: pending ? "1111-2222-3333" : "fixture",
          },
        };
      }}
    />,
  );

  await page.getByRole("button", { name: "Request remote approval" }).click();
  await expect.element(page.getByText("1111-2222-3333")).toBeVisible();
  expect(page.getByRole("button", { name: "Open permissions on host" }).query()).toBeNull();
  expect(actions).toEqual(["deviceStatus", "deviceRequest"]);
});

it("takes control without a remote click, locks system keys only in full screen and types from the soft keyboard", async () => {
  const sent: { type: string }[] = [];
  const opened = Promise.withResolvers<Socket>();
  const lock = vi.fn(async () => {});
  const unlock = vi.fn();

  class Socket {
    static OPEN = 1;
    readyState = 1;
    onclose?: () => void;
    onmessage?: (event: { data: string }) => void;
    constructor() {
      opened.resolve(this);
    }
    control(owner: string | null, generation: number) {
      this.onmessage?.({
        data: JSON.stringify({ type: "control", viewer: "me", owner, generation }),
      });
    }
    send(data: string) {
      sent.push(JSON.parse(data));
    }
    close() {}
  }

  using _socket = stubGlobal("WebSocket", Socket);
  using _worker = mainThreadStream();
  Object.defineProperty(navigator, "keyboard", { value: { lock, unlock }, configurable: true });
  using _keyboard = { [Symbol.dispose]: () => Reflect.deleteProperty(navigator, "keyboard") };

  // SAFETY: DesktopScreen reads only these fields of its session.
  const session = {
    id: "bdc6938e-41c0-4bdb-933c-26dc9c0e3bc3",
    name: "Fixture",
    build: "1",
    log: "",
    width: 1600,
    height: 900,
  } as DesktopSession;

  await using _screen = await render(
    <DesktopScreen
      session={session}
      environmentId={EnvironmentId.make("local")}
      visible
      onAttachFile={undefined}
      onCapture={() => {}}
      onManage={() => {}}
    />,
  );

  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const canvas = page.getByLabelText("Desktop screen");
  const screen = document.querySelector("canvas")!;
  await expect.element(page.getByText("Connecting…")).toBeVisible();
  expect(button("Disconnected · Reconnect").query()).toBeNull();
  expect([screen.width, screen.height]).toEqual([1600, 900]);

  const socket = await opened.promise;
  socket.control(null, 1);
  await button("Take control").click();
  socket.control("me", 2);
  await expect.element(canvas).toHaveFocus();
  expect(sent.filter((message) => message.type === "pointer")).toEqual([]);

  await button("Full screen").click();
  await vi.waitFor(() => expect(lock).toHaveBeenCalledTimes(1));
  socket.control("other", 3);
  await vi.waitFor(() => expect(unlock).toHaveBeenCalledTimes(1));
  socket.control("me", 4);
  await vi.waitFor(() => expect(lock).toHaveBeenCalledTimes(2));
  await document.exitFullscreen();
  await vi.waitFor(() => expect(unlock).toHaveBeenCalledTimes(2));
  await expect.element(canvas).toHaveFocus();

  await button("Keyboard").click();
  const field = page.getByRole("textbox", { name: "Type on the desktop" });
  await expect.element(field).toHaveFocus();
  sent.length = 0;
  await userEvent.keyboard("hi");
  await button("Ctrl").click();
  await expect.element(button("Ctrl")).toHaveAttribute("aria-pressed", "true");
  await userEvent.keyboard("c");
  await button("Esc").click();
  await button("Left arrow").click();
  await expect.element(field).toHaveFocus();
  await expect.element(field).toHaveValue("");
  const key = (code: string, down: boolean) => ({ type: "key", code, down, generation: 4 });
  expect(sent).toEqual([
    { type: "text", text: "h", generation: 4 },
    { type: "text", text: "i", generation: 4 },
    key("ControlLeft", true),
    key("KeyC", true),
    key("KeyC", false),
    key("ControlLeft", false),
    key("Escape", true),
    key("Escape", false),
    key("ArrowLeft", true),
    key("ArrowLeft", false),
  ]);

  socket.onclose?.();
  await expect.element(button("Disconnected · Reconnect")).toBeVisible();
});

it("sends deletes, autocorrect and sticky shortcuts on punctuation from the soft keyboard", async () => {
  const sent: DesktopInput[] = [];
  await using screen = await render(<DesktopKeyboard input={(event) => sent.push(event)} />);
  const field = screen.container.querySelector("textarea")!;
  const ctrl = screen.getByRole("button", { name: "Ctrl", exact: true });

  const input = (inputType: string, data: string | null = null) =>
    field.dispatchEvent(new InputEvent("beforeinput", { inputType, data, cancelable: true }));

  const press = (code: string) => [
    { type: "key", code, down: true },
    { type: "key", code, down: false },
  ];

  const shortcut = (code: string) => [
    { type: "key", code: "ControlLeft", down: true },
    ...press(code),
    { type: "key", code: "ControlLeft", down: false },
  ];

  await expect.element(field).toHaveFocus();
  await userEvent.keyboard("{Delete}");
  input("deleteContentForward");
  input("deleteWordBackward");
  input("deleteWordForward");
  input("insertReplacementText", "word");
  await ctrl.click();
  await userEvent.keyboard(" ");
  await ctrl.click();
  await userEvent.keyboard("-");
  await ctrl.click();
  await userEvent.keyboard("?");
  await ctrl.click();
  await userEvent.keyboard("é");

  expect(sent).toEqual([
    ...press("Delete"),
    ...press("Delete"),
    ...shortcut("Backspace"),
    ...shortcut("Delete"),
    { type: "text", text: "word" },
    ...shortcut("Space"),
    ...shortcut("Minus"),
    ...shortcut("Slash"),
    { type: "text", text: "é" },
  ]);
  await expect.element(ctrl).toHaveAttribute("aria-pressed", "false");
});

it("keeps confirmations working when the pop-out owner unmounts mid-confirm", async () => {
  resetConfirmDialogForTests();
  let open: (() => Promise<Window | null | undefined>) | undefined;
  let hidden = 0;

  function Owner() {
    const desktopWindow = useDesktopWindow(() => {
      hidden++;

      if (desktopWindow.popup) releaseConfirmDialogContainer(desktopWindow.popup.document.body);
    });

    open = () => desktopWindow.open("Desktops");

    return null;
  }

  await using _host = await render(<ConfirmDialogHost />);
  const owner = await render(<Owner />);
  const child = await act(() => open?.());

  if (!child) throw new Error("Pop-out blocked");
  const first = requestConfirmDialog("Delete snapshot?", { container: child.document.body });
  await vi.waitFor(() => expect(child.document.body.textContent).toContain("Delete snapshot?"));
  await owner.unmount();
  expect(child.closed).toBe(true);
  expect(hidden).toBe(1);
  // The pop-out took focus, so the main page paints no frames for Playwright's stability check.
  await vi.waitFor(() =>
    expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain(
      "Delete snapshot?",
    ),
  );
  page
    .getByRole("button", { name: "Cancel" })
    .element()
    .dispatchEvent(new MouseEvent("click", { bubbles: true }));
  expect(await first).toBe(false);
  const next = requestConfirmDialog("Stop desktop?");
  await vi.waitFor(() =>
    expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain("Stop desktop?"),
  );
  page
    .getByRole("button", { name: "Confirm" })
    .element()
    .dispatchEvent(new MouseEvent("click", { bubbles: true }));
  expect(await next).toBe(true);
  await owner[Symbol.asyncDispose]();
});

it("finishes pop-out confirms while the main window gets no animation frames", async () => {
  resetConfirmDialogForTests();
  let open: (() => Promise<Window | null | undefined>) | undefined;

  function Owner() {
    const desktopWindow = useDesktopWindow(() => {});
    open = () => desktopWindow.open("Desktops");

    return null;
  }

  await using _host = await render(<ConfirmDialogHost />);
  // A minimized or covered main window is hidden and runs no animation frames.
  const noFrames = () => 0;
  using _frames = stubGlobal("requestAnimationFrame", noFrames);
  Object.defineProperty(document, "hidden", { configurable: true, value: true });
  using _hidden = { [Symbol.dispose]: () => Reflect.deleteProperty(document, "hidden") };
  await using owner = await render(<Owner />);
  const child = await act(() => open?.());

  if (!child) throw new Error("Pop-out blocked");
  const dialog = () => child.document.querySelector('[data-slot="alert-dialog-popup"]');

  const answer = (name: string) =>
    [...child.document.querySelectorAll("button")]
      .find((button) => button.textContent === name)
      ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));

  const first = requestConfirmDialog("Stop desktop?", { container: child.document.body });
  await vi.waitFor(() => expect(dialog()?.textContent).toContain("Stop desktop?"));
  answer("Cancel");
  expect(await first).toBe(false);
  await vi.waitFor(() => expect(dialog()).toBeNull());
  const next = requestConfirmDialog("Delete snapshot?", { container: child.document.body });
  await vi.waitFor(() => expect(dialog()?.textContent).toContain("Delete snapshot?"));
  answer("Confirm");
  expect(await next).toBe(true);
  await owner.unmount();
  expect(window.requestAnimationFrame).toBe(noFrames);
});
