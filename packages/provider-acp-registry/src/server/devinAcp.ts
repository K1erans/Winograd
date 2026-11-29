import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type * as AcpSchema from "effect-acp/compat";
import type { AcpToolCallState } from "@t3tools/provider-acp/server/runtimeModel";
import type { AcpAdapterV2SubagentUpdate } from "@t3tools/provider-acp/server/adapter";

const decodeSubagentContext = Schema.decodeUnknownOption(
  Schema.Struct({
    "cognition.ai/subagent_context": Schema.Struct({ parentAgentId: Schema.String }),
  }),
);

const decodeStreamingMessageId = Schema.decodeUnknownOption(
  Schema.Struct({ "cognition.ai/streamingMessageId": Schema.String }),
);

const decodeInferenceToolName = Schema.decodeUnknownOption(
  Schema.Struct({ "cognition.ai/inferenceToolName": Schema.String }),
);

const decodeSubagentCompleted = Schema.decodeUnknownOption(
  Schema.Struct({
    "cognition.ai/subagent_completed": Schema.Struct({
      agentId: Schema.optional(Schema.Unknown),
      success: Schema.optional(Schema.Unknown),
      summary: Schema.optional(Schema.Unknown),
    }),
  }),
);

const decodeSubagentStarted = Schema.decodeUnknownOption(
  Schema.Struct({
    "cognition.ai/subagent_started": Schema.Struct({
      agentId: Schema.optional(Schema.Unknown),
      task: Schema.optional(Schema.Unknown),
      title: Schema.optional(Schema.Unknown),
      model: Schema.optional(Schema.Unknown),
    }),
  }),
);

export function normalizeDevinSessionUpdate(
  notification: AcpSchema.SessionNotification,
): AcpSchema.SessionNotification {
  const update = notification.update;
  const meta = "_meta" in update ? update._meta : undefined;

  const parentAgentId = Option.getOrUndefined(decodeSubagentContext(meta))?.[
    "cognition.ai/subagent_context"
  ].parentAgentId;

  const routed =
    parentAgentId !== undefined && parentAgentId !== "root"
      ? { ...notification, sessionId: parentAgentId }
      : notification;

  const messageId = Option.getOrUndefined(decodeStreamingMessageId(meta))?.[
    "cognition.ai/streamingMessageId"
  ];

  if (
    (update.sessionUpdate === "agent_message_chunk" ||
      update.sessionUpdate === "agent_thought_chunk") &&
    messageId !== undefined
  ) {
    return { ...routed, update: { ...update, messageId } };
  }

  return routed;
}

export function normalizeDevinToolCall(tool: AcpToolCallState): AcpToolCallState {
  const name = Option.getOrUndefined(decodeInferenceToolName(tool.data.meta))?.[
    "cognition.ai/inferenceToolName"
  ];

  return name !== undefined && (!tool.title || tool.title === "Tool")
    ? { ...tool, title: name }
    : tool;
}

export function extractDevinSubagentUpdate(
  tool: AcpToolCallState,
): AcpAdapterV2SubagentUpdate | undefined {
  const completed = Option.getOrUndefined(decodeSubagentCompleted(tool.data.meta))?.[
    "cognition.ai/subagent_completed"
  ];

  const started = Option.getOrUndefined(decodeSubagentStarted(tool.data.meta))?.[
    "cognition.ai/subagent_started"
  ];

  const data = completed ?? started;

  if (!Predicate.isString(data?.agentId)) return undefined;

  return {
    nativeTaskId: data.agentId,
    childSessionId: data.agentId,
    prompt: Predicate.isString(started?.task) ? started.task : "",
    title: Predicate.isString(started?.title) ? started.title : null,
    model: Predicate.isString(started?.model) ? started.model : null,
    status: completed ? (completed.success === false ? "failed" : "completed") : "running",
    result: Predicate.isString(completed?.summary) ? completed.summary : null,
  };
}

// Devin's plan exit offers several allow_once options in no promised order; T3 never answers with bypass.
export function devinAnswerablePermissionOptions(
  request: AcpSchema.RequestPermissionRequest,
): ReadonlyArray<AcpSchema.PermissionOption> {
  return request.options.filter((option) => option.optionId.trim() !== "plan_bypass");
}
