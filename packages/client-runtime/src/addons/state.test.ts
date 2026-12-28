import {
  AddonId,
  EnvironmentId,
  ThreadId,
  type AddonDesktopRequest,
  type AddonSnapshot,
  type AddonStreamEvent,
  type AddonThreadProjection,
  type ServerConfig,
  WS_METHODS,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { Atom, AtomRegistry } from "effect/reactivity";

import { AVAILABLE_CONNECTION_STATE, PrimaryConnectionTarget } from "../connection/model.ts";
import type { PreparedConnection } from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type { RpcSession } from "../rpc/session.ts";
import { ADDONS_OFF_SNAPSHOT, createAddonEnvironmentAtoms } from "./state.ts";

type Fixture<T> = T extends object ? { readonly [K in keyof T]?: Fixture<T[K]> } : T;

function fixture<T>(value: Fixture<T>): T {
  // SAFETY: fixtures set only the fields the code under test reads; the rest stay unread.
  return value as T;
}

type FakeRpcMethods = {
  readonly [Method in keyof WsRpcProtocolClient]?: (...args: never) => object;
};

// SAFETY: each test stubs only the add-on methods the atoms under test call.
const fakeRpcClient = (methods: FakeRpcMethods) => methods as WsRpcProtocolClient;

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-1"),
  label: "Test environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});

const environmentId = TARGET.environmentId;
const threadId = ThreadId.make("thread-1");
const addonId = AddonId.make("turns");

const configWith = (addonsEnabled: boolean) =>
  fixture<ServerConfig>({ settings: { addonsEnabled } });

const snapshotWith = (status: "active" | "disabled"): AddonSnapshot => ({
  ...ADDONS_OFF_SNAPSHOT,
  availability: "on",
  addons: [
    {
      id: addonId,
      name: "Turns",
      file: "turns.ts",
      state: { status },
      enabled: status === "active",
      contributes: {
        settings: 0,
        ops: 0,
        mcpTools: 0,
        rows: 1,
        views: 0,
        commands: 0,
        desktopMenu: 0,
        schedules: 0,
        hooks: [],
        providers: 0,
        css: false,
      },
      settingsPage: null,
    },
  ],
});

const projection: AddonThreadProjection = { threadId, rows: [], available: [], notices: [] };

const notify: AddonDesktopRequest = { kind: "notify", addonId, title: "Deployed" };

const harness = Effect.fn("test.addonsHarness")(function* (input: {
  readonly addonsEnabled: boolean;
  readonly events: ReadonlyArray<AddonStreamEvent>;
}) {
  const subscribeInputs = yield* Ref.make<ReadonlyArray<unknown>>([]);
  const threadOpens = yield* Ref.make(0);
  const threadClosed = yield* Deferred.make<void>();

  const client = fakeRpcClient({
    [WS_METHODS.addonsSubscribe]: (payload: { readonly desktop?: boolean }) =>
      Stream.fromEffect(Ref.update(subscribeInputs, (inputs) => [...inputs, payload])).pipe(
        Stream.drain,
        Stream.concat(Stream.fromIterable(input.events)),
        Stream.concat(Stream.never),
      ),
    [WS_METHODS.addonsSubscribeThread]: () =>
      Stream.fromEffect(Ref.update(threadOpens, (count) => count + 1)).pipe(
        Stream.as(projection),
        Stream.concat(Stream.never),
        Stream.ensuring(Deferred.succeed(threadClosed, undefined)),
      ),
  });

  const session = fixture<RpcSession>({
    client,
    ready: Effect.void,
    probe: Effect.void,
    closed: Effect.never,
  });

  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: TARGET,
    state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
    session: yield* SubscriptionRef.make(Option.some(session)),
    prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  });

  const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (_id, effect) =>
    Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);

  const runStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["runStream"] = (
    _id,
    stream,
  ) => Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);

  const runtime = Atom.runtime(
    Layer.succeed(
      EnvironmentRegistry.EnvironmentRegistry,
      EnvironmentRegistry.EnvironmentRegistry.of(
        fixture<EnvironmentRegistry.EnvironmentRegistry["Service"]>({
          run,
          runStream,
          followStream: runStream,
          stateChanges: () => Stream.never,
        }),
      ),
    ),
  );

  const desktopRequests: Array<readonly [EnvironmentId, AddonDesktopRequest]> = [];
  const config = Atom.make(configWith(input.addonsEnabled));

  const atoms = createAddonEnvironmentAtoms(runtime, {
    configValueAtom: () => config,
    desktop: true,
    onDesktopRequest: (id, request) => desktopRequests.push([id, request]),
  });

  const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (value) =>
    Effect.sync(() => value.dispose()),
  );

  const firstValue = <A>(atom: Atom.Atom<A | null>) =>
    AtomRegistry.toStream(registry, atom).pipe(
      Stream.filter((value): value is A => value !== null),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    );

  return {
    atoms,
    registry,
    firstValue,
    desktopRequests,
    subscribeInputs,
    threadOpens,
    threadClosed,
  };
});

