import { describe, expect, it } from "vite-plus/test";
import { recordingKeysAreSensitive } from "./RecordingInput.ts";

interface FakeActiveElement {
  readonly tagName?: string;
  readonly getAttribute?: (qualifiedName: string) => string | null;
  readonly shadowRoot?: { readonly activeElement: FakeActiveElement | null } | null;
}

describe("recording key privacy", () => {
  const field = (type: string): FakeActiveElement => ({
    tagName: "INPUT",
    getAttribute: () => type,
  });

  const sensitive = (activeElement: FakeActiveElement) => {
    // SAFETY: recordingKeysAreSensitive only reads activeElement, shadowRoot, tagName, and getAttribute.
    const fakeDocument = { activeElement } as Document;

    return recordingKeysAreSensitive(fakeDocument);
  };

  it("excludes password fields and their shadow-root focus", () => {
    expect(sensitive(field("password"))).toBe(true);
    expect(sensitive({ shadowRoot: { activeElement: field("password") } })).toBe(true);
    expect(sensitive(field("text"))).toBe(false);
  });
  it("excludes iframe focus whose field cannot be inspected", () => {
    expect(sensitive({ tagName: "IFRAME" })).toBe(true);
    expect(sensitive({ tagName: "SECRET-FIELD" })).toBe(true);
  });
});
