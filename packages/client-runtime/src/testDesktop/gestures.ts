import type { DesktopInput } from "@t3tools/contracts/testDesktop";

/** CSS px from the top left of the canvas's untransformed box. */
export type Point = { x: number; y: number };

/** The zoom applied to the canvas: translate by (x, y) CSS px, then scale, about the top left. */
export type View = { scale: number; x: number; y: number };

/** The canvas's untransformed CSS size and the desktop's size in pixels. */
export type Surface = {
  width: number;
  height: number;
  desktopWidth: number;
  desktopHeight: number;
};

export type GestureEvent =
  | { type: "down" | "move" | "up" | "cancel"; id: number; at: Point; time: number }
  | { type: "mouse"; at: Point; buttons: number }
  | { type: "wake"; time: number };

/** A touch moving less than this many CSS px is still a tap or a hold. */
const TAP_SLOP = 10;

/** A held touch presses after this many ms. */
const LONG_PRESS = 450;

/** Two fingers both down and up within this many ms are a right click. */
const TWO_FINGER_TAP = 300;

/** A touch this soon after a tap presses at once, for double-tap-and-hold drags. */
const DOUBLE_TAP = 300;
const MAX_ZOOM = 5;

/** While zoomed, the view pans to keep the pointer this fraction of the box away from its edges. */
const FOLLOW = 0.15;

type Finger = { id: number; start: Point; at: Point; down: number };

type Gesture =
  | { kind: "idle" }
  /**
   * One finger that has not yet moved or lifted. Trackpad: `held` once it rests past the
   * long-press deadline, so its first move drags and a second finger cancels it without a press.
   */
  | { kind: "pending"; finger: Finger; afterTap: boolean; held: boolean }
  /** Trackpad: one finger moving the pointer. */
  | { kind: "moving"; finger: Finger }
  /** One finger holding the left button. */
  | { kind: "dragging"; finger: Finger }
  | { kind: "twoPending"; a: Finger; b: Finger; since: number }
  | { kind: "scrolling"; a: Finger; b: Finger }
  | { kind: "pinching"; a: Finger; b: Finger; scale: number; anchor: Point; distance: number }
  /** One finger of a possible two-finger tap has lifted. */
  | { kind: "twoLifting"; finger: Finger; since: number }
  /** The gesture is over: ignore fingers until they all lift. */
  | { kind: "draining" };

const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
const centre = (a: Point, b: Point) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

/**
 * Touch, pen and mouse gestures for a desktop canvas: events in, desktop input out.
 * Trackpad mode moves the pointer relatively; direct mode presses under the finger.
 * Two-finger scroll, right click and pinch zoom work the same in both.
 */
