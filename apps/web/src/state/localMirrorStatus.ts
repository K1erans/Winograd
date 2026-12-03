import {
  createLocalMirrorAccessReader,
  createLocalMirrorRouteWatcher,
} from "@t3tools/client-runtime/state/localMirrorAccess";
import type {
  DesktopLocalMirrorBridge,
  DesktopLocalMirrorFileStatus,
  DesktopLocalMirrorWorkspaceStatus,
  EnvironmentId,
  LocalMirrorFilterOverrides,
  LocalMirrorSafetyValveSummary,
} from "@t3tools/contracts";
import {
  canRunLocalMirrorPrewarm,
  defaultPrewarmClock,
  LOCAL_MIRROR_PREWARM_DWELL_MS,
  type MeteredConnectionSnapshot,
  type PrewarmTimerHandle,
} from "@t3tools/shared/localMirrorPrewarm";
import { msg } from "gt-react";
import { useEffect, useRef, useSyncExternalStore } from "react";

import { toastManager } from "~/components/ui/toast";
import { requestConfirmDialog } from "~/confirmDialog";
import { connectionAtomRuntime } from "../connection/runtime";
import { writeTextToClipboard } from "../hooks/useCopyToClipboard";
import { useClientSettings } from "../hooks/useSettings";
import { m } from "../i18n/messages";
import { announce } from "../lib/announce";
import { formatBytes } from "../lib/formatBytes";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentSession } from "./session";

export type LocalMirrorSnapshot = {
  readonly mirrors: readonly DesktopLocalMirrorWorkspaceStatus[];
  readonly files: readonly DesktopLocalMirrorFileStatus[];
};

const EMPTY: LocalMirrorSnapshot = { mirrors: [], files: [] };

const getBridge = () =>
  typeof window !== "undefined" ? window.desktopBridge?.localMirror : undefined;

export const normalizeWorkspaceRoot = (v: string) => {
  const u = v.replace(/\\/g, "/");

  return u.length > 1 ? u.replace(/\/+$/, "") : u;
};

export const findLocalMirror = (
  mirrors: readonly DesktopLocalMirrorWorkspaceStatus[],
  envId: EnvironmentId | null,
  root: string | null,
) => {
  const trimmed = root?.trim();

  if (envId === null || !trimmed) return null;
  const target = normalizeWorkspaceRoot(trimmed);

  return (
    mirrors.find(
      (m) => m.environmentId === envId && normalizeWorkspaceRoot(m.workspaceRoot) === target,
    ) ?? null
  );
};

type BridgeStore = {
  snapshot: LocalMirrorSnapshot;
  listeners: Set<() => void>;
  stops: Array<() => void>;
  hydrated: boolean;
  mVer: number;
  fVer: number;
};

const stores = new WeakMap<DesktopLocalMirrorBridge, BridgeStore>();

const getStore = (b: DesktopLocalMirrorBridge) =>
  stores.get(b) ??
  stores
    .set(b, { snapshot: EMPTY, listeners: new Set(), stops: [], hydrated: false, mVer: 0, fVer: 0 })
    .get(b)!;

function subscribeToBridge(bridge: DesktopLocalMirrorBridge | undefined, listener: () => void) {
  if (!bridge) return () => {};

  const s = getStore(bridge);
  const emit = () => s.listeners.forEach((fn) => fn());
  s.listeners.add(listener);

  if (s.stops.length === 0) {
    s.stops = [
      bridge.onMirrorStateChange((mirrors) => {
        s.mVer += 1;
        s.snapshot = { ...s.snapshot, mirrors };
        emit();
      }),
      bridge.onStatusChange((files) => {
        s.fVer += 1;
        s.snapshot = { ...s.snapshot, files };
        emit();
      }),
    ];
  }

  if (!s.hydrated) {
    s.hydrated = true;
    const [mVer, fVer] = [s.mVer, s.fVer];
    void Promise.all([
      bridge.listMirrors().catch(() => null),
      bridge.listStatus().catch(() => null),
    ]).then(([mirrors, files]) => {
      const nextM = mirrors !== null && s.mVer === mVer ? mirrors : s.snapshot.mirrors;
      const nextF = files !== null && s.fVer === fVer ? files : s.snapshot.files;

      if (nextM === s.snapshot.mirrors && nextF === s.snapshot.files) return;
      s.snapshot = { mirrors: nextM, files: nextF };
      emit();
    });
  }

  return () => {
    if (s.listeners.delete(listener) && s.listeners.size === 0) {
      s.stops.forEach((stop) => stop());
      s.stops = [];
      s.hydrated = false;
    }
  };
}

