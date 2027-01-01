// oxlint-disable effecttsgo/node-builtin-import -- Virtual and device desktops drive local processes, sockets and files at the Node boundary.
// The guest adapter uses private Node file descriptors and staged copies on the same filesystem.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";

import { DesktopError, type DesktopLaunch } from "@t3tools/contracts/testDesktop";

const privateName =
  /^(?:\.codex|\.claude|\.gemini|\.azure|\.gcloud|\.local|\.cache|\.op|\.password-store|\.gnupg|\.yarnrc(?:\.yml)?|\.envrc|\.cargo|\.gradle|\.m2|\.git|\.hg|\.svn|\.t3|\.ssh|\.aws|\.config|\.kube|\.docker|\.npmrc|\.netrc|\.pypirc|\.env(?:\..*)?|\.git-credentials|auth\.json|credentials(?:\..*)?|secrets?(?:\..*)?|id_(?:rsa|dsa|ed25519|ecdsa).*|.*\.(?:key|pem|pfx|p12|jks|keystore|kdbx))$/i;

type ReviewedFile = { source: string; path: string; identity: string };

const identity = (stat: NodeFS.BigIntStats) =>
  [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");

const invalid = () => new DesktopError({ reason: "files" });

export async function planDesktopFiles(workspace: string, launch: DesktopLaunch) {
  const files = new Map<string, ReviewedFile>();

  if (launch.kind === "empty") return [];
  const root = await NodeFSP.realpath(workspace);
  let bytes = 0;
  let nameBytes = 0;
  const visited = new Set<string>();

  async function visit(path: string, explicit: boolean) {
    if (visited.has(path)) return;
    const parts = path.split("/");

    if (
      path !== "." &&
      (path.length > 4096 ||
        parts.some(
          (part) =>
            !part ||
            part === ".." ||
            part === "." ||
            privateName.test(part) ||
            (NodePath.sep === "\\" &&
              (part.includes(":") ||
                /[. ]$/.test(part) ||
                /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) ||
            /[\\\x00-\x1f]/.test(part),
        ))
    ) {
      if (explicit) throw invalid();

      return;
    }

    const source = NodePath.resolve(root, path);
    const stat = await NodeFSP.lstat(source, { bigint: true });

    if (
      stat.isSymbolicLink() ||
      (stat.isFile() && stat.nlink !== 1n) ||
      (!stat.isFile() && !stat.isDirectory()) ||
      (await NodeFSP.realpath(source)) !== source
    ) {
      if (explicit) throw invalid();

      return;
    }

    visited.add(path);

    if (visited.size > 10000) throw invalid();

    if (stat.isDirectory()) {
      for (const entry of await NodeFSP.readdir(source)) {
        if (entry === "node_modules" || entry.startsWith(".")) continue;
        await visit(path === "." ? entry : NodePath.posix.join(path, entry), false);
      }

      return;
    }

    bytes += Number(stat.size);
    nameBytes += Buffer.byteLength(path);

    if (files.size >= 5000 || bytes > 512 * 1024 * 1024 || nameBytes > 512 * 1024) throw invalid();
    files.set(path, { source, path, identity: identity(stat) });
  }

  if (launch.kind === "build") {
    await visit(launch.path, true);

    if (!files.has(launch.path)) throw invalid();
  }

  for (const path of launch.paths) await visit(path, true);

  return Array.from(files.values());
}

// Only copy a descriptor still pointing at the reviewed regular file. A build
// may swap a parent directory for a symlink while the guest is booting.
export async function withDesktopFiles<T>(
  directory: string,
  files: readonly ReviewedFile[],
  run: (copies: readonly { source: string; path: string }[]) => Promise<T>,
) {
  const temp = await NodeFSP.mkdtemp(NodePath.join(directory, "staging-"));

  try {
    const copies = [];
    let remaining = 512 * 1024 * 1024;

    for (const { source, path, identity: reviewed } of files) {
      await using file = await NodeFSP.open(
        source,
        NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
      );

      const stat = await file.stat({ bigint: true });
      const handlePath = NodeProcess.platform === "linux" ? "/proc/self/fd/" + file.fd : source;

      if (
        !stat.isFile() ||
        identity(stat) !== reviewed ||
        (await NodeFSP.realpath(handlePath)) !== source ||
        stat.size > remaining
      )
        throw invalid();
      const size = Number(stat.size);
      remaining -= size;
      const target = NodePath.join(temp, path);
      await NodeFSP.mkdir(NodePath.dirname(target), { recursive: true, mode: 0o700 });
      await using copy = await NodeFSP.open(target, "wx", stat.mode & 0o111n ? 0o700 : 0o600);

      if (size > 0) {
        const buffer = Buffer.allocUnsafe(Math.min(size, 128 * 1024));
        let offset = 0;

        while (offset < size) {
          const { bytesRead } = await file.read(
            buffer,
            0,
            Math.min(buffer.length, size - offset),
            offset,
          );

          if (!bytesRead) throw invalid();
          await copy.writeFile(buffer.subarray(0, bytesRead));
          offset += bytesRead;
        }
      }

      if (identity(await file.stat({ bigint: true })) !== reviewed) throw invalid();
      copies.push({ source: target, path });
    }

    return await run(copies);
  } finally {
    await NodeFSP.rm(temp, { recursive: true, force: true });
  }
}
