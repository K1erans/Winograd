// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- Virtual and device desktops drive local processes, sockets and files at the Node boundary. Desktop stream and device timers run outside the Effect runtime.
// Each VM has one binary guest channel and an independent private monitor.
import * as Predicate from "effect/Predicate";
import type { DesktopInput, DesktopMachine } from "@t3tools/contracts/testDesktop";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { createBridge, type GuestOutput } from "./protocol.ts";
import { startHypervisor } from "./hypervisor.ts";
import { machineArgs, machineBridge, machineVars } from "./machine.ts";
import { desktopSetup, type Storage } from "./setup.ts";
import { useMachine } from "./podman.ts";

const execFile = NodeUtil.promisify(NodeChildProcess.execFile);

interface StartOptions {
  readonly id: string;
  readonly create: boolean;
  readonly width: number;
  readonly height: number;
  readonly machine?: DesktopMachine | undefined;
  readonly iso?: string | undefined;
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

const sandbox = [
  "--rm",
  "--pull=never",
  "--http-proxy=false",
  "--read-only",
  "--cap-drop=all",
  "--security-opt=no-new-privileges",
  "--log-driver=none",
  "--tmpfs=/control:rw,noexec,nosuid,nodev,size=1m",
  "-i",
];

async function launchMachine(
  options: StartOptions & { machine: DesktopMachine },
  disk: string,
  assets: Assets,
) {
  const { signal, log, machine } = options;
  const name = "winograd-desktop-" + NodeCrypto.randomUUID();
  const image = await assets.machineImageId(log, signal);
  const { spawn, run, kvm } = await assets.connect();
  signal.throwIfAborted();

  if (!kvm) log("KVM is unavailable. Using slower software emulation.");

  const qemu = machineArgs(machine, {
    kvm,
    iso: !!options.iso,
    width: options.width,
    height: options.height,
  });

  const child = spawn([
    "run",
    "--name",
    name,
    ...sandbox,
    ...(machine.network ? [] : ["--network=none"]),
    ...(kvm ? ["--device=/dev/kvm"] : []),
    "--tmpfs=/tmp:rw,noexec,nosuid,nodev,size=16m",
    "-v",
    disk + ":/guest.raw:Z",
    "-v",
    stateDir(disk) + ":/state:Z",
    ...(options.iso ? ["-v", options.iso + ":/install.iso:ro,z"] : []),
    image,
    "python3",
    "-I",
    "-c",
    machineBridge,
    JSON.stringify({ qemu, tpm: machine.os === "windows" }),
  ]);

  return {
    child,
    input: child.stdin,
    output: child.stdout,
    monitor: (command: "stop" | "cont") =>
      run(
        ["exec", name, "python3", "-I", "-c", monitorScript, command],
        AbortSignal.timeout(10000),
      ),
    cleanup: undefined,
  };
}

// UEFI variables and the TPM live beside a machine desktop's disk.
const stateDir = (disk: string) => disk.replace(/\.raw$/, ".state");

async function launchGuest(options: StartOptions, disk: string, assets: Assets, storage: Storage) {
  const { signal, log } = options;

  if (options.machine) return launchMachine({ ...options, machine: options.machine }, disk, assets);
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
    ...sandbox,
    "--network=none",
    ...(kvm ? ["--device=/dev/kvm"] : []),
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
      // A machine shuts down through ACPI, which can take an installer a while.
      const timeout = setTimeout(terminate, options.machine ? 60000 : 12000);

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
    const state = await NodeFSP.lstat(stateDir(source)).catch(() => undefined);

    try {
      if (state?.isDirectory()) {
        await NodeFSP.cp(stateDir(source), temporary, { recursive: true, errorOnExist: true });
        await NodeFSP.rm(stateDir(target), { recursive: true, force: true });
        await NodeFSP.rename(temporary, stateDir(target));
      }

      // Without reflinks, a plain copy would fill every hole of a sparse disk.
      if (storage === "linux")
        await execFile("cp", ["--reflink=auto", "--sparse=always", source, temporary]);
      else
        await NodeFSP.copyFile(
          source,
          temporary,
          NodeFS.constants.COPYFILE_FICLONE | NodeFS.constants.COPYFILE_EXCL,
        );

      await NodeFSP.rename(temporary, target);
    } finally {
      await NodeFSP.rm(temporary, { recursive: true, force: true });
    }
  }

