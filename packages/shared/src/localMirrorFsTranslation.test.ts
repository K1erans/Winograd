// oxlint-disable effecttsgo/node-builtin-import -- Tests filesystem translation, two-symlink escape prevention (M5), capability probing, and retry/rollback semantics (M7/L3).
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";
import * as F from "./localMirrorFsTranslation.ts";

const err = (msg: string, code: string) => Object.assign(new Error(msg), { code });

describe("localMirrorFsTranslation", () => {
  it("canonicalizes NFC, detects case collisions, and surfaces two-step rename rollback errors (L3)", async () => {
    const [nfd, nfc] = ["docs/cafe\u0301.md", "docs/caf\u00e9.md"];
    expect(F.canonicalizeLocalMirrorPath(nfd)).toBe(nfc);
    expect(F.detectNfcCollisions([nfc, nfd, "src/index.ts"])).toEqual([
      { canonicalPath: nfc, collidingDiskPaths: [nfc, nfd] },
    ]);
    expect(F.isCaseOnlyRename("src/Foo.ts", "src/foo.ts")).toBe(true);
    expect(F.isCaseOnlyRename("a", "a")).toBe(false);
    expect(F.findCaseCollidingSibling("src/foo.ts", ["src/Foo.ts"])).toBe("src/Foo.ts");

    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-case-"));

    try {
      await NodeFSP.mkdir(NodePath.join(root, "src"), { recursive: true });
      await NodeFSP.writeFile(NodePath.join(root, "src/Foo.ts"), "1");
      expect(await F.findDiskCaseCollidingSibling(root, "src/foo.ts")).toBe("src/Foo.ts");
      expect(await F.findDiskCaseCollidingSibling(root, "Src/other.ts")).toBe("src");
      expect(await F.findDiskCaseCollidingSibling(root, "src/Foo.ts")).toBeNull();
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }

    const steps: string[][] = [];
    await F.renameCaseOnlyTwoStep("/r/Foo.ts", "/r/foo.ts", {
      renameFn: async (f, t) => void steps.push([f, t]),
      createTempToken: () => "u1",
    });
    expect(steps).toEqual([
      ["/r/Foo.ts", "/r/.wino-case-u1"],
      ["/r/.wino-case-u1", "/r/foo.ts"],
    ]);

    let n = 0;
    await expect(
      F.renameCaseOnlyTwoStep("/r/Foo.ts", "/r/foo.ts", {
        renameFn: async () => {
          if (++n >= 2) throw err(`fail-${n}`, "ENOENT");
        },
        createTempToken: () => "u2",
      }),
    ).rejects.toThrow(/fail-2.*rollback.*\.wino-case-u2.*fail-3/);
  });

  it("handles exec bits, portable symlinks, and blocks two-symlink escape chains (M5)", () => {
    expect([F.hasExecutableBit(0o100755), F.hasExecutableBit(0o104644)]).toEqual([true, false]);
    expect([F.modeForExecutableBit(true), F.modeForExecutableBit(false)]).toEqual([0o755, 0o644]);
    expect(
      F.resolveLocalExecutableBit({
        mode: 0o666,
        supportsExecBit: false,
        ancestorExecutable: true,
      }),
    ).toBe(true);
    expect([
      F.isSymlinkUnsupportedError(err("p", "EPERM")),
      F.isSymlinkUnsupportedError(err("n", "ENOENT")),
    ]).toEqual([true, false]);
    expect(
      F.validatePortableSymlinkTarget({
        linkRelativePath: "src/l.ts",
        rawTarget: "../shared/b.ts",
      }),
    ).toEqual({
      ok: true,
      portableTarget: "../shared/b.ts",
      resolvedRelativePath: "shared/b.ts",
    });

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
    ] as const)
      expect(F.validatePortableSymlinkTarget({ linkRelativePath, rawTarget }), rawTarget).toEqual({
        ok: false,
        reason,
      });
  });

  it("probes capabilities once per dev ID and retries Windows EACCES/EBUSY/EPERM including empty delaysMs (M7)", async () => {
    const [d1, d2] = await Promise.all(
      ["wino-p1-", "wino-p2-"].map((p) => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), p))),
    );

    const cache = new Map<number, F.LocalMirrorFsCapabilities>();
    let probes = 0;

    try {
      const first = await F.probeFsCapabilities(d1!, { cache, onProbe: () => void (probes += 1) });
      expect(await NodeFSP.readdir(d1!)).toEqual([]);
      expect(
        await F.probeFsCapabilities(d2!, { cache, onProbe: () => void (probes += 1) }),
      ).toEqual(first);
      expect(probes).toBe(1);
      expect(
        (await F.probeFsCapabilities(d1!, { cache: new Map(), platform: "win32" })).supportsExecBit,
      ).toBe(false);
    } finally {
      await Promise.all([d1!, d2!].map((d) => NodeFSP.rm(d, { recursive: true, force: true })));
    }

    const sleeps: number[] = [];
    let attempts = 0;
    await F.renameWithRetry("s", "t", {
      platform: "win32",
      sleep: async (ms) => void sleeps.push(ms),
      renameFn: async () => {
        if (++attempts <= 3) throw err("lock", ["EBUSY", "EACCES", "EPERM"][attempts - 1]!);
      },
    });
    expect(F.WINDOWS_RENAME_RETRY_DELAYS_MS).toEqual([20, 50, 100, 250]);
    expect([attempts, sleeps]).toEqual([4, [20, 50, 100]]);
    await expect(
      F.renameWithRetry("s", "t", {
        platform: "win32",
        delaysMs: [],
        renameFn: async () => Promise.reject(err("perm", "EPERM")),
      }),
    ).rejects.toThrow("perm");
  });
});
