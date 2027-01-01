// oxlint-disable effecttsgo/node-builtin-import -- Tests CacheLayout, Diagnostics, ConnectionManager (Audit 3 M4), PrewarmCoordinator (Audit 4 M6), PackHydrator (Audit 1 H4/Audit 3 H2/M9), StandbyPool (Audit 3 C1/M9/Audit 4 H6), CacheManager (Audit 4 H5/H6/H7/M3/M4), and SingleFileEngine (Audit 1 H4/Audit 3 M6/L2).
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as C from "@t3tools/contracts/localMirror";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  compressZstdWithDictionary,
  LOCAL_MIRROR_DELTA_OP as OP,
} from "@t3tools/shared/localMirrorDictDelta";
import { describe, expect, it } from "vite-plus/test";
import { createLocalMirrorCacheManager } from "./LocalMirrorCacheManager.ts";
import { createLocalMirrorDiagnostics } from "./LocalMirrorDiagnostics.ts";
import { createLocalMirrorPackHydrator } from "./LocalMirrorPackHydrator.ts";
import * as SB from "./LocalMirrorStandbyPool.ts";
import * as S from "./localMirrorShared.ts";
import * as F from "./testFixture.ts";

const { join, dirname, basename } = NodePath;
const ENV_A = EnvironmentId.make("env-a");
const ENV_B = EnvironmentId.make("env-b");
const GiB = 1024 ** 3;
const DAY_MS = 86_400_000;
const ebusy = () => Object.assign(new Error("EBUSY"), { code: "EBUSY" });

