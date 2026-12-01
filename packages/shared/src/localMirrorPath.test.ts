import { describe, expect, it } from "vite-plus/test";
import {
  isIgnoredLocalMirrorFileName,
  relativePathWithinWorkspace,
  toReadableSlug,
  validateUntrustedRelativePath,
} from "./localMirrorPath.ts";

describe("isIgnoredLocalMirrorFileName", () => {
  it("ignores OS metadata, editor lock/temp files, staging files, and VCS dirs", () => {
    const ignored = [
      ".DS_Store",
      "._foo.ts",
      ".Spotlight-V100",
      ".fseventsd",
      ".#index.ts",
      "#index.ts#",
      "index.ts~",
      "index.ts.swp",
      "index.ts.swo",
      "index.ts___jb_tmp___",
      "index.ts___jb_old___",
      ".wino-stage-1234",
      ".git",
      ".GIT",
      "GIT~1",
      ".git.",
      ".git:stream",
      ".hg",
      ".svn",
    ];

    for (const name of ignored) {
      expect(isIgnoredLocalMirrorFileName(name), name).toBe(true);
    }
  });

  it("allows normal workspace files and dotfiles", () => {
    const allowed = [
      "index.ts",
      ".env",
      ".env.local",
      ".gitignore",
      ".github",
      "README.md",
      "file-with-tilde~mid.ts",
    ];

    for (const name of allowed) {
      expect(isIgnoredLocalMirrorFileName(name), name).toBe(false);
    }
  });
});

describe("validateUntrustedRelativePath", () => {
  it("accepts clean relative paths and normalizes to UTF-8 NFC", () => {
    const nfd = "src/cafe\u0301.ts";
    const result = validateUntrustedRelativePath(nfd);

    expect(result).toEqual({
      ok: true,
      normalized: "src/caf\u00e9.ts",
      segments: ["src", "caf\u00e9.ts"],
    });
  });

  it("rejects traversal, absolute paths, backslashes, VCS segments, and Windows reserved names", () => {
    expect(validateUntrustedRelativePath("../secret.txt")).toEqual({
      ok: false,
      reason: "path_traversal",
    });
    expect(validateUntrustedRelativePath("/etc/passwd")).toEqual({
      ok: false,
      reason: "path_traversal",
    });
    expect(validateUntrustedRelativePath("C:/Windows/win.ini")).toEqual({
      ok: false,
      reason: "path_traversal",
    });
    expect(validateUntrustedRelativePath("src\\index.ts")).toEqual({
      ok: false,
      reason: "invalid_path",
    });
    expect(validateUntrustedRelativePath("a/.git/config")).toEqual({
      ok: false,
      reason: "vcs_metadata",
    });
    expect(validateUntrustedRelativePath("src/CON.txt")).toEqual({
      ok: false,
      reason: "windows_reserved",
    });
    expect(validateUntrustedRelativePath("src/nul")).toEqual({
      ok: false,
      reason: "windows_reserved",
    });
    expect(validateUntrustedRelativePath("src/file. ")).toEqual({
      ok: false,
      reason: "windows_reserved",
    });
  });
});

describe("relativePathWithinWorkspace", () => {
  it("extracts workspace-relative paths for POSIX and Windows roots", () => {
    expect(relativePathWithinWorkspace("/home/dev/repo", "/home/dev/repo/src/app.ts")).toBe(
      "src/app.ts",
    );
    expect(relativePathWithinWorkspace("/home/dev/repo/", "/home/dev/repo/src/app.ts")).toBe(
      "src/app.ts",
    );
    expect(relativePathWithinWorkspace("/home/dev/repo", "/home/dev/repo-other/src/app.ts")).toBe(
      null,
    );
    expect(relativePathWithinWorkspace("/home/dev/repo", "/home/dev/repo")).toBe(null);
    expect(relativePathWithinWorkspace("C:\\work\\repo", "C:\\work\\repo\\src\\app.ts")).toBe(
      "src/app.ts",
    );
  });
});

describe("toReadableSlug", () => {
  it("produces concise filesystem-safe lowercase slugs", () => {
    expect(toReadableSlug("My Mac Studio!", "env")).toBe("my-mac-studio");
    expect(toReadableSlug("///", "root")).toBe("root");
    expect(toReadableSlug("very-long-workspace-directory-name-here", "root", 12)).toBe(
      "very-long-wo",
    );
  });
});
