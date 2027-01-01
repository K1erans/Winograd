// oxlint-disable effecttsgo/node-builtin-import -- Virtual and device desktops drive local processes, sockets and files at the Node boundary.
// Viewer IDs are assigned synchronously by the media socket callback.
import * as NodeCrypto from "node:crypto";
import type { GuestOutput } from "./runtime/protocol.ts";
import { DesktopMedia, type DesktopPong } from "@t3tools/contracts/desktop-media";
import { encoderFactories, type EncoderFactory } from "./DesktopEncoder.ts";
import { DesktopVideo } from "./DesktopVideo.ts";
import { DesktopInput } from "@t3tools/contracts/testDesktop";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";

type Transfer =
  | { type: "clipboard"; text: string }
  | { type: "file"; name: string; data: string }
  | { type: "error"; message: string };

type Message =
  | Uint8Array
  | Transfer
  | { type: "control"; owner: string | null; viewer: string; generation: number }
  | DesktopPong
  | { type: "gone" };

type Viewer = {
  id: string;
  send: (message: Message) => void;
  visible: boolean;
  recording: boolean;
  audio: boolean;
  video: DesktopVideo;
  // Captures counted and the time at this viewer's previous ping.
  pingAt: number;
  pingCaptured: number;
};

const decodeInput = Schema.decodeUnknownOption(DesktopInput);

export class DesktopViewers {
  private readonly viewers = new Set<Viewer>();
  private owner: Viewer | null = null;
  private generation = 0;
  private streaming = false;
  private sound = false;
  private latest: Uint8Array | undefined;
  private transfer: { type: "clipboard" | "file"; id: number; started: number } | null = null;
  private transferId = 0;
  private captured = 0;
  private capturePath: string | null = null;

  private readonly guest: {
    input: (event: DesktopInput & { transfer?: number }) => void;
    stream: (visible: boolean, audio: boolean) => void;
    changed: (viewers: number, recording: boolean) => void;
  };
  private readonly now: () => number;
  private readonly factories: (av1: boolean) => EncoderFactory[];
  constructor(
    guest: DesktopViewers["guest"],
    now: () => number = Date.now,
    factories: (av1: boolean) => EncoderFactory[] = encoderFactories,
  ) {
    this.now = now;
    this.guest = guest;
    this.factories = factories;
  }

  // The helper's capture method, shown in the viewer's diagnostics.
  capture(path: string) {
    this.capturePath = path;
  }

  private control(viewer: Viewer) {
    viewer.send({
      type: "control",
      owner: this.owner?.id ?? null,
      viewer: viewer.id,
      generation: this.generation,
    });
  }

  private take(viewer: Viewer | null) {
    if (this.owner === viewer) return;

    if (this.owner) this.guest.input({ type: "releaseKeys" });
    this.transfer = null;
    this.generation++;
    this.owner = viewer;

    for (const client of this.viewers) this.control(client);
  }

  private update() {
    let visible = false,
      audio = false,
      recording = false;

    for (const viewer of this.viewers) {
      visible ||= viewer.visible || viewer.recording;
      audio ||= viewer.audio && (viewer.visible || viewer.recording);
      recording ||= viewer.recording;
    }

    if (visible !== this.streaming || audio !== this.sound) {
      this.streaming = visible;
      this.sound = audio;

      if (!visible) this.latest = undefined;
      this.guest.stream(visible, audio);
    }

    this.guest.changed(this.viewers.size, recording);
  }

  join(send: Viewer["send"], watch: boolean) {
    const viewer: Viewer = {
      id: NodeCrypto.randomUUID(),
      send,
      // All clients send visibility on open, after optional codec negotiation.
      // A JPEG sent before the keyframe can block a slow link for seconds.
      visible: false,
      recording: false,
      audio: false,
      video: new DesktopVideo(send, this.now, this.factories),
      pingAt: this.now(),
      pingCaptured: this.captured,
    };

    this.viewers.add(viewer);

    if (!watch && this.viewers.size === 1) this.take(viewer);
    else this.control(viewer);
    this.update();

    return {
      receive: (message: Schema.Json) => {
        if (this.viewers.has(viewer)) this.receive(viewer, message);
      },
      leave: () => {
        if (!this.viewers.delete(viewer)) return;

        viewer.video.pause();

        if (viewer === this.owner) this.take(null);
        this.update();
      },
    };
  }

