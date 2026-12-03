import { describe, expect, it } from "vite-plus/test";
import * as P from "./localMirrorPath.ts";

describe("localMirrorPath", () => {
  it("filters names, validates untrusted relative paths, computes workspace paths, and builds slugs", () => {
    const ignored =
      ".DS_Store ._foo.ts .Spotlight-V100 .fseventsd .#index.ts #index.ts# index.ts~ index.ts.swp index.ts.swo index.ts___jb_tmp___ index.ts___jb_old___ .wino-stage-1 .wino-case-1 .wino-probe-1 .git .GIT GIT~1 .git. .git:stream .hg .svn";

    for (const name of ignored.split(" "))
      expect(P.isIgnoredLocalMirrorFileName(name), name).toBe(true);

    for (const name of "index.ts .env .env.local .gitignore .github a~b.ts".split(" "))
      expect(P.isIgnoredLocalMirrorFileName(name), name).toBe(false);

    for (const [input, reason] of [
      ["../secret.txt", "path_traversal"],
      ["/etc/passwd", "path_traversal"],
      ["C:/Windows/win.ini", "path_traversal"],
      ["src\\index.ts", "invalid_path"],
      ["a/.git/config", "vcs_metadata"],
      ["src/CON.txt", "windows_reserved"],
      ["src/nul", "windows_reserved"],
      ["src/file. ", "windows_reserved"],
    ] as const)
      expect(P.validateUntrustedRelativePath(input), input).toEqual({ ok: false, reason });

    expect(P.validateUntrustedRelativePath("src/cafe\u0301.ts")).toEqual({
      ok: true,
      normalized: "src/caf\u00e9.ts",
      segments: ["src", "caf\u00e9.ts"],
    });
    expect(P.relativePathWithinWorkspace("/home/dev/repo", "/home/dev/repo/src/app.ts")).toBe(
      "src/app.ts",
    );
    expect(P.relativePathWithinWorkspace("/home/dev/repo/", "/home/dev/repo/src/app.ts")).toBe(
      "src/app.ts",
    );
    expect(P.relativePathWithinWorkspace("/home/dev/repo", "/home/dev/repo-other/a.ts")).toBeNull();
    expect(P.relativePathWithinWorkspace("/home/dev/repo", "/home/dev/repo")).toBeNull();
    expect(P.relativePathWithinWorkspace("C:\\work\\repo", "C:\\work\\repo\\src\\a.ts")).toBe(
      "src/a.ts",
    );
    expect(P.toReadableSlug("My Mac Studio!", "env")).toBe("my-mac-studio");
    expect(P.toReadableSlug("///", "root")).toBe("root");
    expect(P.toReadableSlug("very-long-workspace-directory-name-here", "root", 12)).toBe(
      "very-long-wo",
    );
  });
});
