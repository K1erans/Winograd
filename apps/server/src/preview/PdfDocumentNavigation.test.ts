import type { CDPSession } from "playwright-core";
import { describe, expect, it, vi } from "vite-plus/test";

import { installPdfDocumentNavigation } from "./PdfDocumentNavigation.ts";

const source = "https://environment.test/api/assets/signed-token/files/Study%20guide.PDF";

// Test doubles name only the CDP members a scenario calls; their methods return whatever it needs.
type Double<T> = {
  readonly [K in keyof T]?: T[K] extends (...args: never) => void
    ? (...args: never) => void
    : Double<T[K]>;
};

// SAFETY: the navigation handler calls only send and on, which the double implements.
const fake = <T>(value: Double<T>): T => value as T;

// The Fetch command fields these tests read; the double records whatever the handler sends.
type FetchCommandParams = { readonly requestId?: string; readonly body?: string };

function fixture(nativePdfViewer = false) {
  const completed = Promise.withResolvers<{ method: string; params: FetchCommandParams }>();

  let paused: (event: {
    requestId: string;
    frameId: string;
    request: { url: string; method: string };
    responseStatusCode: number;
    responseHeaders: Array<{ name: string; value: string }>;
  }) => void = () => {
    throw new Error("Navigation handler was not installed");
  };

  const send = vi.fn(async (method: string, params: FetchCommandParams = {}) => {
    if (method === "Runtime.evaluate") return { result: { value: nativePdfViewer } };

    if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "main" } } };

    if (
      method === "Fetch.fulfillRequest" ||
      method === "Fetch.continueRequest" ||
      method === "Fetch.failRequest"
    ) {
      completed.resolve({ method, params });
    }

    return {};
  });

  const cdp = fake<CDPSession>({
    send,
    on: (_name: string, listener: typeof paused) => {
      paused = listener;
    },
  });

  return {
    cdp,
    send,
    navigate: (
      url = source,
      frameId = "main",
      method = "GET",
      status = 200,
      contentType = "application/pdf",
    ) => {
      paused({
        requestId: "request-1",
        frameId,
        request: { url, method },
        responseStatusCode: status,
        responseHeaders: [{ name: "Content-Type", value: contentType }],
      });

      return completed.promise;
    },
  };
}

describe("PDF document navigation", () => {
  it("escapes filenames in the browser document", async () => {
    const test = fixture();
    await installPdfDocumentNavigation(test.cdp, { handleAuthRequests: false });

    const result = await test.navigate(
      "https://environment.test/api/assets/token/%3Cscript%3E.pdf",
    );

    expect(Buffer.from(String(result.params.body), "base64").toString()).toContain(
      "<title>&lt;script>.pdf</title>",
    );
  });

  it("resumes navigation when committing the document fails", async () => {
    const test = fixture();
    await installPdfDocumentNavigation(test.cdp, { handleAuthRequests: false });
    test.send.mockRejectedValueOnce(new Error("Tab closed"));
    expect(await test.navigate()).toEqual({
      method: "Fetch.continueRequest",
      params: { requestId: "request-1" },
    });
  });
});
