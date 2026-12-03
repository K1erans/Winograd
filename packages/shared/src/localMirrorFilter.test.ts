import { describe, expect, it } from "vite-plus/test";
import * as F from "./localMirrorFilter.ts";

const w = (s: string) => s.split(" ");

describe("localMirrorFilter", () => {
  it("syncs dotfiles/notes, clamps bulk limit, excludes VCS/heavy/temp paths, and classifies pre-compressed extensions", () => {
    for (const p of w(
      ".env .env.local apps/web/.env.development notes.md .gitignore .yarn/releases/yarn-4.cjs src/index.ts",
    ))
      expect(F.isExcludedLocalMirrorPath(p), p).toBe(false);
    expect(F.LOCAL_MIRROR_DEFAULT_BULK_FILE_BYTES).toBe(10 * 1024 * 1024);
    expect(F.clampLocalMirrorBulkFileBytes(undefined)).toBe(10 * 1024 * 1024);
    expect(F.clampLocalMirrorBulkFileBytes(2 ** 40)).toBe(60 * 1024 * 1024);
    expect(F.clampLocalMirrorBulkFileBytes(512)).toBe(512);

    for (const p of w(
      ".git .git/config .GIT/HEAD packages/sub/.git/index GIT~1/config .git./HEAD .git:stream/config .hg/dirstate .svn/entries .DS_Store src/._bar.ts .Spotlight-V100/Store-V2 src/.#app.tsx src/#draft.md# README.md~ src/main.ts.swp src/App.tsx___jb_tmp___ src/.wino-stage-xyz",
    ))
      expect(F.isExcludedLocalMirrorPath(p), p).toBe(true);

    for (const d of w(
      "node_modules target .venv __pycache__ dist build .next .turbo .cache coverage .yarn/cache",
    )) {
      expect(F.isExcludedLocalMirrorDirectory(d), d).toBe(true);
      expect(F.isExcludedLocalMirrorPath(`packages/app/${d}/nested.js`), d).toBe(true);
    }

    for (const p of w(
      "assets/logo.png assets/photo.JPG fonts/inter.woff2 video/demo.mp4 archive/data.gz",
    ))
      expect(F.isPrecompressedLocalMirrorPath(p), p).toBe(true);

    for (const p of w("models/scene.glb src/app.ts assets/icon.svg"))
      expect(F.isPrecompressedLocalMirrorPath(p), p).toBe(false);
  });

  it("applies include/exclude globs without ever allowing VCS bypass, computes safety valve, and dedupes dir globs", () => {
    const wide = F.normalizeLocalMirrorFilterOverrides({
      includeGlobs: w("dist/public/** node_modules/my-local-pkg/*.d.ts .git/** **/*"),
      excludeGlobs: w("datasets/** vendor *.parquet dist/public/maps/**"),
    });

    expect(F.isExcludedLocalMirrorDirectory("datasets", wide)).toBe(true);
    expect(F.isExcludedLocalMirrorPath("vendor/sdk/index.js", wide)).toBe(true);
    expect(F.isExcludedLocalMirrorPath("data/table.parquet", wide)).toBe(true);

    for (const v of w(".git .git/hooks/pre-commit GIT~1/config .hg/dirstate .svn/entries")) {
      expect(F.isExcludedLocalMirrorPath(v, wide)).toBe(true);
      expect(F.isExcludedLocalMirrorDirectory(v, wide)).toBe(true);
    }

    const narrow = F.normalizeLocalMirrorFilterOverrides({
      includeGlobs: w("dist/public/** node_modules/my-local-pkg/*.d.ts"),
      excludeGlobs: ["dist/public/maps/**"],
    });

    const dirs = w("dist dist/public/maps node_modules/my-local-pkg node_modules/other-pkg");

    const paths = w(
      "dist/public/app.js dist/public/maps/app.js.map dist/server/internal.js node_modules/my-local-pkg/index.d.ts node_modules/my-local-pkg/index.js",
    );

    expect(dirs.map((d) => F.isExcludedLocalMirrorDirectory(d, narrow))).toEqual([
      false,
      true,
      false,
      true,
    ]);
    expect(paths.map((p) => F.isExcludedLocalMirrorPath(p, narrow))).toEqual([
      false,
      true,
      true,
      false,
      true,
    ]);

    const item = (relativePath: string, sizeBytes: number) => ({ relativePath, sizeBytes });

    const heavyB = F.computeLocalMirrorSafetyValve(
      [
        item("datasets/a.bin", 300),
        item("datasets/sub/b.bin", 400),
        item("vendor/c.bin", 200),
        item("README.md", 100),
      ],
      { maxFiles: 100, maxBytes: 800 },
    );

    const heavyC = F.computeLocalMirrorSafetyValve(
      [
        item(".repos/a/1.txt", 1),
        item(".repos/a/2.txt", 1),
        item(".repos/b/3.txt", 1),
        item("assets/big.png", 5000),
      ],
      { maxFiles: 3, maxBytes: 100_000 },
    );

    const first = F.addDirectoryExclusionGlob(
      { includeGlobs: ["dist/public/**"], excludeGlobs: [] },
      "datasets",
    );

    expect([F.LOCAL_MIRROR_SAFETY_VALVE_MAX_FILES, F.LOCAL_MIRROR_SAFETY_VALVE_MAX_BYTES]).toEqual([
      25_000,
      500 * 1024 ** 2,
    ]);
    expect(heavyB.exceeded).toBe(true);
    expect(heavyB.topDirectories[0]).toEqual({ path: "datasets", fileCount: 2, totalBytes: 700 });
    expect([heavyC.exceeded, heavyC.topDirectories[0]?.path]).toEqual([true, ".repos"]);
    expect(F.addDirectoryExclusionGlob(first, "datasets/").excludeGlobs).toEqual(["datasets/**"]);
    expect(F.addDirectoryExclusionGlob(first, "./assets/raw/").excludeGlobs).toEqual([
      "datasets/**",
      "assets/raw/**",
    ]);
  });
});
