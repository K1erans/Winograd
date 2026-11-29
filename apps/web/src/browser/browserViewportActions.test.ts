import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  EnvironmentId,
  type PreviewViewportSetting,
  ThreadId,
  type PreviewSessionSnapshot,
} from "@t3tools/contracts";

const mocks = vi.hoisted(() => ({
  resize: Symbol("preview-resize"),
  runAtomCommand: vi.fn(),
  updatePreviewServerSnapshot: vi.fn(),
}));

vi.mock("@t3tools/client-runtime/state/runtime", () => ({
  runAtomCommand: mocks.runAtomCommand,
  squashAtomCommandFailure: (result: { readonly error: unknown }) => result.error,
}));

vi.mock("~/rpc/atomRegistry", () => ({ appAtomRegistry: {} }));

vi.mock("~/state/preview", () => ({ previewEnvironment: { resize: mocks.resize } }));

vi.mock("~/previewStateStore", () => ({
  updatePreviewServerSnapshot: mocks.updatePreviewServerSnapshot,
}));

vi.mock("~/components/ui/toast", () => ({ toastManager: { add: vi.fn() } }));

import { commitBrowserViewportChange, queueBrowserViewportCommit } from "./browserViewportActions";
import { isFillViewport, PreviewViewport } from "./browserViewportLayout";

describe("browserViewportActions", () => {
  it("commits viewport changes in order for each tab", async () => {
    let releaseFirst: (() => void) | undefined;
    let markFirstStarted: (() => void) | undefined;

    const firstPending = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const firstStarted = new Promise<void>((resolve) => {
      markFirstStarted = resolve;
    });

    const calls: Array<number> = [];

    const resize = async (setting: PreviewViewportSetting) => {
      if (isFillViewport(setting)) return;
      calls.push(setting.width);

      if (setting.width === 800) {
        markFirstStarted?.();
        await firstPending;
      }
    };

    const first = queueBrowserViewportCommit("tab-serial", () =>
      resize(PreviewViewport.freeform({ width: 800, height: 600 })),
    );

    const second = queueBrowserViewportCommit("tab-serial", () =>
      resize(PreviewViewport.freeform({ width: 900, height: 700 })),
    );

    await firstStarted;
    expect(calls).toEqual([800]);

    releaseFirst?.();
    await Promise.all([first, second]);
    expect(calls).toEqual([800, 900]);
  });

  it("resizes a tab that no preview panel is showing", async () => {
    const threadRef = {
      environmentId: EnvironmentId.make("env-1"),
      threadId: ThreadId.make("thread-1"),
    };

    // SAFETY: the viewport commit reads only the tab id of the returned snapshot.
    const snapshot = { tabId: "tab-1" } as PreviewSessionSnapshot;
    mocks.runAtomCommand.mockResolvedValueOnce(AsyncResult.success(snapshot));
    const viewport = PreviewViewport.freeform({ width: 390, height: 844 });

    await commitBrowserViewportChange(
      { threadRef, tabId: "tab-1", runtimeTabId: "runtime-tab-1" },
      viewport,
    );

    expect(mocks.runAtomCommand).toHaveBeenCalledWith(
      expect.anything(),
      mocks.resize,
      {
        environmentId: threadRef.environmentId,
        input: { threadId: threadRef.threadId, tabId: "tab-1", viewport },
      },
      expect.anything(),
    );
    expect(mocks.updatePreviewServerSnapshot).toHaveBeenCalledWith(threadRef, snapshot);
  });
});
