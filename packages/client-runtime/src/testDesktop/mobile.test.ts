import { expect, test } from "vite-plus/test";
import { mobileDesktopDocument, mobileDesktopMessage } from "./mobile.ts";

test("the native bridge only mints access for a running desktop in the current project", () => {
  const id = "bdc6938e-41c0-4bdb-933c-26dc9c0e3bc3";
  const data = JSON.stringify({ type: "access", id, seq: 1 });
  expect(mobileDesktopMessage(data, [{ id, status: "running" }])).toEqual({
    type: "access",
    id,
    seq: 1,
  });
  expect(mobileDesktopMessage(data, [{ id, status: "stopped" }])).toBeNull();
  expect(mobileDesktopMessage(data, [])).toBeNull();
  expect(mobileDesktopMessage("bad message", [])).toBeNull();
  expect(
    mobileDesktopMessage(
      JSON.stringify({ type: "command", seq: 1, action: { kind: "launch", command: "bad" } }),
      [],
    ),
  ).toBeNull();
});

test("the inline viewer cannot be broken out of its script by dynamic text", () => {
  const html = mobileDesktopDocument("const value = '</script><script>'");
  expect(html.match(/<\/script>/gi)).toHaveLength(1);
});

test("device grants only allow media access on a capable host", () => {
  const id = "device-bdc6938e-41c0-4bdb-933c-26dc9c0e3bc3";
  const message = { type: "access", id, seq: 2 };
  const data = JSON.stringify(message);
  expect(mobileDesktopMessage(data, [], true)).toEqual(message);
  expect(mobileDesktopMessage(data, [], false)).toBeNull();
  expect(mobileDesktopMessage(JSON.stringify({ ...message, id: "device" }), [], true)).toBeNull();
  expect(mobileDesktopMessage(JSON.stringify({ type: "pick", id }), [], true)).toBeNull();
});
