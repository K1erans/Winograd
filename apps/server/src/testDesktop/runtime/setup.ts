// oxlint-disable effecttsgo/node-builtin-import -- Virtual and device desktops drive local processes, sockets and files at the Node boundary.
// A host hypervisor needs local disk files. A Podman machine uses volumes
// to keep sparse files inside Linux without sharing a host directory.
import type { DesktopHost } from "@t3tools/contracts/testDesktop";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";

import { hostAcceleration } from "./hypervisor.ts";
import { containerfile, prepareDisk } from "./image.ts";
import { machineContainerfile } from "./machine.ts";
import { connectPodman, useMachine, type Podman } from "./podman.ts";

export type Storage = "linux" | "host" | "volume";

export function desktopSetup(root: string) {
  const image = NodePath.join(root, "image");

  const prefix =
    "winograd-desktop-" + NodeCrypto.createHash("sha256").update(root).digest("hex").slice(0, 20);

  const tag = "localhost/" + prefix;
  const base = useMachine ? prefix + "-base" : image;
  let engine: Podman | undefined;
  const connect = async () => (engine ??= await connectPodman());

  // Keep snapshots addressable after removing and reinstalling guest tools.
  const selection = NodePath.join(root, "storage");

  async function savedStorage(): Promise<Storage | undefined> {
    if (!useMachine) return "linux";

    const saved = await NodeFSP.readFile(selection, "utf8").catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;

        return undefined;
      },
    );

    if (saved === "host" || saved === "volume") return saved;

    if (saved !== undefined) throw new Error("Unknown desktop storage type.");

    return undefined;
  }

  let preferred: Storage = "volume";
  const storage = async () => (await savedStorage()) ?? preferred;

  const details = {
    location: root,
    source: "Debian 13 · docker.io/library/debian and signed deb.debian.org packages",
    download: "About 300 MB download. Allow 6 GiB for setup and up to 8 GiB per disk.",
  };

  async function imageId() {
    const id = (await NodeFSP.readFile(NodePath.join(image, "id"), "utf8"))
      .trim()
      .replace(/^sha256:/, "");

    if (!/^[a-f0-9]{64}$/.test(id)) throw new Error("Invalid runtime image");

    return id;
  }

  async function checkFiles(baseName: string) {
    for (const name of ["kernel", "initrd", baseName]) {
      if (!(await NodeFSP.lstat(NodePath.join(image, name))).isFile())
        throw new Error("Invalid desktop setup.");
    }
  }

  async function inspect(): Promise<DesktopHost> {
    const saved = await savedStorage();

    if (saved === "host") {
      if (!(await hostAcceleration())) {
        return {
          ...details,
          status: "unavailable",
          log: "Check host QEMU and enable Windows Hypervisor Platform or macOS Hypervisor Framework.",
        };
      }

      // The local hypervisor only needs the Podman builder during setup.
      try {
        await checkFiles("base.qcow2");

        return { ...details, status: "ready", log: "" };
      } catch {
        // An interrupted installation can be rebuilt from the Podman machine.
      }
    }

    try {
      engine = await connectPodman();
    } catch {
      engine = undefined;

      return {
        ...details,
        status: "unavailable",
        log: useMachine
          ? "Start the default local rootless Podman machine (x86-64 or ARM64), then restart Winograd."
          : "Requires x86-64 or ARM64 Linux, access to /dev/kvm and local rootless Podman.",
      };
    }

    preferred = saved ?? (!engine.kvm && (await hostAcceleration(engine.arm)) ? "host" : "volume");
    const location = preferred === "volume" ? "podman-machine-default · " + prefix : root;

    const log =
      preferred === "volume" && !engine.kvm
        ? "Software emulation is slow. For hardware acceleration use host QEMU with WHPX or HVF before first setup."
        : "";

    const host = { ...details, location, log };

    if (preferred === "host") return { ...host, status: "missing" };

    try {
      if (preferred === "volume")
        await engine.run(["volume", "exists", base], AbortSignal.timeout(5000));
      else await checkFiles("base.raw");

      await engine.run(["image", "exists", await imageId()], AbortSignal.timeout(5000));

      return { ...host, status: "ready" };
    } catch {
      return { ...host, status: "missing" };
    }
  }

  async function setup(signal: AbortSignal, log: (line: string) => void) {
    const host = await inspect();

    if (host.status === "ready") return;

    if (host.status !== "missing") throw new Error(host.log);
    const { run, arm } = await connect();
    const kind = await storage();
    await NodeFSP.mkdir(root, { recursive: true, mode: 0o700 });
    const staging = await NodeFSP.mkdtemp(NodePath.join(root, ".prepare-"));

    try {
      await NodeFSP.writeFile(
        NodePath.join(staging, "Containerfile"),
        containerfile(arm, kind === "host"),
      );
      log("Fetching the pinned Debian base image and verifying signed packages…");
      await run(["build", "--pull=missing", "--tag", tag, staging], signal, "", log);
      const id = await run(["image", "inspect", "--format", "{{.Id}}", tag], signal);
      await NodeFSP.writeFile(NodePath.join(staging, "id"), id);
      log("Creating the offline desktop disk…");
      const args = ["run", "--pull=never", "--network=none", "--http-proxy=false", "-i"];

      if (kind === "host") {
        const name = prefix + "-" + NodeCrypto.randomUUID();

        try {
          // Transfer only allocated blocks. Never mount a Windows or macOS directory in the builder.
          await run(
            [...args, "--name", name, id, "bash"],
            signal,
            "mkdir /out\n" +
              prepareDisk +
              "\nqemu-img convert -f raw -O qcow2 /out/base.raw /out/base.qcow2\nrm /out/base.raw\n",
          );
          await run(["cp", name + ":/out/.", staging], signal);
        } finally {
          await run(["rm", "--force", "--ignore", name], AbortSignal.timeout(15000));
        }
      } else {
        await run(
          [...args, "--rm", "-v", useMachine ? base + ":/out" : staging + ":/out:Z", id, "bash"],
          signal,
          prepareDisk,
        );
      }

      signal.throwIfAborted();
      await NodeFSP.rm(image, { recursive: true, force: true });
      await NodeFSP.rename(staging, image);

      if (useMachine && !(await savedStorage()))
        await NodeFSP.writeFile(selection, kind, { flag: "wx" });
    } finally {
      await NodeFSP.rm(staging, { recursive: true, force: true });
    }
  }

  // Machine desktops need firmware and a TPM, not the Linux desktop. Build that
  // image on first use so existing setups keep working without a reinstall.
  const machineDir = NodePath.join(root, "machine");
  let machineBuild: Promise<string> | undefined;

  async function buildMachineImage(log: (line: string) => void) {
    const { run } = await connect();
    const saved = await NodeFSP.readFile(NodePath.join(machineDir, "id"), "utf8").catch(() => "");

    if (/^[a-f0-9]{64}$/.test(saved)) {
      try {
        await run(["image", "exists", saved], AbortSignal.timeout(5000));

        return saved;
      } catch {
        // Rebuild an image that was pruned from the engine.
      }
    }

    log("Preparing UEFI and TPM tools for installer images (one-time, about 100 MB)…");
    await NodeFSP.mkdir(machineDir, { recursive: true, mode: 0o700 });
    await NodeFSP.writeFile(NodePath.join(machineDir, "Containerfile"), machineContainerfile);
    await run(
      ["build", "--pull=missing", "--tag", tag + "-machine", machineDir],
      AbortSignal.timeout(1800000),
      "",
      log,
    );

    const id = (await run(["image", "inspect", "--format", "{{.Id}}", tag + "-machine"]))
      .trim()
      .replace(/^sha256:/, "");

    if (!/^[a-f0-9]{64}$/.test(id)) throw new Error("Invalid machine image");
    await NodeFSP.writeFile(NodePath.join(machineDir, "id"), id);

    return id;
  }

  // One shared build serves every launch, and each caller stops waiting on its own abort.
  function machineImageId(log: (line: string) => void, signal: AbortSignal) {
    if (signal.aborted) return Promise.reject(signal.reason);

    const build = (machineBuild ??= buildMachineImage(log).finally(() => {
      machineBuild = undefined;
    }));

    return new Promise<string>((resolve, reject) => {
      const abort = () => reject(signal.reason);

      signal.addEventListener("abort", abort, { once: true });
      build.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
    });
  }

  // Installer images need local bind mounts and an x86-64 KVM host.
  const machines = !useMachine && NodeProcess.arch === "x64";

  async function hasVolume(name: string) {
    const { run } = await connect();

    return (await run(["volume", "ls", "-q", "--filter", "name=^" + name + "$"])) === name;
  }

  async function removeVolume(name: string) {
    const { run } = await connect();

    if (await hasVolume(name)) await run(["volume", "rm", name]);
  }

  async function removeSetup(hasSavedDisks = true) {
    const { run } = await connect();

    if ((await storage()) === "volume") await removeVolume(base);
    await run(["rmi", "--ignore", "--no-prune", tag]);
    await NodeFSP.rm(image, { recursive: true, force: true });

    if (useMachine && !hasSavedDisks) await NodeFSP.rm(selection, { force: true });

    if (machines) {
      await run(["rmi", "--ignore", "--no-prune", tag + "-machine"]);
      await NodeFSP.rm(machineDir, { recursive: true, force: true });
    }
  }

  return {
    image,
    storage,
    base,
    prefix,
    connect,
    hasVolume,
    removeVolume,
    imageId,
    inspect,
    setup,
    removeSetup,
    machines,
    machineImageId,
  };
}
