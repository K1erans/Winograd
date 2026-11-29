import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { useThreadFeedLanding } from "./useThreadFeedLanding";

it("a previous thread's landing fallback does not hide the next thread's landed feed", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  let landing: ReturnType<typeof useThreadFeedLanding> | undefined;

  function Feed(props: { threadKey: string }) {
    landing = useThreadFeedLanding(props.threadKey, true);

    return null;
  }

  const root = createRoot(document.createElement("div"));

  try {
    act(() => root.render(<Feed threadKey="a" />));
    act(() => landing!.armFallback());
    act(() => vi.advanceTimersByTime(500));

    act(() => root.render(<Feed threadKey="b" />));
    act(() => landing!.armFallback());
    act(() => landing!.land());
    expect(landing!.settling).toBe(false);

    act(() => vi.advanceTimersByTime(500));
    expect(landing!.settling).toBe(false);
  } finally {
    act(() => root.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
