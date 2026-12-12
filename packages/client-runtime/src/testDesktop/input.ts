import type { DesktopInput } from "@t3tools/contracts";

export function bindDesktopInput(
  canvas: HTMLCanvasElement,
  send: (event: DesktopInput) => void,
  controls: () => boolean,
) {
  const lifetime = new AbortController();
  const { signal } = lifetime;
  const touches = new Map<number, PointerEvent>();
  const activePointers = new Set<number>();
  let relative = false;
  let dragged = false;
  let pinching = false;
  let zoom = 1;
  let baseline = 1;
  let x = canvas.width / 2;
  let y = canvas.height / 2;
  let lastTap = -Infinity;
  let held = false;

  const span = () => {
    const [a, b] = touches.values();

    return a && b ? Math.max(1, Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY)) : 1;
  };

  function point(buttons: number) {
    x = Math.max(0, Math.min(x, canvas.width - 1));
    y = Math.max(0, Math.min(y, canvas.height - 1));
    send({ type: "pointer", buttons, x: Math.round(x), y: Math.round(y) });
  }

  function absolute(event: PointerEvent) {
    const box = canvas.getBoundingClientRect();
    x = ((event.clientX - box.left) * canvas.width) / box.width;
    y = ((event.clientY - box.top) * canvas.height) / box.height;
  }

  function pointer(event: PointerEvent) {
    const down = event.type === "pointerdown";
    const up = event.type === "pointerup" || event.type === "pointercancel";

    if (!controls()) return;

    if (down) {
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

    if (event.pointerType !== "touch") {
      absolute(event);
      point(event.buttons & 7);

      return;
    }

    const previous = touches.get(event.pointerId);

    if (up) touches.delete(event.pointerId);
    else touches.set(event.pointerId, event);

    if (touches.size > 1) {
      if (!pinching) {
        baseline = span() / zoom;
        pinching = true;
        point(0);
      }

      zoom = Math.max(1, Math.min(5, span() / baseline));
      canvas.style.transformOrigin = "top left";
      canvas.style.transform = zoom === 1 ? "" : "scale(" + zoom + ")";

      return;
    }

    if (pinching) {
      pinching = touches.size > 0;

      return;
    }

    if (!relative) {
      absolute(event);
      point(up ? 0 : 1);

      return;
    }

    if (down) {
      dragged = false;

      held = event.timeStamp - lastTap < 300;

      if (held) point(1);
    } else if (up) {
      if (!dragged && event.type === "pointerup") {
        point(1);
        lastTap = event.timeStamp;
      }

      point(0);
    } else if (previous) {
      const box = canvas.getBoundingClientRect();
      x += ((event.clientX - previous.clientX) * canvas.width) / box.width;
      y += ((event.clientY - previous.clientY) * canvas.height) / box.height;
      dragged = true;
      point(held ? 1 : 0);
    }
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
      send({ type: "wheel", deltaX: event.deltaX * unit, deltaY: event.deltaY * unit });
    },
    { signal, passive: false },
  );

  function reset() {
    activePointers.clear();
    touches.clear();
    pinching = false;
    dragged = false;
    held = false;
    lastTap = -Infinity;
  }

  function release() {
    reset();
    send({ type: "releaseKeys" });
  }

  canvas.addEventListener("blur", release, { signal });
  canvas.ownerDocument.defaultView?.addEventListener("blur", release, { signal });
  canvas.addEventListener(
    "compositionend",
    (event) => {
      if (event.data) send({ type: "text", text: event.data });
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
      if (down) send({ type: "text", text: event.key });
    } else if (event.code) {
      send({ type: "key", code: event.code, down });
    }
  }

  canvas.addEventListener("keydown", key, { signal });
  canvas.addEventListener("keyup", key, { signal });

  return {
    reset,
    dispose: () => lifetime.abort(),
    trackpad(enabled: boolean) {
      release();
      relative = enabled;
    },
  };
}
