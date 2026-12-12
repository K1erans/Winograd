// @effect-diagnostics nodeBuiltinImport:off
// Viewer IDs are assigned synchronously by the media socket callback.
import * as NodeCrypto from "node:crypto";
import type { GuestOutput } from "./runtime/protocol.ts";
import { DesktopInput } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import { Predicate } from "effect";

type Transfer =
  | { type: "clipboard"; text: string }
  | { type: "file"; name: string; data: string }
  | { type: "error"; message: string };

type Message =
  | Uint8Array
  | Transfer
  | { type: "control"; owner: string | null; viewer: string; generation: number }
  | { type: "pong"; time: number }
  | { type: "gone" };

type Viewer = {
  id: string;
  send: (message: Message) => void;
  visible: boolean;
  recording: boolean;
  audio: boolean;
  awaiting: boolean;
  pending: Uint8Array | null;
};

const decodeInput = Schema.decodeUnknownOption(DesktopInput);

export class DesktopViewers {
  private readonly viewers = new Set<Viewer>();
  private owner: Viewer | null = null;
  private generation = 0;
  private transfer: { type: "clipboard" | "file"; id: number; started: number } | null = null;
  private transferId = 0;

  private readonly guest: {
    input: (event: DesktopInput & { transfer?: number }) => void;
    stream: (visible: boolean, audio: boolean) => void;
    changed: (viewers: number, recording: boolean) => void;
  };
  private readonly now: () => number;
  constructor(guest: DesktopViewers["guest"], now: () => number = Date.now) {
    this.now = now;
    this.guest = guest;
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

    this.guest.stream(visible, audio);
    this.guest.changed(this.viewers.size, recording);
  }

  join(send: Viewer["send"], watch: boolean) {
    const viewer: Viewer = {
      id: NodeCrypto.randomUUID(),
      send,
      visible: true,
      recording: false,
      audio: false,
      awaiting: false,
      pending: null,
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

        if (viewer === this.owner) this.take(null);
        this.update();
      },
    };
  }

  close() {
    this.take(null);

    for (const viewer of this.viewers) viewer.send({ type: "gone" });
    this.viewers.clear();
    this.update();
  }

  private receive(viewer: Viewer, message: Schema.Json) {
    if (!Predicate.isObject(message)) return;

    switch (message.type) {
      case "ack":
        viewer.awaiting = viewer.pending !== null;

        if (viewer.pending) viewer.send(viewer.pending);
        viewer.pending = null;

        return;
      case "ping":
        if (Predicate.isNumber(message.time)) viewer.send({ type: "pong", time: message.time });

        return;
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
        viewer[message.type] = message.enabled;

        if (!viewer.visible) {
          if (!viewer.recording) viewer.pending = null;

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
      for (const viewer of this.viewers) {
        if (!viewer.visible && !viewer.recording) continue;

        if (message[0] === 2) {
          if (viewer.audio) viewer.send(message);
        } else if (message[0] === 1) {
          if (viewer.awaiting) viewer.pending = message;
          else {
            viewer.awaiting = true;
            viewer.send(message);
          }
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
