import { assert, it } from "@effect/vitest";
import {
  type ManagedPolicySummary,
  ModelSelection,
  NodeId,
  type OrchestrationV2AppThread,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  type RuntimeMode,
  ThreadId,
  MessageId,
} from "@t3tools/contracts";
import type { AnyProviderDriver, ProviderInstance } from "@t3tools/provider-core/server/driver";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import type * as Types from "effect/Types";
import * as RuntimePolicy from "../orchestration-v2/RuntimePolicy.ts";
import * as ManagedProviders from "../policy/managedProviders.ts";
import { makeProviderInstanceRegistry } from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import { id, services, setup } from "./AddonHost.testkit.ts";
import type { AddonProviderDriver } from "./AddonHost.ts";
import {
  type AddonProviderTurn,
  addonProviderDriverKind,
  toProviderDriver,
  toProviderDrivers,
} from "./AddonProviders.ts";

// The authoring shape: createAdapter returns models and an async sendTurn that streams with emit.
const echoProvider = `export default T3.addon({
  id: "echo-agent",
  name: "Echo Agent",
  triggers: {
    providers: [
      {
        id: "echo",
        label: "Echo",
        runtimeEnforcement: "client-boundary",
        createAdapter: (ctx) => ({
          models: [{ id: " echo-1 ", label: "Echo 1" }, { id: "echo-2" }],
          sendTurn: async (turn, emit) => {
            emit("You said: ");
            emit(turn.text);
          },
        }),
      },
    ],
  },
});
`;

const ECHO_KIND = ProviderDriverKind.make("addon_echo-agent_echo");
const ECHO_INSTANCE = ProviderInstanceId.make("addon_echo-agent_echo");

const resolver = Layer.succeed(SecretResolver.SecretResolver, {
  label: (provider) => Effect.succeed(provider),
  read: (references) => Effect.succeed(references.map(() => undefined)),
  invalidate: () => Effect.void,
});

const addonDriver = (overrides: Partial<AddonProviderDriver> = {}): AddonProviderDriver => ({
  addonId: id("echo-agent"),
  id: "echo",
  label: "Echo",
  runtimeEnforcement: "client-boundary",
  createAdapter: () => ({ sendTurn: async () => {} }),
  ...overrides,
});

const driverOf = (provider: AddonProviderDriver): AnyProviderDriver => {
  const driver = toProviderDriver(provider);
  assert.isDefined(driver);

  return driver!;
};

const registryWith = (
  drivers: ReadonlyArray<AnyProviderDriver>,
  blockedReason?: (driver: ProviderDriverKind) => string | undefined,
) =>
  Effect.gen(function* () {
    const builtIns: ReadonlyArray<AnyProviderDriver> = [];

    const built = yield* makeProviderInstanceRegistry({
      drivers: builtIns,
      configMap: {},
      blockedReason,
    });

    yield* built.mutator.setExtraDrivers(drivers);

    return built;
  }).pipe(Effect.provide(resolver));

const runtimePolicy = (
  runtimeMode: RuntimeMode,
  maxRuntimeMode?: RuntimeMode,
): ProviderAdapter.ProviderAdapterV2RuntimePolicy => {
  const policy: Types.Mutable<ProviderAdapter.ProviderAdapterV2RuntimePolicy> = {
    runtimeMode,
    interactionMode: "default",
    cwd: "/work",
  };

  if (maxRuntimeMode !== undefined) policy.maxRuntimeMode = maxRuntimeMode;

  return policy;
};

/** Opens a session on the instance, sends one message and collects events up to its terminal. */
const sendOne = (
  instance: ProviderInstance,
  options: {
    readonly text?: string;
    readonly policy?: ProviderAdapter.ProviderAdapterV2RuntimePolicy;
    readonly whileRunning?: (
      session: ProviderAdapter.ProviderAdapterV2SessionRuntime,
      providerTurnId: ProviderAdapter.ProviderAdapterV2InterruptInput["providerTurnId"],
      providerThread: ProviderAdapter.ProviderAdapterV2InterruptInput["providerThread"],
    ) => Effect.Effect<void, ProviderAdapter.ProviderAdapterV2Error>;
  } = {},
) =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread-1");

    const modelSelection = ModelSelection.make({
      instanceId: instance.instanceId,
      model: "echo-1",
    });

    const policy = options.policy ?? runtimePolicy("full-access");

    const session = yield* instance.orchestrationAdapter.openSession({
      threadId,
      providerSessionId: ProviderSessionId.make("session-1"),
      modelSelection,
      runtimePolicy: policy,
    });

    const providerThread = yield* session.ensureThread({
      threadId,
      modelSelection,
      runtimePolicy: policy,
    });

    const runId = RunId.make("run-1");

    const collected = yield* session.events.pipe(
      Stream.takeUntil((event) => event.type === "turn.terminal"),
      Stream.tap((event) =>
        event.type === "provider_turn.updated" &&
        event.providerTurn.status === "running" &&
        options.whileRunning !== undefined
          ? options.whileRunning(session, event.providerTurn.id, providerThread).pipe(Effect.orDie)
          : Effect.void,
      ),
      Stream.runCollect,
      Effect.forkChild({ startImmediately: true }),
    );

    // SAFETY: the add-on adapter reads only the turn fields set here.
    yield* session.startTurn({
      threadId,
      runId,
      runOrdinal: 1,
      providerTurnOrdinal: 1,
      attemptId: RunAttemptId.make("attempt-1"),
      rootNodeId: NodeId.make("node-1"),
      providerThread,
      message: { messageId: MessageId.make("message-1"), text: options.text ?? "hello" },
      modelSelection,
      runtimePolicy: policy,
    } as ProviderAdapter.ProviderAdapterV2TurnInput);

    return yield* Fiber.join(collected);
  });

