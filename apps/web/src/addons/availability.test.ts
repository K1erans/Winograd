import {
  AddonId,
  ThreadId,
  type AddonCommandDescriptor,
  type AddonDesktopMenuDescriptor,
  type AddonSnapshot,
  type AddonThreadProjection,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  addonMenuEntries,
  addonMenuKey,
  parseAddonMenuKey,
  shownAddonCommands,
  type AddonShownContext,
} from "./availability";

const addonId = AddonId.make("deploys");
const otherId = AddonId.make("notes");
const threadId = ThreadId.make("thread-1");

const command = (
  commandId: string,
  overrides: Partial<AddonCommandDescriptor> = {},
): AddonCommandDescriptor => ({
  addonId,
  commandId,
  title: commandId,
  scope: "thread",
  access: "read",
  conditional: false,
  ...overrides,
});

const menuItem = (
  itemId: string,
  overrides: Partial<AddonDesktopMenuDescriptor> = {},
): AddonDesktopMenuDescriptor => ({
  addonId,
  itemId,
  label: itemId,
  scope: "thread",
  access: "read",
  conditional: false,
  ...overrides,
});

const snapshotOf = (
  commands: AddonCommandDescriptor[],
  desktopMenu: AddonDesktopMenuDescriptor[] = [],
): AddonSnapshot => ({
  availability: "on",
  addons: [
    // SAFETY: the code under test reads only id and name from a catalog entry.
    { id: addonId, name: "Deploys" } as AddonSnapshot["addons"][number],
  ],
  styles: [],
  settings: [],
  rows: [],
  views: [],
  commands,
  desktopMenu,
});

const projectionOf = (available: AddonThreadProjection["available"]): AddonThreadProjection => ({
  threadId,
  rows: [],
  available,
  notices: [],
});

const contextOf = (
  snapshot: AddonSnapshot,
  overrides: Partial<AddonShownContext> = {},
): AddonShownContext => ({
  snapshot,
  projection: null,
  hasThread: true,
  canWrite: true,
  ...overrides,
});

describe("shownAddonCommands", () => {
  it("always lists global commands, with or without a thread", () => {
    const snapshot = snapshotOf([
      command("g", { scope: "global" }),
      command("gc", { scope: "global", conditional: true }),
    ]);

    for (const hasThread of [true, false]) {
      expect(
        shownAddonCommands(contextOf(snapshot, { hasThread })).map((entry) => entry.commandId),
      ).toEqual(["g", "gc"]);
    }
  });

  it("lists thread commands only while a thread is shown", () => {
    const snapshot = snapshotOf([command("t")]);

    expect(shownAddonCommands(contextOf(snapshot, { hasThread: false }))).toEqual([]);
    expect(shownAddonCommands(contextOf(snapshot))).toHaveLength(1);
  });

  it("lists a conditional thread command only when its input is non-null", () => {
    const snapshot = snapshotOf([command("c", { conditional: true })]);

    expect(shownAddonCommands(contextOf(snapshot))).toEqual([]);
    expect(shownAddonCommands(contextOf(snapshot, { projection: projectionOf([]) }))).toEqual([]);

    const available = (id: string, addon = addonId, kind: "command" | "menu" = "command") =>
      contextOf(snapshot, { projection: projectionOf([{ addonId: addon, kind, id }]) });

    expect(shownAddonCommands(available("c"))).toHaveLength(1);
    expect(shownAddonCommands(available("other"))).toEqual([]);
    expect(shownAddonCommands(available("c", otherId))).toEqual([]);
    expect(shownAddonCommands(available("c", addonId, "menu"))).toEqual([]);
  });

  it("lists an unconditional thread command before its projection arrives", () => {
    expect(shownAddonCommands(contextOf(snapshotOf([command("t")])))).toHaveLength(1);
  });

  it("hides write commands from a read-only session", () => {
    const snapshot = snapshotOf([command("w", { access: "write" }), command("r")]);

    expect(
      shownAddonCommands(contextOf(snapshot, { canWrite: false })).map((entry) => entry.commandId),
    ).toEqual(["r"]);
    expect(shownAddonCommands(contextOf(snapshot))).toHaveLength(2);
  });

  it("lists nothing for an empty snapshot", () => {
    expect(shownAddonCommands(contextOf(snapshotOf([])))).toEqual([]);
  });
});

describe("addonMenuEntries", () => {
  it("keys items by environment, add-on and item, and names the add-on in the label", () => {
    const entries = addonMenuEntries(
      "env-1",
      contextOf(snapshotOf([], [menuItem("recheck", { label: "Recheck", scope: "global" })])),
    );

    expect(entries).toEqual([
      { key: "env-1|deploys|recheck", label: "Deploys: Recheck", enabled: true },
    ]);
  });

  it("fits the desktop shell's bounds instead of losing the whole menu", () => {
    const items = Array.from({ length: 60 }, (_, index) =>
      menuItem(`item-${index}`, { label: "x".repeat(300), scope: "global" }),
    );

    const tooLongKey = menuItem("k".repeat(600), { scope: "global" });
    const entries = addonMenuEntries("env-1", contextOf(snapshotOf([], [tooLongKey, ...items])));

    expect(entries).toHaveLength(50);
    expect(entries[0]?.key).toBe("env-1|deploys|item-0");
    expect(entries.every((entry) => entry.label.length <= 200)).toBe(true);
    expect(entries[0]?.label.startsWith("Deploys: xxx")).toBe(true);
    expect(entries[0]?.label.endsWith("…")).toBe(true);
  });

  it("falls back to the add-on id when the catalog has no entry", () => {
    const entries = addonMenuEntries(
      "env-1",
      contextOf(snapshotOf([], [menuItem("x", { addonId: otherId, scope: "global" })])),
    );

    expect(entries[0]?.label).toBe("notes: x");
  });

  it("drops thread items without a thread and unavailable conditional ones", () => {
    const snapshot = snapshotOf(
      [],
      [menuItem("t"), menuItem("c", { conditional: true }), menuItem("g", { scope: "global" })],
    );

    expect(
      addonMenuEntries("e", contextOf(snapshot, { hasThread: false })).map((entry) => entry.key),
    ).toEqual(["e|deploys|g"]);

    expect(addonMenuEntries("e", contextOf(snapshot)).map((entry) => entry.key)).toEqual([
      "e|deploys|t",
      "e|deploys|g",
    ]);

    expect(
      addonMenuEntries(
        "e",
        contextOf(snapshot, {
          projection: projectionOf([{ addonId, kind: "menu", id: "c" }]),
        }),
      ).map((entry) => entry.key),
    ).toEqual(["e|deploys|t", "e|deploys|c", "e|deploys|g"]);
  });

  it("disables write items for a read-only session instead of hiding them", () => {
    const snapshot = snapshotOf([], [menuItem("w", { access: "write", scope: "global" })]);

    expect(addonMenuEntries("e", contextOf(snapshot, { canWrite: false }))[0]?.enabled).toBe(false);
    expect(addonMenuEntries("e", contextOf(snapshot))[0]?.enabled).toBe(true);
  });
});

describe("menu keys", () => {
  it("round-trips, including an item id with bars", () => {
    const key = addonMenuKey("env-1", "deploys", "a|b|c");

    expect(parseAddonMenuKey(key)).toEqual({
      environmentId: "env-1",
      addonId: "deploys",
      itemId: "a|b|c",
    });
  });

  it("rejects keys without all three parts", () => {
    for (const key of ["", "env", "env|deploys", "env|deploys|", "|deploys|x", "env||x"]) {
      expect(parseAddonMenuKey(key), key).toBeNull();
    }
  });
});
