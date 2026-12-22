// oxlint-disable effecttsgo/node-builtin-import -- Tests exercise the real Node disk adapter in an isolated temporary folder.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";
import { createDesktopRuntime } from "./index.ts";
import { useMachine } from "./podman.ts";

it.runIf(!useMachine)(
  "restores independent file disks atomically and never follows a disk ID outside its store",
  async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "winograd-guest-"));

    try {
      const runtime = createDesktopRuntime(root);
      const disks = NodePath.join(root, "disks");
      await NodeFSP.mkdir(disks);
      await NodeFSP.writeFile(NodePath.join(root, "private.raw"), "do not touch");
      await NodeFSP.writeFile(NodePath.join(disks, "original.raw"), "one");
      await runtime.clone("original", "snapshot");
      await NodeFSP.writeFile(NodePath.join(disks, "original.raw"), "two");
      await expect(runtime.clone("missing", "original")).rejects.toThrow();
      expect(await NodeFSP.readFile(NodePath.join(disks, "original.raw"), "utf8")).toBe("two");
      await runtime.clone("snapshot", "original");
      await runtime.discard("snapshot");
      expect(await NodeFSP.readFile(NodePath.join(disks, "original.raw"), "utf8")).toBe("one");
      await expect(runtime.clone("../private", "original")).rejects.toThrow();
      await expect(runtime.discard("../private")).rejects.toThrow();
      expect(await NodeFSP.readFile(NodePath.join(root, "private.raw"), "utf8")).toBe(
        "do not touch",
      );
    } finally {
      await NodeFSP.rm(root, { recursive: true });
    }
  },
);
