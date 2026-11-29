import { Predicate } from "effect";

export type PreviewAction =
  | "toggle-panel"
  | "refresh"
  | "back"
  | "forward"
  | "focus-url"
  | "zoom-in"
  | "zoom-out"
  | "reset-zoom"
  | "find";

const EVENT_NAME = "t3code:preview-action";

export function dispatchPreviewAction(action: PreviewAction): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent<PreviewAction>(EVENT_NAME, { detail: action }));
}

export function subscribePreviewAction(listener: (action: PreviewAction) => void): () => void {
  if (typeof window === "undefined") return () => {};

  const handler = (event: Event) => {
    // SAFETY: only dispatchPreviewAction emits EVENT_NAME, always as a CustomEvent; detail is re-checked below.
    const detail = (event as CustomEvent<PreviewAction>).detail;

    if (Predicate.isString(detail)) listener(detail);
  };

  window.addEventListener(EVENT_NAME, handler);

  return () => window.removeEventListener(EVENT_NAME, handler);
}
