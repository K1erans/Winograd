import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { lazy, Suspense, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import type { AttachFile } from "./DesktopScreen";

const DesktopPanel = lazy(() => import("./DesktopPanel"));

type Slot = { element: HTMLElement; visible: boolean; onAttachFile: AttachFile | undefined };

const slots = new Map<string, Slot>();
const listeners = new Set<() => void>();

function setSlot(key: string, slot: Slot | undefined) {
  if (slot) slots.set(key, slot);
  else slots.delete(key);

  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);

  return () => listeners.delete(listener);
}

/** Where the right panel shows its thread's desktops; the panel itself lives in DesktopPanelHost. */
export function DesktopSlot(props: {
  threadRef: ScopedThreadRef;
  visible: boolean;
  onAttachFile: AttachFile | undefined;
}) {
  const key = scopedThreadKey(props.threadRef);
  const ref = useRef<HTMLDivElement>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Publishes the slot to the host rendered elsewhere; layout phase so a remount swaps it within one commit.
  useLayoutEffect(() => {
    if (!ref.current) return;
    const slot = { element: ref.current, visible: props.visible, onAttachFile: props.onAttachFile };
    setSlot(key, slot);

    return () => {
      if (slots.get(key) === slot) setSlot(key, undefined);
    };
  }, [key, props.visible, props.onAttachFile]);

  return <div ref={ref} className="size-full min-h-0" />;
}

/** Keeps the thread's desktops mounted while the right panel shows them or any of their windows is open. */
export function DesktopPanelHost(props: { threadRef: ScopedThreadRef }) {
  const key = scopedThreadKey(props.threadRef);
  const slot = useSyncExternalStore(subscribe, () => slots.get(key));
  const [windows, setWindows] = useState(0);

  if (!slot && windows === 0) return null;

  return (
    <Suspense fallback={null}>
      <DesktopPanel
        threadRef={props.threadRef}
        visible={slot?.visible ?? false}
        onAttachFile={slot?.onAttachFile}
        slot={slot?.element ?? null}
        onPoppedOut={(open) => setWindows((count) => count + (open ? 1 : -1))}
      />
    </Suspense>
  );
}
