// @effect-diagnostics nodeBuiltinImport:off -- Creates real symlinks and FIFOs for OS-level fencing tests.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";

import * as ServerInternalPaths from "../auth/serverInternalPaths.ts";
import * as ServerConfig from "../config.ts";
import * as KnownWorkspaces from "../workspace/KnownWorkspaces.ts";
import * as LocalMirrorWorkspaceFence from "./LocalMirrorWorkspaceFence.ts";
import { writeFiles } from "./testHarness.ts";

const UNKNOWN = "t3code-unknown-mirror-root-";

const mkTmp = (prefix = "t3code-mirror-fence-") =>
  Effect.flatMap(FileSystem.FileSystem, (fs) => fs.makeTempDirectoryScoped({ prefix }));

const makeFenceLayer = (configBaseDir?: string) => {
  const known = Layer.mock(KnownWorkspaces.KnownWorkspaces)({
    assertContains: (cwd) =>
      cwd.includes(UNKNOWN)
        ? Effect.fail(new KnownWorkspaces.UnknownWorkspaceError({ cwd }))
        : Effect.void,
  });

  const cfg = ServerConfig.ServerConfig.layerTest(
    process.cwd(),
    configBaseDir ?? { prefix: "t3-fence-cfg-" },
  );

  const fence = LocalMirrorWorkspaceFence.layer.pipe(
    Layer.provide(known),
    Layer.provide(ServerInternalPaths.layer),
  );

  return Layer.empty.pipe(
    Layer.provideMerge(fence),
    Layer.provideMerge(ServerInternalPaths.layer),
    Layer.provideMerge(cfg),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
};

it.layer(makeFenceLayer(), { excludeTestServices: true })("LocalMirrorWorkspaceFence", (it) => {
  it.effect(
    "authorizes known roots, rejects unknown/.git/internal roots, and permits dotfiles",
    () =>
      Effect.gen(function* () {
        const fence = yield* LocalMirrorWorkspaceFence.LocalMirrorWorkspaceFence;
        const cfg = yield* ServerConfig.ServerConfig;
        const path = yield* Path.Path;
        const root = yield* mkTmp("t3code-known-");
        const unknown = yield* mkTmp(UNKNOWN);

        expect((yield* fence.authorizeWorkspaceRoot(root)).realWorkspaceRoot).toBe(
          yield* Effect.promise(() => NodeFSP.realpath(root)),
        );
        expect((yield* Effect.flip(fence.authorizeWorkspaceRoot(unknown)))._tag).toBe(
          "LocalMirrorWorkspaceUnauthorizedError",
        );

        const dotGit = path.join(root, ".git");
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(dotGit, { recursive: true });
          await NodeFSP.mkdir(cfg.secretsDir, { recursive: true });
        });
        expect((yield* Effect.flip(fence.authorizeWorkspaceRoot(dotGit)))._tag).toBe(
          "LocalMirrorWorkspaceUnauthorizedError",
        );
        expect((yield* Effect.flip(fence.authorizeWorkspaceRoot(cfg.secretsDir)))._tag).toBe(
          "LocalMirrorWorkspaceUnauthorizedError",
        );

        const okRels = [
          "src/index.ts",
          ".env",
          ".gitignore",
          ".github/workflows/ci.yml",
          "docs/my.git.notes.md",
          "packages/hg-utils/index.ts",
        ];

        yield* Effect.promise(() =>
          writeFiles(root, Object.fromEntries(okRels.map((r) => [r, `c:${r}`]))),
        );

        for (const rel of okRels) {
          expect(
            (yield* fence.resolvePath({ workspaceRoot: root, relativePath: rel, mode: "read" }))
              .relativePath,
          ).toBe(rel);

          const txt = yield* Effect.scoped(
            fence.openFile({ workspaceRoot: root, relativePath: rel, mode: "read" }).pipe(
              Effect.flatMap((o) =>
                Effect.promise(async () => {
                  const b = Buffer.alloc(o.stat.size);
                  await o.handle.read(b, 0, b.length, 0);

                  return b.toString("utf8");
                }),
              ),
            ),
          );

          expect(txt).toBe(`c:${rel}`);
        }

        expect(
          (yield* fence.resolvePath({
            workspaceRoot: root,
            relativePath: "nested/new/hello.txt",
            mode: "write",
          })).isSymlink,
        ).toBe(false);
      }),
  );

  it.effect("blocks lexical traversal, absolute/UNC/drive/NUL paths, and VCS aliases", () =>
    Effect.gen(function* () {
      const fence = yield* LocalMirrorWorkspaceFence.LocalMirrorWorkspaceFence;
      const root = yield* mkTmp();

      for (const p of [
        "..",
        "../secret",
        "../../etc/passwd",
        "src/../../etc/passwd",
        "..\\secret",
        "/etc/passwd",
        "//attacker.test/share/f",
        "C:\\Users\\v\\s",
        "c:rel.txt",
        "\\\\?\\C:\\s",
        "src/f\u0000.txt",
        "",
        ".",
        "./src/a",
        "src/./a",
        "src//a",
        "src/a/",
        "src\\a",
      ]) {
        for (const mode of ["read", "write", "stat"] as const)
          expect(
            (yield* Effect.flip(fence.resolvePath({ workspaceRoot: root, relativePath: p, mode })))
              ._tag,
          ).toBe("LocalMirrorPathBlockedError");
      }

      for (const v of [
        ".git",
        ".GIT/HOOKS/pre-push",
        "nested/.git/config",
        ".git.",
        ".git ",
        ".git./config",
        ".git:$INDEX_ALLOCATION/config",
        "GIT~1",
        "git~1/config",
        "GIT~1::$DATA/hooks/pre-commit",
        ".hg/hgrc",
        ".hg./hgrc",
        ".svn/wc.db",
        ".svn:stream/wc.db",
      ]) {
        expect(v.split("/").some(LocalMirrorWorkspaceFence.isBlockedVcsSegment)).toBe(true);

        const err = yield* Effect.flip(
          fence.resolvePath({ workspaceRoot: root, relativePath: v, mode: "write" }),
        );

        expect(Predicate.isTagged(err, "LocalMirrorPathBlockedError") && err.reason).toBe(
          "vcs_metadata",
        );
      }
    }),
  );

  it.effect(
    "blocks renamed bare repos and write-order bare-repo creation while allowing linked worktrees (Audit 1 M2)",
    () =>
      Effect.gen(function* () {
        const fence = yield* LocalMirrorWorkspaceFence.LocalMirrorWorkspaceFence;
        const path = yield* Path.Path;
        const root = yield* mkTmp();
        const bare = path.join(root, "renamed-bare");
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(path.join(bare, "objects"), { recursive: true });
          await NodeFSP.mkdir(path.join(bare, "refs"), { recursive: true });
          await writeFiles(root, {
            "renamed-bare/HEAD": "ref: refs/heads/main\n",
            "renamed-bare/hooks/pre-commit": "#!/bin/sh\n",
            "order-a/config": "[core]\nbare = true\n",
            "order-b/objects/.keep": "",
            "order-b/refs/.keep": "",
            "renamed-bare/wt-a/.git": "gitdir: ../worktrees/a\n",
            "renamed-bare/wt-a/src/app.ts": "export const x = 1;\n",
          });
        });

        for (const [rel, mode] of [
          ["renamed-bare/hooks/pre-commit", "read"],
          ["order-a/objects/.keep", "write"],
          ["order-b/HEAD", "write"],
        ] as const) {
          const err = yield* Effect.flip(
            fence.resolvePath({ workspaceRoot: root, relativePath: rel, mode }),
          );

          expect(Predicate.isTagged(err, "LocalMirrorPathBlockedError") && err.reason).toBe(
            "vcs_metadata",
          );
        }

        const wt = path.join(bare, "wt-a");
        expect(
          (yield* fence.resolvePath({
            workspaceRoot: wt,
            relativePath: "src/app.ts",
            mode: "read",
          })).relativePath,
        ).toBe("src/app.ts");
        expect(
          (yield* Effect.flip(
            fence.resolvePath({ workspaceRoot: wt, relativePath: ".git", mode: "read" }),
          ))._tag,
        ).toBe("LocalMirrorPathBlockedError");
      }),
  );

  it.effect.skipIf(!symlinksSupported)(
    "blocks escaping/chained/dangling/absolute/.git/internal symlinks and enforces O_NOFOLLOW",
    () =>
      Effect.gen(function* () {
        const fence = yield* LocalMirrorWorkspaceFence.LocalMirrorWorkspaceFence;
        const cfg = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* mkTmp("t3-sym-");
        const outside = yield* mkTmp("t3-out-");
        const evilSib = `${root}-evil`;
        yield* Effect.addFinalizer(() =>
          fs.remove(evilSib, { recursive: true }).pipe(Effect.ignore),
        );

        yield* Effect.promise(async () => {
          await writeFiles(outside, { "secret.txt": "top-secret" });
          await writeFiles(root, { "inside.txt": "safe", ".git/hooks/pre-commit": "#!/bin/sh\n" });
          await writeFiles(cfg.secretsDir, { "signing-key": "k" });
          await writeFiles(evilSib, { "s.txt": "no" });
          const secret = path.join(outside, "secret.txt");
          await NodeFSP.symlink(path.relative(root, secret), path.join(root, "esc.txt"));
          await NodeFSP.symlink(
            path.relative(root, path.join(evilSib, "s.txt")),
            path.join(root, "prefix-coll.txt"),
          );
          await NodeFSP.symlink(path.relative(root, outside), path.join(root, "esc-dir"));
          await NodeFSP.symlink("hop2.txt", path.join(root, "hop1.txt"));
          await NodeFSP.symlink(path.relative(root, secret), path.join(root, "hop2.txt"));
          await NodeFSP.symlink(
            path.relative(root, path.join(outside, "missing.txt")),
            path.join(root, "dangling.txt"),
          );
          await NodeFSP.symlink(
            await NodeFSP.realpath(path.join(root, "inside.txt")),
            path.join(root, "abs-in.txt"),
          );
          await NodeFSP.symlink(".git/hooks/pre-commit", path.join(root, "git-link"));
          await NodeFSP.symlink(
            path.relative(root, path.join(cfg.secretsDir, "signing-key")),
            path.join(root, "srv-link"),
          );
          await NodeFSP.symlink("inside.txt", path.join(root, "portable.txt"));
        });

        for (const [rel, mode] of [
          ["esc.txt", "read"],
          ["prefix-coll.txt", "read"],
          ["esc-dir/secret.txt", "read"],
          ["esc-dir/new.txt", "write"],
          ["hop1.txt", "read"],
          ["dangling.txt", "write"],
          ["abs-in.txt", "stat"],
          ["git-link", "read"],
          ["srv-link", "read"],
        ] as const) {
          expect(
            (yield* Effect.flip(
              fence.resolvePath({ workspaceRoot: root, relativePath: rel, mode }),
            ))._tag,
          ).toBe("LocalMirrorPathBlockedError");
        }

        const pStat = yield* fence.resolvePath({
          workspaceRoot: root,
          relativePath: "portable.txt",
          mode: "stat",
        });

        expect([pStat.isSymlink, pStat.symlinkTarget]).toEqual([true, "inside.txt"]);
        expect(
          (yield* Effect.flip(
            fence.resolvePath({ workspaceRoot: root, relativePath: "portable.txt", mode: "write" }),
          ))._tag,
        ).toBe("LocalMirrorPathBlockedError");
        expect(
          (yield* Effect.flip(
            Effect.scoped(
              fence.openFile({ workspaceRoot: root, relativePath: "portable.txt", mode: "read" }),
            ),
          ))._tag,
        ).toBe("LocalMirrorPathBlockedError");
      }),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "rejects FIFOs without hanging and rejects directories on openFile",
    () =>
      Effect.gen(function* () {
        const fence = yield* LocalMirrorWorkspaceFence.LocalMirrorWorkspaceFence;
        const path = yield* Path.Path;
        const root = yield* mkTmp("t3-fifo-");
        NodeChildProcess.execFileSync("mkfifo", [path.join(root, "pipe.fifo")]);
        yield* Effect.promise(() => NodeFSP.mkdir(path.join(root, "subdir")));

        for (const rel of ["pipe.fifo", "subdir"]) {
          const err = yield* Effect.flip(
            Effect.scoped(fence.openFile({ workspaceRoot: root, relativePath: rel, mode: "read" })),
          );

          expect(Predicate.isTagged(err, "LocalMirrorPathBlockedError") && err.reason).toBe(
            "not_regular_file",
          );
        }
      }),
  );
});

