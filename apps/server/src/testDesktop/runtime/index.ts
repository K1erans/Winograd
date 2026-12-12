// @effect-diagnostics nodeBuiltinImport:off globalTimers:off
// QEMU exposes one binary stdio channel and a private Unix monitor per VM.
import * as Predicate from "effect/Predicate";
import type { DesktopInput } from "@t3tools/contracts";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";

import { createBridge, type GuestOutput } from "./protocol.ts";
import { desktopSetup, localPodman } from "./setup.ts";

interface StartOptions {
  readonly id: string;
  readonly create: boolean;
  readonly width: number;
  readonly height: number;
  readonly signal: AbortSignal;
  readonly log: (line: string) => void;
  readonly emit: (event: GuestOutput) => void;
  readonly exited: () => void;
}

// QEMU's stop command drains writes before it replies. Always resume the
// original VM, including if disk space runs out while copying the snapshot.
async function monitor(socketPath: string, command: "stop" | "cont") {
  const socket = NodeNet.createConnection(socketPath);
  socket.setTimeout(5000, () => socket.destroy(new Error("Desktop monitor timed out.")));
  const lines = NodeReadline.createInterface({ input: socket });

  try {
    for await (const line of lines) {
      const response: unknown = JSON.parse(line);

      if (!Predicate.isObject(response)) break;

      if ("QMP" in response) socket.write('{"execute":"qmp_capabilities","id":1}\n');

      if ("error" in response) break;

      if ("return" in response && "id" in response) {
        if (response.id === 2) return;
        socket.write(JSON.stringify({ execute: command, id: 2 }) + "\n");
      }
    }

    throw new Error("Desktop monitor rejected snapshot command.");
  } finally {
    lines.close();
    socket.destroy();
  }
}

async function boot(options: StartOptions, disk: string, assets: ReturnType<typeof desktopSetup>) {
  const { signal, log, emit, width, height } = options;
  const imageId = await assets.imageId();
  signal.throwIfAborted();
  const control = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "winograd-display-"));
  const socketPath = NodePath.join(control, "monitor");

  const child = localPodman([
    "run",
    "--rm",
    "--pull=never",
    "--network=none",
    "--http-proxy=false",
    "--device=/dev/kvm",
    "--read-only",
    "--cap-drop=all",
    "--security-opt=no-new-privileges",
    "--log-driver=none",
    "-i",
    "-v",
    assets.image + ":/boot:ro,z",
    "-v",
    disk + ":/guest.raw:Z",
    "-v",
    control + ":/control:Z",
    imageId,
    "qemu-system-x86_64",
    "-enable-kvm",
    "-cpu",
    "host",
    "-smp",
    "2",
    "-m",
    "2048",
    "-nodefaults",
    "-display",
    "none",
    "-no-reboot",
    "-nic",
    "none",
    "-kernel",
    "/boot/kernel",
    "-initrd",
    "/boot/initrd",
    "-append",
    "root=/dev/vda rw panic=1",
    "-drive",
    "file=/guest.raw,if=virtio,format=raw",
    "-device",
    "virtio-serial-pci",
    "-chardev",
    "stdio,id=bridge,signal=off",
    "-device",
    "virtserialport,chardev=bridge,name=winograd",
    "-qmp",
    "unix:/control/monitor,server=on,wait=off",
  ]);

  const bridge = createBridge(child.stdin, emit, log);
  const terminate = () => child.kill();
  child.once("error", bridge.close);
  child.stdin.on("error", terminate);
  child.stderr.resume();
  child.stdout.on("data", (chunk: Buffer) => {
    try {
      bridge.receive(chunk);
    } catch {
      log("The desktop sent an invalid packet.");
      terminate();
    }
  });
  let started = false;

  const closed = new Promise<void>((resolve) => {
    child.once("close", () => {
      signal.removeEventListener("abort", terminate);
      bridge.close();

      if (started) options.exited();
      resolve();
    });
  }).finally(() => NodeFSP.rm(control, { force: true, recursive: true }));

  signal.addEventListener("abort", terminate, { once: true });
  const deadline = setTimeout(terminate, 90000);

  try {
    if (signal.aborted) terminate();
    await bridge.ready;
    await bridge.request({ type: "resize", width, height });
    signal.throwIfAborted();
    started = true;
  } catch (error) {
    terminate();
    await closed;
    throw error;
  } finally {
    clearTimeout(deadline);
  }

  return {
    async stop() {
      const timeout = setTimeout(terminate, 12000);

      try {
        bridge.write({ type: "stop" });
        await closed;
      } finally {
        clearTimeout(timeout);
      }
    },
    async snapshot(copy: () => Promise<void>) {
      await bridge.request({ type: "sync" });

      try {
        await monitor(socketPath, "stop");
        await copy();
      } finally {
        await monitor(socketPath, "cont");
      }
    },
    launch: bridge.launch,
    input(event: DesktopInput) {
      if (!bridge.write(event)) emit({ type: "error", message: "Desktop input is unavailable." });
    },
    stream(visible: boolean, audio: boolean) {
      bridge.write({ type: "stream", visible, audio });
    },
  };
}

