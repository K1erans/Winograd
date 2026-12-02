import { EnvironmentId } from "@t3tools/contracts";
import {
  LOCAL_MIRROR_PREWARM_DWELL_MS,
  type MeteredConnectionSnapshot,
  type PrewarmClock,
} from "@t3tools/shared/localMirrorPrewarm";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  createWebLocalMirrorPrewarmController,
  type WebLocalMirrorPrewarmBridge,
} from "./localMirrorPrewarm";

interface FakeTimer {
  readonly id: number;
  readonly runAtMs: number;
  readonly fn: () => void;
  cancelled: boolean;
}

function createFakeClock(startMs = 0) {
  let nowMs = startMs;
  let nextId = 1;
  const timers: FakeTimer[] = [];

  const clock: PrewarmClock = {
    now: () => nowMs,
    setTimeout: (fn, delayMs) => {
      const id = nextId++;
      timers.push({ id, runAtMs: nowMs + Math.max(0, delayMs), fn, cancelled: false });

      return id;
    },
    clearTimeout: (handle) => {
      const timer = timers.find((entry) => entry.id === handle);

      if (timer !== undefined) timer.cancelled = true;
    },
  };

  const advance = (deltaMs: number) => {
    const targetMs = nowMs + deltaMs;

    while (true) {
      const next = timers
        .filter((timer) => !timer.cancelled && timer.runAtMs <= targetMs)
        .toSorted((a, b) => a.runAtMs - b.runAtMs || a.id - b.id)[0];

      if (next === undefined) break;

      next.cancelled = true;
      nowMs = next.runAtMs;
      next.fn();
    }

    nowMs = targetMs;
  };

  return { clock, advance };
}

function createMockBridge() {
  const prewarmProject = vi.fn<NonNullable<WebLocalMirrorPrewarmBridge["prewarmProject"]>>(() =>
    Promise.resolve({ status: "warmed" as const }),
  );

  const prewarmWorktree = vi.fn<NonNullable<WebLocalMirrorPrewarmBridge["prewarmWorktree"]>>(() =>
    Promise.resolve({ status: "warmed" as const }),
  );

  const cancelPrewarm = vi.fn<NonNullable<WebLocalMirrorPrewarmBridge["cancelPrewarm"]>>(() =>
    Promise.resolve(),
  );

  const setPrewarmEnabled = vi.fn<NonNullable<WebLocalMirrorPrewarmBridge["setPrewarmEnabled"]>>(
    () => Promise.resolve(),
  );

  return {
    bridge: {
      prewarmProject,
      prewarmWorktree,
      cancelPrewarm,
      setPrewarmEnabled,
    } satisfies WebLocalMirrorPrewarmBridge,
    prewarmProject,
    prewarmWorktree,
    cancelPrewarm,
    setPrewarmEnabled,
  };
}

