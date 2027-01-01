import type { DesktopInput } from "@t3tools/contracts/testDesktop";
import { expect, test } from "vite-plus/test";
import { createGestures, type GestureEvent } from "./gestures.ts";

// A 400x200 CSS px canvas showing a 1600x800 desktop: one CSS px is four desktop px.
const surface = { width: 400, height: 200, desktopWidth: 1600, desktopHeight: 800 };

function touchpad(trackpad = true) {
  const gestures = createGestures();
  gestures.trackpad(trackpad);
  const sent: DesktopInput[] = [];
  const run = (event: GestureEvent) => sent.push(...gestures.handle(event, surface));

  const touch =
    (type: "down" | "move" | "up" | "cancel") => (id: number, x: number, y: number, time: number) =>
      run({ type, id, at: { x, y }, time });

  return {
    gestures,
    sent,
    down: touch("down"),
    move: touch("move"),
    up: touch("up"),
    cancel: touch("cancel"),
    wake: (time: number) => run({ type: "wake", time }),
    mouse: (x: number, y: number) => run({ type: "mouse", at: { x, y }, buttons: 0 }),
    presses: () => sent.filter((event) => event.type === "pointer" && event.buttons !== 0),
  };
}

test("one finger moves the pointer without pressing and a tap clicks where the pointer is", () => {
  const pad = touchpad();
  pad.down(1, 100, 100, 0);
  pad.move(1, 105, 100, 10);
  pad.move(1, 130, 110, 20);
  pad.up(1, 130, 110, 30);
  expect(pad.presses()).toEqual([]);
  expect(pad.sent.at(-1)).toEqual({ type: "pointer", buttons: 0, x: 920, y: 440 });

  pad.sent.length = 0;
  pad.down(2, 300, 50, 1000);
  pad.move(2, 304, 53, 1050);
  pad.up(2, 304, 53, 1100);
  expect(pad.sent).toEqual([
    { type: "pointer", buttons: 1, x: 920, y: 440 },
    { type: "pointer", buttons: 0, x: 920, y: 440 },
  ]);
});

test("long-press then move drags with the left button and releases on lift", () => {
  const pad = touchpad();
  pad.down(1, 100, 100, 0);
  pad.move(1, 102, 101, 200);
  pad.wake(450);
  pad.move(1, 120, 100, 500);
  pad.up(1, 120, 100, 600);
  expect(pad.sent).toEqual([
    { type: "pointer", buttons: 1, x: 800, y: 400 },
    { type: "pointer", buttons: 1, x: 880, y: 400 },
    { type: "pointer", buttons: 0, x: 880, y: 400 },
  ]);
});

test("double-tap and hold still drags", () => {
  const pad = touchpad();
  pad.down(1, 100, 100, 0);
  pad.up(1, 100, 100, 50);
  pad.down(2, 100, 100, 200);
  pad.move(2, 120, 100, 250);
  pad.up(2, 120, 100, 300);
  expect(pad.sent.map((event) => event.type === "pointer" && event.buttons)).toEqual([
    1, 0, 1, 1, 0,
  ]);
});

test("two-finger drag scrolls in the natural direction and never presses", () => {
  const pad = touchpad();
  pad.down(1, 100, 100, 0);
  pad.down(2, 150, 100, 20);
  pad.move(1, 100, 80, 40);
  pad.move(2, 150, 80, 40);
  pad.move(1, 100, 60, 60);
  pad.move(2, 150, 60, 60);
  pad.up(1, 100, 60, 80);
  pad.move(2, 150, 20, 90);
  pad.up(2, 150, 20, 100);
  expect(pad.presses()).toEqual([]);
  const wheel = pad.sent.filter((event) => event.type === "wheel");
  expect(wheel.length).toBeGreaterThan(0);
  expect(wheel.reduce((sum, event) => sum + event.deltaY, 0)).toBe(160);
  expect(wheel.reduce((sum, event) => sum + event.deltaX, 0)).toBe(0);
});

