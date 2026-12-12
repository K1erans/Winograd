// @effect-diagnostics nodeBuiltinImport:off globalTimers:off
// GTK and the native Wayland seat live only in this short-lived helper.
import type { DesktopInput } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import * as NodeChildProcess from "node:child_process";
import * as NodeProcess from "node:process";
import { desktopFrames } from "../runtime/protocol.ts";
import { desktop } from "./desktop.ts";

const displayInfo = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      display: Schema.String,
      detail: Schema.String,
    }),
  ),
);

const helperEnvironment = () => ({
  ...NodeProcess.env,
  GDK_BACKEND: "wayland",
  GSK_RENDERER: "cairo",
});

export async function inspectDisplay() {
  if (
    NodeProcess.platform !== "linux" ||
    !NodeProcess.env.WAYLAND_DISPLAY ||
    !NodeProcess.env.XDG_RUNTIME_DIR
  ) {
    return { display: "", detail: "Start Winograd in an active Linux Wayland session." };
  }

  return new Promise<ReturnType<typeof displayInfo>>((resolve) => {
    NodeChildProcess.execFile(
      "python3",
      ["-I", "-c", desktop],
      { env: helperEnvironment(), timeout: 5000, maxBuffer: 65536 },
      (error, result) => {
        if (!error) {
          try {
            resolve(displayInfo(result));

            return;
          } catch {
            // Some distributions log GTK initialization failures to stdout.
          }
        }

        resolve({
          display: "",
          detail: "Check Python 3, PyGObject, GTK 4 and gtk4-layer-shell on the host.",
        });
      },
    );
  });
}

export async function shareDisplay(options: {
  display: string;
  signal: AbortSignal;
  frame: (data: Uint8Array) => void;
  ended: (localStop?: boolean) => void;
}) {
  const { signal } = options;
  signal.throwIfAborted();

  const child = NodeChildProcess.spawn("python3", ["-I", "-c", desktop, options.display], {
    env: helperEnvironment(),
    stdio: ["pipe", "pipe", "ignore"],
  });

  const ready = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  let stopping = false;
  let connected = false;
  let deadline: ReturnType<typeof setTimeout> | undefined;

  const stop = () => {
    if (!stopping) {
      stopping = true;
      child.kill();
      deadline = setTimeout(() => child.kill("SIGKILL"), 1500);
    }

    return closed.promise;
  };

  const end = (local?: boolean) => {
    if (stopping) return;
    void stop();
    options.ended(local);
  };

  const receive = desktopFrames((frame) => {
    if (stopping) return;

    if (frame[0] === 1 && connected) options.frame(frame);
    else if (frame[0] === 0 && frame.toString("ascii", 1) === "ready") {
      connected = true;
      ready.resolve();
    } else if (frame[0] === 0 && frame.toString("ascii", 1) === "disconnect") end(true);
    else end();
  });

  const startup = setTimeout(() => end(), 6000);
  child.once("error", () => end());
  child.stdin.on("error", () => end());
  child.stdout.on("error", () => end());
  child.stdout.on("data", (chunk: Buffer) => {
    try {
      receive(chunk);
    } catch {
      end();
    }
  });
  child.once("close", () => {
    clearTimeout(startup);
    clearTimeout(deadline);
    signal.removeEventListener("abort", stop);
    ready.reject(new Error("Device desktop unavailable."));
    closed.resolve();

    if (!stopping) {
      stopping = true;
      options.ended();
    }
  });
  signal.addEventListener("abort", stop, { once: true });
  await ready.promise;
  clearTimeout(startup);
  signal.throwIfAborted();

  function write(event: DesktopInput | { type: "visible"; enabled: boolean }) {
    if (stopping) return;

    if (!child.stdin.writable || child.stdin.writableLength > 65536) {
      end();

      return;
    }

    child.stdin.write(JSON.stringify(event) + "\n");
  }

  return {
    input: (event: DesktopInput) => {
      if (event.type !== "text") return write(event);

      if (event.text.length > 256) return;

      // Recheck lock state and service the local stop button between short keystroke bursts.
      for (const text of event.text.match(/.{1,16}/gsu) ?? []) write({ type: "text", text });
    },
    visible: (enabled: boolean) => write({ type: "visible", enabled }),
    stop,
  };
}
