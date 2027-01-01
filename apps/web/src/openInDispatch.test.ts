import {
  AuthOrchestrationOperateScope,
  EnvironmentAuthorizationError,
} from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  DesktopLocalMirrorBridge,
  DesktopLocalMirrorOpenProgress,
  DesktopLocalMirrorOpenWorkspaceInput,
} from "@t3tools/contracts/ipc";
import {
  LOCAL_MIRROR_PREWARM_DWELL_MS,
  type MeteredConnectionSnapshot,
} from "@t3tools/shared/localMirrorPrewarm";
import * as Cause from "effect/Cause";
import * as Predicate from "effect/Predicate";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { afterEach, assert, describe, expect, it, vi } from "vite-plus/test";

const rmMocks = vi.hoisted(() => ({
  confirm: vi.fn<() => Promise<boolean> | undefined>(),
  toastAdd: vi.fn(),
}));

vi.mock("~/confirmDialog", () => ({ requestConfirmDialog: rmMocks.confirm }));

vi.mock("./components/ui/toast", () => ({ toastManager: { add: rmMocks.toastAdd } }));

import type { toastManager } from "./components/ui/toast";
import * as D from "./openInDispatch";
import type { RemoteOpenResolution } from "./remoteOpen";
import * as LM from "./state/localMirrorStatus";
import {
  makeMockLocalLauncher as mkL,
  makeMockLocalMirror as mkM,
  MOCK_SAFETY_VALVE,
} from "./test-localMirror";

afterEach(() => vi.useRealTimers());

const E = EnvironmentId.make("environment-1");
const SSH = { kind: "ssh-alias", host: "box", username: "dev" } as const;
const LOC: RemoteOpenResolution = { state: { mode: "local-exec" }, isResolved: true };
const UNR: RemoteOpenResolution = { state: { mode: "local-exec" }, isResolved: false };
const RSSH: RemoteOpenResolution = { state: { mode: "remote-links", host: SSH }, isResolved: true };
const RNO: RemoteOpenResolution = { state: { mode: "remote-unavailable" }, isResolved: true };
const DT = { canOperateHost: false, hasDesktopLocalLauncher: true, hasDesktopLocalMirror: true };
const M = { ...DT, remoteOpen: RSSH, serverSupportsLocalMirror: true, canReadRemoteFiles: true };

const mkEx = (ov: Partial<D.OpenInDispatchExecutor<never>> = {}) => {
  const openInServerEditor = vi.fn(async () => AsyncResult.success(undefined));
  const openRemoteUrl = vi.fn(async () => true);
  const envId = "environmentId" in ov ? (ov.environmentId ?? null) : E;

  const executor: D.OpenInDispatchExecutor<never> = {
    environmentId: envId,
    remoteOpen: ov.remoteOpen ?? LOC,
    checkHostScope: ov.checkHostScope ?? (() => true),
    openInServerEditor,
    openRemoteUrl,
    ...ov,
  };

  return { openInServerEditor, openRemoteUrl, executor };
};

const ok = async (req: D.OpenInDispatchRequest, ex: D.OpenInDispatchExecutor<never>) =>
  assert(AsyncResult.isSuccess(await D.executeOpenInDispatch(req, ex)));

const fail = async (req: D.OpenInDispatchRequest, ex: D.OpenInDispatchExecutor<never>) => {
  const r = await D.executeOpenInDispatch(req, ex);
  assert(Predicate.isTagged(r, "Failure"));

  return Cause.squash(r.cause);
};

const ed = (
  targetPath: string,
  extra?: Partial<Extract<D.OpenInDispatchRequest, { action: "open-editor" }>>,
): Extract<D.OpenInDispatchRequest, { action: "open-editor" }> => ({
  action: "open-editor",
  targetPath,
  editor: "vscode",
  ...extra,
});

