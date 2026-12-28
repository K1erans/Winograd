// Running an add-on's ops: direct calls, commands, menu items and row actions.
import type { AddonActionSource, AddonId, ThreadId } from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import type * as Schema from "effect/Schema";

import type { AddonBridge, AddonThread } from "./AddonBridge.ts";
import type { AddonFunction, AddonOpDefinition, AddonTriggerDefinition } from "./definition.ts";
import { PURE_BUDGET_MS, runRow } from "./derive.ts";
import { callAddon, callPure, toAddonEffect, toJson } from "./invoke.ts";
import { type AddonEntry, type AddonRegistry, requestError } from "./registry.ts";

export interface AddonCaller {
  /** RPC: the session holds orchestration:operate. MCP: decided by McpToolAccess before the call. */
  readonly canWrite: boolean;
}

const OP_DEADLINE = Duration.seconds(30);

export const addonActions = (registry: AddonRegistry, bridge: AddonBridge["Service"]) => {
  const runOp = Effect.fn("AddonHost.runOp")(function* (
    entry: AddonEntry,
    op: AddonOpDefinition,
    // oxlint-disable-next-line anti-slop/no-unknown-parameters -- the op's own input schema decodes it, first thing.
    input: unknown,
    caller: AddonCaller,
  ) {
    yield* Effect.annotateCurrentSpan({ "addon.id": entry.id, "addon.op": op.name });
    const source = `op:${op.name}`;

    if (op.access === "write" && !caller.canWrite) {
      return yield* requestError(
        "forbidden",
        `The op ${op.name} changes things, which this caller may not do.`,
      );
    }

    const decoded = op.input.decode(input);

    if (Result.isFailure(decoded)) {
      return yield* requestError(
        "invalid-input",
        `The input to ${op.name} is not valid: ${decoded.failure}`,
      );
    }

    const returned = yield* callAddon(
      op.run,
      [registry.context(entry, source), decoded.success],
      OP_DEADLINE,
    ).pipe(
      Effect.mapError((failure) => {
        const timedOut = failure.kind === "timeout";

        const message = timedOut
          ? `The op ${op.name} did not finish within ${Duration.format(OP_DEADLINE)}.`
          : failure.message;

        registry.log(entry, "error", message, source);

        return requestError(timedOut ? "timeout" : "failed", message);
      }),
    );

    const json = toJson(returned);

    if (Result.isFailure(json)) {
      registry.log(entry, "error", json.failure, source);

      return yield* requestError("failed", json.failure);
    }

    return json.success;
  });

  const callOp = Effect.fn("AddonHost.callOp")(function* (
    input: {
      readonly addonId: AddonId;
      readonly op: string;
      readonly input?: unknown;
      readonly threadId?: ThreadId;
    },
    caller: AddonCaller,
  ) {
    const { entry, definition } = yield* registry.active(input.addonId);
    const op = definition.ops.get(input.op);

    if (op === undefined) {
      return yield* requestError(
        "not-found",
        `The add-on "${input.addonId}" has no op "${input.op}".`,
      );
    }

    return yield* runOp(entry, op, input.input, caller);
  });

  const threadFor = (threadId: string | undefined) =>
    threadId === undefined
      ? Effect.fail(requestError("invalid-input", "This needs a thread."))
      : bridge.getThread(threadId).pipe(
          Effect.filterOrFail(
            (thread): thread is AddonThread => thread !== undefined,
            () => requestError("not-found", "There is no such thread."),
          ),
        );

  /** The effect `onSuccess` makes of an op's data; a broken one is logged and no effect is applied. */
  const successEffect = (
    entry: AddonEntry,
    onSuccess: AddonFunction | undefined,
    data: Schema.Json,
    source: string,
  ) => {
    if (onSuccess === undefined) return undefined;

    const produced = callPure(onSuccess, [data], PURE_BUDGET_MS);

    const effect = Result.flatMap(produced, (value) =>
      value === null || value === undefined ? Result.succeed(undefined) : toAddonEffect(value),
    );

    if (Result.isFailure(effect)) {
      registry.log(entry, "error", `onSuccess: ${effect.failure}`, source);

      return undefined;
    }

    return effect.success;
  };

  const runTrigger = Effect.fn("AddonHost.runTrigger")(function* (
    entry: AddonEntry,
    trigger: AddonTriggerDefinition,
    kind: "command" | "menu",
    threadId: string | undefined,
    caller: AddonCaller,
  ) {
    const source = `${kind}:${trigger.id}`;
    const thread = trigger.scope === "thread" ? yield* threadFor(threadId) : undefined;

    const input = trigger.input
      ? callPure(trigger.input, thread ? [thread] : [], PURE_BUDGET_MS)
      : Result.succeed(undefined);

    if (Result.isFailure(input)) {
      registry.log(entry, "error", `input: ${input.failure}`, source);

      return yield* requestError("failed", input.failure);
    }

    if (trigger.input && input.success === null) {
      return yield* requestError("invalid-input", `${trigger.title} is not available here.`);
    }

    const data = yield* runOp(entry, trigger.op, input.success, caller);
    const effect = successEffect(entry, trigger.onSuccess, data, source);

    return effect === undefined ? { data } : { data, effect };
  });

  const runAction = Effect.fn("AddonHost.runAction")(function* (
    { addonId, source }: { readonly addonId: AddonId; readonly source: AddonActionSource },
    caller: AddonCaller,
  ) {
    const { entry, definition } = yield* registry.active(addonId);

    switch (source.kind) {
      case "command":
      case "menu": {
        const list = source.kind === "command" ? definition.commands : definition.desktopMenu;
        const id = source.kind === "command" ? source.commandId : source.itemId;
        const trigger = list.find((item) => item.id === id);

        if (trigger === undefined) {
          return yield* requestError(
            "not-found",
            `The add-on "${addonId}" has no ${source.kind} "${id}".`,
          );
        }

        return yield* runTrigger(entry, trigger, source.kind, source.threadId, caller);
      }

      case "row": {
        const row = definition.rows.find((item) => item.id === source.rowId);

        if (row === undefined) {
          return yield* requestError(
            "not-found",
            `The add-on "${addonId}" has no row "${source.rowId}".`,
          );
        }

        const thread = yield* threadFor(source.threadId);
        const outcome = runRow(definition, row, registry.renderInput(entry, thread));

        if (outcome.status !== "shown") {
          return yield* requestError("not-found", "That row is not shown for this thread now.");
        }

        const action = outcome.actions[source.actionIndex];

        if (action === undefined) {
          return yield* requestError("not-found", "That row has no such action now.");
        }

        if (!("op" in action)) {
          return yield* requestError(
            "invalid-input",
            "That action runs in the client, not on the server.",
          );
        }

        // parseRow checked that the op exists.
        const op = definition.ops.get(action.op);

        if (op === undefined)
          return yield* requestError("not-found", `There is no op "${action.op}".`);

        const data = yield* runOp(entry, op, action.input, caller);
        const effect = successEffect(entry, action.onSuccess, data, `row:${row.id}`);

        return effect === undefined ? { data } : { data, effect };
      }
    }
  });

  return { callOp, runAction };
};