export function createGestures() {
  const fingers = new Set<number>();
  let gesture: Gesture = { kind: "idle" };
  let relative = false;
  let view: View = { scale: 1, x: 0, y: 0 };
  let pointer: Point | null = null;
  let lastTap = -Infinity;

  function handle(event: GestureEvent, surface: Surface): DesktopInput[] {
    const out: DesktopInput[] = [];
    const sx = surface.desktopWidth / surface.width;
    const sy = surface.desktopHeight / surface.height;

    const here = () => (pointer ??= { x: surface.desktopWidth / 2, y: surface.desktopHeight / 2 });

    function point(buttons: number) {
      const { x, y } = here();
      out.push({ type: "pointer", buttons, x: Math.round(x), y: Math.round(y) });
    }

    function place(at: Point) {
      pointer = {
        x: clamp(((at.x - view.x) / view.scale) * sx, 0, surface.desktopWidth - 1),
        y: clamp(((at.y - view.y) / view.scale) * sy, 0, surface.desktopHeight - 1),
      };
    }

    function nudge(from: Point, to: Point) {
      const { x, y } = here();
      pointer = {
        x: clamp(x + ((to.x - from.x) / view.scale) * sx, 0, surface.desktopWidth - 1),
        y: clamp(y + ((to.y - from.y) / view.scale) * sy, 0, surface.desktopHeight - 1),
      };
      follow();
    }

    function setView(scale: number, x: number, y: number) {
      const next = {
        scale,
        x: clamp(x, surface.width * (1 - scale), 0),
        y: clamp(y, surface.height * (1 - scale), 0),
      };

      if (next.scale !== view.scale || next.x !== view.x || next.y !== view.y) view = next;
    }

    // Keep the pointer in sight while zoomed.
    function follow() {
      if (view.scale === 1) return;
      const { x, y } = here();

      const shift = (drawn: number, size: number) =>
        clamp(drawn, size * FOLLOW, size * (1 - FOLLOW)) - drawn;

      setView(
        view.scale,
        view.x + shift(view.x + (view.scale * x) / sx, surface.width),
        view.y + shift(view.y + (view.scale * y) / sy, surface.height),
      );
    }

    // Move the held or hovering pointer along with a finger.
    function track(finger: Finger, at: Point) {
      if (relative) nudge(finger.at, at);
      else place(at);
      finger.at = at;
    }

    function press(finger: Finger) {
      point(1);
      gesture = { kind: "dragging", finger };
    }

    function expire(time: number) {
      if (gesture.kind !== "pending" || gesture.held || time - gesture.finger.down < LONG_PRESS)
        return;

      if (relative) gesture.held = true;
      else press(gesture.finger);
    }

    function releaseHeld() {
      if (gesture.kind === "dragging") point(0);
    }

    // Natural scrolling: the content follows the fingers.
    function scroll(from: Point, to: Point) {
      const deltaX = ((from.x - to.x) / view.scale) * sx;
      const deltaY = ((from.y - to.y) / view.scale) * sy;

      if (deltaX || deltaY) out.push({ type: "wheel", deltaX, deltaY });
    }

    if (event.type === "mouse") {
      // A touch gesture owns the pointer and its buttons until it ends.
      if (gesture.kind !== "idle" && gesture.kind !== "draining") return out;
      place(event.at);
      point(event.buttons);

      return out;
    }

    expire(event.time);

    if (event.type === "wake") return out;
    const { id, at, time } = event;

    if (event.type === "down") {
      fingers.add(id);
      const finger = { id, start: at, at, down: time };

      switch (gesture.kind) {
        case "idle":
          gesture = {
            kind: "pending",
            finger,
            afterTap: relative && time - lastTap < DOUBLE_TAP,
            held: false,
          };

          if (!relative) {
            place(at);
            point(0);
          }

          break;
        case "pending":
        case "moving":
        case "dragging": {
          releaseHeld();
          const first = gesture.finger;
          gesture = {
            kind: "twoPending",
            a: { ...first, start: first.at },
            b: finger,
            since: gesture.kind === "pending" ? first.down : time,
          };

          break;
        }

        case "twoPending":
        case "twoLifting":
          gesture = { kind: "draining" };

          break;
      }

      return out;
    }

    if (event.type === "move") {
      switch (gesture.kind) {
        case "pending": {
          const { finger, afterTap, held } = gesture;

          if (distance(at, finger.start) <= TAP_SLOP) break;

          if (relative && !afterTap && !held) {
            track(finger, at);
            point(0);
            gesture = { kind: "moving", finger };

            break;
          }

          press(finger);
          track(finger, at);
          point(1);

          break;
        }

        case "moving":
        case "dragging":
          if (gesture.finger.id !== id) break;
          track(gesture.finger, at);
          point(gesture.kind === "dragging" ? 1 : 0);

          break;
        case "twoPending":
        case "scrolling":
        case "pinching": {
          const fingerOf = [gesture.a, gesture.b].find((finger) => finger.id === id);

          if (!fingerOf) break;
          const before = centre(gesture.a.at, gesture.b.at);
          fingerOf.at = at;
          const { a, b } = gesture;
          const now = centre(a.at, b.at);

          if (gesture.kind === "twoPending") {
            const spread = distance(a.at, b.at);
            const start = centre(a.start, b.start);

            if (Math.abs(spread - distance(a.start, b.start)) > TAP_SLOP) {
              gesture = {
                kind: "pinching",
                a,
                b,
                scale: view.scale,
                anchor: { x: (start.x - view.x) / view.scale, y: (start.y - view.y) / view.scale },
                distance: distance(a.start, b.start),
              };
            } else if (distance(now, start) > TAP_SLOP) {
              gesture = { kind: "scrolling", a, b };
              scroll(start, now);

              break;
            } else break;
          }

          if (gesture.kind === "scrolling") scroll(before, now);

          if (gesture.kind === "pinching") {
            const scale = clamp(
              (gesture.scale * distance(a.at, b.at)) / gesture.distance,
              1,
              MAX_ZOOM,
            );

            setView(scale, now.x - scale * gesture.anchor.x, now.y - scale * gesture.anchor.y);
          }

          break;
        }

        case "twoLifting":
          if (gesture.finger.id === id && distance(at, gesture.finger.start) > TAP_SLOP)
            gesture = { kind: "draining" };

          break;
      }

      return out;
    }

    // up or cancel
    fingers.delete(id);
    const lifted = event.type === "up";

    switch (gesture.kind) {
      case "pending":
        if (gesture.finger.id !== id) break;

        if (lifted) {
          point(1);
          point(0);
          lastTap = time;
        }

        gesture = { kind: "draining" };

        break;
      case "moving":
      case "dragging":
        if (gesture.finger.id !== id) break;
        releaseHeld();
        gesture = { kind: "draining" };

        break;
      case "twoPending": {
        const other = gesture.a.id === id ? gesture.b : gesture.a;
        gesture =
          lifted && time - gesture.since <= TWO_FINGER_TAP
            ? { kind: "twoLifting", finger: other, since: gesture.since }
            : { kind: "draining" };

        break;
      }

      case "twoLifting":
        if (lifted && gesture.finger.id === id && time - gesture.since <= TWO_FINGER_TAP) {
          point(2);
          point(0);
        }

        gesture = { kind: "draining" };

        break;
      case "scrolling":
      case "pinching":
        gesture = { kind: "draining" };

        break;
    }

    if (fingers.size === 0) gesture = { kind: "idle" };

    return out;
  }

  return {
    handle,
    get view() {
      return view;
    },
    /** When a held touch turns into a press, if one is waiting. */
    get deadline() {
      return gesture.kind === "pending" && !gesture.held ? gesture.finger.down + LONG_PRESS : null;
    },
    /** Forget every touch, releasing a held button. */
    reset(): DesktopInput[] {
      const held = gesture.kind === "dragging";
      fingers.clear();
      gesture = { kind: "idle" };
      lastTap = -Infinity;

      if (!held || !pointer) return [];

      return [{ type: "pointer", buttons: 0, x: Math.round(pointer.x), y: Math.round(pointer.y) }];
    },
    trackpad(enabled: boolean) {
      relative = enabled;
    },
  };
}
