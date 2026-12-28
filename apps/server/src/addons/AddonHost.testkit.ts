// Shared setup for the add-on host tests: a fake bridge, temp folders and a stubbed fetch.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  type AddonId,
  AddonId as AddonIdSchema,
  type AddonSnapshot,
  type AddonThreadProjection,
  type ServerSettings as ServerSettingsValue,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import type * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { vi } from "vite-plus/test";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import { AddonBridge, type AddonEvent, type AddonThread } from "./AddonBridge.ts";
import * as AddonHost from "./AddonHost.ts";
import { ADDON_FIXTURES } from "./testFixtures.ts";

export const id = (text: string): AddonId => AddonIdSchema.make(text);
export const threadId = (text: string) => ThreadId.make(text);
const AT = "2026-12-07T21:00:00.000Z";

export const thread = (overrides: Partial<AddonThread> & { readonly id: string }): AddonThread => ({
  title: "A thread",
  projectId: "project-1",
  projectName: "Project",
  branch: null,
  worktreePath: null,
  status: "idle",
  settled: false,
  archived: false,
  createdAt: AT,
  updatedAt: AT,
  lastActivityAt: null,
  turnCount: 0,
  ...overrides,
});

/** The app as the host sees it: threads the test changes, and events it emits once heard. */
const fakeBridge = Effect.fn("fakeBridge")(function* (threads: ReadonlyArray<AddonThread>) {
  const current = yield* SubscriptionRef.make(new Map(threads.map((item) => [item.id, item])));
  const hub = yield* PubSub.unbounded<AddonEvent>();
  const listening = yield* Deferred.make<void>();

  const service = AddonBridge.of({
    getThread: (key) => Effect.map(SubscriptionRef.get(current), (all) => all.get(key)),
    listThreads: () => Effect.map(SubscriptionRef.get(current), (all) => [...all.values()]),
    watchThread: (key) =>
      SubscriptionRef.changes(current).pipe(
        Stream.map((all) => all.get(key)),
        Stream.changes,
      ),
    events: Stream.unwrap(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(hub);
        yield* Deferred.succeed(listening, undefined);

        return Stream.fromSubscription(subscription);
      }),
    ),
    getDiff: () => Effect.succeed(""),
    sendMessage: () => Effect.void,
    launch: () => Effect.succeed({ threadId: "thread-new" }),
    listProjects: Effect.succeed([]),
    getProject: () => Effect.undefined,
  });

  return {
    service,
    setThread: (next: AddonThread) =>
      SubscriptionRef.update(current, (all) => new Map(all).set(next.id, next)),
    emit: (event: AddonEvent) =>
      Deferred.await(listening).pipe(Effect.andThen(PubSub.publish(hub, event))),
  };
});

export interface SetupOptions {
  readonly enabled?: boolean;
  readonly forcedOff?: boolean;
  readonly threads?: ReadonlyArray<AddonThread>;
  readonly files?: ReadonlyArray<keyof typeof ADDON_FIXTURES>;
  /** More add-on files, by id. */
  readonly sources?: Readonly<Record<string, string>>;
  /** Whether setup waits for every file to load (default true). */
  readonly awaitLoad?: boolean;
}

/** A host over a fresh state directory holding the given fixtures, removed when the test ends. */
export const setup = Effect.fn("setup")(function* (options: SetupOptions = {}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const configContext = yield* Layer.build(
    ServerConfig.layerTest(process.cwd(), { prefix: "t3-addon-host-" }),
  );

  const config = Context.get(configContext, ServerConfig.ServerConfig);
  const addonsDir = path.join(config.stateDir, "addons");
  const dataDir = path.join(config.stateDir, "addons-data");
  const bridge = yield* fakeBridge(options.threads ?? []);

  yield* fileSystem.makeDirectory(addonsDir, { recursive: true });

  const files = Object.entries({
    ...Object.fromEntries((options.files ?? []).map((name) => [name, ADDON_FIXTURES[name]])),
    ...options.sources,
  });

  for (const [name, source] of files) {
    yield* fileSystem.writeFileString(path.join(addonsDir, `${name}.ts`), source);
  }

  // The test settings never announce a change; these do, as the real service does.
  const settingsLayer = Layer.effect(
    ServerSettings.ServerSettingsService,
    Effect.gen(function* () {
      const base = yield* ServerSettings.ServerSettingsService;
      const changes = yield* PubSub.unbounded<ServerSettingsValue>();

      return ServerSettings.ServerSettingsService.of({
        ...base,
        updateSettings: (patch) =>
          base.updateSettings(patch).pipe(Effect.tap((next) => PubSub.publish(changes, next))),
        subscribeChanges: Effect.map(PubSub.subscribe(changes), Stream.fromSubscription),
      });
    }),
  ).pipe(
    Layer.provide(
      ServerSettings.ServerSettingsService.layerTest({ addonsEnabled: options.enabled ?? true }),
    ),
  );

  const configLayer = Layer.succeedContext(configContext);

  const context = yield* Layer.build(
    AddonHost.layer({
      forcedOff: options.forcedOff ?? false,
      addonsDir,
      addonsDataDir: dataDir,
    }).pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          settingsLayer,
          ServerSecretStore.layer.pipe(Layer.provide(configLayer)),
          Layer.succeed(AddonBridge, bridge.service),
          configLayer,
        ),
      ),
    ),
  );

  const host = Context.get(context, AddonHost.AddonHost);

  const availability =
    options.forcedOff === true
      ? "off-by-flag"
      : (options.enabled ?? true)
        ? "on"
        : "off-by-setting";

  // The host loads in the background; tests start once every fixture has.
  if (options.awaitLoad ?? true)
    yield* host.snapshot.pipe(
      Stream.filter(
        (snapshot) =>
          snapshot.availability === availability &&
          (availability !== "on" || snapshot.addons.length === files.length),
      ),
      Stream.runHead,
    );

  return {
    host,
    bridge,
    addonsDir,
    dataDir,
    settings: Context.get(context, ServerSettings.ServerSettingsService),
    write: (name: string, source: string) =>
      fileSystem.writeFileString(path.join(addonsDir, `${name}.ts`), source),
    remove: (name: string) => fileSystem.remove(path.join(addonsDir, `${name}.ts`)),
    snapshotWhere: (predicate: (snapshot: AddonSnapshot) => boolean) =>
      host.snapshot.pipe(Stream.filter(predicate), Stream.runHead, Effect.map(Option.getOrThrow)),
    projectionWhere: (
      key: string,
      predicate: (projection: AddonThreadProjection) => boolean = () => true,
    ) =>
      host
        .threadProjection(threadId(key))
        .pipe(Stream.filter(predicate), Stream.runHead, Effect.map(Option.getOrThrow)),
  };
});

export const services = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

export const entry = (snapshot: AddonSnapshot, key: string) =>
  snapshot.addons.find((addon) => addon.id === key);

export const READ = { canWrite: false };
export const WRITE = { canWrite: true };

/** `fetch` answers with this deploy status, and records the Authorization header it was sent. */
export const fakeStatusApi = (status: Schema.Json) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const sent: Array<string | null> = [];
      vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
        sent.push(new Headers(init?.headers).get("authorization"));

        return new Response(JSON.stringify(status));
      });

      return sent;
    }),
    () => Effect.sync(() => vi.unstubAllGlobals()),
  );
