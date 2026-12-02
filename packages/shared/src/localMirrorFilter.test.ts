import { describe, expect, it } from "vite-plus/test";

import {
  addDirectoryExclusionGlob,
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
  it("syncs workspace files, dotfiles, local notes, and gitignored configs by default", () => {
    const allowed = [
      ".env",
      ".env.local",
      ".env.production",
      "apps/web/.env.development",
      "notes.md",
      "docs/scratch-notes.md",
      ".editorconfig",
      ".gitignore",
      ".npmrc",
      ".yarnrc.yml",
      ".yarn/releases/yarn-4.cjs",
      "src/index.ts",
      "scripts/deploy.sh",
      "config/local.secrets.json",
    ];

    for (const rel of allowed) {
      expect(isExcludedLocalMirrorPath(rel), `expected ${rel} to be synced`).toBe(false);
    }

    expect(LOCAL_MIRROR_DEFAULT_BULK_FILE_BYTES).toBe(10 * 1024 * 1024);
  });

  it("excludes VCS metadata including NTFS aliases and nested repos", () => {
    const blocked = [
      ".git",
      ".git/config",
      ".git/hooks/pre-commit",
      ".GIT/HEAD",
      "packages/sub/.git/index",
      "GIT~1/config",
      ".git./HEAD",
      ".git:stream/config",
      ".hg/dirstate",
      ".svn/entries",
    ];

    for (const rel of blocked) {
      expect(isExcludedLocalMirrorPath(rel), `expected ${rel} to be excluded`).toBe(true);
    }
  });

  it("excludes built-in heavy dependency, build, and cache trees at root or nested levels", () => {
    const heavyDirs = [
      "node_modules",
      "target",
      ".venv",
      "venv",
      "__pycache__",
      "dist",
      "build",
      ".next",
      ".nuxt",
      ".turbo",
      ".cache",
      ".gradle",
      "Pods",
      "DerivedData",
      "coverage",
      ".terraform",
      ".vite",
      ".parcel-cache",
      ".pnpm-store",
      ".yarn/cache",
    ];

    for (const dir of heavyDirs) {
      expect(isExcludedLocalMirrorDirectory(dir), `dir ${dir}`).toBe(true);
      expect(isExcludedLocalMirrorPath(`${dir}/file.txt`), `root ${dir}/file.txt`).toBe(true);
      expect(
        isExcludedLocalMirrorPath(`packages/app/${dir}/nested.js`),
        `nested packages/app/${dir}/nested.js`,
      ).toBe(true);
    }
  });

  it("excludes OS metadata and editor temp/lockfiles (Emacs, Vim, JetBrains, staging)", () => {
    const tempFiles = [
      ".DS_Store",
      "src/.DS_Store",
      "._foo.ts",
      "src/._bar.ts",
      ".Spotlight-V100/Store-V2",
      ".fseventsd/fseventsd-uuid",
      ".#index.ts",
      "src/.#app.tsx",
      "#index.ts#",
      "src/#draft.md#",
      "README.md~",
      "src/main.ts~",
      "src/main.ts.swp",
      "src/main.ts.swo",
      "src/App.tsx___jb_tmp___",
      "src/App.tsx___jb_old___",
      ".wino-stage-abc123",
      "src/.wino-stage-xyz",
    ];

    for (const rel of tempFiles) {
      expect(isExcludedLocalMirrorPath(rel), `expected temp file ${rel} to be excluded`).toBe(true);
    }
  });

  it("classifies pre-compressed binary extensions while keeping compressible formats like .glb compressed", () => {
    expect(isPrecompressedLocalMirrorPath("assets/logo.png")).toBe(true);
    expect(isPrecompressedLocalMirrorPath("assets/photo.JPG")).toBe(true);
    expect(isPrecompressedLocalMirrorPath("fonts/inter.woff2")).toBe(true);
    expect(isPrecompressedLocalMirrorPath("video/demo.mp4")).toBe(true);
    expect(isPrecompressedLocalMirrorPath("archive/data.gz")).toBe(true);

    expect(isPrecompressedLocalMirrorPath("models/scene.glb")).toBe(false);
    expect(isPrecompressedLocalMirrorPath("src/app.ts")).toBe(false);
    expect(isPrecompressedLocalMirrorPath("assets/icon.svg")).toBe(false);
  });

  it("applies per-project excludeGlobs and includeGlobs while never allowing VCS metadata bypass", () => {
    const overrides = normalizeLocalMirrorFilterOverrides({
      includeGlobs: ["dist/public/**", "node_modules/my-local-pkg/*.d.ts", ".git/**", "**/*"],
      excludeGlobs: ["datasets/**", "vendor", "*.parquet", "dist/public/maps/**"],
    });

    // Exclude globs exclude matching directories and files
    expect(isExcludedLocalMirrorDirectory("datasets", overrides)).toBe(true);
    expect(isExcludedLocalMirrorPath("datasets/train/shard.csv", overrides)).toBe(true);
    expect(isExcludedLocalMirrorDirectory("vendor", overrides)).toBe(true);
    expect(isExcludedLocalMirrorPath("vendor/sdk/index.js", overrides)).toBe(true);
    expect(isExcludedLocalMirrorPath("data/table.parquet", overrides)).toBe(true);
    expect(isExcludedLocalMirrorPath("table.parquet", overrides)).toBe(true);

    // Include globs re-include targeted subtrees inside default heavy trees without pruning parent dir
    const narrowOverrides = normalizeLocalMirrorFilterOverrides({
      includeGlobs: ["dist/public/**", "node_modules/my-local-pkg/*.d.ts"],
      excludeGlobs: ["dist/public/maps/**"],
    });

    expect(isExcludedLocalMirrorDirectory("dist", narrowOverrides)).toBe(false);
    expect(isExcludedLocalMirrorDirectory("dist/public", narrowOverrides)).toBe(false);
    expect(isExcludedLocalMirrorDirectory("dist/public/maps", narrowOverrides)).toBe(true);
    expect(isExcludedLocalMirrorPath("dist/public/app.js", narrowOverrides)).toBe(false);
    expect(isExcludedLocalMirrorPath("dist/public/maps/app.js.map", narrowOverrides)).toBe(true);
    expect(isExcludedLocalMirrorPath("dist/server/internal.js", narrowOverrides)).toBe(true);
    expect(isExcludedLocalMirrorDirectory("node_modules", narrowOverrides)).toBe(false);
    expect(isExcludedLocalMirrorDirectory("node_modules/my-local-pkg", narrowOverrides)).toBe(
      false,
    );
    expect(isExcludedLocalMirrorDirectory("node_modules/other-pkg", narrowOverrides)).toBe(true);
    expect(isExcludedLocalMirrorPath("node_modules/my-local-pkg/index.d.ts", narrowOverrides)).toBe(
      false,
    );
    expect(isExcludedLocalMirrorPath("node_modules/my-local-pkg/index.js", narrowOverrides)).toBe(
      true,
    );

    // VCS metadata is ALWAYS hard-blocked even when includeGlobs contains .git/** or **/*
    for (const vcs of [
      ".git",
      ".git/config",
      ".git/hooks/pre-commit",
      ".GIT/HEAD",
      "GIT~1/config",
      ".hg/dirstate",
      ".svn/entries",
    ]) {
      expect(isExcludedLocalMirrorPath(vcs, overrides), `VCS ${vcs} must stay blocked`).toBe(true);
      expect(
        isExcludedLocalMirrorDirectory(vcs, overrides),
        `VCS dir ${vcs} must stay blocked`,
      ).toBe(true);
    }
  });

  it("computes heavy-workspace safety valve summary and ranks top heaviest directories", () => {
    expect(LOCAL_MIRROR_SAFETY_VALVE_MAX_FILES).toBe(25_000);
    expect(LOCAL_MIRROR_SAFETY_VALVE_MAX_BYTES).toBe(500 * 1024 * 1024);

    // Below thresholds
    const small = computeLocalMirrorSafetyValve([
      { relativePath: "README.md", sizeBytes: 100 },
      { relativePath: "src/index.ts", sizeBytes: 500 },
    ]);

    expect(small.exceeded).toBe(false);
    expect(small.totalFiles).toBe(2);
    expect(small.totalBytes).toBe(600);
    expect(small.topDirectories).toEqual([{ path: "src", fileCount: 1, totalBytes: 500 }]);

    // Exceeded by total bytes
    const heavyBytes = computeLocalMirrorSafetyValve(
      [
        { relativePath: "datasets/a.bin", sizeBytes: 300 },
        { relativePath: "datasets/sub/b.bin", sizeBytes: 400 },
        { relativePath: "vendor/c.bin", sizeBytes: 200 },
        { relativePath: "src/app.ts", sizeBytes: 50 },
        { relativePath: "README.md", sizeBytes: 100 },
      ],
      { maxFiles: 100, maxBytes: 800 },
    );

    expect(heavyBytes.exceeded).toBe(true);
    expect(heavyBytes.totalFiles).toBe(5);
    expect(heavyBytes.totalBytes).toBe(1050);
    expect(heavyBytes.topDirectories).toEqual([
      { path: "datasets", fileCount: 2, totalBytes: 700 },
      { path: "vendor", fileCount: 1, totalBytes: 200 },
      { path: "src", fileCount: 1, totalBytes: 50 },
    ]);

    // Exceeded by file count
    const heavyCount = computeLocalMirrorSafetyValve(
      [
        { relativePath: ".repos/a/1.txt", sizeBytes: 1 },
        { relativePath: ".repos/a/2.txt", sizeBytes: 1 },
        { relativePath: ".repos/b/3.txt", sizeBytes: 1 },
        { relativePath: "assets/big.png", sizeBytes: 5000 },
      ],
      { maxFiles: 3, maxBytes: 100_000 },
    );

    expect(heavyCount.exceeded).toBe(true);
    expect(heavyCount.topDirectories[0]).toEqual({
      path: ".repos",
      fileCount: 3,
      totalBytes: 3,
    });
  });

  it("adds directory exclusion globs idempotently without duplicating existing entries", () => {
    const first = addDirectoryExclusionGlob(
      { includeGlobs: ["dist/public/**"], excludeGlobs: [] },
      "datasets",
    );

    expect(first.excludeGlobs).toEqual(["datasets/**"]);

    const second = addDirectoryExclusionGlob(first, "datasets/");
    expect(second.excludeGlobs).toEqual(["datasets/**"]);

    const third = addDirectoryExclusionGlob(second, "./assets/raw/");
    expect(third.excludeGlobs).toEqual(["datasets/**", "assets/raw/**"]);
  });
});