describe("createWebLocalMirrorPrewarmController", () => {
  const envId = EnvironmentId.make("env-remote-1");

  it("triggers project pre-warm after > 3 s dwell and cancels cleanly if user leaves early or after start", () => {
    const fakeClock = createFakeClock();
    const { bridge, prewarmProject, cancelPrewarm } = createMockBridge();

    const controller = createWebLocalMirrorPrewarmController({
      bridge,
      clock: fakeClock.clock,
      getConnection: () => ({ saveData: false }),
    });

    // Leave before 3 s dwell completes -> never dispatches prewarmProject.
    const leaveEarly = controller.enterProject({
      environmentId: envId,
      projectId: "proj-1",
      workspaceRoot: "/srv/repo",
    });

    fakeClock.advance(LOCAL_MIRROR_PREWARM_DWELL_MS - 1);
    expect(prewarmProject).not.toHaveBeenCalled();

    leaveEarly();
    fakeClock.advance(5_000);
    expect(prewarmProject).not.toHaveBeenCalled();
    expect(cancelPrewarm).not.toHaveBeenCalled();

    // Stay > 3 s -> triggers prewarmProject; navigating away afterwards sends cancelPrewarm.
    const leaveAfterStart = controller.enterProject({
      environmentId: envId,
      projectId: "proj-1",
      workspaceRoot: "/srv/repo",
      environmentLabel: "Prod Box",
    });

    fakeClock.advance(LOCAL_MIRROR_PREWARM_DWELL_MS);
    expect(prewarmProject).toHaveBeenCalledTimes(1);
    expect(prewarmProject).toHaveBeenCalledWith({
      environmentId: envId,
      projectId: "proj-1",
      workspaceRoot: "/srv/repo",
      environmentLabel: "Prod Box",
    });

    leaveAfterStart();
    expect(cancelPrewarm).toHaveBeenCalledWith({
      environmentId: envId,
      projectId: "proj-1",
      workspaceRoot: "/srv/repo",
      kind: "project",
    });
  });

  it("pre-warms worktree delta on thread open or Open in hover and cancels on navigate-away", () => {
    const fakeClock = createFakeClock();
    const { bridge, prewarmWorktree, cancelPrewarm } = createMockBridge();

    const controller = createWebLocalMirrorPrewarmController({
      bridge,
      clock: fakeClock.clock,
      getConnection: () => ({ saveData: false }),
    });

    const leaveThread = controller.enterWorktree({
      environmentId: envId,
      projectId: "proj-1",
      workspaceRoot: "/srv/wt-feature",
    });

    expect(prewarmWorktree).toHaveBeenCalledTimes(1);
    expect(prewarmWorktree).toHaveBeenCalledWith({
      environmentId: envId,
      projectId: "proj-1",
      workspaceRoot: "/srv/wt-feature",
    });

    leaveThread();
    expect(cancelPrewarm).toHaveBeenCalledWith({
      environmentId: envId,
      projectId: "proj-1",
      workspaceRoot: "/srv/wt-feature",
      kind: "worktree",
    });

    // Hovering Open in on a worktree triggers worktree delta pre-warm immediately.
    const cancelHover = controller.triggerOpenInHover({
      environmentId: envId,
      projectId: "proj-1",
      workspaceRoot: "/srv/wt-other",
      projectWorkspaceRoot: "/srv/repo",
    });

    expect(prewarmWorktree).toHaveBeenCalledTimes(2);
    expect(prewarmWorktree).toHaveBeenLastCalledWith({
      environmentId: envId,
      projectId: "proj-1",
      workspaceRoot: "/srv/wt-other",
    });

    cancelHover();
    expect(cancelPrewarm).toHaveBeenLastCalledWith({
      environmentId: envId,
      projectId: "proj-1",
      workspaceRoot: "/srv/wt-other",
      kind: "worktree",
    });
  });

  it("blocks and immediately cancels predictive transfers when disabled in Settings or on metered connections", () => {
    const fakeClock = createFakeClock();

    const { bridge, prewarmProject, prewarmWorktree, cancelPrewarm, setPrewarmEnabled } =
      createMockBridge();

    let connection: MeteredConnectionSnapshot = { saveData: false };

    const controller = createWebLocalMirrorPrewarmController({
      bridge,
      clock: fakeClock.clock,
      getConnection: () => connection,
    });

    // Start a project dwell, then disable pre-warming in Settings -> cancels timer and notifies worker.
    controller.enterProject({
      environmentId: envId,
      projectId: "proj-1",
      workspaceRoot: "/srv/repo",
    });

    controller.syncEnabled(false);
    expect(setPrewarmEnabled).toHaveBeenCalledWith({ enabled: false });
    expect(cancelPrewarm).toHaveBeenCalledWith({ kind: "all" });

    fakeClock.advance(5_000);
    expect(prewarmProject).not.toHaveBeenCalled();

    // Worktree trigger while disabled is a no-op.
    controller.enterWorktree({
      environmentId: envId,
      projectId: "proj-1",
      workspaceRoot: "/srv/wt-feature",
    });
    expect(prewarmWorktree).not.toHaveBeenCalled();

    // Re-enable in Settings, then switch to metered connection (saveData: true).
    controller.syncEnabled(true);
    expect(setPrewarmEnabled).toHaveBeenLastCalledWith({ enabled: true });

    connection = { saveData: true };
    controller.handleConnectionChange();
    expect(cancelPrewarm).toHaveBeenCalledTimes(2);

    controller.enterProject({
      environmentId: envId,
      projectId: "proj-1",
      workspaceRoot: "/srv/repo",
    });
    fakeClock.advance(5_000);
    expect(prewarmProject).not.toHaveBeenCalled();

    controller.enterWorktree({
      environmentId: envId,
      projectId: "proj-1",
      workspaceRoot: "/srv/wt-feature",
    });
    expect(prewarmWorktree).not.toHaveBeenCalled();
  });
});
