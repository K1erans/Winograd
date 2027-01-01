// oxlint-disable effecttsgo/node-builtin-import -- Tests LocalMirrorWorkspaceEngine CRUD, FS translation, safety valve, conflicts, circuit breakers, recovery, and Audit 1/3 invariants.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { LOCAL_MIRROR_FILE_ROUTE, LOCAL_MIRROR_PACK_ROUTE } from "@t3tools/contracts/localMirror";
import type { TreeScanner } from "@t3tools/shared/localMirrorWatcher";
import { describe, expect, it } from "vite-plus/test";
import { createLocalMirrorStandbyPool } from "./LocalMirrorStandbyPool.ts";
import { pathExists, resolveWorkspaceMirrorCachePaths } from "./localMirrorShared.ts";
import * as F from "./testFixture.ts";

const { join, dirname } = NodePath;
const ENV = EnvironmentId.make("env-ws");
const ws = (workspaceRoot: string) => ({ environmentId: ENV, workspaceRoot });

describe("LocalMirrorWorkspaceEngine", () => {
  it("hydrates, syncs CRUD/renames, filters temp files, verifies Audit 3 M6 WS sha, Audit 1 H4 symlink escape, and Audit 3 M2 safetyValve/filterOverrides", async () => {
    await F.withTempCacheRoot("wino-ws-crud-", async (cacheRoot) => {
      const remote = F.createMockRemote(ENV);
      remote.setFile("src/index.ts", "v1\n");
      remote.symlinks.set("src/good.ts", "index.ts");
      remote.symlinks.set("src/bad.ts", "../../../etc/passwd");
      const { engine, manual } = F.makeWsEngine(cacheRoot, remote, { platform: "linux" });
      const ref = ws("/r/repo");
      const o = await engine.openWorkspace(ref);

      if (!o.ok) return expect(o.ok).toBe(true);
      const g0 = remote.counts.get;

      const reused = await engine.resolveFileInActiveMirror({
        ...ref,
        relativePath: "src/index.ts",
      });

      expect([
        Boolean(reused?.ok && reused.reusedWorkspaceMirror && remote.counts.get === g0),
        await NodeFSP.readlink(join(o.localPath, "src/good.ts")),
        await pathExists(join(o.localPath, "src/bad.ts")),
      ]).toEqual([true, "index.ts", false]);

      // Audit 1 H4: chained symlink escape blocked.
      const outside = join(cacheRoot, "outside");
      await NodeFSP.mkdir(outside, { recursive: true });
      await NodeFSP.symlink(outside, join(o.localPath, "src/pivot"));
      remote.inv("src/chain", { entryKind: "symlink", symlinkTarget: "pivot/secret" });
      await engine.flushPending();
      expect(await pathExists(join(o.localPath, "src/chain"))).toBe(false);

      await F.writeTxt(o.localPath, "src/.index.ts.swp", "tmp");
      await F.writeTxt(o.localPath, "src/new.ts", "b=2\n");
      manual.emit(join(o.localPath, "src"), ".index.ts.swp");
      manual.emit(join(o.localPath, "src"), "new.ts");
      await engine.flushPending();
      expect(!remote.files.has("src/.index.ts.swp") && remote.text("src/new.ts") === "b=2\n").toBe(
        true,
      );

      // Audit 3 M6: corrupt raw WS delta sha256 falls back to HTTP GET.
      remote.setFile("src/index.ts", "v3\n");
      const g2 = remote.counts.get;
      remote.emitRawDelta("src/index.ts", "v3\n", "BAD_PAYLOAD");
      await engine.flushPending();
      expect(
        remote.counts.get === g2 + 1 && (await F.readTxt(o.localPath, "src/index.ts")) === "v3\n",
      ).toBe(true);
      await engine.dispose();

      // Case-conflict on case-insensitive FS.
      const rCi = F.createMockRemote(ENV);
      rCi.setFile("README.md", "upper\n");

      const { engine: eCi } = F.makeWsEngine(cacheRoot, rCi, {
        fsCapabilities: F.WIN_CAPS,
        platform: "win32",
      });

      const oCi = await eCi.openWorkspace(ws("/r/ci"));

      if (oCi.ok) {
        rCi.setFile("readme.md", "lower\n");
        rCi.inv("readme.md");
        await eCi.flushPending();
        expect([
          eCi.listConflicts(ws("/r/ci"))[0]?.reason,
          await F.readTxt(oCi.localPath, "README.md"),
        ]).toEqual(["case-conflict", "upper\n"]);
      }

      await eCi.dispose();

      // Audit 3 M2: safety valve preflight + explicit filterOverrides preservation + skippedLarge download.
      const rSv = F.createMockRemote(ENV);
      rSv.setFile("src/app.ts", "1\n");
      rSv.setFile("assets/v.mp4", "vid");
      rSv.skippedLargeFiles.set("assets/v.mp4", {
        relativePath: "assets/v.mp4",
        sizeBytes: 20_000_000,
        mtimeMs: 1,
      });
      rSv.state.safetyValve = {
        exceeded: true,
        totalFiles: 30_000,
        totalBytes: 600_000_000,
        maxFiles: 25_000,
        maxBytes: 500_000_000,
        topDirectories: [],
      };
      const { engine: eSv } = F.makeWsEngine(cacheRoot, rSv);
      const big = ws("/r/big");
      expect(await eSv.openWorkspace(big)).toMatchObject({
        ok: false,
        code: "safety-valve-exceeded",
      });
      expect(rSv.counts.pack).toBe(0);
      rSv.state.safetyValve = undefined;
      const filterOverrides = { includeGlobs: [], excludeGlobs: ["gen/**", "assets/**"] };
      expect((await eSv.openWorkspace({ ...big, filterOverrides })).ok).toBe(true);
      rSv.state.appliedFilter = { includeGlobs: [], excludeGlobs: [] };
      await eSv.handleRouteChange({ environmentId: ENV, httpBaseUrl: null });
      await eSv.handleRouteChange({ environmentId: ENV, httpBaseUrl: "https://remote.test" });
      await eSv.flushPending();
      const dl = await eSv.downloadSkippedFile({ ...big, relativePath: "assets/v.mp4" });
      expect([
        rSv.state.lastManifestReq?.filterOverrides,
        dl.ok &&
          (await F.readTxt(dl.localPath)) === "vid" &&
          eSv.getMirrorState(big)?.skippedLargeFiles === 0,
      ]).toEqual([filterOverrides, true]);
      await eSv.dispose();
    });
  });

  it("Audit 3 C1 + C2 + H2 + H3: bg catch-up before standby, stale/corrupt DB, incomplete scan suppression, WS 4401", async () => {
    await F.withTempCacheRoot("wino-ws-audits-", async (cacheRoot) => {
      const rC2 = F.createMockRemote(ENV);
      rC2.setFile("keep.ts", "stay\n");

      const [c2p, h2p] = ["/r/c2", "/r/h2"].map((p) =>
        resolveWorkspaceMirrorCachePaths({ cacheRoot, ...ws(p) }),
      );

      await Promise.all([
        F.writeTxt(
          dirname(c2p!.ancestorDbPath),
          "ancestors.json",
          F.ancJson({ "keep.ts": "stay\n" }),
        ),
        F.writeTxt(h2p!.localPath, "wip.ts", "keep\n"),
        F.writeTxt(dirname(h2p!.ancestorDbPath), "ancestors.json", "{corrupt"),
      ]);
      const { engine: eC2 } = F.makeWsEngine(cacheRoot, rC2);
      expect([
        (await eC2.openWorkspace(ws("/r/c2"))).ok &&
          rC2.counts.delete === 0 &&
          rC2.files.has("keep.ts"),
        (await eC2.openWorkspace(ws("/r/h2"))).ok,
        (await NodeFSP.readdir(join(cacheRoot, ".meta", "recovery"))).some((d) =>
          d.startsWith("preserved-"),
        ),
      ]).toEqual([true, true, true]);
      await eC2.dispose();

      const rH3 = F.createMockRemote(ENV);
      rH3.setFile("safe.ts", "stay\n");
      let [failScan, revokedEnv]: [boolean, EnvironmentId | null] = [false, null];

      const flakyScanner: TreeScanner = {
        async scanTree() {
          if (failScan) throw Object.assign(new Error("EACCES"), { code: "EACCES" });

          return { entries: [], skippedLarge: [], cacheHits: 0, hashedFiles: 0, durationMs: 0 };
        },
      };

      const { engine: eH3, manual: mH3 } = F.makeWsEngine(cacheRoot, rH3, {
        treeScanner: flakyScanner,
        onSessionRevoked: (e) => void (revokedEnv = e),
      });

      const oH3 = await eH3.openWorkspace(ws("/r/h3"));
      failScan = true;
      mH3.emitOverflow(oH3.ok ? oH3.localPath : "");
      await eH3.flushPending();
      rH3.sockets.at(-1)!.emitClose(4401);
      expect([rH3.counts.delete === 0 && rH3.files.has("safe.ts"), revokedEnv]).toEqual([
        true,
        ENV,
      ]);
      await eH3.dispose();

      const rC1 = F.createMockRemote(ENV);
      rC1.setFile("a.ts", "v1\n");
      let releaseW2!: () => void;
      const w2Gate = new Promise<void>((r) => void (releaseW2 = r));
      rC1.state.onRequest = async (m, url) => {
        if (m !== "GET" || url.pathname !== LOCAL_MIRROR_PACK_ROUTE) return null;
        else if ((url.searchParams.get("wave") ?? "0") === "0")
          return F.packResp([["a.ts", "v1\n", 0]], {
            envId: ENV,
            wave1Shards: 1,
            waveCounts: [1, 0, 1, 0],
          });
        await w2Gate;

        return F.packResp([["b.ts", "v2\n", 2]], { envId: ENV, includeMeta: false });
      };

      const standbyPool = createLocalMirrorStandbyPool({
        cacheRoot,
        probeCowSupport: async () => true,
      });

      const { engine: eC1 } = F.makeWsEngine(cacheRoot, rC1, { standbyPool });
      const oC1 = await eC1.openWorkspace({ ...ws("/r/c1"), projectId: "p-c1" });
      expect(oC1.ok && oC1.backgroundSyncing).toBe(true);

      if (oC1.ok) {
        await F.writeTxt(oC1.localPath, "a.ts", "edited-bg\n");
        releaseW2();
        await eC1.flushPending();
        expect(rC1.text("a.ts") === "edited-bg\n" && (await standbyPool.hasStandby("p-c1"))).toBe(
          true,
        );
      }

      await eC1.dispose();
    });
  });

  it("background waves never overwrite a path a WS delta already applied", async () => {
    await F.withTempCacheRoot("wino-ws-bg-delta-", async (cacheRoot) => {
      const remote = F.createMockRemote(ENV);
      remote.setFile("a.ts", "a\n");
      remote.setFile("y.ts", "stale\n");
      let releaseW2!: () => void;
      const w2Gate = new Promise<void>((r) => void (releaseW2 = r));
      remote.state.onRequest = async (m, url) => {
        if (m !== "GET" || url.pathname !== LOCAL_MIRROR_PACK_ROUTE) return null;
        else if ((url.searchParams.get("wave") ?? "0") === "0")
          return F.packResp([["a.ts", "a\n", 0]], {
            envId: ENV,
            wave1Shards: 1,
            waveCounts: [1, 0, 1, 0],
          });
        await w2Gate;

        return F.packResp([["y.ts", "stale\n", 2]], { envId: ENV, includeMeta: false });
      };

      let [yAbs, deltaApplied] = ["", () => {}];
      const applied = new Promise<void>((r) => void (deltaApplied = r));

      // Signals once the WS delta has been pulled to disk, without polling.
      const { engine } = F.makeWsEngine(cacheRoot, remote, {
        onMirrorStateChange: () =>
          void (
            NodeFS.existsSync(yAbs) &&
            NodeFS.readFileSync(yAbs, "utf8") === "agent\n" &&
            deltaApplied()
          ),
      });

      const o = await engine.openWorkspace(ws("/r/bg"));

      if (!o.ok || !o.backgroundSyncing)
        return expect(o).toMatchObject({ backgroundSyncing: true });
      yAbs = join(o.localPath, "y.ts");
      remote.setFile("y.ts", "agent\n");
      remote.emitRawDelta("y.ts", "agent\n");
      await applied;
      await F.writeTxt(o.localPath, "y.ts", "user\n");
      releaseW2();
      await engine.flushPending();
      expect([await F.readTxt(o.localPath, "y.ts"), remote.text("y.ts")]).toEqual([
        "user\n",
        "user\n",
      ]);
      await engine.dispose();
    });
  });

  it("Audit 3 H1 + H4 + M3 + M7 + L3 + M1 + M5: conflicts, race guard, circuit breakers, wake/readOnly/stop", async () => {
    await F.withTempCacheRoot("wino-ws-safety-", async (cacheRoot) => {
      const remote = F.createMockRemote(ENV);
      remote.setFile("shared.ts", "base\n");
      remote.setFile("race.ts", "v1\n");
      let [openedPath, injectRace] = ["", false];
      remote.state.onRequest = async (m, url) => {
        if (injectRace && m === "GET" && url.pathname === LOCAL_MIRROR_FILE_ROUTE)
          void (
            (injectRace = false),
            await F.writeTxt(openedPath, "race.ts", "concurrent-local\n")
          );

        return null;
      };

      const { engine, manual } = F.makeWsEngine(cacheRoot, remote, { wsReconnectBaseDelayMs: 5 });
      const ref = ws("/r/safety");
      const o = await engine.openWorkspace(ref);

      if (!o.ok) return;
      openedPath = o.localPath;

      const edit = async (rel: string, text: string) =>
        void (
          await F.writeTxt(o.localPath, rel, text),
          manual.emit(o.localPath, rel),
          await engine.flushPending()
        );

      const rc = (action: "keep-local" | "keep-remote") =>
        engine.resolveConflict({ ...ref, relativePath: "shared.ts", action });

      const diff = () => engine.getConflictDiff({ ...ref, relativePath: "shared.ts" });

      remote.setFile("shared.ts", "rem-v1\n");
      await edit("shared.ts", "loc-v1\n");
      expect(engine.listConflicts(ref).map((c) => c.reason)).toEqual(["divergent-edit"]);

      // Audit 3 H4: stale keep-local on 409 returns conflict-changed & refreshes remote.blob.
      remote.setFile("shared.ts", "rem-v2\n");
      expect([
        await rc("keep-local"),
        await diff(),
        (await rc("keep-local")).ok && remote.text("shared.ts") === "loc-v1\n",
      ]).toMatchObject([
        { ok: false, code: "conflict-changed" },
        { ok: true, remoteContent: "rem-v2\n" },
        true,
      ]);

      // Audit 3 M3: DELETE 409 populates remote.blob; modify-delete-local unlinks stale remote.blob.
      remote.setFile("shared.ts", "rem-v3\n");
      await NodeFSP.unlink(join(o.localPath, "shared.ts"));
      manual.emit(o.localPath, "shared.ts");
      await engine.flushPending();
      expect(await diff()).toMatchObject({
        ok: true,
        reason: "modify-delete-remote",
        remoteContent: "rem-v3\n",
      });
      await rc("keep-remote");
      remote.files.delete("shared.ts");
      await edit("shared.ts", "loc-after-del\n");
      expect(await diff()).toMatchObject({
        ok: true,
        reason: "modify-delete-local",
        remoteExists: false,
      });

      // Audit 3 H1: re-verify local disk state before overwrite holds conflict instead of clobbering.
      remote.setFile("race.ts", "rem-v2\n");
      injectRace = true;
      remote.inv("race.ts");
      await engine.flushPending();

      // Sleep/wake, 403 scope narrowing, M1 WS reconnect, M5 stopMirror queue drain + rm.
      await engine.handleSystemSuspend();
      await F.writeTxt(o.localPath, "offline.ts", "off\n");
      await engine.handleSystemResume();
      await engine.flushPending();
      remote.state.force403 = true;
      await edit("offline.ts", "narrow\n");

      const [roAfter403, offAfter403] = [
        engine.getMirrorState(ref)?.readOnly,
        remote.text("offline.ts"),
      ];

      remote.state.force403 = false;
      const sockN = remote.sockets.length;

      const reconnected = new Promise<void>(
        (r) => void (remote.state.onSocket = (_w, n) => void (n > sockN && r())),
      );

      remote.sockets.at(-1)!.emitClose(1006);
      await reconnected;
      await engine.flushPending();
      expect([
        (await F.readTxt(o.localPath, "race.ts")) === "concurrent-local\n" &&
          engine.listConflicts(ref).some((c) => c.relativePath === "race.ts"),
        offAfter403 === "off\n",
        roAfter403,
        remote.sockets.length > sockN,
      ]).toEqual([true, true, true, true]);
      await engine.stopMirror({ ...ref, removeFiles: true });
      await engine.flushPending();
      expect(await pathExists(o.localPath)).toBe(false);
      await engine.dispose();

      // Audit 3 M7 + L3: scoped confirmMassDelete + NFC normalization on abortMassDelete + root-emptied.
      const rCb = F.createMockRemote(ENV);
      const nfd = "cafe\u0301.txt";
      const nfc = nfd.normalize("NFC");

      for (let i = 0; i < 60; i += 1) rCb.setFile(`f${i}.ts`, `v${i}\n`);
      rCb.setFile(nfd, "coffee\n");
      const { engine: eCb, manual: mCb } = F.makeWsEngine(cacheRoot, rCb);
      const refCb = ws("/r/cb");
      const oCb = await eCb.openWorkspace(refCb);

      if (!oCb.ok) return;

      for (let i = 0; i < 52; i += 1) await NodeFSP.unlink(join(oCb.localPath, `f${i}.ts`));
      await NodeFSP.unlink(join(oCb.localPath, nfc));
      mCb.emitOverflow(oCb.localPath);
      await eCb.flushPending();
      const cbKind = eCb.getMirrorState(refCb)?.circuitBreaker?.kind;
      await NodeFSP.unlink(join(oCb.localPath, "f55.ts"));
      const [conf, ab] = [await eCb.confirmMassDelete(refCb), await eCb.abortMassDelete(refCb)];
      rCb.files.clear();
      rCb.broadcastWs({
        type: "rescan_required",
        watchId: rCb.watchId(),
        reason: "watcher_overflow",
      });
      await eCb.flushPending();
      expect([
        cbKind,
        conf.ok,
        ab.ok && (await F.readTxt(oCb.localPath, nfc)) === "coffee\n",
        eCb.getMirrorState(refCb)?.circuitBreaker?.kind,
        await pathExists(join(oCb.localPath, "f0.ts")),
      ]).toEqual(["local-mass-delete", false, true, "root-emptied", true]);
      await eCb.dispose();
    });
  });
});
