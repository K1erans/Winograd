import { getMessages, msg, useMessages } from "gt-react";
import { useAtomValue } from "@effect/atom-react";
import { connectionErrorText } from "@t3tools/client-runtime/connection";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { cliReleaseChannelOf, desktopUpdateChannelOf } from "@t3tools/shared/cliRelease";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { isDesktopLocalConnectionTarget } from "~/connection/desktopLocal";
import { isElectron } from "~/env";
import { useRunningAppVersion } from "~/state/desktopUpdate";
import { useEnvironments } from "~/state/environments";
import { environmentIdsKey } from "~/state/environmentAtomList";
import { npmReleaseAtom } from "~/state/npmRelease";
import { environmentUpdateStatesAtom, serverEnvironment } from "~/state/server";
import { environmentSessionStatesAtom } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import {
  getProviderUpdateRunOutcome,
  type ProviderUpdateRunOutcome,
} from "@t3tools/client-runtime/provider-update-all";
import { useProviderUpdates, useUncheckedProvidersNote } from "../ProviderUpdatesAction";
import { canUpdateServer, type ServerUpdateOutcome, useServerUpdate } from "../ServerUpdateAction";
import { canAutomaticallyUpdateServer } from "./autoUpdate.logic";
import {
  type ChannelSwitchRelease,
  closeFinishedUpdateRun,
  collectChannelSwitchTargets,
  collectRestartingMachines,
  collectServerUpdateTargets,
  collectUpdateEverythingResult,
  describeUpdateEverything,
  finishMachineProviders,
  machineProviderFailure,
  resolveFleetTargetVersion,
  runUpdateEverything,
  type UpdateRunMachine,
} from "./updateEverything.logic";
import {
  clearSavedUpdateEverythingResult,
  isUpdateEverythingRunInFlight,
  saveUpdateEverythingResult,
  setUpdateEverythingRun,
  settleUpdateRunMachine,
  showUpdateEverythingResult,
  waitForServerUpdateHandoff,
  waitForUpdateRestart,
} from "./updateEverythingRun";

const UPDATE_RESTART_DELAY_MS = 5_000;

/** Servers this desktop app runs; they update with it. */
export function isHostedByThisApp(
  environment: ReturnType<typeof useEnvironments>["environments"][number],
) {
  return (
    isElectron &&
    (environment.entry.target._tag === "PrimaryConnectionTarget" ||
      isDesktopLocalConnectionTarget(environment.entry.target))
  );
}

export type ReportLocalUpdateError = (title: string, description: string) => void;

export interface UpdateEverythingRunOptions {
  readonly only?: "restarts";
  readonly serverIds?: ReadonlySet<EnvironmentId>;
  readonly downloadLocal?: (reportError: ReportLocalUpdateError) => Promise<string | null>;
  readonly resolveInstallVersion?: (reportError: ReportLocalUpdateError) => Promise<string | null>;
  readonly installLocal?: (
    reportError: ReportLocalUpdateError,
    version: string,
  ) => Promise<boolean>;
  readonly restartDelayMs?: number;
  readonly canRestart?: () => Promise<boolean>;
  readonly holdServerRestart?: (environmentId: EnvironmentId) => Promise<string | null>;
}

const noRegistryLookupAtom = Atom.make(AsyncResult.initial<null>());
const noProviders = {
  machines: [] as ReturnType<typeof useProviderUpdates>["machines"],
  updateAll: async () => [],
};

/**
 * `channelSwitch` makes the run move the fleet to that release's track instead of updating it.
 * `lookUpNewest` asks the registry for the newest release while the confirm dialog is open, so
 * servers get the build this app's download will resolve, not the one its last check found.
 */