export function createDesktopRuntime(root: string) {
  const assets = desktopSetup(root);
  const disks = NodePath.join(root, "disks");
  const active = new Map<string, Awaited<ReturnType<typeof boot>>>();

  function disk(id: string) {
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(id)) throw new Error("Invalid desktop disk ID.");

    return NodePath.join(disks, id + ".raw");
  }

  async function copy(source: string, target: string) {
    if (!(await NodeFSP.lstat(source)).isFile()) throw new Error("Invalid source disk.");
    const temporary = NodePath.join(disks, NodeCrypto.randomUUID() + ".tmp");

    try {
      await NodeFSP.copyFile(
        source,
        temporary,
        NodeFS.constants.COPYFILE_FICLONE | NodeFS.constants.COPYFILE_EXCL,
      );
      await NodeFSP.rename(temporary, target);
    } finally {
      await NodeFSP.rm(temporary, { force: true });
    }
  }

  return {
    inspect: assets.inspect,
    setup: assets.setup,
    removeSetup: assets.removeSetup,
    async start(options: StartOptions) {
      const { id } = options;

      if (active.has(id)) throw new Error("Desktop is already running.");
      const target = disk(id);
      await NodeFSP.mkdir(disks, { recursive: true, mode: 0o700 });

      const info = await NodeFSP.lstat(target).catch((cause: unknown) => {
        if (Predicate.isObject(cause) && cause.code === "ENOENT") return null;
        throw cause;
      });

      if (!info) {
        if (!options.create) {
          options.log("Saved disk missing. Restore a snapshot or create a new desktop.");
          throw new Error("Missing desktop disk.");
        }

        options.log("Preparing an independent desktop disk…");
        await copy(NodePath.join(assets.image, "base.raw"), target);
      } else if (!info.isFile()) throw new Error("Invalid desktop disk.");
      options.log("Starting the offline Linux desktop…");

      const vm = await boot(
        {
          ...options,
          exited: () => {
            active.delete(id);
            options.exited();
          },
        },
        target,
        assets,
      );

      active.set(id, vm);

      return vm;
    },
    async discard(id: string) {
      if (active.has(id)) throw new Error("Stop the desktop before discarding it.");
      await NodeFSP.rm(disk(id), { force: true });
    },
    async clone(sourceId: string, targetId: string) {
      if (active.has(targetId) || sourceId === targetId)
        throw new Error("Invalid desktop destination.");
      const from = disk(sourceId);
      const to = disk(targetId);
      const running = active.get(sourceId);

      if (running) await running.snapshot(() => copy(from, to));
      else await copy(from, to);
    },
  };
}
