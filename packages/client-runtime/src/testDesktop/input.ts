import type { DesktopInput } from "@t3tools/contracts/testDesktop";
import { createGestures, type GestureEvent } from "./gestures.ts";

type Pointer = Extract<DesktopInput, { type: "pointer" }>;

type Wheel = Extract<DesktopInput, { type: "wheel" }>;

/**
 * Sends the latest pointer move and the summed wheel once per frame. Anything else, a press or
 * release included, first flushes them so nothing is reordered.
 */
function coalesce(send: (event: DesktopInput) => void, frame: (flush: () => void) => void) {
  let move: Pointer | null = null;
  let wheel: Wheel | null = null;
  let buttons = 0;
  let scheduled = false;

  function flush() {
    if (move) send(move);

    if (wheel) send(wheel);
    move = null;
    wheel = null;
  }

  return {
    flush,
    send(event: DesktopInput) {
      if (event.type === "pointer" && event.buttons === buttons) move = event;
      else if (event.type === "wheel")
        wheel = wheel
          ? {
              type: "wheel",
              deltaX: wheel.deltaX + event.deltaX,
              deltaY: wheel.deltaY + event.deltaY,
            }
          : event;
      else {
        flush();

        if (event.type === "pointer") buttons = event.buttons;
        send(event);

        return;
      }

      if (scheduled) return;
      scheduled = true;
      frame(() => {
        scheduled = false;
        flush();
      });
    },
  };
}

export function bindDesktopInput(
  canvas: HTMLCanvasElement,
  send: (event: DesktopInput) => void,
  controls: () => boolean,
) {
  const lifetime = new AbortController();
  const { signal } = lifetime;
  const view = canvas.ownerDocument.defaultView;
  const gestures = createGestures();
  const activePointers = new Set<number>();
  let frameId = 0;
  let wakeId = 0;

  const out = coalesce(send, (flush) => {
    frameId = view?.requestAnimationFrame(flush) ?? 0;
  });

  // The canvas's box without the zoom transform, read on layout changes rather than per event.
  // A new desktop size can resize the canvas before the ResizeObserver reports it.
  let box = { left: 0, top: 0, width: 1, height: 1, desktopWidth: 0, desktopHeight: 0 };
  // A page scroll moves the canvas; re-measure on the next pointer event, not per scroll event.
  let stale = false;

  function measure() {
    const rect = canvas.getBoundingClientRect();
    const { scale, x, y } = gestures.view;
    stale = false;
    box = {
      left: rect.left - x,
      top: rect.top - y,
      width: Math.max(1, rect.width / scale),
      height: Math.max(1, rect.height / scale),
      desktopWidth: canvas.width,
      desktopHeight: canvas.height,
    };
  }

  measure();
  const resizes = view && new view.ResizeObserver(measure);
  resizes?.observe(canvas);
  view?.addEventListener("resize", measure, { signal });
  view?.addEventListener(
    "scroll",
    () => {
      stale = true;
    },
    { signal, capture: true, passive: true },
  );
  canvas.addEventListener("pointerenter", measure, { signal });

  function zoom() {
    const { scale, x, y } = gestures.view;
    canvas.style.transformOrigin = "0 0";
    canvas.style.transform =
      scale === 1 ? "" : "translate(" + x + "px, " + y + "px) scale(" + scale + ")";
  }

  function handle(event: GestureEvent) {
    const before = gestures.view;
    const events = gestures.handle(event, box);

    if (gestures.view !== before) zoom();

    for (const message of events) out.send(message);
    view?.clearTimeout(wakeId);
    const { deadline } = gestures;

    if (deadline === null || !view) return;
    wakeId = view.setTimeout(
      () => handle({ type: "wake", time: view.performance.now() }),
      deadline - view.performance.now(),
    );
  }

  function pointer(event: PointerEvent) {
    const down = event.type === "pointerdown";
    const up = event.type === "pointerup" || event.type === "pointercancel";

    if (!controls()) return;

    if (down) {
      measure();
      activePointers.add(event.pointerId);
      canvas.focus({ preventScroll: true });
      canvas.setPointerCapture(event.pointerId);
    }

    if (
      !activePointers.has(event.pointerId) &&
      (event.pointerType === "touch" || up || event.buttons)
    )
      return;

    if (up) activePointers.delete(event.pointerId);

    if (stale || box.desktopWidth !== canvas.width || box.desktopHeight !== canvas.height)
      measure();
    const at = { x: event.clientX - box.left, y: event.clientY - box.top };

    if (event.pointerType !== "touch") {
      handle({ type: "mouse", at, buttons: event.buttons & 7 });

      return;
    }

    handle({
      type: down ? "down" : !up ? "move" : event.type === "pointerup" ? "up" : "cancel",
      id: event.pointerId,
      at,
      time: event.timeStamp,
    });
  }

  for (const type of ["pointermove", "pointerdown", "pointerup", "pointercancel"] as const) {
    canvas.addEventListener(type, pointer, { signal });
  }

  canvas.addEventListener("contextmenu", (event) => event.preventDefault(), { signal });
  canvas.addEventListener(
    "wheel",
    (event) => {
      if (!controls()) return;
      event.preventDefault();
      const unit = [1, 16, canvas.height][event.deltaMode] ?? 1;
      out.send({ type: "wheel", deltaX: event.deltaX * unit, deltaY: event.deltaY * unit });
    },
    { signal, passive: false },
  );

  function reset() {
    activePointers.clear();
    view?.clearTimeout(wakeId);

    for (const message of gestures.reset()) out.send(message);
    out.flush();
  }

  function release() {
    reset();
    send({ type: "releaseKeys" });
  }

  canvas.addEventListener("blur", release, { signal });
  view?.addEventListener("blur", release, { signal });
  canvas.addEventListener(
    "compositionend",
    (event) => {
      if (event.data) out.send({ type: "text", text: event.data });
    },
    { signal },
  );

  function key(event: KeyboardEvent) {
    if (!controls() || event.isComposing || event.key === "Process") return;
    event.stopPropagation();
    event.preventDefault();
    const down = event.type === "keydown";

    if (
      event.key.length === 1 &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.altKey &&
      event.key.charCodeAt(0) > 127
    ) {
      if (down) out.send({ type: "text", text: event.key });
    } else if (event.code) {
      out.send({ type: "key", code: event.code, down });
    }
  }

  canvas.addEventListener("keydown", key, { signal });
  canvas.addEventListener("keyup", key, { signal });

  return {
    reset,
    dispose() {
      lifetime.abort();
      resizes?.disconnect();
      view?.cancelAnimationFrame(frameId);
      view?.clearTimeout(wakeId);
    },
    trackpad(enabled: boolean) {
      release();
      gestures.trackpad(enabled);
    },
  };
}
