import type { DesktopInput } from "@t3tools/contracts/testDesktop";
import { expect, it, vi } from "vite-plus/test";
import { createDesktopViewer } from "@t3tools/client-runtime/test-desktop/viewer";
import { render, stubGlobal } from "../../../test/render";

// Drives the canvas with synthetic pointer events and runs animation frames by hand.
async function controlledCanvas() {
  const stack = new AsyncDisposableStack();

  const screen = stack.use(
    await render(<canvas width={1600} height={800} style={{ width: 400, height: 200 }} />),
  );

  const canvas = screen.container.querySelector("canvas");

  if (!canvas) throw new Error("Missing desktop canvas");
  // Synthetic touch pointers are not active, so real capture would throw.
  canvas.setPointerCapture = () => {};

  const opened = Promise.withResolvers<Socket>();
  const sent: DesktopInput[] = [];
  const frames: FrameRequestCallback[] = [];

  class Socket {
    static OPEN = 1;
    readyState = 1;
    onmessage?: (event: { data: string }) => void;
    constructor() {
      opened.resolve(this);
    }
    send(data: string) {
      const { generation: _generation, ...message }: DesktopInput & { generation: number } =
        JSON.parse(data);

      if (message.type === "pointer" || message.type === "wheel") sent.push(message);
    }
    close() {}
  }

  stack.use(stubGlobal("WebSocket", Socket));
  // The stubbed socket is invisible to a stream worker; run the stream on the main thread.
  stack.use(stubGlobal("Worker", undefined));

  const frame = stack.use(
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      frames.push(callback);

      return frames.length;
    }),
  );

  const viewer = createDesktopViewer({
    canvas,
    access: async () => "ws://host/desktop",
    onState: () => {},
    onError: () => {},
  });

  stack.defer(() => viewer.dispose());
  const socket = await opened.promise;
  socket.onmessage?.({
    data: JSON.stringify({ type: "control", viewer: "me", owner: "me", generation: 1 }),
  });
  const box = canvas.getBoundingClientRect();

  return {
    canvas,
    viewer,
    sent,
    frame,
    pointer(
      type: string,
      x: number,
      y: number,
      init: { buttons?: number; pointerId?: number; pointerType?: string } = {},
    ) {
      canvas.dispatchEvent(
        new PointerEvent(type, {
          bubbles: true,
          clientX: box.left + x,
          clientY: box.top + y,
          pointerId: 1,
          pointerType: "mouse",
          ...init,
        }),
      );
    },
    wheel(deltaY: number) {
      canvas.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY }));
    },
    runFrames() {
      for (const callback of frames.splice(0)) callback(0);
    },
    [Symbol.asyncDispose]: () => stack.disposeAsync(),
  };
}

it("sends at most one pointer move per frame without reordering presses or wheel", async () => {
  await using desktop = await controlledCanvas();

  for (let i = 1; i <= 60; i++) desktop.pointer("pointermove", i, 10);
  expect(desktop.sent).toEqual([]);
  desktop.runFrames();
  expect(desktop.sent).toEqual([{ type: "pointer", buttons: 0, x: 240, y: 40 }]);

  desktop.sent.length = 0;

  for (let i = 1; i <= 30; i++) desktop.pointer("pointermove", 100 + i, 50);
  desktop.pointer("pointerdown", 130, 50, { buttons: 1 });

  for (let i = 1; i <= 30; i++) desktop.pointer("pointermove", 130 + i, 50, { buttons: 1 });
  desktop.wheel(10);
  desktop.wheel(15);
  desktop.wheel(-5);
  desktop.runFrames();
  expect(desktop.sent).toEqual([
    { type: "pointer", buttons: 0, x: 520, y: 200 },
    { type: "pointer", buttons: 1, x: 520, y: 200 },
    { type: "pointer", buttons: 1, x: 640, y: 200 },
    { type: "wheel", deltaX: 0, deltaY: 20 },
  ]);
  expect(desktop.frame).toHaveBeenCalledTimes(2);
});

it("pinch zooms the canvas with no press, and a cancelled drag releases the button", async () => {
  await using desktop = await controlledCanvas();
  desktop.viewer.trackpad(true);

  const touch = (type: string, id: number, x: number, y: number) =>
    desktop.pointer(type, x, y, { pointerId: id, pointerType: "touch", buttons: 1 });

  touch("pointerdown", 2, 150, 100);
  touch("pointerdown", 3, 250, 100);
  touch("pointermove", 2, 100, 100);
  touch("pointermove", 3, 300, 100);
  touch("pointerup", 2, 100, 100);
  touch("pointerup", 3, 300, 100);
  desktop.runFrames();
  expect(desktop.sent.filter((message) => message.type === "pointer" && message.buttons)).toEqual(
    [],
  );
  expect(desktop.canvas.style.transform).toBe("translate(-200px, -100px) scale(2)");

  desktop.viewer.trackpad(false);
  desktop.sent.length = 0;
  touch("pointerdown", 4, 200, 100);
  touch("pointermove", 4, 220, 100);
  touch("pointercancel", 4, 220, 100);
  desktop.runFrames();
  expect(desktop.sent.at(-1)).toMatchObject({ type: "pointer", buttons: 0 });
  expect(desktop.sent.some((message) => message.type === "pointer" && message.buttons === 1)).toBe(
    true,
  );
});

it("a page scroll re-measures the canvas on the next pointer event, not in the scroll listener", async () => {
  await using desktop = await controlledCanvas();
  desktop.canvas.style.position = "relative";
  desktop.canvas.style.top = "50px";
  const measure = vi.spyOn(desktop.canvas, "getBoundingClientRect");

  for (let i = 0; i < 10; i++) window.dispatchEvent(new Event("scroll"));
  expect(measure).not.toHaveBeenCalled();

  // The canvas now sits 50 CSS px lower, so 60 below its old top is 10 below its new one.
  desktop.pointer("pointermove", 10, 60);
  desktop.pointer("pointermove", 20, 60);
  desktop.runFrames();
  expect(measure).toHaveBeenCalledTimes(1);
  expect(desktop.sent).toEqual([{ type: "pointer", buttons: 0, x: 80, y: 40 }]);
});
