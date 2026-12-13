import type { DesktopPicture } from "./decoder.ts";

export interface DesktopDecodeTiming {
  // Means since the previous call, undefined when nothing was measured.
  readonly decodeMs: number | undefined;
  readonly paintMs: number | undefined;
  // From a packet's receipt to its picture reaching the canvas.
  readonly presentMs: number | undefined;
}

const mean = (total: number, count: number) =>
  count ? Math.round((total / count) * 10) / 10 : undefined;

// Draws the latest picture once per refresh of the window that holds the canvas.
export function createDesktopPainter(canvas: HTMLCanvasElement, painted: () => void) {
  const context = canvas.getContext("2d", { alpha: false });
  let latest: DesktopPicture | undefined;
  let request: { readonly view: Window; readonly id: number } | undefined;
  let decodes = 0;
  let decodeTotal = 0;
  let paints = 0;
  let paintTotal = 0;
  let presentTotal = 0;

  function draw() {
    request = undefined;
    const picture = latest;
    latest = undefined;

    if (!picture) return;
    const start = performance.now();

    try {
      if (canvas.width !== picture.width) canvas.width = picture.width;

      if (canvas.height !== picture.height) canvas.height = picture.height;

      if (picture.reduced) context?.drawImage(picture.image, 0, 0, picture.width, picture.height);
      else context?.drawImage(picture.image, 0, 0);
    } finally {
      picture.image.close();
    }

    const end = performance.now();
    paints++;
    paintTotal += end - start;
    presentTotal += performance.timeOrigin + end - picture.receivedAt;
    painted();
  }

  function cancel() {
    if (request) request.view.cancelAnimationFrame(request.id);
    request = undefined;
  }

  return {
    present(picture: DesktopPicture) {
      if (picture.decodeMs !== undefined) {
        decodes++;
        decodeTotal += picture.decodeMs;
      }

      latest?.image.close();
      latest = picture;
      // The pop-out adopts the canvas into another window, and a hidden or minimised
      // window runs no frames, so the refresh follows the canvas's current document.
      const document = canvas.ownerDocument;
      const view = document.defaultView;

      if (!view || document.hidden) {
        // A hidden page still feeds a recording, so it paints as pictures arrive.
        cancel();
        draw();

        return;
      }

      if (request?.view === view) return;
      cancel();
      request = { view, id: view.requestAnimationFrame(draw) };
    },
    // Means since the previous call; the viewer sends them on its ping.
    timing(): DesktopDecodeTiming {
      const timing = {
        decodeMs: mean(decodeTotal, decodes),
        paintMs: mean(paintTotal, paints),
        presentMs: mean(presentTotal, paints),
      };

      decodes = decodeTotal = paints = paintTotal = presentTotal = 0;

      return timing;
    },
    // Blanks the canvas, for a device desktop whose sharing ended.
    erase() {
      context?.clearRect(0, 0, canvas.width, canvas.height);
    },
    // Drops the waiting picture; the painter stays usable for the next connection.
    clear() {
      cancel();
      latest?.image.close();
      latest = undefined;
      decodes = decodeTotal = paints = paintTotal = presentTotal = 0;
    },
  };
}
