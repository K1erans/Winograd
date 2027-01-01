// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- Virtual and device desktops drive local processes, sockets and files at the Node boundary. Desktop stream and device timers run outside the Effect runtime.
// The indicator and input devices live in the same short-lived host helper.
import type { DesktopInput } from "@t3tools/contracts/testDesktop";
import * as Schema from "effect/Schema";
import * as NodeChildProcess from "node:child_process";
import * as NodeProcess from "node:process";
import { capturePathTag, desktopFrames } from "./runtime/protocol.ts";
import { desktop as wayland } from "./wayland/desktop.ts";
import { portal } from "./wayland/portal.ts";
import { desktop as native } from "./native/desktop.ts";
import { vncDesktop } from "./native/vnc.ts";

const displayInfo = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      display: Schema.String,
      detail: Schema.String,
    }),
  ),
);

export const linux = NodeProcess.platform === "linux";
const hyprland = Boolean(NodeProcess.env.HYPRLAND_INSTANCE_SIGNATURE);
const configured = linux ? NodeProcess.env.T3CODE_VNC_DISPLAY : undefined;

export const vncDisplay =
  configured !== undefined && /^(0|[1-9][0-9]{0,3})$/.test(configured)
    ? Number(configured)
    : undefined;

const desktop =
  vncDisplay !== undefined ? vncDesktop : linux ? (hyprland ? wayland : portal) : native;

export const python = NodeProcess.platform === "win32" ? "python" : "python3";

export const helperOptions = {
  windowsHide: true,
  env:
    vncDisplay !== undefined
      ? { ...NodeProcess.env, DISPLAY: `:${vncDisplay}` }
      : linux
        ? { ...NodeProcess.env, GDK_BACKEND: "wayland", GSK_RENDERER: "cairo" }
        : NodeProcess.env,
};

export async function inspectDisplay() {
  if (configured !== undefined && vncDisplay === undefined)
    return { display: "", detail: "Set T3CODE_VNC_DISPLAY to a display number from 0 to 9999." };

  if (
    linux &&
    vncDisplay === undefined &&
    (!NodeProcess.env.WAYLAND_DISPLAY || !NodeProcess.env.XDG_RUNTIME_DIR)
  )
    return { display: "", detail: "Start Winograd in an active Linux Wayland session." };

  if (!linux && NodeProcess.platform !== "darwin" && NodeProcess.platform !== "win32")
    return { display: "", detail: "This host does not support Device Desktop." };

  return new Promise<ReturnType<typeof displayInfo>>((resolve) => {
    NodeChildProcess.execFile(
      python,
      ["-I", "-c", desktop],
      { ...helperOptions, timeout: 5000, maxBuffer: 65536 },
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
          detail:
            NodeProcess.platform === "darwin"
              ? "Check Python 3 with Tk, pynput and PyObjC, and FFmpeg with AVFoundation in the host session."
              : !linux
                ? "Check Python 3 with Tk, pynput and FFmpeg in the host session."
                : vncDisplay !== undefined
                  ? "Check the Xvnc display, TigerVNC password file, Python 3 with Tk and Pillow, and LibVNCServer."
                  : hyprland
                    ? "Check Python 3, PyGObject, GTK 4 and gtk4-layer-shell on the host."
                    : "Check Python 3, PyGObject, GTK 4, libportal and GStreamer on the host.",
        });
      },
    );
  });
}

// The helper names its live capture path for viewer diagnostics. Diagnostics
// must never end a share, so a malformed note is ignored.
export function capturePath(note: Buffer) {
  const path = note.length <= 33 ? note.toString("latin1", 1) : "";

  return /^[a-z0-9-]{1,32}$/.test(path) ? path : undefined;
}

export async function shareDisplay(options: {
  display: string;
  signal: AbortSignal;
  frame: (data: Uint8Array) => void;
  capture: (path: string) => void;
  ended: (localStop?: boolean) => void;
}) {
  const { signal } = options;
  signal.throwIfAborted();

  const child = NodeChildProcess.spawn(python, ["-I", "-c", desktop, options.display], {
    ...helperOptions,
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

      if (linux && vncDisplay === undefined) child.kill();
      else child.stdin.end();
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
    else if (frame[0] === capturePathTag) {
      const path = capturePath(frame);

      if (path && connected) options.capture(path);
    } else if (frame[0] === 0 && frame.toString("ascii", 1) === "ready") {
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
