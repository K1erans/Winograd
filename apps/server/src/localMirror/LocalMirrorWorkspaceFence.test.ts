// @effect-diagnostics nodeBuiltinImport:off - Creates real symlinks and FIFOs for OS-level fencing tests.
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

const UNKNOWN_WORKSPACE_MARKER = "t3code-unknown-mirror-root-";

const makeTempDir = (prefix = "t3code-mirror-fence-") =>
  Effect.flatMap(FileSystem.FileSystem, (fs) => fs.makeTempDirectoryScoped({ prefix }));

const writeFile = Effect.fn("writeFile")(function* (
  root: string,
  relativePath: string,
  contents = "ok\n",
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const fullPath = path.join(root, relativePath);
  yield* fs.makeDirectory(path.dirname(fullPath), { recursive: true }).pipe(Effect.orDie);
  yield* fs.writeFileString(fullPath, contents).pipe(Effect.orDie);

  return fullPath;
});

const layerKnownWorkspacesTest = Layer.mock(KnownWorkspaces.KnownWorkspaces)({
  assertContains: (cwd) =>
    cwd.includes(UNKNOWN_WORKSPACE_MARKER)
      ? Effect.fail(new KnownWorkspaces.UnknownWorkspaceError({ cwd }))
      : Effect.void,
});

