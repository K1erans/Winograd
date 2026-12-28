import { describe, expect, it } from "vite-plus/test";

import type * as Schema from "effect/Schema";

import {
  addonViewDocument,
  makeAddonViewGestureGate,
  makeAddonViewHost,
  type AddonViewContext,
  type AddonViewHostMessage,
  type AddonViewOpResult,
} from "./addonView.ts";

const context: AddonViewContext = {
  addonId: "deploy-watcher",
  viewId: "logs",
  slot: "right-panel",
  threadId: "thread-1",
  theme: "dark",
  isDesktop: false,
};

const theme = {
  appearance: "dark" as const,
  variables: { "--background": "#000", "--foreground": "#fff", "--card": "#111" },
};

const ok = (data: Schema.Json): Promise<AddonViewOpResult> => Promise.resolve({ ok: true, data });

function setup(
  overrides: {
    callOp?: () => Promise<AddonViewOpResult>;
    gesture?: boolean;
  } = {},
) {
  const posted: Array<AddonViewHostMessage> = [];
  const calls: Array<{ name: string; input: Schema.Json | undefined }> = [];
  const results: Array<Promise<AddonViewOpResult>> = [];
  const effects: Array<readonly [string, string]> = [];

  // The host's reply is chained on the op's promise before the test awaits it, so awaiting them
  // all means every reply has been posted.
  const settled = () => Promise.all(results);

  const host = makeAddonViewHost({
    post: (message) => posted.push(message),
    context: () => context,
    callOp: (name, input) => {
      calls.push({ name, input });
      const result = overrides.callOp?.() ?? ok({ ok: true });
      results.push(result);

      return result;
    },
    toast: (message) => effects.push(["toast", message]),
    copy: (text) => effects.push(["copy", text]),
    openExternal: (url) => effects.push(["openExternal", url]),
    takeUserGesture: () => overrides.gesture ?? true,
  });

  const replies = () => posted.filter((message) => message.kind === "reply");

  return { host, posted, calls, effects, replies, settled };
}

