// @effect-diagnostics nodeBuiltinImport:off -- Tests real OS cache directory layout and 0700 permissions on disk.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { describe, expect, it } from "vite-plus/test";

import {
  ensureLocalMirrorCacheDirectories,
  resolveLocalMirrorCacheRoot,
  resolveSingleFileCachePaths,
  resolveWorkspaceMirrorCachePaths,
  resolveWorkspaceMirrorChildPath,
} from "./LocalMirrorCacheLayout.ts";

describe("LocalMirrorCacheLayout", () => {
  it("resolves OS-standard short cache roots for macOS, Linux, and Windows", () => {
    expect(
      resolveLocalMirrorCacheRoot({
        platform: "darwin",
        homeDir: "/Users/alice",
        env: {},
      }),
    ).toBe("/Users/alice/Library/Caches/Winograd");

    expect(
      resolveLocalMirrorCacheRoot({
        platform: "linux",
        homeDir: "/home/alice",
        env: { XDG_CACHE_HOME: "/home/alice/.custom-cache" },
      }),
    ).toBe("/home/alice/.custom-cache/winograd");

    expect(
      resolveLocalMirrorCacheRoot({
        platform: "win32",
        homeDir: "C:\\Users\\alice",
        env: { LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local" },
      }),
    ).toBe("C:\\Users\\alice\\AppData\\Local\\Winograd");
  });

  it("creates owner-only 0700 f/ and .meta/ directories on POSIX", async () => {
    const tmpRoot = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-cache-layout-"));
    const cacheRoot = NodePath.join(tmpRoot, "cache");

    try {
      await ensureLocalMirrorCacheDirectories(cacheRoot);

      const rootStat = await NodeFSP.stat(cacheRoot);
      const mirrorsStat = await NodeFSP.stat(NodePath.join(cacheRoot, "m"));
      const filesStat = await NodeFSP.stat(NodePath.join(cacheRoot, "f"));
      const metaStat = await NodeFSP.stat(NodePath.join(cacheRoot, ".meta"));

      expect(rootStat.isDirectory()).toBe(true);
      expect(mirrorsStat.isDirectory()).toBe(true);
      expect(filesStat.isDirectory()).toBe(true);
      expect(metaStat.isDirectory()).toBe(true);

      if (HostProcess.Platform.defaultValue() !== "win32") {
        expect(rootStat.mode & 0o777).toBe(0o700);
        expect(mirrorsStat.mode & 0o777).toBe(0o700);
        expect(filesStat.mode & 0o777).toBe(0o700);
        expect(metaStat.mode & 0o777).toBe(0o700);
      }
    } finally {
      await NodeFSP.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it("keys paths deterministically by (environmentId, workspaceRoot) and rejects unsafe remote paths", () => {
    const paths = resolveSingleFileCachePaths({
      cacheRoot: "/cache/winograd",
      environmentId: "env-prod-1234",
      environmentLabel: "Prod Box",
      workspaceRoot: "/srv/repos/winograd",
      relativePath: "src/index.ts",
    });

    expect(paths.ok).toBe(true);

    if (paths.ok) {
      expect(paths.localPath).toMatch(
        /^\/cache\/winograd\/f\/prod-box-[0-9a-f]{4}\/winograd-[0-9a-f]{4}\/src\/index\.ts$/,
      );
      expect(paths.ancestorFilePath).toContain("/.meta/ancestors/");
    }

    const traversal = resolveSingleFileCachePaths({
      cacheRoot: "/cache/winograd",
      environmentId: "env-1",
      workspaceRoot: "/srv/repo",
      relativePath: "../../etc/passwd",
    });

    expect(traversal).toEqual({ ok: false, reason: "path_traversal" });

    const gitFile = resolveSingleFileCachePaths({
      cacheRoot: "/cache/winograd",
      environmentId: "env-1",
      workspaceRoot: "/srv/repo",
      relativePath: ".git/hooks/pre-commit",
    });

    expect(gitFile).toEqual({ ok: false, reason: "vcs_metadata" });
  });

  it("resolves short workspace mirror paths under m/ with internal state strictly out-of-tree in .meta/", () => {
    const mirror = resolveWorkspaceMirrorCachePaths({
      cacheRoot: "/cache/winograd",
      environmentId: "env-prod-1234",
      environmentLabel: "Prod Box",
      workspaceRoot: "/srv/repos/winograd",
      workspaceLabel: "feat/open-locally",
    });

    expect(mirror.localPath).toMatch(
      /^\/cache\/winograd\/m\/prod-box-[0-9a-f]{4}\/feat-open-locally-[0-9a-f]{4}$/,
    );
    expect(mirror.ancestorDbPath).toContain("/.meta/mirrors/");
    expect(mirror.ancestorDbPath.startsWith(mirror.localPath)).toBe(false);
    expect(mirror.conflictDirPath).toContain("/.meta/conflicts/");
    expect(mirror.stagingDirPath).toBe("/cache/winograd/.meta/stage");

    const okChild = resolveWorkspaceMirrorChildPath(mirror.localPath, "src/index.ts");
    expect(okChild).toEqual({
      ok: true,
      normalizedRelativePath: "src/index.ts",
      localPath: `${mirror.localPath}/src/index.ts`,
    });

    expect(resolveWorkspaceMirrorChildPath(mirror.localPath, "../escape.ts")).toEqual({
      ok: false,
      reason: "path_traversal",
    });
    expect(resolveWorkspaceMirrorChildPath(mirror.localPath, ".git/config")).toEqual({
      ok: false,
      reason: "vcs_metadata",
    });
  });

  it("applies best-effort macOS Time Machine exclusion (with xattr fallback) and Windows user-only DACLs", async () => {
    const tmpRoot = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-cache-attrs-"));

    try {
      const macCache = NodePath.join(tmpRoot, "mac");
      const macCalls: Array<{ readonly file: string; readonly args: readonly string[] }> = [];

      await ensureLocalMirrorCacheDirectories(macCache, "darwin", {
        execFile: async (file, args) => {
          macCalls.push({ file, args });
        },
      });

      const markerStat = await NodeFSP.stat(
        NodePath.join(macCache, ".meta", ".metadata_never_index"),
      );

      expect(markerStat.isFile()).toBe(true);
      expect(macCalls).toEqual([{ file: "tmutil", args: ["addexclusion", macCache] }]);

      // Fallback to xattr when tmutil fails, and stay non-fatal if both fail
      const macFallbackCalls: Array<{ readonly file: string; readonly args: readonly string[] }> =
        [];

      await ensureLocalMirrorCacheDirectories(macCache, "darwin", {
        execFile: async (file, args) => {
          macFallbackCalls.push({ file, args });
          throw new Error("command unavailable");
        },
      });

      expect(macFallbackCalls).toEqual([
        { file: "tmutil", args: ["addexclusion", macCache] },
        {
          file: "xattr",
          args: [
            "-w",
            "com.apple.metadata:com_apple_backup_excludeItem",
            "com.apple.backupd",
            macCache,
          ],
        },
      ]);

      // Windows user-only DACL via icacls (non-fatal on error)
      const winCache = NodePath.join(tmpRoot, "win");
      const winCalls: Array<{ readonly file: string; readonly args: readonly string[] }> = [];

      await ensureLocalMirrorCacheDirectories(winCache, "win32", {
        currentUserName: () => "alice",
        execFile: async (file, args) => {
          winCalls.push({ file, args });
          throw new Error("icacls unavailable");
        },
      });

      expect(winCalls).toEqual([
        {
          file: "icacls",
          args: [winCache, "/inheritance:r", "/grant:r", "alice:(OI)(CI)F"],
        },
      ]);
    } finally {
      await NodeFSP.rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
