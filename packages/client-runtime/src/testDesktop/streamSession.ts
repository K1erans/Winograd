import type { DesktopInput } from "@t3tools/contracts/testDesktop";
import {
  DesktopMedia,
  type DesktopPing,
  type DesktopVideoMessage,
} from "@t3tools/contracts/desktop-media";
import { createDesktopDecoder, type DesktopPicture } from "./decoder.ts";

export type DesktopOutgoing =
  | { type: "take" | "release" }
  | DesktopVideoMessage
  | DesktopPing
  | { type: "visible" | "audio" | "recording"; enabled: boolean }
  | (DesktopInput & { generation: number });

export type DesktopStreamCommand =
  | {
      readonly type: "open";
      readonly connection: number;
      readonly url: string;
      // Undefined keeps the server's JPEG default; otherwise whether to offer AV1.
      readonly av1: boolean | undefined;
    }
  | { readonly type: "close" }
  | { readonly type: "send"; readonly message: DesktopOutgoing }
  | { readonly type: "visible"; readonly enabled: boolean; readonly decode: boolean }
  // Whether acknowledgements wait on a decode backlog: only for a server that predates stats.
  | { readonly type: "hold"; readonly enabled: boolean };

// Every event names the connection it came from, so the viewer drops a closed one's stragglers.
export type DesktopStreamEvent =
  | { readonly type: "open" | "closed"; readonly connection: number }
  | { readonly type: "text"; readonly connection: number; readonly data: string }
  | {
      readonly type: "video";
      readonly connection: number;
      readonly codec: "AV1" | "H.264" | "JPEG" | null;
      readonly bytes: number;
    }
  | { readonly type: "picture"; readonly connection: number; readonly picture: DesktopPicture }
  | { readonly type: "pcm"; readonly connection: number; readonly data: ArrayBuffer };

// The worker announces itself before any command, and whether it can decode video.
export type DesktopStreamWorkerMessage =
  | DesktopStreamEvent
  | { readonly type: "ready"; readonly decode: boolean };

export function transferables(message: DesktopStreamWorkerMessage): Transferable[] {
  if (message.type === "picture") return [message.picture.image];

  return message.type === "pcm" ? [message.data] : [];
}

function codecOf(tag: number | undefined) {
  switch (tag) {
    case DesktopMedia.avc:
      return "H.264";
    case DesktopMedia.av1Key:
    case DesktopMedia.av1Delta:
      return "AV1";
    case DesktopMedia.jpeg:
      return "JPEG";
  }
}

// The media socket and its decoder, with no DOM: the stream worker wraps it in messages,
// and the main thread calls it directly when a worker can't decode.
export function createDesktopStreamSession(emit: (event: DesktopStreamEvent) => void) {
  let socket: WebSocket | null = null;
  let decoder: ReturnType<typeof createDesktopDecoder> | undefined;

  function send(message: DesktopOutgoing) {
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
  }

  function close() {
    const old = socket;
    socket = null;
    decoder?.close();
    decoder = undefined;
    old?.close();
  }

  function receive(
    connection: number,
    current: ReturnType<typeof createDesktopDecoder>,
    data: string | ArrayBuffer,
  ) {
    if (!(data instanceof ArrayBuffer)) return emit({ type: "text", connection, data });
    const tag = new Uint8Array(data)[0];
    const codec = codecOf(tag);

    if (tag === DesktopMedia.pcm) emit({ type: "pcm", connection, data });
    else if (tag === DesktopMedia.probe) current.probe();
    else if (tag === DesktopMedia.still || codec) {
      emit({ type: "video", connection, codec: codec ?? null, bytes: data.byteLength });
      current.receive(data);
    }
  }

  function open(connection: number, url: string, av1: boolean | undefined) {
    close();
    let source: WebSocket;

    try {
      source = new WebSocket(url);
    } catch {
      return emit({ type: "closed", connection });
    }

    const current = createDesktopDecoder(send, (picture) =>
      emit({ type: "picture", connection, picture }),
    );

    socket = source;
    decoder = current;
    source.binaryType = "arraybuffer";
    source.onopen = () => {
      if (socket !== source) return;

      if (av1 !== undefined) current.negotiate(av1);
      emit({ type: "open", connection });
    };

    source.onmessage = (event: MessageEvent<string | ArrayBuffer>) => {
      if (socket !== source) return;

      try {
        receive(connection, current, event.data);
      } catch {
        emit({ type: "closed", connection });
      }
    };

    source.onclose = source.onerror = () => {
      if (socket === source) emit({ type: "closed", connection });
    };
  }

  return {
    command(command: DesktopStreamCommand) {
      switch (command.type) {
        case "open":
          return open(command.connection, command.url, command.av1);
        case "close":
          return close();
        case "send":
          return send(command.message);
        case "visible":
          // The server hears it is visible before a keyframe request from the decoder.
          send({ type: "visible", enabled: command.enabled });
          decoder?.visible(command.decode);

          return;
        case "hold":
          return decoder?.hold(command.enabled);
      }
    },
  };
}
