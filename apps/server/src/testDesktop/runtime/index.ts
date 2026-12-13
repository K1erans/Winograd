// @effect-diagnostics nodeBuiltinImport:off globalTimers:off
// Each VM has one binary guest channel and an independent private monitor.
import * as Predicate from "effect/Predicate";
import type { DesktopInput } from "@t3tools/contracts";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { createBridge, type GuestOutput } from "./protocol.ts";
import { startHypervisor } from "./hypervisor.ts";
import { desktopSetup, type Storage } from "./setup.ts";
import { useMachine } from "./podman.ts";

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

// Unix sockets cannot cross a Podman machine's shared filesystem. Only
// acknowledge stop/continue after QEMU replies, ignoring unsolicited events.
const monitorScript = String.raw`
import json, socket, sys
with socket.socket(socket.AF_UNIX) as client:
    client.settimeout(5)
    client.connect('/control/monitor')
    with client.makefile('rb') as stream:
        if 'QMP' not in json.loads(stream.readline()):
            sys.exit(1)
        for seq,cmd in enumerate(['qmp_capabilities',sys.argv[1]]):
            client.sendall(json.dumps(dict(execute=cmd,id=seq)).encode()+b'\n')
            while True:
                reply=json.loads(stream.readline())
                if 'error' in reply:
                    sys.exit(1)
                if reply.get('id')==seq and 'return' in reply:
                    break
`;

type Assets = ReturnType<typeof desktopSetup>;

async function launchGuest(options: StartOptions, disk: string, assets: Assets, storage: Storage) {
  const { signal, log } = options;
  const name = "winograd-desktop-" + NodeCrypto.randomUUID();
  const local = storage === "host";
  const guest = storage === "volume" ? "/disk/guest.raw" : "/guest.raw";

  const args = [
    "-smp",
    NodeOS.availableParallelism() >= 8 ? "4" : "2",
    "-m",
    "2048",
    "-no-reboot",
    "-kernel",
    local ? NodePath.join(assets.image, "kernel") : "/boot/kernel",
    "-initrd",
    local ? NodePath.join(assets.image, "initrd") : "/boot/initrd",
    "-append",
    "root=/dev/vda rw panic=1",
    // The guest listens on vport0p1. Register its controller before the disk.
    "-device",
    "virtio-serial-pci",
    "-device",
    "virtserialport,chardev=bridge,name=winograd",
    ...(local
      ? [
          "-blockdev",
          JSON.stringify({
            driver: "qcow2",
            "node-name": "guest",
            backing: null,
            file: { driver: "file", filename: disk },
          }),
          "-device",
          "virtio-blk-pci,drive=guest",
        ]
      : ["-drive", "file=" + guest + ",if=virtio,format=raw"]),
  ];

  signal.throwIfAborted();

  if (local) return { ...(await startHypervisor(args, name, signal)), cleanup: undefined };
  const imageId = await assets.imageId();
  const { spawn, run, arm, kvm } = await assets.connect();
  signal.throwIfAborted();

  const monitor = (command: "stop" | "cont") =>
    run(["exec", name, "python3", "-I", "-c", monitorScript, command], AbortSignal.timeout(10000));

  if (!kvm) log("Nested KVM is unavailable. Using slower software emulation.");

  const child = spawn([
    "run",
    "--name",
    name,
    "--rm",
    "--pull=never",
    "--network=none",
    "--http-proxy=false",
    ...(kvm ? ["--device=/dev/kvm"] : []),
    "--read-only",
    "--cap-drop=all",
    "--security-opt=no-new-privileges",
    "--log-driver=none",
    "--tmpfs=/control:rw,noexec,nosuid,nodev,size=1m",
    "-i",
    "-v",
    assets.base + (useMachine ? ":/boot:ro" : ":/boot:ro,z"),
    "-v",
    disk + (useMachine ? ":/disk" : ":/guest.raw:Z"),
    imageId,
    ...(arm ? ["qemu-system-aarch64", "-machine", "virt"] : ["qemu-system-x86_64"]),
    "-accel",
    kvm ? "kvm" : "tcg,thread=multi",
    "-cpu",
    kvm ? "host" : "max",
    "-nodefaults",
    "-display",
    "none",
    "-nic",
    "none",
    ...args,
    "-chardev",
    "stdio,id=bridge,signal=off",
    "-qmp",
    "unix:/control/monitor,server=on,wait=off",
  ]);

  return {
    child,
    input: child.stdin,
    output: child.stdout,
    monitor,
    cleanup: useMachine
      ? () => run(["rm", "--force", "--ignore", name], AbortSignal.timeout(15000))
      : undefined,
  };
}

