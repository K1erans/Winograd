import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import {
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  useRef,
  useState,
} from "react";

import { getLocalStorageItem, setLocalStorageItem } from "~/hooks/useLocalStorage";
import { cn } from "~/lib/utils";

/** The grip a resize divider shows; place it inside the divider, which must carry `group/resizable`. */
export function ResizableGrip({
  direction,
  className,
}: {
  /** The way the divider drags. */
  direction: "horizontal" | "vertical";
  className?: string;
}) {
  return (
    <span
      aria-hidden
      data-slot="resizable-grip"
      className={cn(
        "pointer-events-none absolute top-1/2 left-1/2 z-10 -translate-1/2 rounded-full bg-foreground/20 transition-colors duration-150 group-hover/resizable:bg-foreground/45 group-focus-visible/resizable:bg-primary group-active/resizable:bg-primary",
        direction === "horizontal" ? "h-6 w-1" : "h-1 w-6",
        className,
      )}
    />
  );
}

const RatioSchema = Schema.Finite;
const MIN_RATIO = 0.2;
const MAX_RATIO = 0.8;
const KEYBOARD_STEP = 0.05;
const RATIO_PROPERTY = "--resizable-split-ratio";

const clampRatio = (ratio: number) =>
  Number.isFinite(ratio) ? Math.max(MIN_RATIO, Math.min(MAX_RATIO, ratio)) : 0.5;

function readRatio(storageKey: string): number | null {
  try {
    return getLocalStorageItem(storageKey, RatioSchema);
  } catch {
    return null;
  }
}

/** Two panes stacked top and bottom with a divider that drags between them; the split persists. */
export function ResizableSplit(props: {
  storageKey: string;
  label: string;
  top: ReactNode;
  bottom: ReactNode;
}) {
  const gt = useGT();
  const containerRef = useRef<HTMLDivElement>(null);
  const draggingPointer = useRef<number | null>(null);
  const [ratio, setRatio] = useState(() => clampRatio(readRatio(props.storageKey) ?? 0.5));

  const commit = (next: number) => {
    const clamped = clampRatio(next);
    setRatio(clamped);

    try {
      setLocalStorageItem(props.storageKey, clamped, RatioSchema);
    } catch {
      // The split still works for this session without browser storage.
    }
  };

  const ratioAt = (clientY: number) => {
    const rect = containerRef.current?.getBoundingClientRect();

    return rect && rect.height > 0 ? (clientY - rect.top) / rect.height : ratio;
  };

  // Drag frames write the property directly; React only renders the committed ratio.
  const preview = (value: number) =>
    containerRef.current?.style.setProperty(RATIO_PROPERTY, String(clampRatio(value)));

  const endDrag = (event: PointerEvent<HTMLDivElement>, keep: boolean) => {
    if (draggingPointer.current !== event.pointerId) return;
    draggingPointer.current = null;
    document.body.style.removeProperty("cursor");

    if (keep) commit(ratioAt(event.clientY));
    else preview(ratio);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
    event.preventDefault();
    commit(ratio + (event.key === "ArrowUp" ? -KEYBOARD_STEP : KEYBOARD_STEP));
  };

  return (
    <div
      ref={containerRef}
      className="flex min-h-0 flex-1 flex-col"
      // SAFETY: CSSProperties has no index signature for the custom ratio property.
      style={{ [RATIO_PROPERTY]: String(ratio) } as CSSProperties}
    >
      <div
        className="flex min-h-0 flex-col overflow-hidden"
        style={{ flex: `0 0 calc(var(${RATIO_PROPERTY}) * 100%)` }}
      >
        {props.top}
      </div>
      <div
        role="separator"
        aria-orientation="horizontal"
        aria-label={props.label}
        aria-valuenow={Math.round(ratio * 100)}
        aria-valuemin={MIN_RATIO * 100}
        aria-valuemax={MAX_RATIO * 100}
        aria-valuetext={gt("{percent}% above", { percent: Math.round(ratio * 100) })}
        tabIndex={0}
        className="group/resizable relative z-10 h-px shrink-0 cursor-row-resize touch-none bg-border outline-none select-none before:absolute before:inset-x-0 before:-top-1.5 before:h-3"
        onKeyDown={onKeyDown}
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          event.preventDefault();
          event.currentTarget.setPointerCapture(event.pointerId);
          draggingPointer.current = event.pointerId;
          document.body.style.cursor = "row-resize";
        }}
        onPointerMove={(event) => {
          if (draggingPointer.current === event.pointerId) preview(ratioAt(event.clientY));
        }}
        onPointerUp={(event) => endDrag(event, true)}
        onPointerCancel={(event) => endDrag(event, false)}
        onLostPointerCapture={(event) => endDrag(event, true)}
        onDoubleClick={() => commit(0.5)}
      >
        <ResizableGrip direction="vertical" />
      </div>
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">{props.bottom}</div>
    </div>
  );
}
