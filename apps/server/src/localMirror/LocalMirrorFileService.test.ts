// oxlint-disable effecttsgo/node-builtin-import -- Tests LocalMirrorFileService, safety valve, filters, symlinks, CAS, and security invariants.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import * as C from "@t3tools/contracts/localMirror";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { LOCAL_MIRROR_PACK_FRAME_KIND as K } from "@t3tools/shared/localMirrorPack";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as FileSvc from "./LocalMirrorFileService.ts";
import * as PackCache from "./LocalMirrorPackCache.ts";
import * as FilterResolver from "./LocalMirrorProjectFilterResolver.ts";
import * as WatchSvc from "./WorkspaceWatchService.ts";
import * as H from "./testHarness.ts";

const readBody = (body: FileSvc.LocalMirrorReadBody) =>
  Predicate.isTagged(body, "Bytes")
    ? Effect.succeed(body.bytes)
    : Stream.runCollect(body.stream).pipe(Effect.map((c) => Buffer.concat(Array.from(c))));

const bindSvc = (svc: FileSvc.LocalMirrorFileService["Service"], w: string) => ({
  rd: (r: string) => svc.readFile({ workspaceRoot: w, relativePath: r }),
  put: (r: string, b: Uint8Array, ifMatch: C.LocalMirrorIfMatch, executable?: boolean) =>
    svc.writeFile({
      workspaceRoot: w,
      relativePath: r,
      ifMatch,
      bodyStream: Stream.succeed(b),
      ...(executable !== undefined && { executable }),
    }),
  del: (r: string, ifMatch: C.LocalMirrorIfMatch) =>
    svc.deleteFile({ workspaceRoot: w, relativePath: r, ifMatch }),
  sym: (r: string, target: string) =>
    svc.applyOp({ op: "symlink", workspaceRoot: w, relativePath: r, target }),
  ren: (
    fromRelativePath: string,
    toRelativePath: string,
    extra?: { expectedFromSha256?: string; expectedToSha256?: C.LocalMirrorIfMatch },
  ) => svc.applyOp({ op: "rename", workspaceRoot: w, fromRelativePath, toRelativePath, ...extra }),
});

const runBinaryCas = (root: string) =>
  Effect.gen(function* () {
    const platform = yield* HostProcess.Platform;
    const s = bindSvc(yield* FileSvc.LocalMirrorFileService, root);
    const bin = Uint8Array.from([0x00, 0xff, 0x89, 0x50, 0x0d, 0x0a]);
    const created = yield* s.put("scripts/run.bin", bin, C.LOCAL_MIRROR_IF_MATCH_NONE, true);
    expect(created.sha256).toBe(H.sha256Hex(bin));

    if (platform !== "win32") expect(created.executable).toBe(true);
    expect(
      Buffer.from(yield* readBody((yield* s.rd("scripts/run.bin")).body)).equals(Buffer.from(bin)),
    ).toBe(true);
    const upd = yield* s.put("scripts/run.bin", H.encUtf8("v2\n"), created.sha256);
    const conflict = yield* Effect.flip(s.put("scripts/run.bin", bin, created.sha256));
    expect(
      Predicate.isTagged(conflict, "LocalMirrorConflictError") && conflict.remote?.sha256,
    ).toBe(upd.sha256);
    const large = new Uint8Array(1024 * 1024 + 4096).map((_, i) => i % 251);
    yield* H.wf(root, { "large.bin": large });
    const streamed = yield* s.rd("large.bin");
    expect(Predicate.isTagged(streamed.body, "Stream")).toBe(true);
    expect(H.sha256Hex(yield* readBody(streamed.body))).toBe(H.sha256Hex(large));
  }).pipe(Effect.provide(H.makeMirrorServicesLayer([root])));

const runSafetyValve = (svRoot: string) =>
  Effect.gen(function* () {
    yield* H.wf(svRoot, {
      "datasets/a.bin": Buffer.alloc(600),
      "datasets/raw/b.bin": Buffer.alloc(500),
      "vendor/c.bin": Buffer.alloc(400),
      "src/app.ts": "export const x = 1;\n",
      "src/huge.bin": Buffer.alloc(1500),
      "dist/bundle.js": "console.log(1);\n",
      "node_modules/pkg/index.d.ts": "export type A = number;\n",
      ".git/config": "[core]\n",
      "too-big.bin": Buffer.alloc(5000, 0x41),
    });
    const svc = yield* FileSvc.LocalMirrorFileService;
    const s = bindSvc(svc, svRoot);

    const scan = (filterOverrides?: C.LocalMirrorFilterOverrides) =>
      svc.scanManifest({
        workspaceRoot: svRoot,
        maxBulkFileBytes: 1000,
        summaryOnly: true,
        safetyValveMaxFiles: 100,
        safetyValveMaxBytes: 1000,
        ...(filterOverrides && { filterOverrides }),
      });

    const pre = yield* scan();
    const after = yield* scan({ includeGlobs: [], excludeGlobs: ["datasets/**"] });
    expect([
      pre.safetyValve?.exceeded,
      pre.safetyValve?.topDirectories[0],
      pre.skippedLargeFiles.map((f) => f.relativePath).sort(),
      after.safetyValve?.exceeded,
      after.totalFiles,
      (yield* s.rd("dist/bundle.js")).metadata.relativePath,
      (yield* s.rd("node_modules/pkg/index.d.ts")).metadata.relativePath,
      (yield* s.rd("src/huge.bin")).metadata.sizeBytes,
      yield* H.flipTag(s.rd(".git/config")),
      yield* H.flipTag(s.rd("too-big.bin")),
      yield* H.flipTag(
        s.put("up.bin", new Uint8Array(5000).fill(0x41), C.LOCAL_MIRROR_IF_MATCH_NONE),
      ),
    ]).toEqual([
      true,
      { path: "datasets", fileCount: 2, totalBytes: 1100 },
      ["src/huge.bin", "too-big.bin"],
      false,
      2,
      "dist/bundle.js",
      "node_modules/pkg/index.d.ts",
      1500,
      "LocalMirrorPathBlockedError",
      "LocalMirrorFileTooLargeError",
      "LocalMirrorFileTooLargeError",
    ]);
  }).pipe(Effect.provide(H.makeMirrorServicesLayer([svRoot], { maxSingleFileBytes: 4096 })));

