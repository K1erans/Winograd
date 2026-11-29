import type { ProviderOptionDescriptor } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { buildTraitsTriggerDisplay, getDescriptorStringValue } from "./modelTraits.ts";

describe("buildTraitsTriggerDisplay", () => {
  it.each([
    { currentValue: undefined, defaultValue: undefined, value: null, label: "Thinking" },
    { currentValue: undefined, defaultValue: "high", value: "high", label: "High" },
    { currentValue: "low", defaultValue: undefined, value: "low", label: "Low" },
    { currentValue: "max", defaultValue: "high", value: "max", label: "Max" },
    { id: "effort", currentValue: undefined, defaultValue: undefined, value: null, label: "" },
  ])("labels Pi thinking without inventing a selection: $label ($value)", (input) => {
    const descriptor: Extract<ProviderOptionDescriptor, { type: "select" }> = input.currentValue
      ? {
          id: input.id ?? "thinking",
          label: "Thinking",
          type: "select",
          options: ["low", "high", "max"].map((id) =>
            id === input.defaultValue
              ? { id, label: id[0]!.toUpperCase() + id.slice(1), isDefault: true }
              : { id, label: id[0]!.toUpperCase() + id.slice(1) },
          ),
          currentValue: input.currentValue,
        }
      : {
          id: input.id ?? "thinking",
          label: "Thinking",
          type: "select",
          options: ["low", "high", "max"].map((id) =>
            id === input.defaultValue
              ? { id, label: id[0]!.toUpperCase() + id.slice(1), isDefault: true }
              : { id, label: id[0]!.toUpperCase() + id.slice(1) },
          ),
        };

    expect(
      buildTraitsTriggerDisplay({
        descriptors: [descriptor],
        primarySelectDescriptorId: descriptor.id,
        ultrathinkPromptControlled: false,
      }).label,
    ).toBe(input.label);
    expect(getDescriptorStringValue(descriptor)).toBe(input.value);
  });
});