export function useLocalMirrorSnapshot(): LocalMirrorSnapshot {
  const bridge = getBridge();

  return useSyncExternalStore(
    (l) => subscribeToBridge(bridge, l),
    () => (bridge ? getStore(bridge).snapshot : EMPTY),
    () => EMPTY,
  );
}

export const useLocalMirrorWorkspaceStatus = (envId: EnvironmentId | null, root: string | null) =>
  findLocalMirror(useLocalMirrorSnapshot().mirrors, envId, root);

const sessionAtoms = {
  registry: appAtomRegistry,
  preparedConnectionAtom: environmentSession.preparedConnectionValueAtom,
  sessionStateAtom: environmentSession.sessionStateAtom,
};

const readLocalMirrorAccess = createLocalMirrorAccessReader({
  ...sessionAtoms,
  runtime: connectionAtomRuntime,
});

export function startDesktopLocalMirrorHost(): () => void {
  const lm = getBridge();

  if (!lm) return () => {};

  const watcher = createLocalMirrorRouteWatcher({
    ...sessionAtoms,
    onRouteChange: (u) => void lm.notifyRouteChange?.(u).catch(() => undefined),
  });

  let [mEnvs, fEnvs] = [new Set<EnvironmentId>(), new Set<EnvironmentId>()];
  const sync = () => watcher.syncWatchedEnvironments(new Set([...mEnvs, ...fEnvs]));

  const stops = [
    lm.onAccessRequest((req) => {
      watcher.watchEnvironment(req.environmentId);
      void readLocalMirrorAccess(req).then((access) =>
        lm.resolveAccess({ requestId: req.requestId, access }),
      );
    }),
    lm.onMirrorStateChange((ms) => {
      mEnvs = new Set(ms.map((m) => m.environmentId));
      sync();
    }),
    lm.onStatusChange((fs) => {
      fEnvs = new Set(fs.map((f) => f.environmentId));
      sync();
    }),
  ];

  return () => {
    stops.forEach((stop) => stop());
    watcher.dispose();
  };
}

export type LocalMirrorSafetyValveDecision =
  | { readonly action: "cancel" | "proceed" }
  | {
      readonly action: "exclude-directory";
      readonly directoryPath: string;
      readonly nextFilter: LocalMirrorFilterOverrides;
    };

export type LocalMirrorSafetyValveRequest = {
  readonly id: number;
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string | null;
  readonly workspaceRoot: string;
  readonly safetyValve: LocalMirrorSafetyValveSummary;
  readonly excludedDirectories: readonly string[];
};

type SvState = { readonly request: LocalMirrorSafetyValveRequest | null; readonly open: boolean };

let svState: SvState = { request: null, open: false };
let svResolve: ((d: LocalMirrorSafetyValveDecision) => void) | null = null;
let svId = 0;
const svListeners = new Set<() => void>();

const publishSv = (next: SvState) => {
  svState = next;
  svListeners.forEach((l) => l());
};

export const readLocalMirrorSafetyValveState = () => svState;

export const subscribeLocalMirrorSafetyValveHost = (l: () => void) => {
  svListeners.add(l);

  return () => {
    if (svListeners.delete(l) && svListeners.size === 0 && svState.request !== null)
      respondToLocalMirrorSafetyValve(svState.request.id, { action: "cancel" });
  };
};

export function respondToLocalMirrorSafetyValve(
  id: number,
  decision: LocalMirrorSafetyValveDecision,
) {
  if (svState.request?.id !== id) return;
  const resolve = svResolve;
  svResolve = null;

  if (svState.open) publishSv({ ...svState, open: false });
  resolve?.(decision);
}

