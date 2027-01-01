// oxlint-disable effecttsgo/global-timers -- Browser and mobile WebView media run outside the Effect runtime.
import * as Predicate from "effect/Predicate";
import type { DesktopInput } from "@t3tools/contracts/testDesktop";
import type { DesktopServerStats } from "@t3tools/contracts/desktop-media";
import { supportsDesktopAV1 } from "./decoder.ts";
import { bindDesktopInput } from "./input.ts";
import { createDesktopPainter, type DesktopDecodeTiming } from "./painter.ts";
import type { DesktopOutgoing, DesktopStreamEvent } from "./streamSession.ts";
import { startDesktopStream, type DesktopStreamTransport } from "./streamTransport.ts";

export interface DesktopViewerState {
  readonly connected: boolean;
  readonly control: boolean;
  readonly owner: string | null;
  readonly latency: number | null;
  readonly fps: number;
  readonly codec: "AV1" | "H.264" | "JPEG" | null;
  readonly videoMbps: number;
  // Connected, nothing painted and nothing captured (or no server stats) over the last interval.
  readonly idle: boolean;
  // Estimated capture-to-paint age; null without server stats.
  readonly frameAgeMs: number | null;
  readonly diagnostics: DesktopStreamDiagnostics | null;
}

export interface DesktopStreamDiagnostics {
  // Null against a server that predates stats.
  readonly server: DesktopServerStats | null;
  readonly decodeMs: number | null;
  readonly paintMs: number | null;
  readonly rttMs: number | null;
}

interface ViewerOptions {
  readonly canvas: HTMLCanvasElement;
  readonly video?: boolean;
  readonly access: (refresh: boolean) => Promise<string | null>;
  readonly onState: (state: DesktopViewerState) => void;
  readonly onError: (message: string) => void;
  readonly device?: { disconnect: () => void; textLimit: () => void } | undefined;
  readonly onClipboard?: (text: string) => void;
  readonly onFile?: (name: string, data: string) => void;
}

export const disconnectedDesktop: DesktopViewerState = {
  connected: false,
  control: false,
  owner: null,
  latency: null,
  fps: 0,
  codec: null,
  videoMbps: 0,
  idle: false,
  frameAgeMs: null,
  diagnostics: null,
};

// Stats ride the pong; anything malformed reads as a server without them.
function isServerStats(value: unknown): value is DesktopServerStats {
  return (
    Predicate.hasProperty(value, "captureFps") &&
    Predicate.isNumber(value.captureFps) &&
    Predicate.hasProperty(value, "encodeFps") &&
    Predicate.isNumber(value.encodeFps) &&
    Predicate.hasProperty(value, "bitrateKbps") &&
    Predicate.isNumber(value.bitrateKbps) &&
    Predicate.hasProperty(value, "window") &&
    Predicate.isNumber(value.window) &&
    Predicate.hasProperty(value, "reduced") &&
    Predicate.isBoolean(value.reduced) &&
    Predicate.hasProperty(value, "capturePath") &&
    (value.capturePath === null || Predicate.isString(value.capturePath)) &&
    Predicate.hasProperty(value, "queueMs") &&
    Predicate.isNumber(value.queueMs)
  );
}

