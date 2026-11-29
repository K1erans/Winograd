import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { useKeyboardSendLift } from "./useKeyboardSendLift";

it("does not let a send abandoned by a thread switch pin the next thread's keyboard lift", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let lift: ReturnType<typeof useKeyboardSendLift> | undefined;

  function Screen(props: { threadKey: string }) {
    lift = useKeyboardSendLift(props.threadKey, true);

    return null;
  }

  const root = createRoot(document.createElement("div"));

  try {
    act(() => root.render(<Screen threadKey="a" />));
    act(() => lift!.start("a"));
    expect(lift!.sendingWithKeyboard).toBe(true);

    act(() => root.render(<Screen threadKey="b" />));
    expect(lift!.sendingWithKeyboard).toBe(false);

    act(() => lift!.start("b"));
    act(() => lift!.abandon("a"));
    expect(lift!.sendingWithKeyboard).toBe(true);

    act(() => lift!.abandon("b"));
    expect(lift!.sendingWithKeyboard).toBe(false);
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