test("two-finger tap right-clicks once at the pointer", () => {
  const pad = touchpad();
  pad.down(1, 100, 100, 0);
  pad.down(2, 150, 100, 30);
  pad.move(2, 152, 101, 60);
  pad.up(1, 100, 100, 120);
  pad.up(2, 152, 101, 150);
  expect(pad.sent).toEqual([
    { type: "pointer", buttons: 2, x: 800, y: 400 },
    { type: "pointer", buttons: 0, x: 800, y: 400 },
  ]);

  const slow = touchpad();
  slow.down(1, 100, 100, 0);
  slow.down(2, 150, 100, 30);
  slow.up(1, 100, 100, 200);
  slow.up(2, 150, 100, 400);
  expect(slow.sent).toEqual([]);
});

test("a pinch zooms about its centre and never presses, in either mode", () => {
  for (const trackpad of [true, false]) {
    const pad = touchpad(trackpad);
    pad.down(1, 150, 100, 0);
    pad.down(2, 250, 100, 10);
    pad.move(1, 125, 100, 30);
    pad.move(2, 275, 100, 30);
    pad.move(1, 100, 100, 50);
    pad.move(2, 300, 100, 50);
    pad.up(1, 100, 100, 400);
    pad.move(2, 340, 100, 420);
    pad.up(2, 340, 100, 450);
    expect(pad.presses()).toEqual([]);
    expect(pad.gestures.view.scale).toBe(2);
    pad.sent.length = 0;
    pad.mouse(200, 100);
    expect(pad.sent).toEqual([{ type: "pointer", buttons: 0, x: 800, y: 400 }]);
  }
});

test("moving the pinch centre pans and the zoom stays within range", () => {
  const pad = touchpad();
  pad.down(1, 150, 100, 0);
  pad.down(2, 250, 100, 10);
  pad.move(1, 0, 100, 30);
  pad.move(2, 400, 100, 30);
  expect(pad.gestures.view.scale).toBe(4);
  pad.move(1, 0, 90, 40);
  pad.move(2, 400, 90, 40);
  // The pinch's starting centre (200, 100) stays under its new centre (200, 90).
  expect(pad.gestures.view).toEqual({ scale: 4, x: -600, y: -310 });
  pad.move(1, -1000, 90, 50);
  pad.move(2, 1000, 90, 50);
  expect(pad.gestures.view.scale).toBe(5);
});

test("while zoomed the view follows the pointer toward the edge", () => {
  const pad = touchpad();
  pad.down(1, 150, 100, 0);
  pad.down(2, 250, 100, 10);
  pad.move(1, 100, 100, 30);
  pad.move(2, 300, 100, 30);
  pad.up(1, 100, 100, 40);
  pad.up(2, 300, 100, 40);
  const before = pad.gestures.view;
  pad.down(3, 100, 100, 1000);
  pad.move(3, 300, 100, 1050);
  const after = pad.gestures.view;
  expect(after.x).toBeLessThan(before.x);
  // The pointer, now at desktop x 1200 (CSS 300), is drawn inside the visible width.
  const drawn = after.x + after.scale * 300;
  expect(drawn).toBeGreaterThan(0);
  expect(drawn).toBeLessThan(surface.width);
});

test("a cancel mid-gesture leaves no button held", () => {
  const dragging = touchpad();
  dragging.down(1, 100, 100, 0);
  dragging.wake(450);
  dragging.move(1, 150, 100, 500);
  dragging.cancel(1, 150, 100, 520);
  expect(dragging.sent.at(-1)).toMatchObject({ type: "pointer", buttons: 0 });

  const direct = touchpad(false);
  direct.down(1, 100, 100, 0);
  direct.move(1, 150, 100, 30);
  direct.cancel(1, 150, 100, 40);
  expect(direct.sent.at(-1)).toMatchObject({ type: "pointer", buttons: 0 });

  const tapping = touchpad();
  tapping.down(1, 100, 100, 0);
  tapping.down(2, 150, 100, 10);
  tapping.cancel(1, 100, 100, 50);
  tapping.up(2, 150, 100, 60);
  expect(tapping.sent).toEqual([]);
});

