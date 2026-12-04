import { expect, it } from "vite-plus/test";

import { compactMenuBranchLabel, threadHasCodingTools } from "./ThreadGitControls.logic";

it("keeps emoji whole at both cuts of a long branch name", () => {
  expect(compactMenuBranchLabel("feature/abc😀-long-branch-name-😀-for-menus")).toBe(
    "feature/abc…-for-menus",
  );
});

it("offers coding tools unless the thread is in No project", () => {
  expect(threadHasCodingTools({ isScratch: true })).toBe(false);
  expect(threadHasCodingTools({})).toBe(true);
  // Unknown until the project loads: keep a project thread's tools rather than flash them in.
  expect(threadHasCodingTools(null)).toBe(true);
});
