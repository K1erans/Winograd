import * as NodeAssert from "node:assert/strict";
import { describe, it } from "vite-plus/test";

import {
  buildCodexAdditionalContext,
  CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
  codexProjectContextEntries,
} from "./CodexDeveloperInstructions.ts";

describe("buildCodexAdditionalContext", () => {
  describe.each([
    { model: "custom-model", modelName: "Custom 🦊 Model", reasoningEffort: "xhigh" },
  ])("with runtime $model", (runtime) => {
    it.each([{ browser: true, device: true }])(
      "keeps every entry within Codex's per-entry cap with tools %j",
      (availability) => {
        const context = buildCodexAdditionalContext(runtime, availability);

        for (const [key, entry] of Object.entries(context)) {
          // Codex counts ceil(UTF-8 bytes / 4) tokens, excluding keys and wrappers.
          const bytes = Buffer.byteLength(entry.value, "utf8");
          const limit = CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES;
          NodeAssert.ok(
            bytes <= limit,
            `${key}: ${bytes} UTF-8 bytes exceeds Codex's ${limit}-byte per-entry cap by ${bytes - limit} bytes; split the instructions into separate entries to avoid silent truncation`,
          );
        }
      },
    );
  });
});

describe("codexProjectContextEntries", () => {
  it("splits long project instructions into ordered entries under Codex's cap", () => {
    const line = "Prefer small, reviewable changes over sweeping rewrites. ".repeat(10);
    const text = Array.from({ length: 30 }, (_, index) => `${index}: ${line}`).join("\n");
    const entries = codexProjectContextEntries(text) ?? {};
    const keys = Object.keys(entries);

    NodeAssert.ok(keys.length > 1);
    NodeAssert.deepEqual(keys, keys.toSorted());

    for (const entry of Object.values(entries)) {
      NodeAssert.ok(
        new TextEncoder().encode(entry.value).length <= CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
      );
    }

    NodeAssert.equal(
      Object.values(entries)
        .map((entry) => entry.value)
        .join(""),
      text,
    );
  });

  it("cuts a single line longer than the cap", () => {
    const entries = codexProjectContextEntries("é".repeat(5000)) ?? {};

    NodeAssert.equal(Object.keys(entries).length, 3);
    NodeAssert.equal(
      Object.values(entries)
        .map((entry) => entry.value)
        .join(""),
      "é".repeat(5000),
    );
  });

  it("adds nothing for a project without instructions or context", () => {
    NodeAssert.equal(codexProjectContextEntries(""), undefined);
  });
});