const replyText = (events: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>) =>
  events.flatMap((event) =>
    event.type === "message.updated" ? [[event.message.text, event.message.streaming]] : [],
  );

const terminalOf = (events: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>) => {
  const last = events.at(-1);

  if (last?.type !== "turn.terminal") throw new Error("The turn did not end.");

  return last;
};

// The host watches its folder in real time.
it.live("a fixture add-on's provider registers, appears as a provider and answers a turn", () =>
  Effect.gen(function* () {
    const { host, write } = yield* setup();
    yield* write("echo-agent", echoProvider);

    const providers = yield* host.providers.pipe(
      Stream.filter((list) => list.length > 0),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    );

    const { registry } = yield* registryWith(yield* toProviderDrivers(providers));
    const instance = yield* registry.getInstance(ECHO_INSTANCE);
    assert.isDefined(instance);
    const snapshot = yield* instance!.snapshot.getSnapshot;

    assert.deepEqual(
      {
        driver: snapshot.driver,
        displayName: snapshot.displayName,
        status: snapshot.status,
        models: snapshot.models.map((model) => [model.slug, model.name, model.isDefault]),
        enforcement: (yield* instance!.orchestrationAdapter.getCapabilities()).runtimePolicy
          .enforcement,
      },
      {
        driver: ECHO_KIND,
        displayName: "Echo",
        status: "ready",
        models: [
          ["echo-1", "Echo 1", true],
          ["echo-2", "echo-2", false],
        ],
        enforcement: "client-boundary",
      },
    );

    const events = yield* sendOne(instance!, { text: "hi" });
    assert.strictEqual(events[0]?.type, "provider_turn.updated");
    assert.deepEqual(replyText(events).at(-1), ["You said: hi", false]);
    assert.strictEqual(terminalOf(events).status, "completed");
  }).pipe(Effect.provide(services), Effect.scoped),
);

it.effect("a policy that allows only other drivers lists the add-on provider as unavailable", () =>
  Effect.gen(function* () {
    let created = 0;

    const policy: ManagedPolicySummary = {
      organization: "Example Corp",
      lockedSettings: [],
      limits: { providers: { allowedDrivers: [ProviderDriverKind.make("codex")] } },
    };

    const { registry } = yield* registryWith(
      [driverOf(addonDriver({ createAdapter: () => (created++, { sendTurn: async () => {} }) }))],
      (driver) => ManagedProviders.disallowedDriverReason(policy, driver),
    );

    assert.isUndefined(yield* registry.getInstance(ECHO_INSTANCE));
    const [unavailable] = yield* registry.listUnavailable;
    assert.strictEqual(unavailable?.instanceId, ECHO_INSTANCE);
    assert.match(unavailable?.unavailableReason ?? "", /Example Corp/);
    assert.strictEqual(created, 0);
  }),
);

it.effect(
  "a runtime ceiling refuses an add-on thread above it and reaches the add-on below it",
  () =>
    Effect.gen(function* () {
      const seen: Array<unknown> = [];

      const { registry } = yield* registryWith([
        driverOf(
          addonDriver({
            createAdapter: () => ({
              sendTurn: async (turn: { runtimeMode: string; maxRuntimeMode?: string }) => {
                seen.push([turn.runtimeMode, turn.maxRuntimeMode]);
              },
            }),
          }),
        ),
      ]);

      const instance = (yield* registry.getInstance(ECHO_INSTANCE))!;

      const policy = yield* RuntimePolicy.RuntimePolicyV2.pipe(
        Effect.provide(
          RuntimePolicy.layerEnforcingCeiling.pipe(
            Layer.provide(
              Layer.succeed(RuntimePolicy.RuntimePolicyV2, {
                resolve: () =>
                  Effect.succeed(runtimePolicy("approval-required", "approval-required")),
              }),
            ),
            Layer.provide(
              ServerSettings.layerTest(
                {},
                {
                  organization: "Example Corp",
                  lockedSettings: [],
                  limits: { maxRuntimeMode: "approval-required" },
                },
              ),
            ),
          ),
        ),
      );

      // SAFETY: the ceiling reads only the thread's id and mode.
      const thread = (runtimeMode: RuntimeMode) =>
        ({
          id: ThreadId.make("thread-1"),
          providerInstanceId: ECHO_INSTANCE,
          runtimeMode,
        }) as OrchestrationV2AppThread;

      const modelSelection = ModelSelection.make({ instanceId: ECHO_INSTANCE, model: "default" });

      const refused = yield* policy
        .resolve({ thread: thread("full-access"), modelSelection })
        .pipe(Effect.flip);

      assert.strictEqual(refused._tag, "RuntimePolicyAboveCeilingError");

      const allowed = yield* policy.resolve({
        thread: thread("approval-required"),
        modelSelection,
      });

      yield* sendOne(instance, { policy: allowed });
      assert.deepEqual(seen, [["approval-required", "approval-required"]]);
    }),
);

