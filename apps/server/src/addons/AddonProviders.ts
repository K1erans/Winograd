// Add-on provider drivers: an add-on's plain async `sendTurn` served as a provider instance.
import {
  ProviderDriverKind,
  TrimmedNonEmptyString,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type ProviderInstanceId,
  type RuntimeMode,
  TextGenerationError,
} from "@t3tools/contracts";
import {
  defaultProviderContinuationIdentity,
  type AnyProviderDriver,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { turnScopedSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import { buildServerProvider } from "@t3tools/provider-core/server/snapshotProbe";
import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type * as Types from "effect/Types";
import { ProviderInstanceRegistryMutator } from "../provider/ProviderInstanceRegistryMutator.ts";
import { AddonHost, type AddonProviderDriver } from "./AddonHost.ts";

/** What `sendTurn` is given. `signal` aborts when the user stops the turn. */
export interface AddonProviderTurn {
  readonly threadId: string;
  readonly text: string;
  readonly model: string;
  readonly runtimeMode: RuntimeMode;
  readonly maxRuntimeMode?: RuntimeMode;
  readonly cwd: string | null;
  readonly signal: AbortSignal;
}

type SendTurn = (turn: AddonProviderTurn, emit: (text: string) => void) => PromiseLike<void> | void;

// What `createAdapter` returns; `models` defaults to one model named after the provider.
const AuthoredAdapter = Schema.Struct({
  sendTurn: Schema.declare((value): value is SendTurn => Predicate.isFunction(value)),
  models: Schema.optionalKey(
    Schema.NonEmptyArray(
      Schema.Struct({
        id: TrimmedNonEmptyString,
        label: Schema.optionalKey(TrimmedNonEmptyString),
      }),
    ),
  ),
});

type AuthoredAdapter = typeof AuthoredAdapter.Type;

interface AddonProviderAdapter {
  readonly models: ReadonlyArray<{ readonly id: string; readonly label: string }>;
  readonly sendTurn: SendTurn;
}

const decodeAdapter = Schema.decodeUnknownResult(AuthoredAdapter);

const MAX_DRIVER_KIND_LENGTH = 64;

/** An add-on id has no `_`, so the kind reads back unambiguously. */
export const addonProviderDriverKind = (addonId: string, providerId: string) =>
  `addon_${addonId}_${providerId}`;

/** The adapter, or why its model list cannot be served. */
const toAdapter = (authored: AuthoredAdapter, label: string): AddonProviderAdapter | string => {
  const models = (authored.models ?? [{ id: "default", label }]).map((model) => ({
    id: model.id,
    label: model.label ?? model.id,
  }));

  const repeated = models.find((model, index) =>
    models.slice(0, index).some((earlier) => earlier.id === model.id),
  );

  if (repeated !== undefined) return `Model id "${repeated.id}" is listed twice.`;

  return { models, sendTurn: authored.sendTurn };
};

class AddonProviderTurnError extends Schema.TaggedError<AddonProviderTurnError>()(
  "AddonProviderTurnError",
  { cause: Schema.Defect() },
) {}

const errorText = (cause: unknown) =>
  cause instanceof Error ? cause.message : Predicate.isString(cause) ? cause : undefined;

const capabilities = (
  enforcement: AddonProviderDriver["runtimeEnforcement"],
): OrchestrationV2ProviderCapabilities => ({
  sessions: {
    supportsMultipleProviderThreadsPerSession: false,
    supportsModelSwitchInSession: true,
    supportsProviderSwitchingViaHandoff: false,
    supportsRuntimeModeSwitchInSession: true,
    pendingRequestsSurviveRestart: false,
  },
  threads: {
    canCreateEmptyThread: true,
    canReadThreadSnapshot: false,
    canRollbackThread: false,
    canForkThread: false,
    canForkFromTurn: false,
    canForkFromSubagentThread: false,
    exposesNativeThreadId: false,
  },
  turns: {
    exposesNativeTurnId: false,
    emitsTurnStarted: true,
    emitsTurnCompleted: true,
    supportsInterrupt: true,
    supportsNativeResume: false,
    supportsActiveSteering: false,
    supportsSteeringByInterruptRestart: false,
    supportsQueuedMessages: true,
    terminalStatusQuality: "strong",
  },
  streaming: {
    streamsAssistantText: true,
    streamsReasoning: false,
    streamsToolOutput: false,
    streamsPlanText: false,
    emitsMessageCompleted: true,
  },
  tools: {
    exposesToolItemIds: false,
    emitsToolStarted: false,
    emitsToolCompleted: false,
    emitsToolOutput: false,
    supportsMcpTools: false,
    supportsDynamicToolCallbacks: false,
  },
  approvals: {
    supportsCommandApproval: false,
    supportsFileReadApproval: false,
    supportsFileChangeApproval: false,
    supportsApplyPatchApproval: false,
    approvalsHaveNativeRequestIds: false,
    approvalCallbacksAreLiveOnly: true,
    approvalsCanOriginateFromSubagents: false,
  },
  planning: {
    emitsPlanUpdated: false,
    emitsTodoList: false,
    emitsProposedPlan: false,
    supportsStructuredQuestions: false,
    planDeltasHaveItemIds: false,
  },
  subagents: {
    supportsSubagents: false,
    exposesSubagentThreadIds: false,
    emitsSubagentLifecycle: false,
    canWaitForSubagents: false,
    canCloseSubagents: false,
    canForkSubagentThread: false,
  },
  context: {
    acceptsSystemContext: false,
    acceptsDeveloperContext: false,
    acceptsSyntheticUserContext: false,
    canGenerateSummaries: false,
    canConsumeHandoffSummaries: false,
    supportsDeltaHandoff: false,
    supportsFullThreadHandoff: false,
    maxRecommendedHandoffChars: null,
  },
  checkpointing: {
    appCanCheckpointFilesystem: true,
    supportsNestedCheckpointScopes: false,
    providerCanRollbackConversation: false,
    providerRollbackReturnsSnapshot: false,
    providerCanReadConversationSnapshot: false,
  },
  identity: {
    nativeThreadIds: "weak",
    nativeTurnIds: "weak",
    nativeItemIds: "weak",
    nativeRequestIds: "weak",
  },
  runtimePolicy: { enforcement },
});

const unsupportedTextGeneration = (label: string): ProviderTextGeneration => {
  const unsupported = (operation: string) =>
    Effect.fail(
      new TextGenerationError({ operation, detail: `${label} does not generate app text.` }),
    );

  return {
    generateCommitMessage: () => unsupported("generateCommitMessage"),
    generatePrContent: () => unsupported("generatePrContent"),
    generateBranchName: () => unsupported("generateBranchName"),
    generateThreadTitle: () => unsupported("generateThreadTitle"),
    generateThreadTopics: () => unsupported("generateThreadTopics"),
    generateReviewGuide: () => unsupported("generateReviewGuide"),
    generateTranscriptionPostProcessing: () => unsupported("generateTranscriptionPostProcessing"),
  };
};

const makeOrchestrationAdapter = (input: {
  readonly driver: ProviderDriverKind;
  readonly instanceId: ProviderInstanceId;
  readonly adapter: AddonProviderAdapter;
  readonly capabilities: OrchestrationV2ProviderCapabilities;
}): ProviderAdapter.ProviderAdapterV2["Service"] => {
  const { driver, instanceId, adapter } = input;
  const stopped = new ProviderAdapter.ProviderAdapterSessionStoppedError({ driver });

  return {
    instanceId,
    driver,
    getCapabilities: () => Effect.succeed(input.capabilities),
    planSelectionTransition: () => Effect.succeed(turnScopedSelectionTransition()),
    openSession: Effect.fn("AddonProviders.openSession")(function* (session) {
      const scope = yield* Effect.scope;
      const opened = yield* DateTime.now;
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      // Interrupting a call aborts the signal its sendTurn was given.
      const running = new Map<string, Fiber.Fiber<void, AddonProviderTurnError>>();

      const offer = (event: ProviderAdapter.ProviderAdapterV2Event) =>
        Queue.offerUnsafe(events, event);

      const runTurn = Effect.fn("AddonProviders.runTurn")(function* (
        turn: ProviderAdapter.ProviderAdapterV2TurnInput,
      ) {
        const startedAt = yield* DateTime.now;

        const providerTurnId = IdAllocator.derive.providerTurn({
          driver,
          nativeTurnId: turn.attemptId,
        });

        const nativeItemId = `${turn.attemptId}:reply`;
        const messageId = IdAllocator.derive.messageFromProviderItem({ driver, nativeItemId });
        const turnItemId = IdAllocator.derive.turnItemFromProviderItem({ driver, nativeItemId });

        const providerTurn: OrchestrationV2ProviderTurn = {
          id: providerTurnId,
          providerThreadId: turn.providerThread.id,
          nodeId: turn.rootNodeId,
          runAttemptId: turn.attemptId,
          nativeTurnRef: null,
          ordinal: turn.providerTurnOrdinal,
          status: "running",
          startedAt,
          completedAt: null,
        };

        let text = "";
        let open = true;
        // sendTurn starts before the turn is announced; text from then waits for it.
        let announced = false;

        const reply = (streaming: boolean) => {
          const at = DateTime.nowUnsafe();

          offer({
            type: "message.updated",
            driver,
            message: {
              createdBy: "agent",
              creationSource: "provider",
              id: messageId,
              threadId: turn.threadId,
              runId: turn.runId,
              nodeId: turn.rootNodeId,
              role: "assistant",
              text,
              attachments: [],
              streaming,
              createdAt: startedAt,
              updatedAt: at,
            },
          });
          offer({
            type: "turn_item.updated",
            driver,
            turnItem: {
              id: turnItemId,
              threadId: turn.threadId,
              runId: turn.runId,
              nodeId: turn.rootNodeId,
              providerThreadId: turn.providerThread.id,
              providerTurnId,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              status: streaming ? "running" : "completed",
              title: null,
              startedAt,
              completedAt: streaming ? null : at,
              updatedAt: at,
              type: "assistant_message",
              messageId,
              text,
              streaming,
            },
          });
        };

        const emit = (chunk: string) => {
          // Plain JavaScript authors can pass anything; it lands as text.
          if (!open || chunk === "") return;
          text += String(chunk);

          if (announced) reply(true);
        };

        const call = yield* Effect.tryPromise({
          try: async (signal) => {
            const given: Types.Mutable<AddonProviderTurn> = {
              threadId: turn.threadId,
              text: turn.message.text,
              model: turn.modelSelection.model,
              runtimeMode: turn.runtimePolicy.runtimeMode,
              cwd: turn.runtimePolicy.cwd,
              signal,
            };

            if (turn.runtimePolicy.maxRuntimeMode !== undefined) {
              given.maxRuntimeMode = turn.runtimePolicy.maxRuntimeMode;
            }

            await adapter.sendTurn(given, emit);
          },
          catch: (cause) => new AddonProviderTurnError({ cause }),
        }).pipe(Effect.forkChild({ startImmediately: true }));

        // Announced once Stop can reach the call.
        running.set(providerTurnId, call);
        offer({ type: "provider_turn.updated", driver, providerTurn });
        announced = true;

        if (text.length > 0) reply(true);
        const outcome = yield* Fiber.await(call);
        open = false;
        running.delete(providerTurnId);
        const completedAt = yield* DateTime.now;

        const status = Exit.hasInterrupts(outcome)
          ? "interrupted"
          : Exit.isSuccess(outcome)
            ? "completed"
            : "failed";

        if (text.length > 0) reply(false);
        offer({
          type: "provider_turn.updated",
          driver,
          providerTurn: { ...providerTurn, status, completedAt },
        });

        const terminal = {
          driver,
          providerThreadId: turn.providerThread.id,
          providerTurnId,
          runOrdinal: turn.runOrdinal,
          threadDisposition: "reusable",
        } as const;

        if (status === "failed") {
          const cause = Exit.findErrorOption(outcome).pipe(
            Option.map((error) => error.cause),
            Option.getOrUndefined,
          );

          yield* Effect.logWarning("Add-on provider turn failed", { driver, cause });
          offer({
            ...terminal,
            type: "turn.terminal",
            status,
            failureItemOrdinal: 2,
            failure: makeProviderFailure({
              class: "provider_error",
              message: errorText(cause),
            }),
          });
        } else {
          offer({ ...terminal, type: "turn.terminal", status, failure: null });
        }
      });

      const providerThreadFor = (threadId: OrchestrationV2ProviderThread["appThreadId"]) =>
        Effect.map(DateTime.now, (now): OrchestrationV2ProviderThread => ({
          id: IdAllocator.derive.providerThread({
            driver,
            providerInstanceId: instanceId,
            nativeThreadId: `${session.providerSessionId}:${threadId}`,
          }),
          driver,
          providerInstanceId: instanceId,
          providerSessionId: session.providerSessionId,
          appThreadId: threadId,
          ownerNodeId: null,
          nativeThreadRef: null,
          nativeConversationHeadRef: null,
          status: "idle",
          firstRunOrdinal: null,
          lastRunOrdinal: null,
          handoffIds: [],
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
        }));

      return {
        instanceId,
        driver,
        providerSessionId: session.providerSessionId,
        providerSession: {
          id: session.providerSessionId,
          driver,
          providerInstanceId: instanceId,
          status: "ready",
          cwd: session.runtimePolicy.cwd ?? "/",
          model: session.modelSelection.model,
          capabilities: input.capabilities,
          createdAt: opened,
          updatedAt: opened,
          lastError: null,
        },
        canResumeAfterRestart: false,
        events: Stream.fromQueue(events),
        ensureThread: ({ threadId }) => providerThreadFor(threadId),
        resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
        startTurn: (turn) => runTurn(turn).pipe(Effect.forkIn(scope), Effect.asVoid),
        steerTurn: ({ providerThread }) =>
          Effect.fail(
            new ProviderAdapter.ProviderAdapterSteerRunUnsupportedError({
              driver,
              providerThreadId: providerThread.id,
            }),
          ),
        interruptTurn: ({ providerTurnId }) => {
          const call = running.get(providerTurnId);

          return call === undefined ? Effect.void : Fiber.interrupt(call);
        },
        respondToRuntimeRequest: () => Effect.fail(stopped),
        readThreadSnapshot: ({ providerThread }) =>
          Effect.fail(
            new ProviderAdapter.ProviderAdapterReadThreadSnapshotError({
              driver,
              providerThreadId: providerThread.id,
            }),
          ),
        rollbackThread: ({ providerThread }) =>
          Effect.fail(
            new ProviderAdapter.ProviderAdapterRollbackThreadError({
              driver,
              providerThreadId: providerThread.id,
            }),
          ),
        forkThread: ({ sourceProviderThread }) =>
          Effect.fail(
            new ProviderAdapter.ProviderAdapterForkThreadError({
              driver,
              providerThreadId: sourceProviderThread.id,
            }),
          ),
      } satisfies ProviderAdapter.ProviderAdapterV2SessionRuntime;
    }),
  };
};

const AddonProviderConfig = Schema.Struct({ enabled: Schema.optionalKey(Schema.Boolean) });

/** The registry driver for one add-on provider, or undefined when its kind is too long. */
export const toProviderDriver = (provider: AddonProviderDriver): AnyProviderDriver | undefined => {
  const rawKind = addonProviderDriverKind(provider.addonId, provider.id);

  if (rawKind.length > MAX_DRIVER_KIND_LENGTH) return undefined;
  const driverKind = ProviderDriverKind.make(rawKind);

  return {
    driverKind,
    metadata: {
      displayName: provider.label,
      supportsMultipleInstances: false,
      hasDefaultInstance: true,
    },
    configSchema: AddonProviderConfig,
    defaultConfig: () => ({}),
    create: Effect.fn("AddonProviders.create")(function* ({
      instanceId,
      displayName,
      accentColor,
      enabled,
    }) {
      const fail = (detail: string, cause?: unknown) =>
        new ProviderDriverError({ driver: driverKind, instanceId, detail, cause });

      const created = yield* Effect.try({
        try: () => provider.createAdapter(),
        catch: (cause) =>
          fail(`createAdapter threw: ${errorText(cause) ?? "unknown error"}`, cause),
      });

      const decoded = decodeAdapter(created);

      if (Result.isFailure(decoded)) {
        return yield* fail(
          `createAdapter returned an unusable adapter: ${decoded.failure.message.replace(/\s+/g, " ")}`,
        );
      }

      const adapter = toAdapter(decoded.success, provider.label);

      if (Predicate.isString(adapter)) return yield* fail(adapter);

      const continuationIdentity = defaultProviderContinuationIdentity({
        driverKind,
        instanceId,
      });

      const checkedAt = DateTime.formatIso(yield* DateTime.now);

      const snapshotValue = withInstanceIdentity({
        instanceId,
        driverKind,
        displayName,
        accentColor,
        continuationGroupKey: continuationIdentity.continuationKey,
      })(
        buildServerProvider({
          presentation: { displayName: provider.label },
          enabled,
          checkedAt,
          models: adapter.models.map((model, index) => ({
            slug: model.id,
            name: model.label,
            isCustom: false,
            isDefault: index === 0,
            supportsTextGeneration: false,
            capabilities: null,
          })),
          probe: {
            installed: true,
            version: null,
            status: "ready",
            auth: { status: "unknown" },
          },
        }),
      );

      const maintenance = makeManualOnlyProviderMaintenanceCapabilities({
        provider: driverKind,
        packageName: null,
      });

      const providerCapabilities = capabilities(provider.runtimeEnforcement);

      return {
        instanceId,
        driverKind,
        continuationIdentity,
        displayName,
        accentColor,
        enabled,
        snapshot: {
          resolveMaintenance: () => Effect.succeed(maintenance),
          getSnapshot: Effect.succeed(snapshotValue),
          refresh: Effect.succeed(snapshotValue),
          streamChanges: Stream.empty,
          applyUsageLimits: () => Effect.void,
        },
        orchestrationAdapter: makeOrchestrationAdapter({
          driver: driverKind,
          instanceId,
          adapter,
          capabilities: providerCapabilities,
        }),
        textGeneration: unsupportedTextGeneration(provider.label),
      } satisfies ProviderInstance;
    }),
  };
};

export const toProviderDrivers = Effect.fn("AddonProviders.toProviderDrivers")(function* (
  providers: ReadonlyArray<AddonProviderDriver>,
) {
  const drivers: Array<AnyProviderDriver> = [];

  for (const provider of providers) {
    const driver = toProviderDriver(provider);

    if (driver === undefined) {
      yield* Effect.logWarning("Add-on provider left out: its id is too long", {
        addonId: provider.addonId,
        providerId: provider.id,
      });
      continue;
    }

    drivers.push(driver);
  }

  return drivers;
});

/** Keeps the provider registry's add-on drivers in step with the add-ons that are running. */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const host = yield* AddonHost;
    const mutator = yield* ProviderInstanceRegistryMutator;

    yield* host.providers.pipe(
      Stream.mapEffect(toProviderDrivers),
      Stream.runForEach(mutator.setExtraDrivers),
      Effect.forkScoped,
    );
  }),
);
