// @effect-diagnostics nodeBuiltinImport:off globalTimers:off -- QEMU owns its stdio monitor and one private binary guest channel.
import * as NodeChildProcess from "node:child_process";
import * as NodeNet from "node:net";
import * as NodeProcess from "node:process";
import * as NodeReadline from "node:readline";
import * as NodeTimersPromises from "node:timers/promises";
import { Predicate } from "effect";

const windows = NodeProcess.platform === "win32";
const arm = NodeProcess.arch === "arm64";
const executable = arm ? "qemu-system-aarch64" : "qemu-system-x86_64";

const machine = [
  "-accel",
  windows ? "whpx" : "hvf",
  ...(arm ? ["-machine", "virt"] : []),
  ...(arm || !windows ? ["-cpu", "host"] : []),
  "-nodefaults",
  "-display",
  "none",
  "-nic",
  "none",
  "-qmp",
  "stdio",
];

export function hostAcceleration(guestArm = arm) {
  if (arm !== guestArm || (!arm && NodeProcess.arch !== "x64")) return false;

  // An accelerator can be compiled into QEMU but disabled in Windows
  // Features or unavailable to this process. Start a paused, diskless VM.
  return new Promise<boolean>((resolve) => {
    const child = NodeChildProcess.execFile(
      executable,
      [...machine, "-S"],
      { windowsHide: true, timeout: 5000 },
      (error, output) => resolve(!error && output.includes('"return"')),
    );

    child.stdin?.on("error", () => {}).end('{"execute":"qmp_capabilities"}\n{"execute":"quit"}\n');
  });
}

// QEMU creates a single-instance duplex named pipe on Windows. Keep QMP
// entirely on the parent process's inherited pipes, never on a TCP port.
async function guestPipe(name: string, signal: AbortSignal) {
  for (;;) {
    signal.throwIfAborted();
    const socket = NodeNet.createConnection("\\\\.\\pipe\\" + name);

    const ready = await new Promise<boolean>((resolve, reject) => {
      socket.once("connect", () => resolve(true));
      socket.once("error", (error) => {
        if ("code" in error && error.code === "ENOENT") resolve(false);
        else reject(error);
      });
    });

    if (ready) return socket;
    await NodeTimersPromises.setTimeout(25, undefined, { signal });
  }
}

export async function startHypervisor(args: string[], name: string, signal: AbortSignal) {
  const child = NodeChildProcess.spawn(
    executable,
    [
      ...machine,
      ...args,
      "-chardev",
      windows ? "pipe,id=bridge,path=" + name : "socket,id=bridge,fd=3",
    ],
    { stdio: windows ? "pipe" : ["pipe", "pipe", "pipe", "pipe"], windowsHide: true },
  );

  const exited = new AbortController();
  const ready = AbortSignal.any([signal, exited.signal, AbortSignal.timeout(10000)]);
  const stop = () => child.kill();
  child.once("error", () => exited.abort());
  child.once("close", () => exited.abort());
  child.stdin.on("error", stop);
  child.stdout.on("error", stop);
  child.stderr.resume();

  let seq = 0;
  let pending: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  NodeReadline.createInterface({ input: child.stdout }).on("line", (line) => {
    if (!line.startsWith("{") || !pending) return;

    try {
      const reply: unknown = JSON.parse(line);

      if (!Predicate.isObject(reply) || !("id" in reply) || reply.id !== seq) return;

      if ("return" in reply) pending.resolve();
      else pending.reject(new Error("Desktop monitor rejected the operation."));
    } catch {
      stop();
    }
  });

  async function monitor(command: "qmp_capabilities" | "stop" | "cont") {
    if (pending) throw new Error("Desktop monitor is busy.");
    const cancel = AbortSignal.any([exited.signal, AbortSignal.timeout(5000), signal]);
    cancel.throwIfAborted();
    const request = (pending = Promise.withResolvers<void>());
    const abort = () => request.reject(new Error("Desktop monitor is unavailable."));
    cancel.addEventListener("abort", abort, { once: true });

    try {
      child.stdin.write(JSON.stringify({ execute: command, id: ++seq }) + "\n");
      await request.promise;
    } finally {
      cancel.removeEventListener("abort", abort);
      pending = undefined;
    }
  }

  try {
    const stream = windows ? await guestPipe(name, ready) : child.stdio[3];

    if (!(stream instanceof NodeNet.Socket)) throw new Error("Missing guest channel.");
    stream.on("error", stop);
    await monitor("qmp_capabilities");

    return { child, input: stream, output: stream, monitor };
  } catch (error) {
    stop();
    throw error;
  }
}