describe("LocalMirrorWorkspaceFence ServerInternalPaths containment", () => {
  it.effect("blocks secretsDir and *.sqlite* even inside an authorized workspace root", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const parent = yield* mkTmp("t3-nested-state-");
      const stateBase = path.join(parent, ".t3-state");
      yield* Effect.promise(() => NodeFSP.mkdir(stateBase, { recursive: true }));
      yield* Effect.gen(function* () {
        const fence = yield* LocalMirrorWorkspaceFence.LocalMirrorWorkspaceFence;
        const cfg = yield* ServerConfig.ServerConfig;

        for (const target of [
          path.join(cfg.secretsDir, "token.key"),
          path.join(cfg.stateDir, "statev2.sqlite"),
          path.join(cfg.stateDir, "statev2.sqlite-wal"),
        ]) {
          yield* Effect.promise(() =>
            writeFiles(path.dirname(target), { [path.basename(target)]: "secret" }),
          );
          const rel = path.relative(parent, target).split(path.sep).join("/");

          const err = yield* Effect.flip(
            fence.resolvePath({ workspaceRoot: parent, relativePath: rel, mode: "read" }),
          );

          expect(Predicate.isTagged(err, "LocalMirrorPathBlockedError") && err.reason).toBe(
            "server_internal_path",
          );
        }
      }).pipe(Effect.provide(makeFenceLayer(stateBase)));
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});
