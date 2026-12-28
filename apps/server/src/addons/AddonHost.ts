// The one owner of loaded add-ons: it loads, watches and runs them, and derives what clients see.
import {
  type AddonActionResult,
  type AddonActionSource,
  type AddonAvailability,
  type AddonChangeResult,
  type AddonDesktopRequest,
  AddonId,
  type AddonLogLine,
  type AddonOpAccess,
  AddonRequestError,
  type AddonSnapshot,
  type AddonThreadProjection,
  type AddonTurnNotice,
  type AddonViewUpdate,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Result from "effect/Result";
import type * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import { AddonBridge, type AddonThread, type AddonTurn } from "./AddonBridge.ts";
import { type AddonCaller, addonActions } from "./actions.ts";
import { type AddonPorts, promiseFrom } from "./context.ts";
import { addonToolName } from "./definition.ts";
import { PURE_BUDGET_MS, rowResult, runRow, SETTINGS_VIEW_ID } from "./derive.ts";
import { callPure, toJson } from "./invoke.ts";
import { openAddonRegistry, requestError } from "./registry.ts";
import { type AddonTurnDecision, type AddonTurnHook, composeBeforeTurnSend } from "./triggers.ts";

export type { AddonCaller } from "./actions.ts";

export interface AddonMcpTool {
  readonly name: string;
  readonly addonId: AddonId;
  readonly op: string;
  readonly description: string;
  readonly access: AddonOpAccess;
  readonly inputJsonSchema: Schema.JsonObject;
}

export type { AddonTurnDecision } from "./triggers.ts";

export interface AddonProviderDriver {
  readonly addonId: AddonId;
  readonly id: string;
  readonly label: string;
  readonly runtimeEnforcement: "native" | "client-boundary";
  /** Calls the add-on's `createAdapter` with its `ctx`; what it returns is the integration's to check. */
  // oxlint-disable-next-line anti-slop/no-unknown-returns -- the add-on's own value; the integration that takes it checks it.
  readonly createAdapter: () => unknown;
}

export class AddonHost extends Context.Service<
  AddonHost,
  {
    /** The current snapshot first, then each change. */
    readonly snapshot: Stream.Stream<AddonSnapshot>;
    /** With `desktop`, counts this subscriber as a desktop host while it is subscribed. */
    readonly desktopRequests: (desktop: boolean) => Stream.Stream<AddonDesktopRequest>;
    readonly threadProjection: (threadId: ThreadId) => Stream.Stream<AddonThreadProjection>;
    readonly viewUpdates: (input: {
      readonly addonId: AddonId;
      readonly viewId: string;
      readonly threadId?: ThreadId;
    }) => Stream.Stream<AddonViewUpdate, AddonRequestError>;
    readonly callOp: (
      input: {
        readonly addonId: AddonId;
        readonly op: string;
        readonly input?: unknown;
        readonly threadId?: ThreadId;
      },
      caller: AddonCaller,
    ) => Effect.Effect<Schema.Json, AddonRequestError>;
    readonly runAction: (
      input: { readonly addonId: AddonId; readonly source: AddonActionSource },
      caller: AddonCaller,
    ) => Effect.Effect<AddonActionResult, AddonRequestError>;
    readonly install: (source: string) => Effect.Effect<AddonChangeResult>;
    readonly update: (id: AddonId, source: string) => Effect.Effect<AddonChangeResult>;
    readonly remove: (
      id: AddonId,
      options: { readonly deleteData: boolean },
    ) => Effect.Effect<AddonChangeResult>;
    readonly setEnabled: (id: AddonId, enabled: boolean) => Effect.Effect<AddonChangeResult>;
    readonly setSettings: (
      id: AddonId,
      values: Readonly<Record<string, Schema.Json>>,
      secrets?: Readonly<Record<string, string | null>>,
    ) => Effect.Effect<AddonChangeResult>;
    readonly getSource: (id: AddonId) => Effect.Effect<string, AddonRequestError>;
    readonly getLogs: (
      id: AddonId,
    ) => Effect.Effect<ReadonlyArray<AddonLogLine>, AddonRequestError>;
    /** Active add-ons' ops that declare `mcp`. */
    readonly mcpTools: Effect.Effect<ReadonlyArray<AddonMcpTool>>;
    /** Never fails; composes add-ons in id order. */
    readonly beforeTurnSend: (turn: AddonTurn) => Effect.Effect<AddonTurnDecision>;
    /** The current list first. */
    readonly providers: Stream.Stream<ReadonlyArray<AddonProviderDriver>>;
  }
>()("wino/addons/AddonHost") {}

export interface AddonHostOptions {
  /** The kill switch (`--no-addons`, `T3CODE_ADDONS_OFF=1`): nothing loads, whatever the setting. */
  readonly forcedOff: boolean;
  readonly addonsDir: string;
  readonly addonsDataDir: string;
}

/** What a view subscriber has been sent so far. */
interface ViewSent {
  html: string | undefined;
  props: string | undefined;
}

const MAX_NOTICES = 5;

const make = Effect.fn("AddonHost.make")(function* (options: AddonHostOptions) {
  const settings = yield* ServerSettings.ServerSettingsService;
  const fileSystem = yield* FileSystem.FileSystem;
  const bridge = yield* AddonBridge;
  const secretStore = yield* ServerSecretStore.ServerSecretStore;
  const services = yield* Effect.context<never>();

  const desktopHub = yield* PubSub.unbounded<AddonDesktopRequest>();
  let desktopHosts = 0;
  const notices = new Map<string, ReadonlyArray<AddonTurnNotice>>();

  const ports: AddonPorts = {
    run: promiseFrom(services),
    bridge,
    readSecret: (addonId, key) =>
      secretStore.get(`addon:${addonId}:${key}`).pipe(
        Effect.map(
          Option.match({
            onNone: () => undefined,
            onSome: (bytes) => new TextDecoder().decode(bytes),
          }),
        ),
        Effect.orElseSucceed(() => undefined),
      ),
    desktopAvailable: () => desktopHosts > 0,
    toDesktop: (request) => PubSub.publish(desktopHub, request).pipe(Effect.asVoid),
  };

  const registry = yield* openAddonRegistry({
    addonsDir: options.addonsDir,
    addonsDataDir: options.addonsDataDir,
    ports,
  });

  const availabilityOf = (enabled: boolean): AddonAvailability =>
    options.forcedOff ? "off-by-flag" : enabled ? "on" : "off-by-setting";

  const changes = yield* settings.subscribeChanges;

  const enabledAtStart = yield* settings.getSettings.pipe(
    Effect.map((current) => current.addonsEnabled),
    Effect.orElseSucceed(() => false),
  );

  yield* Effect.addFinalizer(() => registry.turn(availabilityOf(false)));

  // In the background, so the server does not wait on add-on imports; the snapshot shows each as it loads.
  yield* registry.turn(availabilityOf(enabledAtStart)).pipe(
    Effect.andThen(
      options.forcedOff
        ? Effect.void
        : changes.pipe(
            Stream.map((current) => current.addonsEnabled),
            Stream.changes,
            Stream.runForEach((enabled) => registry.turn(availabilityOf(enabled))),
          ),
    ),
    Effect.forkScoped,
  );

  const { callOp, runAction } = addonActions(registry, bridge);

  const projection = (
    threadId: ThreadId,
    thread: AddonThread | undefined,
  ): AddonThreadProjection => {
    const active = registry.activeEntries();

    return {
      threadId,
      rows: thread
        ? active.flatMap(({ entry, definition }) =>
            definition.rows.map((row) => {
              const outcome = runRow(definition, row, registry.renderInput(entry, thread));

              if (outcome.status === "error")
                registry.log(entry, "error", outcome.message, `row:${row.id}`);

              return rowResult(entry.id, row.id, outcome);
            }),
          )
        : [],
      available: thread
        ? active.flatMap(({ entry, definition }) =>
            [
              ...definition.commands.map((item) => ({ item, kind: "command" as const })),
              ...definition.desktopMenu.map((item) => ({ item, kind: "menu" as const })),
            ].flatMap(({ item, kind }) => {
              if (item.scope !== "thread") return [];

              if (item.input === undefined) return [{ addonId: entry.id, kind, id: item.id }];
              const input = callPure(item.input, [thread], PURE_BUDGET_MS);

              if (Result.isFailure(input)) {
                registry.log(entry, "error", `input: ${input.failure}`, `${kind}:${item.id}`);

                return [];
              }

              return input.success === null ? [] : [{ addonId: entry.id, kind, id: item.id }];
            }),
          )
        : [],
      notices: notices.get(threadId) ?? [],
    };
  };

  const threadProjection: AddonHost["Service"]["threadProjection"] = (threadId) =>
    Stream.zipLatest(bridge.watchThread(threadId), registry.revisions).pipe(
      Stream.map(([thread]) => projection(threadId, thread)),
      Stream.changesWith((left, right) => Equal.equals(left, right)),
    );

  const viewUpdates: AddonHost["Service"]["viewUpdates"] = ({ addonId, viewId, threadId }) => {
    const current = Effect.fn("AddonHost.viewState")(function* (thread: AddonThread | undefined) {
      const { entry, definition } = yield* registry.active(addonId);

      if (viewId === SETTINGS_VIEW_ID) {
        return definition.settingsPage?.kind === "iframe"
          ? {
              html: definition.settingsPage.html,
              props: Result.succeed<unknown>({ settings: registry.settingsOf(entry) }),
            }
          : yield* requestError("not-found", `The add-on "${addonId}" has no settings page view.`);
      }

      const view = definition.views.find((item) => item.id === viewId);

      if (view === undefined) {
        return yield* requestError("not-found", `The add-on "${addonId}" has no view "${viewId}".`);
      }

      if (view.scope === "thread" && thread === undefined) {
        return yield* requestError(
          "not-found",
          threadId === undefined
            ? `The view "${viewId}" shows a thread, and none was given.`
            : `The thread "${threadId}" was not found.`,
        );
      }

      const input = registry.renderInput(entry, view.scope === "thread" ? thread : undefined);

      const props = view.props
        ? callPure(view.props, [input], PURE_BUDGET_MS)
        : Result.succeed<unknown>(null);

      const json = Result.flatMap(props, (value) => toJson(value, "props"));

      if (Result.isFailure(json)) registry.log(entry, "error", json.failure, `view:${viewId}`);

      return { html: view.html, props: json };
    });

    const threads: Stream.Stream<AddonThread | undefined> =
      threadId === undefined ? Stream.make(undefined) : bridge.watchThread(threadId);

    const nothingSent: ViewSent = { html: undefined, props: undefined };

    return Stream.zipLatest(threads, registry.revisions).pipe(
      Stream.mapEffect(([thread]) => current(thread)),
      Stream.mapAccum(
        () => nothingSent,
        (sent, { html, props }) => {
          const updates: Array<AddonViewUpdate> = [];
          const next = { ...sent };

          if (html !== sent.html) {
            updates.push({ type: "document", html });
            next.html = html;
            next.props = undefined;
          }

          if (Result.isSuccess(props)) {
            const text = JSON.stringify(props.success);

            if (text !== next.props) {
              // SAFETY: toJson produced it.
              updates.push({ type: "props", props: props.success as Schema.Json });
              next.props = text;
            }
          }

          return [next, updates];
        },
      ),
    );
  };

  const beforeTurnSend: AddonHost["Service"]["beforeTurnSend"] = Effect.fn(
    "AddonHost.beforeTurnSend",
  )(function* (turn) {
    const hooks: Array<AddonTurnHook> = registry.activeEntries().flatMap(({ entry, definition }) =>
      definition.beforeTurnSend
        ? [
            {
              addonId: entry.id,
              addonName: definition.name,
              hook: definition.beforeTurnSend,
              ctx: registry.context(entry, "hook:beforeTurnSend"),
              log: (level, message, source) => registry.log(entry, level, message, source),
            },
          ]
        : [],
    );

    if (hooks.length === 0) return { action: "allow", prompt: turn.prompt, notices: [] } as const;

    const decision = yield* composeBeforeTurnSend(hooks, turn);

    if (decision.notices.length > 0) {
      const earlier = notices.get(turn.thread.id) ?? [];
      notices.set(
        turn.thread.id,
        [...[...decision.notices].reverse(), ...earlier].slice(0, MAX_NOTICES),
      );
      yield* registry.bump;
    }

    return decision;
  });

  const mcpTools: AddonHost["Service"]["mcpTools"] = Effect.sync(() => {
    const claimed = new Set<string>();
    const tools: Array<AddonMcpTool> = [];

    for (const { entry, definition } of registry.activeEntries()) {
      const own = [...definition.ops.values()].flatMap((op) =>
        op.mcp
          ? [
              {
                name: addonToolName(entry.id, op.name),
                addonId: entry.id,
                op: op.name,
                description: op.mcp.description,
                access: op.access,
                inputJsonSchema: op.input.jsonSchema,
              },
            ]
          : [],
      );

      const taken = own.find((tool) => claimed.has(tool.name));

      if (taken) {
        registry.log(
          entry,
          "error",
          `The MCP tool name ${taken.name} is taken by an earlier add-on, so this add-on has no MCP tools.`,
          "mcp",
        );
        continue;
      }

      for (const tool of own) claimed.add(tool.name);
      tools.push(...own);
    }

    return tools;
  });

  const desktopRequests: AddonHost["Service"]["desktopRequests"] = (desktop) =>
    desktop
      ? Stream.unwrap(
          Effect.acquireRelease(
            Effect.sync(() => {
              desktopHosts += 1;
            }),
            () =>
              Effect.sync(() => {
                desktopHosts -= 1;
              }),
          ).pipe(Effect.as(Stream.fromPubSub(desktopHub))),
        )
      : Stream.empty;

  const getSource: AddonHost["Service"]["getSource"] = Effect.fn("AddonHost.getSource")(
    function* (id) {
      return yield* fileSystem
        .readFileString(registry.fileOf(id))
        .pipe(Effect.mapError(() => requestError("not-found", `There is no add-on "${id}".`)));
    },
  );

  const getLogs: AddonHost["Service"]["getLogs"] = Effect.fn("AddonHost.getLogs")(function* (id) {
    const entry = registry.get(id);

    if (entry === undefined) return yield* requestError("not-found", `There is no add-on "${id}".`);

    return [...entry.logs];
  });

  return AddonHost.of({
    snapshot: registry.snapshots,
    desktopRequests,
    threadProjection,
    viewUpdates,
    callOp,
    runAction,
    install: registry.install,
    update: registry.update,
    remove: registry.remove,
    setEnabled: registry.setEnabled,
    setSettings: registry.setSettings,
    getSource,
    getLogs,
    mcpTools,
    beforeTurnSend,
    providers: registry.providers,
  });
});

export const layer = (options: AddonHostOptions) => Layer.effect(AddonHost, make(options));