  close() {
    this.take(null);

    for (const viewer of this.viewers) {
      viewer.video.pause();
      viewer.send({ type: "gone" });
    }

    this.viewers.clear();
    this.update();
  }

  private receive(viewer: Viewer, message: Schema.Json) {
    if (Predicate.isNumber(message)) return viewer.video.acknowledge(message);

    if (!Predicate.isObject(message)) return;

    switch (message.type) {
      case "video":
        if (message.codec === "av1" || message.codec === "h264" || message.codec === "jpeg")
          viewer.video.negotiate(message.codec, { stills: message.stills === true });

        return;
      case "ack":
        if (message.frame === undefined || Predicate.isNumber(message.frame))
          viewer.video.acknowledge(
            message.frame,
            Predicate.isNumber(message.deliveryMs) ? message.deliveryMs : undefined,
          );

        return;
      case "keyframe":
        viewer.video.keyframe();

        return;
      case "ping": {
        if (!Predicate.isNumber(message.time)) return;
        viewer.video.timing(
          Predicate.isNumber(message.decodeMs) ? message.decodeMs : undefined,
          Predicate.isNumber(message.paintMs) ? message.paintMs : undefined,
        );
        const now = this.now();
        const seconds = Math.max(1, now - viewer.pingAt) / 1000;
        const captureFps = Math.round(((this.captured - viewer.pingCaptured) * 10) / seconds) / 10;
        viewer.pingAt = now;
        viewer.pingCaptured = this.captured;
        viewer.send({
          type: "pong",
          time: message.time,
          stats: { ...viewer.video.stats(), captureFps, capturePath: this.capturePath },
        });

        return;
      }

      case "take":
        if (viewer.visible) this.take(viewer);

        return;
      case "release":
        if (this.owner === viewer) this.take(null);

        return;
      case "audio":
      case "visible":
      case "recording":
        if (!Predicate.isBoolean(message.enabled)) return;
        const streaming = viewer.visible || viewer.recording;
        viewer[message.type] = message.enabled;

        if (!viewer.visible && !viewer.recording) viewer.video.pause();
        else if (!streaming && this.latest) viewer.video.offer(this.latest);

        if (!viewer.visible) {
          if (viewer === this.owner) this.guest.input({ type: "releaseKeys" });
        }

        this.update();

        return;
    }

    if (viewer !== this.owner || message.generation !== this.generation || !viewer.visible) return;
    const input = decodeInput(message);

    if (Option.isNone(input)) return;

    if (input.value.type === "copy" || input.value.type === "download") {
      if (this.transfer && this.now() - this.transfer.started < 10000) {
        viewer.send({ type: "error", message: "Wait for the previous transfer to finish." });

        return;
      }

      this.transfer = {
        type: input.value.type === "copy" ? "clipboard" : "file",
        id: ++this.transferId,
        started: this.now(),
      };
      this.guest.input({ ...input.value, transfer: this.transfer.id });

      return;
    }

    this.guest.input(input.value);
  }

  emit(message: GuestOutput) {
    if (message instanceof Uint8Array) {
      if (message[0] === DesktopMedia.jpeg) {
        this.captured++;

        if (!this.viewers.size || (this.latest && Buffer.compare(this.latest, message) === 0))
          return;

        for (const viewer of this.viewers) {
          if (!viewer.visible && !viewer.recording) continue;
          this.latest = message;
          viewer.video.offer(message);
        }
      } else if (message[0] === DesktopMedia.pcm) {
        for (const viewer of this.viewers) {
          if (viewer.audio && (viewer.visible || viewer.recording)) viewer.send(message);
        }
      }

      return;
    }

    const transfer = this.transfer;

    if (message.type === "error" && message.transfer === undefined) {
      this.owner?.send(message);

      return;
    }

    if (
      !transfer ||
      transfer.id !== message.transfer ||
      (message.type !== "error" && message.type !== transfer.type)
    )
      return;
    this.transfer = null;

    if (this.now() - transfer.started < 10000) this.owner?.send(message);
  }
}
