import {
  AuthOrchestrationOperateScope,
  sessionGrantsScope,
  type AddonDesktopRequest,
  type AddonId,
  type AddonSnapshot,
  type AddonThreadProjection,
  type AddonViewUpdate,
  type EnvironmentId,
  type ServerConfig,
  type ThreadId,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import type * as Schema from "effect/Schema";
import { AsyncResult, Atom } from "effect/reactivity";

import type * as EnvironmentRegistry from "../connection/registry.ts";
import { subscribe } from "../rpc/client.ts";
import { createEnvironmentSessionAtoms } from "../state/session.ts";
import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  followStreamInEnvironment,
} from "../state/runtime.ts";

/** What a server whose add-ons switch is off would send, built here so no subscription opens. */
export const ADDONS_OFF_SNAPSHOT: AddonSnapshot = {
  availability: "off-by-setting",
  addons: [],
  styles: [],
  settings: [],
  rows: [],
  views: [],
  commands: [],
  desktopMenu: [],
};

/** A view's frame content: the html once it arrives, and the latest props, null until sent. */
export interface AddonViewState {
  readonly html: string | null;
  readonly props: Schema.Json | null;
}

export interface AddonViewTarget {
  readonly environmentId: EnvironmentId;
  readonly addonId: AddonId;
  readonly viewId: string;
  readonly threadId?: ThreadId;
}

const NO_VIEW: AddonViewState = { html: null, props: null };

function applyAddonViewUpdate(state: AddonViewState, update: AddonViewUpdate): AddonViewState {
  return update.type === "document"
    ? { ...state, html: update.html }
    : { ...state, props: update.props };
}

/** Whether a thread could show anything from add-ons, so a thread subscription is worth opening. */
function addonsCanShowOnThread(snapshot: AddonSnapshot | null): boolean {
  return (
    snapshot !== null &&
    snapshot.availability === "on" &&
    snapshot.addons.some(
      ({ state }) =>
        state.status === "active" ||
        (state.status === "error" && state.activeVersion !== undefined),
    )
  );
}

