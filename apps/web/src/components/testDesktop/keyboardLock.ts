import { use, useEffect, useState, type RefObject } from "react";
import { DesktopChrome } from "./FullscreenBar";

type KeyboardLock = { lock?(): Promise<void>; unlock?(): void };

/**
 * While this viewer has control, focuses the canvas in whichever window holds it, and locks system
 * keys (Alt+Tab, Super, Ctrl+W) to it while its document is full screen around it. `host` is the
 * pop-out window, so the hook follows the canvas when it moves. Returns whether the lock is held.
 */
export function useDesktopKeyboardLock(
  canvas: RefObject<HTMLCanvasElement | null>,
  control: boolean,
  host?: Window | null,
): boolean {
  const { poppedOut } = use(DesktopChrome);
  const [held, setHeld] = useState(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Control and full screen are external states; focus and keyboard lock follow both in the canvas's own window.
  useEffect(() => {
    const screen = canvas.current;

    // The pop-out remounts the canvas in its own document; wait for that canvas.
    if (!screen || !control || (host && screen.ownerDocument !== host.document)) return;

    const doc = screen.ownerDocument;

    // SAFETY: the Keyboard Lock API is Chromium only and missing from TypeScript's DOM types;
    // every member is optional and feature-detected below.
    const keyboard = (doc.defaultView?.navigator as { keyboard?: KeyboardLock } | undefined)
      ?.keyboard;

    let locked = false;
    let attempt = {};

    const sync = () => {
      const full = !!doc.fullscreenElement?.contains(screen);

      if (full !== locked) {
        locked = full;
        const current = {};
        attempt = current;

        if (full) {
          void keyboard?.lock?.().then(
            () => {
              if (current === attempt) setHeld(true);
            },
            () => {},
          );
        } else {
          keyboard?.unlock?.();
          setHeld(false);
        }
      }

      screen.focus({ preventScroll: true });
    };

    sync();
    doc.addEventListener("fullscreenchange", sync);

    return () => {
      doc.removeEventListener("fullscreenchange", sync);

      if (locked) keyboard?.unlock?.();
      attempt = {};
      setHeld(false);
    };
  }, [
    canvas,
    control,
    host,
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Popping the panel out moves the canvas to another window, so follow its new document.
    poppedOut,
  ]);

  return control && held;
}
