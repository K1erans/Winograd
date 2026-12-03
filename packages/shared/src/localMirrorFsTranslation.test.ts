// @effect-diagnostics nodeBuiltinImport:off -- Tests filesystem translation, two-symlink escape prevention (M5), capability probing, and retry/rollback semantics (M7/L3).
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";
import {
  canonicalizeLocalMirrorPath,
  detectNfcCollisions,
  findCaseCollidingSibling,
  findDiskCaseCollidingSibling,
  hasExecutableBit,
  isCaseOnlyRename,
  isSymlinkUnsupportedError,
  modeForExecutableBit,
  probeFsCapabilities,
  renameCaseOnlyTwoStep,
  renameWithRetry,
  resolveLocalExecutableBit,
  validatePortableSymlinkTarget,
  WINDOWS_RENAME_RETRY_DELAYS_MS,
  type LocalMirrorFsCapabilities,
} from "./localMirrorFsTranslation.ts";

const err = (msg: string, code: string) => Object.assign(new Error(msg), { code });

describe("localMirrorFsTranslation", () => {
  it("canonicalizes NFC, detects case collisions, and surfaces two-step rename rollback errors (L3)", async () => {
    const [nfd, nfc] = ["docs/cafe\u0301.md", "docs/caf\u00e9.md"];
    expect(canonicalizeLocalMirrorPath(nfd)).toBe(nfc);
    expect(detectNfcCollisions([nfc, nfd, "src/index.ts"])).toEqual([
      { canonicalPath: nfc, collidingDiskPaths: [nfc, nfd] },
    ]);
    expect([
      isCaseOnlyRename("src/Foo.ts", "src/foo.ts"),
      isCaseOnlyRename("a", "a"),
      findCaseCollidingSibling("src/foo.ts", ["src/Foo.ts"]),
    ]).toEqual([true, false, "src/Foo.ts"]);

    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-case-"));

    try {
      await NodeFSP.mkdir(NodePath.join(root, "src"), { recursive: true });
      await NodeFSP.writeFile(NodePath.join(root, "src/Foo.ts"), "1");
      expect([
        await findDiskCaseCollidingSibling(root, "src/foo.ts"),
        await findDiskCaseCollidingSibling(root, "Src/other.ts"),
        await findDiskCaseCollidingSibling(root, "src/Foo.ts"),
      ]).toEqual(["src/Foo.ts", "src", null]);
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }

    const steps: string[][] = [];
    await renameCaseOnlyTwoStep("/r/Foo.ts", "/r/foo.ts", {
      renameFn: async (f, t) => void steps.push([f, t]),
      createTempToken: () => "u1",
    });
    expect(steps).toEqual([
      ["/r/Foo.ts", "/r/.wino-case-u1"],
      ["/r/.wino-case-u1", "/r/foo.ts"],
    ]);

    let n = 0;

    const failFn = async () => {
      if (++n >= 2) throw err(`fail-${n}`, "ENOENT");
    };

    await expect(
      renameCaseOnlyTwoStep("/r/Foo.ts", "/r/foo.ts", {
        renameFn: failFn,
        createTempToken: () => "u2",
      }),
    ).rejects.toThrow(/fail-2.*rollback.*\.wino-case-u2.*fail-3/);
  });

  it("handles exec bits, portable symlinks, and blocks two-symlink escape chains (M5)", () => {
    expect([
      hasExecutableBit(0o100755),
      hasExecutableBit(0o104644),
      modeForExecutableBit(true),
      modeForExecutableBit(false),
      resolveLocalExecutableBit({ mode: 0o666, supportsExecBit: false, ancestorExecutable: true }),
      isSymlinkUnsupportedError(err("p", "EPERM")),
      isSymlinkUnsupportedError(err("n", "ENOENT")),
    ]).toEqual([true, false, 0o755, 0o644, true, true, false]);
    expect(
      validatePortableSymlinkTarget({ linkRelativePath: "src/l.ts", rawTarget: "../shared/b.ts" }),
    ).toEqual({ ok: true, portableTarget: "../shared/b.ts", resolvedRelativePath: "shared/b.ts" });

    for (const [linkRelativePath, rawTarget, reason] of [
      ["src/l.ts", "/etc/passwd", "absolute_target"],
      ["src/l.ts", "C:\\Windows\\cmd.exe", "absolute_target"],
      ["src/l.ts", "\\\\srv\\share\\f", "absolute_target"],
      ["src/l.ts", "../../outside.txt", "escapes_root"],
      ["src/l.ts", "..", "escapes_root"],
      ["src/l.ts", "../.git/hooks/pre-commit", "vcs_metadata"],
      ["src/l.ts", "", "invalid_target"],
      ["a/b/c/X", "L/../../../w", "escapes_root"],
      ["a/b/c/X", "dir/../secret", "escapes_root"],
      ["a/b/c/X", "../dir/../w", "escapes_root"],
    ] as const) {
      expect(validatePortableSymlinkTarget({ linkRelativePath, rawTarget }), rawTarget).toEqual({
        ok: false,
        reason,
      });
    }
  });

  it("probes capabilities once per dev ID and retries Windows EACCES/EBUSY/EPERM including empty delaysMs (M7)", async () => {
    const [d1, d2] = await Promise.all([
      NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-p1-")),
      NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-p2-")),
    ]);

    const cache = new Map<number, LocalMirrorFsCapabilities>();
    let probes = 0;

    try {
      const first = await probeFsCapabilities(d1, { cache, onProbe: () => void (probes += 1) });
      expect(await NodeFSP.readdir(d1)).toEqual([]);
      expect(await probeFsCapabilities(d2, { cache, onProbe: () => void (probes += 1) })).toEqual(
        first,
      );
      expect(probes).toBe(1);
      expect(
        (await probeFsCapabilities(d1, { cache: new Map(), platform: "win32" })).supportsExecBit,
      ).toBe(false);
    } finally {
      await Promise.all([d1, d2].map((d) => NodeFSP.rm(d, { recursive: true, force: true })));
    }

    expect(WINDOWS_RENAME_RETRY_DELAYS_MS).toEqual([20, 50, 100, 250]);
    const sleeps: number[] = [];
    let attempts = 0;
    await renameWithRetry("s", "t", {
      platform: "win32",
      sleep: async (ms) => void sleeps.push(ms),
      renameFn: async () => {
        if (++attempts <= 3) throw err("lock", ["EBUSY", "EACCES", "EPERM"][attempts - 1]!);
      },
    });
    expect([attempts, sleeps]).toEqual([4, [20, 50, 100]]);
    await expect(
      renameWithRetry("s", "t", {
        platform: "win32",
        delaysMs: [],
        renameFn: async () => Promise.reject(err("perm", "EPERM")),
      }),
    ).rejects.toThrow("perm");
  });
});
