import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type * as AcpSchema from "effect-acp/compat";
import * as AcpErrors from "effect-acp/errors";
import type { AcpToolCallState } from "@t3tools/provider-acp/server/runtimeModel";
import type {
  AcpAdapterV2ExtensionContext,
  AcpAdapterV2SubagentUpdate,
} from "@t3tools/provider-acp/server/adapter";

// The opt-in raw feed identifies each chunk by the preceding assistant.*_delta task call id.

const COPILOT_META_KEY = "github.com/copilot";
const COPILOT_SESSION_EVENT = "github.com/copilot/sessionEvent";

export const copilotClientCapabilitiesMeta = {
  [COPILOT_META_KEY]: {
    events: [
      "subagent.started",
      "subagent.completed",
      "subagent.failed",
      "assistant.message_delta",
      "assistant.reasoning_delta",
      "session.compaction_complete",
      "assistant.turn_start",
      "assistant.idle",
      "tool.execution_start",
    ],
  },
};

const isAcpRequestError = Schema.is(AcpErrors.AcpRequestError);

/** Copilot keeps failing every prompt with these until its process is replaced. */
const COPILOT_LOST_SESSION_MARKERS = [
  "session event delivery failed: session not found: ",
  "session lock unavailable during is_session_generation_current: acquisition timed out",
];

const decodeErrorDetails = Schema.decodeUnknownOption(Schema.Struct({ details: Schema.String }));

export function isCopilotLostSessionError(cause: unknown): boolean {
  if (!isAcpRequestError(cause) || cause.method !== "session/prompt" || cause.code !== -32603) {
    return false;
  }

  // Older Copilot reports the cause in data.details; its native ACP layer (1.0.105) in the message.
  return [cause.errorMessage, Option.getOrUndefined(decodeErrorDetails(cause.data))?.details].some(
    (text) =>
      Predicate.isString(text) &&
      COPILOT_LOST_SESSION_MARKERS.some((marker) => text.includes(marker)),
  );
}

const CopilotSessionEventData = Schema.Struct({
  deltaContent: Schema.optional(Schema.Unknown),
  parentToolCallId: Schema.optional(Schema.Unknown),
  toolCallId: Schema.optional(Schema.Unknown),
  mcpServerName: Schema.optional(Schema.Unknown),
  mcpToolName: Schema.optional(Schema.Unknown),
  toolName: Schema.optional(Schema.Unknown),
  error: Schema.optional(Schema.Unknown),
  success: Schema.optional(Schema.Unknown),
  outcome: Schema.optional(Schema.Unknown),
  aborted: Schema.optional(Schema.Unknown),
});

type CopilotSessionEventData = typeof CopilotSessionEventData.Type;

const CopilotSessionEvent = Schema.Struct({
  sessionId: Schema.String,
  type: Schema.String,
  agentId: Schema.optionalKey(Schema.String),
  data: Schema.optionalKey(CopilotSessionEventData),
});

const decodeCopilotMeta = Schema.decodeUnknownOption(
  Schema.Struct({
    [COPILOT_META_KEY]: Schema.Struct({ agentId: Schema.String }),
  }),
);

const decodeCopilotSubagentInput = Schema.decodeUnknownOption(
  Schema.Struct({
    agent_type: Schema.String,
    prompt: Schema.String,
    mode: Schema.optional(Schema.Unknown),
    description: Schema.optional(Schema.Unknown),
    model: Schema.optional(Schema.Unknown),
  }),
);

const decodeCopilotSubagentOutput = Schema.decodeUnknownOption(
  Schema.Struct({ content: Schema.String }),
);

const childSessionId = (taskToolCallId: string) => `copilot-task:${taskToolCallId}`;

// Copilot's tool_call reports MCP calls and glob/grep as kind "read" under a flattened title.
type CopilotToolIdentity =
  | { readonly kind: "mcp"; readonly server: string; readonly tool: string }
  | { readonly kind: "search" };

const COPILOT_SEARCH_TOOLS = new Set(["glob", "grep", "rg"]);

interface CopilotSessionAttribution {
  delta: { readonly kind: string; readonly text: string; readonly task?: string } | undefined;
  readonly taskByAgentId: Map<string, string>;
  readonly toolIdentityByCallId: Map<string, CopilotToolIdentity>;
}

function copilotToolIdentity(data: CopilotSessionEventData): CopilotToolIdentity | undefined {
  const server = Predicate.isString(data.mcpServerName) ? data.mcpServerName.trim() : "";
  const tool = Predicate.isString(data.mcpToolName) ? data.mcpToolName.trim() : "";

  if (server.length > 0 && tool.length > 0) return { kind: "mcp", server, tool };

  return Predicate.isString(data.toolName) && COPILOT_SEARCH_TOOLS.has(data.toolName)
    ? { kind: "search" }
    : undefined;
}