  // A blank disk and fresh firmware variables for an installer to fill.
  async function blank(
    target: string,
    machine: DesktopMachine,
    log: (line: string) => void,
    signal: AbortSignal,
  ) {
    const { run } = await assets.connect();
    const image = await assets.machineImageId(log, signal);
    const state = stateDir(target);
    await NodeFSP.rm(state, { recursive: true, force: true });
    await NodeFSP.mkdir(state, { mode: 0o700 });

    try {
      await run([
        "run",
        ...sandbox.filter((flag) => flag !== "-i"),
        "--network=none",
        "-v",
        state + ":/state:Z",
        image,
        "cp",
        machineVars(machine),
        "/state/vars.fd",
      ]);
      const file = await NodeFSP.open(target + ".tmp", "wx", 0o600);

      try {
        await file.truncate(machine.diskGb * 1024 ** 3);
      } finally {
        await file.close();
      }

      await NodeFSP.rename(target + ".tmp", target);
    } catch (error) {
      await NodeFSP.rm(state, { recursive: true, force: true });
      await NodeFSP.rm(target + ".tmp", { force: true });
      throw error;
    }
  }

  const isos = NodePath.join(root, "isos");

  function iso(id: string) {
    if (!/^[0-9a-f-]{36}$/.test(id)) throw new Error("Invalid installer image ID.");

    return NodePath.join(isos, id + ".iso");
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

      if (options.machine && !assets.machines)
        throw new Error("Installer images are unavailable on this host.");

      if (!exists && options.create && options.machine) {
        options.log("Preparing an empty " + options.machine.diskGb + " GB disk…");
        await blank(target, options.machine, options.log, options.signal);
      } else if (!exists) {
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

      const install = options.machine?.isoId ? iso(options.machine.isoId) : undefined;
      const mounted = install && (await isDisk(install)) ? install : undefined;

      if (install && !mounted) options.log("Installer image removed. Starting from the disk.");

      options.log(
        options.machine
          ? options.machine.network
            ? "Starting the machine with internet access…"
            : "Starting the offline machine…"
          : "Starting the offline Linux desktop…",
      );

      const vm = await boot(
        {
          ...options,
          iso: mounted,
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
      else {
        await NodeFSP.rm(target, { force: true });
        await NodeFSP.rm(stateDir(target), { recursive: true, force: true });
      }
    },
    machines: assets.machines,
    async importIso(id: string, source: string) {
      await NodeFSP.mkdir(isos, { recursive: true, mode: 0o700 });
      const stat = await NodeFSP.stat(source);

      if (!stat.isFile()) throw new Error("Not a file.");
      await NodeFSP.copyFile(
        source,
        iso(id),
        NodeFS.constants.COPYFILE_FICLONE | NodeFS.constants.COPYFILE_EXCL,
      );

      return stat.size;
    },
    async receiveIso(id: string, size: number, body: AsyncIterable<Uint8Array>) {
      await NodeFSP.mkdir(isos, { recursive: true, mode: 0o700 });
      const part = iso(id) + ".part";
      const file = await NodeFSP.open(part, "wx", 0o600);
      let received = 0;

      try {
        try {
          for await (const chunk of body) {
            received += chunk.byteLength;

            if (received > size) throw new Error("Upload larger than declared.");
            // write() may store only part of a chunk when the disk fills; writeFile() finishes it or throws.
            await file.writeFile(chunk);
          }
        } finally {
          await file.close();
        }

        if (received !== size) throw new Error("Upload incomplete.");
        await NodeFSP.rename(part, iso(id));
      } finally {
        await NodeFSP.rm(part, { force: true });
      }
    },
    removeIso: (id: string) => NodeFSP.rm(iso(id), { force: true }),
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
