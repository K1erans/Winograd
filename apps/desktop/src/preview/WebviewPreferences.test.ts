import { describe, expect, it } from "vite-plus/test";

import { PREVIEW_WEBVIEW_PREFERENCES } from "./WebviewPreferences.ts";

function parseWebPreferences(input: string): ReadonlyMap<string, string | undefined> {
  const out = new Map<string, string | undefined>();

  for (const pair of input.split(",")) {
    if (pair !== pair.trim()) {
      out.set(pair, pair.split("=")[1]);
      continue;
    }

    const [key, value] = pair.split("=");

    if (!key) continue;
    out.set(key, value);
  }

  return out;
}

describe("PREVIEW_WEBVIEW_PREFERENCES", () => {
  const parsed = parseWebPreferences(PREVIEW_WEBVIEW_PREFERENCES);

  it("uses canonical JS-boolean string literals (not yes/no, on/off, 1/0)", () => {
    for (const value of parsed.values()) {
      expect(value).toMatch(/^(true|false)$/);
    }
  });

  it("keeps the page out of the picker preload's JavaScript world", () => {
    expect(parsed.get("contextIsolation")).toBe("true");
  });

  it("keeps the renderer sandbox enabled (so the page cannot reach Node APIs)", () => {
    expect(parsed.get("sandbox")).toBe("true");
  });
});