export function requestLocalMirrorSafetyValveDecision(
  input: Omit<LocalMirrorSafetyValveRequest, "id">,
): Promise<LocalMirrorSafetyValveDecision> {
  if (svListeners.size === 0) return Promise.resolve({ action: "cancel" });
  svResolve?.({ action: "cancel" });
  const request: LocalMirrorSafetyValveRequest = { ...input, id: ++svId };

  return new Promise((resolve) => {
    svResolve = resolve;
    publishSv({ request, open: true });
  });
}

export async function copyLocalMirrorPath(localPath: string): Promise<void> {
  const launcher = window.desktopBridge?.localLauncher;

  if (!launcher || !(await launcher.copyPath(localPath)).ok) await writeTextToClipboard(localPath);
}

export async function downloadSkippedLocalMirrorFile(input: {
  readonly environmentId: EnvironmentId;
  readonly workspaceRoot: string;
  readonly relativePath: string;
  readonly environmentLabel?: string | null;
}) {
  const mirror = getBridge();

  if (!mirror) return;

  const res = await (mirror.downloadSkippedFile ?? mirror.materializeFile)({
    environmentId: input.environmentId,
    workspaceRoot: input.workspaceRoot,
    relativePath: input.relativePath,
    ...(input.environmentLabel && { environmentLabel: input.environmentLabel }),
  });

  if (!res.ok)
    return void toastManager.add({
      type: "error",
      title: m(msg("Failed to download {path}", { path: input.relativePath })),
      description: res.message,
    });
  announce(m(msg("Downloaded {path} into Local Mirror", { path: input.relativePath })));
  toastManager.add({
    type: "success",
    title: m(msg("Downloaded {path}", { path: input.relativePath })),
    description: m(
      msg("Saved into your Local Mirror ({size}).", { size: formatBytes(res.sizeBytes) }),
    ),
  });
}

/** Attempts guarded (`force: false`) removal first, prompts destructive confirm on dirty/conflicted mirrors, retries `force: true` only on confirm. */
export async function removeLocalMirror(input: {
  readonly environmentId: EnvironmentId;
  readonly workspaceRoot: string;
  readonly pendingLocalChanges?: number;
  readonly conflictCount?: number;
}) {
  const bridge = getBridge();

  if (!bridge) return { removed: false as const };

  try {
    const id = { environmentId: input.environmentId, workspaceRoot: input.workspaceRoot };
    let reclaimedBytes = 0;

    if (bridge.removeMirror) {
      let res = await bridge.removeMirror({ ...id, force: false });

      if (res.action === "protected") {
        const [edits, conflicts] = [input.pendingLocalChanges ?? 0, input.conflictCount ?? 0];

        const message = m(
          edits > 0 && conflicts > 0
            ? msg(
                "Remove Local Mirror with {edits} unpushed edits and {conflicts} unresolved conflicts? Local changes will be permanently deleted.",
                { edits, conflicts },
              )
            : msg(
                "This Local Mirror has unpushed local edits or unresolved conflicts. Removing it will permanently delete local changes. Remove anyway?",
              ),
        );

        const ok =
          (await requestConfirmDialog(message, {
            variant: "destructive",
            initialFocus: "cancel",
          })) ?? window.confirm(message);

        if (!ok) return { removed: false as const, cancelled: true as const };
        res = await bridge.removeMirror({ ...id, force: true });
      }

      if (!res.removed) return { removed: false as const };
      reclaimedBytes = res.reclaimedBytes;
    } else await bridge.stopMirror({ ...id, removeFiles: true });

    toastManager.add({
      type: "success",
      title: m(msg("Stopped and removed Local Mirror")),
      ...(reclaimedBytes > 0 && {
        description: m(msg("Reclaimed {size}.", { size: formatBytes(reclaimedBytes) })),
      }),
    });

    return { removed: true as const, reclaimedBytes };
  } catch (error) {
    toastManager.add({
      type: "error",
      title: m(msg("Could not remove Local Mirror")),
      description: error instanceof Error ? error.message : String(error),
    });

    return { removed: false as const };
  }
}

export type WebLocalMirrorPrewarmBridge = Pick<
  DesktopLocalMirrorBridge,
  "prewarmProject" | "prewarmWorktree" | "cancelPrewarm" | "setPrewarmEnabled"
