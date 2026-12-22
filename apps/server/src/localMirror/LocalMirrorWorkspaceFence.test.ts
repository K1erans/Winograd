// oxlint-disable effecttsgo/node-builtin-import -- Creates real symlinks and FIFOs for OS-level fencing tests.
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
import * as Fence from "./LocalMirrorWorkspaceFence.ts";
import { readHandleAllBytes } from "./LocalMirrorWorkspaceScanner.ts";
import * as H from "./testHarness.ts";

const UNKNOWN = "t3code-unknown-mirror-root-";

const mkTmp = (prefix = "t3code-mirror-fence-") =>
  Effect.flatMap(FileSystem.FileSystem, (fs) => fs.makeTempDirectoryScoped({ prefix }));

const flipReason = <A, R>(eff: Effect.Effect<A, Fence.LocalMirrorFenceError, R>) =>
  Effect.flip(eff).pipe(
    Effect.map((e) => (Predicate.isTagged(e, "LocalMirrorPathBlockedError") ? e.reason : e._tag)),
  );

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

  const fence = Fence.layer.pipe(Layer.provide(known), Layer.provide(ServerInternalPaths.layer));

  return Layer.empty.pipe(
    Layer.provideMerge(fence),
    Layer.provideMerge(ServerInternalPaths.layer),
    Layer.provideMerge(cfg),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
};

const bindFence = (fence: Fence.LocalMirrorWorkspaceFence["Service"], root: string) => ({
  res: (r: string, mode: Fence.LocalMirrorResolveMode = "read", w = root) =>
    fence.resolvePath({ workspaceRoot: w, relativePath: r, mode }),
  open: (r: string, w = root) =>
    Effect.scoped(fence.openFile({ workspaceRoot: w, relativePath: r, mode: "read" })),
});

const testRootsAndDotfiles = Effect.gen(function* () {
  const fence = yield* Fence.LocalMirrorWorkspaceFence;
  const cfg = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  const root = yield* mkTmp("t3code-known-");
  const unknown = yield* mkTmp(UNKNOWN);
  const f = bindFence(fence, root);
  expect((yield* fence.authorizeWorkspaceRoot(root)).realWorkspaceRoot).toBe(
    yield* Effect.promise(() => NodeFSP.realpath(root)),
  );
  const dotGit = path.join(root, ".git");
  yield* Effect.forEach(
    [dotGit, cfg.secretsDir],
    (d) => Effect.promise(() => NodeFSP.mkdir(d, { recursive: true })),
    { concurrency: "unbounded", discard: true },
  );

  for (const bad of [unknown, dotGit, cfg.secretsDir])
    expect(yield* H.flipTag(fence.authorizeWorkspaceRoot(bad))).toBe(
      "LocalMirrorWorkspaceUnauthorizedError",
    );

  const okRels =
    "src/index.ts .env .gitignore .github/workflows/ci.yml docs/my.git.notes.md packages/hg-utils/index.ts".split(
      " ",
    );

  yield* H.wf(root, Object.fromEntries(okRels.map((r) => [r, `c:${r}`])));

  for (const rel of okRels) {
    const o = yield* f.res(rel);

    const b = yield* Effect.scoped(
      fence
        .openFile({ workspaceRoot: root, relativePath: rel, mode: "read" })
        .pipe(
          Effect.flatMap((x) => Effect.promise(() => readHandleAllBytes(x.handle, x.stat.size))),
        ),
    );

    expect([o.relativePath, H.decUtf8(b)]).toEqual([rel, `c:${rel}`]);
  }

  expect((yield* f.res("nested/new/hello.txt", "write")).isSymlink).toBe(false);
});

const testLexicalAndVcs = Effect.gen(function* () {
  const f = bindFence(yield* Fence.LocalMirrorWorkspaceFence, yield* mkTmp());

  const badLex = [
    ...".. ../secret ../../etc/passwd src/../../etc/passwd ..\\secret /etc/passwd //attacker.test/share/f C:\\Users\\v\\s c:rel.txt \\\\?\\C:\\s . ./src/a src/./a src//a src/a/ src\\a".split(
      " ",
    ),
    "src/f\u0000.txt",
    "",
  ];

  for (const p of badLex)
    for (const mode of ["read", "write", "stat"] as const)
      expect(yield* H.flipTag(f.res(p, mode))).toBe("LocalMirrorPathBlockedError");

  const badVcs = [
    ...".git .GIT/HOOKS/pre-push nested/.git/config .git. .git./config .git:$INDEX_ALLOCATION/config GIT~1 git~1/config GIT~1::$DATA/hooks/pre-commit .hg/hgrc .hg./hgrc .svn/wc.db .svn:stream/wc.db".split(
      " ",
    ),
    ".git ",
  ];

  for (const v of badVcs) {
    expect(v.split("/").some(Fence.isBlockedVcsSegment)).toBe(true);
    expect(yield* flipReason(f.res(v, "write"))).toBe("vcs_metadata");
  }
});