export function createAddonEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, E>,
  options: {
    readonly configValueAtom: (environmentId: EnvironmentId) => Atom.Atom<ServerConfig | null>;
    /** Counts this client as a desktop host, so `ctx.desktop` requests are sent to it. */
    readonly desktop: boolean;
    readonly onDesktopRequest?: (
      environmentId: EnvironmentId,
      request: AddonDesktopRequest,
    ) => void;
  },
) {
  const sessions = createEnvironmentSessionAtoms(runtime);
  const subscribeInput = options.desktop ? { desktop: true } : {};

  const liveSnapshot = Atom.family((environmentId: EnvironmentId) =>
    runtime
      .atom(
        Stream.suspend(() =>
          followStreamInEnvironment(
            environmentId,
            subscribe(WS_METHODS.addonsSubscribe, subscribeInput).pipe(
              Stream.tap((event) =>
                event.type === "desktop"
                  ? Effect.sync(() => options.onDesktopRequest?.(environmentId, event.request))
                  : Effect.void,
              ),
              Stream.filterMap((event) =>
                event.type === "snapshot" ? Result.succeed(event.snapshot) : Result.failVoid,
              ),
            ),
          ),
        ),
      )
      .pipe(
        Atom.setIdleTTL(60_000),
        Atom.withLabel(`environment-data:addons:snapshot:${environmentId}`),
      ),
  );

  const addonsEnabledAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => get(options.configValueAtom(environmentId))?.settings.addonsEnabled),
  );

  /**
   * Null until known. Subscribes only while the server's Labs switch is on: most servers never
   * turn it on, and older ones do not have the method.
   */
  const snapshotAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): AddonSnapshot | null => {
      const enabled = get(addonsEnabledAtom(environmentId));

      if (enabled === undefined) return null;

      if (!enabled) return ADDONS_OFF_SNAPSHOT;

      return AsyncResult.getOrElse(get(liveSnapshot(environmentId)), () => null);
    }).pipe(Atom.withLabel(`environment-data:addons:snapshot-or-off:${environmentId}`)),
  );

  const liveThread = Atom.family((key: string) => {
    // SAFETY: the key is only ever built by threadKey below.
    const [environmentId, threadId] = JSON.parse(key) as [EnvironmentId, ThreadId];

    return runtime
      .atom(
        Stream.suspend(() =>
          followStreamInEnvironment(
            environmentId,
            subscribe(WS_METHODS.addonsSubscribeThread, { threadId }),
          ),
        ),
      )
      .pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-data:addons:thread:${key}`));
  });

  /** Open only while mounted, and only when an add-on is on to show something there. */
  const threadProjectionAtom = Atom.family((key: string) => {
    // SAFETY: the key is only ever built by threadKey below.
    const [environmentId] = JSON.parse(key) as [EnvironmentId, ThreadId];

    return Atom.make((get): AddonThreadProjection | null =>
      addonsCanShowOnThread(get(snapshotAtom(environmentId)))
        ? AsyncResult.getOrElse(get(liveThread(key)), () => null)
        : null,
    ).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-data:addons:thread-or-none:${key}`));
  });

  const liveView = Atom.family((key: string) => {
    // SAFETY: the key is only ever built by viewKey below.
    const [environmentId, addonId, viewId, threadId] = JSON.parse(key) as [
      EnvironmentId,
      AddonId,
      string,
      ThreadId | null,
    ];

    const input = threadId === null ? { addonId, viewId } : { addonId, viewId, threadId };

    return runtime
      .atom(
        Stream.suspend(() =>
          followStreamInEnvironment(
            environmentId,
            subscribe(WS_METHODS.addonsSubscribeView, input).pipe(
              Stream.mapAccum(
                () => NO_VIEW,
                (state, update) => {
                  const next = applyAddonViewUpdate(state, update);

                  return [next, [next]] as const;
                },
              ),
            ),
          ),
        ),
      )
      .pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-data:addons:view:${key}`));
  });

  const threadKey = (environmentId: EnvironmentId, threadId: ThreadId) =>
    JSON.stringify([environmentId, threadId]);

  const viewKey = (target: AddonViewTarget) =>
    JSON.stringify([target.environmentId, target.addonId, target.viewId, target.threadId ?? null]);

  /** Whether this client may run `write` ops; the server checks again on every call. */
  const writeAccessAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const session = AsyncResult.getOrElse(
        get(sessions.sessionStateAtom(environmentId)),
        () => null,
      );

      return session !== null && sessionGrantsScope(session, AuthOrchestrationOperateScope);
    }),
  );

  // Changes to one add-on go one after another, so an enable cannot overtake the install before it.
  const changeScheduler = createAtomCommandScheduler();

  const changeConcurrency = {
    mode: "serial" as const,
    key: ({ environmentId }: { readonly environmentId: EnvironmentId }) => environmentId,
  };

  return {
    snapshotAtom,
    threadProjectionAtom: (environmentId: EnvironmentId, threadId: ThreadId) =>
      threadProjectionAtom(threadKey(environmentId, threadId)),
    /** Open only while mounted; failures (a view gone, add-ons off) come through the result. */
    viewAtom: (target: AddonViewTarget) => liveView(viewKey(target)),
    writeAccessAtom,
    callOp: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:addons:call-op",
      tag: WS_METHODS.addonsCallOp,
    }),
    runAction: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:addons:run-action",
      tag: WS_METHODS.addonsRunAction,
      // A double click on one button runs its action once.
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) =>
          JSON.stringify([environmentId, input.addonId, input.source]),
      },
    }),
    install: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:addons:install",
      tag: WS_METHODS.addonsInstall,
      scheduler: changeScheduler,
      concurrency: changeConcurrency,
    }),
    update: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:addons:update",
      tag: WS_METHODS.addonsUpdate,
      scheduler: changeScheduler,
      concurrency: changeConcurrency,
    }),
    remove: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:addons:remove",
      tag: WS_METHODS.addonsRemove,
      scheduler: changeScheduler,
      concurrency: changeConcurrency,
    }),
    setEnabled: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:addons:set-enabled",
      tag: WS_METHODS.addonsSetEnabled,
      scheduler: changeScheduler,
      concurrency: changeConcurrency,
    }),
    setSettings: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:addons:set-settings",
      tag: WS_METHODS.addonsSetSettings,
      scheduler: changeScheduler,
      concurrency: changeConcurrency,
    }),
    getSource: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:addons:get-source",
      tag: WS_METHODS.addonsGetSource,
    }),
    getLogs: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:addons:get-logs",
      tag: WS_METHODS.addonsGetLogs,
    }),
  };
}

export type AddonEnvironmentAtoms = ReturnType<typeof createAddonEnvironmentAtoms>;
