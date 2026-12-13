import { useEffect, useRef, useState } from "react";
import { useStableCallback } from "~/hooks/useStableCallback";

const mirroredAttribute = (name: string) =>
  name === "class" || name === "style" || name.startsWith("data-");

const isStyle = (node: Node) =>
  node instanceof Element && node.matches('style, link[rel="stylesheet"]');

// Themes change <html> attributes, <head> styles and adopted sheets after the window opens.
function mirrorTheme(child: Window) {
  const root = child.document.documentElement;
  const clones = new Map<Node, Node>();
  const themeCss = child.document.head.appendChild(child.document.createElement("style"));

  const syncRoot = () => {
    for (const name of root.getAttributeNames()) {
      if (mirroredAttribute(name) && !document.documentElement.hasAttribute(name)) {
        root.removeAttribute(name);
      }
    }

    for (const { name, value } of document.documentElement.attributes) {
      if (mirroredAttribute(name)) root.setAttribute(name, value);
    }

    // Theme CSS lives in an adopted sheet, which another document cannot adopt; it orders last.
    const css = document.adoptedStyleSheets
      .map((sheet) => [...sheet.cssRules].map((rule) => rule.cssText).join("\n"))
      .join("\n");

    if (themeCss.textContent !== css) themeCss.textContent = css;
  };

  const add = (node: Node) => {
    if (!isStyle(node) || clones.has(node)) return;
    const clone = node.cloneNode(true);
    clones.set(node, clone);
    child.document.head.insertBefore(clone, themeCss);
  };

  syncRoot();

  for (const node of document.head.childNodes) add(node);

  const rootObserver = new MutationObserver(syncRoot);
  rootObserver.observe(document.documentElement, { attributes: true });

  const headObserver = new MutationObserver((records) => {
    for (const record of records) {
      for (const node of record.removedNodes) {
        const clone = clones.get(node);
        clones.delete(node);

        if (clone) child.document.head.removeChild(clone);
      }

      for (const node of record.addedNodes) add(node);
    }
  });

  headObserver.observe(document.head, { childList: true });

  return () => {
    rootObserver.disconnect();
    headObserver.disconnect();
  };
}

type Frames = Pick<Window, "requestAnimationFrame" | "cancelAnimationFrame">;

// Base UI animates popups on this realm's requestAnimationFrame, which a hidden main window never runs,
// so a dialog in a pop-out stayed invisible and blocked clicks. While the main window is hidden, pop-out frames stand in.
const popups = new Set<Window>();
const pending = new Map<number, () => void>();
let native: Frames | undefined;
let lastFrame = 0;

function requestSharedFrame(callback: FrameRequestCallback) {
  // Negative ids never collide with native ids, which stay valid after the natives are restored.
  const id = --lastFrame;
  const main = native ?? window;
  const cancels: Array<() => void> = [];

  for (const win of [window, ...popups]) {
    if (win.closed) continue;

    const frames: Frames = win === window ? main : win;

    const frame = frames.requestAnimationFrame.call(win, (time) => {
      if (!pending.has(id) || (win !== window && !document.hidden)) return;

      cancelSharedFrame(id);
      callback(time + win.performance.timeOrigin - performance.timeOrigin);
    });

    cancels.push(() => frames.cancelAnimationFrame.call(win, frame));
  }

  pending.set(id, () => {
    for (const cancel of cancels) cancel();
  });

  return id;
}

function cancelSharedFrame(id: number) {
  if (id >= 0) return (native ?? window).cancelAnimationFrame.call(window, id);

  pending.get(id)?.();
  pending.delete(id);
  restoreFrames();
}

function restoreFrames() {
  if (!native || popups.size > 0) return;

  if (window.requestAnimationFrame === requestSharedFrame) {
    window.requestAnimationFrame = native.requestAnimationFrame;
  }

  if (window.requestAnimationFrame !== native.requestAnimationFrame || pending.size > 0) return;

  if (window.cancelAnimationFrame === cancelSharedFrame) {
    window.cancelAnimationFrame = native.cancelAnimationFrame;
  }

  native = undefined;
}

function shareFrames(child: Window) {
  popups.add(child);

  native ??= {
    requestAnimationFrame: window.requestAnimationFrame,
    cancelAnimationFrame: window.cancelAnimationFrame,
  };
  window.requestAnimationFrame = requestSharedFrame;
  window.cancelAnimationFrame = cancelSharedFrame;

  return () => {
    popups.delete(child);
    restoreFrames();
  };
}

export function useDesktopWindow(onHide: () => void) {
  const [popup, setPopup] = useState<Window | null>(null);
  const hide = useStableCallback(onHide);
  const opening = useRef(false);
  const stopMirror = useRef<() => void>(undefined);
  const mounted = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- A window opened after its owner unmounted would never be closed.
  useEffect(() => {
    mounted.current = true;

    return () => {
      mounted.current = false;
    };
  }, []);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- The child window shares its owner's lifetime and reports a native close.
  useEffect(() => {
    if (!popup) return;
    let shown = true;

    // Runs while the child document is still alive, so the owner can adopt its nodes back.
    const release = () => {
      if (!shown) return;
      shown = false;
      stopMirror.current?.();
      hide();
    };

    const closed = () => {
      release();
      setPopup(null);
    };

    const leave = () => popup.close();
    const unshare = shareFrames(popup);
    popup.addEventListener("pagehide", closed);
    window.addEventListener("pagehide", leave);

    return () => {
      popup.removeEventListener("pagehide", closed);
      window.removeEventListener("pagehide", leave);
      release();
      unshare();
      popup.close();
    };
  }, [popup, hide]);

  /** Resolves null when the browser blocked the window, undefined when nothing opened. */
  async function open(title: string) {
    if (opening.current) return undefined;
    opening.current = true;

    const target = await Promise.resolve(
      window.desktopBridge?.prepareDesktopWindow
        ? window.desktopBridge.prepareDesktopWindow()
        : "_blank",
    ).finally(() => {
      opening.current = false;
    });

    if (!target || !mounted.current) return undefined;
    const child = window.open("about:blank", target, "popup,width=1280,height=820");

    if (!child) return null;
    child.document.title = title;
    child.document.body.className = "h-screen";
    stopMirror.current = mirrorTheme(child);
    setPopup(child);

    return child;
  }

  return { popup, open };
}
