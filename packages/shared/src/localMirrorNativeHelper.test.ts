// @effect-diagnostics nodeBuiltinImport:off -- Tests native helper discovery, stdio NDJSON client hardening (H2/H3/H4/M2/L2), and pure-TS fallback.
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

const isWin = HostProcess.Platform.defaultValue() === "win32";

const deferred = <T = void>() => {
  let resolve!: (v: T) => void;

  return { promise: new Promise<T>((r) => (resolve = r)), resolve };
};

const mkBin = async (p: string, script: string): Promise<string> => {
  await NodeFSP.writeFile(p, script);
  NodeFS.chmodSync(p, 0o755);

  return p;
};

describe("localMirrorNativeHelper", () => {
  it("resolves override/env/resourcesPath, rejects non-exec, exercises real helper (M2), and falls back", async () => {
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-native-"));
    const j = (...s: string[]) => NodePath.join(dir, ...s);

    try {
      const binName = isWin ? "local-mirror-fs.exe" : "local-mirror-fs";
      const base = { baseDir: j("e"), repoRoot: j("e"), env: {} };
      const resBin = j("res", "local-mirror-fs", binName);
      await NodeFSP.mkdir(NodePath.dirname(resBin), { recursive: true });
      await NodeFSP.writeFile(resBin, "#!/bin/sh\n");

      if (!isWin) await NodeFSP.chmod(resBin, 0o755);
      expect(resolveLocalMirrorFsBinary({ ...base, resourcesPath: j("res") })).toEqual({
        ok: true,
        path: resBin,
      });
      expect(
        resolveLocalMirrorFsBinary({ baseDir: dir, env: { T3CODE_LOCAL_MIRROR_FS_PATH: resBin } }),
      ).toEqual({ ok: true, path: resBin });

      if (!isWin) {
        await NodeFSP.writeFile(j("no-x"), "data");
        await NodeFSP.chmod(j("no-x"), 0o644);
        const rej = resolveLocalMirrorFsBinary({ ...base, overridePath: j("no-x") });
        expect(rej.ok ? "ok" : rej.reason).toBe("not_executable");
      }

      await NodeFSP.mkdir(j("ws/src"), { recursive: true });
      await NodeFSP.writeFile(j("ws/src/index.ts"), "export const v = 1;\n");
      const resolved = resolveLocalMirrorFsBinary();

      if (resolved.ok) {
        const client = createLocalMirrorNativeHelperClient({ binaryPath: resolved.path });

        try {
          const badEvs: WorkspaceWatchEvent[] = [];
          const bad = client.watchDirectory(j("missing"), (e) => badEvs.push(e));
          await bad.ready;
          expect(badEvs.some((e) => e.kind === "overflow" && e.reason === "watcher_error")).toBe(
            true,
          );
          await bad.close();
          const e = (await client.scanTree(j("ws"))).entries[0]!;

          const c = new Map<string, TreeScanStatCacheEntry>([
            [
              e.relativePath,
              { sizeBytes: e.sizeBytes, mtimeMs: e.mtimeMs, ino: e.ino, sha256: e.sha256! },
            ],
          ]);

          const warm = await client.scanTree(j("ws"), { statCache: c });
          expect([warm.cacheHits, warm.hashedFiles]).toEqual([1, 0]);
        } finally {
          await client.dispose();
        }
      }

      const opts = { ...base, overridePath: j("missing-bin") };
      const w = createNativeOrFallbackWorkspaceWatcher(opts);
      const s = createNativeOrFallbackTreeScanner(opts);
      const fb = deferred();

      const fh = w.watchDirectory(
        j("ws"),
        (ev) => ev.kind === "change" && ev.fileName === "fb.txt" && fb.resolve(),
      );

      try {
        await fh.ready;
        await NodeFSP.writeFile(j("ws/fb.txt"), "hi");
        await fb.promise;
        expect((await s.scanTree(j("ws"))).entries.some((e) => e.relativePath === "fb.txt")).toBe(
          true,
        );
      } finally {
        await fh.close();
        await w.dispose();
      }
    } finally {
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  });

  it("handles EPIPE (H2), stale child exit across restarts (H3), split UTF-8 (H4), and RPC timeout + SIGKILL (L2)", async () => {
    if (isWin) return;
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-harden-"));
    const j = (...s: string[]) => NodePath.join(dir, ...s);

    try {
      const ws = j("ws");
      await NodeFSP.mkdir(ws, { recursive: true });

      const crashBin = await mkBin(
        j("crash.sh"),
        `#!/bin/sh\necho '{"version":1,"type":"hello"}'\nexit 1\n`,
      );

      const watcher = createNativeOrFallbackWorkspaceWatcher({
        overridePath: crashBin,
        baseDir: dir,
        repoRoot: dir,
        env: {},
      });

      const [ov, rec] = [deferred(), deferred()];

      const h = watcher.watchDirectory(ws, (ev) => {
        if (ev.kind === "overflow") ov.resolve();
        else if (ev.kind === "change" && ev.fileName === "after.txt") rec.resolve();
      });

      await ov.promise;
      await NodeFSP.writeFile(j("ws/after.txt"), "ok");
      await rec.promise;
      await h.close();
      await watcher.dispose();

      const utf8Src = `#!${process.execPath}\nimport * as fs from "node:fs";\nimport * as rl from "node:readline";\nprocess.stdout.write('{"version":1,"type":"hello"}\\n');\nrl.createInterface({input:process.stdin}).on("line",(l)=>{const m=JSON.parse(l);if(m.type==="watch"){process.stdout.write(JSON.stringify({version:1,type:"watchAck",requestId:m.requestId,watchId:m.watchId,mode:"native"})+"\\n");const b=Buffer.from(JSON.stringify({version:1,type:"changes",watchId:m.watchId,paths:["src/caf\\u00e9-\\u{1F680}.ts"]})+"\\n","utf8");const k=b.indexOf(0xf0)+2;process.stdout.write(b.subarray(0,k));setTimeout(()=>process.stdout.write(b.subarray(k)),15);}else if(m.type==="shutdown"){setTimeout(()=>{fs.writeFileSync(${JSON.stringify(j("c1-done"))},"1");process.exit(0);},80);}});\n`;
      const utf8Bin = await mkBin(j("utf8.mjs"), utf8Src);
      let crashes = 0;

      const client = createLocalMirrorNativeHelperClient({
        binaryPath: utf8Bin,
        autoShutdownWhenIdle: true,
        onUnexpectedExit: () => void (crashes += 1),
      });

      const c1Done = deferred();
      const mw = NodeFS.watch(dir, (_t, n) => n === "c1-done" && c1Done.resolve());

      try {
        const h1 = client.watchDirectory(ws, () => undefined);
        await h1.ready;
        await h1.close();
        const paths: string[] = [];
        const utf8Seen = deferred();

        const h2 = client.watchDirectory(
          ws,
          (ev) => ev.kind === "change" && (paths.push(ev.fileName), utf8Seen.resolve()),
        );

        await h2.ready;
        await utf8Seen.promise;
        await c1Done.promise;
        expect([paths, crashes, client.isRunning()]).toEqual([
          ["src/caf\u00e9-\u{1F680}.ts"],
          0,
          true,
        ]);
        await h2.close();
      } finally {
        mw.close();
        await client.dispose();
      }

      const wedgedBin = await mkBin(
        j("wedged.mjs"),
        `#!${process.execPath}\nprocess.stdout.write('{"version":1,"type":"hello"}\\n');\nprocess.stdin.resume();\nsetInterval(()=>{},1000);\n`,
      );

      const timed = createLocalMirrorNativeHelperClient({
        binaryPath: wedgedBin,
        rpcTimeoutMs: 60,
        shutdownGraceMs: 80,
      });

      await expect(timed.scanTree(ws)).rejects.toThrow(/timed out/);
      await timed.dispose();
      expect(timed.isRunning()).toBe(false);
    } finally {
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  });
});
