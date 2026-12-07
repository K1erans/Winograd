import type { PreviewAnnotationPayload } from "@t3tools/contracts";
import * as Predicate from "effect/Predicate";
import { expect, it, vi } from "vite-plus/test";

import {
  ANNOTATION_VOICE_EVENT_CHANNEL,
  ANNOTATION_VOICE_STATE_CHANNEL,
  ELEMENT_PICKED_CHANNEL,
  START_PICK_CHANNEL,
} from "./GuestProtocol.ts";
import "./PickPreload.ts";

const ipcListeners = vi.hoisted(() => new Map<string, Array<(...args: unknown[]) => void>>());
const ipcSend = vi.hoisted(() => ({ calls: new Array<Array<unknown>>() }));

/** The page shares the preload's world, so it can hand back any value at all. */
type PageReport =
  | string
  | number
  | boolean
  | null
  | undefined
  | (() => string)
  | ReadonlyArray<PageReport>
  | { readonly [key: string]: PageReport };

const pageElementContext = vi.hoisted(() => vi.fn(async (): Promise<PageReport> => null));

vi.mock("electron", () => ({
  ipcRenderer: {
    on: (channel: string, listener: (...args: unknown[]) => void) => {
      ipcListeners.set(channel, [...(ipcListeners.get(channel) ?? []), listener]);
    },
    off: () => {},
    send: (...args: unknown[]) => {
      ipcSend.calls.push(args);
    },
    invoke: async () => undefined,
  },
}));

vi.mock("./PageWorldBridge.ts", () => ({ pageWorld: { elementContext: pageElementContext } }));

const startAnnotation = (): ShadowRoot => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  // jsdom has no popover API.
  HTMLElement.prototype.showPopover ??= () => {};

  HTMLElement.prototype.hidePopover ??= () => {};

  // jsdom has no adoptedStyleSheets.
  for (const target of [Document.prototype, ShadowRoot.prototype]) {
    if (!("adoptedStyleSheets" in target)) {
      Object.defineProperty(target, "adoptedStyleSheets", { value: [], writable: true });
    }
  }

  using attachShadow = vi.spyOn(Element.prototype, "attachShadow");

  for (const listener of ipcListeners.get(START_PICK_CHANNEL) ?? []) listener({}, undefined, false);
  const shadowRoot = attachShadow.mock.results[0]?.value;

  if (!(shadowRoot instanceof ShadowRoot)) throw new Error("annotation overlay did not start");

  return shadowRoot;
};

const pickAndAttach = async (element: Element) => {
  ipcSend.calls.length = 0;
  document.elementsFromPoint = () => [element];
  using listeners = vi.spyOn(HTMLButtonElement.prototype, "addEventListener");
  const shadowRoot = startAnnotation();
  element.dispatchEvent(
    new PointerEvent("pointerdown", { button: 0, clientX: 100, clientY: 100, bubbles: true }),
  );

  const attach = Array.from(shadowRoot.querySelectorAll("button")).find(
    (button) => button.textContent === "Attach",
  );

  const listenerIndex = listeners.mock.contexts.findIndex(
    (target, index) => target === attach && listeners.mock.calls[index]?.[0] === "click",
  );

  const listener = listeners.mock.calls[listenerIndex]?.[1];

  if (!attach || !Predicate.isFunction(listener)) throw new Error("Attach listener not found");
  // The DOM test environment has no native input source.
  // SAFETY: the Attach click handler reads only `isTrusted`.
  listener.call(attach, { isTrusted: true } as MouseEvent);

  await vi.waitFor(() =>
    expect(ipcSend.calls.some(([channel]) => channel === ELEMENT_PICKED_CHANNEL)).toBe(true),
  );

  const [, annotation] =
    ipcSend.calls.find(([channel]) => channel === ELEMENT_PICKED_CHANNEL) ?? [];

  // SAFETY: the preload sends a PreviewAnnotationPayload on ELEMENT_PICKED_CHANNEL.
  return (annotation as PreviewAnnotationPayload | undefined)?.elements[0]?.element;
};

