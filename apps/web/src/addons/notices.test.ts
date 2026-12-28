import {
  AddonId,
  type AddonCatalogEntry,
  type AddonSnapshot,
  type AddonTurnNotice,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("../components/ui/toast", () => ({ toastManager: { add: vi.fn() } }));

vi.mock("./state", () => ({ addonEnvironment: {} }));

vi.mock("../rpc/atomRegistry", () => ({ appAtomRegistry: {} }));

import { addonsGuardTurns, makeAddonNoticeFilter } from "./notices";

const notice = (at: string, overrides: Partial<AddonTurnNotice> = {}): AddonTurnNotice => ({
  addonId: AddonId.make("guard"),
  addonName: "Guard",
  kind: "rewritten",
  at,
  ...overrides,
});

describe("makeAddonNoticeFilter", () => {
  it("treats what a thread holds when first shown as history, then shows each new notice once", () => {
    const filter = makeAddonNoticeFilter();
    const old = notice("2026-12-07T10:00:00.000Z");
    const first = notice("2026-12-07T10:01:00.000Z", { kind: "timed-out" });
    const second = notice("2026-12-07T10:02:00.000Z", { kind: "blocked", reason: "On main" });

    expect(filter({ threadKey: "e|a", notices: [old] })).toEqual([]);
    expect(filter({ threadKey: "e|a", notices: [old] })).toEqual([]);
    expect(filter({ threadKey: "e|a", notices: [second, first, old] })).toEqual([first, second]);
    expect(filter({ threadKey: "e|a", notices: [second, first, old] })).toEqual([]);
  });

  it("does not repeat notices after leaving a thread and coming back", () => {
    const filter = makeAddonNoticeFilter();
    const seen = notice("2026-12-07T10:00:00.000Z");
    const missed = notice("2026-12-07T10:01:00.000Z");

    filter({ threadKey: "e|a", notices: [] });
    expect(filter({ threadKey: "e|a", notices: [seen] })).toEqual([seen]);
    expect(filter(null)).toEqual([]);
    expect(filter({ threadKey: "e|b", notices: [seen] })).toEqual([]);
    expect(filter({ threadKey: "e|a", notices: [missed, seen] })).toEqual([]);
    expect(filter({ threadKey: "e|a", notices: [missed, seen] })).toEqual([]);
  });

  it("keeps two add-ons' notices at the same moment apart", () => {
    const filter = makeAddonNoticeFilter();
    const at = "2026-12-07T10:00:00.000Z";
    const other = notice(at, { addonId: AddonId.make("other"), addonName: "Other" });

    filter({ threadKey: "e|a", notices: [] });
    expect(filter({ threadKey: "e|a", notices: [other, notice(at)] })).toHaveLength(2);
  });
});

describe("addonsGuardTurns", () => {
  const contributes = (hooks: AddonCatalogEntry["contributes"]["hooks"]) =>
    // SAFETY: addonsGuardTurns reads only the hooks of what an add-on contributes.
    ({ hooks }) as AddonCatalogEntry["contributes"];

  const entry = (overrides: Partial<AddonCatalogEntry> = {}) =>
    // SAFETY: addonsGuardTurns reads only enabled, state and contributes.hooks.
    ({
      enabled: true,
      state: { status: "active" },
      contributes: contributes(["beforeTurnSend"]),
      ...overrides,
    }) as AddonCatalogEntry;

  const snapshot = (
    addons: AddonCatalogEntry[],
    availability: AddonSnapshot["availability"] = "on",
  ): AddonSnapshot => ({
    availability,
    addons,
    styles: [],
    settings: [],
    rows: [],
    views: [],
    commands: [],
    desktopMenu: [],
  });

  it("is on only while a running add-on has a beforeTurnSend hook", () => {
    expect(addonsGuardTurns(null)).toBe(false);
    expect(addonsGuardTurns(snapshot([entry()]))).toBe(true);
    expect(addonsGuardTurns(snapshot([entry()], "off-by-setting"))).toBe(false);
    expect(addonsGuardTurns(snapshot([entry({ enabled: false })]))).toBe(false);
    expect(addonsGuardTurns(snapshot([entry({ contributes: contributes(["onEvent"]) })]))).toBe(
      false,
    );
    expect(
      addonsGuardTurns(
        snapshot([entry({ state: { status: "error", phase: "load", message: "x" } })]),
      ),
    ).toBe(false);
    expect(
      addonsGuardTurns(
        snapshot([
          entry({ state: { status: "error", phase: "load", message: "x", activeVersion: "abc" } }),
        ]),
      ),
    ).toBe(true);
  });
});