const makeTestLayer = (configBaseDir?: string) => {
  const configLayer = ServerConfig.ServerConfig.layerTest(
    process.cwd(),
    configBaseDir ?? { prefix: "t3-mirror-fence-cfg-" },
  );

  const fenceLayer = LocalMirrorWorkspaceFence.layer.pipe(
    Layer.provide(layerKnownWorkspacesTest),
    Layer.provide(ServerInternalPaths.layer),
  );

  return Layer.empty.pipe(
    Layer.provideMerge(fenceLayer),
    Layer.provideMerge(ServerInternalPaths.layer),
    Layer.provideMerge(configLayer),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
};

it.layer(makeTestLayer(), { excludeTestServices: true })("LocalMirrorWorkspaceFence", (it) => {
  describe("workspace root authorization", () => {
    it.effect("authorizes registered workspace directories and rejects unknown roots", () =>
      Effect.gen(function* () {
        const fence = yield* LocalMirrorWorkspaceFence.LocalMirrorWorkspaceFence;
        const knownRoot = yield* makeTempDir("t3code-known-mirror-");
        const unknownRoot = yield* makeTempDir(UNKNOWN_WORKSPACE_MARKER);

        const authorized = yield* fence.authorizeWorkspaceRoot(knownRoot);
        expect(authorized.realWorkspaceRoot).toBe(
          yield* Effect.promise(() => NodeFSP.realpath(knownRoot)),
        );

        const denied = yield* Effect.flip(fence.authorizeWorkspaceRoot(unknownRoot));
        expect(denied._tag).toBe("LocalMirrorWorkspaceUnauthorizedError");
      }),
    );

    it.effect("rejects workspace roots pointing into .git or ServerInternalPaths", () =>
      Effect.gen(function* () {
        const fence = yield* LocalMirrorWorkspaceFence.LocalMirrorWorkspaceFence;
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const repoRoot = yield* makeTempDir("t3code-git-root-");
        const dotGitDir = path.join(repoRoot, ".git");
        yield* fs.makeDirectory(dotGitDir, { recursive: true });
        yield* fs.makeDirectory(config.secretsDir, { recursive: true });

        const dotGitDenied = yield* Effect.flip(fence.authorizeWorkspaceRoot(dotGitDir));
        expect(dotGitDenied._tag).toBe("LocalMirrorWorkspaceUnauthorizedError");

        const secretsDenied = yield* Effect.flip(fence.authorizeWorkspaceRoot(config.secretsDir));
        expect(secretsDenied._tag).toBe("LocalMirrorWorkspaceUnauthorizedError");
      }),
    );
  });

  describe("legitimate workspace files and dotfiles", () => {
    it.effect(
      "permits regular source files, dotfiles, and git-like non-metadata filenames on read and write",
      () =>
        Effect.gen(function* () {
          const fence = yield* LocalMirrorWorkspaceFence.LocalMirrorWorkspaceFence;
          const path = yield* Path.Path;
          const root = yield* makeTempDir();

          const allowedPaths = [
            "src/index.ts",
            ".env",
            ".env.local",
            ".gitignore",
            ".gitattributes",
            ".github/workflows/ci.yml",
            "git-helper.ts",
            "docs/my.git.notes.md",
            "packages/hg-utils/index.ts",
            "packages/svn-client/index.ts",
          ];

          for (const rel of allowedPaths) {
            yield* writeFile(root, rel, `content:${rel}`);

            const resolved = yield* fence.resolvePath({
              workspaceRoot: root,
              relativePath: rel,
              mode: "read",
            });

            expect(resolved.relativePath).toBe(rel);
            expect(resolved.isSymlink).toBe(false);

            const content = yield* Effect.scoped(
              Effect.gen(function* () {
                const opened = yield* fence.openFile({
                  workspaceRoot: root,
                  relativePath: rel,
                  mode: "read",
                });

                const buf = Buffer.alloc(opened.stat.size);
                yield* Effect.promise(() => opened.handle.read(buf, 0, buf.length, 0));

                return buf.toString("utf8");
              }),
            );

            expect(content).toBe(`content:${rel}`);
          }

          // New file write inside a non-existent nested subdirectory resolves cleanly
          const newTarget = yield* fence.resolvePath({
            workspaceRoot: root,
            relativePath: "nested/new-dir/hello.txt",
            mode: "write",
          });

          expect(newTarget.relativePath).toBe("nested/new-dir/hello.txt");
          expect(newTarget.isSymlink).toBe(false);

          // openFile in write mode writes a regular file inside the workspace
          yield* Effect.scoped(
            Effect.gen(function* () {
              const opened = yield* fence.openFile({
                workspaceRoot: root,
                relativePath: "written.txt",
                mode: "write",
              });

              yield* Effect.promise(() => opened.handle.writeFile("hello-mirror\n", "utf8"));
            }),
          );
          expect(
            yield* FileSystem.FileSystem.pipe(
              Effect.flatMap((fs) => fs.readFileString(path.join(root, "written.txt"))),
            ),
          ).toBe("hello-mirror\n");
        }),
    );
  });

  describe("lexical traversal and malformed path fuzzing", () => {
    const adversarialTraversalPaths = [
      "..",
      "../secret.txt",
      "../../etc/passwd",
      "src/../../etc/passwd",
      "src/../../../outside",
      "a/b/c/../../../../outside",
      "..\\secret.txt",
      "src\\..\\..\\etc\\passwd",
      "src/..\\secret.txt",
      "/etc/passwd",
      "//etc/passwd",
      "\\Windows\\System32\\config\\SAM",
      "\\\\attacker.test\\share\\file.txt",
      "//attacker.test/share/file.txt",
      "C:\\Users\\victim\\secret.txt",
      "C:/Users/victim/secret.txt",
      "c:relative-drive.txt",
      "\\\\?\\C:\\secret.txt",
      "\\\\.\\pipe\\docker_engine",
      "src/file\u0000.txt",
      "",
      ".",
      "./src/index.ts",
      "src/./index.ts",
      "src//index.ts",
      "src/index.ts/",
      "src\\index.ts",
    ];

    it.effect("rejects every traversal, absolute, drive, UNC, NUL, and malformed path", () =>
      Effect.gen(function* () {
        const fence = yield* LocalMirrorWorkspaceFence.LocalMirrorWorkspaceFence;
        const root = yield* makeTempDir();

        for (const candidate of adversarialTraversalPaths) {
          for (const mode of ["read", "write", "stat"] as const) {
            const error = yield* Effect.flip(
              fence.resolvePath({ workspaceRoot: root, relativePath: candidate, mode }),
            );

            expect(error._tag, `expected block for ${JSON.stringify(candidate)} (${mode})`).toBe(
              "LocalMirrorPathBlockedError",
            );
          }
        }
      }),
    );
  });

  describe("VCS metadata hard-blocks (.git, GIT~1, ADS, trailing-dot/space, .hg, .svn, bare repos)", () => {
    const vcsBypassVariants = [
      ".git",
      ".GIT",
      ".Git",
      ".git/config",
      ".git/HEAD",
      ".git/hooks/pre-commit",
      ".git/hooks/post-checkout",
      ".GIT/HOOKS/pre-push",
      "nested/.git/config",
      "packages/sub/.git/hooks/pre-commit",
      ".git.",
      ".git..",
      ".git...",
      ".git ",
      ".git  ",
      ".git . ",
      ".git./config",
      ".git /hooks/pre-commit",
      ".git:stream",
      ".git::$DATA",
      ".git:$INDEX_ALLOCATION",
      ".git:$INDEX_ALLOCATION/config",
      ".git.:$INDEX_ALLOCATION",
      ".git :stream/hooks/pre-commit",
      "GIT~1",
      "git~1",
      "Git~1",
      "GIT~2",
      "GIT~12",
      "GIT~1/config",
      "GIT~1/hooks/pre-commit",
      "nested/git~1/config",
      "GIT~1.",
      "GIT~1 ",
      "GIT~1:stream",
      "GIT~1::$DATA/hooks/pre-commit",
      ".hg",
      ".HG/hgrc",
      ".hg./hgrc",
      ".hg:stream",
      ".svn",
      ".SVN/wc.db",
      ".svn /entries",
      ".svn:stream/wc.db",
    ];

    it.effect("blocks every .git / GIT~1 / ADS / trailing-dot / .hg / .svn alias", () =>
      Effect.gen(function* () {
        const fence = yield* LocalMirrorWorkspaceFence.LocalMirrorWorkspaceFence;
        const root = yield* makeTempDir();

        for (const variant of vcsBypassVariants) {
          expect(
            variant.split("/").some(LocalMirrorWorkspaceFence.isBlockedVcsSegment),
            `isBlockedVcsSegment should match ${JSON.stringify(variant)}`,
          ).toBe(true);

          for (const mode of ["read", "write", "stat"] as const) {
            const error = yield* Effect.flip(
              fence.resolvePath({ workspaceRoot: root, relativePath: variant, mode }),
            );

            expect(error._tag, `expected block for ${JSON.stringify(variant)} (${mode})`).toBe(
              "LocalMirrorPathBlockedError",
            );

            if (Predicate.isTagged(error, "LocalMirrorPathBlockedError")) {
              expect(error.reason).toBe("vcs_metadata");
            }
          }
        }
      }),
    );

    it.effect(
      "blocks renamed bare Git repositories while still permitting linked worktrees with a .git pointer file",
      () =>
        Effect.gen(function* () {
          const fence = yield* LocalMirrorWorkspaceFence.LocalMirrorWorkspaceFence;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* makeTempDir();

          // Renamed bare repo inside workspace: has HEAD + objects/ + refs/
          const bareDir = path.join(root, "renamed-bare-repo");
          yield* fs.makeDirectory(path.join(bareDir, "objects"), { recursive: true });
          yield* fs.makeDirectory(path.join(bareDir, "refs"), { recursive: true });
          yield* writeFile(root, "renamed-bare-repo/HEAD", "ref: refs/heads/main\n");
          yield* writeFile(root, "renamed-bare-repo/hooks/pre-commit", "#!/bin/sh\n");

          const bareRead = yield* Effect.flip(
            fence.resolvePath({
              workspaceRoot: root,
              relativePath: "renamed-bare-repo/hooks/pre-commit",
              mode: "read",
            }),
          );

          expect(bareRead._tag).toBe("LocalMirrorPathBlockedError");

          if (Predicate.isTagged(bareRead, "LocalMirrorPathBlockedError")) {
            expect(bareRead.reason).toBe("vcs_metadata");
          }

          // Linked worktree with a `.git` pointer file inside a bare repo: normal files allowed, `.git` blocked
          const worktreeRoot = path.join(bareDir, "worktree-a");
          yield* writeFile(worktreeRoot, ".git", "gitdir: ../worktrees/a\n");
          yield* writeFile(worktreeRoot, "src/app.ts", "export const x = 1;\n");

          const wtFile = yield* fence.resolvePath({
            workspaceRoot: worktreeRoot,
            relativePath: "src/app.ts",
            mode: "read",
          });

          expect(wtFile.relativePath).toBe("src/app.ts");

          const wtDotGit = yield* Effect.flip(
            fence.resolvePath({
              workspaceRoot: worktreeRoot,
              relativePath: ".git",
              mode: "read",
            }),
          );

          expect(wtDotGit._tag).toBe("LocalMirrorPathBlockedError");

          if (Predicate.isTagged(wtDotGit, "LocalMirrorPathBlockedError")) {
            expect(wtDotGit.reason).toBe("vcs_metadata");
          }
        }),
    );
  });

  describe("symlink escapes, O_NOFOLLOW, and ServerInternalPaths", () => {
    it.effect.skipIf(!symlinksSupported)(
      "blocks escaping file/directory/chained/dangling/absolute symlinks and .git/ServerInternalPaths symlink targets",
      () =>
        Effect.gen(function* () {
          const fence = yield* LocalMirrorWorkspaceFence.LocalMirrorWorkspaceFence;
          const config = yield* ServerConfig.ServerConfig;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;

          const root = yield* makeTempDir("t3code-symlink-root-");
          const outside = yield* makeTempDir("t3code-outside-");
          const outsideSecret = yield* writeFile(outside, "secret.txt", "top-secret");

          yield* writeFile(root, "inside.txt", "safe");
          yield* writeFile(root, ".git/hooks/pre-commit", "#!/bin/sh\n");

          // Server internal secret file
          yield* fs.makeDirectory(config.secretsDir, { recursive: true });
          const serverSecretFile = path.join(config.secretsDir, "signing-key");
          yield* fs.writeFileString(serverSecretFile, "secret-key");

          // 1. Direct file symlink pointing outside workspace
          yield* Effect.promise(() =>
            NodeFSP.symlink(path.relative(root, outsideSecret), path.join(root, "escape-file.txt")),
          );

          const fileEscape = yield* Effect.flip(
            fence.resolvePath({
              workspaceRoot: root,
              relativePath: "escape-file.txt",
              mode: "read",
            }),
          );

          expect(fileEscape._tag).toBe("LocalMirrorPathBlockedError");

          // 1b. Prefix-collision sibling directory (`<root>-evil/secret.txt`) must be rejected
          const evilSiblingDir = `${root}-evil`;
          yield* fs.makeDirectory(evilSiblingDir, { recursive: true });
          yield* Effect.addFinalizer(() =>
            fs.remove(evilSiblingDir, { recursive: true }).pipe(Effect.ignore),
          );
          const evilSiblingFile = yield* writeFile(evilSiblingDir, "sibling-secret.txt", "nope");
          yield* Effect.promise(() =>
            NodeFSP.symlink(
              path.relative(root, evilSiblingFile),
              path.join(root, "prefix-collision.txt"),
            ),
          );

          const prefixCollision = yield* Effect.flip(
            fence.resolvePath({
              workspaceRoot: root,
              relativePath: "prefix-collision.txt",
              mode: "read",
            }),
          );

          expect(prefixCollision._tag).toBe("LocalMirrorPathBlockedError");

          if (Predicate.isTagged(prefixCollision, "LocalMirrorPathBlockedError")) {
            expect(prefixCollision.reason).toBe("symlink_escape");
          }

          // 2. Directory symlink pointing outside workspace (blocks both read and creating new files!)
          yield* Effect.promise(() =>
            NodeFSP.symlink(path.relative(root, outside), path.join(root, "escape-dir")),
          );

          const dirEscapeRead = yield* Effect.flip(
            fence.resolvePath({
              workspaceRoot: root,
              relativePath: "escape-dir/secret.txt",
              mode: "read",
            }),
          );

          expect(dirEscapeRead._tag).toBe("LocalMirrorPathBlockedError");

          const dirEscapeCreate = yield* Effect.flip(
            fence.resolvePath({
              workspaceRoot: root,
              relativePath: "escape-dir/brand-new-pwn.txt",
              mode: "write",
            }),
          );

          expect(dirEscapeCreate._tag).toBe("LocalMirrorPathBlockedError");

          // 3. Chained symlinks escaping outside workspace
          yield* Effect.promise(() => NodeFSP.symlink("hop2.txt", path.join(root, "hop1.txt")));
          yield* Effect.promise(() =>
            NodeFSP.symlink(path.relative(root, outsideSecret), path.join(root, "hop2.txt")),
          );

          const chainedEscape = yield* Effect.flip(
            fence.resolvePath({ workspaceRoot: root, relativePath: "hop1.txt", mode: "read" }),
          );

          expect(chainedEscape._tag).toBe("LocalMirrorPathBlockedError");

          // 4. Dangling symlink pointing outside workspace (cannot write/create through it)
          yield* Effect.promise(() =>
            NodeFSP.symlink(
              path.relative(root, path.join(outside, "does-not-exist-yet.txt")),
              path.join(root, "dangling.txt"),
            ),
          );

          const danglingWrite = yield* Effect.flip(
            fence.resolvePath({ workspaceRoot: root, relativePath: "dangling.txt", mode: "write" }),
          );

          expect(danglingWrite._tag).toBe("LocalMirrorPathBlockedError");

          if (Predicate.isTagged(danglingWrite, "LocalMirrorPathBlockedError")) {
            expect(danglingWrite.reason).toBe("dangling_symlink");
          }

          // 5. Absolute symlink even when pointing inside the workspace (non-portable -> rejected)
          const realInside = yield* Effect.promise(() =>
            NodeFSP.realpath(path.join(root, "inside.txt")),
          );

          yield* Effect.promise(() =>
            NodeFSP.symlink(realInside, path.join(root, "abs-inside.txt")),
          );

          const absLink = yield* Effect.flip(
            fence.resolvePath({
              workspaceRoot: root,
              relativePath: "abs-inside.txt",
              mode: "stat",
            }),
          );

          expect(absLink._tag).toBe("LocalMirrorPathBlockedError");

          if (Predicate.isTagged(absLink, "LocalMirrorPathBlockedError")) {
            expect(absLink.reason).toBe("symlink_escape");
          }

          // 6. Symlink inside workspace pointing into `.git/hooks/pre-commit`
          yield* Effect.promise(() =>
            NodeFSP.symlink(".git/hooks/pre-commit", path.join(root, "innocent-hook-link")),
          );

          const gitLink = yield* Effect.flip(
            fence.resolvePath({
              workspaceRoot: root,
              relativePath: "innocent-hook-link",
              mode: "read",
            }),
          );

          expect(gitLink._tag).toBe("LocalMirrorPathBlockedError");

          if (Predicate.isTagged(gitLink, "LocalMirrorPathBlockedError")) {
            expect(gitLink.reason).toBe("vcs_metadata");
          }

          // 7. Symlink pointing to ServerInternalPaths (`secretsDir`)
          yield* Effect.promise(() =>
            NodeFSP.symlink(path.relative(root, serverSecretFile), path.join(root, "secret-link")),
          );

          const secretLink = yield* Effect.flip(
            fence.resolvePath({ workspaceRoot: root, relativePath: "secret-link", mode: "read" }),
          );

          expect(secretLink._tag).toBe("LocalMirrorPathBlockedError");

          // 8. Portable relative symlink strictly inside root: `stat` succeeds with symlink metadata,
          //    while `write` and `openFile` (O_NOFOLLOW) refuse to follow/overwrite symlinks!
          yield* Effect.promise(() =>
            NodeFSP.symlink("inside.txt", path.join(root, "portable-link.txt")),
          );

          const portableStat = yield* fence.resolvePath({
            workspaceRoot: root,
            relativePath: "portable-link.txt",
            mode: "stat",
          });

          expect(portableStat.isSymlink).toBe(true);
          expect(portableStat.symlinkTarget).toBe("inside.txt");

          const portableWrite = yield* Effect.flip(
            fence.resolvePath({
              workspaceRoot: root,
              relativePath: "portable-link.txt",
              mode: "write",
            }),
          );

          expect(portableWrite._tag).toBe("LocalMirrorPathBlockedError");

          if (Predicate.isTagged(portableWrite, "LocalMirrorPathBlockedError")) {
            expect(portableWrite.reason).toBe("symlink_not_allowed");
          }

          const portableOpen = yield* Effect.flip(
            Effect.scoped(
              fence.openFile({
                workspaceRoot: root,
                relativePath: "portable-link.txt",
                mode: "read",
              }),
            ),
          );

          expect(portableOpen._tag).toBe("LocalMirrorPathBlockedError");

          if (Predicate.isTagged(portableOpen, "LocalMirrorPathBlockedError")) {
            expect(portableOpen.reason).toBe("symlink_not_allowed");
          }
        }),
    );

    it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
      "rejects FIFOs without hanging via O_NONBLOCK and rejects directories on openFile",
      () =>
        Effect.gen(function* () {
          const fence = yield* LocalMirrorWorkspaceFence.LocalMirrorWorkspaceFence;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* makeTempDir("t3code-fifo-");
          const fifoPath = path.join(root, "pipe.fifo");
          NodeChildProcess.execFileSync("mkfifo", [fifoPath]);
          yield* fs.makeDirectory(path.join(root, "subdir"));

          const fifoError = yield* Effect.flip(
            Effect.scoped(
              fence.openFile({ workspaceRoot: root, relativePath: "pipe.fifo", mode: "read" }),
            ),
          );

          expect(fifoError._tag).toBe("LocalMirrorPathBlockedError");

          if (Predicate.isTagged(fifoError, "LocalMirrorPathBlockedError")) {
            expect(fifoError.reason).toBe("not_regular_file");
          }

          const dirError = yield* Effect.flip(
            Effect.scoped(
              fence.openFile({ workspaceRoot: root, relativePath: "subdir", mode: "read" }),
            ),
          );

          expect(dirError._tag).toBe("LocalMirrorPathBlockedError");

          if (Predicate.isTagged(dirError, "LocalMirrorPathBlockedError")) {
            expect(dirError.reason).toBe("not_regular_file");
          }
        }),
    );
  });
});

