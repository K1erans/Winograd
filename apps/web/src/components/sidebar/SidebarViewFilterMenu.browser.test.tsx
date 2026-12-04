import { describe, expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { SidebarHiddenByFiltersRow } from "./SidebarViewFilterMenu";

describe("SidebarHiddenByFiltersRow", () => {
  it("keeps Reset on the count's line at the narrowest sidebar width", async () => {
    await page.viewport(208, 600);

    await using screen = await render(
      <ul style={{ width: 208 }}>
        <SidebarHiddenByFiltersRow count={128} onReset={() => {}} />
      </ul>,
    );

    const label = screen.getByText("128 threads hidden by filters").element();
    const reset = screen.getByRole("button", { name: "Reset" }).element();

    const labelBox = label.getBoundingClientRect();
    const resetBox = reset.getBoundingClientRect();

    expect(resetBox.top).toBeLessThan(labelBox.bottom);
    expect(resetBox.left).toBeGreaterThan(labelBox.left);
  });
});
