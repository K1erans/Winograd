// oxlint-disable effecttsgo/node-builtin-import -- Virtual and device desktops drive local processes, sockets and files at the Node boundary.
// Only the host's rootless engine or its local Podman machine may receive guest data.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeProcess from "node:process";
import * as Schema from "effect/Schema";

const spawnPodman = (args: string[]) =>
  NodeChildProcess.spawn("podman", args, { stdio: "pipe", windowsHide: true });

async function command(
  args: string[],
  signal?: AbortSignal,
  input = "",
  progress?: (line: string) => void,
) {
  signal?.throwIfAborted();
  const child = spawnPodman(args);
  const abort = () => child.kill();
  signal?.addEventListener("abort", abort, { once: true });
  let output = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    output = (output + chunk).slice(-8192);

    for (const line of chunk.split("\n")) {
      if (/^(STEP |Need to get |Fetched |Setting up (linux-image|xfce4 |qemu-system-))/.test(line))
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

const defaultMachine = "podman-machine-default";

const parseMachine = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Tuple([
      Schema.Struct({
        State: Schema.Literal("running"),
        Rootful: Schema.Literal(false),
        Name: Schema.Literal(defaultMachine),
        SSHConfig: Schema.Struct({
          RemoteUsername: Schema.String.check(Schema.isPattern(/^[\w.-]+$/)),
          Port: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 })),
          IdentityPath: Schema.NonEmptyString,
        }),
      }),
    ]),
  ),
);

export const useMachine = NodeProcess.platform === "win32" || NodeProcess.platform === "darwin";

export async function connectPodman() {
  const signal = AbortSignal.timeout(10000);
  let prefix = ["--remote=false"];
  let kvm = true;

  if (useMachine) {
    const [machine] = parseMachine(await command(["machine", "inspect", defaultMachine], signal));
    const { RemoteUsername, Port, IdentityPath } = machine.SSHConfig;

    const info = await command(
      [
        "machine",
        "ssh",
        defaultMachine,
        "id -u; if test -r /dev/kvm && test -w /dev/kvm; then echo kvm; fi",
      ],
      signal,
    );

    const [uid, accelerator] = info.split(/\s+/);

    if (!uid || !/^[1-9]\d*$/.test(uid)) throw new Error("Expected a rootless Podman machine.");
    kvm = accelerator === "kvm";
    prefix = [
      "--url",
      "ssh://" + RemoteUsername + "@127.0.0.1:" + Port + "/run/user/" + uid + "/podman/podman.sock",
      "--identity",
      IdentityPath,
    ];
  } else {
    if (NodeProcess.platform !== "linux") throw new Error("Unsupported desktop host.");
    await NodeFSP.access("/dev/kvm", NodeFS.constants.R_OK | NodeFS.constants.W_OK);
  }

  const run = (args: string[], ...rest: ParametersAfterArgs) =>
    command([...prefix, ...args], ...rest);

  const info = await run(
    ["info", "--format", "{{.Host.Arch}} {{.Host.Security.Rootless}}"],
    signal,
  );

  if (info !== "amd64 true" && info !== "arm64 true") throw new Error("Expected rootless Podman.");

  return {
    kvm,
    arm: info === "arm64 true",
    run,
    spawn: (args: string[]) => spawnPodman([...prefix, ...args]),
  };
}

type ParametersAfterArgs = [
  signal?: AbortSignal,
  input?: string,
  progress?: (line: string) => void,
];

export type Podman = Awaited<ReturnType<typeof connectPodman>>;
