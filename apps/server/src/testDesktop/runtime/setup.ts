// @effect-diagnostics nodeBuiltinImport:off
// Podman needs an interactive stdin for guest image preparation and a long-running duplex connection.
import type { DesktopHost } from "@t3tools/contracts";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { containerfile, prepareDisk } from "./image.ts";

export const localPodman = (args: string[]) =>
  NodeChildProcess.spawn("podman", ["--remote=false", ...args], { stdio: "pipe" });

async function run(
  args: string[],
  signal?: AbortSignal,
  input = "",
  progress?: (line: string) => void,
) {
  signal?.throwIfAborted();
  const child = localPodman(args);
  const abort = () => child.kill();
  signal?.addEventListener("abort", abort, { once: true });
  let output = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    output = (output + chunk).slice(-512);

    for (const line of chunk.split("\n")) {
      if (
        /^(STEP |Need to get |Fetched |Setting up (linux-image|xfce4 |qemu-system-x86 ))/.test(line)
      )
        progress?.(line.slice(0, 160));
    }
  });
  child.stderr.resume();
  child.stdin.on("error", () => {}).end(input);

  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });

    signal?.throwIfAborted();

    if (code !== 0) throw new Error("Podman could not complete the desktop operation.");

    return output.trim();
  } finally {
    signal?.removeEventListener("abort", abort);
  }
}

export function desktopSetup(root: string) {
  const image = NodePath.join(root, "image");

  const tag =
    "localhost/winograd-desktop-" +
    NodeCrypto.createHash("sha256").update(root).digest("hex").slice(0, 20);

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

  async function inspect(): Promise<DesktopHost> {
    const unavailable = {
      ...details,
      status: "unavailable" as const,
      log: "Requires Linux x86-64, access to /dev/kvm and local rootless Podman.",
    };

    // oxlint-disable-next-line t3code/no-global-process-runtime -- Podman requires local host verification before it can run a KVM guest.
    if (NodeOS.platform() !== "linux" || NodeOS.arch() !== "x64") return unavailable;

    try {
      await NodeFSP.access("/dev/kvm", NodeFS.constants.R_OK | NodeFS.constants.W_OK);

      if (
        (await run(
          ["info", "--format", "{{.Host.Security.Rootless}}"],
          AbortSignal.timeout(5000),
        )) !== "true"
      )
        return unavailable;
    } catch {
      return unavailable;
    }

    try {
      for (const name of ["kernel", "initrd", "base.raw"])
        await NodeFSP.access(NodePath.join(image, name));
      await run(["image", "exists", await imageId()], AbortSignal.timeout(5000));

      return { ...details, status: "ready", log: "" };
    } catch {
      return { ...details, status: "missing", log: "" };
    }
  }

  async function setup(signal: AbortSignal, log: (line: string) => void) {
    const host = await inspect();

    if (host.status === "ready") return;

    if (host.status !== "missing") throw new Error(host.log);
    await NodeFSP.mkdir(root, { recursive: true, mode: 0o700 });
    const staging = await NodeFSP.mkdtemp(NodePath.join(root, ".prepare-"));

    try {
      await NodeFSP.writeFile(NodePath.join(staging, "Containerfile"), containerfile);
      log("Fetching the pinned Debian base image and verifying signed packages…");
      await run(
        [
          "build",
          "--pull=missing",
          "--iidfile",
          NodePath.join(staging, "id"),
          "--tag",
          tag,
          staging,
        ],
        signal,
        "",
        log,
      );
      log("Creating the offline desktop disk…");
      await run(
        [
          "run",
          "--rm",
          "--pull=never",
          "--network=none",
          "--http-proxy=false",
          "-i",
          "-v",
          staging + ":/out:Z",
          tag,
          "bash",
        ],
        signal,
        prepareDisk,
      );
      signal.throwIfAborted();
      await NodeFSP.rm(image, { recursive: true, force: true });
      await NodeFSP.rename(staging, image);
    } finally {
      await NodeFSP.rm(staging, { recursive: true, force: true });
    }
  }

  async function removeSetup() {
    await run(["rmi", "--ignore", "--no-prune", tag]);
    await NodeFSP.rm(image, { recursive: true, force: true });
  }

  return { image, imageId, inspect, setup, removeSetup };
}
