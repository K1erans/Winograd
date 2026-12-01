import { describe, expect, it } from "vite-plus/test";

import {
  isExcludedLocalMirrorDirectory,
  isExcludedLocalMirrorPath,
  isPrecompressedLocalMirrorPath,
  LOCAL_MIRROR_DEFAULT_BULK_FILE_BYTES,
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
});
