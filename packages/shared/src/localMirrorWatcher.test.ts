// @effect-diagnostics nodeBuiltinImport:off -- Tests real fs.watch events in a temporary directory.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { createFsWorkspaceWatcher, type WorkspaceWatchEvent } from "./localMirrorWatcher.ts";

describe("createFsWorkspaceWatcher", () => {
  it("detects in-place writes and atomic temp+rename saves in a watched parent directory", async () => {
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-watcher-test-"));
    const watcher = createFsWorkspaceWatcher();
    const seen = new Set<string>();
    let resolveTarget!: () => void;

    const targetSeen = new Promise<void>((resolve) => {
      resolveTarget = resolve;
    });

    const handle = watcher.watchDirectory(dir, (event: WorkspaceWatchEvent) => {
      if (event.kind === "change" && event.fileName === "target.txt") {
        seen.add(event.fileName);
        resolveTarget();
      }
    });

    try {
      const tempPath = NodePath.join(dir, ".wino-stage-1");
      const targetPath = NodePath.join(dir, "target.txt");
      await NodeFSP.writeFile(tempPath, "atomic save");
      await NodeFSP.rename(tempPath, targetPath);

      await targetSeen;
      expect(seen.has("target.txt")).toBe(true);
    } finally {
      await handle.close();
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  });
});