it("starts on pages that require Trusted Types", () => {
  using _innerHTML = vi.spyOn(Element.prototype, "innerHTML", "set").mockImplementation(() => {
    throw new TypeError("This document requires 'TrustedHTML' assignment.");
  });

  const shadowRoot = startAnnotation();

  expect(
    shadowRoot.querySelector('button[aria-label="Expand annotation editor"] svg path'),
  ).not.toBeNull();
});

it("keeps a stroke when a tool key is pressed mid-drag", () => {
  const shadowRoot = startAnnotation();

  const key = (value: string) =>
    document.body.dispatchEvent(
      new KeyboardEvent("keydown", { key: value, bubbles: true, composed: true }),
    );

  const pointer = (type: string, at: number) =>
    document.body.dispatchEvent(
      new PointerEvent(type, { button: 0, clientX: at, clientY: at, bubbles: true }),
    );

  key("d");
  pointer("pointerdown", 10);
  pointer("pointermove", 40);
  key("e");
  pointer("pointerup", 40);

  const attach = Array.from(shadowRoot.querySelectorAll("button")).find(
    (button) => button.textContent === "Attach",
  );

  expect(attach?.disabled).toBe(false);
  expect(document.documentElement.getAttribute("data-t3code-annotation-tool")).toBe("draw");
});

it("asks once to stop a recording that a submission is waiting on", () => {
  ipcSend.calls.length = 0;
  const card = document.body.appendChild(document.createElement("div"));
  document.elementsFromPoint = () => [card];
  using listeners = vi.spyOn(HTMLButtonElement.prototype, "addEventListener");
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  using attachShadow = vi.spyOn(Element.prototype, "attachShadow");
  const voice = { sessionId: "voice-1", shortcuts: [] };

  for (const listener of ipcListeners.get(START_PICK_CHANNEL) ?? [])
    listener({}, undefined, false, voice);
  // SAFETY: starting the annotation attaches its overlay's shadow root first.
  const shadowRoot = attachShadow.mock.results[0]?.value as ShadowRoot;

  const recording = (level: number) => {
    for (const listener of ipcListeners.get(ANNOTATION_VOICE_STATE_CHANNEL) ?? []) {
      listener(
        {},
        {
          tabId: "tab",
          sessionId: "voice-1",
          available: true,
          phase: "recording",
          status: null,
          errorAction: null,
          preview: null,
          level,
          shortcutLabel: null,
          freezesEditor: true,
          blocksSubmission: true,
          draft: null,
        },
      );
    }
  };

  card.dispatchEvent(
    new PointerEvent("pointerdown", { button: 0, clientX: 100, clientY: 100, bubbles: true }),
  );
  recording(0.1);

  const attach = Array.from(shadowRoot.querySelectorAll("button")).find(
    (button) => button.textContent === "Attach",
  );

  const listenerIndex = listeners.mock.contexts.findIndex(
    (target, index) => target === attach && listeners.mock.calls[index]?.[0] === "click",
  );

  const listener = listeners.mock.calls[listenerIndex]?.[1];

  if (!attach || !Predicate.isFunction(listener)) throw new Error("Attach listener not found");
  // SAFETY: the Attach click handler reads only `isTrusted`.
  listener.call(attach, { isTrusted: true } as MouseEvent);
  recording(0.2);
  recording(0.3);

  // SAFETY: every voice event the preload sends names its action.
  const stops = ipcSend.calls.filter(
    ([channel, event]) =>
      channel === ANNOTATION_VOICE_EVENT_CHANNEL &&
      Predicate.hasProperty(event, "action") &&
      event.action === "stop",
  );

  expect(stops).toHaveLength(1);
});

it("keeps the tool while typing a tool key in the comment", () => {
  const shadowRoot = startAnnotation();
  const comment = shadowRoot.querySelector("textarea");

  if (!comment) throw new Error("comment textarea not found");

  comment.focus();
  comment.dispatchEvent(new KeyboardEvent("keydown", { key: "r", bubbles: true, composed: true }));

  expect(document.documentElement.getAttribute("data-t3code-annotation-tool")).toBe("select");
});

