// oxlint-disable effecttsgo/global-timers -- Browser and mobile WebView media run outside the Effect runtime.
// oxlint-disable-next-line typescript/triple-slash-reference -- Only a script declaration can type a wildcard module, and apps/mobile compiles this file without Vite's client types.
/// <reference path="./streamWorker.d.ts" />
import StreamWorker from "./streamSession.worker.ts?worker&inline";
import {
  createDesktopStreamSession,
  type DesktopStreamCommand,
  type DesktopStreamEvent,
  type DesktopStreamWorkerMessage,
} from "./streamSession.ts";

// A worker that hasn't announced itself by then is treated as one that can't start.
const startWaitMs = 2000;

export interface DesktopStreamTransport {
  readonly command: (command: DesktopStreamCommand) => void;
  readonly close: () => void;
}

function mainThread(emit: (event: DesktopStreamEvent) => void): DesktopStreamTransport {
  const session = createDesktopStreamSession(emit);

  return { command: session.command, close: () => session.command({ type: "close" }) };
}

// The stream worker when it starts (and can decode, for video); otherwise the same session
// on the main thread. A worker that fails later ends its connection, and the viewer's
// reconnect runs on the main thread from then on.
export function startDesktopStream(
  video: boolean,
  emit: (event: DesktopStreamEvent) => void,
): Promise<DesktopStreamTransport> {
  return new Promise((resolve) => {
    let worker: Worker;

    // Throws where there is no Worker at all.
    try {
      worker = new StreamWorker();
    } catch {
      return resolve(mainThread(emit));
    }

    let started = false;
    let closed = false;
    let opened: number | undefined;
    let fallback: DesktopStreamTransport | undefined;

    const transport: DesktopStreamTransport = {
      command(command) {
        if (fallback) return fallback.command(command);

        if (command.type === "open") opened = command.connection;
        // oxlint-disable-next-line unicorn/require-post-message-target-origin -- A dedicated worker takes no target origin.
        worker.postMessage(command);
      },
      close() {
        closed = true;

        if (fallback) fallback.close();
        else worker.terminate();
      },
    };

    const settle = (decodes: boolean) => {
      if (started) return;
      started = true;
      clearTimeout(wait);

      if (decodes) return resolve(transport);
      worker.terminate();
      resolve(mainThread(emit));
    };

    const wait = setTimeout(() => settle(false), startWaitMs);
    worker.onerror = (event) => {
      event.preventDefault();

      if (!started) return settle(false);

      if (fallback || closed) return;
      worker.terminate();
      fallback = mainThread(emit);

      if (opened !== undefined) emit({ type: "closed", connection: opened });
    };

    worker.onmessage = (event: MessageEvent<DesktopStreamWorkerMessage>) => {
      const message = event.data;

      if (message.type !== "ready") return emit(message);
      settle(message.decode || !video);
    };
  });
}
