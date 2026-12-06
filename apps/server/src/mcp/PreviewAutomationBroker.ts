import {
  PREVIEW_AUTOMATION_V1_OPERATIONS,
  PreviewAutomationClientDisconnectedError,
  PreviewAutomationControlInterruptedError,
  PreviewAutomationControlReason,
  PreviewAutomationExecutionError,
  SERVER_BROWSER_AUTOMATION_CLIENT_ID,
  PreviewAutomationInvalidSelectorError,
  PreviewAutomationMalformedResponseError,
  PreviewAutomationNoAvailableHostError,
  PreviewAutomationRemoteUnavailableError,
  PreviewAutomationRecordingTransferError,
  PreviewAutomationRecordingDesktopUpdateRequiredError,
  PreviewAutomationRecordingTooLargeError,
  PreviewAutomationRecordingDeadlineExpiredError,
  PreviewAutomationRequestQueueClosedError,
  PreviewAutomationResultTooLargeError,
  PreviewAutomationTabNotFoundError,
  PreviewAutomationTargetNotEditableError,
  PreviewAutomationTimeoutError,
  PreviewAutomationTimeoutDetail,
  PreviewAutomationUnsupportedClientError,
  PreviewTabId,
  type PreviewAutomationError,
  type PreviewAutomationOperation,
  type PreviewAutomationHost,
  type PreviewAutomationHostFocus,
  type PreviewAutomationResponse,
  type PreviewAutomationStreamEvent,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Cause from "effect/Cause";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type * as Types from "effect/Types";
import * as SynchronizedRef from "effect/SynchronizedRef";

import * as McpInvocationContext from "./McpInvocationContext.ts";
import { Predicate } from "effect";

const HOST_RESPONSE_GRACE_MS = 1_000;

export interface PreviewAutomationInvokeInput {
  readonly scope: McpInvocationContext.McpThreadInvocationScope;
  readonly operation: PreviewAutomationOperation;
  readonly input: unknown;
  readonly tabId?: PreviewTabId;
  readonly timeoutMs?: number;
  /** Background metadata reads must not change the agent's current tab. */
  readonly updateCurrentTab?: boolean;
  readonly onTargetTab?: (tabId: PreviewTabId | undefined) => void;
}

export interface PreviewAutomationConnectOptions {
  readonly preferred?: boolean;
}

export class PreviewAutomationBroker extends Context.Service<
  PreviewAutomationBroker,
  {
    readonly connect: (
      host: PreviewAutomationHost,
      options?: PreviewAutomationConnectOptions,
    ) => Effect.Effect<Stream.Stream<PreviewAutomationStreamEvent>>;
    readonly focusHost: (host: PreviewAutomationHostFocus) => Effect.Effect<void>;
    readonly respond: (
      response: PreviewAutomationResponse,
    ) => Effect.Effect<void, PreviewAutomationError>;
    readonly invoke: <A = unknown>(
      request: PreviewAutomationInvokeInput,
    ) => Effect.Effect<A, PreviewAutomationError>;
  }
>()("wino/mcp/PreviewAutomationBroker") {}

interface ClientConnection {
  readonly clientId: string;
  readonly connectionId: string;
  readonly environmentId: PreviewAutomationHost["environmentId"];
  readonly supportedOperations: ReadonlySet<PreviewAutomationOperation>;
  readonly focused: boolean;
  readonly preferred: boolean;
  readonly liveTabs: NonNullable<PreviewAutomationHostFocus["liveTabs"]>;
  readonly focusOrder: number;
  readonly queue: Queue.Queue<PreviewAutomationStreamEvent, Cause.Done>;
}

interface PendingRequest {
  readonly queue: ClientConnection["queue"];
  readonly deferred: Deferred.Deferred<unknown, PreviewAutomationError>;
  readonly context: PreviewAutomationRequestErrorContext;
}

/** A lease belongs to this exact connectionId/queue; replacing the host invalidates it. */
interface HostAssignment {
  readonly clientId: ClientConnection["clientId"];
  readonly connectionId: ClientConnection["connectionId"];
  readonly queue: ClientConnection["queue"];
  readonly tabId?: PreviewTabId;
  readonly tabSequence?: number;
}

interface PreviewAutomationRequestErrorContext {
  readonly operation: PreviewAutomationOperation;
  readonly environmentId: McpInvocationContext.McpInvocationScope["environmentId"];
  readonly threadId: McpInvocationContext.McpThreadCaller["threadId"];
  readonly providerSessionId: string;
  readonly providerInstanceId: McpInvocationContext.McpThreadCaller["providerInstanceId"];
  readonly clientId: string;
  readonly connectionId: ClientConnection["connectionId"];
  readonly requestId: string;
  readonly tabId?: PreviewTabId;
  readonly timeoutMs: number;
  readonly selectorKind?: "locator" | "selector";
  readonly selectorLength?: number;
}

interface BrokerState {
  readonly clients: ReadonlyMap<string, ClientConnection>;
  readonly assignments: ReadonlyMap<string, HostAssignment>;
  readonly pending: ReadonlyMap<string, PendingRequest>;
  readonly requestSequence: number;
  readonly focusSequence: number;
}

interface RemovedConnection {
  readonly state: BrokerState;
  readonly disconnected: ReadonlyArray<PendingRequest>;
}

const removeConnectionFromState = (
  current: BrokerState,
  clientId: string,
  queue: ClientConnection["queue"],
): RemovedConnection => {
  const clients = new Map(current.clients);
  const assignments = new Map(current.assignments);
  const pending = new Map(current.pending);
  const disconnected: PendingRequest[] = [];

  if (current.clients.get(clientId)?.queue === queue) clients.delete(clientId);

  for (const [assignmentKey, assignment] of assignments) {
    if (assignment.queue === queue) assignments.delete(assignmentKey);
  }

  for (const [requestId, entry] of pending) {
    if (entry.queue !== queue) continue;
    pending.delete(requestId);
    disconnected.push(entry);
  }

  return {
    state: { ...current, clients, assignments, pending },
    disconnected,
  };
};

const selectorDiagnosticsFromInput = (
  input: PreviewAutomationInvokeInput["input"],
): Pick<PreviewAutomationRequestErrorContext, "selectorKind" | "selectorLength"> => {
  if (!Predicate.isObjectOrArray(input)) return {};

  if ("locator" in input && Predicate.isString(input.locator)) {
    return { selectorKind: "locator", selectorLength: input.locator.length };
  }

  if ("selector" in input && Predicate.isString(input.selector)) {
    return { selectorKind: "selector", selectorLength: input.selector.length };
  }

  return {};
};

/** Codex/OpenCode share sessions across threads; include thread id to isolate tabs and ownership. */
const hostAssignmentKey = (scope: McpInvocationContext.McpThreadInvocationScope): string =>
  `${scope.environmentId}\u0000${scope.thread.providerSessionId}\u0000${scope.thread.threadId}`;

const isPreviewTabId = Schema.is(PreviewTabId);
const decodeControlReason = Schema.decodeUnknownOption(PreviewAutomationControlReason);

const readResultTabId = (
  result: PreviewAutomationResponse["result"],
): PreviewTabId | null | undefined => {
  if (!Predicate.isObjectOrArray(result) || !("tabId" in result)) return undefined;
  const tabId = result.tabId;

  return tabId === null || isPreviewTabId(tabId) ? tabId : undefined;
};

const supportsOperation = (
  connection: ClientConnection,
  operation: PreviewAutomationOperation,
): boolean => connection.supportedOperations.has(operation);

type RemoteDetailKind = "null" | "array" | "object" | "string" | "number" | "boolean";

type RemoteErrorDetail = NonNullable<PreviewAutomationResponse["error"]>["detail"];

function remoteDetailKind(detail: RemoteErrorDetail): RemoteDetailKind {
  if (detail === null) return "null";

  if (Array.isArray(detail)) return "array";

  if (Predicate.isString(detail)) return "string";

  if (Predicate.isNumber(detail)) return "number";

  if (Predicate.isBoolean(detail)) return "boolean";

  return "object";
}

const readRemoteTimeoutMs = (detail: RemoteErrorDetail): number | undefined => {
  if (!Predicate.isObjectOrArray(detail) || !("timeoutMs" in detail)) return undefined;
  const timeoutMs = detail.timeoutMs;

  return Predicate.isNumber(timeoutMs) && Number.isInteger(timeoutMs) && timeoutMs > 0
    ? timeoutMs
    : undefined;
};

const readRemoteReason = (detail: RemoteErrorDetail): string | undefined =>
  Predicate.isObjectOrArray(detail) && "reason" in detail && Predicate.isString(detail.reason)
    ? detail.reason
    : undefined;

const MAX_REASON_CHARS = 500;

const truncateReason = (reason: string): string => {
  const last = reason.charCodeAt(MAX_REASON_CHARS - 1);
  const next = reason.charCodeAt(MAX_REASON_CHARS);
  const splitsPair = last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff;

  return reason.slice(0, splitsPair ? MAX_REASON_CHARS - 1 : MAX_REASON_CHARS);
};

const decodeTimeoutDetail = Schema.decodeUnknownOption(PreviewAutomationTimeoutDetail);

const classifyResponseError = (
  context: PreviewAutomationRequestErrorContext,
  error: NonNullable<PreviewAutomationResponse["error"]>,
): PreviewAutomationError => {
  const remoteDiagnostics =
    error.detail === undefined
      ? { remoteTag: error._tag, remoteMessageLength: error.message.length, cause: error }
      : {
          remoteTag: error._tag,
          remoteMessageLength: error.message.length,
          remoteDetailKind: remoteDetailKind(error.detail),
          cause: error,
        };

  return Match.value(error._tag).pipe(
    Match.withReturnType<PreviewAutomationError>(),
    Match.when("PreviewAutomationRecordingDesktopUpdateRequiredError", () => {
      return new PreviewAutomationRecordingDesktopUpdateRequiredError({
        threadId: context.threadId,
        cause: error,
      });
    }),
    Match.when("PreviewAutomationRecordingTooLargeError", () => {
      return new PreviewAutomationRecordingTooLargeError({
        threadId: context.threadId,
        cause: error,
      });
    }),
    Match.when("PreviewAutomationRecordingDeadlineExpiredError", () => {
      return new PreviewAutomationRecordingDeadlineExpiredError({
        threadId: context.threadId,
        cause: error,
      });
    }),
    Match.when("PreviewAutomationRecordingTransferError", () => {
      return new PreviewAutomationRecordingTransferError({
        threadId: context.threadId,
        cause: error,
      });
    }),
    Match.when("PreviewAutomationNoAvailableHostError", () => {
      return new PreviewAutomationNoAvailableHostError({
        ...context,
        ...remoteDiagnostics,
      });
    }),
    Match.when("PreviewAutomationUnsupportedClientError", () => {
      return new PreviewAutomationUnsupportedClientError({
        ...context,
        ...remoteDiagnostics,
      });
    }),
    Match.when("PreviewAutomationTabNotFoundError", () => {
      return new PreviewAutomationTabNotFoundError({
        ...context,
        ...remoteDiagnostics,
      });
    }),
    Match.when("PreviewAutomationTimeoutError", () => {
      const remoteTimeoutMs = readRemoteTimeoutMs(error.detail);
      const detail = decodeTimeoutDetail(error.detail);
      const remoteReason = readRemoteReason(error.detail);

      const fields: Types.Mutable<ConstructorParameters<typeof PreviewAutomationTimeoutError>[0]> =
        { ...context, ...remoteDiagnostics };

      if (context.clientId === SERVER_BROWSER_AUTOMATION_CLIENT_ID && remoteReason !== undefined) {
        fields.reason = truncateReason(remoteReason);
      }

      if (remoteTimeoutMs !== undefined) {
        fields.timeoutMs = Math.min(context.timeoutMs, remoteTimeoutMs);
      }

      if (Option.isSome(detail)) fields.pendingStages = detail.value.pendingStages;

      return new PreviewAutomationTimeoutError(fields);
    }),
    Match.when("PreviewAutomationControlInterruptedError", () => {
      const reason = decodeControlReason(error.detail);

      return new PreviewAutomationControlInterruptedError(
        Option.isSome(reason)
          ? { ...context, ...remoteDiagnostics, reason: reason.value }
          : { ...context, ...remoteDiagnostics },
      );
    }),
    Match.when("PreviewAutomationInvalidSelectorError", () => {
      const staleRef =
        Predicate.isObjectOrArray(error.detail) &&
        "staleRef" in error.detail &&
        error.detail.staleRef === true;

      return new PreviewAutomationInvalidSelectorError(
        staleRef
          ? { ...context, ...remoteDiagnostics, staleRef }
          : { ...context, ...remoteDiagnostics },
      );
    }),
    Match.when("PreviewAutomationTargetNotEditableError", () => {
      const detail = Predicate.isObjectOrArray(error.detail) ? error.detail : undefined;

      const remoteSelectorKind =
        detail &&
        "selectorKind" in detail &&
        (detail.selectorKind === "focused-element" ||
          detail.selectorKind === "locator" ||
          detail.selectorKind === "selector")
          ? detail.selectorKind
          : undefined;

      const remoteSelectorLength =
        detail &&
        "selectorLength" in detail &&
        Predicate.isNumber(detail.selectorLength) &&
        Number.isInteger(detail.selectorLength) &&
        detail.selectorLength >= 0
          ? detail.selectorLength
          : undefined;

      const fields: Types.Mutable<
        ConstructorParameters<typeof PreviewAutomationTargetNotEditableError>[0]
      > = { ...context, ...remoteDiagnostics };

      // The remote value wins; otherwise the local one from `context` stays.
      if (remoteSelectorKind !== undefined) fields.selectorKind = remoteSelectorKind;

      if (remoteSelectorLength !== undefined) fields.selectorLength = remoteSelectorLength;

      return new PreviewAutomationTargetNotEditableError(fields);
    }),
    Match.when("PreviewAutomationResultTooLargeError", () => {
      const detail = Predicate.isObjectOrArray(error.detail) ? error.detail : undefined;

      const maximumBytes =
        detail &&
        "maximumBytes" in detail &&
        Predicate.isNumber(detail.maximumBytes) &&
        Number.isInteger(detail.maximumBytes) &&
        detail.maximumBytes > 0
          ? detail.maximumBytes
          : undefined;

      return new PreviewAutomationResultTooLargeError(
        maximumBytes === undefined
          ? { ...context, ...remoteDiagnostics }
          : { ...context, ...remoteDiagnostics, maximumBytes },
      );
    }),
    Match.when("PreviewAutomationUnavailableError", () => {
      return new PreviewAutomationRemoteUnavailableError({
        ...context,
        ...remoteDiagnostics,
      });
    }),
    Match.orElse(() => {
      return new PreviewAutomationExecutionError(
        context.clientId === SERVER_BROWSER_AUTOMATION_CLIENT_ID
          ? { ...context, ...remoteDiagnostics, reason: truncateReason(error.message) }
          : { ...context, ...remoteDiagnostics },
      );
    }),
  );
};

export const make = Effect.gen(function* PreviewAutomationBrokerMake() {
  const random = yield* SecureRandom.SecureRandom;

  const state = yield* SynchronizedRef.make<BrokerState>({
    clients: new Map(),
    assignments: new Map(),
    pending: new Map(),
    requestSequence: 0,
    focusSequence: 0,
  });

  const closeConnection = Effect.fn("PreviewAutomationBroker.closeConnection")(function* (
    queue: ClientConnection["queue"],
    disconnected: ReadonlyArray<PendingRequest>,
    completeStream = false,
  ) {
    if (completeStream) {
      // Close the evicted generation's RPC stream so a responsive desktop can re-register.
      yield* Queue.clear(queue);
      yield* Queue.end(queue);
    } else {
      // Replaced registrations must not reconnect and displace their successor.
      yield* Queue.shutdown(queue);
    }

    yield* Effect.forEach(
      disconnected,
      ({ deferred, context }) =>
        Deferred.fail(deferred, new PreviewAutomationClientDisconnectedError(context)),
      { discard: true },
    );
  });

  const disconnect = Effect.fn("PreviewAutomationBroker.disconnect")(function* (
    clientId: string,
    queue: ClientConnection["queue"],
    completeStream = false,
  ) {
    yield* SynchronizedRef.modifyEffect(state, (current) => {
      if (current.clients.get(clientId)?.queue !== queue) {
        return Effect.succeed([undefined, current] as const);
      }

      const removed = removeConnectionFromState(current, clientId, queue);

      return closeConnection(queue, removed.disconnected, completeStream).pipe(
        Effect.as([undefined, removed.state] as const),
      );
    });
  });

  const acquireConnection = Effect.fn("PreviewAutomationBroker.acquireConnection")(function* (
    host: PreviewAutomationHost,
    options: PreviewAutomationConnectOptions | undefined,
  ) {
    const clientId = host.clientId;
    const queue = yield* Queue.unbounded<PreviewAutomationStreamEvent, Cause.Done>();
    const connectionId = yield* random.uuidV4();
    yield* Queue.offer(queue, { type: "connected", connectionId });

    const connection: ClientConnection = {
      clientId,
      connectionId,
      environmentId: host.environmentId,
      supportedOperations: new Set(host.supportedOperations ?? PREVIEW_AUTOMATION_V1_OPERATIONS),
      focused: false,
      preferred: options?.preferred ?? false,
      liveTabs: [],
      focusOrder: 0,
      queue,
    };

    const registration = yield* SynchronizedRef.modify(state, (current) => {
      const previousConnection = current.clients.get(clientId);

      const removed = previousConnection
        ? removeConnectionFromState(current, clientId, previousConnection.queue)
        : { state: current, disconnected: [] };

      const clients = new Map(removed.state.clients);
      const focusSequence = removed.state.focusSequence + 1;
      const registeredConnection = { ...connection, focusOrder: focusSequence };
      clients.set(clientId, registeredConnection);

      return [
        {
          previousConnection,
          disconnected: removed.disconnected,
          registeredConnection,
        },
        { ...removed.state, clients, focusSequence },
      ] as const;
    });

    if (registration.previousConnection) {
      yield* closeConnection(registration.previousConnection.queue, registration.disconnected);
    }

    return registration.registeredConnection;
  });

  const connect: PreviewAutomationBroker["Service"]["connect"] = Effect.fn(
    "PreviewAutomationBroker.connect",
  )((host, options) =>
    Effect.succeed(
      Stream.unwrap(
        Effect.acquireRelease(acquireConnection(host, options), (connection) =>
          disconnect(connection.clientId, connection.queue),
        ).pipe(Effect.map((connection) => Stream.fromQueue(connection.queue))),
      ),
    ),
  );

  const focusHost: PreviewAutomationBroker["Service"]["focusHost"] = Effect.fn(
    "PreviewAutomationBroker.focusHost",
  )(function* (host) {
    yield* SynchronizedRef.update(state, (current) => {
      const currentHost = current.clients.get(host.clientId);

      if (
        !currentHost ||
        currentHost.environmentId !== host.environmentId ||
        currentHost.connectionId !== host.connectionId
      ) {
        return current;
      }

      const clients = new Map(current.clients);
      const focusSequence = host.focused ? current.focusSequence + 1 : current.focusSequence;
      clients.set(host.clientId, {
        ...currentHost,
        focused: host.focused,
        liveTabs: host.liveTabs ?? currentHost.liveTabs,
        focusOrder: host.focused ? focusSequence : currentHost.focusOrder,
      });

      return { ...current, clients, focusSequence };
    });
  });

  const respond: PreviewAutomationBroker["Service"]["respond"] = Effect.fn(
    "PreviewAutomationBroker.respond",
  )(function* (response) {
    const pending = yield* SynchronizedRef.modify(state, (current) => {
      const entry = current.pending.get(response.requestId);

      if (
        !entry ||
        entry.context.clientId !== response.clientId ||
        entry.context.connectionId !== response.connectionId
      ) {
        return [undefined, current] as const;
      }

      const next = new Map(current.pending);
      next.delete(response.requestId);

      return [entry, { ...current, pending: next }] as const;
    });

    if (!pending) return;

    if (response.ok) {
      yield* Deferred.succeed(pending.deferred, response.result);
    } else {
      yield* Deferred.fail(
        pending.deferred,
        response.error
          ? classifyResponseError(pending.context, response.error)
          : new PreviewAutomationMalformedResponseError(pending.context),
      );
    }
  });

  const invoke = Effect.fn("PreviewAutomationBroker.invoke")(function* <A = unknown>(
    input: Parameters<PreviewAutomationBroker["Service"]["invoke"]>[0],
  ): Effect.fn.Return<A, PreviewAutomationError> {
    const deferred = yield* Deferred.make<unknown, PreviewAutomationError>();

    const route = yield* SynchronizedRef.modify(state, (current) => {
      const assignments = new Map(
        Array.from(current.assignments).filter(([, assignment]) => {
          const connection = current.clients.get(assignment.clientId);

          return (
            connection?.connectionId === assignment.connectionId &&
            connection.queue === assignment.queue
          );
        }),
      );

      const assignmentKey = hostAssignmentKey(input.scope);
      const assigned = assignments.get(assignmentKey);
      const assignedConnection = assigned ? current.clients.get(assigned.clientId) : undefined;
      const hasLiveAssignment = assignedConnection?.environmentId === input.scope.environmentId;

      // Pin interactions to one desktop runtime so cookie/DOM state cannot jump between hosts.
      const ownsTargetTab = (host: ClientConnection, visibleOnly = false) =>
        host.liveTabs.some(
          (tab) =>
            tab.threadId === input.scope.thread.threadId &&
            (!visibleOnly || tab.visible === true) &&
            (input.tabId === undefined || tab.tabId === input.tabId),
        );

      const connection =
        hasLiveAssignment && supportsOperation(assignedConnection, input.operation)
          ? assignedConnection
          : hasLiveAssignment
            ? undefined
            : Array.from(current.clients.values())
                .filter(
                  (host) =>
                    host.environmentId === input.scope.environmentId &&
                    supportsOperation(host, input.operation),
                )
                .sort(
                  (left, right) =>
                    Number(input.tabId !== undefined && ownsTargetTab(right)) -
                      Number(input.tabId !== undefined && ownsTargetTab(left)) ||
                    Number(right.preferred) - Number(left.preferred) ||
                    Number(ownsTargetTab(right, true)) - Number(ownsTargetTab(left, true)) ||
                    Number(ownsTargetTab(right)) - Number(ownsTargetTab(left)) ||
                    Number(right.focused) - Number(left.focused) ||
                    right.focusOrder - left.focusOrder,
                )[0];

      if (!connection) {
        if (!hasLiveAssignment) assignments.delete(assignmentKey);

        return [undefined, { ...current, assignments }] as const;
      }

      // First open may install Chromium for ten minutes; keep it alive without replaying effects.
      const timeoutMs =
        input.timeoutMs ?? (input.operation === "open" && connection.preferred ? 660_000 : 15_000);

      const canReuseAssignedTab =
        assigned !== undefined &&
        assigned.connectionId === connection.connectionId &&
        assigned.queue === connection.queue;

      const assignment: Types.Mutable<HostAssignment> = {
        clientId: connection.clientId,
        connectionId: connection.connectionId,
        queue: connection.queue,
      };

      if (canReuseAssignedTab && assigned.tabId !== undefined) assignment.tabId = assigned.tabId;

      if (canReuseAssignedTab && assigned.tabSequence !== undefined) {
        assignment.tabSequence = assigned.tabSequence;
      }

      assignments.set(assignmentKey, assignment);

      const requestSequence = current.requestSequence;
      const requestId = `preview-${requestSequence}`;
      const tabId = input.tabId ?? (canReuseAssignedTab ? assigned.tabId : undefined);
      const selectorDiagnostics = selectorDiagnosticsFromInput(input.input);

      const context: PreviewAutomationRequestErrorContext =
        tabId === undefined
          ? {
              operation: input.operation,
              environmentId: input.scope.environmentId,
              threadId: input.scope.thread.threadId,
              providerSessionId: input.scope.thread.providerSessionId,
              providerInstanceId: input.scope.thread.providerInstanceId,
              clientId: connection.clientId,
              connectionId: connection.connectionId,
              requestId,
              timeoutMs,
              ...selectorDiagnostics,
            }
          : {
              operation: input.operation,
              environmentId: input.scope.environmentId,
              threadId: input.scope.thread.threadId,
              providerSessionId: input.scope.thread.providerSessionId,
              providerInstanceId: input.scope.thread.providerInstanceId,
              clientId: connection.clientId,
              connectionId: connection.connectionId,
              requestId,
              tabId,
              timeoutMs,
              ...selectorDiagnostics,
            };

      const pending = new Map(current.pending);
      pending.set(requestId, { queue: connection.queue, deferred, context });

      return [
        { connection, requestId, requestContext: context, requestSequence },
        { ...current, assignments, pending, requestSequence: current.requestSequence + 1 },
      ] as const;
    });

    if (!route) {
      return yield* new PreviewAutomationNoAvailableHostError({
        operation: input.operation,
        environmentId: input.scope.environmentId,
        threadId: input.scope.thread.threadId,
        providerSessionId: input.scope.thread.providerSessionId,
        providerInstanceId: input.scope.thread.providerInstanceId,
      });
    }

    const { connection, requestId, requestContext, requestSequence } = route;
    const { timeoutMs } = requestContext;
    input.onTargetTab?.(requestContext.tabId);

    const removePending = SynchronizedRef.update(state, (next) => {
      if (!next.pending.has(requestId)) return next;
      const pending = new Map(next.pending);
      pending.delete(requestId);

      return { ...next, pending };
    });

    const awaitResponse = Effect.fn("PreviewAutomationBroker.awaitResponse")(function* () {
      const offered = yield* SynchronizedRef.modifyEffect(state, (current) => {
        // Serialize generation checks and offers with queue closure; routes can outlive eviction.
        if (
          current.clients.get(connection.clientId)?.queue !== connection.queue ||
          !current.pending.has(requestId)
        ) {
          return Effect.succeed([false, current] as const);
        }

        return Queue.offer(connection.queue, {
          type: "request",
          connectionId: connection.connectionId,
          request: {
            requestId,
            threadId: input.scope.thread.threadId,
            tabId: requestContext.tabId,
            tabIdExplicit: input.tabId !== undefined,
            agentSessionId: hostAssignmentKey(input.scope),
            operation: input.operation,
            input: input.input,
            timeoutMs,
          },
        }).pipe(Effect.map((offered) => [offered, current] as const));
      });

      if (!offered) {
        const completion = yield* Deferred.poll(deferred);

        if (Option.isSome(completion)) {
          // SAFETY: invoke's caller names A as its operation's result; the host's result passes through unchanged.
          return (yield* completion.value) as A;
        }

        return yield* new PreviewAutomationRequestQueueClosedError(requestContext);
      }

      // The browser timer starts on delivery; allow its timeout response before evicting the host.
      const responseTimeoutMs =
        input.updateCurrentTab === false ? timeoutMs : timeoutMs + HOST_RESPONSE_GRACE_MS;

      const result = yield* Deferred.await(deferred).pipe(Effect.timeoutOption(responseTimeoutMs));

      return yield* Option.match(result, {
        // The enclosing operation owns the span for this inline handler.
        onNone: Effect.fnUntraced(function* () {
          // Never replay possibly applied actions; slow metadata reads must not evict the host.
          // The in-process server browser is shared by every thread and cannot hang its stream.
          if (
            input.updateCurrentTab !== false &&
            connection.clientId !== SERVER_BROWSER_AUTOMATION_CLIENT_ID
          ) {
            yield* disconnect(connection.clientId, connection.queue, true);
          }

          return yield* new PreviewAutomationTimeoutError(requestContext);
        }),
        // SAFETY: invoke's caller names A as its operation's result; the host's result passes through unchanged.
        onSome: (value) => Effect.succeed(value as A),
      });
    });

    const assignmentKey = hostAssignmentKey(input.scope);

    const rememberCurrentTab = (tabId: PreviewTabId | null, replacing?: PreviewTabId) =>
      SynchronizedRef.update(state, (current) => {
        const assignment = current.assignments.get(assignmentKey);

        if (
          !assignment ||
          assignment.connectionId !== connection.connectionId ||
          assignment.queue !== connection.queue ||
          (assignment.tabSequence ?? -1) > requestSequence ||
          (replacing !== undefined && assignment.tabId !== replacing)
        ) {
          return current;
        }

        const { tabId: _tabId, ...withoutTabId } = assignment;
        const assignments = new Map(current.assignments);
        assignments.set(
          assignmentKey,
          tabId === null
            ? { ...withoutTabId, tabSequence: requestSequence }
            : { ...withoutTabId, tabId, tabSequence: requestSequence },
        );

        return { ...current, assignments };
      });

    const result = yield* awaitResponse().pipe(
      Effect.ensuring(removePending),
      Effect.catchTags({
        PreviewAutomationTabNotFoundError: (error) => {
          if (input.tabId !== undefined || error.tabId === undefined) return Effect.fail(error);
          // The tab came from the assignment, so neither name it nor keep targeting it.
          const { tabId: _tabId, ...fields } = error;

          const implicitError = new PreviewAutomationTabNotFoundError({
            ...fields,
            cause: error.cause,
          });

          return input.updateCurrentTab === false
            ? Effect.fail(implicitError)
            : rememberCurrentTab(null, error.tabId).pipe(
                Effect.andThen(Effect.fail(implicitError)),
              );
        },
      }),
    );

    if (input.updateCurrentTab === false) return result;

    if (input.operation === "close") {
      // A closed tab never becomes current; closing the current one leaves none.
      if (requestContext.tabId !== undefined) yield* rememberCurrentTab(null, requestContext.tabId);

      return result;
    }

    const responseTabId = readResultTabId(result);
    const resultTabId = responseTabId === undefined ? input.tabId : responseTabId;

    if (resultTabId !== undefined) yield* rememberCurrentTab(resultTabId);

    return result;
  });

  return PreviewAutomationBroker.of({ connect, focusHost, respond, invoke });
}).pipe(Effect.withSpan("PreviewAutomationBroker.make"));

export const layer = Layer.effect(PreviewAutomationBroker, make);
