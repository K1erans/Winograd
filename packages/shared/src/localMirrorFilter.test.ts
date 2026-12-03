import { describe, expect, it } from "vite-plus/test";

import {
  addDirectoryExclusionGlob,
  clampLocalMirrorBulkFileBytes,
  computeLocalMirrorSafetyValve,
  isExcludedLocalMirrorDirectory,
  isExcludedLocalMirrorPath,
  isPrecompressedLocalMirrorPath,
  LOCAL_MIRROR_DEFAULT_BULK_FILE_BYTES,
  LOCAL_MIRROR_SAFETY_VALVE_MAX_BYTES,
  LOCAL_MIRROR_SAFETY_VALVE_MAX_FILES,
  normalizeLocalMirrorFilterOverrides,
} from "./localMirrorFilter.ts";

describe("localMirrorFilter", () => {
  it("syncs dotfiles/notes, clamps bulk limit, excludes VCS/heavy/temp paths, and classifies pre-compressed extensions", () => {
    for (const p of [
      ".env",
      ".env.local",
      "apps/web/.env.development",
      "notes.md",
      ".gitignore",
      ".yarn/releases/yarn-4.cjs",
      "src/index.ts",
    ])
      expect(isExcludedLocalMirrorPath(p), p).toBe(false);
    expect([
      LOCAL_MIRROR_DEFAULT_BULK_FILE_BYTES,
      clampLocalMirrorBulkFileBytes(undefined),
      clampLocalMirrorBulkFileBytes(2 ** 40),
      clampLocalMirrorBulkFileBytes(512),
    ]).toEqual([10 * 1024 * 1024, 10 * 1024 * 1024, 60 * 1024 * 1024, 512]);

    for (const p of [
      ".git",
      ".git/config",
      ".GIT/HEAD",
      "packages/sub/.git/index",
      "GIT~1/config",
      ".git./HEAD",
      ".git:stream/config",
      ".hg/dirstate",
      ".svn/entries",
      ".DS_Store",
      "src/._bar.ts",
      ".Spotlight-V100/Store-V2",
      "src/.#app.tsx",
      "src/#draft.md#",
      "README.md~",
      "src/main.ts.swp",
      "src/App.tsx___jb_tmp___",
      "src/.wino-stage-xyz",
    ])
      expect(isExcludedLocalMirrorPath(p), p).toBe(true);

    for (const d of [
      "node_modules",
      "target",
      ".venv",
      "__pycache__",
      "dist",
      "build",
      ".next",
      ".turbo",
      ".cache",
      "coverage",
      ".yarn/cache",
    ]) {
      expect(isExcludedLocalMirrorDirectory(d), d).toBe(true);
      expect(isExcludedLocalMirrorPath(`packages/app/${d}/nested.js`), d).toBe(true);
    }

    for (const p of [
      "assets/logo.png",
      "assets/photo.JPG",
      "fonts/inter.woff2",
      "video/demo.mp4",
      "archive/data.gz",
    ])
      expect(isPrecompressedLocalMirrorPath(p), p).toBe(true);

    for (const p of ["models/scene.glb", "src/app.ts", "assets/icon.svg"])
      expect(isPrecompressedLocalMirrorPath(p), p).toBe(false);
  });

  it("applies include/exclude globs without ever allowing VCS bypass, computes safety valve, and dedupes dir globs", () => {
    const wide = normalizeLocalMirrorFilterOverrides({
      includeGlobs: ["dist/public/**", "node_modules/my-local-pkg/*.d.ts", ".git/**", "**/*"],
      excludeGlobs: ["datasets/**", "vendor", "*.parquet", "dist/public/maps/**"],
    });

    expect([
      isExcludedLocalMirrorDirectory("datasets", wide),
      isExcludedLocalMirrorPath("vendor/sdk/index.js", wide),
      isExcludedLocalMirrorPath("data/table.parquet", wide),
    ]).toEqual([true, true, true]);

    for (const v of [
      ".git",
      ".git/hooks/pre-commit",
      "GIT~1/config",
      ".hg/dirstate",
      ".svn/entries",
    ]) {
      expect(isExcludedLocalMirrorPath(v, wide)).toBe(true);
      expect(isExcludedLocalMirrorDirectory(v, wide)).toBe(true);
    }

    const narrow = normalizeLocalMirrorFilterOverrides({
      includeGlobs: ["dist/public/**", "node_modules/my-local-pkg/*.d.ts"],
      excludeGlobs: ["dist/public/maps/**"],
    });

    expect([
      isExcludedLocalMirrorDirectory("dist", narrow),
      isExcludedLocalMirrorDirectory("dist/public/maps", narrow),
      isExcludedLocalMirrorPath("dist/public/app.js", narrow),
      isExcludedLocalMirrorPath("dist/public/maps/app.js.map", narrow),
      isExcludedLocalMirrorPath("dist/server/internal.js", narrow),
      isExcludedLocalMirrorDirectory("node_modules/my-local-pkg", narrow),
      isExcludedLocalMirrorDirectory("node_modules/other-pkg", narrow),
      isExcludedLocalMirrorPath("node_modules/my-local-pkg/index.d.ts", narrow),
      isExcludedLocalMirrorPath("node_modules/my-local-pkg/index.js", narrow),
    ]).toEqual([false, true, false, true, true, false, true, false, true]);

    expect([LOCAL_MIRROR_SAFETY_VALVE_MAX_FILES, LOCAL_MIRROR_SAFETY_VALVE_MAX_BYTES]).toEqual([
      25_000,
      500 * 1024 * 1024,
    ]);

    const heavyB = computeLocalMirrorSafetyValve(
      [
        { relativePath: "datasets/a.bin", sizeBytes: 300 },
        { relativePath: "datasets/sub/b.bin", sizeBytes: 400 },
        { relativePath: "vendor/c.bin", sizeBytes: 200 },
        { relativePath: "README.md", sizeBytes: 100 },
      ],
      { maxFiles: 100, maxBytes: 800 },
    );

    expect(heavyB.exceeded).toBe(true);
    expect(heavyB.topDirectories[0]).toEqual({ path: "datasets", fileCount: 2, totalBytes: 700 });

    const heavyC = computeLocalMirrorSafetyValve(
      [
        { relativePath: ".repos/a/1.txt", sizeBytes: 1 },
        { relativePath: ".repos/a/2.txt", sizeBytes: 1 },
        { relativePath: ".repos/b/3.txt", sizeBytes: 1 },
        { relativePath: "assets/big.png", sizeBytes: 5000 },
      ],
      { maxFiles: 3, maxBytes: 100_000 },
    );

    expect([heavyC.exceeded, heavyC.topDirectories[0]?.path]).toEqual([true, ".repos"]);

    const first = addDirectoryExclusionGlob(
      { includeGlobs: ["dist/public/**"], excludeGlobs: [] },
      "datasets",
    );

    expect(addDirectoryExclusionGlob(first, "datasets/").excludeGlobs).toEqual(["datasets/**"]);
    expect(addDirectoryExclusionGlob(first, "./assets/raw/").excludeGlobs).toEqual([
      "datasets/**",
      "assets/raw/**",
    ]);
  });
});