describe("makeAddonViewHost", () => {
  it("holds props and theme until the frame is ready, then sends the latest", () => {
    const { host, posted } = setup();

    host.setProps({ branch: "a" });
    host.setProps({ branch: "b" });
    host.setTheme(theme);
    expect(posted).toEqual([]);

    host.receive({ winograd: 1, kind: "ready" });
    expect(posted).toEqual([
      {
        winograd: 1,
        kind: "theme",
        appearance: "dark",
        variables: { "--background": "#000", "--foreground": "#fff" },
      },
      { winograd: 1, kind: "props", props: { branch: "b" } },
    ]);

    host.setProps({ branch: "c" });
    expect(posted.at(-1)).toEqual({ winograd: 1, kind: "props", props: { branch: "c" } });
  });

  it("sends no props before the server has any", () => {
    const { host, posted } = setup();

    host.receive({ winograd: 1, kind: "ready" });
    expect(posted.filter((message) => message.kind === "props")).toEqual([]);
  });

  it("calls the op with its input and replies with the data", async () => {
    const { host, calls, replies, settled } = setup({ callOp: () => ok({ label: "green" }) });

    host.receive({ winograd: 1, id: 7, kind: "op", name: "recheck", input: { branch: "main" } });
    await settled();

    expect(calls).toEqual([{ name: "recheck", input: { branch: "main" } }]);
    expect(replies()).toEqual([
      { winograd: 1, kind: "reply", id: 7, ok: true, data: { label: "green" } },
    ]);
  });

  it("omits a missing input and replies null for an op that returns null", async () => {
    const { host, calls, replies, settled } = setup({ callOp: () => ok(null) });

    host.receive({ winograd: 1, id: 1, kind: "op", name: "poll" });
    await settled();

    expect(calls).toEqual([{ name: "poll", input: undefined }]);
    expect(replies()).toEqual([{ winograd: 1, kind: "reply", id: 1, ok: true, data: null }]);
  });

  it("rejects with the op's error message", async () => {
    const { host, replies, settled } = setup({
      callOp: () =>
        Promise.resolve({ ok: false, error: "Deploy Watcher's recheck needs write access." }),
    });

    host.receive({ winograd: 1, id: 2, kind: "op", name: "recheck", input: {} });
    await settled();

    expect(replies()).toEqual([
      {
        winograd: 1,
        kind: "reply",
        id: 2,
        ok: false,
        error: "Deploy Watcher's recheck needs write access.",
      },
    ]);
  });

  it("refuses malformed op requests without calling the op", async () => {
    const { host, calls, replies } = setup();

    host.receive({ winograd: 1, id: 1, kind: "op", name: "" });
    host.receive({ winograd: 1, id: 2, kind: "op", name: "   " });
    host.receive({ winograd: 1, id: 3, kind: "op", name: 42 });
    host.receive({ winograd: 1, id: 4, kind: "op", name: "x".repeat(500) });
    host.receive({ winograd: 1, id: 5, kind: "op", name: "big", input: "x".repeat(300 * 1024) });
    host.receive({ winograd: 1, id: 6, kind: "op", name: "nan", input: { when: Number.NaN } });

    expect(calls).toEqual([]);
    expect(replies().map((reply) => [reply.id, reply.ok])).toEqual([
      [1, false],
      [2, false],
      [3, false],
      [4, false],
      [5, false],
      [6, false],
    ]);
  });

  it("ignores messages that are not bridge requests", async () => {
    const { host, posted, calls } = setup();

    for (const data of [
      null,
      "ready",
      42,
      [],
      { kind: "op", id: 1, name: "recheck" },
      { winograd: 2, id: 1, kind: "op", name: "recheck" },
      { winograd: 1, id: -1, kind: "op", name: "recheck" },
      { winograd: 1, id: 1.5, kind: "op", name: "recheck" },
      { winograd: 1, id: "1", kind: "op", name: "recheck" },
      { winograd: 1, id: 1, kind: "eval", code: "alert(1)" },
      { jsonrpc: "2.0", id: 1, method: "tools/call" },
    ]) {
      host.receive(data);
    }

    expect(calls).toEqual([]);
    expect(posted).toEqual([]);
  });

  it("caps requests in flight", async () => {
    const waiting: Array<() => void> = [];

    const { host, calls, replies, settled } = setup({
      callOp: () =>
        new Promise((resolve) => {
          waiting.push(() => resolve({ ok: true, data: null }));
        }),
    });

    for (let id = 0; id < 20; id++) host.receive({ winograd: 1, id, kind: "op", name: "slow" });

    expect(calls).toHaveLength(16);
    expect(replies().map((reply) => reply.id)).toEqual([16, 17, 18, 19]);
    expect(replies().every((reply) => !reply.ok)).toBe(true);

    for (const resolve of waiting) resolve();
    await settled();
    host.receive({ winograd: 1, id: 99, kind: "op", name: "slow" });
    expect(calls).toHaveLength(17);
  });

  it("answers getContext", async () => {
    const { host, replies } = setup();

    host.receive({ winograd: 1, id: 3, kind: "context" });

    expect(replies()).toEqual([{ winograd: 1, kind: "reply", id: 3, ok: true, data: context }]);
  });

  it("toasts trimmed text and refuses empty or huge toasts", async () => {
    const { host, effects, replies } = setup();

    host.receive({ winograd: 1, id: 1, kind: "toast", message: "  Rechecked  " });
    host.receive({ winograd: 1, id: 2, kind: "toast", message: "   " });
    host.receive({ winograd: 1, id: 3, kind: "toast", message: "x".repeat(2000) });

    expect(effects).toEqual([["toast", "Rechecked"]]);
    expect(replies().map((reply) => [reply.id, reply.ok])).toEqual([
      [1, true],
      [2, false],
      [3, false],
    ]);
  });

  it("copies and opens http(s) links only within a user gesture", async () => {
    const withGesture = setup({ gesture: true });

    withGesture.host.receive({ winograd: 1, id: 1, kind: "copy", text: "abc" });
    withGesture.host.receive({
      winograd: 1,
      id: 2,
      kind: "openExternal",
      url: " https://example.com/x ",
    });
    withGesture.host.receive({
      winograd: 1,
      id: 3,
      kind: "openExternal",
      url: "javascript:alert(1)",
    });
    withGesture.host.receive({
      winograd: 1,
      id: 4,
      kind: "openExternal",
      url: "file:///etc/passwd",
    });
    withGesture.host.receive({ winograd: 1, id: 5, kind: "openExternal", url: "not a url" });

    expect(withGesture.effects).toEqual([
      ["copy", "abc"],
      ["openExternal", "https://example.com/x"],
    ]);
    expect(withGesture.replies().map((reply) => reply.ok)).toEqual([
      true,
      true,
      false,
      false,
      false,
    ]);

    const without = setup({ gesture: false });

    without.host.receive({ winograd: 1, id: 1, kind: "copy", text: "abc" });
    without.host.receive({ winograd: 1, id: 2, kind: "openExternal", url: "https://example.com" });

    expect(without.effects).toEqual([]);
    expect(without.replies().map((reply) => reply.ok)).toEqual([false, false]);
  });

  it("goes quiet once disposed, including for ops already running", async () => {
    let finish: (() => void) | undefined;

    const { host, posted, calls, settled } = setup({
      callOp: () =>
        new Promise((resolve) => {
          finish = () => resolve({ ok: true, data: null });
        }),
    });

    host.receive({ winograd: 1, kind: "ready" });
    host.receive({ winograd: 1, id: 1, kind: "op", name: "slow" });
    host.dispose();
    finish?.();
    await settled();

    host.receive({ winograd: 1, id: 2, kind: "op", name: "slow" });
    host.setProps({ late: true });

    expect(calls).toHaveLength(1);
    expect(posted).toEqual([]);
  });
});

