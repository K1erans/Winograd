/**
 * Cloud simulators from Expo Simulators. A device exists only while a session
 * runs, and every session bills the Expo account until it stops, so this host
 * bounds each one, stops all of them when it stops, and stops sessions a
 * previous server left behind. It never touches sessions it did not start.
 */
import {
  DeviceBootError,
  type DeviceHostSummary,
  DeviceHostUnavailableError,
  DeviceOperationError,
  type DevicePlatform,
  type EasDeviceHostConfig,
  type SettingsSecretValue,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FiberSet from "effect/FiberSet";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Random from "effect/Random";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as ServerConfig from "../config.ts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";
import { releaseAgentDeviceSession } from "./AgentDeviceTarget.ts";
import * as DeviceHost from "./DeviceHost.ts";
import { findEasProjectId } from "./easProjectId.ts";
import { type ExpoApi, createExpoApi, resolveExpoCredential } from "./ExpoApi.ts";

const POLL_INTERVAL = Duration.seconds(5);

// How stale a running session's status may get before listing rechecks it.
const STATUS_TTL_MS = 15_000;

// Expo's own CLI waits this long once a worker picks the session up.
const START_TIMEOUT = Duration.minutes(15);
const PREVIEW_TIMEOUT = Duration.seconds(20);

const decodeServeSimApi = Schema.decodeUnknownEffect(
  Schema.Struct({ device: Schema.NonEmptyString }),
);

const decodeServeEmuApi = Schema.decodeUnknownEffect(
  Schema.Struct({ serial: Schema.NonEmptyString }),
);

/**
 * Each session's preview host serves serve-sim at its root and serve-emu under
 * its vendor prefix, and names its device by an id of its own that agent-device
 * also selects it by.
 */
const PLATFORMS = {
  ios: {
    name: "iPhone (Expo Simulator)",
    hubPrefix: "/vendor/serve-sim",
    previewPrefix: "",
    protocol: "serve-sim",
    remoteDeviceId: (api: Schema.Json) =>
      decodeServeSimApi(api).pipe(Effect.map((api) => api.device)),
  },
  android: {
    name: "Android (Expo Simulator)",
    hubPrefix: "/vendor/serve-emu",
    previewPrefix: "/vendor/serve-emu",
    protocol: "serve-emu",
    remoteDeviceId: (api: Schema.Json) =>
      decodeServeEmuApi(api).pipe(Effect.map((api) => api.serial)),
  },
} as const;

interface RecordedSessionScan {
  readonly found: ReadonlySet<string>;
  /** The apps whose listing succeeded; a failed one rules nothing out. */
  readonly listed: ReadonlySet<string>;
}

/** Expo picks the simulator model; one entry starts a session. */
const CATALOG: ReadonlyArray<DeviceHost.HostDevice> = [
  {
    id: "eas-ios",
    platform: "ios",
    name: PLATFORMS.ios.name,
    version: "Cloud",
    booted: false,
    physical: false,
  },
  {
    id: "eas-android",
    platform: "android",
    name: PLATFORMS.android.name,
    version: "Cloud",
    booted: false,
    physical: false,
  },
];

interface TrackedSessionFields {
  readonly sessionId: string;
  readonly name: string;
  readonly platform: DevicePlatform;
  readonly remoteDeviceId: string;
  readonly preview: { readonly origin: string; readonly token: Redacted.Redacted<string> };
  readonly agent: DeviceHost.AgentDaemonEndpoint;
}

type EasSessionState =
  | { readonly phase: "Starting"; readonly name: string }
  | {
      readonly phase: "Uncertain";
      readonly name: string;
      readonly entry: LedgerEntry;
      readonly until: number;
    }
  | { readonly phase: "Unresolved"; readonly name: string; readonly sessionId: string }
  | (TrackedSessionFields & { readonly phase: "Running"; readonly checkedAt: number })
  | (TrackedSessionFields & { readonly phase: "Stopping" });

type TrackedSession = Extract<EasSessionState, { readonly phase: "Running" | "Stopping" }>;

const isTrackedSession = (state: EasSessionState): state is TrackedSession =>
  state.phase === "Running" || state.phase === "Stopping";

/**
 * Every session this host may have started, recorded by its unique name before
 * Expo is asked to create it, so a server that crashes at any point can still
 * find and stop the session on its next start.
 */
const LedgerEntry = Schema.Struct({
  name: Schema.String,
  appId: Schema.String,
  recordedAt: Schema.Number,
  /** Expo refused the create: nothing should run, but the reaper still looks. */
  refused: Schema.optional(Schema.Boolean),
});

type LedgerEntry = typeof LedgerEntry.Type;

const Ledger = Schema.fromJsonString(Schema.Array(LedgerEntry));
const decodeLedger = Schema.decodeUnknownEffect(Ledger);
const encodeLedger = Schema.encodeSync(Ledger);

// How often listing looks for recorded sessions this host no longer tracks.
const REAP_INTERVAL_MS = 60_000;

// Expo's ready queue is unbounded despite its 115-minute session limit and five-minute cleanup.
// Unlisted sessions stop counting after this lifetime; forget their records only once
// confirmed not running or after a day unconfirmed.
const RECORD_LIFETIME_MS = 180 * 60_000;
const RECORD_MAX_AGE_MS = 24 * 60 * 60_000;

// Expo lists a session it made within seconds; a create with an unknown
// outcome stops counting against the limit once it has had this long.
const UNCERTAIN_CREATE_MS = 5 * 60_000;

// One failed request to Expo during a minutes-long start does not end the start.
const TRANSIENT_RETRY = { times: 3, schedule: Schedule.spaced("2 seconds") } as const;

/** A malformed escape names no device, so the proxy answers 404 instead of failing. */
const decodePathSegment = (segment: string): string | null => {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
};

/**
 * The Expo credential a host's setting holds or names. Every session bills the account behind
 * it, so a named secret that cannot be read fails rather than falling back to another login.
 */
export const resolveSavedExpoCredential = (
  secrets: SecretResolver.SecretResolver["Service"],
  saved: SettingsSecretValue,
) => requireSettingsSecret(secrets, saved).pipe(Effect.flatMap(resolveExpoCredential));

export const make = Effect.fn("EasDeviceHost.make")(function* (config: EasDeviceHostConfig) {
  const http = yield* HttpClient.HttpClient;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const server = yield* ServerConfig.ServerConfig;
  const secrets = yield* SecretResolver.SecretResolver;

  const services = yield* Effect.context<
    FileSystem.FileSystem | Path.Path | Effect.Services<ReturnType<typeof findEasProjectId>>
  >();

  const hostId = config.id;
  const ledgerPath = path.join(server.stateDir, "device", "eas", `${hostId}.json`);
  // Keyed by unique session name across its full lifecycle. Running and Stopping entries carry
  // Expo's session id, which is also the device id exposed to clients.
  const sessionStates = new Map<string, EasSessionState>();
  const startLock = yield* Semaphore.make(1);
  const ledgerLock = yield* Semaphore.make(1);
  // One sweep at a time: two would stop the same session twice.
  const reapLock = yield* Semaphore.make(1);
  // Starts run in the host rather than the caller: a client that disconnects
  // while a session boots leaves it running and tracked, and stopping or
  // closing the host interrupts the start, which then stops its session.
  const starts = yield* FiberSet.make<string, unknown>();
  // The startup sweep for recorded leftovers.
  const background = yield* FiberSet.make<void, never>();

  const trackedSessions = (): Array<TrackedSession> => {
    const result: Array<TrackedSession> = [];

    for (const state of sessionStates.values()) {
      if (isTrackedSession(state)) result.push(state);
    }

    return result;
  };

  const unresolvedSessions = (): Array<
    Extract<EasSessionState, { readonly phase: "Unresolved" }>
  > => {
    const result: Array<Extract<EasSessionState, { readonly phase: "Unresolved" }>> = [];

    for (const state of sessionStates.values()) {
      if (state.phase === "Unresolved") result.push(state);
    }

    return result;
  };

  const uncertainSessions = (): Array<
    Extract<EasSessionState, { readonly phase: "Uncertain" }>
  > => {
    const result: Array<Extract<EasSessionState, { readonly phase: "Uncertain" }>> = [];

    for (const state of sessionStates.values()) {
      if (state.phase === "Uncertain") result.push(state);
    }

    return result;
  };

  const ownedNames = () => {
    const names = new Set<string>();

    for (const [name, state] of sessionStates) {
      if (state.phase !== "Uncertain") names.add(name);
    }

    return names;
  };

  const setUnresolved = (name: string, sessionId: string) => {
    sessionStates.set(name, { phase: "Unresolved", name, sessionId });
  };

  const setUncertain = (name: string, entry: LedgerEntry, until: number) => {
    sessionStates.set(name, { phase: "Uncertain", name, entry, until });
  };

  const deleteUncertain = (name: string) => {
    if (sessionStates.get(name)?.phase === "Uncertain") sessionStates.delete(name);
  };

  const deleteUnresolved = (name: string, sessionId: string) => {
    const current = sessionStates.get(name);

    if (current?.phase === "Unresolved" && current.sessionId === sessionId) {
      sessionStates.delete(name);
    }
  };

  const releaseStarting = (name: string) => {
    if (sessionStates.get(name)?.phase === "Starting") sessionStates.delete(name);
  };

  // Bumped whenever the host stops its sessions, so a start that finishes
  // afterwards stops its own session instead of leaving it untracked.
  let epoch = 0;
  // Set once the host's scope closes. A listing still running on this
  // instance then neither sweeps nor writes the ledger: a replacement with
  // the same id owns the sessions and the record now.
  let closed = false;
  let reapedAt = 0;
  let ready: DeviceHost.DeviceHostReady | null = null;

  const unavailable = (reason: string, cause?: unknown) =>
    new DeviceHostUnavailableError(
      cause === undefined
        ? { hostId, hostLabel: config.label, reason }
        : { hostId, hostLabel: config.label, reason, cause },
    );

  let lastApi: ExpoApi | undefined;

  const api: Effect.Effect<ExpoApi, DeviceHostUnavailableError> = resolveSavedExpoCredential(
    secrets,
    config.accessToken,
  ).pipe(
    Effect.map((credential) => createExpoApi(http, credential)),
    Effect.tap((expo) =>
      Effect.sync(() => {
        lastApi = expo;
      }),
    ),
    Effect.provide(services),
    Effect.mapError((error) => unavailable(error.message, error)),
  );

  /** Stopping a billed session must not depend on the secret still being readable; starting one must. */
  const apiForStop = api.pipe(
    Effect.catch((error) => (lastApi === undefined ? Effect.fail(error) : Effect.succeed(lastApi))),
  );

  /** A missing ledger is empty; an unreadable one is an error, never an empty list. */
  const readLedger = fs.readFileString(ledgerPath).pipe(
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed("[]")),
    Effect.flatMap(decodeLedger),
    Effect.mapError((cause) =>
      unavailable(
        `The record of running Expo Simulators sessions at ${ledgerPath} could not be read. Fix or remove it.`,
        cause,
      ),
    ),
  );

  const writeLedger = Effect.fn("EasDeviceHost.writeLedger")(function* (
    update: (entries: ReadonlyArray<LedgerEntry>) => ReadonlyArray<LedgerEntry>,
  ) {
    if (closed) return yield* unavailable(`${config.label} was replaced or removed.`);
    const entries = update(yield* readLedger);
    yield* writeFileStringAtomically({
      filePath: ledgerPath,
      contents: encodeLedger(entries),
    }).pipe(
      Effect.provide(services),
      Effect.mapError((cause) =>
        unavailable(
          `The record of running Expo Simulators sessions at ${ledgerPath} could not be written.`,
          cause,
        ),
      ),
    );
  }, ledgerLock.withPermit);

  const markRefused = (name: string) =>
    writeLedger((entries) =>
      entries.map((entry) => (entry.name === name ? { ...entry, refused: true } : entry)),
    ).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Could not update the Expo Simulators session record", { name, cause }),
      ),
    );

  const forgetEntry = (name: string) =>
    writeLedger((entries) => entries.filter((entry) => entry.name !== name)).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Could not update the Expo Simulators session record", { name, cause }),
      ),
    );

  /** Stops a session and, once Expo confirms it, drops it from the ledger. */
  const stopSession = (expo: ExpoApi, sessionId: string, name: string) =>
    expo.stop(sessionId).pipe(
      Effect.andThen(forgetEntry(name)),
      Effect.tapError((cause) =>
        Effect.logWarning("Could not stop Expo Simulators session", { sessionId, cause }),
      ),
    );

  /** Finds recorded sessions by name, so a session whose id never arrived is found too. */
  const stopRecorded = (expo: ExpoApi, entries: ReadonlyArray<LedgerEntry>) => {
    const found = new Set<string>();
    const listed = new Set<string>();
    const scan: RecordedSessionScan = { found, listed };

    return Effect.forEach(
      [...new Set(entries.map((entry) => entry.appId))],
      (appId) =>
        expo.activeSessions(appId).pipe(
          Effect.flatMap((active) =>
            Effect.forEach(
              entries.filter((entry) => entry.appId === appId),
              (entry) =>
                Effect.gen(function* () {
                  const running = active.filter((session) => session.name === entry.name);

                  if (running.length > 0) {
                    found.add(entry.name);

                    return yield* Effect.forEach(
                      running,
                      (session) =>
                        stopSession(expo, session.id, entry.name).pipe(
                          // Still running and billed: owned, counted, and retried by listing.
                          Effect.catch(() =>
                            Effect.sync(() => {
                              setUnresolved(entry.name, session.id);
                            }),
                          ),
                        ),
                      { discard: true },
                    );
                  }
                }),
              { discard: true },
            ),
          ),
          Effect.tap(() => Effect.sync(() => void listed.add(appId))),
          Effect.ignore,
        ),
      { discard: true, concurrency: 4 },
    ).pipe(Effect.as(scan));
  };

  /**
   * Retries the stop of a session whose stop failed. A session Expo already
   * ended is let go even if stopping it keeps failing.
   */
  const retryUnresolved = (expo: ExpoApi, name: string, sessionId: string) =>
    stopSession(expo, sessionId, name).pipe(
      Effect.catch(() =>
        expo
          .session(sessionId)
          .pipe(
            Effect.flatMap((current) =>
              current.status === "STOPPED" || current.status === "ERRORED"
                ? forgetEntry(name)
                : Effect.fail(current.status),
            ),
          ),
      ),
      Effect.andThen(Effect.sync(() => deleteUnresolved(name, sessionId))),
      Effect.ignore,
    );

  /**
   * Records a previous server left count against the limit until a sweep
   * finds them (a fresh one until Expo would have listed it by now), so a
   * restart cannot start past it.
   */
  const adoptRecorded = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const owned = ownedNames();

    for (const entry of yield* readLedger) {
      const until = Math.max(entry.recordedAt + UNCERTAIN_CREATE_MS, now);

      // A refused create made nothing: its record is for the reaper only.
      if (!owned.has(entry.name) && !entry.refused) setUncertain(entry.name, entry, until);
    }
  }).pipe(Effect.ignore);

  /**
   * Stops recorded sessions this host does not own: a previous server's, or
   * a failed or uncertain start's. An uncertain one found (stopped, or
   * unresolved if that failed) or long enough unlisted frees its slot; its
   * record stays until it expires.
   */
  const reapLeftovers = Effect.fn("EasDeviceHost.reapLeftovers")(
    function* (expo: ExpoApi) {
      if (closed) return;
      reapedAt = yield* Clock.currentTimeMillis;
      const entries = yield* readLedger;
      const owned = ownedNames();
      const leftovers = entries.filter((entry) => !owned.has(entry.name));
      const { found, listed } = yield* stopRecorded(expo, leftovers);

      for (const { name, entry, until } of uncertainSessions()) {
        if (found.has(name) || (reapedAt >= until && listed.has(entry.appId))) {
          deleteUncertain(name);
        }
      }

      // Expo has ended these by now unless they waited in its queue: the slot
      // goes whatever the listing says (the app may be gone, or belong to
      // another account); the record goes once a listing confirms Expo does
      // not run it, or once no queue could have held it.
      for (const entry of leftovers) {
        const age = reapedAt - entry.recordedAt;

        if (age > RECORD_LIFETIME_MS) deleteUncertain(entry.name);

        if (found.has(entry.name)) continue;

        if ((age > RECORD_LIFETIME_MS && listed.has(entry.appId)) || age > RECORD_MAX_AGE_MS) {
          yield* forgetEntry(entry.name);
        }
      }
    },
    reapLock.withPermit,
    Effect.catch((cause) =>
      Effect.logWarning("Could not stop recorded Expo Simulators sessions", { cause }),
    ),
  );

  const previewDevice = (
    origin: string,
    token: Redacted.Redacted<string>,
    platform: DevicePlatform,
  ) =>
    http
      .execute(
        HttpClientRequest.get(`${origin}${PLATFORMS[platform].previewPrefix}/api`).pipe(
          HttpClientRequest.bearerToken(Redacted.value(token)),
        ),
      )
      .pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap((response) => response.json),
        Effect.flatMap(PLATFORMS[platform].remoteDeviceId),
        Effect.scoped,
        Effect.timeout(PREVIEW_TIMEOUT),
        Effect.retry(TRANSIENT_RETRY),
      );

  const awaitRunning = Effect.fn("EasDeviceHost.awaitRunning")(
    function* (expo: ExpoApi, sessionId: string) {
      for (;;) {
        const session = yield* expo.session(sessionId).pipe(
          Effect.retry(TRANSIENT_RETRY),
          Effect.mapError((error) => unavailable(error.message, error)),
        );

        if (session.status === "STOPPED" || session.status === "ERRORED") {
          return yield* new DeviceBootError({
            hostId,
            deviceId: sessionId,
            reason: "launch_failed",
            cause: new Error(
              `Expo Simulators session ended (${session.status}) before it was ready`,
            ),
          });
        }

        if (session.status === "IN_PROGRESS" && session.endpoints) return session.endpoints;
        yield* Effect.sleep(POLL_INTERVAL);
      }
    },
    (poll, _expo, sessionId) =>
      poll.pipe(
        Effect.timeoutOrElse({
          duration: START_TIMEOUT,
          orElse: () =>
            Effect.fail(
              new DeviceBootError({
                hostId,
                deviceId: sessionId,
                reason: "timeout",
                cause: new Error("Expo Simulators session did not start in time"),
              }),
            ),
        }),
      ),
  );

  const reserveSlot = (name: string) =>
    startLock.withPermit(
      Effect.suspend(() => {
        const pending = unresolvedSessions().length + uncertainSessions().length;

        if (sessionStates.size >= config.maxConcurrentSessions) {
          const limit = `${config.label} is limited to ${config.maxConcurrentSessions} running ${config.maxConcurrentSessions === 1 ? "session" : "sessions"}.`;

          return Effect.fail(
            unavailable(
              pending > 0
                ? `${limit} ${pending === 1 ? "A session" : `${pending} sessions`} that failed to start or stop ${pending === 1 ? "is" : "are"} still being cleaned up; try again shortly.`
                : `${limit} Close one in the Device panel first.`,
            ),
          );
        }

        sessionStates.set(name, { phase: "Starting", name });

        return Effect.void;
      }),
    );

  const startSession = Effect.fn("EasDeviceHost.startSession")(function* (
    device: DeviceHost.HostDevice,
    context: DeviceHost.DeviceOpenContext | undefined,
    startedIn: number,
  ) {
    const name = `Winograd · ${config.label} · ${(yield* Random.nextIntBetween(0, 0xffffff)).toString(16).padStart(6, "0")}`;
    // The credential comes first: without one, the answer is how to sign in,
    // not that the limit is reached.
    const expo = yield* api;

    return yield* Effect.acquireUseRelease(
      reserveSlot(name),
      () =>
        Effect.gen(function* () {
          const appId =
            config.appId ??
            Option.getOrUndefined(
              context?.workspaceRoot
                ? yield* findEasProjectId(context.workspaceRoot).pipe(Effect.provide(services))
                : Option.none<string>(),
            );

          if (!appId) {
            return yield* unavailable(
              "No Expo project to run the session under. Choose one for this host in Settings, or open the device from a thread whose project names extra.eas.projectId in app.json or its app config.",
            );
          }

          const entry = { name, appId, recordedAt: yield* Clock.currentTimeMillis };
          // Recorded first: a session the ledger cannot hold is never started.
          yield* writeLedger((entries) => [...entries, entry]);

          if (epoch !== startedIn) {
            yield* forgetEntry(name);

            return yield* unavailable(`${config.label} was stopped while the session started.`);
          }

          // Create runs uninterrupted (Expo's API answers within 30 seconds) and
          // the stop below is in place before anything can interrupt the start,
          // so a session Expo made is always either tracked or stopped.
          return yield* Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              const sessionId = yield* expo
                .create({
                  appId,
                  platform: device.platform,
                  name,
                  maxRunTimeMinutes: config.maxSessionMinutes,
                  maxIdleTimeMinutes: config.idleMinutes,
                })
                .pipe(
                  // Unless Expo refused, it may have made the session before
                  // failing to answer. Unlisted, it stays counted for a while.
                  // Refused, it made nothing: the slot frees, but the record
                  // stays for the reaper in case the refusal was misread.
                  Effect.tapError((error) =>
                    error.rejected
                      ? stopRecorded(expo, [entry]).pipe(
                          Effect.flatMap(({ found }) =>
                            found.has(name) ? Effect.void : markRefused(name),
                          ),
                        )
                      : stopRecorded(expo, [entry]).pipe(
                          Effect.flatMap(({ found }) =>
                            found.has(name)
                              ? Effect.void
                              : Effect.map(Clock.currentTimeMillis, (now) => {
                                  setUncertain(name, entry, now + UNCERTAIN_CREATE_MS);
                                }),
                          ),
                        ),
                  ),
                  Effect.mapError((error) => unavailable(error.message, error)),
                );

              return yield* restore(
                trackSession(expo, sessionId, name, device.platform, startedIn),
              ).pipe(
                Effect.onError(() =>
                  stopSession(expo, sessionId, name).pipe(
                    // Still running and billed: owned, counted, and retried by listing.
                    Effect.catch(() => Effect.sync(() => setUnresolved(name, sessionId))),
                  ),
                ),
              );
            }),
          );
        }),
      () => Effect.sync(() => releaseStarting(name)),
    );
  });

  /** Waits for a created session and starts tracking it. */
  const trackSession = Effect.fn("EasDeviceHost.trackSession")(function* (
    expo: ExpoApi,
    sessionId: string,
    name: string,
    platform: DevicePlatform,
    startedIn: number,
  ) {
    const endpoints = yield* awaitRunning(expo, sessionId);

    if (!endpoints.preview) {
      return yield* new DeviceBootError({
        hostId,
        deviceId: sessionId,
        reason: "launch_failed",
        cause: new Error("Expo Simulators returned no preview endpoint"),
      });
    }

    const origin = new URL(endpoints.preview.url).origin;

    const remoteDeviceId = yield* previewDevice(origin, endpoints.preview.token, platform).pipe(
      Effect.mapError(
        (cause) =>
          new DeviceBootError({
            hostId,
            deviceId: sessionId,
            reason: "launch_failed",
            cause,
          }),
      ),
    );

    if (epoch !== startedIn) {
      return yield* unavailable(`${config.label} was stopped while the session started.`);
    }

    sessionStates.set(name, {
      phase: "Running",
      sessionId,
      name,
      platform,
      remoteDeviceId,
      preview: { origin, token: endpoints.preview.token },
      agent: {
        baseUrl: endpoints.agentDevice.url,
        token: Redacted.value(endpoints.agentDevice.token),
      },
      checkedAt: 0,
    });

    return sessionId;
  });

  const sessionFor = (deviceId: string) =>
    Option.fromNullishOr(trackedSessions().find((session) => session.sessionId === deviceId));

  const forget = (session: TrackedSession) =>
    Effect.sync(() => {
      const current = sessionStates.get(session.name);

      if (current && isTrackedSession(current) && current.sessionId === session.sessionId) {
        sessionStates.delete(session.name);
      }
    });

  /**
   * Expo ends sessions on its own at their run or idle limit; stop listing
   * those. A stop that failed earlier is retried, and recorded sessions nothing
   * tracks are reaped now and then.
   */
  const dropEnded = Effect.gen(function* () {
    if (closed) return;
    const now = yield* Clock.currentTimeMillis;

    const stale = trackedSessions().filter(
      (session) => session.phase === "Stopping" || now - session.checkedAt > STATUS_TTL_MS,
    );

    const unresolved = unresolvedSessions();
    const uncertain = uncertainSessions();
    const reapDue = now - reapedAt > REAP_INTERVAL_MS;

    if (stale.length === 0 && unresolved.length === 0 && uncertain.length === 0 && !reapDue) return;
    const reap = reapDue || uncertain.length > 0;

    if (reap) reapedAt = now;

    const expo = yield* apiForStop.pipe(
      // Without a credential no sweep can look; a record Expo would have
      // listed by now still stops counting, so the limit is not held forever.
      Effect.tapError(() =>
        Effect.sync(() => {
          for (const { name, until } of uncertainSessions()) {
            if (now >= until) deleteUncertain(name);
          }
        }),
      ),
    );

    yield* Effect.forEach(
      unresolvedSessions(),
      ({ name, sessionId }) => retryUnresolved(expo, name, sessionId),
      { discard: true, concurrency: 4 },
    );
    yield* Effect.forEach(
      stale,
      (session) =>
        (session.phase === "Stopping"
          ? stopSession(expo, session.sessionId, session.name).pipe(
              Effect.andThen(forget(session)),
              // A session Expo already ended is let go even if stopping it keeps failing.
              Effect.catch(() =>
                expo
                  .session(session.sessionId)
                  .pipe(
                    Effect.flatMap((current) =>
                      current.status === "STOPPED" || current.status === "ERRORED"
                        ? forget(session).pipe(Effect.andThen(forgetEntry(session.name)))
                        : Effect.fail(current.status),
                    ),
                  ),
              ),
            )
          : expo.session(session.sessionId).pipe(
              Effect.flatMap((current) =>
                current.status === "STOPPED" || current.status === "ERRORED"
                  ? forget(session).pipe(Effect.andThen(forgetEntry(session.name)))
                  : Effect.sync(() => {
                      const latest = sessionStates.get(session.name);

                      if (latest?.phase === "Running" && latest.sessionId === session.sessionId) {
                        sessionStates.set(session.name, { ...latest, checkedAt: now });
                      }
                    }),
              ),
            )
        ).pipe(Effect.ignore),
      { discard: true, concurrency: 4 },
    );

    if (reap) yield* reapLeftovers(expo);
  }).pipe(Effect.ignore);

  /**
   * Stops a tracked session. Until Expo confirms, it stays tracked: listed,
   * counted against the limit, and retried by the next listing.
   */
  const stopTracked = (expo: ExpoApi, session: TrackedSession) =>
    Effect.suspend(() => {
      const current = sessionStates.get(session.name);

      if (current?.phase === "Running" && current.sessionId === session.sessionId) {
        const { checkedAt: _checkedAt, ...fields } = current;
        sessionStates.set(session.name, { ...fields, phase: "Stopping" });
      }

      return stopSession(expo, session.sessionId, session.name);
    }).pipe(Effect.andThen(forget(session)));

  const devices: DeviceHost.DeviceOperations = {
    list: dropEnded.pipe(
      Effect.andThen(
        Effect.sync(() => ({
          devices: [
            ...CATALOG,
            ...trackedSessions().map((session): DeviceHost.HostDevice => ({
              id: session.sessionId,
              platform: session.platform,
              name: PLATFORMS[session.platform].name,
              version: "Cloud",
              booted: true,
              physical: false,
            })),
          ],
          detail: undefined,
        })),
      ),
    ),
    boot: (device, context) => {
      if (Option.isSome(sessionFor(device.id))) return Effect.succeed(device.id);
      // Read before anything yields, so a stop that lands while the start
      // reads settings or files is seen.
      const startedIn = epoch;

      return startSession(device, context, startedIn).pipe(
        FiberSet.run(starts),
        Effect.flatMap(Fiber.await),
        Effect.flatMap((exit) =>
          Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)
            ? Effect.fail(unavailable(`${config.label} was stopped while the session started.`))
            : exit,
        ),
      );
    },
    attach: () => Effect.void,
    shutdown: (device) =>
      Option.match(sessionFor(device.id), {
        onNone: () => Effect.void,
        onSome: (session) =>
          apiForStop.pipe(
            Effect.flatMap((expo) => stopTracked(expo, session)),
            Effect.asVoid,
            Effect.mapError(
              (cause) =>
                new DeviceOperationError({
                  operation: "shutdown",
                  reason: "request_failed",
                  cause,
                }),
            ),
          ),
      }),
    screenshot: (device) =>
      Option.match(sessionFor(device.id), {
        onNone: () =>
          Effect.fail(
            new DeviceOperationError({
              operation: "screenshot",
              reason: "request_failed",
              cause: new Error("The Expo Simulator is not running"),
            }),
          ),
        onSome: (session) =>
          http
            .execute(
              HttpClientRequest.post(
                `${session.preview.origin}${PLATFORMS[session.platform].previewPrefix}/api/screenshot?device=${encodeURIComponent(session.remoteDeviceId)}`,
              ).pipe(HttpClientRequest.bearerToken(Redacted.value(session.preview.token))),
            )
            .pipe(
              Effect.flatMap(HttpClientResponse.filterStatusOk),
              Effect.flatMap((response) => response.arrayBuffer),
              Effect.map((buffer) => new Uint8Array(buffer)),
              Effect.scoped,
              Effect.timeout(PREVIEW_TIMEOUT),
              Effect.mapError(
                (cause) =>
                  new DeviceOperationError({
                    operation: "screenshot",
                    reason: "request_failed",
                    cause,
                  }),
              ),
            ),
      }),
    agentEndpoint: (deviceId) =>
      Option.match(sessionFor(deviceId), {
        onNone: () => Effect.fail(unavailable("This Expo Simulator is no longer running.")),
        onSome: (session) =>
          Effect.succeed({ ...session.agent, agentDeviceId: session.remoteDeviceId }),
      }),
    endsDevices: true,
  };

  /**
   * Clients name the device by its session id; the preview host knows it by its
   * own id, so the session id is swapped for that in the path and in the
   * `device` parameter. A session answers only on its own platform's server.
   */
  const upstream: NonNullable<DeviceHost.DeviceHostReady["upstream"]> = (hubPath, search) =>
    Effect.sync(() => {
      const platform = (["ios", "android"] as const).find((candidate) =>
        hubPath.startsWith(`${PLATFORMS[candidate].hubPrefix}/`),
      );

      if (!platform) return null;
      const helper = /^\/vendor\/serve-sim\/helper\/([^/]+)\//.exec(hubPath);
      const deviceId = helper ? decodePathSegment(helper[1]!) : search.get("device");

      if (helper && deviceId === null) return null;

      const tracked = trackedSessions();

      const session =
        deviceId !== null
          ? tracked.find((candidate) => candidate.sessionId === deviceId)
          : tracked.length === 1
            ? tracked[0]
            : undefined;

      if (session?.platform !== platform) return null;
      const { hubPrefix, previewPrefix, protocol } = PLATFORMS[platform];

      const path = helper
        ? `/helper/${encodeURIComponent(session.remoteDeviceId)}${hubPath.slice(helper[0].length - 1)}`
        : `${previewPrefix}${hubPath.slice(hubPrefix.length)}`;

      const params = new URLSearchParams(search);

      if (params.has("device")) params.set("device", session.remoteDeviceId);
      const query = params.size > 0 ? `?${params.toString()}` : "";
      const token = Redacted.value(session.preview.token);

      return {
        url: `${session.preview.origin}${path}${query}`,
        headers: { authorization: `Bearer ${token}` },
        protocols: [`${protocol}.token.${token}`],
      };
    });

  const nodePath = yield* HostProcess.ExecutablePath;

  const ensureReady: DeviceHost.DeviceHost["Service"]["ensureReady"] = Effect.fn(
    "EasDeviceHost.ensureReady",
  )(function* () {
    if (ready) return ready;
    yield* adoptRecorded;
    // Without a credential the host is still ready: opening a device then
    // says how to sign in, and listing reaps once one is there.
    yield* FiberSet.run(background)(api.pipe(Effect.flatMap(reapLeftovers), Effect.ignore));
    ready = {
      nodePath,
      hub: { origin: "https://api.expo.dev" },
      devices,
      upstream,
      // Each session runs its own daemon, so one that has ended holds no agent sessions.
      releaseAgentSession: (session, deviceId) =>
        Option.match(sessionFor(deviceId), {
          onNone: () => Effect.void,
          onSome: (running) => releaseAgentDeviceSession(http, running.agent)(session),
        }),
      // Device settings run simctl on the simulator's own machine, which Expo does not expose.
      run: () =>
        Effect.succeed({
          stdout: "",
          stderr: "Devices from Expo Simulators cannot run host commands.",
          code: 127,
        }),
      helpers: { serveSimAxSettings: null, serveSimCli: null },
    };

    return ready;
  });

  // A session whose stop fails stays tracked for the next listing to retry,
  // and stays in the ledger for the next server if this one closes first.
  const stopAll = Effect.gen(function* () {
    epoch++;
    // Interrupted starts stop the sessions they created before this returns.
    yield* FiberSet.clear(starts);
    yield* FiberSet.clear(background);
    const expo = yield* apiForStop;
    yield* Effect.forEach(
      trackedSessions(),
      (session) => stopTracked(expo, session).pipe(Effect.ignore),
      { discard: true, concurrency: 4 },
    );
    yield* Effect.forEach(
      unresolvedSessions(),
      ({ name, sessionId }) => retryUnresolved(expo, name, sessionId),
      { discard: true, concurrency: 4 },
    );
    // Also stop a recorded session a create with an unknown outcome made after all.
    yield* reapLeftovers(expo);
  }).pipe(Effect.ignore);

  yield* Effect.addFinalizer(() =>
    stopAll.pipe(
      // Under the ledger lock, so a write still in flight lands before a
      // replacement writes its own, which that write would overwrite.
      Effect.andThen(
        ledgerLock.withPermit(
          Effect.sync(() => {
            closed = true;
          }),
        ),
      ),
    ),
  );

  // Each server signs in on its own, so one with no Expo credential answers for itself. Reading
  // the credential is local; whether Expo accepts it is only known once a session starts.
  const platformAvailability = (platform: DevicePlatform) =>
    resolveSavedExpoCredential(secrets, config.accessToken).pipe(
      Effect.provide(services),
      Effect.as({ platform, available: true }),
      Effect.catch((error) =>
        Effect.succeed({ platform, available: false, reason: error.message }),
      ),
    );

  const summary: Effect.Effect<DeviceHostSummary> = Effect.all([
    platformAvailability("ios"),
    platformAvailability("android"),
  ]).pipe(
    Effect.map((platforms) => ({
      id: hostId,
      label: config.label,
      kind: "eas" as const,
      platforms,
      // Nothing to install: the hub and agent-device daemon run in each session.
      hubInstalled: true,
      agentDeviceInstalled: true,
    })),
  );

  return DeviceHost.DeviceHost.of({
    id: hostId,
    label: config.label,
    summary,
    platformAvailability,
    ensureReady,
    ensureAgentReady: Effect.fn("DeviceHost.ensureAgentReady")(function (onPhase) {
      return ensureReady(onPhase).pipe(Effect.map((value) => ({ ...value, agentDevice: null })));
    }),
    current: Effect.sync(() => ready),
    stopAgent: Effect.void,
    // Unlike machines the user owns, every running session here is billed.
    stop: stopAll,
  });
});
