import { DEFAULT_SERVER_SETTINGS, ProjectId, type ServerSettings } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  draftRuntimeModeLimitsInstance,
  draftSupportedRuntimeModes,
  projectThreadRuntimeMode,
  resolveCompatibleRuntimeMode,
  resolveRuntimeModeOptions,
  runtimeModeOptions,
} from "./runtimeModeConfig";

describe("draftSupportedRuntimeModes", () => {
  const supervisedOnly = {
    instanceId: "fx",
    supportedRuntimeModes: ["approval-required"],
  } as const;

  const noAuto = {
    instanceId: "muse",
    supportedRuntimeModes: ["approval-required", "full-access"],
  } as const;

  const everyMode = { instanceId: "codex" };
  const providers = [supervisedOnly, noAuto, everyMode];

  it.each([
    { label: "one provider that supports it", selections: [supervisedOnly, noAuto] },
    { label: "a provider that reports no modes", selections: [supervisedOnly, everyMode] },
  ])("shows Full access when a multi-model draft includes $label", ({ selections }) => {
    const modes = draftSupportedRuntimeModes(
      supervisedOnly.supportedRuntimeModes,
      selections,
      providers,
    );

    expect(resolveCompatibleRuntimeMode("full-access", modes).mode).toBe("full-access");
  });

  it("falls back only when no selected provider can run the mode", () => {
    const modes = draftSupportedRuntimeModes(undefined, [supervisedOnly, noAuto], providers);
    expect(resolveCompatibleRuntimeMode("auto", modes).mode).toBe("approval-required");
  });
});

describe("draftRuntimeModeLimitsInstance", () => {
  const claude = { instanceId: "claude" };
  const codex = { instanceId: "codex" };

  it.each([
    { label: "no multi-model selection", selections: null, expected: "active" },
    { label: "an empty multi-model selection", selections: [], expected: "active" },
    { label: "one selected model", selections: [claude], expected: "claude" },
    { label: "models that share one provider", selections: [claude, claude], expected: "claude" },
    { label: "models on different providers", selections: [claude, codex], expected: undefined },
  ])("checks the limits of the provider every thread uses: $label", ({ selections, expected }) => {
    expect(draftRuntimeModeLimitsInstance("active", selections)).toBe(expected);
  });
});

describe("resolveRuntimeModeOptions", () => {
  it("keeps a mode the provider cannot run in this folder listed, disabled with the reason", () => {
    const options = resolveRuntimeModeOptions(runtimeModeOptions, undefined, undefined, [
      { mode: "auto", reason: "project-settings" },
    ]);

    expect(options.map((option) => [option.mode, option.disabledReason])).toEqual([
      ["approval-required", undefined],
      ["auto-accept-edits", undefined],
      ["auto", "This project's Claude settings turn auto mode off."],
      ["full-access", undefined],
    ]);
  });
});

describe("projectThreadRuntimeMode", () => {
  const projectId = ProjectId.make("alpha");

  const settingsWith = (
    defaultRuntimeMode: ServerSettings["defaultRuntimeMode"],
    override?: ServerSettings["defaultRuntimeMode"],
  ): ServerSettings => ({
    ...DEFAULT_SERVER_SETTINGS,
    defaultRuntimeMode,
    projectSettingsOverrides:
      override === undefined ? {} : { [projectId]: { defaultRuntimeMode: override } },
  });

  const run = (
    settings: ServerSettings,
    supportedRuntimeModes?: Parameters<typeof projectThreadRuntimeMode>[0]["supportedRuntimeModes"],
    maxRuntimeMode?: "approval-required" | "auto-accept-edits" | "auto" | "full-access",
  ) =>
    projectThreadRuntimeMode({
      settings,
      projectId,
      supportedRuntimeModes,
      managedPolicy:
        maxRuntimeMode === undefined
          ? undefined
          : { organization: "Acme", lockedSettings: [], limits: { maxRuntimeMode } },
    });

  it("uses the global default when the project sets none", () => {
    expect(run(settingsWith("auto-accept-edits"))).toBe("auto-accept-edits");
  });

  it("lets the project override win over the global default", () => {
    expect(run(settingsWith("full-access", "approval-required"))).toBe("approval-required");
  });

  it("narrows an unsupported mode to what the provider supports", () => {
    expect(run(settingsWith("auto"), ["approval-required", "full-access"])).toBe(
      "approval-required",
    );
  });

  it("clamps to the managed ceiling", () => {
    expect(run(settingsWith("full-access"), undefined, "auto-accept-edits")).toBe(
      "auto-accept-edits",
    );
  });
});