describe("LocalMirror core engines", () => {
  it("Layout, Diagnostics, and ConnectionManager (Audit 3 M4)", async () => {
    const base = { cacheRoot: "/c", environmentId: "e1", workspaceRoot: "/srv/w" };
    const sf = (relativePath: string) => S.resolveSingleFileCachePaths({ ...base, relativePath });
    const m = S.resolveWorkspaceMirrorCachePaths(base);
    expect([
      S.resolveLocalMirrorCacheRoot({ platform: "darwin", homeDir: "/U/a", env: {} }),
      sf("src/a.ts").ok,
      sf("../../etc/passwd").ok,
      sf(".git/config").ok,
      !m.ancestorDbPath.startsWith(m.localPath),
      S.resolveWorkspaceMirrorChildPath(m.localPath, "../x").ok,
    ]).toEqual(["/U/a/Library/Caches/Winograd", true, false, false, true, false]);

    await F.withTempCacheRoot("wino-core-", async (tmp) => {
      const root = join(tmp, "cache");
      await S.ensureLocalMirrorCacheDirectories(root);

      if (HostProcess.Platform.defaultValue() !== "win32")
        expect((await NodeFSP.stat(root)).mode & 0o777).toBe(0o700);

      // Audit 3 M4: persisted TLS downgrade across restart.
      const mk = () =>
        S.createLocalMirrorConnectionManager({
          cacheRoot: tmp,
          requestAccess: async () => null,
          fetchFn: async () => new Response("ok"),
        });

      const m1 = mk();

      const upd = (httpBaseUrl: string | null) =>
        m1.applyRouteUpdate({ environmentId: ENV_A, httpBaseUrl });

      expect([
        upd("http://192.168.1.25:3773").ok,
        upd("https://box.tailnet.ts.net").ok,
        upd("http://192.168.1.25:3773").ok,
        upd(null),
      ]).toMatchObject([true, true, false, { ok: true, offline: true }]);
      await m1.flushPersistedTlsState();
      expect(
        mk().applyRouteUpdate({ environmentId: ENV_A, httpBaseUrl: "http://192.168.1.25:3773" }),
      ).toMatchObject({ ok: false, reason: "tls-downgrade" });
    });

    const diag = createLocalMirrorDiagnostics({ capacity: 1 });
    diag.recordWaveTiming(0, 40);
    // SAFETY: Intentionally passes extra PII keys to verify runtime redaction strips non-allowlisted fields.
    diag.record({
      kind: "file-push",
      rttMs: 60,
      relativePath: "secrets/.env",
      content: "SECRET",
    } as Parameters<typeof diag.record>[0]);

    const snap = diag.snapshot({
      activeMirrorCount: 1,
      activeSingleFileCount: 0,
      activeConflictCount: 0,
      totalSkippedLargeFiles: 0,
    });

    expect(snap).toMatchObject({ capacity: 1, droppedCount: 1, lastRttMs: 60 });
    expect(JSON.stringify(snap)).not.toMatch(/\.env|SECRET/);

    let [credEnv, url, nowMs, seq] = [ENV_B, "https://box.tailnet.ts.net", 1_000_000, 0];
    let respHdr: string | null = null;
    const tickets: string[] = [];

    const mgr = S.createLocalMirrorConnectionManager({
      now: () => nowMs,
      requestAccess: async () => ({
        environmentId: credEnv,
        httpBaseUrl: url,
        ticket: `t-${++seq}`,
        expiresAtMillis: nowMs + 300_000,
        readOnly: false,
      }),
      fetchFn: async (_u, init) => {
        const t = new Headers(init?.headers).get(C.LOCAL_MIRROR_TICKET_HEADER) ?? "";
        tickets.push(t);

        if (t === "t-5") return new Response("expired", { status: 401 });
        const h = new Headers({ [C.LOCAL_MIRROR_WRITABLE_HEADER]: "1" });

        if (respHdr) h.set(C.LOCAL_MIRROR_ENVIRONMENT_ID_HEADER, respHdr);

        return new Response("ok", { status: 200, headers: h });
      },
    });

    const get = () => mgr.authedFetch(ENV_A, "GET", "/p");
    const mis = { ok: false, reason: "environment-id-mismatch" };
    expect(await get()).toMatchObject(mis);
    [credEnv, respHdr] = [ENV_A, ENV_B];
    expect(await get()).toMatchObject(mis);
    respHdr = null;
    expect(await get()).toMatchObject(mis);
    respHdr = ENV_A;
    expect((await get()).ok).toBe(true);
    nowMs += 275_000;

    const narrowed = await mgr.inspectForbiddenScopeNarrowing(
      new Response(JSON.stringify({ requiredScope: "filesystem:write" }), { status: 403 }),
    );

    expect([(await get()).ok && tickets.slice(-2).join(",") === "t-5,t-6", narrowed]).toEqual([
      true,
      true,
    ]);
    url = "http://192.168.1.99:3773";
    mgr.invalidateTicket(ENV_A);
    expect([
      await get(),
      await mgr.resolveWebSocketUrl(ENV_A, { forceRefresh: true }),
    ]).toMatchObject([
      { ok: false, reason: "tls-downgrade" },
      { ok: false, reason: "tls-downgrade" },
    ]);
  });

  it("PackHydrator (Audit 1 H4, Audit 3 H2/M9) and PrewarmCoordinator (Audit 4 M6)", async () => {
    await F.withTempCacheRoot("wino-hyd-", async (cacheRoot) => {
      const stage = join(cacheRoot, ".meta", "stage");
      let [inFlight, maxInFlight, bgDone, w1Rev, bgErr] = [0, 0, false, 42, ""];

      const [outside, h4Dir, exDir, recDir] = ["out", "m/h4", "m/ex", ".meta/recovery/p-1"].map(
        (p) => join(cacheRoot, p),
      );

      await NodeFSP.mkdir(outside!, { recursive: true });
      await F.writeTxt(exDir!, "wip.txt", "keep");

      const hMain = createLocalMirrorPackHydrator({
        maxConcurrentStreamsPerEnv: 4,
        authedFetch: async (_e, _m, path) => {
          maxInFlight = Math.max(maxInFlight, ++inFlight);

          try {
            const u = new URL(`https://remote.test${path}`);

            const [ws, w] = [
              u.searchParams.get("workspaceRoot"),
              u.searchParams.get("wave") ?? "0",
            ];

            if (ws === "/r/s1")
              return w === "0"
                ? F.packResp([["p.json", "{}", 0]], { wave1Shards: 1, waveCounts: [1, 1, 1, 0] })
                : F.packResp([[`w${w}.txt`, w, w === "1" ? 1 : 2]], { includeMeta: false });
            else if (ws === "/r/h4") {
              if (w === "0")
                return F.packResp([["a.ts", "a", 0]], { wave1Shards: 1, waveCounts: [1, 0, 1, 0] });
              await NodeFSP.symlink(outside!, join(h4Dir!, "esc"));

              return F.packResp([["esc/pwn.txt", "bad", 2]], { includeMeta: false });
            }

            return w === "0"
              ? F.packResp([["stale.ts", "old", 0]], {
                  overlayFiles: [["ov.ts", "fresh"]],
                  suppressedBasePaths: ["stale.ts"],
                  revision: 42,
                  wave1Shards: 1,
                  waveCounts: [1, 1, 0, 0],
                })
              : F.packResp([["ov.ts", "stale", 1]], { includeMeta: false, revision: w1Rev });
          } finally {
            inFlight -= 1;
          }
        },
      });

      const runHyd = (
        id: string,
        extra?: Parameters<typeof hMain.hydrateWorkspace>[6],
        localPath = join(cacheRoot, "m", id),
      ) => hMain.hydrateWorkspace(id, ENV_A, `/r/${id}`, localPath, stage, new Map(), extra);

      const r1 = await runHyd("s1", { onBackgroundComplete: () => void (bgDone = true) });
      const rM9 = await runHyd("m9", { preserveExistingDirTo: recDir! }, exDir!);
      await runHyd("h4", { onBackgroundError: (m) => void (bgErr = m) }, h4Dir!);
      await hMain.awaitBackgroundWork();
      expect([
        r1.ok && r1.launchWave === 1 && r1.backgroundSyncing && maxInFlight <= 4 && bgDone,
        (await F.readTxt(join(cacheRoot, "m", "s1"), "w2.txt")) === "2",
        rM9.ok && rM9.preservedDir === recDir && (await F.readTxt(recDir!, "wip.txt")) === "keep",
        !(await S.pathExists(join(exDir!, "stale.ts"))) &&
          (await F.readTxt(exDir!, "ov.ts")) === "fresh",
        bgErr.includes("symlinked ancestor") && !(await S.pathExists(join(outside!, "pwn.txt"))),
      ]).toEqual([true, true, true, true, true]);
      w1Rev = 99;
      expect((await runHyd("m9b")).ok).toBe(false);

      // Audit 4 M6: PrewarmCoordinator Wave 0+1, safety valve, and fail-closed undecodable manifest.
      const pwWaves: string[] = [];
      let mode: "ok" | "big" | "bad" = "ok";

      const sbPool = SB.createLocalMirrorStandbyPool({
        cacheRoot,
        probeCowSupport: async () => true,
      });

      const coord = SB.createLocalMirrorPrewarmCoordinator({
        cacheRoot,
        standbyPool: sbPool,
        hasActiveMirror: () => false,
        authedFetch: async (_e, _m, path) => {
          const u = new URL(`https://remote.test${path}`);

          if (u.pathname === C.LOCAL_MIRROR_MANIFEST_ROUTE) {
            const totalFiles = mode === "big" ? C.LOCAL_MIRROR_SAFETY_VALVE_MAX_FILES + 5 : 2;

            const body =
              mode === "bad"
                ? { unexpected: true }
                : {
                    workspaceRoot: "/r/p",
                    entries: [],
                    skippedLargeFiles: [],
                    totalFiles,
                    totalBytes: 64,
                  };

            return new Response(JSON.stringify(body), { status: 200 });
          }

          const w = u.searchParams.get("wave") ?? "0";
          pwWaves.push(w);

          return F.packResp([[w === "0" ? "p.json" : "a.ts", "1", w === "0" ? 0 : 1]], {
            wave1Shards: 1,
            waveCounts: [1, 1, 5, 2],
            includeMeta: w === "0",
          });
        },
      });

      const pw = (projectId: string, workspaceRoot: string) =>
        coord.prewarmProject({ environmentId: ENV_A, projectId, workspaceRoot });

      expect((await pw("p1", "/r/p1")).status).toBe("warmed");
      await sbPool.awaitPendingReplenishments();
      expect([pwWaves, await sbPool.hasStandby("p1")]).toEqual([["0", "1"], true]);
      mode = "big";
      expect((await pw("pb", "/r/big")).status).toBe("skipped-safety-valve");
      mode = "bad";
      expect((await pw("px", "/r/bad")).status).toBe("failed");
    });
  });

  it("StandbyPool never clones a sibling mirror's unsynced edits", async () => {
    await F.withTempCacheRoot("wino-sib-", async (cacheRoot) => {
      const sibDir = join(cacheRoot, "m", "a");
      const ancestor = await F.writeTree(sibDir, { "src/x.ts": "old\n" });
      await F.writeTxt(sibDir, "src/x.ts", "unsynced\n");

      const pool = SB.createLocalMirrorStandbyPool({
        cacheRoot,
        probeCowSupport: async () => true,
      });

      const fallbackSibling = { workspaceRoot: "/r/a", localPath: sibDir, ancestor };
      const target = join(cacheRoot, "m", "b");

      const hyd = await pool.hydrateWorktree(
        "p",
        ENV_A,
        "/r/b",
        target,
        new Map(),
        async () => F.deltaResp([]),
        { fallbackSibling },
      );

      const pre = await pool.prewarmWorktreeDelta("p", ENV_A, "/r/b", async () => F.deltaResp([]), {
        fallbackSibling,
      });

      expect([hyd.ok, await S.pathExists(target), pre.status, await pool.hasStandby("p")]).toEqual([
        false,
        false,
        "failed",
        false,
      ]);
      await pool.dispose();
    });
  });

  it("StandbyPool (Audit 3 C1/M9, Audit 4 H6), CacheManager (Audit 4 H5/H6/H7/M3/M4), and SingleFileEngine (Audit 1 H4, Audit 3 M6/L2)", async () => {
    await F.withTempCacheRoot("wino-sb-", async (cacheRoot) => {
      const mainDir = join(cacheRoot, "m", "main");
      const base = "export const hello = 'main';\n".repeat(6);
      const branch = base.replace("main", "feat");
      const mainAnc = await F.writeTree(mainDir, { "src/a.ts": base, "old.txt": "rm" });

      const pool = SB.createLocalMirrorStandbyPool({
        cacheRoot,
        maxStandbyProjects: 2,
        probeCowSupport: async () => true,
      });

      const warm = (id: string, dir: string, anc: typeof mainAnc) =>
        pool.warmStandby(id, ENV_A, `/r/${id}`, dir, anc);

      const hydWt = (
        projectId: string,
        name: string,
        fetchDelta: Parameters<typeof pool.hydrateWorktree>[5],
      ) =>
        pool.hydrateWorktree(
          projectId,
          ENV_A,
          `/r/${name}`,
          join(cacheRoot, "m", name),
          new Map(),
          fetchDelta,
        );

      expect(await warm("p1", mainDir, mainAnc)).toBe(true);
      const reqs: C.LocalMirrorWorktreeDeltaRequest[] = [];
      const payload = await compressZstdWithDictionary(F.toBytes(branch), F.toBytes(base));

      const hit = await hydWt("p1", "wt1", async (req) => {
        reqs.push(req);

        return F.deltaResp(
          [
            {
              op: OP.DICT_DELTA_ZSTD,
              relativePath: "src/a.ts",
              sha256: S.sha256Hex(F.toBytes(branch)),
              baseSha256: S.sha256Hex(F.toBytes(base)),
              executable: false,
              payload,
            },
            {
              op: OP.DELETE,
              relativePath: "old.txt",
              sha256: "0".repeat(64),
              executable: false,
              payload: new Uint8Array(0),
            },
          ],
          "c2",
        );
      });

      const wt1 = join(cacheRoot, "m", "wt1");
      expect(
        hit.ok &&
          hit.hydrationSource === "standby-hit" &&
          reqs[0]?.baseEntries?.length === 2 &&
          (await F.readTxt(wt1, "src/a.ts")) === branch &&
          !(await S.pathExists(join(wt1, "old.txt"))),
      ).toBe(true);
      await pool.awaitPendingReplenishments();

      // Audit 3 C1 + Audit 4 H6: dirty clone rejected; corrupt standby metadata trashed.
      const dirtyDir = join(cacheRoot, "m", "dirty");
      const dirtyAnc = await F.writeTree(dirtyDir, { "app.ts": "clean\n" });
      await F.writeTxt(dirtyDir, "app.ts", "unsynced\n");
      expect((await warm("pc1", dirtyDir, dirtyAnc)) || (await pool.hasStandby("pc1"))).toBe(false);

      const [badSlot, badMeta] = [
        SB.resolveStandbySlotPath(cacheRoot, "pbad"),
        SB.resolveStandbyMetadataPath(cacheRoot, "pbad"),
      ];

      await F.writeTree(badSlot, { "s.txt": "x" });
      await F.writeTxt(dirname(badMeta), basename(badMeta), "{bad");
      expect(
        (await hydWt("pbad", "b", async () => F.deltaResp([]))).ok || (await S.pathExists(badSlot)),
      ).toBe(false);
      await pool.dispose();
    });

    await F.withTempCacheRoot("wino-cache-", async (cacheRoot) => {
      let [now, busy] = [1_000_000, 0];
      const sleeps: number[] = [];

      const [m1, mPin, mDirty, mClean, metaDirty, single] = [
        "m/e1/w1",
        "m/e1/pin",
        "m/e1/dirty",
        "m/e1/clean",
        ".meta/mirrors/dirty",
        "f/e1/n.md",
      ].map((p) => join(cacheRoot, p));

      const [slot1, slot2, slotBad] = ["p1", "p2", "pbad"].map((id) =>
        SB.resolveStandbySlotPath(cacheRoot, id),
      );

      const smDir = join(cacheRoot, ".meta", SB.STANDBY_META_DIR_NAME);

      const smMeta = [
        ["p1", JSON.stringify({ environmentId: ENV_A })],
        ["p2", JSON.stringify({ environmentId: ENV_B })],
        ["pbad", "{corrupt"],
      ] as const;

      await Promise.all([
        F.writeTree(m1!, { "a.ts": "1" }),
        F.writeTree(mPin!, { "p.ts": "p" }),
        F.writeTree(mDirty!, { "app.ts": "v1\n" }),
        F.writeTree(mClean!, { "c.ts": "ok" }),
        F.writeTree(dirname(single!), { "n.md": "hi" }),
        F.writeTree(join(cacheRoot, ".meta", ".trash-crash"), { x: "1" }),
        F.writeTxt(metaDirty!, "ancestors.json", F.ancJson({ "app.ts": "v1\n" })),
        ...[slot1!, slot2!, slotBad!].map((s) => F.writeTree(s, { "s.ts": "x" })),
        ...smMeta.map(([id, json]) =>
          F.writeTxt(smDir, basename(SB.resolveStandbyMetadataPath(cacheRoot, id)), json),
        ),
      ]);

      const mgr = createLocalMirrorCacheManager({
        cacheRoot,
        platform: "win32",
        configuredCapBytes: 3 * GiB,
        retryBackoffMs: [5, 10],
        nowFn: () => now,
        sleepFn: async (ms) => void sleeps.push(ms),
        yieldFn: async () => undefined,
        getFreeDiskBytes: async () => 50 * GiB,
        unlinkFileFn: async (p) => {
          if (p.endsWith("x") && busy++ < 1) throw ebusy();
          await NodeFSP.unlink(p);
        },
        renameFn: async (a, b) => {
          if (a === mDirty) throw ebusy();
          await NodeFSP.rename(a, b);
        },
      });

      const rep = await mgr.initialize();
      await mgr.drainTrashQueue();
      expect(rep.sweptOrphans === 1 && sleeps[0] === 5).toBe(true);

      const openM = (
        workspaceRoot: string,
        localPath: string,
        extra?: Partial<Parameters<typeof mgr.recordOpen>[0]>,
      ) =>
        mgr.recordOpen({
          kind: "mirror",
          environmentId: ENV_A,
          workspaceRoot,
          localPath,
          sizeBytes: 2 * GiB,
          markActive: false,
          ...extra,
        });

      await Promise.all([
        openM("/r/w1", m1!, { projectId: "proj-a" }),
        openM("/r/pin", mPin!),
        openM("/r/d", mDirty!, { ancestorMetaPath: metaDirty!, sizeBytes: 500 }),
        openM("/r/c", mClean!, { sizeBytes: 50, markActive: true }),
        openM("/r/w1", single!, { kind: "single-file", relativePath: "n.md", sizeBytes: 2 }),
      ]);
      await mgr.setPinned({ environmentId: ENV_A, workspaceRoot: "/r/pin", pinned: true });
      await F.writeTxt(mDirty!, "app.ts", "unpushed\n");
      expect(
        await mgr.notifyWorktreeDeleted({ environmentId: ENV_A, workspaceRoot: "/r/w1" }),
      ).toMatchObject({ removed: true, action: "recycled" });
      now += 10 * DAY_MS;
      await mgr.runEvictionSweep({ trigger: "periodic" });
      await mgr.runEvictionSweep({ trigger: "quit" });
      await mgr.drainTrashQueue();
      expect([
        await S.pathExists(single!),
        await S.pathExists(mPin!),
        await S.pathExists(mDirty!),
        (await mgr.removeMirror({ environmentId: ENV_A, workspaceRoot: "/r/d" })).action,
      ]).toEqual([false, true, true, "protected"]);

      const purged = await mgr.purgeEnvironmentOnRevocation({
        environmentId: ENV_A,
        reason: "revoked",
      });

      await mgr.drainTrashQueue();
      expect([
        purged.purgedCount,
        purged.preservedCount,
        await F.readTxt(purged.preservedEntries[0]!.recoveryPath, "app.ts"),
        await S.pathExists(mClean!),
        await S.pathExists(slot1!),
        await S.pathExists(slotBad!),
        await S.pathExists(slot2!),
      ]).toEqual([2, 1, "unpushed\n", false, false, false, true]);
    });

    await F.withTempCacheRoot("wino-sf-", async (cacheRoot) => {
      const remote = F.createMockRemote(ENV_A);
      remote.setFile("src/app.ts", "v1\n");
      remote.setFile("scripts/run.sh", "#!/bin/sh\r\nhi\r\n", true);
      let bCount = 0;

      const { engine, manual } = F.makeSfEngine(cacheRoot, remote, {
        platform: "win32",
        fsCapabilities: F.WIN_CAPS,
        renameOptions: {
          delaysMs: [1],
          sleep: async () => undefined,
          renameFn: async (s, d) => {
            if (bCount++ < 1) throw ebusy();
            await NodeFSP.rename(s, d);
          },
        },
      });

      const matFile = (relativePath: string) =>
        engine.materializeFile({ environmentId: ENV_A, workspaceRoot: "/r", relativePath });

      const [mat, wMat] = [await matFile("src/app.ts"), await matFile("scripts/run.sh")];
      await engine.flushPending();

      if (!mat.ok || !wMat.ok) return expect(mat.ok && wMat.ok).toBe(true);
      await NodeFSP.writeFile(wMat.localPath, "#!/bin/sh\r\nedited\r\n");
      manual.emit(dirname(wMat.localPath), basename(wMat.localPath));
      await engine.flushPending();
      expect(
        bCount >= 1 &&
          remote.text("scripts/run.sh") === "#!/bin/sh\r\nedited\r\n" &&
          remote.files.get("scripts/run.sh")!.executable,
      ).toBe(true);

      // Audit 3 M6 + L2: corrupt raw WS delta falls back to GET; PUT 409 populates remote.blob.
      remote.setFile("src/app.ts", "v4\n");
      const g0 = remote.counts.get;
      remote.emitRawDelta("src/app.ts", "v4\n", "CORRUPTED");
      await engine.flushPending();
      expect(remote.counts.get === g0 + 1 && (await F.readTxt(mat.localPath)) === "v4\n").toBe(
        true,
      );
      remote.setFile("src/app.ts", "rem-v5\n");
      await NodeFSP.writeFile(mat.localPath, "loc-v5\n");
      manual.emit(dirname(mat.localPath), basename(mat.localPath));
      await engine.flushPending();
      const cRoot = join(cacheRoot, ".meta", "conflicts");
      const dirs = await NodeFSP.readdir(cRoot);
      expect(
        engine.listStatus().some((s) => s.state === "conflict") &&
          (await F.readTxt(join(cRoot, dirs[0]!), "remote.blob")) === "rem-v5\n",
      ).toBe(true);

      // Audit 1 H4: blocks writing through symlinked ancestor.
      const outside = join(cacheRoot, "out");
      await NodeFSP.mkdir(outside, { recursive: true });
      await NodeFSP.symlink(outside, join(dirname(dirname(wMat.localPath)), "esc"));
      remote.setFile("esc/pwn.txt", "bad");
      await expect(matFile("esc/pwn.txt")).rejects.toThrow(/symlinked ancestor/);
      expect(await S.pathExists(join(outside, "pwn.txt"))).toBe(false);
      await engine.dispose();
    });
  });
});
