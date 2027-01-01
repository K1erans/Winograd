import { useAtomValue } from "@effect/atom-react";
import { managedUpdatesDenial } from "@t3tools/client-runtime/contract-labels";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isLiveSubagentShell } from "@t3tools/contracts/orchestrationV2";
import * as Equal from "effect/Equal";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useMessages } from "gt-react";
import { useEffect, useEffectEvent, useState } from "react";

import { APP_VERSION } from "~/branding";
import { getClientSettings, useClientSettings } from "~/hooks/useSettings";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { desktopUpdateStateAtom, useDesktopUpdateState } from "~/state/desktopUpdate";
import { environmentIdsKey } from "~/state/environmentAtomList";
import { readEnvironment } from "~/state/environments";
import { usePrimaryManagedPolicy } from "~/state/managedPolicy";
import { environmentPresentations } from "~/state/presentation";
import { environmentShell } from "~/state/shell";
import { environmentThreadShells } from "~/state/threads";
import {
  AUTO_UPDATE_RESTART_DELAY_MS,
  type AutoUpdateAttempt,
  type AutoUpdateDecision,
  autoDownloadVersion,
  autoLocalUpdateVersion,
  autoUpdateLocalKey,
  autoUpdateOffReason,
  autoUpdateServerKey,
  autoUpdateTargetKeys,
  canAutomaticallyUpdateServer,
  decideAutoUpdate,
  describeAutoUpdateStatus,
  desktopRestartTargets,
  isAppIdleForUpdate,
  isAutoUpdateKeyDue,
  recordAutoUpdateAttempts,
} from "./autoUpdate.logic";
import {
  downloadLocalUpdate,
  installLocalUpdate,
  runUpdateEverythingWithToast,
} from "./SidebarUpdatePill";
import { isUpdateRunInFlight } from "./updateEverything.logic";
import { useUpdateEverythingRun } from "./updateEverythingRun";
import { type UpdateEverythingRunOptions, useUpdateEverything } from "./useUpdateEverything";

// Unlike the dialog's count of what a restart interrupts, this counts every thread that can still need the user.
const restartBlockerCountAtom = Atom.family((environmentIds: string) =>
  Atom.make((get) => {
    let count = 0;
    for (const id of environmentIds.split("\n")) {
      if (!id) continue;
      const environmentId = EnvironmentId.make(id);
      // A connected socket can still have an empty or cached snapshot during a resync.
      if (get(environmentShell.statusAtom(environmentId)) !== "live") return null;
      count += get(environmentThreadShells.environmentThreadsAtom(environmentId)).filter(
        isLiveSubagentShell,
      ).length;
    }
    return count;
  }).pipe(Atom.withLabel(`auto-update-restart-blockers:${environmentIds}`)),
);

const autoUpdateStatusAtom = Atom.make<AutoUpdateDecision | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("auto-update-status"),
);

export function useAutoUpdateStatus(): AutoUpdateDecision | null {
  return useAtomValue(autoUpdateStatusAtom);
}

// A relaunch is the success case and `notAppliedVersion` covers a failed one, so this memory
// only needs to last as long as the renderer.
let attempts: ReadonlyMap<string, AutoUpdateAttempt> = new Map();
let downloadPending = false;

function setStatus(decision: AutoUpdateDecision) {
  if (!Equal.equals(appAtomRegistry.get(autoUpdateStatusAtom), decision)) {
    appAtomRegistry.set(autoUpdateStatusAtom, decision);
  }
}

export function AutoUpdateCoordinator() {
  const enabled = useClientSettings((settings) => settings.installUpdatesAutomatically);
  return enabled ? <AutoUpdateRunner /> : null;
}