describe("add-on environment atoms", () => {
  it.effect("opens no subscription while the server's add-ons switch is off", () =>
    Effect.gen(function* () {
      const test = yield* harness({ addonsEnabled: false, events: [] });
      test.registry.mount(test.atoms.snapshotAtom(environmentId));
      test.registry.mount(test.atoms.threadProjectionAtom(environmentId, threadId));

      expect(test.registry.get(test.atoms.snapshotAtom(environmentId))).toEqual(
        ADDONS_OFF_SNAPSHOT,
      );
      expect(test.registry.get(test.atoms.threadProjectionAtom(environmentId, threadId))).toBe(
        null,
      );
      expect(yield* Ref.get(test.subscribeInputs)).toEqual([]);
      expect(yield* Ref.get(test.threadOpens)).toBe(0);
    }),
  );

  it.effect("keeps the latest snapshot and hands desktop requests on as they come", () =>
    Effect.gen(function* () {
      const live = snapshotWith("active");

      const test = yield* harness({
        addonsEnabled: true,
        events: [
          { type: "snapshot", snapshot: snapshotWith("disabled") },
          { type: "desktop", request: notify },
          { type: "snapshot", snapshot: live },
        ],
      });

      test.registry.mount(test.atoms.snapshotAtom(environmentId));

      const latest = yield* AtomRegistry.toStream(
        test.registry,
        test.atoms.snapshotAtom(environmentId),
      ).pipe(
        Stream.filter((snapshot) => snapshot === live),
        Stream.runHead,
      );

      expect(Option.isSome(latest)).toBe(true);
      expect(test.desktopRequests).toEqual([[environmentId, notify]]);
      expect(yield* Ref.get(test.subscribeInputs)).toEqual([{ desktop: true }]);
    }),
  );

  it.effect("opens no thread subscription when no add-on is running", () =>
    Effect.gen(function* () {
      const disabled = snapshotWith("disabled");

      const test = yield* harness({
        addonsEnabled: true,
        events: [{ type: "snapshot", snapshot: disabled }],
      });

      test.registry.mount(test.atoms.threadProjectionAtom(environmentId, threadId));
      yield* test.firstValue(test.atoms.snapshotAtom(environmentId));

      expect(test.registry.get(test.atoms.threadProjectionAtom(environmentId, threadId))).toBe(
        null,
      );
      expect(yield* Ref.get(test.threadOpens)).toBe(0);
    }),
  );

  it.effect("holds a thread's subscription only while something shows it", () =>
    Effect.gen(function* () {
      const test = yield* harness({
        addonsEnabled: true,
        events: [{ type: "snapshot", snapshot: snapshotWith("active") }],
      });

      const atom = test.atoms.threadProjectionAtom(environmentId, threadId);
      const release = test.registry.mount(atom);

      expect(yield* test.firstValue(atom)).toEqual(projection);
      expect(yield* Ref.get(test.threadOpens)).toBe(1);

      release();
      yield* Deferred.await(test.threadClosed);
    }),
  );
});