const runFilterResolverCheck = (rootA: string, rootB: string) => {
  const pA = ProjectId.make("project-a");
  const pB = ProjectId.make("project-b");

  const sh = (id: ProjectId, title: string, workspaceRoot: string) => ({
    id,
    title,
    workspaceRoot,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    deletedAt: null,
  });

  const flt = { includeGlobs: ["dist/public/**"], excludeGlobs: ["datasets/**"] };

  const rLayer = FilterResolver.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        SqlitePersistence.layerMemory,
        ServerSettings.layerTest({
          projectSettingsOverrides: { [pA]: { localMirrorFilter: flt } },
        }),
        Layer.mock(ProjectStore.ProjectStoreV2)({
          listShells: () => Effect.succeed([sh(pA, "A", rootA), sh(pB, "B", rootB)]),
        }),
        NodeServices.layer,
      ),
    ),
  );

  return Effect.gen(function* () {
    const r = yield* FilterResolver.LocalMirrorProjectFilterResolver;
    expect(yield* r.resolveForWorkspace(rootA)).toEqual(flt);
    expect(yield* r.resolveForWorkspace(rootB)).toEqual({ includeGlobs: [], excludeGlobs: [] });
  }).pipe(Effect.provide(rLayer));
};

const runSymlinksAndSecurity = (root: string, outside: string) => {
  const stateBase = NodePath.join(root, ".t3-internal");

  return Effect.gen(function* () {
    const cfg = yield* ServerConfig.ServerConfig;
    const svc = yield* FileSvc.LocalMirrorFileService;
    const s = bindSvc(svc, root);
    const crlf = H.encUtf8("alpha\r\nbeta\n");
    yield* H.wf(cfg.secretsDir, { "master.key": "TOP_SECRET" });
    yield* H.wf(cfg.stateDir, { "statev2.sqlite": "DB_SECRET" });
    yield* H.wf(root, {
      "Foo.ts": crlf,
      "caf\u00e9.md": "nfc\n",
      "cafe\u0301.md": "nfd\n",
      "a/target.txt": "ok\n",
      "a/b/.keep": "",
      "real-dir/f.txt": "hello\n",
    });
    yield* H.wf(outside, { "secret.txt": "secret\n" });

    if (symlinksSupported)
      yield* Effect.promise(async () => {
        for (const [t, l] of [
          ["./target.txt", "a/portable.txt"],
          [NodePath.join(outside, "secret.txt"), "a/abs.txt"],
          ["../..", "a/b/up"],
          [`up/../${NodePath.basename(outside)}/secret.txt`, "a/b/chain.txt"],
          ["real-dir", "link-dir"],
        ] as const)
          await NodeFSP.symlink(t, NodePath.join(root, l));
      });

    const m = yield* svc.scanManifest({ workspaceRoot: root });
    const paths = m.entries.map((e) => e.relativePath);
    expect(m.entries.filter((e) => e.relativePath === "caf\u00e9.md").length).toBe(1);
    expect(paths.some((p) => /statev2\.sqlite|master\.key/.test(p))).toBe(false);

    if (symlinksSupported) {
      expect(
        m.entries.some((e) => e.kind === "symlink" && e.relativePath === "a/portable.txt"),
      ).toBe(true);
      expect(paths.includes("a/b/chain.txt")).toBe(false);
      expect(Boolean(m.skippedSymlinks?.some((x) => x.relativePath === "a/b/chain.txt"))).toBe(
        true,
      );
      expect(yield* H.flipTag(s.sym("a/b/evil-chain.txt", "up/../outside"))).toBe(
        "LocalMirrorPathBlockedError",
      );
      expect((yield* s.sym("a/ok-link.txt", "./target.txt")).op).toBe("symlink");
      const sha = H.sha256Hex("hello\n");

      const [putRes, delRes] = yield* Effect.all(
        [
          s.put("real-dir/f.txt", H.encUtf8("updated\n"), sha).pipe(Effect.exit),
          s.del("link-dir/f.txt", sha).pipe(Effect.exit),
        ],
        { concurrency: "unbounded" },
      );

      expect([Exit.isSuccess(putRes), Exit.isSuccess(delRes)].filter(Boolean)).toHaveLength(1);
    }

    expect(yield* s.ren("Foo.ts", "foo.ts", { expectedFromSha256: H.sha256Hex(crlf) })).toEqual({
      ok: true,
      op: "rename",
    });
    expect(
      Buffer.from(yield* readBody((yield* s.rd("foo.ts")).body)).equals(Buffer.from(crlf)),
    ).toBe(true);
    yield* H.wf(root, { "dest.ts": "existing\n" });
    expect(
      yield* H.flipTag(
        s.ren("foo.ts", "dest.ts", { expectedToSha256: C.LOCAL_MIRROR_IF_MATCH_NONE }),
      ),
    ).toBe("LocalMirrorConflictError");
    expect(
      (yield* s.ren("foo.ts", "dest.ts", { expectedToSha256: H.sha256Hex("existing\n") })).op,
    ).toBe("rename");
  }).pipe(Effect.provide(H.makeMirrorServicesLayer([root], { configBaseDir: stateBase })));
};

