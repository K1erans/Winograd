import {
  type ConnectionCatalogEntry,
  type EnvironmentPresentation,
  connectionRoutes,
} from "@t3tools/client-runtime/connection";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import type { DesktopBridge, DesktopUpdateState } from "@t3tools/contracts/ipc";
import { cliReleaseChannelOf } from "@t3tools/shared/cliRelease";
import * as Predicate from "effect/Predicate";
import { mSource, msg, part, plural } from "gt-react";

import { isDesktopLocalConnectionTarget } from "~/connection/desktopLocal";
import type { MessageResolver } from "~/i18n/messages";
import {
  getDesktopUpdateDisabledReason,
  resolveDesktopUpdateButtonAction,
} from "../desktopUpdate.logic";

export const AUTO_UPDATE_IDLE_MS = 10 * 60_000;
export const AUTO_UPDATE_RESTART_DELAY_MS = 60_000;
const AUTO_UPDATE_RETRY_BASE_MS = 60 * 60_000;
const AUTO_UPDATE_RETRY_CAP_MS = 24 * 60 * 60_000;

export interface AutoUpdateAttempt {
  readonly attempts: number;
  readonly lastAt: number;
}

export type AutoUpdateAttempts = ReadonlyMap<string, AutoUpdateAttempt>;

export type AutoUpdateDecision =
  | { readonly kind: "off"; readonly reason: string }
  | { readonly kind: "busy" }
  | { readonly kind: "current" }
  | { readonly kind: "download"; readonly key: string }
  | { readonly kind: "wait-threads"; readonly count: number }
  | { readonly kind: "wait-user" }
  | { readonly kind: "wait-sync" }
  | { readonly kind: "wait-retry"; readonly at: number }
  | { readonly kind: "run"; readonly keys: ReadonlyArray<string> };

export function autoUpdateOffReason(
  {
    appVersion,
    state,
    managedDenial,
  }: {
    readonly appVersion: string;
    readonly state: Pick<DesktopUpdateState, "enabled" | "status" | "message"> | null;
    readonly managedDenial: string | undefined;
  },
  resolve: MessageResolver = mSource,
): string | null {
  if (cliReleaseChannelOf(appVersion) === "preview") {
    return resolve(msg("Preview builds update only when you ask."));
  }
  return getDesktopUpdateDisabledReason(state, managedDenial, resolve);
}

/** The downloaded update this app may install on its own; a version that failed to apply waits for the user. */
export function autoLocalUpdateVersion(state: DesktopUpdateState | null): string | null {
  if (!state || resolveDesktopUpdateButtonAction(state) !== "install") return null;
  return state.downloadedVersion === state.notAppliedVersion ||
    state.downloadedVersion === state.refusedInstallVersion
    ? null
    : state.downloadedVersion;
}

/** The version a download would fetch, when downloading is this app's next step. */
export function autoDownloadVersion(state: DesktopUpdateState | null): string | null {
  if (!state || resolveDesktopUpdateButtonAction(state) !== "download") return null;
  if (
    state.errorContext === "download" ||
    state.availableVersion === state.notAppliedVersion ||
    state.availableVersion === state.refusedInstallVersion
  ) {
    return null;
  }
  return state.availableVersion;
}

// A tunnel can own the server even when another saved route is listed first.
function hasSshRoute(entry: ConnectionCatalogEntry): boolean {
  return connectionRoutes(entry).some(({ target }) =>
    Predicate.isTagged(target, "SshConnectionTarget"),
  );
}

export function desktopRestartTargets(
  initial: Iterable<EnvironmentId>,
  current: ReadonlyMap<EnvironmentId, Pick<EnvironmentPresentation, "entry" | "connection">>,
) {
  const affected = new Set(initial);
  for (const [id, { entry, connection }] of current) {
    if (
      Predicate.isTagged(entry.target, "PrimaryConnectionTarget") ||
      isDesktopLocalConnectionTarget(entry.target) ||
      (connection.phase === "connected" && hasSshRoute(entry))
    ) {
      affected.add(id);
    }
  }
  return affected;
}

// Only an independent service can veto a restart against its own live work. A remote
// desktop would also stop its other backends, which the initiating app cannot observe.
export function canAutomaticallyUpdateServer(
  environment: ExecutionEnvironmentDescriptor | undefined,
): boolean {
  const capabilities = environment?.capabilities;
  return (
    capabilities?.serverSelfUpdate === "boot-service" &&
    capabilities.serverUpdateStaging === true &&
    capabilities.serverUpdateIdleCheck === true
  );
}

export function autoUpdateLocalKey(version: string): string {
  return `app@${version}`;
}

export function autoUpdateServerKey(environmentId: EnvironmentId, targetVersion: string): string {
  return `server:${environmentId}@${targetVersion}`;
}

