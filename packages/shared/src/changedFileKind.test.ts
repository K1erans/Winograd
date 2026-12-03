import { describe, expect, it } from "vite-plus/test";

import { classifyChangedFile, summarizeChangedFiles } from "./changedFileKind.ts";

describe("classifyChangedFile", () => {
  it.each([
    ["src/contest.py", "code"],
    ["test/fixtures/pr.json", "mocks"],
    ["src/MockTransport.ts", "mocks"],
    ["src/FakeClock.ts", "mocks"],
    ["src/Foo.Mock.ts", "mocks"],
    ["src/Mockup.ts", "code"],
    ["src/Stubborn.ts", "code"],
    ["pnpm-lock.yaml", "generated"],
    ["convex/_generated/api.d.ts", "generated"],
    ["src/Client.Generated.cs", "generated"],
    ["dist/app.MIN.JS", "generated"],
    ["src/agent.eval.ts", "tests"],
    ["evals/title-generation.ts", "tests"],
    ["src/Button.stories.tsx", "tests"],
    ["src/Button.stories.ts", "tests"],
    ["src/Button.stories.js", "tests"],
    ["src/Button.stories.jsx", "tests"],
    ["src/Button.stories.mjs", "tests"],
    ["src/Button.stories.svelte", "tests"],
    ["src/Button.stories.mdx", "tests"],
    ["src\\Button.STORIES.TSX", "tests"],
    ["src/Button.stories.generated.ts", "generated"],
    ["__mocks__/Button.stories.tsx", "mocks"],
    ["src/stories.ts", "code"],
    ["src/stories/Button.tsx", "code"],
    [".storybook/main.ts", "code"],
    ["README.md", "docs"],
    ["tests/README.md", "tests"],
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