export function useUpdateEverything(
  localUpdateVersion: string | null,
  channelSwitch?: ChannelSwitchRelease,
  lookUpNewest = false,
  options?: { readonly automatic?: boolean },
) {
  const automatic = options?.automatic === true;
  const { environments } = useEnvironments();
  const presentationById = new Map(
    environments.map((environment) => [environment.environmentId, environment]),
  );
  const resolve = useMessages();
  const appVersion = useRunningAppVersion();
  const environmentIds = environmentIdsKey(environments.map(({ environmentId }) => environmentId));
  const sessionStates = useAtomValue(environmentSessionStatesAtom(environmentIds));
  const updateStates = useAtomValue(environmentUpdateStatesAtom(environmentIds));
  const machines = environments.map((environment, index) => ({
    environmentId: environment.environmentId,
    label: environment.label,
    serverConfig: environment.serverConfig,
    connected: environment.connection.phase === "connected",
    connectionError: connectionErrorText(environment.connection, resolve),
    turnedOff: !environment.entry.enabled,
    hostedByThisApp: isHostedByThisApp(environment),
    canMaintain: canUpdateServer(sessionStates[index]!),
    updateState: updateStates[index]!,
  }));
  // Servers follow the registry only when this app updates in the same run, so they never move
  // ahead of it. Preview builds have no registry track. A managed fleet can install from an update
  // mirror that trails the registry, so it keeps the version this app found.
  const registry = useAtomValue(
    lookUpNewest &&
      localUpdateVersion !== null &&
      cliReleaseChannelOf(appVersion) !== "preview" &&
      machines.every((machine) => machine.serverConfig?.managedPolicy === undefined)
      ? npmReleaseAtom(desktopUpdateChannelOf(appVersion))
      : noRegistryLookupAtom,
  );
  const targetVersion = resolveFleetTargetVersion(
    localUpdateVersion ?? appVersion,
    AsyncResult.isSuccess(registry) ? (registry.value?.version ?? null) : null,
  );
  const {
    targets: collectedServers,
    skipped,
    hasRefusal,
  } = channelSwitch
    ? { ...collectChannelSwitchTargets(machines, channelSwitch, resolve), hasRefusal: false }
    : collectServerUpdateTargets(machines, targetVersion, resolve);
  const availableServers = automatic
    ? collectedServers.filter((server) =>
        canAutomaticallyUpdateServer(
          presentationById.get(server.environmentId)?.serverConfig?.environment,
        ),
      )
    : collectedServers;
  // Track-only hosts save a setting and restart nothing, so they are neither listed nor counted.
  const moving = availableServers.filter((server) => server.trackOnly !== true);
  const restarts = collectRestartingMachines(machines, moving, localUpdateVersion !== null);
  const providerUpdates = useProviderUpdates();
  // A track switch moves app and servers only; automatic updates leave provider CLIs to the server.
  const availableProviders = channelSwitch || automatic ? noProviders : providerUpdates;
  const uncheckedProvidersNote = useUncheckedProvidersNote();
  const updateServer = useServerUpdate();
  const stageServerUpdate = useAtomCommand(serverEnvironment.stageServerUpdate, {
    reportFailure: false,
  });

  const view = describeUpdateEverything(
    {
      localVersion: localUpdateVersion,
      localMachines: machines.filter((machine) => machine.hostedByThisApp),
      servers: moving,
      skipped,
      providerMachines: availableProviders.machines,
    },
    resolve,
  );

  return {
    hasUpdates: availableServers.length > 0 || availableProviders.machines.length > 0,
    hasRefusedServer: hasRefusal,
    machines,
    presentationById,
    servers: availableServers,
    ...view,
    restarts,
    uncheckedProvidersNote: channelSwitch ? null : uncheckedProvidersNote,
    run: async ({
      only,
      serverIds,
      downloadLocal,
      resolveInstallVersion,
      installLocal,
      restartDelayMs = UPDATE_RESTART_DELAY_MS,
      canRestart,
      holdServerRestart,
    }: UpdateEverythingRunOptions) => {
      // A second run would replace this one's progress and register a second restart countdown.
      if (isUpdateEverythingRunInFlight()) return;
      const servers =
        serverIds === undefined
          ? availableServers
          : availableServers.filter((server) => serverIds.has(server.environmentId));
      const providers = only === "restarts" ? noProviders : availableProviders;
      const localFailures: Array<string> = [];
      const reportLocalError: ReportLocalUpdateError = (title, description) => {
        localFailures.push(`${title}: ${description}`);
      };
      const startedAt = Date.now();
      const machinesById = new Map<UpdateRunMachine["environmentId"], UpdateRunMachine>();
      for (const machine of providers.machines) {
        machinesById.set(machine.environmentId, {
          environmentId: machine.environmentId,
          label: machine.label,
          updatesProviders: true,
          server: null,
          handedOffVersion: null,
          startedAt,
          result: null,
          failure: null,
          providerFailure: null,
        });
      }
      for (const server of servers) {
        const existing = machinesById.get(server.environmentId);
        machinesById.set(server.environmentId, {
          environmentId: server.environmentId,
          label: server.serverLabel,
          updatesProviders: existing?.updatesProviders ?? false,
          server,
          handedOffVersion: null,
          startedAt,
          result: null,
          failure: null,
          providerFailure: null,
        });
      }
      const localVersion = installLocal ? localUpdateVersion : null;
      setUpdateEverythingRun(() => ({
        ...(channelSwitch ? { trackSwitch: true } : {}),
        localVersion,
        phase: "updating",
        restartAt: null,
        machines: Array.from(machinesById.values()),
      }));
      const providerMachineIds = providers.machines.map(({ environmentId }) => environmentId);
      const providerMachineIdSet = new Set(providerMachineIds);
      const stageableServers = servers.filter(
        (server) =>
          (automatic || providerMachineIdSet.has(server.environmentId)) &&
          machines.find((machine) => machine.environmentId === server.environmentId)?.serverConfig
            ?.environment.capabilities.serverUpdateStaging === true,
      );
      const stagedResults = new Map<EnvironmentId, boolean>();
      const providerResults = new Map<
        UpdateRunMachine["environmentId"],
        { outcomes: ProviderUpdateRunOutcome[]; failure: string | null }
      >();
      const finishedServers: Array<{ label: string; outcome: ServerUpdateOutcome }> = [];
      try {
        const outcome = await runUpdateEverything({
          prepareLocal: () =>
            downloadLocal ? downloadLocal(reportLocalError) : Promise.resolve(localVersion),
          providerMachineIds,
          updateProviders: async (notifyMachineFinished) => {
            await providers.updateAll({
              quiet: true,
              onMachineFinished(environmentId, completed) {
                const batch = completed.map((run) => getProviderUpdateRunOutcome(run, resolve));
                const failure = machineProviderFailure(batch, resolve);
                providerResults.set(environmentId, { outcomes: batch, failure });
                setUpdateEverythingRun(
                  (run) =>
                    run && {
                      ...run,
                      machines: run.machines.map((machine) =>
                        machine.environmentId === environmentId
                          ? finishMachineProviders(machine, failure)
                          : machine,
                      ),
                    },
                );
                notifyMachineFinished(environmentId);
              },
            });
            return providers.machines.flatMap(
              ({ environmentId }) => providerResults.get(environmentId)?.outcomes ?? [],
            );
          },
          ...(stageableServers.length > 0
            ? {
                stageServers: () =>
                  new Map(
                    stageableServers.map((server) => [
                      server.environmentId,
                      stageServerUpdate({
                        environmentId: server.environmentId,
                        input: {
                          targetVersion: server.targetVersion,
                          stageOnly: true,
                          ...(automatic ? { requireIdle: true as const } : {}),
                        },
                      }).then((result) => {
                        stagedResults.set(server.environmentId, result._tag === "Success");
                      }),
                    ]),
                  ),
              }
            : {}),
          servers,
          updateServer: async (server) => {
            const serverStartedAt = Date.now();
            setUpdateEverythingRun(
              (run) =>
                run && {
                  ...run,
                  machines: run.machines.map((machine) =>
                    machine.environmentId === server.environmentId
                      ? { ...machine, startedAt: serverStartedAt }
                      : machine,
                  ),
                },
            );
            const held =
              automatic && stagedResults.get(server.environmentId) !== true
                ? resolve(msg("Could not start the update"))
                : holdServerRestart
                  ? await holdServerRestart(server.environmentId)
                  : null;
            const serverOutcome: ServerUpdateOutcome =
              held === null
                ? await updateServer(server, { quiet: true, requireIdle: automatic })
                : { status: "failed", message: held };
            const providerFailure = providerResults.get(server.environmentId)?.failure ?? null;
            settleUpdateRunMachine(
              server.environmentId,
              serverOutcome.status === "failed" ? serverOutcome.message : providerFailure,
              {
                serverUpdated: serverOutcome.status !== "failed",
                providerFailure,
              },
            );
            const finished = { label: server.serverLabel, outcome: serverOutcome };
            finishedServers.push(finished);
            return finished;
          },
          waitForServerHandoff: (server, finished) =>
            waitForServerUpdateHandoff(server.environmentId, finished),
        });
        const result = (finished: ReadonlyArray<{ label: string; outcome: ServerUpdateOutcome }>) =>
          collectUpdateEverythingResult(
            {
              localVersion: null,
              localFailures,
              servers: finished,
              providers: outcome.providers,
            },
            resolve,
          );
        if (
          outcome.localVersion !== null &&
          installLocal &&
          (await waitForUpdateRestart(restartDelayMs)) &&
          (!canRestart || (await canRestart()))
        ) {
          setUpdateEverythingRun((run) => run && { ...run, phase: "installing", restartAt: null });
          const version = resolveInstallVersion
            ? await resolveInstallVersion(reportLocalError)
            : outcome.localVersion;
          if (version !== null) {
            saveUpdateEverythingResult({ ...result(finishedServers), localVersion: version });
            if (await installLocal(reportLocalError, version)) return;
            clearSavedUpdateEverythingResult();
          }
        }
        setUpdateEverythingRun(
          (run) =>
            run &&
            closeFinishedUpdateRun({
              ...run,
              phase: "updating",
              restartAt: null,
              localVersion: null,
            }),
        );
        showUpdateEverythingResult(result(await Promise.all(outcome.servers)), await getMessages());
      } catch (error) {
        setUpdateEverythingRun(() => null);
        throw error;
      }
    },
  };
}
