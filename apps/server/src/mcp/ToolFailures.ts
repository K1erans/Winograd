// The MCP result of a failed tool call keeps the failure's message and drops its code. So the
// code travels beside the result: the latest one per thread and tool stays in memory for a
// feedback report to name.
import { OrchestratorMcpFailure, type ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

const isOrchestratorFailure = Schema.is(OrchestratorMcpFailure);

/**
 * Where an error whose tag covers several causes declares a finer closed code. The getter must
 * pick from a fixed list in the source, never build the code from a value.
 */
export const FailureCode: unique symbol = Symbol.for("t3/mcp/FailureCode");

/**
 * A declared failure's closed code: the orchestrator's `code`, else the code the error declares
 * under `FailureCode`, else its tag. Any other field can hold a value, so none is read.
 */
export const declaredFailureCode = <E>(error: E) => {
  if (isOrchestratorFailure(error)) return error.code;

  if (Predicate.isObjectOrArray(error) && FailureCode in error) {
    const code = error[FailureCode];

    if (Predicate.isString(code)) return code;
  }

  const tag = Predicate.isObjectOrArray(error) && "_tag" in error ? error._tag : null;

  return Predicate.isString(tag) ? tag : undefined;
};

/** How long after a tool failed a feedback report about that tool is taken to mean that failure. */
export const TOOL_FAILURE_REPORT_WINDOW_MS = 10 * 60_000;
const MAX_THREADS = 256;

const makeToolFailures = () => {
  // Insertion order is recency, so the first key is the thread that failed longest ago.
  const byThread = new Map<ThreadId, Map<string, { readonly code: string; readonly at: number }>>();

  return {
    note: (threadId: ThreadId, tool: string, code: string, at: number) => {
      const tools = byThread.get(threadId) ?? new Map();
      byThread.delete(threadId);
      byThread.set(threadId, tools.set(tool, { code, at }));

      if (byThread.size > MAX_THREADS) byThread.delete(byThread.keys().next().value!);
    },
    latest: (threadId: ThreadId, tool: string, now: number) => {
      const failure = byThread.get(threadId)?.get(tool);

      return failure !== undefined && now - failure.at <= TOOL_FAILURE_REPORT_WINDOW_MS
        ? failure.code
        : undefined;
    },
  };
};

/** The latest failed call of each tool in each thread; remembers nothing without `layer`. */
export const ToolFailures = Context.Reference<ReturnType<typeof makeToolFailures>>(
  "t3/mcp/ToolFailures",
  { defaultValue: () => ({ note: () => {}, latest: () => undefined }) },
);

export const layer = Layer.sync(ToolFailures, makeToolFailures);