>;

type PrewarmTarget = {
  readonly environmentId: EnvironmentId;
  readonly projectId: string;
  readonly workspaceRoot: string;
  readonly environmentLabel?: string | null | undefined;
  readonly workspaceLabel?: string | null | undefined;
};

type NetConn = MeteredConnectionSnapshot & {
  readonly addEventListener?: (t: "change", fn: () => void) => void;
  readonly removeEventListener?: (t: "change", fn: () => void) => void;
};

function getNetConn(): NetConn | null {
  if (typeof navigator === "undefined") return null;

  // SAFETY: Network Information API (`navigator.connection`) is an optional Chromium/Electron extension.
  return (navigator as Navigator & { readonly connection?: NetConn }).connection ?? null;
}

const isDistinctWorktree = (a?: string | null, b?: string | null) =>
  Boolean(a?.trim() && b?.trim() && normalizeWorkspaceRoot(a) !== normalizeWorkspaceRoot(b));

export function createWebLocalMirrorPrewarmController(opts: {
  readonly bridge: WebLocalMirrorPrewarmBridge | undefined;
  readonly getConnection?: () => MeteredConnectionSnapshot | null;
  readonly initialEnabled?: boolean;
}) {
  const getConn = opts.getConnection ?? getNetConn;
  let enabled = opts.initialEnabled ?? true;
  let lastSynced: boolean | null = null;
  let dwell: PrewarmTimerHandle | null = null;

  const allowed = () =>
    canRunLocalMirrorPrewarm({ prewarmEnabled: enabled, connection: getConn() });

  const payload = (t: PrewarmTarget) => ({
    environmentId: t.environmentId,
    projectId: t.projectId,
    workspaceRoot: t.workspaceRoot,
    ...(t.environmentLabel?.trim() && { environmentLabel: t.environmentLabel.trim() }),
    ...(t.workspaceLabel?.trim() && { workspaceLabel: t.workspaceLabel.trim() }),
  });

  const cancel = (t: PrewarmTarget, kind: "project" | "worktree") =>
    void opts.bridge
      ?.cancelPrewarm?.({
        environmentId: t.environmentId,
        projectId: t.projectId,
        workspaceRoot: t.workspaceRoot,
        kind,
      })
      .catch(() => undefined);

  const clearDwell = () => {
    if (dwell !== null) defaultPrewarmClock.clearTimeout(dwell);
    dwell = null;
  };

  const cancelIfBlocked = () => {
    if (allowed()) return;
    clearDwell();
    void opts.bridge?.cancelPrewarm?.({ kind: "all" }).catch(() => undefined);
  };

  const enterProject = (t: PrewarmTarget) => {
    clearDwell();

    if (!opts.bridge?.prewarmProject || !allowed()) return () => {};

    let [active, dispatched] = [true, false];

    const timer = (dwell = defaultPrewarmClock.setTimeout(() => {
      if (dwell === timer) dwell = null;

      if (!active || !allowed()) return;
      dispatched = true;
      void opts.bridge?.prewarmProject?.(payload(t)).catch(() => undefined);
    }, LOCAL_MIRROR_PREWARM_DWELL_MS));

    return () => {
      active = false;

      if (dwell === timer) clearDwell();

      if (dispatched) cancel(t, "project");
    };
  };

  const enterWorktree = (t: PrewarmTarget & { readonly targetCommitSha?: string | null }) => {
    if (!opts.bridge?.prewarmWorktree || !allowed()) return () => {};

    void opts.bridge
      .prewarmWorktree({
        ...payload(t),
        ...(t.targetCommitSha?.trim() && { targetCommitSha: t.targetCommitSha.trim() }),
      })
      .catch(() => undefined);

    return () => cancel(t, "worktree");
  };

  return {
    syncEnabled: (next: boolean) => {
      enabled = next;

      if (lastSynced !== next) {
        lastSynced = next;
        void opts.bridge?.setPrewarmEnabled?.({ enabled: next }).catch(() => undefined);
      }

      cancelIfBlocked();
    },
    handleConnectionChange: cancelIfBlocked,
    enterProject,
    enterWorktree,
    triggerOpenInHover: (
      t: PrewarmTarget & { readonly projectWorkspaceRoot?: string | null | undefined },
    ) => {
      if (!allowed()) return () => {};

      if (
        t.projectWorkspaceRoot == null ||
        isDistinctWorktree(t.workspaceRoot, t.projectWorkspaceRoot)
      )
        return enterWorktree(t);
      void opts.bridge?.prewarmProject?.(payload(t)).catch(() => undefined);

      // Do not cancel project pre-warm on hover cleanup so dwell-started project warms survive.
      return () => {};
    },
    dispose: clearDwell,
  };
}