it("keeps only the well-typed fields of what the page reports about an element", async () => {
  pageElementContext.mockResolvedValueOnce({
    selector: { toString: () => "#object" },
    htmlPreview: "<button>Pay</button>",
    componentName: 7,
    styles: null,
    stack: [{ functionName: "Checkout", fileName: ["x"], lineNumber: "12", columnNumber: 4 }, 3],
  });
  const card = document.body.appendChild(document.createElement("div"));
  const element = await pickAndAttach(card);
  const frame = { functionName: "Checkout", fileName: null, lineNumber: null, columnNumber: 4 };
  expect(element).toMatchObject({
    selector: null,
    htmlPreview: "<button>Pay</button>",
    componentName: null,
    styles: "",
    source: frame,
    stack: [frame, { functionName: null, fileName: null, lineNumber: null, columnNumber: null }],
  });
});

it("records an opened file's markup without its asset token when element context is unavailable", async () => {
  const token = `eyJ2IjoxfQ.${"c2ln-_".repeat(7)}0`;
  using _restore = { [Symbol.dispose]: () => history.replaceState(null, "", "/") };
  history.replaceState(null, "", `/api/assets/${token}/site/index.html`);
  pageElementContext.mockResolvedValueOnce(null);
  const card = document.body.appendChild(document.createElement("img"));
  card.setAttribute("src", `${location.origin}/api/assets/${token}/site/logo.png`);
  const element = await pickAndAttach(card);
  expect(element).toMatchObject({
    htmlPreview: `<img src="${location.origin}/api/assets/site/logo.png">`,
  });
});

it("records an opened file's page without its signed asset token", async () => {
  const token = `eyJ2IjoxfQ.${"c2ln-_".repeat(7)}0`;
  using _restore = { [Symbol.dispose]: () => history.replaceState(null, "", "/") };
  history.replaceState(null, "", `/api/assets/${token}/site/index.html`);
  const asset = (path: string) => `${location.origin}/api/assets/${token}/site/${path}`;

  const frame = {
    functionName: "render",
    fileName: asset("app.js"),
    lineNumber: 1,
    columnNumber: 2,
  };

  pageElementContext.mockResolvedValueOnce({
    selector: "#card",
    htmlPreview: `<img src="${asset("logo.png")}">`,
    componentName: null,
    styles: `background-image: url("${asset("bg.png")}");`,
    stack: [frame],
  });
  const card = document.body.appendChild(document.createElement("div"));
  const element = await pickAndAttach(card);

  const [, annotation] =
    ipcSend.calls.find(([channel]) => channel === ELEMENT_PICKED_CHANNEL) ?? [];

  const page = (path: string) => `${location.origin}/api/assets/site/${path}`;
  const cleanFrame = { ...frame, fileName: page("app.js") };
  // SAFETY: the preload sends a PreviewAnnotationPayload on ELEMENT_PICKED_CHANNEL, and this find matched that channel.
  expect((annotation as PreviewAnnotationPayload).pageUrl).toBe(page("index.html"));
  expect(element).toMatchObject({
    pageUrl: page("index.html"),
    htmlPreview: `<img src="${page("logo.png")}">`,
    styles: `background-image: url("${page("bg.png")}");`,
    source: cleanFrame,
    stack: [cleanFrame],
  });
});

it("records a picked selector without the asset token CSS.escape wrote into it", async () => {
  const token = `eyJ2IjoxfQ.${"c2ln-_".repeat(7)}0`;
  const id = (path: string) => `${location.origin}/api/assets/${path}`;
  pageElementContext.mockResolvedValueOnce({
    selector: `#${CSS.escape(id(`${token}/logo.png`))} > [alt="${CSS.escape(`/api/assets/${token}/a`)}"]`,
    htmlPreview: "",
    componentName: null,
    styles: "",
    stack: [],
  });
  const card = document.body.appendChild(document.createElement("div"));
  expect((await pickAndAttach(card))?.selector).toBe(
    `#${CSS.escape(id("logo.png"))} > [alt="${CSS.escape("/api/assets/a")}"]`,
  );
});
