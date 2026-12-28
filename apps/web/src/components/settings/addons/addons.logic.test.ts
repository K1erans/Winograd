import {
  AddonId,
  type AddonContributions,
  type AddonLoadState,
  type AddonLogLine,
  type AddonSettingValue,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  addonContributionSummary,
  addonStateView,
  secretClear,
  secretReplacement,
  booleanValue,
  numberValue,
  stringValue,
  settingChange,
  settingValue,
  sortedLogLines,
} from "./addons.logic";

const id = (value: string) => AddonId.make(value);

const NOTHING: AddonContributions = {
  settings: 0,
  ops: 0,
  mcpTools: 0,
  rows: 0,
  views: 0,
  commands: 0,
  desktopMenu: 0,
  schedules: 0,
  hooks: [],
  providers: 0,
  css: false,
};

const setting = (
  field: AddonSettingValue["field"],
  value: AddonSettingValue["value"],
  extra: Partial<AddonSettingValue> = {},
): AddonSettingValue => ({ key: "radius", field, value, ...extra });

describe("addonStateView", () => {
  it("labels the three states", () => {
    expect(addonStateView({ status: "active" })).toMatchObject({
      label: "Active",
      variant: "success",
      detail: null,
      runningLastGood: false,
    });

    expect(addonStateView({ status: "disabled" })).toMatchObject({
      label: "Disabled",
      variant: "outline",
    });
  });

  it("shows an error's message and line", () => {
    const state: AddonLoadState = {
      status: "error",
      phase: "parse",
      message: "Unexpected token",
      line: 12,
    };

    expect(addonStateView(state)).toEqual({
      label: "Error",
      variant: "error",
      detail: "Line 12: Unexpected token",
      runningLastGood: false,
    });

    expect(
      addonStateView({ status: "error", phase: "load", message: "Unexpected token" }).detail,
    ).toBe("Unexpected token");
  });

  it("says when the last good version keeps running", () => {
    const view = addonStateView({
      status: "error",
      phase: "load",
      message: "boom",
      activeVersion: "abc123",
    });

    expect(view.runningLastGood).toBe(true);
    expect(view.detail).toBe("boom");
  });
});

describe("addonContributionSummary", () => {
  it("is empty for an add-on that contributes nothing", () => {
    expect(addonContributionSummary(NOTHING)).toEqual([]);
  });

  it("counts what it has, with plurals", () => {
    expect(
      addonContributionSummary({
        ...NOTHING,
        settings: 1,
        ops: 2,
        mcpTools: 1,
        rows: 3,
        views: 1,
        commands: 2,
        desktopMenu: 1,
        schedules: 1,
        providers: 2,
        hooks: ["onEvent", "beforeTurnSend"],
        css: true,
      }),
    ).toEqual([
      "1 setting",
      "2 ops",
      "1 MCP tool",
      "3 rows",
      "1 view",
      "2 commands",
      "1 menu item",
      "1 schedule",
      "2 providers",
      "Hooks: onEvent, beforeTurnSend",
      "CSS",
    ]);
  });
});

describe("settingValue", () => {
  it("prefers the stored value, then the field's default, then an empty one", () => {
    const radius = { kind: "number", label: "Radius", default: 6 } as const;
    expect(settingValue(setting(radius, 10))).toBe(10);
    expect(settingValue(setting(radius, null))).toBe(6);
    expect(settingValue(setting({ kind: "number", label: "Radius" }, null))).toBeNull();
    expect(settingValue(setting({ kind: "text", label: "Name" }, null))).toBe("");
    expect(settingValue(setting({ kind: "boolean", label: "On" }, null))).toBe(false);
    expect(
      settingValue(setting({ kind: "select", label: "Pick", options: ["a"] }, null)),
    ).toBeNull();
  });

  it("never reads a secret", () => {
    expect(
      settingValue(setting({ kind: "secret", label: "Key" }, null, { isSet: true })),
    ).toBeNull();
  });
});

describe("typed setting values", () => {
  it("reads each kind, falling back to an empty one", () => {
    expect(numberValue(setting({ kind: "number", label: "R" }, 4))).toBe(4);
    expect(numberValue(setting({ kind: "number", label: "R" }, null))).toBeNull();
    expect(stringValue(setting({ kind: "text", label: "N" }, "hi"))).toBe("hi");
    expect(stringValue(setting({ kind: "text", label: "N" }, null))).toBe("");
    expect(booleanValue(setting({ kind: "boolean", label: "B", default: true }, null))).toBe(true);
    expect(booleanValue(setting({ kind: "boolean", label: "B" }, false))).toBe(false);
  });
});

describe("settingChange", () => {
  const radius = setting({ kind: "number", label: "Radius", min: 0, max: 20 }, 6);

  it("builds a one-key patch when the value changed", () => {
    expect(settingChange(id("compact-workspace"), radius, 8)).toEqual({
      id: "compact-workspace",
      values: { radius: 8 },
    });
  });

  it("returns null when nothing changed or the number is not usable", () => {
    expect(settingChange(id("compact-workspace"), radius, 6)).toBeNull();
    expect(settingChange(id("compact-workspace"), radius, null)).toBeNull();
    expect(settingChange(id("compact-workspace"), radius, Number.NaN)).toBeNull();
  });

  it("sends a cleared text field as an empty string", () => {
    const name = setting({ kind: "text", label: "Name" }, "x", { key: "name" });
    expect(settingChange(id("a"), name, "")).toEqual({ id: "a", values: { name: "" } });
  });
});

describe("secret changes", () => {
  it("replaces with what was typed, keeps the whitespace, and ignores an empty box", () => {
    expect(secretReplacement(id("deploy-watcher"), "apiKey", " k e y ")).toEqual({
      id: "deploy-watcher",
      values: {},
      secrets: { apiKey: " k e y " },
    });

    expect(secretReplacement(id("deploy-watcher"), "apiKey", "")).toBeNull();
  });

  it("clears with null", () => {
    expect(secretClear(id("deploy-watcher"), "apiKey")).toEqual({
      id: "deploy-watcher",
      values: {},
      secrets: { apiKey: null },
    });
  });
});

describe("sortedLogLines", () => {
  const line = (at: string, message: string): AddonLogLine => ({
    at,
    level: "info",
    message,
    source: "load",
  });

  it("puts the newest last without changing its input", () => {
    const input = [line("2026-12-07T10:00:02.000Z", "c"), line("2026-12-07T10:00:00.000Z", "a")];
    expect(sortedLogLines(input).map((entry) => entry.message)).toEqual(["a", "c"]);
    expect(new Set(sortedLogLines(input).map((entry) => entry.key)).size).toBe(2);
    expect(input[0]?.message).toBe("c");
    expect(sortedLogLines([])).toEqual([]);
  });

  it("keeps equal times in the order given", () => {
    const at = "2026-12-07T10:00:00.000Z";
    expect(sortedLogLines([line(at, "x"), line(at, "y")]).map((entry) => entry.message)).toEqual([
      "x",
      "y",
    ]);
  });
});
