// @effect-diagnostics nodeBuiltinImport:off -- Tests real filesystem capability probing, case sibling detection, and two-step renames.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as Predicate from "effect/Predicate";
import { describe, expect, it } from "vite-plus/test";

import {
  canonicalizeLocalMirrorPath,
  collectNfcCanonicalEntries,
  detectCaseCollisions,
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
import { isIgnoredLocalMirrorFileName } from "./localMirrorPath.ts";

describe("localMirrorFsTranslation", () => {
  describe("Unicode UTF-8 NFC canonicalization and collisions", () => {
    it("canonicalizes macOS NFD paths to UTF-8 NFC cleanly without duplicate entries", () => {
      const nfdPath = "docs/cafe\u0301/re\u0301sume\u0301.md";
      const nfcPath = "docs/caf\u00e9/r\u00e9sum\u00e9.md";

      expect(nfdPath).not.toBe(nfcPath);
      expect(canonicalizeLocalMirrorPath(nfdPath)).toBe(nfcPath);
      expect(canonicalizeLocalMirrorPath(nfcPath)).toBe(nfcPath);

      const collected = collectNfcCanonicalEntries([
        [nfdPath, { id: 1 }],
        ["src/app.ts", { id: 2 }],
      ]);

      expect(collected.collisions).toEqual([]);
      expect([...collected.entries.keys()]).toEqual([nfcPath, "src/app.ts"]);
      expect(collected.entries.get(nfcPath)).toEqual({ id: 1 });
    });

    it("flags explicit NFC collisions when distinct disk paths normalize to the same NFC key", () => {
      const nfcPath = "docs/caf\u00e9.md";
      const nfdPath = "docs/cafe\u0301.md";

      const collisions = detectNfcCollisions([nfcPath, nfdPath, "src/index.ts"]);

      expect(collisions).toEqual([
        {
          canonicalPath: nfcPath,
          collidingDiskPaths: [nfcPath, nfdPath],
        },
      ]);

      const collected = collectNfcCanonicalEntries([
        [nfcPath, "from-nfc"],
        [nfdPath, "from-nfd"],
      ]);

      expect(collected.collisions).toEqual([
        {
          canonicalPath: nfcPath,
          collidingDiskPaths: [nfcPath, nfdPath],
        },
      ]);
      expect(collected.entries.size).toBe(1);
      expect(collected.entries.get(nfcPath)).toBe("from-nfc");
    });
  });

  describe("Case collisions and two-step case-only renames", () => {
    it("detects case-folded file and directory collisions while preserving case-sensitive paths", () => {
      expect(isCaseOnlyRename("src/Foo.ts", "src/foo.ts")).toBe(true);
      expect(isCaseOnlyRename("Src/index.ts", "src/index.ts")).toBe(true);
      expect(isCaseOnlyRename("src/Foo.ts", "src/Foo.ts")).toBe(false);
      expect(isCaseOnlyRename("src/Foo.ts", "src/Bar.ts")).toBe(false);

      const collisions = detectCaseCollisions([
        "src/Foo.ts",
        "src/foo.ts",
        "Docs/guide.md",
        "docs/readme.md",
        "README.md",
      ]);

      expect(collisions).toEqual([
        {
          foldedPath: "docs",
          collidingPaths: ["Docs/guide.md", "docs/readme.md"],
        },
        {
          foldedPath: "src/foo.ts",
          collidingPaths: ["src/Foo.ts", "src/foo.ts"],
        },
      ]);

      expect(findCaseCollidingSibling("src/foo.ts", ["src/Foo.ts", "src/bar.ts"])).toBe(
        "src/Foo.ts",
      );
      expect(findCaseCollidingSibling("src/Foo.ts", ["src/Foo.ts"])).toBeNull();
      expect(findCaseCollidingSibling("Docs/new.md", ["docs/existing.md"])).toBe(
        "docs/existing.md",
      );
    });

    it("detects existing case-folded sibling on disk before writing", async () => {
      const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-case-disk-"));

      try {
        await NodeFSP.mkdir(NodePath.join(root, "src"), { recursive: true });
        await NodeFSP.writeFile(NodePath.join(root, "src", "Foo.ts"), "export const a = 1;\n");

        expect(await findDiskCaseCollidingSibling(root, "src/foo.ts")).toBe("src/Foo.ts");
        expect(await findDiskCaseCollidingSibling(root, "Src/other.ts")).toBe("src");
        expect(await findDiskCaseCollidingSibling(root, "src/Foo.ts")).toBeNull();
        expect(await findDiskCaseCollidingSibling(root, "src/bar.ts")).toBeNull();
      } finally {
        await NodeFSP.rm(root, { recursive: true, force: true });
      }
    });

    it("executes case-only renames via two-step .wino-case-<uuid> temp rename and rolls back on failure", async () => {
      const steps: Array<readonly [string, string]> = [];

      await renameCaseOnlyTwoStep("/repo/src/Foo.ts", "/repo/src/foo.ts", {
        renameFn: async (from, to) => {
          steps.push([from, to]);
        },
        createTempToken: () => "uuid-1234",
      });

      expect(steps).toEqual([
        ["/repo/src/Foo.ts", "/repo/src/.wino-case-uuid-1234"],
        ["/repo/src/.wino-case-uuid-1234", "/repo/src/foo.ts"],
      ]);

      // Rollback when step 2 fails
      const rollbackSteps: Array<readonly [string, string]> = [];
      let callCount = 0;

      await expect(
        renameCaseOnlyTwoStep("/repo/src/Foo.ts", "/repo/src/foo.ts", {
          renameFn: async (from, to) => {
            rollbackSteps.push([from, to]);
            callCount += 1;

            if (callCount === 2) {
              throw Object.assign(new Error("EPERM"), { code: "EPERM" });
            }
          },
          createTempToken: () => "uuid-fail",
        }),
      ).rejects.toThrow("EPERM");

      expect(rollbackSteps).toEqual([
        ["/repo/src/Foo.ts", "/repo/src/.wino-case-uuid-fail"],
        ["/repo/src/.wino-case-uuid-fail", "/repo/src/foo.ts"],
        ["/repo/src/.wino-case-uuid-fail", "/repo/src/Foo.ts"],
      ]);
    });
  });

  describe("Executable bit (+x) translation", () => {
    it("tracks only mode & 0o111 !== 0 and inherits +x from Ancestor O on filesystems without POSIX exec bits", () => {
      expect(hasExecutableBit(0o100644)).toBe(false);
      expect(hasExecutableBit(0o100755)).toBe(true);
      expect(hasExecutableBit(0o100700)).toBe(true);
      expect(hasExecutableBit(0o100641)).toBe(true);
      expect(hasExecutableBit(0o104644)).toBe(false); // setuid without +x does not count

      expect(modeForExecutableBit(true)).toBe(0o755);
      expect(modeForExecutableBit(false)).toBe(0o644);

      // On POSIX (supportsExecBit = true), disk mode wins over ancestor.
      expect(
        resolveLocalExecutableBit({
          mode: 0o100644,
          supportsExecBit: true,
          ancestorExecutable: true,
        }),
      ).toBe(false);
      expect(
        resolveLocalExecutableBit({
          mode: 0o100755,
          supportsExecBit: true,
          ancestorExecutable: false,
        }),
      ).toBe(true);

      // On Windows NTFS (supportsExecBit = false), inherit +x from Ancestor O so saves never strip +x on Linux.
      expect(
        resolveLocalExecutableBit({
          mode: 0o100666,
          supportsExecBit: false,
          ancestorExecutable: true,
        }),
      ).toBe(true);
      expect(
        resolveLocalExecutableBit({
          mode: 0o100666,
          supportsExecBit: false,
          ancestorExecutable: false,
        }),
      ).toBe(false);
    });
  });

  describe("Portable symlinks and device-ID capability probing", () => {
    it("allows only portable relative symlinks staying strictly inside the sync root", () => {
      expect(
        validatePortableSymlinkTarget({
          linkRelativePath: "src/link.ts",
          rawTarget: "../shared/base.ts",
        }),
      ).toEqual({
        ok: true,
        portableTarget: "../shared/base.ts",
        resolvedRelativePath: "shared/base.ts",
      });

      expect(
        validatePortableSymlinkTarget({
          linkRelativePath: "docs/cafe\u0301-link.md",
          rawTarget: "./cafe\u0301.md",
        }),
      ).toEqual({
        ok: true,
        portableTarget: "./caf\u00e9.md",
        resolvedRelativePath: "docs/caf\u00e9.md",
      });

      expect(
        validatePortableSymlinkTarget({
          linkRelativePath: "src/link.ts",
          rawTarget: "/etc/passwd",
        }),
      ).toEqual({ ok: false, reason: "absolute_target" });

      expect(
        validatePortableSymlinkTarget({
          linkRelativePath: "src/link.ts",
          rawTarget: "C:\\Windows\\System32\\cmd.exe",
        }),
      ).toEqual({ ok: false, reason: "absolute_target" });

      expect(
        validatePortableSymlinkTarget({
          linkRelativePath: "src/link.ts",
          rawTarget: "\\\\server\\share\\file.txt",
        }),
      ).toEqual({ ok: false, reason: "absolute_target" });

      expect(
        validatePortableSymlinkTarget({
          linkRelativePath: "src/link.ts",
          rawTarget: "../../outside.txt",
        }),
      ).toEqual({ ok: false, reason: "escapes_root" });

      expect(
        validatePortableSymlinkTarget({
          linkRelativePath: "src/link.ts",
          rawTarget: "..",
        }),
      ).toEqual({ ok: false, reason: "escapes_root" });

      expect(
        validatePortableSymlinkTarget({
          linkRelativePath: "src/link.ts",
          rawTarget: "../.git/hooks/pre-commit",
        }),
      ).toEqual({ ok: false, reason: "vcs_metadata" });

      expect(
        validatePortableSymlinkTarget({
          linkRelativePath: "src/link.ts",
          rawTarget: "",
        }),
      ).toEqual({ ok: false, reason: "invalid_target" });

      expect(isSymlinkUnsupportedError(Object.assign(new Error("EPERM"), { code: "EPERM" }))).toBe(
        true,
      );
      expect(
        isSymlinkUnsupportedError(Object.assign(new Error("ENOENT"), { code: "ENOENT" })),
      ).toBe(false);
    });

    it("probes root filesystem capabilities once per device ID, caches by dev, and cleans up probe files", async () => {
      const dir1 = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-probe-1-"));
      const dir2 = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-probe-2-"));
      const cache = new Map<number, LocalMirrorFsCapabilities>();
      let probeCalls = 0;

      try {
        const first = await probeFsCapabilities(dir1, {
          cache,
          onProbe: () => {
            probeCalls += 1;
          },
        });

        expect(probeCalls).toBe(1);
        expect(Number.isFinite(first.dev)).toBe(true);
        expect(first.supportsSymlinks).toBe(true);
        expect(first.supportsExecBit).toBe(true);
        expect(Predicate.isBoolean(first.caseSensitive)).toBe(true);
        expect(Predicate.isBoolean(first.supportsClone)).toBe(true);

        // Temp probe files must be cleaned up.
        expect(await NodeFSP.readdir(dir1)).toEqual([]);

        // Second directory on the same device ID must reuse cached entry without re-probing.
        const second = await probeFsCapabilities(dir2, {
          cache,
          onProbe: () => {
            probeCalls += 1;
          },
        });

        expect(second).toEqual(first);
        expect(probeCalls).toBe(1);
      } finally {
        await NodeFSP.rm(dir1, { recursive: true, force: true });
        await NodeFSP.rm(dir2, { recursive: true, force: true });
      }
    });

    it("detects unprivileged Windows NTFS capabilities (case-insensitive, no exec bit, no symlinks)", async () => {
      const cache = new Map<number, LocalMirrorFsCapabilities>();

      const caps = await probeFsCapabilities("C:\\Users\\dev\\AppData\\Local\\Winograd\\m\\repo", {
        cache,
        platform: "win32",
        fsOps: {
          statDev: async () => 42,
          writeFile: async () => undefined,
          lstatExists: async () => true, // uppercase probe hits lowercase probe -> case-insensitive
          chmod: async () => undefined,
          statMode: async () => 0o100666,
          symlink: async () => {
            throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
          },
          cloneForce: async () => {
            throw Object.assign(new Error("ENOTSUP"), { code: "ENOTSUP" });
          },
          unlink: async () => undefined,
        },
      });

      expect(caps).toEqual({
        dev: 42,
        caseSensitive: false,
        supportsSymlinks: false,
        supportsExecBit: false,
        supportsClone: false,
      });
    });
  });

  describe("Windows EACCES/EBUSY rename retries and watcher ignores", () => {
    it("retries incoming atomic rename on Windows EACCES/EBUSY with 20 -> 50 -> 100 -> 250 ms backoff", async () => {
      expect(WINDOWS_RENAME_RETRY_DELAYS_MS).toEqual([20, 50, 100, 250]);

      const sleeps: number[] = [];
      let attempts = 0;

      await renameWithRetry("stage.tmp", "target.ts", {
        platform: "win32",
        sleep: async (ms) => {
          sleeps.push(ms);
        },
        renameFn: async () => {
          attempts += 1;

          if (attempts === 1) throw Object.assign(new Error("busy"), { code: "EBUSY" });

          if (attempts === 2) throw Object.assign(new Error("locked"), { code: "EACCES" });

          if (attempts === 3) throw Object.assign(new Error("busy again"), { code: "EBUSY" });
        },
      });

      expect(attempts).toBe(4);
      expect(sleeps).toEqual([20, 50, 100]);

      // Exhausting all 4 retries rethrows the final lock error after exact 20 -> 50 -> 100 -> 250 ms schedule.
      const exhaustedSleeps: number[] = [];

      await expect(
        renameWithRetry("stage.tmp", "locked.ts", {
          platform: "win32",
          sleep: async (ms) => {
            exhaustedSleeps.push(ms);
          },
          renameFn: async () => {
            throw Object.assign(new Error("still locked"), { code: "EBUSY" });
          },
        }),
      ).rejects.toThrow("still locked");

      expect(exhaustedSleeps).toEqual([20, 50, 100, 250]);

      // Non-lock errors fail immediately without sleeping.
      const nonRetrySleeps: number[] = [];

      await expect(
        renameWithRetry("stage.tmp", "missing/file.ts", {
          platform: "win32",
          sleep: async (ms) => {
            nonRetrySleeps.push(ms);
          },
          renameFn: async () => {
            throw Object.assign(new Error("missing"), { code: "ENOENT" });
          },
        }),
      ).rejects.toThrow("missing");

      expect(nonRetrySleeps).toEqual([]);
    });

    it("ignores transient .wino-case- and .wino-probe- helper files in watcher filters", () => {
      expect(isIgnoredLocalMirrorFileName(".wino-case-1234")).toBe(true);
      expect(isIgnoredLocalMirrorFileName(".wino-probe-abcd-a")).toBe(true);
    });
  });
});
