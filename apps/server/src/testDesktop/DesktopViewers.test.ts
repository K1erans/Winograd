import { expect, it } from "vite-plus/test";
import { DesktopViewers } from "./DesktopViewers.ts";

it("drops stale input, releases held keys before takeover and never replays clipboard across owners", () => {
  const inputs: unknown[] = [];
  const outputs: unknown[] = [];

  const viewers = new DesktopViewers({
    input: (event) => inputs.push(event),
    stream: () => {},
    changed: () => {},
  });

  const laptop = viewers.join(() => {}, false);
  const phone = viewers.join((msg) => outputs.push(msg), false);
  const press = { type: "key", code: "KeyA", down: true };
  laptop.receive({ ...press, generation: 1 });
  laptop.receive({ type: "copy", generation: 1 });
  phone.receive({ ...press, generation: 1 });
  phone.receive({ type: "take" });
  laptop.receive({ ...press, generation: 1 });
  phone.receive({ type: "copy", generation: 2 });
  viewers.emit({ type: "clipboard", transfer: 1, text: "secret" });
  viewers.emit({ type: "clipboard", transfer: 2, text: "ok" });
  phone.receive({ ...press, generation: 1 });
  phone.receive({ ...press, generation: 2 });
  phone.leave();
  expect(inputs).toEqual([
    press,
    { type: "copy", transfer: 1 },
    { type: "releaseKeys" },
    { type: "copy", transfer: 2 },
    press,
    { type: "releaseKeys" },
  ]);
  expect(outputs).not.toContainEqual(expect.objectContaining({ text: "secret" }));
  expect(outputs).toContainEqual(expect.objectContaining({ text: "ok" }));
  laptop.leave();
});

it("retains only the latest frame while waiting for an acknowledgement and pauses when hidden", () => {
  const frames: number[] = [];
  const viewers = new DesktopViewers({ input: () => {}, stream: () => {}, changed: () => {} });

  const connection = viewers.join((msg) => {
    if (msg instanceof Uint8Array) frames.push(msg[1]!);
  }, false);

  for (const n of [1, 2, 3, 4]) viewers.emit(Uint8Array.of(1, n));
  connection.receive({ type: "ack" });
  connection.receive({ type: "visible", enabled: false });
  viewers.emit(Uint8Array.of(1, 5));
  expect(frames).toEqual([1, 4]);
  connection.leave();
});
