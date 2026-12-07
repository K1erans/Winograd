import { expect, it } from "vite-plus/test";

import { threadHasCodingTools } from "./ThreadGitControls.logic";

it("offers coding tools unless the thread is in Chats", () => {
  expect(threadHasCodingTools({ isScratch: true })).toBe(false);
  expect(threadHasCodingTools({})).toBe(true);
  // Unknown until the project loads: keep a project thread's tools rather than flash them in.
  expect(threadHasCodingTools(null)).toBe(true);
});
