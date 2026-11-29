import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

vi.mock("react-native-keyboard-controller", () => ({
  KeyboardController: { dismiss: vi.fn(() => Promise.resolve()), isVisible: () => false },
}));

import { useThreadSettingsSheetPresentation } from "./use-thread-settings-sheet-presentation";

it("can open again after the editor leaves before the sheet presents", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const frames: Array<FrameRequestCallback> = [];
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    frames.push(callback);

    return frames.length;
  });
  const onPresent = vi.fn();
  const editorRef = { current: null };
  let presentation: ReturnType<typeof useThreadSettingsSheetPresentation> | undefined;

  function Composer() {
    presentation = useThreadSettingsSheetPresentation({ editorRef, onPresent });

    return null;
  }

  const root = createRoot(document.createElement("div"));

  try {
    act(() => root.render(<Composer />));
    act(() => presentation!.open());
    act(() => frames.shift()!(0));
    expect(onPresent).not.toHaveBeenCalled();
    expect(presentation!.keepsComposerExpanded).toBe(false);

    act(() => presentation!.open());
    expect(presentation!.isActive).toBe(true);
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