export function autoUpdateTargetKeys({
  localVersion,
  servers,
}: {
  readonly localVersion: string | null;
  readonly servers: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly targetVersion: string;
  }>;
}): ReadonlyArray<string> {
  return [
    ...(localVersion === null ? [] : [autoUpdateLocalKey(localVersion)]),
    ...servers.map((server) => autoUpdateServerKey(server.environmentId, server.targetVersion)),
  ];
}

export async function isAppIdleForUpdate(
  bridge: Pick<DesktopBridge, "getAppIdleMs">,
  startedAt?: number,
  now = Date.now(),
): Promise<boolean> {
  try {
    const idleMs = await bridge.getAppIdleMs();
    // Even during a long run, input since it started must veto a restart.
    const elapsed = startedAt === undefined ? 0 : now - startedAt;
    return Number.isFinite(idleMs) && idleMs >= Math.max(AUTO_UPDATE_IDLE_MS, elapsed);
  } catch {
    return false;
  }
}

function nextAutoUpdateDueAt(attempt: AutoUpdateAttempt | undefined): number {
  if (attempt === undefined) return Number.NEGATIVE_INFINITY;
  return (
    attempt.lastAt +
    Math.min(AUTO_UPDATE_RETRY_CAP_MS, AUTO_UPDATE_RETRY_BASE_MS * 2 ** (attempt.attempts - 1))
  );
}

function isAutoUpdateDue(attempt: AutoUpdateAttempt | undefined, now: number): boolean {
  return now >= nextAutoUpdateDueAt(attempt);
}

export function isAutoUpdateKeyDue(
  attempts: AutoUpdateAttempts,
  key: string,
  now: number,
): boolean {
  return isAutoUpdateDue(attempts.get(key), now);
}

export function recordAutoUpdateAttempts(
  memory: AutoUpdateAttempts,
  keys: ReadonlyArray<string>,
  now: number,
): Map<string, AutoUpdateAttempt> {
  const next = new Map(memory);
  for (const key of keys) {
    next.set(key, { attempts: (memory.get(key)?.attempts ?? 0) + 1, lastAt: now });
  }
  return next;
}

export interface AutoUpdateInput {
  readonly offReason: string | null;
  readonly runActive: boolean;
  readonly downloading: boolean;
  readonly downloadVersion: string | null;
  readonly runKeys: ReadonlyArray<string>;
  /** Threads that can still need the user on the machines the run would restart. */
  readonly restartBlockers: number | null;
  readonly attempts: AutoUpdateAttempts;
  readonly now: number;
}

export function decideAutoUpdate(input: AutoUpdateInput): AutoUpdateDecision {
  if (input.offReason !== null) return { kind: "off", reason: input.offReason };
  if (input.runActive) return { kind: "busy" };

  const downloadKey = input.downloadVersion === null ? null : `download:${input.downloadVersion}`;
  if (
    !input.downloading &&
    downloadKey !== null &&
    isAutoUpdateDue(input.attempts.get(downloadKey), input.now)
  ) {
    return { kind: "download", key: downloadKey };
  }

  if (input.downloading) return { kind: "busy" };

  const due = (key: string) => isAutoUpdateDue(input.attempts.get(key), input.now);
  const dueKeys = input.runKeys.filter(due);
  if (dueKeys.length === 0) {
    const waiting = [...(downloadKey === null ? [] : [downloadKey]), ...input.runKeys];
    return waiting.length === 0
      ? { kind: "current" }
      : {
          kind: "wait-retry",
          at: Math.min(...waiting.map((key) => nextAutoUpdateDueAt(input.attempts.get(key)))),
        };
  }

  if (input.restartBlockers === null) return { kind: "wait-sync" };
  if (input.restartBlockers > 0) return { kind: "wait-threads", count: input.restartBlockers };
  return { kind: "run", keys: dueKeys };
}

export function describeAutoUpdateStatus(
  decision: AutoUpdateDecision | null,
  formatAt: (at: number) => string,
  resolve: MessageResolver = mSource,
): string {
  switch (decision?.kind) {
    case "off":
      return decision.reason;
    case "wait-threads":
      return resolve(
        msg`${plural(
          { count: decision.count },
          {
            one: part`Waiting for ${{ count: decision.count }} thread to finish.`,
            other: part`Waiting for ${{ count: decision.count }} threads to finish.`,
          },
        )}`,
      );
    case "busy":
      return resolve(msg("Updating…"));
    case "wait-sync":
      return resolve(msg("Connecting…"));
    case "wait-user":
      return resolve(
        msg("App and server updates wait until Winograd has been idle for 10 minutes."),
      );
    case "wait-retry":
      return resolve(msg`Will try again at ${{ time: formatAt(decision.at) }}.`);
    default:
      return resolve(
        msg(
          "This app and connected servers update once affected threads finish and Winograd has been idle for 10 minutes.",
        ),
      );
  }
}
