import { AddonId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  addonThreadDetailsItemId,
  isDefaultThreadDetailsOrder,
  isDefaultThreadDetailsVisibility,
  moveThreadDetailsBlock,
  resolveAddonThreadDetailsItems,
  resolveThreadDetailsOrder,
  resolveThreadDetailsVisibility,
  setThreadDetailsItem,
} from "./threadDetailsItems";

const row = (addonId: string, rowId: string, label = rowId) => ({
  addonId: AddonId.make(addonId),
  rowId,
  label,
});

const BUILT_IN_ORDER = resolveThreadDetailsOrder({ threadDetailsOrder: [] }, []);

describe("thread details items", () => {
  it.each([
    { legacy: true, items: { usage: false }, usage: false, context: true },
    { legacy: false, items: { usage: true, retired: false }, usage: true, context: false },
  ])("resolves Usage and Context from overrides and the retired Labs flag: %o", (row) => {
    const visibility = resolveThreadDetailsVisibility(
      {
        threadDetailsItems: row.items,
        threadDetailsUsageEnabled: row.legacy,
      },
      [],
    );

    expect(visibility.usage).toBe(row.usage);
    expect(visibility.context).toBe(row.context);
    expect(visibility.servers).toBe(true);
  });

  it("orders blocks from the saved list, keeping unknown ids out and missing ones near their default neighbor", () => {
    expect(
      resolveThreadDetailsOrder(
        {
          threadDetailsOrder: [
            "relationships",
            "retired",
            "environment",
            "branch",
            "relationships",
          ],
        },
        [],
      ),
    ).toEqual([
      "relationships",
      "tasks",
      "usage",
      "context",
      "machineLoad",
      "environment",
      "openIn",
      "scripts",
      "branch",
      "git",
      "repositories",
      "servers",
      "automations",
    ]);
  });

  it("saves an order equal to the default as empty", () => {
    const order = resolveThreadDetailsOrder({ threadDetailsOrder: [] }, []);
    const moved = moveThreadDetailsBlock(order, "usage", "environment", []);
    expect(moved[0]).toBe("usage");
    expect(
      moveThreadDetailsBlock(
        resolveThreadDetailsOrder({ threadDetailsOrder: moved }, []),
        "usage",
        "tasks",
        [],
      ),
    ).toEqual([]);
    expect(moveThreadDetailsBlock(order, "environment", "openIn", []).slice(0, 2)).toEqual([
      "openIn",
      "environment",
    ]);
  });

  describe("add-on rows", () => {
    const items = resolveAddonThreadDetailsItems([
      row("turns", "count", "Turns"),
      row("deploy", "status", "Deploy"),
      row("turns", "count", "Duplicate"),
    ]);

    it("names items addon:<addonId>:<rowId> and keeps the first of a duplicate", () => {
      expect(items.map((item) => [item.id, item.label])).toEqual([
        ["addon:turns:count", "Turns"],
        ["addon:deploy:status", "Deploy"],
      ]);
      expect(addonThreadDetailsItemId(AddonId.make("turns"), "count")).toBe("addon:turns:count");
    });

    it("appends new rows after the built-in blocks, so the default order stays default", () => {
      const order = resolveThreadDetailsOrder({ threadDetailsOrder: [] }, items);

      expect(order).toEqual([...BUILT_IN_ORDER, "addon:turns:count", "addon:deploy:status"]);
      expect(isDefaultThreadDetailsOrder(order, items)).toBe(true);
      expect(isDefaultThreadDetailsOrder(order, [])).toBe(false);
    });

    it("respects a saved order, ignores ids of removed add-ons, and appends rows it never saw", () => {
      const order = resolveThreadDetailsOrder(
        {
          threadDetailsOrder: [
            "addon:deploy:status",
            "addon:gone:row",
            "usage",
            "addon:deploy:status",
          ],
        },
        items,
      );

      expect(order.indexOf("addon:deploy:status")).toBeLessThan(order.indexOf("usage"));
      expect(order).not.toContain("addon:gone:row");
      expect(order.at(-1)).toBe("addon:turns:count");
      expect(order).toHaveLength(BUILT_IN_ORDER.length + 2);
    });

    it("drops add-on ids from the order when add-ons are off, and keeps the built-in order", () => {
      expect(
        resolveThreadDetailsOrder({ threadDetailsOrder: ["addon:turns:count", "usage"] }, []),
      ).toEqual(resolveThreadDetailsOrder({ threadDetailsOrder: ["usage"] }, []));
    });

    it("moves a row among built-in blocks and saves the default order as empty", () => {
      const order = resolveThreadDetailsOrder({ threadDetailsOrder: [] }, items);
      const moved = moveThreadDetailsBlock(order, "addon:turns:count", "environment", items);

      expect(moved[0]).toBe("addon:turns:count");

      const swapped = moveThreadDetailsBlock(
        order,
        "addon:deploy:status",
        "addon:turns:count",
        items,
      );

      expect(swapped.slice(-2)).toEqual(["addon:deploy:status", "addon:turns:count"]);
      expect(
        moveThreadDetailsBlock(
          resolveThreadDetailsOrder({ threadDetailsOrder: swapped }, items),
          "addon:deploy:status",
          "addon:turns:count",
          items,
        ),
      ).toEqual([]);
    });

    it("shows new rows by default and stores only a hidden choice", () => {
      const settings = { threadDetailsItems: {}, threadDetailsUsageEnabled: false };
      const visibility = resolveThreadDetailsVisibility(settings, items);

      expect(visibility["addon:turns:count"]).toBe(true);
      expect(isDefaultThreadDetailsVisibility(visibility, items)).toBe(true);

      const hidden = setThreadDetailsItem(settings, items[0]!, false);

      expect(hidden).toEqual({ "addon:turns:count": false });

      const next = resolveThreadDetailsVisibility(
        { ...settings, threadDetailsItems: hidden },
        items,
      );

      expect(next["addon:turns:count"]).toBe(false);
      expect(next["addon:deploy:status"]).toBe(true);
      expect(isDefaultThreadDetailsVisibility(next, items)).toBe(false);
      expect(
        setThreadDetailsItem({ ...settings, threadDetailsItems: hidden }, items[0]!, true),
      ).toEqual({});
    });

    it("leaves built-in visibility alone", () => {
      const visibility = resolveThreadDetailsVisibility(
        { threadDetailsItems: { "addon:gone:row": false }, threadDetailsUsageEnabled: false },
        items,
      );

      expect(visibility.servers).toBe(true);
      expect(visibility.usage).toBe(false);
      expect(isDefaultThreadDetailsVisibility(visibility, items)).toBe(true);
    });
  });
});