async function boot(options: StartOptions, disk: string, assets: Assets, storage: Storage) {
  const { signal, log, emit, width, height } = options;

  const { child, input, output, monitor, cleanup } = await launchGuest(
    options,
    disk,
    assets,
    storage,
  );

  const bridge = createBridge(input, emit, log);

  const terminate = () => {
    child.kill();
  };

  child.once("error", bridge.close);
  input.on("error", terminate);
  child.stderr.resume();
  output.on("data", (chunk: Buffer) => {
    try {
      bridge.receive(chunk);
    } catch {
      log("The desktop sent an invalid packet.");
      terminate();
    }
  });
  let started = false;

  const closed = new Promise<void>((resolve) => {
    child.once("close", (code) => {
      signal.removeEventListener("abort", terminate);
      bridge.close();

      const finish = () => {
        if (started) options.exited();
        resolve();
      };

      // Killing a remote client leaves its container running inside the machine.
      // Wait for the disk to be released before allowing a retry or discard.
      if (cleanup && code !== 0) void cleanup().then(finish, finish);
      else finish();
    });
  });

  signal.addEventListener("abort", terminate, { once: true });
  const deadline = setTimeout(terminate, storage === "volume" ? 240000 : 90000);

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
        await monitor("stop");
        await copy();
      } finally {
        await monitor("cont");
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

  function disk(id: string, storage: Storage) {
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(id)) throw new Error("Invalid desktop disk ID.");

    return storage === "volume"
      ? assets.prefix + "-disk-" + id
      : NodePath.join(disks, id + (storage === "host" ? ".qcow2" : ".raw"));
  }

  async function isDisk(path: string) {
    try {
      if (!(await NodeFSP.lstat(path)).isFile()) throw new Error("Invalid desktop disk.");

      return true;
    } catch (cause) {
      if (Predicate.isObject(cause) && cause.code === "ENOENT") return false;
      throw cause;
    }
  }

  async function copy(source: string, target: string, storage: Storage) {
    if (storage === "volume") {
      const { run } = await assets.connect();

      if (!(await assets.hasVolume(source))) throw new Error("Missing desktop disk.");
      await run(["volume", "create", target]);

      try {
        await run([
          "run",
          "--rm",
          "--pull=never",
          "--network=none",
          "--http-proxy=false",
          "--read-only",
          "--cap-drop=all",
          "--security-opt=no-new-privileges",
          "-v",
          source + ":/from:ro",
          "-v",
          target + ":/to",
          await assets.imageId(),
          "cp",
          "--reflink=auto",
          "--sparse=always",
          source === assets.base ? "/from/base.raw" : "/from/guest.raw",
          "/to/guest.raw",
        ]);
      } catch (error) {
        await assets.removeVolume(target);
        throw error;
      }

      return;
    }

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
      const storage = await assets.storage();
      const target = disk(id, storage);

      if (storage !== "volume") await NodeFSP.mkdir(disks, { recursive: true, mode: 0o700 });
      const exists = storage === "volume" ? await assets.hasVolume(target) : await isDisk(target);

      if (!exists) {
        if (!options.create) {
          options.log("Saved disk missing. Restore a snapshot or create a new desktop.");
          throw new Error("Missing desktop disk.");
        }

        options.log("Preparing an independent desktop disk…");

        const base =
          storage === "volume"
            ? assets.base
            : NodePath.join(assets.image, storage === "host" ? "base.qcow2" : "base.raw");

        await copy(base, target, storage);
      }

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
        storage,
      );

      active.set(id, vm);

      return vm;
    },
    async discard(id: string) {
      if (active.has(id)) throw new Error("Stop the desktop before discarding it.");

      const storage = await assets.storage();
      const target = disk(id, storage);

      if (storage === "volume") await assets.removeVolume(target);
      else await NodeFSP.rm(target, { force: true });
    },
    async clone(sourceId: string, targetId: string) {
      if (active.has(targetId) || sourceId === targetId)
        throw new Error("Invalid desktop destination.");
      const storage = await assets.storage();
      const from = disk(sourceId, storage);
      const to = disk(targetId, storage);
      const running = active.get(sourceId);

      if (running) await running.snapshot(() => copy(from, to, storage));
      else await copy(from, to, storage);
    },
  };
}