const testBareRepos = Effect.gen(function* () {
  const fence = yield* Fence.LocalMirrorWorkspaceFence;
  const path = yield* Path.Path;
  const root = yield* mkTmp();
  const f = bindFence(fence, root);
  const bare = path.join(root, "renamed-bare");
  yield* Effect.forEach(
    ["objects", "refs"],
    (d) => Effect.promise(() => NodeFSP.mkdir(path.join(bare, d), { recursive: true })),
    { concurrency: "unbounded", discard: true },
  );
  yield* H.wf(root, {
    "renamed-bare/HEAD": "ref: refs/heads/main\n",
    "renamed-bare/hooks/pre-commit": "#!/bin/sh\n",
    "order-a/config": "[core]\nbare = true\n",
    "order-b/objects/.keep": "",
    "order-b/refs/.keep": "",
    "renamed-bare/wt-a/.git": "gitdir: ../worktrees/a\n",
    "renamed-bare/wt-a/src/app.ts": "export const x = 1;\n",
  });

  for (const [rel, mode] of [
    ["renamed-bare/hooks/pre-commit", "read"],
    ["order-a/objects/.keep", "write"],
    ["order-b/HEAD", "write"],
  ] as const)
    expect(yield* flipReason(f.res(rel, mode))).toBe("vcs_metadata");
  const wt = path.join(bare, "wt-a");
  expect((yield* f.res("src/app.ts", "read", wt)).relativePath).toBe("src/app.ts");
  expect(yield* H.flipTag(f.res(".git", "read", wt))).toBe("LocalMirrorPathBlockedError");
});

const testSymlinks = Effect.gen(function* () {
  const fence = yield* Fence.LocalMirrorWorkspaceFence;
  const cfg = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* mkTmp("t3-sym-");
  const outside = yield* mkTmp("t3-out-");
  const f = bindFence(fence, root);
  const evilSib = `${root}-evil`;
  yield* Effect.addFinalizer(() => fs.remove(evilSib, { recursive: true }).pipe(Effect.ignore));
  yield* Effect.promise(async () => {
    await H.writeFiles(outside, { "secret.txt": "top-secret" });
    await H.writeFiles(root, { "inside.txt": "safe", ".git/hooks/pre-commit": "#!/bin/sh\n" });
    await H.writeFiles(cfg.secretsDir, { "signing-key": "k" });
    await H.writeFiles(evilSib, { "s.txt": "no" });
    const secret = path.join(outside, "secret.txt");

    for (const [target, link] of [
      [path.relative(root, secret), "esc.txt"],
      [path.relative(root, path.join(evilSib, "s.txt")), "prefix-coll.txt"],
      [path.relative(root, outside), "esc-dir"],
      ["hop2.txt", "hop1.txt"],
      [path.relative(root, secret), "hop2.txt"],
      [path.relative(root, path.join(outside, "missing.txt")), "dangling.txt"],
      [await NodeFSP.realpath(path.join(root, "inside.txt")), "abs-in.txt"],
      [".git/hooks/pre-commit", "git-link"],
      [path.relative(root, path.join(cfg.secretsDir, "signing-key")), "srv-link"],
      ["inside.txt", "portable.txt"],
    ] as const)
      await NodeFSP.symlink(target, path.join(root, link));
  });

  for (const [mode, rels] of [
    ["read", "esc.txt prefix-coll.txt esc-dir/secret.txt hop1.txt git-link srv-link"],
    ["write", "esc-dir/new.txt dangling.txt portable.txt"],
    ["stat", "abs-in.txt"],
  ] as const)
    for (const rel of rels.split(" "))
      expect(yield* H.flipTag(f.res(rel, mode))).toBe("LocalMirrorPathBlockedError");
  const p = yield* f.res("portable.txt", "stat");
  expect([p.isSymlink, p.symlinkTarget, yield* H.flipTag(f.open("portable.txt"))]).toEqual([
    true,
    "inside.txt",
    "LocalMirrorPathBlockedError",
  ]);
});

const testFifos = Effect.gen(function* () {
  const fence = yield* Fence.LocalMirrorWorkspaceFence;
  const path = yield* Path.Path;
  const root = yield* mkTmp("t3-fifo-");
  const f = bindFence(fence, root);
  NodeChildProcess.execFileSync("mkfifo", [path.join(root, "pipe.fifo")]);
  yield* Effect.promise(() => NodeFSP.mkdir(path.join(root, "subdir")));

  for (const rel of ["pipe.fifo", "subdir"])
    expect(yield* flipReason(f.open(rel))).toBe("not_regular_file");
});

it.layer(makeFenceLayer(), { excludeTestServices: true })("LocalMirrorWorkspaceFence", (it) => {
  it.effect(
    "authorizes known roots, rejects unknown/.git/internal roots, and permits dotfiles",
    () => testRootsAndDotfiles,
  );
  it.effect(
    "blocks lexical traversal, absolute/UNC/drive/NUL paths, and VCS aliases",
    () => testLexicalAndVcs,
  );
  it.effect(
    "blocks renamed bare repos and write-order bare-repo creation while allowing linked worktrees (Audit 1 M2)",
    () => testBareRepos,
  );
  it.effect.skipIf(!symlinksSupported)(
    "blocks escaping/chained/dangling/absolute/.git/internal symlinks and enforces O_NOFOLLOW",
    () => testSymlinks,
  );
  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "rejects FIFOs without hanging and rejects directories on openFile",
    () => testFifos,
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
        const fence = yield* Fence.LocalMirrorWorkspaceFence;
        const cfg = yield* ServerConfig.ServerConfig;
        const f = bindFence(fence, parent);

        for (const target of [
          path.join(cfg.secretsDir, "token.key"),
          path.join(cfg.stateDir, "statev2.sqlite"),
          path.join(cfg.stateDir, "statev2.sqlite-wal"),
        ]) {
          yield* H.wf(path.dirname(target), { [path.basename(target)]: "secret" });
          expect(
            yield* flipReason(f.res(path.relative(parent, target).split(path.sep).join("/"))),
          ).toBe("server_internal_path");
        }
      }).pipe(Effect.provide(makeFenceLayer(stateBase)));
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});