describe("addonViewDocument", () => {
  const html = "<!doctype html><pre id=out></pre><script>winograd.onProps(() => {})</script>";

  it("locks the document down, binds it to its proof and runs the bridge before add-on code", () => {
    const document = addonViewDocument(html, { proof: "proof-1", theme });

    expect(document.startsWith('<!doctype html><meta http-equiv="Content-Security-Policy"')).toBe(
      true,
    );
    expect(document).toContain("connect-src 'none'");
    expect(document).toContain('"proof-1"');

    const bootstrap = document.indexOf("t3-mcp-app-document");
    const bridge = document.indexOf("winograd");
    const addon = document.indexOf("<pre id=out>");
    expect(bootstrap).toBeGreaterThan(0);
    expect(bridge).toBeGreaterThan(bootstrap);
    expect(addon).toBeGreaterThan(bridge);
  });

  it("wraps a fragment without a doctype", () => {
    const document = addonViewDocument("<p>hi</p>", { proof: "p", theme });

    expect(document.startsWith('<!doctype html><meta http-equiv="Content-Security-Policy"')).toBe(
      true,
    );
    expect(document.endsWith("<p>hi</p>")).toBe(true);
  });

  it("cannot be broken out of by theme values", () => {
    const document = addonViewDocument("", {
      proof: "p",
      theme: {
        appearance: "light",
        variables: { "--font-sans": "</script><script>alert(1)</script>" },
      },
    });

    expect(document).not.toContain("</script><script>alert(1)");
  });
});

describe("makeAddonViewGestureGate", () => {
  function gate() {
    let now = 100_000;
    const gestures = makeAddonViewGestureGate(() => now);
    const live = { focused: true, activationActive: true };

    return { gestures, live, advance: (ms: number) => (now += ms) };
  }

  it("lets one click in the view through once, not a burst", () => {
    const { gestures, live, advance } = gate();
    const taken = Array.from({ length: 200 }, () => gestures.take(live));

    expect(taken.filter(Boolean)).toHaveLength(1);
    advance(5_000);
    expect(gestures.take(live)).toBe(true);
  });

  it("does not count a click in the app the view focused itself after", () => {
    const { gestures, live, advance } = gate();

    gestures.hostInput();
    advance(100);
    expect(gestures.take(live)).toBe(false);
    advance(4_800);
    expect(gestures.take(live)).toBe(false);
    advance(200);
    expect(gestures.take(live)).toBe(true);
  });

  it("needs the frame focused and the page activated", () => {
    const { gestures } = gate();

    expect(gestures.take({ focused: false, activationActive: true })).toBe(false);
    expect(gestures.take({ focused: true, activationActive: false })).toBe(false);
    expect(gestures.take({ focused: true, activationActive: true })).toBe(true);
  });
});