describe("LocalMirrorWorkspaceFence ServerInternalPaths containment", () => {
  it.effect(
    "blocks ServerInternalPaths (secretsDir and *.sqlite*) even when located inside an authorized workspace root",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const parentWorkspace = yield* makeTempDir("t3code-nested-state-");
        const stateBaseDir = path.join(parentWorkspace, ".t3-state");
        yield* fs.makeDirectory(stateBaseDir, { recursive: true });

        yield* Effect.gen(function* () {
          const fence = yield* LocalMirrorWorkspaceFence.LocalMirrorWorkspaceFence;
          const config = yield* ServerConfig.ServerConfig;
          yield* fs.makeDirectory(config.secretsDir, { recursive: true });
          const secretFile = path.join(config.secretsDir, "token.key");
          const sqliteFile = path.join(config.stateDir, "statev2.sqlite");
          const sqliteWal = path.join(config.stateDir, "statev2.sqlite-wal");
          yield* fs.writeFileString(secretFile, "secret");
          yield* fs.writeFileString(sqliteFile, "sqlite");
          yield* fs.writeFileString(sqliteWal, "wal");

          for (const target of [secretFile, sqliteFile, sqliteWal]) {
            const rel = path.relative(parentWorkspace, target).split(path.sep).join("/");

            const error = yield* Effect.flip(
              fence.resolvePath({
                workspaceRoot: parentWorkspace,
                relativePath: rel,
                mode: "read",
              }),
            );

            expect(error._tag, `expected ServerInternalPaths block for ${rel}`).toBe(
              "LocalMirrorPathBlockedError",
            );

            if (Predicate.isTagged(error, "LocalMirrorPathBlockedError")) {
              expect(error.reason).toBe("server_internal_path");
            }
          }
        }).pipe(Effect.provide(makeTestLayer(stateBaseDir)));
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});