describe("openInDispatch", () => {
  it("resolves modes and dispatches local-exec, SSH, desktop-local, H2/H3/M5/L3/L4, safety valve, and progress", async () => {
    const mode = (ov: Partial<D.ResolveOpenInDispatchModeInput>) => {
      const m = D.resolveOpenInDispatchMode({
        environmentId: E,
        remoteOpen: LOC,
        canOperateHost: true,
        ...ov,
      });

      return m.kind === "unavailable" ? `${m.kind}:${m.reason}` : m.kind;
    };

    const noDesk = {
      remoteOpen: RNO,
      canOperateHost: false,
      hasDesktopLocalMirror: false,
      serverSupportsLocalMirror: true,
    };

    const cases: ReadonlyArray<readonly [Partial<D.ResolveOpenInDispatchModeInput>, string]> = [
      [{}, "local-exec"],
      [{ canOperateHost: false }, "unavailable:unauthorized"],
      [{ remoteOpen: RSSH, canOperateHost: false }, "remote-ssh"],
      [{ remoteOpen: RNO }, "unavailable:no-route"],
      [{ remoteOpen: UNR }, "unavailable:unresolved"],
      [{ environmentId: null }, "unavailable:no-environment"],
      [
        { ...DT, environmentId: null, remoteOpen: RNO, transport: "desktop-local" },
        "desktop-local",
      ],
      [{ transport: "remote-ssh" }, "unavailable:no-route"],
      [{ ...DT, remoteOpen: RSSH, serverSupportsLocalMirror: false }, "remote-ssh"],
      [
        { ...DT, remoteOpen: RNO, serverSupportsLocalMirror: false },
        "unavailable:server-upgrade-required",
      ],
      [{ ...DT, remoteOpen: RNO }, "unavailable:unresolved"],
      [noDesk, "unavailable:desktop-required"],
      [M, "local-mirror"],
      [{ ...M, preferSshOpen: true }, "remote-ssh"],
      [{ ...M, transport: "remote-ssh" }, "remote-ssh"],
    ];

    for (const [ov, exp] of cases) expect(mode(ov)).toBe(exp);

    let allow = true;
    const loc = mkEx({ checkHostScope: () => allow });
    await ok(ed("file:///w/a%20b.md#L12C4", { projectRoot: "/w" }), loc.executor);

    const expIn = {
      cwd: "/w/a b.md",
      editor: "vscode",
      position: { line: 12, column: 4 },
      projectRoot: "/w",
    };

    expect(loc.openInServerEditor).toHaveBeenCalledWith({ environmentId: E, input: expIn });
    allow = false;
    const authErr = await fail(ed("/w/a.ts"), loc.executor);
    expect(authErr).toBeInstanceOf(EnvironmentAuthorizationError);
    expect(authErr).toMatchObject({ requiredScope: AuthOrchestrationOperateScope });

    const ssh = mkEx({ remoteOpen: RSSH, checkHostScope: () => false });
    await ok(ed("/w/p/a.ts", { isFile: true }), ssh.executor);
    expect(ssh.openRemoteUrl).toHaveBeenCalledWith(
      "vscode://vscode-remote/ssh-remote+dev%40box/w/p/a.ts:1:1",
    );

    const dlL = mkL();
    const dlEx = mkEx({ environmentId: null, remoteOpen: RNO, desktopLocalLauncher: dlL }).executor;
    await ok(
      {
        action: "open-profile",
        targetPath: "file:///c/foo%24(x).ts",
        profileId: "e",
        isFile: true,
      },
      dlEx,
    );
    expect(dlL.openProfile).toHaveBeenCalledWith({
      path: "/c/foo$(x).ts",
      profileId: "e",
      isFile: true,
    });
    expect(await fail(ed("/w/a"), mkEx({ environmentId: null }).executor)).toBeInstanceOf(
      D.OpenInEnvironmentRequiredError,
    );
    expect(await fail(ed("/w/a"), mkEx({ remoteOpen: RNO }).executor)).toBeInstanceOf(
      D.OpenInDispatchUnavailableError,
    );

    // Remote local-mirror: H3 plain path:line:col, H2 fail closed, M5 subfolder reuse, L4 unique session ID
    const [launcher, mirror] = [mkL(), mkM()];

    const remOpts = {
      remoteOpen: RSSH,
      environmentLabel: "Prod",
      desktopLocalLauncher: launcher,
      desktopLocalMirror: mirror,
      serverSupportsLocalMirror: true,
      checkReadRemoteFilesScope: () => true,
    };

    const rem = mkEx(remOpts).executor;
    await ok(ed("/srv/repo/src/app.ts:12:3", { isFile: true, projectRoot: "/srv/repo" }), rem);
    expect(mirror.materializeFile).toHaveBeenCalledWith({
      environmentId: E,
      environmentLabel: "Prod",
      workspaceRoot: "/srv/repo",
      relativePath: "src/app.ts",
    });
    const fPath = "/cache/winograd/f/box-1234/repo-abcd/src/app.ts";
    expect(launcher.openPath).toHaveBeenCalledWith({
      path: fPath,
      editor: "vscode",
      position: { line: 12, column: 3 },
    });

    const badProf = {
      action: "open-profile" as const,
      targetPath: "/srv/repo/src/app.ts",
      profileId: "e",
      isFile: true,
    };

    expect(await fail(badProf, rem)).toBeInstanceOf(D.OpenInDispatchFailedError);
    expect(launcher.openProfile).not.toHaveBeenCalled();

    const subPath = "/cache/winograd/m/box-1234/repo-abcd/packages/web";
    await ok(
      ed("/srv/repo/packages/web", { workspaceRoot: "/srv/repo", editor: "cursor", isFile: false }),
      rem,
    );
    expect(launcher.openPath).toHaveBeenLastCalledWith({ path: subPath, editor: "cursor" });
    await ok(
      { action: "open-terminal", targetPath: "/srv/repo/packages/web", workspaceRoot: "/srv/repo" },
      rem,
    );
    expect(launcher.openInTerminal).toHaveBeenCalledWith({ path: subPath });
    const openCalls = vi.mocked(mirror.openWorkspace).mock.calls;
    expect(openCalls[0]?.[0].openSessionId).not.toBe(openCalls[1]?.[0].openSessionId);

    // Safety valve
    const runValve = async (d: LM.LocalMirrorSafetyValveDecision) => {
      const calls: DesktopLocalMirrorOpenWorkspaceInput[] = [];

      const okRes = {
        ok: true as const,
        localPath: "/cache/m/p/r",
        syncedFiles: 120,
        skippedLargeFiles: 0,
        conflictCount: 0,
      };

      const svRes = {
        ok: false as const,
        code: "safety-valve-exceeded" as const,
        message: "exceeded",
        safetyValve: MOCK_SAFETY_VALVE,
      };

      const vm = mkM({
        openWorkspace: async (i) => {
          calls.push(i);

          return i.proceedDespiteSafetyValve ||
            i.filterOverrides?.excludeGlobs.includes("datasets/**")
            ? okRes
            : svRes;
        },
      });

      const vEx = mkEx({
        remoteOpen: RNO,
        desktopLocalLauncher: mkL(),
        desktopLocalMirror: vm,
        serverSupportsLocalMirror: true,
        checkReadRemoteFilesScope: () => true,
        onSafetyValveExceeded: async () => d,
      }).executor;

      return { res: await D.executeOpenInDispatch(ed("/srv/repo"), vEx), calls };
    };

    const exclDec = {
      action: "exclude-directory" as const,
      directoryPath: "datasets",
      nextFilter: { includeGlobs: [], excludeGlobs: ["datasets/**"] },
    };

    expect((await runValve(exclDec)).calls[1]?.filterOverrides?.excludeGlobs).toEqual([
      "datasets/**",
    ]);
    expect((await runValve({ action: "proceed" })).calls[1]?.proceedDespiteSafetyValve).toBe(true);
    expect(Predicate.isTagged((await runValve({ action: "cancel" })).res, "Failure")).toBe(true);

    // Launch progress toast
    const prog: DesktopLocalMirrorOpenProgress = {
      openSessionId: "s1",
      environmentId: E,
      workspaceRoot: "/srv/repo",
      phase: "wave1",
      wave0Complete: true,
      wave1Complete: false,
      completedFiles: 40,
      totalFiles: 120,
      wave1BytesReceived: 5e5,
      wave1TotalBytes: 2e6,
      etaMs: 1800,
      editorClass: "heavy-indexer",
      isSlowWan: true,
      showProgressUi: true,
      canOpenNow: true,
    };

    let cb: ((p: DesktopLocalMirrorOpenProgress) => void) | undefined;
    const cancelOpenWorkspace = vi.fn(async (_i: { readonly openSessionId: string }) => undefined);
    const openWorkspaceNow = vi.fn(async (_i: { readonly openSessionId: string }) => undefined);
    const add = vi.fn((_o: Parameters<typeof toastManager.add>[0]) => "t1");
    const close = vi.fn();

    const pm = mkM({
      cancelOpenWorkspace,
      openWorkspaceNow,
      onOpenProgress: (f) => ((cb = f), () => undefined),
    });

    const h = D.attachLocalMirrorLaunchProgress({
      mirror: pm,
      openSessionId: "s1",
      toastApi: { add, update: vi.fn(), close },
    });

    expect(D.formatLaunchGateProgressDescription(prog)).toMatch(/40 \/ 120.*2s/);
    cb?.(prog);
    const toastArg = add.mock.calls[0]?.[0];
    // SAFETY: toast button handlers take no event args in attachLocalMirrorLaunchProgress.
    (toastArg?.actionProps?.onClick as (() => void) | undefined)?.();
    // SAFETY: toast button handlers take no event args in attachLocalMirrorLaunchProgress.
    (toastArg?.data?.secondaryActionProps?.onClick as (() => void) | undefined)?.();
    const sid = { openSessionId: "s1" };
    expect([openWorkspaceNow.mock.calls[0]?.[0], cancelOpenWorkspace.mock.calls[0]?.[0]]).toEqual([
      sid,
      sid,
    ]);
    cb?.({ ...prog, phase: "launching", showProgressUi: false });
    expect(close).toHaveBeenCalledWith("t1");
    h.dispose();
  });

  it("guards dirty/conflicted mirror removal (H1) and enforces pre-warm dwell/hover/metered rules (L6)", async () => {
    const id = { environmentId: E, workspaceRoot: "/srv/repo" };

    const prot = {
      removed: false,
      action: "protected" as const,
      reclaimedBytes: 0,
      reason: "dirty" as const,
    };

    const removeMirror = vi
      .fn<NonNullable<DesktopLocalMirrorBridge["removeMirror"]>>()
      .mockResolvedValueOnce({ removed: true, action: "trashed", reclaimedBytes: 2048 })
      .mockResolvedValueOnce(prot)
      .mockResolvedValueOnce(prot)
      .mockResolvedValueOnce({ removed: true, action: "trashed", reclaimedBytes: 4096 })
      .mockResolvedValueOnce({ removed: false, action: "not-found", reclaimedBytes: 0 })
      .mockRejectedValueOnce(new Error("IPC disconnected"));

    const prev = globalThis.window;
    const win = { desktopBridge: { localMirror: { removeMirror } }, confirm: vi.fn(() => false) };
    Object.defineProperty(globalThis, "window", { configurable: true, value: win });

    try {
      rmMocks.confirm.mockReset();
      rmMocks.toastAdd.mockReset();
      expect(await LM.removeLocalMirror(id)).toEqual({ removed: true, reclaimedBytes: 2048 });
      expect(removeMirror).toHaveBeenCalledWith({ ...id, force: false });

      const dirty = { ...id, pendingLocalChanges: 3, conflictCount: 2 };
      rmMocks.toastAdd.mockReset();
      rmMocks.confirm.mockReturnValueOnce(Promise.resolve(false));
      expect(await LM.removeLocalMirror(dirty)).toEqual({ removed: false, cancelled: true });
      expect(rmMocks.confirm).toHaveBeenCalledWith(
        expect.stringContaining("3 unpushed edits and 2 unresolved conflicts"),
        expect.objectContaining({ variant: "destructive" }),
      );
      expect(rmMocks.toastAdd).not.toHaveBeenCalled();

      rmMocks.confirm.mockReturnValueOnce(Promise.resolve(true));
      expect(await LM.removeLocalMirror(dirty)).toEqual({ removed: true, reclaimedBytes: 4096 });
      expect(removeMirror).toHaveBeenLastCalledWith({ ...id, force: true });
      expect(rmMocks.toastAdd).toHaveBeenLastCalledWith(
        expect.objectContaining({ type: "success" }),
      );

      rmMocks.toastAdd.mockReset();
      expect([await LM.removeLocalMirror(id), rmMocks.toastAdd.mock.calls.length]).toEqual([
        { removed: false },
        0,
      ]);
      expect(await LM.removeLocalMirror(id)).toEqual({ removed: false });
      expect(rmMocks.toastAdd).toHaveBeenCalledWith(
        expect.objectContaining({ type: "error", description: "IPC disconnected" }),
      );
    } finally {
      Object.defineProperty(globalThis, "window", { configurable: true, value: prev });
    }

    vi.useFakeTimers();
    const warm = async () => ({ status: "warmed" as const });

    const bridge = {
      prewarmProject: vi.fn(warm),
      prewarmWorktree: vi.fn(warm),
      cancelPrewarm: vi.fn(async () => undefined),
      setPrewarmEnabled: vi.fn(async () => undefined),
    };

    let conn: MeteredConnectionSnapshot = { saveData: false };
    const ctrl = LM.createWebLocalMirrorPrewarmController({ bridge, getConnection: () => conn });
    const base = { ...id, projectId: "p1" };
    const leaveEarly = ctrl.enterProject(base);
    vi.advanceTimersByTime(LOCAL_MIRROR_PREWARM_DWELL_MS - 1);
    leaveEarly();
    vi.advanceTimersByTime(5_000);
    expect(bridge.prewarmProject).not.toHaveBeenCalled();

    const leaveAfter = ctrl.enterProject({ ...base, environmentLabel: "Prod" });
    vi.advanceTimersByTime(LOCAL_MIRROR_PREWARM_DWELL_MS);
    expect(bridge.prewarmProject).toHaveBeenCalledWith({ ...base, environmentLabel: "Prod" });
    ctrl.triggerOpenInHover({ ...base, projectWorkspaceRoot: "/srv/repo" })();
    expect(bridge.cancelPrewarm).not.toHaveBeenCalled();
    leaveAfter();
    expect(bridge.cancelPrewarm).toHaveBeenCalledWith({ ...base, kind: "project" });

    const wt = { environmentId: E, projectId: "p1", workspaceRoot: "/srv/wt-1" };
    ctrl.triggerOpenInHover({ ...wt, projectWorkspaceRoot: "/srv/repo" })();
    expect(bridge.prewarmWorktree).toHaveBeenCalledWith(wt);
    expect(bridge.cancelPrewarm).toHaveBeenLastCalledWith({ ...wt, kind: "worktree" });

    ctrl.enterProject(base);
    ctrl.syncEnabled(false);
    expect(bridge.cancelPrewarm).toHaveBeenLastCalledWith({ kind: "all" });
    vi.advanceTimersByTime(5_000);
    expect(bridge.prewarmProject).toHaveBeenCalledTimes(2);

    ctrl.syncEnabled(true);
    conn = { saveData: true };
    ctrl.handleConnectionChange();
    ctrl.enterWorktree({ environmentId: E, projectId: "p1", workspaceRoot: "/srv/wt-2" });
    expect(bridge.prewarmWorktree).toHaveBeenCalledTimes(1);
  });
});
