import { describe, expect, it } from "vite-plus/test";

import { classifyChangedFile, summarizeChangedFiles } from "./changedFileKind.ts";

describe("classifyChangedFile", () => {
  it.each([
    ["src/contest.py", "code"],
    ["test/fixtures/pr.json", "mocks"],
    ["src/MockTransport.ts", "mocks"],
    ["pnpm-lock.yaml", "generated"],
    ["convex/_generated/api.d.ts", "generated"],
    ["src/agent.eval.ts", "tests"],
    ["__mocks__/Button.stories.tsx", "mocks"],
    ["README.md", "docs"],
  ] as const)("%s is %s", (path, kind) => {
    expect(classifyChangedFile(path)).toBe(kind);
  });
});

describe("summarizeChangedFiles", () => {
  it("counts a file flagged generated as generated, whatever its path", () => {
    const breakdown = summarizeChangedFiles([
      { path: "src/schema.ts", additions: 900, deletions: 10, generated: true },
      { path: "src/app.ts", additions: 5, deletions: 1 },
      { path: "src/app.test.ts", additions: 3, deletions: 0, generated: false },
    ]);

    expect(breakdown.generated).toEqual({ additions: 900, deletions: 10 });
    expect(breakdown.code).toEqual({ additions: 5, deletions: 1 });
    expect(breakdown.tests).toEqual({ additions: 3, deletions: 0 });
  });
});