it.effect("a sendTurn that throws fails the turn with its message", () =>
  Effect.gen(function* () {
    const { registry } = yield* registryWith([
      driverOf(
        addonDriver({
          createAdapter: () => ({
            sendTurn: async (_turn: AddonProviderTurn, emit: (text: string) => void) => {
              emit("partial");
              throw new Error("Backend is down");
            },
          }),
        }),
      ),
    ]);

    const events = yield* sendOne((yield* registry.getInstance(ECHO_INSTANCE))!);
    const terminal = terminalOf(events);
    assert.strictEqual(terminal.status, "failed");
    assert.strictEqual(terminal.failure?.message, "Backend is down");
    assert.deepEqual(replyText(events).at(-1), ["partial", false]);
  }),
);

it.effect("Stop aborts the add-on's signal and ends the turn interrupted", () =>
  Effect.gen(function* () {
    let aborted = false;

    const { registry } = yield* registryWith([
      driverOf(
        addonDriver({
          createAdapter: () => ({
            sendTurn: (turn: { signal: AbortSignal }) =>
              new Promise<void>((resolve) =>
                turn.signal.addEventListener("abort", () => {
                  aborted = true;
                  resolve();
                }),
              ),
          }),
        }),
      ),
    ]);

    const events = yield* sendOne((yield* registry.getInstance(ECHO_INSTANCE))!, {
      whileRunning: (session, providerTurnId, providerThread) =>
        session.interruptTurn({ providerTurnId, providerThread }),
    });

    assert.strictEqual(terminalOf(events).status, "interrupted");
    assert.isTrue(aborted);
  }),
);

const unusableAdapters: ReadonlyArray<
  readonly [string, AddonProviderDriver["createAdapter"], RegExp]
> = [
  ["returns nothing", () => undefined, /unusable adapter: Expected object/],
  [
    "throws",
    (): never => {
      throw new Error("no key set");
    },
    /createAdapter threw: no key set/,
  ],
  [
    "lists no models",
    () => ({ models: [], sendTurn: async () => {} }),
    /unusable adapter: Missing key at \["models"\]\[0\]/,
  ],
  [
    "lists a blank model id",
    () => ({ models: [{ id: "  " }], sendTurn: async () => {} }),
    /unusable adapter: Expected a non-blank string at \["models"\]\[0\]\["id"\]/,
  ],
  [
    "lists a model twice",
    () => ({ models: [{ id: "a" }, { id: " a " }], sendTurn: async () => {} }),
    /listed twice/,
  ],
];

it.effect.each(unusableAdapters)(
  "an adapter that %s leaves the provider unavailable with the reason",
  ([, createAdapter, reason]) =>
    Effect.gen(function* () {
      const { registry } = yield* registryWith([driverOf(addonDriver({ createAdapter }))]);

      assert.isUndefined(yield* registry.getInstance(ECHO_INSTANCE));
      const [unavailable] = yield* registry.listUnavailable;
      assert.match(unavailable?.unavailableReason ?? "", reason);
    }),
);

it.effect("a reloaded add-on rebuilds its provider, and a removed one takes it away", () =>
  Effect.gen(function* () {
    let created = 0;

    const provider = () =>
      driverOf(addonDriver({ createAdapter: () => (created++, { sendTurn: async () => {} }) }));

    const first = provider();
    const { registry, mutator } = yield* registryWith([first]);
    assert.strictEqual(created, 1);

    yield* mutator.setExtraDrivers([first]);
    assert.strictEqual(created, 1);

    yield* mutator.setExtraDrivers([provider()]);
    assert.strictEqual(created, 2);
    assert.isDefined(yield* registry.getInstance(ECHO_INSTANCE));

    yield* mutator.setExtraDrivers([]);
    assert.isUndefined(yield* registry.getInstance(ECHO_INSTANCE));
    assert.deepEqual(yield* registry.listUnavailable, []);
  }),
);

it.effect("a provider whose kind would be too long or is taken is left out", () =>
  Effect.gen(function* () {
    const long = addonDriver({ addonId: id("a".repeat(40)), id: "b".repeat(40) });
    assert.isUndefined(toProviderDriver(long));
    assert.deepEqual(yield* toProviderDrivers([long]), []);
    assert.strictEqual(addonProviderDriverKind("echo-agent", "echo"), ECHO_KIND);

    const twice = driverOf(addonDriver());
    const { registry } = yield* registryWith([twice, driverOf(addonDriver({ label: "Other" }))]);
    const instances = yield* registry.listInstances;
    assert.deepEqual(
      instances.map((instance) => instance.instanceId),
      [ECHO_INSTANCE],
    );
  }),
);
