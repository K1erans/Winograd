import { describe, expect, it } from "vite-plus/test";

import { sidebarTreeIndent } from "./SidebarProjectFolderHeader";

describe("sidebarTreeIndent", () => {
  it("indents nothing at the top level and a rem per level below it", () => {
    expect(sidebarTreeIndent(0)).toBeUndefined();
    expect(sidebarTreeIndent(2)).toEqual({ marginInlineStart: "2rem" });
  });

  it("stops indenting past six levels, so deep rows keep their width", () => {
    expect(sidebarTreeIndent(6)).toEqual({ marginInlineStart: "6rem" });
    expect(sidebarTreeIndent(14)).toEqual({ marginInlineStart: "6rem" });
  });
});
