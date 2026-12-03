import { describe, expect, it } from "vite-plus/test";

import { threadTabAfterClose } from "./threadTabs";

describe("threadTabAfterClose", () => {
  it("moves to the right neighbour, else the left one, else nothing", () => {
    expect(threadTabAfterClose(["a", "b", "c"], "b")).toBe("c");
    expect(threadTabAfterClose(["a", "b", "c"], "c")).toBe("b");
    expect(threadTabAfterClose(["a"], "a")).toBeNull();
    expect(threadTabAfterClose(["a"], "missing")).toBeNull();
  });
});
