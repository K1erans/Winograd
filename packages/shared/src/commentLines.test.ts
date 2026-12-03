import { describe, expect, it } from "vite-plus/test";

import { countPatchCommentLines } from "./commentLines.ts";

const filePatch = (path: string, lines: ReadonlyArray<string>) =>
  [
    `diff --git a/${path} b/${path}`,
    `--- a/${path}`,
    `+++ b/${path}`,
    `@@ -1,${lines.length} +1,${lines.length} @@`,
    ...lines,
  ].join("\n");

describe("countPatchCommentLines", () => {
  it.each([
    ["src/a.ts", ["+// note", "+const a = 1;", "-// old", "-a();"], 1, 1],
    ["tool.py", ["+# note", "+x = 1", "+   # indented"], 2, 0],
    ["query.sql", ["+-- note", "+select 1;"], 1, 0],
    ["page.html", ["+<!-- note -->", "+<div></div>"], 1, 0],
    ["Makefile", ["+# target", "+all:"], 1, 0],
    ["notes.unknown", ["+// not a known language"], 0, 0],
    // Lua's block opener starts with its line marker.
    ["init.lua", ["+--[[", "+inside", "+]]", "+print(1)"], 3, 0],
  ] as const)("%s", (path, lines, additions, deletions) => {
    expect(countPatchCommentLines(filePatch(path, lines))).toEqual({ additions, deletions });
  });

  it("counts every line of a block comment that spans lines", () => {
    const patch = filePatch("src/a.ts", [
      "+/*",
      "+ plain text inside the block",
      "+*/",
      "+run();",
      "+call(); /* opens after code",
      "+still inside",
      "+ends here */",
    ]);

    expect(countPatchCommentLines(patch)).toEqual({ additions: 5, deletions: 0 });
  });

  it("does not count markers inside strings", () => {
    const patch = filePatch("src/a.ts", [
      '+const url = "https://example.com";',
      '+const glob = "src/*"; const x = 1;',
      "+next();",
    ]);

    expect(countPatchCommentLines(patch)).toEqual({ additions: 0, deletions: 0 });
  });

  it("treats code after a closed block as code", () => {
    const patch = filePatch("src/a.ts", ["+/* note */ run();", "+/* note */"]);
    expect(countPatchCommentLines(patch)).toEqual({ additions: 1, deletions: 0 });
  });

  it("tracks the old and new sides' blocks apart, through context lines", () => {
    const patch = filePatch("src/a.ts", [
      "-/*",
      "+/* kept open on the new side only",
      " shared context",
      "-*/",
      "+closed */",
      "+code();",
    ]);

    expect(countPatchCommentLines(patch)).toEqual({ additions: 2, deletions: 2 });
  });

  it("resets per file and reads a deleted file's language from its old path", () => {
    const patch = [
      filePatch("src/a.ts", ["+/* left open"]),
      "diff --git a/gone.py b/gone.py",
      "deleted file mode 100644",
      "--- a/gone.py",
      "+++ /dev/null",
      "@@ -1,2 +0,0 @@",
      "-# comment",
      "-print(1)",
      filePatch("src/b.ts", ["+code();"]),
    ].join("\n");

    expect(countPatchCommentLines(patch)).toEqual({ additions: 1, deletions: 1 });
  });

  it("reads hunk lines that look like headers as content", () => {
    const patch = filePatch("tool.py", ["--- # was a comment", "+++ x = 1"]);
    expect(countPatchCommentLines(patch)).toEqual({ additions: 0, deletions: 0 });
  });

  // Accepted limit: a leading `*` counts as a block continuation even when it is code.
  it("counts a line starting with * in a C-like file as a comment", () => {
    expect(countPatchCommentLines(filePatch("src/a.c", ["+*ptr = 1;"]))).toEqual({
      additions: 1,
      deletions: 0,
    });
  });
});