export function createCopilotSubagentRouting() {
  const sessions = new Map<string, CopilotSessionAttribution>();

  const session = (sessionId: string) => {
    let current = sessions.get(sessionId);

    if (current === undefined) {
      current = { delta: undefined, taskByAgentId: new Map(), toolIdentityByCallId: new Map() };
      sessions.set(sessionId, current);
    }

    return current;
  };

  const release = (sessionId: string, current: CopilotSessionAttribution) => {
    if (
      current.delta === undefined &&
      current.taskByAgentId.size === 0 &&
      current.toolIdentityByCallId.size === 0
    ) {
      sessions.delete(sessionId);
    }
  };

  const registerExtensions = (context: AcpAdapterV2ExtensionContext) =>
    context.runtime.handleExtNotification(COPILOT_SESSION_EVENT, CopilotSessionEvent, (event) => {
      const data = event.data ?? {};

      switch (event.type) {
        case "assistant.message_delta":
        case "assistant.reasoning_delta": {
          if (!Predicate.isString(data.deltaContent)) return Effect.void;
          const current = session(event.sessionId);

          // Copilot 1.0.114+ names a subagent's deltas only by agentId, without parentToolCallId.
          const task = Predicate.isString(data.parentToolCallId)
            ? data.parentToolCallId
            : event.agentId === undefined
              ? undefined
              : current.taskByAgentId.get(event.agentId);

          current.delta =
            task === undefined
              ? { kind: event.type, text: data.deltaContent }
              : { kind: event.type, text: data.deltaContent, task };

          return Effect.void;
        }

        case "subagent.started": {
          if (event.agentId !== undefined && Predicate.isString(data.toolCallId)) {
            session(event.sessionId).taskByAgentId.set(event.agentId, data.toolCallId);
          }

          return Effect.void;
        }

        case "tool.execution_start": {
          const identity = copilotToolIdentity(data);

          if (identity !== undefined && Predicate.isString(data.toolCallId)) {
            session(event.sessionId).toolIdentityByCallId.set(data.toolCallId, identity);
          }

          return Effect.void;
        }

        case "subagent.completed":
        case "subagent.failed": {
          const current = sessions.get(event.sessionId);

          if (current !== undefined && event.agentId !== undefined) {
            current.taskByAgentId.delete(event.agentId);
            release(event.sessionId, current);
          }

          if (!Predicate.isString(data.toolCallId)) return Effect.void;

          // Background tasks end only here; their tool call settles at launch.
          return context.finishSubagent({
            sessionId: event.sessionId,
            childSessionId: childSessionId(data.toolCallId),
            status: event.type === "subagent.failed" ? "failed" : "completed",
            result: Predicate.isString(data.error) ? data.error : null,
          });
        }

        // Copilot sends no ACP compaction_update; agentId marks a subagent's own compaction.
        // Older Copilot builds report a successful compaction without `outcome`.
        case "session.compaction_complete": {
          if (
            event.agentId !== undefined ||
            data.success !== true ||
            (data.outcome !== undefined && data.outcome !== "applied")
          ) {
            return Effect.void;
          }

          return context.markSessionCompacted(event.sessionId);
        }

        // Copilot holds session/prompt while an attached async shell runs (github/copilot-cli#5293).
        case "assistant.turn_start":
        case "assistant.idle": {
          if (event.agentId !== undefined || data.aborted === true) return Effect.void;

          return context.reportForegroundWork({
            sessionId: event.sessionId,
            state: event.type === "assistant.idle" ? "idle" : "running",
          });
        }

        default:
          return Effect.void;
      }
    });

  const normalizeSessionUpdate = (
    notification: AcpSchema.SessionNotification,
  ): AcpSchema.SessionNotification => {
    const update = notification.update;
    const current = sessions.get(notification.sessionId);

    if (current === undefined) return notification;
    let task: string | undefined;
    let normalized = notification;

    if (
      update.sessionUpdate === "agent_message_chunk" ||
      update.sessionUpdate === "agent_thought_chunk"
    ) {
      const delta = current.delta;
      current.delta = undefined;
      release(notification.sessionId, current);

      const kind =
        update.sessionUpdate === "agent_message_chunk"
          ? "assistant.message_delta"
          : "assistant.reasoning_delta";

      if (
        delta?.kind === kind &&
        update.content.type === "text" &&
        update.content.text === delta.text
      ) {
        task = delta.task;
      }
    } else if (
      update.sessionUpdate === "tool_call" ||
      update.sessionUpdate === "tool_call_update"
    ) {
      const agentId = Option.getOrUndefined(decodeCopilotMeta(update._meta))?.[COPILOT_META_KEY]
        .agentId;

      task = agentId !== undefined ? current.taskByAgentId.get(agentId) : undefined;
      const identity = current.toolIdentityByCallId.get(update.toolCallId);

      if (identity !== undefined) {
        if (update.status === "completed" || update.status === "failed") {
          current.toolIdentityByCallId.delete(update.toolCallId);
          release(notification.sessionId, current);
        }

        normalized = {
          ...notification,
          update:
            identity.kind === "search"
              ? { ...update, kind: "search" }
              : {
                  ...update,
                  _meta: { ...update._meta, serverId: identity.server, toolName: identity.tool },
                },
        };
      }
    }

    return task === undefined ? normalized : { ...normalized, sessionId: childSessionId(task) };
  };

  return { registerExtensions, normalizeSessionUpdate };
}

export function extractCopilotSubagentUpdate(
  tool: AcpToolCallState,
): AcpAdapterV2SubagentUpdate | undefined {
  const input = Option.getOrUndefined(decodeCopilotSubagentInput(tool.data.rawInput));

  if (input === undefined) return undefined;
  const output = Option.getOrUndefined(decodeCopilotSubagentOutput(tool.data.rawOutput))?.content;
  const background = input.mode === "background";

  const status =
    tool.status === "failed"
      ? "failed"
      : tool.status === "completed" && !background
        ? "completed"
        : "running";

  return {
    nativeTaskId: tool.toolCallId,
    childSessionId: childSessionId(tool.toolCallId),
    prompt: input.prompt,
    title: Predicate.isString(input.description) ? input.description : null,
    model: Predicate.isString(input.model) ? input.model : null,
    status,
    result: status !== "running" && Predicate.isString(output) ? output : null,
  };
}
