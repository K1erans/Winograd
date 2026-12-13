// Runs the desktop media socket and decoder off the main thread, so a busy page still
// acknowledges and decodes on time. Decoded pictures are transferred to the page to paint.
import {
  createDesktopStreamSession,
  transferables,
  type DesktopStreamCommand,
  type DesktopStreamWorkerMessage,
} from "./streamSession.ts";

// The package compiles against the DOM library; this is the worker's own global scope.
declare const self: {
  postMessage(message: DesktopStreamWorkerMessage, transfer: Transferable[]): void;
  onmessage: ((event: MessageEvent<DesktopStreamCommand>) => void) | null;
};

const post = (message: DesktopStreamWorkerMessage) =>
  self.postMessage(message, transferables(message));

const session = createDesktopStreamSession(post);

self.onmessage = (event) => session.command(event.data);

post({ type: "ready", decode: "VideoDecoder" in globalThis && "EncodedVideoChunk" in globalThis });
