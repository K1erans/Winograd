// oxlint-disable effecttsgo/node-builtin-import -- Virtual and device desktops drive local processes, sockets and files at the Node boundary.
// The guest adapter uses private Node file descriptors and staged copies on the same filesystem.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";
import { planDesktopFiles, withDesktopFiles } from "./DesktopFiles.ts";

it("copies regular project files and excludes links, private metadata and credentials even when explicitly named", async () => {
  const temp = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "desktop-test-"));

  try {
    const root = NodePath.join(temp, "project");
    await NodeFSP.mkdir(NodePath.join(root, ".git"), { recursive: true });
    await NodeFSP.writeFile(NodePath.join(root, ".git/config"), "secret");
    await NodeFSP.writeFile(NodePath.join(root, ".env.local"), "secret");
    await NodeFSP.mkdir(NodePath.join(root, ".codex"));

    for (const path of [".codex/auth.json", ".envrc", ".yarnrc.yml"])
      await NodeFSP.writeFile(NodePath.join(root, path), "secret");
    const bytes = Buffer.alloc(260001, 254);
    await NodeFSP.writeFile(NodePath.join(root, "build"), bytes);
    await NodeFSP.mkdir(NodePath.join(root, "assets"));
    await NodeFSP.writeFile(NodePath.join(root, "assets", "icon"), "picture");
    await NodeFSP.symlink(temp, NodePath.join(root, "outside"), "junction");
    const files = await planDesktopFiles(root, { kind: "build", path: "build", paths: ["."] });
    expect(files.map((file) => file.path)).toEqual(["build", "assets/icon"]);
    await withDesktopFiles(temp, files, async (copies) => {
      expect(copies[0]?.source).not.toBe(NodePath.join(root, "build"));
      expect((await NodeFSP.readFile(copies[0]!.source)).equals(bytes)).toBe(true);
      expect(await NodeFSP.readFile(copies[1]!.source, "utf8")).toBe("picture");
    });

    await NodeFSP.writeFile(NodePath.join(root, "build"), "changed");
    await expect(withDesktopFiles(temp, files, async () => {})).rejects.toThrow();

    for (const path of [
      ".codex/auth.json",
      ".yarnrc.yml",
      ".envrc",
      "../project/build",
      "outside/project/build",
      "outside\\project\\build",
      "C:/Windows",
      "build::$DATA",
      ".git/config",
      ".env.local",
      "/etc/passwd",
    ]) {
      await expect(planDesktopFiles(root, { kind: "build", path, paths: [] })).rejects.toThrow();
    }
  } finally {
    await NodeFSP.rm(temp, { recursive: true, force: true });
  }
});
