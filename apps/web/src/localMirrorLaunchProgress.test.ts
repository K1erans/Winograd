import {
  EnvironmentId,
  type DesktopLocalMirrorBridge,
  type DesktopLocalMirrorOpenProgress,
} from "@t3tools/contracts";
import * as Predicate from "effect/Predicate";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  attachLocalMirrorLaunchProgress,
  formatLaunchGateProgressDescription,
  type LaunchProgressToastApi,
} from "./localMirrorLaunchProgress";

const envId = EnvironmentId.make("env-1");

function makeProgress(
  overrides: Partial<DesktopLocalMirrorOpenProgress> = {},
): DesktopLocalMirrorOpenProgress {
  return {
    openSessionId: "sess-1",
    environmentId: envId,
    workspaceRoot: "/remote/repo",
    phase: "wave1",
    wave0Complete: true,
    wave1Complete: false,
    completedFiles: 40,
    totalFiles: 120,
    wave1BytesReceived: 500_000,
    wave1TotalBytes: 2_000_000,
    etaMs: 1800,
    editorClass: "heavy-indexer",
    isSlowWan: true,
    showProgressUi: true,
    canOpenNow: true,
    ...overrides,
  };
}

describe("localMirrorLaunchProgress", () => {
  it("formats live progress descriptions with file counts and rounded ETA seconds", () => {
    expect(formatLaunchGateProgressDescription(makeProgress({ etaMs: 1800 }))).toContain(
      "40 / 120",
    );
    expect(formatLaunchGateProgressDescription(makeProgress({ etaMs: 1800 }))).toContain("2s");
    expect(
      formatLaunchGateProgressDescription(
        makeProgress({ completedFiles: 10, totalFiles: 50, etaMs: null }),
      ),
    ).toContain("10 / 50");
  });

  it("shows a slow-WAN progress toast with live ETA, Cancel, and Open now override, and closes on launch or dispose", () => {
    const progressListeners: Array<(progress: DesktopLocalMirrorOpenProgress) => void> = [];

    const emitProgress = (progress: DesktopLocalMirrorOpenProgress) => {
      for (const cb of progressListeners) cb(progress);
    };

    const unsubscribe = vi.fn();
    const cancelOpenWorkspace = vi.fn(async () => undefined);
    const openWorkspaceNow = vi.fn(async () => undefined);

    const mirror: DesktopLocalMirrorBridge = {
      materializeFile: vi.fn(),
      closeFile: vi.fn(),
      listStatus: vi.fn(),
      openWorkspace: vi.fn(),
      stopMirror: vi.fn(),
      getMirrorState: vi.fn(),
      listMirrors: vi.fn(),
      onAccessRequest: vi.fn(() => () => undefined),
      resolveAccess: vi.fn(),
      onStatusChange: vi.fn(() => () => undefined),
      onMirrorStateChange: vi.fn(() => () => undefined),
      cancelOpenWorkspace,
      openWorkspaceNow,
      onOpenProgress: (cb) => {
        progressListeners.push(cb);

        return unsubscribe;
      },
    };

    const add = vi.fn<LaunchProgressToastApi["add"]>(() => "toast-1");
    const update = vi.fn<LaunchProgressToastApi["update"]>();
    const close = vi.fn<LaunchProgressToastApi["close"]>();
    const toastApi: LaunchProgressToastApi = { add, update, close };

    const handle = attachLocalMirrorLaunchProgress({
      mirror,
      openSessionId: "sess-1",
      toastApi,
    });

    // Unrelated session or fast link (showProgressUi: false) does not pop a toast.
    emitProgress(makeProgress({ openSessionId: "other-session" }));
    emitProgress(makeProgress({ isSlowWan: false, showProgressUi: false }));
    expect(add).not.toHaveBeenCalled();

    // Slow WAN heavy indexer opens the toast with Open now + Cancel controls.
    emitProgress(makeProgress());
    expect(add).toHaveBeenCalledTimes(1);

    const firstToastOptions = add.mock.calls[0]?.[0];
    const openNowHandler = firstToastOptions?.actionProps?.onClick;
    const cancelHandler = firstToastOptions?.data?.secondaryActionProps?.onClick;

    expect(Predicate.isFunction(openNowHandler)).toBe(true);
    expect(Predicate.isFunction(cancelHandler)).toBe(true);

    // SAFETY: Toast button click handlers do not read the MouseEvent argument.
    openNowHandler?.(undefined as never);
    expect(openWorkspaceNow).toHaveBeenCalledWith({ openSessionId: "sess-1" });

    // SAFETY: Toast button click handlers do not read the MouseEvent argument.
    cancelHandler?.(undefined as never);
    expect(cancelOpenWorkspace).toHaveBeenCalledWith({ openSessionId: "sess-1" });

    // Subsequent slow-WAN ticks update the existing toast in place.
    emitProgress(makeProgress({ completedFiles: 80, etaMs: 900 }));
    expect(update).toHaveBeenCalledTimes(1);
    expect(update.mock.calls[0]?.[0]).toBe("toast-1");

    // Launching closes the toast.
    emitProgress(makeProgress({ phase: "launching", showProgressUi: false }));
    expect(close).toHaveBeenCalledWith("toast-1");

    handle.dispose();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });
});