export function useLocalMirrorPrewarm(p: {
  readonly enabled: boolean;
  readonly environmentId: EnvironmentId | null;
  readonly environmentLabel?: string | null;
  readonly projectId: string | null;
  readonly projectWorkspaceRoot: string | null;
  readonly worktreePath: string | null;
}) {
  const prewarmEnabled = useClientSettings((s) => s.localMirrorPrewarmEnabled);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- syncs prewarm setting, metered connection, and project/worktree prewarm IPC lifecycle
  useEffect(() => {
    const bridge = getBridge();

    if (!bridge) return;
    const ctrl = createWebLocalMirrorPrewarmController({ bridge, initialEnabled: prewarmEnabled });
    ctrl.syncEnabled(prewarmEnabled);
    const conn = getNetConn();
    conn?.addEventListener?.("change", ctrl.handleConnectionChange);
    const ok = p.enabled && prewarmEnabled && p.environmentId && p.projectId;

    const leaveP =
      ok && p.projectWorkspaceRoot?.trim()
        ? ctrl.enterProject({
            environmentId: p.environmentId,
            projectId: p.projectId,
            workspaceRoot: p.projectWorkspaceRoot,
            environmentLabel: p.environmentLabel,
          })
        : undefined;

    const leaveW =
      ok && p.worktreePath && isDistinctWorktree(p.worktreePath, p.projectWorkspaceRoot)
        ? ctrl.enterWorktree({
            environmentId: p.environmentId,
            projectId: p.projectId,
            workspaceRoot: p.worktreePath,
            environmentLabel: p.environmentLabel,
          })
        : undefined;

    return () => {
      leaveW?.();
      leaveP?.();
      conn?.removeEventListener?.("change", ctrl.handleConnectionChange);
      ctrl.dispose();
    };
  }, [
    p.enabled,
    prewarmEnabled,
    p.environmentId,
    p.environmentLabel,
    p.projectId,
    p.projectWorkspaceRoot,
    p.worktreePath,
  ]);
}

export function useOpenInPrewarmHover(p: {
  readonly enabled: boolean;
  readonly environmentId: EnvironmentId;
  readonly environmentLabel?: string | null;
  readonly projectId?: string | null;
  readonly workspaceRoot: string | null;
  readonly projectWorkspaceRoot?: string | null;
}): () => void {
  const prewarmEnabled = useClientSettings((s) => s.localMirrorPrewarmEnabled);
  const cancelRef = useRef<(() => void) | null>(null);
  const triggeredRef = useRef<string | null>(null);
  const key = `${String(p.enabled)}:${String(prewarmEnabled)}:${p.environmentId}:${p.projectId ?? ""}:${p.workspaceRoot ?? ""}`;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels hover worktree pre-warm on scope change or unmount
  useEffect(
    () => () => {
      if (key) {
        cancelRef.current?.();
        cancelRef.current = triggeredRef.current = null;
      }
    },
    [key],
  );

  return () => {
    const bridge = getBridge();

    if (
      !p.enabled ||
      !bridge ||
      !p.projectId?.trim() ||
      !p.workspaceRoot?.trim() ||
      triggeredRef.current === key
    )
      return;
    triggeredRef.current = key;
    cancelRef.current = createWebLocalMirrorPrewarmController({
      bridge,
      initialEnabled: prewarmEnabled,
    }).triggerOpenInHover({
      environmentId: p.environmentId,
      environmentLabel: p.environmentLabel,
      projectId: p.projectId,
      workspaceRoot: p.workspaceRoot,
      projectWorkspaceRoot: p.projectWorkspaceRoot,
    });
  };
}