const runProjectFilters = (rootA: string, rootB: string) => {
  const manual = H.createManualWatcher();

  const filter: C.LocalMirrorFilterOverrides = {
    includeGlobs: ["dist/public/**", ".git/**"],
    excludeGlobs: ["datasets/**"],
  };

  return Effect.gen(function* () {
    yield* H.wf(rootA, {
      "dist/public/app.js": "ok",
      "dist/private/secret.js": "no",
      "datasets/train.csv": "a,b\n",
      ".git/HEAD": "ref: refs/heads/main\n",
      "src/main.ts": "export {};\n",
    });
    const svc = yield* FileSvc.LocalMirrorFileService;
    const pack = yield* PackCache.LocalMirrorPackCache;
    const watch = yield* WatchSvc.WorkspaceWatchService;

    const manifestFiles = (yield* svc.scanManifest({ workspaceRoot: rootA })).entries
      .flatMap((e) => (e.kind === "file" ? [e.relativePath] : []))
      .sort();

    const frames = yield* H.collectPackFrames(
      (yield* pack.streamPack({ workspaceRoot: rootA, encoding: "gzip" })).stream,
    );

    const want = ["dist/public/app.js", "src/main.ts"];
    expect(manifestFiles).toEqual(want);
    expect(
      [...H.unpackPackFiles(frames, [K.WAVE0, K.WAVE1, K.WAVE2, K.WAVE3]).keys()].sort(),
    ).toEqual(want);
    yield* Effect.scoped(
      Effect.gen(function* () {
        const stream = yield* watch.watch({ watchId: "w-1", workspaceRoot: rootA });
        const q = yield* Queue.unbounded<string>();

        const f = yield* Stream.runForEach(stream, (m) =>
          m.type === "delta" || m.type === "invalidate"
            ? Queue.offer(q, m.relativePath).pipe(Effect.asVoid)
            : Effect.void,
        ).pipe(Effect.forkScoped);

        expect(manual.listeners.has(NodePath.join(rootA, "dist/public"))).toBe(true);
        expect(manual.listeners.has(NodePath.join(rootA, "datasets"))).toBe(false);
        expect(manual.listeners.has(NodePath.join(rootA, ".git"))).toBe(false);
        manual.emit(NodePath.join(rootA, "dist/public"), { kind: "change", fileName: "app.js" });
        manual.emit(rootA, { kind: "change", fileName: "datasets/train.csv" });
        expect(yield* Queue.take(q)).toBe("dist/public/app.js");
        yield* Fiber.interrupt(f);
      }),
    );
  }).pipe(
    Effect.provide(H.makeMirrorServicesLayer([rootA], { filter, watcher: manual.watcher })),
    Effect.andThen(() => runFilterResolverCheck(rootA, rootB)),
  );
};

describe("LocalMirrorFileService", () => {
  it.live(
    "reads/writes/streams binary files with CAS, executable bit, single-file cap, and safety valve / excluded single-file bypass",
    () =>
      H.withTempDir("wino-lm-fs-", runBinaryCas).pipe(
        Effect.andThen(() => H.withTempDir("wino-lm-sv-", runSafetyValve)),
      ),
  );
  it.live(
    "blocks chained symlink escapes (H1/M5), handles NFC dedup, case-only rename, destination CAS (M11), C1 internal paths, and H2/M1 concurrency",
    () =>
      H.withTempDir("wino-lm-sym-", (root) =>
        H.withTempDir("wino-lm-out-", (out) => runSymlinksAndSecurity(root, out)),
      ),
  );
  it.live(
    "applies per-project include/exclude globs across manifest, pack, watch, and ProjectFilterResolver without exposing .git",
    () =>
      H.withTempDir("wino-lm-filt-a-", (a) =>
        H.withTempDir("wino-lm-filt-b-", (b) => runProjectFilters(a, b)),
      ),
  );
});
