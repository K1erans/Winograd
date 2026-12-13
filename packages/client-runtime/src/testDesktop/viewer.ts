// @effect-diagnostics globalTimers:off - Browser and mobile WebView media run outside the Effect runtime.
import * as Predicate from "effect/Predicate";
import type { DesktopInput } from "@t3tools/contracts";
import { DesktopMedia, type DesktopVideoMessage } from "@t3tools/contracts/desktop-media";
import { createDesktopDecoder, supportsDesktopAV1 } from "./decoder.ts";
import { bindDesktopInput } from "./input.ts";

export interface DesktopViewerState {
  readonly connected: boolean;
  readonly control: boolean;
  readonly owner: string | null;
  readonly latency: number | null;
  readonly fps: number;
  readonly codec: "AV1" | "H.264" | "JPEG" | null;
  readonly videoMbps: number;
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
};

export function createDesktopViewer(options: ViewerOptions) {
  const { canvas, onError } = options;
  const context = canvas.getContext("2d", { alpha: false });
  let state = disconnectedDesktop;
  let generation = 0;
  let socket: WebSocket | null = null;
  let decoder: ReturnType<typeof createDesktopDecoder> | undefined;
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

  function update(next: DesktopViewerState) {
    if (!next.control) {
      wantClipboard = false;
      wantFile = null;
    }

    state = next;
    options.onState(state);
  }

  function send(
    message:
      | { type: "take" | "release" }
      | DesktopVideoMessage
      | { type: "ping"; time: number }
      | { type: "visible" | "audio" | "recording"; enabled: boolean }
      | (DesktopInput & { generation: number }),
  ) {
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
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

    decoder?.visible(active || recording);
    send({ type: "visible", enabled: active });
  }

  canvas.ownerDocument.addEventListener("visibilitychange", syncVisibility);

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

  function receive(source: WebSocket, data: string | ArrayBuffer) {
    if (source !== socket) return;
    lastMessage = performance.now();

    if (data instanceof ArrayBuffer) {
      const tag = new Uint8Array(data)[0];

      if (tag === DesktopMedia.pcm) play(data);
      else if (tag === DesktopMedia.probe) decoder?.probe();
      else if (
        tag === DesktopMedia.avc ||
        tag === DesktopMedia.av1Key ||
        tag === DesktopMedia.av1Delta ||
        tag === DesktopMedia.jpeg
      ) {
        codec = tag === DesktopMedia.avc ? "H.264" : tag === DesktopMedia.jpeg ? "JPEG" : "AV1";
        videoBytes += data.byteLength;
        decoder?.receive(data);
      }

      return;
    }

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
          update({
            ...state,
            latency: Math.round(now - event.time),
            fps: Math.round((frames * 1000) / duration),
            codec,
            videoMbps: (videoBytes * 8) / (duration * 1000),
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
    const old = socket;
    socket = null;
    decoder?.close();
    decoder = undefined;
    old?.close();

    if (options.device) context?.clearRect(0, 0, canvas.width, canvas.height);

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
      const [url, av1] = await Promise.all([
        options.access(refresh),
        options.video ? supportsDesktopAV1() : false,
      ]);

      if (disposed || attempt !== epoch) return;

      if (!url || (options.device && canvas.ownerDocument.hidden)) {
        lost();

        return;
      }

      const route = new URL(url);

      if (refresh) route.searchParams.set("watch", "1");
      const source = new WebSocket(route.href);
      socket = source;
      decoder = createDesktopDecoder(canvas, send, () => {
        frames++;
      });
      source.binaryType = "arraybuffer";
      lastMessage = performance.now();
      source.onopen = () => {
        if (socket !== source) return;

        codec = null;
        frames = videoBytes = 0;
        measuredAt = performance.now();

        if (options.video) decoder?.negotiate(av1);
        syncVisibility();

        if (audioContext) send({ type: "audio", enabled: true });

        if (recording) send({ type: "recording", enabled: true });
      };

      source.onmessage = (event) => {
        try {
          receive(source, event.data);
        } catch {
          if (source === socket) lost();
        }
      };

      source.onclose = source.onerror = () => {
        if (socket === source) lost();
      };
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
    if (!socket) return;
    const time = performance.now();

    if (time - lastMessage > 12000) lost();
    else send({ type: "ping", time });
  }, 2000);

  function dispose() {
    if (disposed) return;
    disposed = true;
    canvas.ownerDocument.removeEventListener("visibilitychange", syncVisibility);
    bindings.dispose();
    clearInterval(health);
    void audioContext?.close();
    disconnect();
  }

  void connect(false);

  return {
    input,
    prepareTransfer() {
      const source = socket;
      const ownerGeneration = generation;

      return (event: DesktopInput) => {
        if (source === socket && generation === ownerGeneration) input(event);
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
