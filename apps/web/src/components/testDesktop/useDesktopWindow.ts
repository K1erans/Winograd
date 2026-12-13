import { useEffect, useRef, useState } from "react";
import { useStableCallback } from "~/hooks/useStableCallback";

export function useDesktopWindow(onHide: () => void) {
  const [popup, setPopup] = useState<Window | null>(null);
  const hide = useStableCallback(onHide);
  const opening = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- The child window shares its owner's lifetime and reports a native close.
  useEffect(() => {
    if (!popup) return;

    const close = () => {
      hide();
      setPopup(null);
    };

    popup.addEventListener("pagehide", close);

    return () => {
      popup.removeEventListener("pagehide", close);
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

    if (!target) return undefined;
    const child = window.open("about:blank", target, "popup,width=1280,height=820");

    if (!child) return null;
    child.document.title = title;
    child.document.body.className = "h-screen";
    child.document.documentElement.className = document.documentElement.className;

    for (const style of document.querySelectorAll('style, link[rel="stylesheet"]')) {
      child.document.head.append(style.cloneNode(true));
    }

    setPopup(child);

    return child;
  }

  return { popup, open };
}
