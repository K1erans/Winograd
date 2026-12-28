// `ctx`: the one way add-on code reaches the app, as Promises over the host's own services.
import { type AddonDesktopRequest, type AddonId, ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as Types from "effect/Types";

import type { AddonBridge } from "./AddonBridge.ts";
import type { AddonContext, AddonDesktopResult, AddonSettingsValues } from "./authoring.ts";
import { parseDuration } from "./definition.ts";
import { toJson } from "./invoke.ts";
import { type AddonStore, isStoreKey } from "./store.ts";

export type AddonLogLevel = "info" | "warn" | "error";

/** What the host lends every `ctx` it builds. */
export interface AddonPorts {
  readonly run: <A, E>(effect: Effect.Effect<A, E>) => Promise<A>;
  readonly bridge: AddonBridge["Service"];
  readonly readSecret: (addonId: AddonId, key: string) => Effect.Effect<string | undefined>;
  readonly desktopAvailable: () => boolean;
  readonly toDesktop: (request: AddonDesktopRequest) => Effect.Effect<void>;
}

/** One add-on version, as seen from one place that calls it (an op, a schedule, a hook). */
export interface AddonCallSite {
  readonly addonId: AddonId;
  readonly source: string;
  readonly signal: AbortSignal;
  readonly settings: () => AddonSettingsValues;
  readonly secretKeys: ReadonlySet<string>;
  readonly store: AddonStore;
  readonly log: (level: AddonLogLevel, message: string, source: string) => void;
}

const decodeThreadId = Schema.decodeUnknownOption(ThreadId);

const NO_DESKTOP: AddonDesktopResult = { delivered: false, reason: "no-desktop-host" };

/** Runs an Effect for add-on code: its failure becomes a plain Error with a message to read. */
export const promiseFrom =
  <R>(services: Context.Context<R>) =>
  async <A, E>(effect: Effect.Effect<A, E, R>): Promise<A> => {
    const exit = await Effect.runPromiseExitWith(services)(effect);

    if (Exit.isSuccess(exit)) return exit.value;

    const failure = Cause.squash(exit.cause);
    throw new Error(failure instanceof Error ? failure.message : String(failure));
  };

export const addonContext = (site: AddonCallSite, ports: AddonPorts): AddonContext => {
  const { addonId, store, signal } = site;

  // A version that was stopped or removed may still be running; what it writes now is dropped, so
  // it cannot recreate a removed data folder or write into the version that replaced it.
  const log = (level: AddonLogLevel, message: string) => {
    if (!signal.aborted) site.log(level, message, site.source);
  };

  const desktop = (request: AddonDesktopRequest): Promise<AddonDesktopResult> =>
    ports.desktopAvailable()
      ? ports.run(ports.toDesktop(request).pipe(Effect.as<AddonDesktopResult>({ delivered: true })))
      : Promise.resolve(NO_DESKTOP);

  const threadIdOf = (threadId: string | undefined) =>
    threadId === undefined
      ? {}
      : Option.match(decodeThreadId(threadId), {
          onNone: () => ({}),
          onSome: (id) => ({ threadId: id }),
        });

  return {
    get settings() {
      return site.settings();
    },
    secrets: {
      get: (key) =>
        site.secretKeys.has(key)
          ? ports.run(ports.readSecret(addonId, key))
          : Promise.reject(new Error(`"${key}" is not a secret setting of this add-on.`)),
    },
    store: {
      ...store.reader,
      set: async (key, value, options) => {
        if (signal.aborted) return;

        if (!isStoreKey(key)) throw new Error("A store key is a string of 1 to 512 characters.");
        const json = toJson(value, "value");

        if (Result.isFailure(json)) throw new Error(json.failure);
        const ttl = options?.ttl === undefined ? undefined : parseDuration(options.ttl);

        if (ttl !== undefined && Option.isNone(ttl)) {
          throw new Error(`ttl "${options?.ttl}" is not a duration. Write it like "30s" or "5m".`);
        }

        await ports.run(
          store.set(key, json.success, {
            persist: options?.persist ?? true,
            ttl: ttl === undefined ? undefined : ttl.value,
          }),
        );
      },
      delete: (key) => (signal.aborted ? Promise.resolve() : ports.run(store.delete(key))),
    },
    threads: {
      get: (id) => ports.run(ports.bridge.getThread(id)),
      list: (filter) => ports.run(ports.bridge.listThreads(filter)),
      getDiff: (threadId) => ports.run(ports.bridge.getDiff(threadId)),
      sendMessage: (threadId, text) => ports.run(ports.bridge.sendMessage(threadId, text)),
      launch: (input) => ports.run(ports.bridge.launch(input)),
    },
    projects: {
      list: () => ports.run(ports.bridge.listProjects),
      get: (id) => ports.run(ports.bridge.getProject(id)),
    },
    desktop: {
      notify: ({ title, body, threadId }) => {
        const request: Types.Mutable<Extract<AddonDesktopRequest, { kind: "notify" }>> = {
          kind: "notify",
          addonId,
          title: String(title),
          ...threadIdOf(threadId),
        };

        if (body !== undefined) request.body = String(body);

        return desktop(request);
      },
      setTrayBadge: (count) =>
        desktop({
          kind: "setTrayBadge",
          addonId,
          count: Predicate.isNumber(count) && Number.isFinite(count) ? count : null,
        }),
      openWindow: ({ threadId, viewId }) => {
        const request: Types.Mutable<Extract<AddonDesktopRequest, { kind: "openWindow" }>> = {
          kind: "openWindow",
          addonId,
          ...threadIdOf(threadId),
        };

        if (viewId !== undefined) request.viewId = String(viewId);

        return desktop(request);
      },
      isAvailable: ports.desktopAvailable,
    },
    log: {
      info: (message) => log("info", String(message)),
      warn: (message) => log("warn", String(message)),
      error: (message) => log("error", String(message)),
    },
    signal,
  };
};
