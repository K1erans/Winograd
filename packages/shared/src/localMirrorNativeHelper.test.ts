// @effect-diagnostics nodeBuiltinImport:off -- Tests native helper discovery, stdio NDJSON client, and pure-TS fallback.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";
import * as HostProcess from "./HostProcess.ts";
import {
  createLocalMirrorNativeHelperClient,
  createNativeOrFallbackTreeScanner,
  createNativeOrFallbackWorkspaceWatcher,
  resolveLocalMirrorFsBinary,
} from "./localMirrorNativeHelper.ts";
import type { TreeScanStatCacheEntry, WorkspaceWatchEvent } from "./localMirrorWatcher.ts";

describe("resolveLocalMirrorFsBinary", () => {
  it("prioritizes explicit override, then env var, then bundled platform-arch path, and rejects non-executable files", async () => {
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-bin-resolve-"));
    const platform = HostProcess.Platform.defaultValue();
    const arch = HostProcess.Architecture.defaultValue();

    try {
      const binName = platform === "win32" ? "local-mirror-fs.exe" : "local-mirror-fs";

      const bundledPath = NodePath.join(dir, "local-mirror-fs", `${platform}-${arch}`, binName);

      await NodeFSP.mkdir(NodePath.dirname(bundledPath), { recursive: true });
      await NodeFSP.writeFile(bundledPath, "#!/bin/sh\n");

      if (platform !== "win32") {
        await NodeFSP.chmod(bundledPath, 0o755);
      }

      const fromBundled = resolveLocalMirrorFsBinary({
        baseDir: dir,
        repoRoot: NodePath.join(dir, "nonexistent-repo"),
        env: {},
      });

      expect(fromBundled).toEqual({ ok: true, path: bundledPath });

      const envOverride = NodePath.join(dir, "env-bin");
      await NodeFSP.writeFile(envOverride, "#!/bin/sh\n");

      if (platform !== "win32") {
        await NodeFSP.chmod(envOverride, 0o755);
      }

      const fromEnv = resolveLocalMirrorFsBinary({
        baseDir: dir,
        env: { T3CODE_LOCAL_MIRROR_FS_PATH: envOverride },
      });

      expect(fromEnv).toEqual({ ok: true, path: envOverride });

      if (platform !== "win32") {
        const nonExec = NodePath.join(dir, "non-exec");
        await NodeFSP.writeFile(nonExec, "data");
        await NodeFSP.chmod(nonExec, 0o644);

        const rejected = resolveLocalMirrorFsBinary({
          overridePath: nonExec,
          baseDir: NodePath.join(dir, "empty"),
          repoRoot: NodePath.join(dir, "empty"),
          env: {},
        });

        expect(rejected.ok).toBe(false);

        if (!rejected.ok) {
          expect(rejected.reason).toBe("not_executable");
        }
      }
    } finally {
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  });
});

describe("native local-mirror-fs helper client and fallback", () => {
  it("watches directories, scans with warm stat cache, and executes atomic write and CoW clone via native binary", async () => {
    const resolved = resolveLocalMirrorFsBinary();

    if (!resolved.ok) {
      // Native Rust helper binary is built in its dedicated job; clean JS checkouts skip binary assertions.
      expect(resolved.reason).toBe("not_found");

      return;
    }

    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-native-helper-"));
    const client = createLocalMirrorNativeHelperClient({ binaryPath: resolved.path });

    try {
      await NodeFSP.mkdir(NodePath.join(dir, "src"), { recursive: true });
      await NodeFSP.writeFile(NodePath.join(dir, "src/index.ts"), "export const v = 1;\n");

      let resolveWatched!: (fileName: string) => void;

      const watchedPromise = new Promise<string>((resolve) => {
        resolveWatched = resolve;
      });

      const handle = client.watchDirectory(
        dir,
        (event: WorkspaceWatchEvent) => {
          if (event.kind === "change" && event.fileName === "src/index.ts") {
            resolveWatched(event.fileName);
          }
        },
        { recursive: true, settleMs: 25 },
      );

      await handle.ready;

      // Write atomically via the native helper and observe the coalesced OS watch event.
      const targetPath = NodePath.join(dir, "src/index.ts");
      await client.writeAtomic(targetPath, Buffer.from("export const v = 2;\n"), false);
      expect(await watchedPromise).toBe("src/index.ts");

      // Cold scan + warm stat-cache scan
      const cold = await client.scanTree(dir);
      expect(cold.entries.map((entry) => entry.relativePath)).toEqual(["src/index.ts"]);
      expect(cold.hashedFiles).toBe(1);
      expect(cold.cacheHits).toBe(0);

      const entry = cold.entries[0]!;

      const statCache = new Map<string, TreeScanStatCacheEntry>([
        [
          entry.relativePath,
          {
            sizeBytes: entry.sizeBytes,
            mtimeMs: entry.mtimeMs,
            ino: entry.ino,
            sha256: entry.sha256!,
          },
        ],
      ]);

      const warm = await client.scanTree(dir, { statCache });
      expect(warm.cacheHits).toBe(1);
      expect(warm.hashedFiles).toBe(0);

      // CoW clone
      const clonedPath = NodePath.join(dir, "src/cloned.ts");
      const cloneResult = await client.cloneCow(targetPath, clonedPath);
      expect(cloneResult.bytesWritten).toBe("export const v = 2;\n".length);
      expect(await NodeFSP.readFile(clonedPath, "utf8")).toBe("export const v = 2;\n");

      await handle.close();
    } finally {
      await client.dispose();
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  });

  it("falls back automatically to pure-TS watcher and scanner when the native binary is absent", async () => {
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-fallback-"));

    const missingOptions = {
      overridePath: NodePath.join(dir, "does-not-exist"),
      baseDir: NodePath.join(dir, "empty"),
      repoRoot: NodePath.join(dir, "empty"),
      env: {},
    };

    const watcher = createNativeOrFallbackWorkspaceWatcher(missingOptions);
    const scanner = createNativeOrFallbackTreeScanner(missingOptions);

    let resolveSeen!: () => void;

    const seenPromise = new Promise<void>((resolve) => {
      resolveSeen = resolve;
    });

    const handle = watcher.watchDirectory(dir, (event) => {
      if (event.kind === "change" && event.fileName === "fallback.txt") {
        resolveSeen();
      }
    });

    try {
      await handle.ready;
      await NodeFSP.writeFile(NodePath.join(dir, "fallback.txt"), "hello fallback\n");
      await seenPromise;

      const scan = await scanner.scanTree(dir);
      expect(scan.entries.map((entry) => entry.relativePath)).toEqual(["fallback.txt"]);
      expect(scan.hashedFiles).toBe(1);
    } finally {
      await handle.close();
      await watcher.dispose();
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  });

  it("emits overflow and seamlessly fails over to pure-TS fs.watch when the native helper crashes mid-session", async () => {
    if (HostProcess.Platform.defaultValue() === "win32") return;

    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-crash-fallback-"));
    const fakeCrashBin = NodePath.join(dir, "crashing-helper.sh");

    // Emit hello, then immediately exit with code 1 to simulate a helper crash after startup.
    await NodeFSP.writeFile(
      fakeCrashBin,
      `#!/bin/sh
echo '{"version":1,"type":"hello","helperVersion":"0.1.0","pid":1,"platform":"linux","arch":"x64","backend":"inotify","capabilities":{"singleFdMultiplex":true,"overflowDetection":true,"cowClone":true,"atomicWrite":true,"parallelScan":true,"hardwareSha256":true}}'
exit 1
`,
    );
    NodeFS.chmodSync(fakeCrashBin, 0o755);

    const watchRoot = NodePath.join(dir, "workspace");
    await NodeFSP.mkdir(watchRoot, { recursive: true });

    const watcher = createNativeOrFallbackWorkspaceWatcher({
      overridePath: fakeCrashBin,
      baseDir: dir,
      repoRoot: dir,
      env: {},
    });

    let resolveOverflow!: () => void;

    const overflowSeen = new Promise<void>((resolve) => {
      resolveOverflow = resolve;
    });

    let resolveRecoveredChange!: () => void;

    const recoveredChangeSeen = new Promise<void>((resolve) => {
      resolveRecoveredChange = resolve;
    });

    const handle = watcher.watchDirectory(watchRoot, (event) => {
      if (event.kind === "overflow") {
        resolveOverflow();
      } else if (event.kind === "change" && event.fileName === "after-crash.txt") {
        resolveRecoveredChange();
      }
    });

    try {
      await overflowSeen;
      await NodeFSP.writeFile(NodePath.join(watchRoot, "after-crash.txt"), "recovered");
      await recoveredChangeSeen;
    } finally {
      await handle.close();
      await watcher.dispose();
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  });
});