function AutoUpdateRunner() {
  const messages = useMessages();
  const state = useDesktopUpdateState();
  const managedDenial = managedUpdatesDenial(usePrimaryManagedPolicy(), messages);
  const localVersion = autoLocalUpdateVersion(state);
  const everything = useUpdateEverything(localVersion, undefined, false, { automatic: true });
  const runActive = isUpdateRunInFlight(useUpdateEverythingRun());

  const [now, setNow] = useState(Date.now);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the idle and retry gates advance with time, not with atoms
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);

  const dueLocalVersion =
    localVersion !== null && isAutoUpdateKeyDue(attempts, autoUpdateLocalKey(localVersion), now)
      ? localVersion
      : null;
  const dueServers = everything.servers.filter((server) =>
    isAutoUpdateKeyDue(
      attempts,
      autoUpdateServerKey(server.environmentId, server.targetVersion),
      now,
    ),
  );
  const dueServerIds = new Set(dueServers.map((server) => server.environmentId));
  const restarting = dueServers.map((server) => server.environmentId);
  const guarded =
    dueLocalVersion === null
      ? restarting
      : desktopRestartTargets(restarting, everything.presentationById);
  const blockersKey = environmentIdsKey([...guarded]);
  const restartBlockers = useAtomValue(restartBlockerCountAtom(blockersKey));

  const decision = decideAutoUpdate({
    offReason: autoUpdateOffReason({ appVersion: APP_VERSION, state, managedDenial }, messages),
    runActive: runActive || state === null,
    downloading: state?.status === "downloading",
    downloadVersion: autoDownloadVersion(state),
    runKeys: autoUpdateTargetKeys({ localVersion, servers: everything.servers }),
    restartBlockers,
    attempts,
    now,
  });

  const act = useEffectEvent(async (decision: AutoUpdateDecision, cancelled: () => boolean) => {
    const bridge = window.desktopBridge;
    if (!bridge) return;

    if (decision.kind !== "run") setStatus(decision);

    if (decision.kind === "download" && !downloadPending) {
      downloadPending = true;
      attempts = recordAutoUpdateAttempts(attempts, [decision.key], Date.now());
      await downloadLocalUpdate(bridge, { notifyDownloaded: false, reportError: () => {} });
      downloadPending = false;
      return;
    }

    if (decision.kind !== "run") return;

    const idle = await isAppIdleForUpdate(bridge);
    if (cancelled()) return;
    if (!idle) {
      setStatus({ kind: "wait-user" });
      return;
    }

    const count = appAtomRegistry.get(restartBlockerCountAtom(blockersKey));
    if (count === null) return;
    if (count > 0) {
      setStatus({ kind: "wait-threads", count });
      return;
    }

    const startedAt = Date.now();
    attempts = recordAutoUpdateAttempts(attempts, decision.keys, startedAt);

    const options: UpdateEverythingRunOptions = {
      only: "restarts",
      serverIds: dueServerIds,
      restartDelayMs: AUTO_UPDATE_RESTART_DELAY_MS,
      canRestart: async () => {
        if (
          !(await isAppIdleForUpdate(bridge, startedAt)) ||
          !getClientSettings().installUpdatesAutomatically
        ) {
          return false;
        }
        const latest = AsyncResult.getOrElse(
          appAtomRegistry.get(desktopUpdateStateAtom),
          () => null,
        );
        if (!dueLocalVersion || autoLocalUpdateVersion(latest) !== dueLocalVersion) return false;
        // Connections can come up during staging and the countdown without any user input.
        const affected = desktopRestartTargets(
          guarded,
          appAtomRegistry.get(environmentPresentations.presentationsAtom),
        );
        return appAtomRegistry.get(restartBlockerCountAtom(environmentIdsKey([...affected]))) === 0;
      },
      holdServerRestart: async (environmentId) => {
        if (
          !(await isAppIdleForUpdate(bridge, startedAt)) ||
          !getClientSettings().installUpdatesAutomatically
        ) {
          return describeAutoUpdateStatus({ kind: "wait-user" }, String, messages);
        }
        const current = readEnvironment(environmentId);
        if (
          current?.connection.phase !== "connected" ||
          !canAutomaticallyUpdateServer(current.serverConfig?.environment)
        ) {
          return describeAutoUpdateStatus({ kind: "wait-sync" }, String, messages);
        }
        const liveCount = appAtomRegistry.get(restartBlockerCountAtom(environmentId));
        if (liveCount === null) {
          return describeAutoUpdateStatus({ kind: "wait-sync" }, String, messages);
        }
        return liveCount === 0
          ? null
          : describeAutoUpdateStatus({ kind: "wait-threads", count: liveCount }, String, messages);
      },
      ...(dueLocalVersion !== null
        ? {
            installLocal: (reportError, version) =>
              installLocalUpdate(bridge, version, reportError, { allowRedownload: false }),
          }
        : {}),
    };

    await runUpdateEverythingWithToast(() => everything.run(options));
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- discard a pending desktop idle read when targets or eligibility change
  useEffect(() => {
    let cancelled = false;
    void act(decision, () => cancelled);
    return () => {
      cancelled = true;
    };
  }, [decision]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the Settings row stops showing a status once automatic updates stop
  useEffect(() => () => appAtomRegistry.set(autoUpdateStatusAtom, null), []);

  return null;
}