test("direct mode presses under the finger only once the touch is clearly one finger", () => {
  const pad = touchpad(false);
  pad.down(1, 100, 50, 0);
  pad.move(1, 120, 50, 30);
  pad.up(1, 120, 50, 60);
  expect(pad.sent).toEqual([
    { type: "pointer", buttons: 0, x: 400, y: 200 },
    { type: "pointer", buttons: 1, x: 400, y: 200 },
    { type: "pointer", buttons: 1, x: 480, y: 200 },
    { type: "pointer", buttons: 0, x: 480, y: 200 },
  ]);
});

test("trackpad: a finger rested past the long-press deadline presses only when it moves or lifts", () => {
  const scroll = touchpad();
  scroll.down(1, 100, 100, 0);
  scroll.wake(450);
  scroll.down(2, 140, 100, 500);

  for (let y = 108; y <= 140; y += 8) {
    scroll.move(1, 100, y, 500 + y / 8);
    scroll.move(2, 140, y, 500 + y / 8);
  }

  scroll.up(1, 100, 140, 600);
  scroll.up(2, 140, 140, 600);
  expect(scroll.presses()).toEqual([]);
  expect(scroll.sent.some((event) => event.type === "wheel")).toBe(true);

  // The second finger lands after the deadline but before the wake timer fires.
  const late = touchpad();
  late.down(1, 100, 100, 0);
  late.down(2, 150, 100, 460);
  late.up(1, 100, 100, 480);
  late.up(2, 150, 100, 490);
  expect(late.presses()).toEqual([]);

  const pinch = touchpad();
  pinch.down(1, 150, 100, 0);
  pinch.wake(450);
  pinch.down(2, 250, 100, 500);
  pinch.move(1, 100, 100, 520);
  pinch.move(2, 300, 100, 520);
  pinch.up(1, 100, 100, 600);
  pinch.up(2, 300, 100, 600);
  expect(pinch.presses()).toEqual([]);
  expect(pinch.gestures.view.scale).toBe(2);

  const click = touchpad();
  click.down(1, 100, 100, 0);
  click.wake(450);
  expect(click.sent).toEqual([]);
  expect(click.gestures.deadline).toBeNull();
  click.up(1, 100, 100, 600);
  expect(click.sent).toEqual([
    { type: "pointer", buttons: 1, x: 800, y: 400 },
    { type: "pointer", buttons: 0, x: 800, y: 400 },
  ]);
});

test("direct mode still presses at the long-press deadline", () => {
  const pad = touchpad(false);
  pad.down(1, 100, 50, 0);
  pad.wake(450);
  expect(pad.sent).toEqual([
    { type: "pointer", buttons: 0, x: 400, y: 200 },
    { type: "pointer", buttons: 1, x: 400, y: 200 },
  ]);
});

test("mouse events during a touch gesture leave the touch's button alone", () => {
  const pad = touchpad(false);
  pad.down(2, 10, 10, 0);
  pad.move(2, 50, 10, 20);
  pad.mouse(300, 100);
  pad.move(2, 60, 10, 40);
  pad.up(2, 60, 10, 60);
  expect(pad.sent.map((event) => event.type === "pointer" && event.buttons)).toEqual([
    0, 1, 1, 1, 0,
  ]);
  expect(pad.sent.at(-1)).toEqual({ type: "pointer", buttons: 0, x: 240, y: 40 });

  pad.sent.length = 0;
  pad.mouse(300, 100);
  expect(pad.sent).toEqual([{ type: "pointer", buttons: 0, x: 1200, y: 400 }]);
});
