import { expect, it, vi } from "vite-plus/test";
import {
  createDesktopViewer,
  type DesktopViewer,
} from "@t3tools/client-runtime/test-desktop/viewer";
import { render, stubGlobal } from "../../../test/render";

// The stream worker opens its socket in its own scope, where a page stub can't reach. Each
// test's worker runs the real worker entry behind a socket that talks to the page over a
// BroadcastChannel. Each message it sends records whether the page had said it was blocked.
const fakeSocket = `
const channel = new BroadcastChannel(CHANNEL);
let current;
let streaming;
let blocked = false;
globalThis.WebSocket = class {
  static OPEN = 1;
  readyState = 0;
  constructor(url) {
    current = this;
    channel.postMessage({ type: "connect", url });
    setTimeout(() => {
      this.readyState = 1;
      this.onopen?.();
    });
  }
  send(data) {
    channel.postMessage({ type: "sent", message: JSON.parse(data), blocked });
  }
  close() {
    this.readyState = 3;
  }
};
channel.onmessage = ({ data }) => {
  if (data.type === "blocked") blocked = data.blocked;
  if (data.type === "receive") current?.onmessage?.({ data: data.packet });
  if (data.type === "stream") {
    let left = data.count;
    streaming = setInterval(() => {
      current?.onmessage?.({ data: data.packet.slice(0) });
      if (--left === 0) clearInterval(streaming);
    }, data.everyMs);
  }
};
`;

const RealWorker = globalThis.Worker;

function blobUrl(source: string) {
  return URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
}

interface Sent {
  readonly message: unknown;
  readonly blocked: boolean;
}

type SocketControl =
  | { readonly type: "receive"; readonly packet: ArrayBuffer }
  | {
      readonly type: "stream";
      readonly packet: ArrayBuffer;
      readonly count: number;
      readonly everyMs: number;
    }
  | { readonly type: "blocked"; readonly blocked: boolean };

let channels = 0;

function socketWorker() {
  const name = `desktop-stream-test-${++channels}`;
  const channel = new BroadcastChannel(name);
  const sent: Sent[] = [];
  const connected = Promise.withResolvers<string>();

  channel.onmessage = ({ data }: MessageEvent<{ type: string; url: string } & Sent>) => {
    if (data.type === "connect") connected.resolve(data.url);
    else sent.push({ message: data.message, blocked: data.blocked });
  };

  // Whatever URL the bundler gives the stream worker, load it behind the fake socket.
  class SocketWorker extends RealWorker {
    constructor(url: string | URL) {
      const entry = JSON.stringify(new URL(url, location.href).href);
      super(
        blobUrl(`const CHANNEL = ${JSON.stringify(name)};${fakeSocket}await import(${entry});`),
        {
          type: "module",
        },
      );
    }
  }

  const stub = stubGlobal("Worker", SocketWorker);

  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- A BroadcastChannel takes no target origin.
  const post = (message: SocketControl) => channel.postMessage(message);

  return {
    sent,
    connected: connected.promise,
    receive: (packet: ArrayBuffer) => post({ type: "receive", packet }),
    stream: (packet: ArrayBuffer, count: number, everyMs: number) =>
      post({ type: "stream", packet, count, everyMs }),
    // Posting needs no turn of the page's event loop, so the worker hears this mid-block.
    blocked: (blocked: boolean) => post({ type: "blocked", blocked }),
    [Symbol.dispose]() {
      stub[Symbol.dispose]();
      channel.close();
    },
  };
}

// The page's own socket must stay unused while the worker streams.
function PageSocket() {
  throw new Error("The page opened the media socket");
}

async function jpegPacket(color: string) {
  const source = new OffscreenCanvas(31, 24);
  const ctx = source.getContext("2d")!;
  ctx.fillStyle = color;
  ctx.fillRect(0, 0, 31, 24);

  const jpeg = new Uint8Array(
    await (await source.convertToBlob({ type: "image/jpeg", quality: 1 })).arrayBuffer(),
  );

  const packet = new Uint8Array(1 + jpeg.length);
  packet[0] = 1;
  packet.set(jpeg, 1);

  return packet.buffer;
}

function openViewer(canvas: HTMLCanvasElement) {
  const viewer: DesktopViewer = createDesktopViewer({
    canvas,
    video: true,
    access: async () => "ws://host/desktop",
    onState: () => {},
    onError: () => {},
  });

  return { viewer, [Symbol.dispose]: () => viewer.dispose() };
}

const isRed = (canvas: HTMLCanvasElement) => {
  const [r = 0, g = 255, b = 255] = canvas.getContext("2d")!.getImageData(15, 12, 1, 1).data;

  return r > 200 && g < 60 && b < 60;
};

const isAck = (sent: Sent) => JSON.stringify(sent.message) === '{"type":"ack"}';

