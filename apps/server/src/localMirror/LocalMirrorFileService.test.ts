// @effect-diagnostics nodeBuiltinImport:off -- Tests LocalMirrorFileService, safety valve, filters, symlinks, CAS, and security invariants.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as C from "@t3tools/contracts";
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

describe("LocalMirrorFileService", () => {
  it.live(
    "reads/writes/streams binary files with CAS, executable bit, single-file cap, and safety valve / excluded single-file bypass",
    () =>
      H.withTempDir("wino-lm-fs-", (root) =>
        Effect.gen(function* () {
          const platform = yield* HostProcess.Platform;
          const svc = yield* FileSvc.LocalMirrorFileService;
          const bin = Uint8Array.from([0x00, 0xff, 0x89, 0x50, 0x0d, 0x0a]);

          const created = yield* svc.writeFile({
            workspaceRoot: root,
            relativePath: "scripts/run.bin",
            ifMatch: C.LOCAL_MIRROR_IF_MATCH_NONE,
            executable: true,
            bodyStream: Stream.succeed(bin),
          });

          expect(created.sha256).toBe(H.sha256Hex(bin));

          if (platform !== "win32") expect(created.executable).toBe(true);
          expect(
            Buffer.from(
              yield* readBody(
                (yield* svc.readFile({ workspaceRoot: root, relativePath: "scripts/run.bin" }))
                  .body,
              ),
            ).equals(Buffer.from(bin)),
          ).toBe(true);

          const upd = yield* svc.writeFile({
            workspaceRoot: root,
            relativePath: "scripts/run.bin",
            ifMatch: created.sha256,
            bodyStream: Stream.succeed(new TextEncoder().encode("v2\n")),
          });

          const conflict = yield* Effect.flip(
            svc.writeFile({
              workspaceRoot: root,
              relativePath: "scripts/run.bin",
              ifMatch: created.sha256,
              bodyStream: Stream.succeed(bin),
            }),
          );

          expect(
            Predicate.isTagged(conflict, "LocalMirrorConflictError") && conflict.remote?.sha256,
          ).toBe(upd.sha256);

          const large = new Uint8Array(1024 * 1024 + 4096).map((_, i) => i % 251);
          yield* Effect.promise(() => NodeFSP.writeFile(NodePath.join(root, "large.bin"), large));
          const streamed = yield* svc.readFile({ workspaceRoot: root, relativePath: "large.bin" });
          expect([
            Predicate.isTagged(streamed.body, "Stream"),
            H.sha256Hex(yield* readBody(streamed.body)),
          ]).toEqual([true, H.sha256Hex(large)]);
        }).pipe(
          Effect.provide(H.makeMirrorServicesLayer([root])),
          Effect.andThen(() =>
            H.withTempDir("wino-lm-sv-", (svRoot) =>
              Effect.gen(function* () {
                yield* Effect.promise(() =>
                  H.writeFiles(svRoot, {
                    "datasets/a.bin": Buffer.alloc(600),
                    "datasets/raw/b.bin": Buffer.alloc(500),
                    "vendor/c.bin": Buffer.alloc(400),
                    "src/app.ts": "export const x = 1;\n",
                    "src/huge.bin": Buffer.alloc(1500),
                    "dist/bundle.js": "console.log(1);\n",
                    "node_modules/pkg/index.d.ts": "export type A = number;\n",
                    ".git/config": "[core]\n",
                    "too-big.bin": Buffer.alloc(5000, 0x41),
                  }),
                );
                const svc = yield* FileSvc.LocalMirrorFileService;

                const pre = yield* svc.scanManifest({
                  workspaceRoot: svRoot,
                  maxBulkFileBytes: 1000,
                  summaryOnly: true,
                  safetyValveMaxFiles: 100,
                  safetyValveMaxBytes: 1000,
                });

                expect([
                  pre.safetyValve?.exceeded,
                  pre.safetyValve?.topDirectories[0],
                  pre.skippedLargeFiles.map((f) => f.relativePath).sort(),
                ]).toEqual([
                  true,
                  { path: "datasets", fileCount: 2, totalBytes: 1100 },
                  ["src/huge.bin", "too-big.bin"],
                ]);

                const after = yield* svc.scanManifest({
                  workspaceRoot: svRoot,
                  maxBulkFileBytes: 1000,
                  summaryOnly: true,
                  safetyValveMaxFiles: 100,
                  safetyValveMaxBytes: 1000,
                  filterOverrides: { includeGlobs: [], excludeGlobs: ["datasets/**"] },
                });

                expect([after.safetyValve?.exceeded, after.totalFiles]).toEqual([false, 2]);
                expect(
                  (yield* svc.readFile({ workspaceRoot: svRoot, relativePath: "dist/bundle.js" }))
                    .metadata.relativePath,
                ).toBe("dist/bundle.js");
                expect(
                  (yield* svc.readFile({
                    workspaceRoot: svRoot,
                    relativePath: "node_modules/pkg/index.d.ts",
                  })).metadata.relativePath,
                ).toBe("node_modules/pkg/index.d.ts");
                expect(
                  (yield* svc.readFile({ workspaceRoot: svRoot, relativePath: "src/huge.bin" }))
                    .metadata.sizeBytes,
                ).toBe(1500);
                expect(
                  (yield* Effect.flip(
                    svc.readFile({ workspaceRoot: svRoot, relativePath: ".git/config" }),
                  ))._tag,
                ).toBe("LocalMirrorPathBlockedError");
                expect(
                  (yield* Effect.flip(
                    svc.readFile({ workspaceRoot: svRoot, relativePath: "too-big.bin" }),
                  ))._tag,
                ).toBe("LocalMirrorFileTooLargeError");
                expect(
                  (yield* Effect.flip(
                    svc.writeFile({
                      workspaceRoot: svRoot,
                      relativePath: "up.bin",
                      ifMatch: C.LOCAL_MIRROR_IF_MATCH_NONE,
                      bodyStream: Stream.succeed(new Uint8Array(5000).fill(0x41)),
                    }),
                  ))._tag,
                ).toBe("LocalMirrorFileTooLargeError");
              }).pipe(
                Effect.provide(H.makeMirrorServicesLayer([svRoot], { maxSingleFileBytes: 4096 })),
              ),
            ),
          ),
        ),
      ),
  );

  it.live(
    "blocks chained symlink escapes (H1/M5), handles NFC dedup, case-only rename, destination CAS (M11), C1 internal paths, and H2/M1 concurrency",
    () =>
      H.withTempDir("wino-lm-sym-", (root) =>
        H.withTempDir("wino-lm-out-", (outside) => {
          const stateBase = NodePath.join(root, ".t3-internal");

          return Effect.gen(function* () {
            const cfg = yield* ServerConfig.ServerConfig;
            const svc = yield* FileSvc.LocalMirrorFileService;
            const crlf = new TextEncoder().encode("alpha\r\nbeta\n");
            yield* Effect.promise(async () => {
              await H.writeFiles(cfg.secretsDir, { "master.key": "TOP_SECRET" });
              await H.writeFiles(cfg.stateDir, { "statev2.sqlite": "DB_SECRET" });
              await H.writeFiles(root, {
                "Foo.ts": crlf,
                "caf\u00e9.md": "nfc\n",
                "cafe\u0301.md": "nfd\n",
                "a/target.txt": "ok\n",
                "a/b/.keep": "",
                "real-dir/f.txt": "hello\n",
              });
              await H.writeFiles(outside, { "secret.txt": "secret\n" });

              if (symlinksSupported) {
                await NodeFSP.symlink("./target.txt", NodePath.join(root, "a/portable.txt"));
                await NodeFSP.symlink(
                  NodePath.join(outside, "secret.txt"),
                  NodePath.join(root, "a/abs.txt"),
                );
                await NodeFSP.symlink("../..", NodePath.join(root, "a/b/up"));
                await NodeFSP.symlink(
                  `up/../${NodePath.basename(outside)}/secret.txt`,
                  NodePath.join(root, "a/b/chain.txt"),
                );
                await NodeFSP.symlink("real-dir", NodePath.join(root, "link-dir"));
              }
            });
            const m = yield* svc.scanManifest({ workspaceRoot: root });
            const paths = m.entries.map((e) => e.relativePath);
            expect([
              m.entries.filter((e) => e.relativePath === "caf\u00e9.md").length,
              paths.some((p) => /statev2\.sqlite|master\.key/.test(p)),
            ]).toEqual([1, false]);

            if (symlinksSupported) {
              expect(
                m.entries.filter((e) => e.kind === "symlink").map((e) => e.relativePath),
              ).toContain("a/portable.txt");
              expect([
                paths.includes("a/b/chain.txt"),
                m.skippedSymlinks?.some((s) => s.relativePath === "a/b/chain.txt"),
              ]).toEqual([false, true]);
              expect(
                (yield* Effect.flip(
                  svc.applyOp({
                    op: "symlink",
                    workspaceRoot: root,
                    relativePath: "a/b/evil-chain.txt",
                    target: "up/../outside",
                  }),
                ))._tag,
              ).toBe("LocalMirrorPathBlockedError");
              expect(
                yield* svc.applyOp({
                  op: "symlink",
                  workspaceRoot: root,
                  relativePath: "a/ok-link.txt",
                  target: "./target.txt",
                }),
              ).toEqual({ ok: true, op: "symlink" });

              const sha = H.sha256Hex("hello\n");

              const [putRes, delRes] = yield* Effect.all(
                [
                  svc
                    .writeFile({
                      workspaceRoot: root,
                      relativePath: "real-dir/f.txt",
                      ifMatch: sha,
                      bodyStream: Stream.succeed(new TextEncoder().encode("updated\n")),
                    })
                    .pipe(Effect.exit),
                  svc
                    .deleteFile({
                      workspaceRoot: root,
                      relativePath: "link-dir/f.txt",
                      ifMatch: sha,
                    })
                    .pipe(Effect.exit),
                ],
                { concurrency: "unbounded" },
              );

              expect([Exit.isSuccess(putRes), Exit.isSuccess(delRes)].filter(Boolean)).toHaveLength(
                1,
              );
            }

            expect(
              yield* svc.applyOp({
                op: "rename",
                workspaceRoot: root,
                fromRelativePath: "Foo.ts",
                toRelativePath: "foo.ts",
                expectedFromSha256: H.sha256Hex(crlf),
              }),
            ).toEqual({ ok: true, op: "rename" });
            expect(
              Buffer.from(
                yield* readBody(
                  (yield* svc.readFile({ workspaceRoot: root, relativePath: "foo.ts" })).body,
                ),
              ).equals(Buffer.from(crlf)),
            ).toBe(true);
            yield* Effect.promise(() =>
              NodeFSP.writeFile(NodePath.join(root, "dest.ts"), "existing\n"),
            );
            expect(
              (yield* Effect.flip(
                svc.applyOp({
                  op: "rename",
                  workspaceRoot: root,
                  fromRelativePath: "foo.ts",
                  toRelativePath: "dest.ts",
                  expectedToSha256: C.LOCAL_MIRROR_IF_MATCH_NONE,
                }),
              ))._tag,
            ).toBe("LocalMirrorConflictError");
            expect(
              yield* svc.applyOp({
                op: "rename",
                workspaceRoot: root,
                fromRelativePath: "foo.ts",
                toRelativePath: "dest.ts",
                expectedToSha256: H.sha256Hex("existing\n"),
              }),
            ).toEqual({ ok: true, op: "rename" });
          }).pipe(Effect.provide(H.makeMirrorServicesLayer([root], { configBaseDir: stateBase })));
        }),
      ),
  );

  it.live(
    "applies per-project include/exclude globs across manifest, pack, watch, and ProjectFilterResolver without exposing .git",
    () =>
      H.withTempDir("wino-lm-filt-a-", (rootA) =>
        H.withTempDir("wino-lm-filt-b-", (rootB) => {
          const manual = H.createManualWatcher();

          const filter: C.LocalMirrorFilterOverrides = {
            includeGlobs: ["dist/public/**", ".git/**"],
            excludeGlobs: ["datasets/**"],
          };

          return Effect.gen(function* () {
            yield* Effect.promise(() =>
              H.writeFiles(rootA, {
                "dist/public/app.js": "ok",
                "dist/private/secret.js": "no",
                "datasets/train.csv": "a,b\n",
                ".git/HEAD": "ref: refs/heads/main\n",
                "src/main.ts": "export {};\n",
              }),
            );
            const svc = yield* FileSvc.LocalMirrorFileService;
            const pack = yield* PackCache.LocalMirrorPackCache;
            const watch = yield* WatchSvc.WorkspaceWatchService;
            expect(
              (yield* svc.scanManifest({ workspaceRoot: rootA })).entries
                .filter((e) => e.kind === "file")
                .map((e) => e.relativePath)
                .sort(),
            ).toEqual(["dist/public/app.js", "src/main.ts"]);

            const frames = yield* H.collectPackFrames(
              (yield* pack.streamPack({ workspaceRoot: rootA, encoding: "gzip" })).stream,
            );

            expect(
              [...H.unpackPackFiles(frames, [K.WAVE0, K.WAVE1, K.WAVE2, K.WAVE3]).keys()].sort(),
            ).toEqual(["dist/public/app.js", "src/main.ts"]);
            yield* Effect.scoped(
              Effect.gen(function* () {
                const stream = yield* watch.watch({ watchId: "w-1", workspaceRoot: rootA });
                const q = yield* Queue.unbounded<string>();

                const f = yield* Stream.runForEach(stream, (m) =>
                  m.type === "delta" || m.type === "invalidate"
                    ? Queue.offer(q, m.relativePath).pipe(Effect.asVoid)
                    : Effect.void,
                ).pipe(Effect.forkScoped);

                expect([
                  manual.listeners.has(NodePath.join(rootA, "dist/public")),
                  manual.listeners.has(NodePath.join(rootA, "datasets")),
                  manual.listeners.has(NodePath.join(rootA, ".git")),
                ]).toEqual([true, false, false]);
                manual.emit(NodePath.join(rootA, "dist/public"), {
                  kind: "change",
                  fileName: "app.js",
                });
                manual.emit(rootA, { kind: "change", fileName: "datasets/train.csv" });
                expect(yield* Queue.take(q)).toBe("dist/public/app.js");
                yield* Fiber.interrupt(f);
              }),
            );
          }).pipe(
            Effect.provide(H.makeMirrorServicesLayer([rootA], { filter, watcher: manual.watcher })),
            Effect.andThen(() => {
              const pA = C.ProjectId.make("project-a");
              const pB = C.ProjectId.make("project-b");

              const sh = (id: C.ProjectId, title: string, workspaceRoot: string) => ({
                id,
                title,
                workspaceRoot,
                defaultModelSelection: null,
                scripts: [],
                createdAt: "2026-01-01T00:00:00.000Z",
                updatedAt: "2026-01-01T00:00:00.000Z",
                deletedAt: null,
              });

              const rLayer = FilterResolver.layer.pipe(
                Layer.provideMerge(
                  Layer.mergeAll(
                    SqlitePersistence.layerMemory,
                    ServerSettings.layerTest({
                      projectSettingsOverrides: {
                        [pA]: {
                          localMirrorFilter: {
                            includeGlobs: ["dist/public/**"],
                            excludeGlobs: ["datasets/**"],
                          },
                        },
                      },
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
                expect(yield* r.resolveForWorkspace(rootA)).toEqual({
                  includeGlobs: ["dist/public/**"],
                  excludeGlobs: ["datasets/**"],
                });
                expect(yield* r.resolveForWorkspace(rootB)).toEqual({
                  includeGlobs: [],
                  excludeGlobs: [],
                });
              }).pipe(Effect.provide(rLayer));
            }),
          );
        }),
      ),
  );
});
