import { expect, test } from "vite-plus/test";
import { pressDesktopKey } from "./keys.ts";

test("a sticky shortcut holds its modifiers around the key and releases them in reverse", () => {
  const sent: unknown[] = [];
  pressDesktopKey((event) => sent.push(event), ["ControlLeft", "ShiftLeft"], "KeyT");
  expect(sent).toEqual([
    { type: "key", code: "ControlLeft", down: true },
    { type: "key", code: "ShiftLeft", down: true },
    { type: "key", code: "KeyT", down: true },
    { type: "key", code: "KeyT", down: false },
    { type: "key", code: "ShiftLeft", down: false },
    { type: "key", code: "ControlLeft", down: false },
  ]);
});