it("streams through the worker, acknowledging on receipt and painting the transferred picture", async () => {
  await using _screen = await render(<canvas data-testid="video" />);
  const canvas = document.querySelector("canvas")!;
  using worker = socketWorker();
  using _page = stubGlobal("WebSocket", PageSocket);
  using _viewer = openViewer(canvas);

  expect(await worker.connected).toBe("ws://host/desktop");
  await vi.waitFor(() =>
    expect(worker.sent.map((sent) => sent.message)).toContainEqual(
      expect.objectContaining({ type: "video", stills: true }),
    ),
  );

  worker.receive(await jpegPacket("red"));
  await vi.waitFor(() => expect(worker.sent.some(isAck)).toBe(true));
  await vi.waitFor(() => expect(isRed(canvas)).toBe(true));
  expect(canvas.width).toBe(31);
});

it("keeps acknowledging from the worker while the page's main thread is blocked", async () => {
  await using _screen = await render(<canvas data-testid="video" />);
  const canvas = document.querySelector("canvas")!;
  using worker = socketWorker();
  using _page = stubGlobal("WebSocket", PageSocket);
  using _viewer = openViewer(canvas);
  await worker.connected;

  const acks = () => worker.sent.filter(isAck);

  worker.stream(await jpegPacket("red"), 100, 10);
  await vi.waitFor(() => expect(acks().length).toBeGreaterThan(0));

  // A few hundred milliseconds of jank on the page, measured in work rather than time.
  worker.blocked(true);
  let sum = 0;

  for (let i = 0; i < 3e8; i++) sum += i;
  worker.blocked(false);
  expect(sum).toBeGreaterThan(0);

  await vi.waitFor(() => expect(acks()).toHaveLength(100), { timeout: 5000 });
  expect(acks().filter((ack) => ack.blocked).length).toBeGreaterThan(5);
  await vi.waitFor(() => expect(isRed(canvas)).toBe(true));
});

it.each([
  ["fails to start", "throw new Error('no worker here');"],
  ["can't decode video", "postMessage({ type: 'ready', decode: false });"],
])("decodes on the main thread when the stream worker %s", async (_case, source) => {
  await using _screen = await render(<canvas data-testid="video" />);
  const canvas = document.querySelector("canvas")!;
  const sent: unknown[] = [];
  const opened = Promise.withResolvers<{ onopen?: () => void }>();

  class Socket {
    static OPEN = 1;
    readyState = 1;
    onopen?: () => void;
    constructor() {
      opened.resolve(this);
    }
    send(data: string) {
      sent.push(JSON.parse(data));
    }
    close() {}
  }

  using _socket = stubGlobal("WebSocket", Socket);

  using _decoder = stubGlobal("VideoDecoder", {
    isConfigSupported: () => Promise.resolve({ supported: false }),
  });

  using _worker = stubGlobal("Worker", function BrokenWorker() {
    return new RealWorker(blobUrl(source), { type: "module" });
  });

  using _viewer = openViewer(canvas);

  const socket = await opened.promise;
  socket.onopen?.();
  expect(sent).toContainEqual({ type: "video", codec: "h264", stills: true });
});

it("reconnects on the main thread when the stream worker fails after starting", async () => {
  await using _screen = await render(<canvas data-testid="video" />);
  const canvas = document.querySelector("canvas")!;
  const urls: string[] = [];
  const opened = Promise.withResolvers<{ onopen?: () => void }>();

  class Socket {
    static OPEN = 1;
    readyState = 1;
    onopen?: () => void;
    constructor(url: string) {
      urls.push(url);
      opened.resolve(this);
    }
    send() {}
    close() {}
  }

  using _socket = stubGlobal("WebSocket", Socket);

  using _decoder = stubGlobal("VideoDecoder", {
    isConfigSupported: () => Promise.resolve({ supported: false }),
  });

  // Starts, then dies on the first connection it is asked to open.
  using _worker = stubGlobal("Worker", function FailingWorker() {
    return new RealWorker(
      blobUrl(`postMessage({ type: "ready", decode: true });
onmessage = ({ data }) => {
  if (data.type === "open") setTimeout(() => { throw new Error("worker crashed"); });
};`),
      { type: "module" },
    );
  });

  using _viewer = openViewer(canvas);

  await opened.promise;
  expect(new URL(urls[0]!).searchParams.get("watch")).toBe("1");
});

it("terminates the stream worker when the viewer is disposed, even before it starts", async () => {
  await using _screen = await render(<canvas data-testid="video" />);
  const canvas = document.querySelector("canvas")!;
  const workers: { ready: boolean; terminated: boolean }[] = [];

  class TrackedWorker extends RealWorker {
    readonly record = { ready: false, terminated: false };
    constructor(url: string | URL, options?: WorkerOptions) {
      super(url, options);
      workers.push(this.record);
      this.addEventListener("message", () => {
        this.record.ready = true;
      });
    }
    override terminate() {
      this.record.terminated = true;
      super.terminate();
    }
  }

  using _worker = stubGlobal("Worker", TrackedWorker);
  using _page = stubGlobal("WebSocket", PageSocket);

  // A React development double mount disposes the first viewer at once.
  openViewer(canvas).viewer.dispose();
  const second = openViewer(canvas);
  await vi.waitFor(() => expect(workers.map((worker) => worker.ready)).toEqual([true, true]));
  second.viewer.dispose();
  await vi.waitFor(() => expect(workers.map((worker) => worker.terminated)).toEqual([true, true]));
});