export function createDesktopViewer(options: ViewerOptions) {
  const { canvas, onError } = options;
  let state = disconnectedDesktop;
  let generation = 0;
  // The live connection's id; 0 while disconnected. Events from any other are stale.
  let connection = 0;
  let connections = 0;
  let transport: DesktopStreamTransport | undefined;
  let audioContext: AudioContext | null = null;
  let playAt = 0;
  let epoch = 0;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let failures = 0;
  let frames = 0;
  let videoBytes = 0;
  let codec: DesktopViewerState["codec"] = null;
  let measuredAt = performance.now();
  let lastMessage = measuredAt;
  let recording = false;
  let visible = true;
  let disposed = false;
  let wantClipboard = false;
  let wantFile: string | null = null;

  const painter = createDesktopPainter(canvas, () => {
    frames++;
  });

  let timing: DesktopDecodeTiming = painter.timing();

  function update(next: DesktopViewerState) {
    if (!next.control) {
      wantClipboard = false;
      wantFile = null;
    }

    state = next;
    options.onState(state);
  }

  function send(message: DesktopOutgoing) {
    if (connection) transport?.command({ type: "send", message });
  }

  function input(event: DesktopInput) {
    if (!state.control || disposed) return false;

    if (options.device && !["pointer", "wheel", "key", "text", "releaseKeys"].includes(event.type))
      return false;

    if (options.device && event.type === "text" && event.text.length > 256) {
      options.device.textLimit();

      return false;
    }

    if (event.type === "copy") wantClipboard = true;

    if (event.type === "download") wantFile = event.name;
    send({ ...event, generation });

    return true;
  }

  const bindings = bindDesktopInput(canvas, input, () => state.control);

  function syncVisibility() {
    const active = visible && !canvas.ownerDocument.hidden;

    if (!active) {
      bindings.reset();
      input({ type: "releaseKeys" });

      if (options.device) {
        lost();

        return;
      }
    }

    if (connection)
      transport?.command({ type: "visible", enabled: active, decode: active || recording });
  }

  // A pop-out can move the canvas to another document; unbind from the one bound here.
  const visibilityDocument = canvas.ownerDocument;
  visibilityDocument.addEventListener("visibilitychange", syncVisibility);

  function play(data: ArrayBuffer) {
    if (!audioContext || data.byteLength < 3 || data.byteLength % 2 !== 1) return;
    const samples = new DataView(data, 1);

    if (playAt > audioContext.currentTime + 0.25) return;
    const buffer = audioContext.createBuffer(1, samples.byteLength / 2, 48000);
    const channel = buffer.getChannelData(0);

    for (let i = 0; i < channel.length; i++) channel[i] = samples.getInt16(i * 2, true) / 32768;
    const source = audioContext.createBufferSource();
    source.buffer = buffer;
    source.connect(audioContext.destination);
    playAt = Math.max(playAt, audioContext.currentTime);
    source.start(playAt);
    playAt += buffer.duration;
  }

  function opened() {
    codec = null;
    frames = videoBytes = 0;
    measuredAt = performance.now();
    syncVisibility();

    if (audioContext) send({ type: "audio", enabled: true });

    if (recording) send({ type: "recording", enabled: true });
  }

  function stream(event: DesktopStreamEvent) {
    if (event.connection !== connection) {
      if (event.type === "picture") event.picture.image.close();

      return;
    }

    lastMessage = performance.now();

    switch (event.type) {
      case "open":
        return opened();
      case "closed":
        return lost();
      case "video":
        if (event.codec) codec = event.codec;
        videoBytes += event.bytes;

        return;
      case "picture":
        return painter.present(event.picture);
      case "pcm":
        return play(event.data);
      case "text":
        try {
          receive(event.data);
        } catch {
          lost();
        }
    }
  }

  // Starts the stream worker once per viewer; reconnects reuse it.
  const started = startDesktopStream(options.video === true, stream);

  function receive(data: string) {
    const event: unknown = JSON.parse(data);

    if (!Predicate.isObject(event) || !("type" in event)) return;

    switch (event.type) {
      case "control":
        if (
          "generation" in event &&
          Predicate.isNumber(event.generation) &&
          "viewer" in event &&
          Predicate.isString(event.viewer) &&
          "owner" in event &&
          (event.owner === null || Predicate.isString(event.owner))
        ) {
          if (generation !== event.generation) bindings.reset();
          generation = event.generation;
          failures = 0;
          update({
            ...state,
            connected: true,
            control: event.owner === event.viewer,
            owner: event.owner,
          });
        }

        break;
      case "pong":
        if ("time" in event && Predicate.isNumber(event.time)) {
          const now = performance.now();
          const duration = Math.max(1, now - measuredAt);
          const rtt = now - event.time;
          const server = "stats" in event && isServerStats(event.stats) ? event.stats : null;
          // Any stats, even malformed, mean a server that paces from the ping's decode time.
          transport?.command({ type: "hold", enabled: !("stats" in event) });
          const present = timing.presentMs;
          update({
            ...state,
            latency: Math.round(rtt),
            fps: Math.round((frames * 1000) / duration),
            codec,
            videoMbps: (videoBytes * 8) / (duration * 1000),
            idle: state.connected && frames === 0 && (!server || server.captureFps === 0),
            frameAgeMs:
              server && present !== undefined
                ? Math.round(server.queueMs + rtt / 2 + present)
                : null,
            diagnostics: {
              server,
              decodeMs: timing.decodeMs ?? null,
              paintMs: timing.paintMs ?? null,
              rttMs: Math.round(rtt),
            },
          });
          measuredAt = now;
          frames = videoBytes = 0;
        }

        break;
      case "error":
        wantClipboard = false;
        wantFile = null;

        if ("message" in event && Predicate.isString(event.message)) onError(event.message);
        break;
      case "clipboard":
        if (wantClipboard && "text" in event && Predicate.isString(event.text)) {
          wantClipboard = false;
          options.onClipboard?.(event.text);
        }

        break;
      case "file":
        if (
          wantFile &&
          "name" in event &&
          event.name === wantFile &&
          "data" in event &&
          Predicate.isString(event.data)
        ) {
          wantFile = null;
          options.onFile?.(event.name, event.data);
        }
    }
  }

  function disconnect() {
    bindings.reset();
    epoch++;
    clearTimeout(retry);
    connection = 0;
    transport?.command({ type: "close" });
    painter.clear();

    if (options.device) painter.erase();

    if (!disposed) update(disconnectedDesktop);
  }

  function lost() {
    if (disposed) return;

    if (options.device) {
      update(disconnectedDesktop);
      dispose();
      options.device.disconnect();

      return;
    }

    disconnect();
    retry = setTimeout(reconnect, Math.min(10000, 500 * 2 ** failures++));
  }

  async function connect(refresh: boolean) {
    const attempt = epoch;

    try {
      const [url, av1, ready] = await Promise.all([
        options.access(refresh),
        options.video ? supportsDesktopAV1() : undefined,
        started,
      ]);

      if (disposed || attempt !== epoch) return;

      if (!url || (options.device && canvas.ownerDocument.hidden)) {
        lost();

        return;
      }

      const route = new URL(url);

      if (refresh) route.searchParams.set("watch", "1");
      transport = ready;
      connection = ++connections;
      lastMessage = performance.now();
      ready.command({ type: "open", connection, url: route.href, av1 });
    } catch {
      if (!disposed && attempt === epoch) lost();
    }
  }

  function reconnect() {
    if (disposed || options.device) return;
    disconnect();
    void connect(true);
  }

  const health = setInterval(() => {
    if (!connection) return;
    const time = performance.now();

    if (time - lastMessage > 12000) lost();
    else {
      timing = painter.timing();
      send({ type: "ping", time, decodeMs: timing.decodeMs, paintMs: timing.paintMs });
    }
  }, 2000);

  function dispose() {
    if (disposed) return;
    disposed = true;
    visibilityDocument.removeEventListener("visibilitychange", syncVisibility);
    bindings.dispose();
    clearInterval(health);
    void audioContext?.close();
    disconnect();
    void started.then((stream) => stream.close());
  }

  void connect(false);

  return {
    input,
    prepareTransfer() {
      const source = connection;
      const ownerGeneration = generation;

      return (event: DesktopInput) => {
        if (source === connection && generation === ownerGeneration) input(event);
      };
    },
    reconnect,
    take: () => send({ type: "take" }),
    release: () => {
      input({ type: "releaseKeys" });
      send({ type: "release" });
      canvas.blur();
    },
    trackpad: bindings.trackpad,
    visible(enabled: boolean) {
      visible = enabled;
      syncVisibility();
    },
    recording(enabled: boolean) {
      if (options.device) return;
      recording = enabled;
      send({ type: "recording", enabled });
      syncVisibility();
    },
    audio(enabled: boolean) {
      if (options.device) return;

      if (enabled) {
        audioContext ??= new AudioContext();
        void audioContext.resume();
      } else {
        void audioContext?.close();
        audioContext = null;
        playAt = 0;
      }

      send({ type: "audio", enabled });
    },
    dispose,
  };
}

export type DesktopViewer = ReturnType<typeof createDesktopViewer>;
