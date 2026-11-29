import type {
  OrchestrationV2SubagentWorkflow,
  OrchestrationV2WorkflowAgent,
  OrchestrationV2WorkflowPhase,
  OrchestrationV2WorkflowRunHandles,
} from "@t3tools/contracts";

import { field, text } from "../unknownField.ts";
import { Predicate } from "effect";
import type * as Types from "effect/Types";

export const CLAUDE_WORKFLOW_TASK_TYPE = "local_workflow";

export function hasClaudeWorkflowSnapshot(
  message: unknown,
): message is { readonly workflow_progress: ReadonlyArray<unknown> } {
  const entries = field(message, "workflow_progress");

  return Array.isArray(entries) && entries.length > 0;
}

const AGENT_STATES: ReadonlyMap<string, OrchestrationV2WorkflowAgent["state"]> = new Map([
  ["queued", "queued"],
  ["start", "running"],
  ["done", "completed"],
  ["error", "failed"],
]);

function count(value: unknown): number | undefined {
  return Predicate.isNumber(value) && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function timestamp(value: unknown): number | undefined {
  const milliseconds = count(value);

  return milliseconds !== undefined && milliseconds <= 8_640_000_000_000_000
    ? milliseconds
    : undefined;
}

function preview(value: unknown): string | undefined {
  return Predicate.isString(value) && value.length > 0 ? value : undefined;
}

function parsePhase(entry: unknown): OrchestrationV2WorkflowPhase | null {
  const index = count(field(entry, "index"));
  const title = text(field(entry, "title"));

  return index === undefined || title === undefined ? null : { index, title };
}

function parseAgent(entry: unknown): OrchestrationV2WorkflowAgent | null {
  const index = count(field(entry, "index"));
  const label = text(field(entry, "label"));

  if (index === undefined || label === undefined) return null;
  const reportedState = text(field(entry, "state")) ?? "";
  const startedAt = timestamp(field(entry, "startedAt"));

  // Claude marks members `start` when scheduled; they only run once a concurrency slot sets startedAt.
  const state =
    reportedState === "start" && startedAt === undefined
      ? "queued"
      : (AGENT_STATES.get(reportedState) ?? "running");

  const agent: Types.Mutable<OrchestrationV2WorkflowAgent> = { index, label, state };
  const agentId = text(field(entry, "agentId"));
  const phaseIndex = count(field(entry, "phaseIndex"));
  const phaseTitle = text(field(entry, "phaseTitle"));
  const model = text(field(entry, "model"));
  const attempt = count(field(entry, "attempt"));
  const totalTokens = count(field(entry, "tokens"));
  const toolCalls = count(field(entry, "toolCalls"));
  const durationMs = count(field(entry, "durationMs"));
  const queuedAt = timestamp(field(entry, "queuedAt"));

  // Execution duration excludes startup waits; terminal progress carries the end instant.
  const completedAt =
    state === "completed" || state === "failed"
      ? timestamp(field(entry, "lastProgressAt"))
      : undefined;

  const prompt = preview(field(entry, "promptPreview"));
  const result = preview(field(entry, "resultPreview"));

  if (agentId !== undefined) agent.agentId = agentId;

  if (phaseIndex !== undefined) agent.phaseIndex = phaseIndex;

  if (phaseTitle !== undefined) agent.phaseTitle = phaseTitle;

  if (model !== undefined) agent.model = model;

  if (attempt !== undefined) agent.attempt = attempt;

  if (totalTokens !== undefined) agent.totalTokens = totalTokens;

  if (toolCalls !== undefined) agent.toolCalls = toolCalls;

  if (durationMs !== undefined) agent.durationMs = durationMs;

  if (queuedAt !== undefined) agent.queuedAt = queuedAt;

  if (startedAt !== undefined) agent.startedAt = startedAt;

  if (completedAt !== undefined) agent.completedAt = completedAt;

  if (prompt !== undefined) agent.prompt = prompt;

  if (result !== undefined) agent.result = result;

  return agent;
}

/** The background-launch ACK is the only frame carrying the run's filesystem handles. */
export function parseClaudeWorkflowRunHandles(
  toolUseResult: unknown,
): OrchestrationV2WorkflowRunHandles | undefined {
  if (text(field(toolUseResult, "taskType")) !== CLAUDE_WORKFLOW_TASK_TYPE) return undefined;

  const handles: Types.Mutable<OrchestrationV2WorkflowRunHandles> = {};
  const runId = text(field(toolUseResult, "runId"));
  const transcriptDir = text(field(toolUseResult, "transcriptDir"));
  const scriptPath = text(field(toolUseResult, "scriptPath"));

  if (runId !== undefined) handles.runId = runId;

  if (transcriptDir !== undefined) handles.transcriptDir = transcriptDir;

  if (scriptPath !== undefined) handles.scriptPath = scriptPath;

  return Object.keys(handles).length === 0 ? undefined : handles;
}

function parseClaudeWorkflowProgress(message: unknown): {
  readonly phases: ReadonlyArray<OrchestrationV2WorkflowPhase>;
  readonly agents: ReadonlyArray<OrchestrationV2WorkflowAgent>;
} | null {
  if (!hasClaudeWorkflowSnapshot(message)) return null;
  const phases: OrchestrationV2WorkflowPhase[] = [];
  const agents: OrchestrationV2WorkflowAgent[] = [];

  for (const entry of message.workflow_progress) {
    const type = text(field(entry, "type"));

    if (type === "workflow_phase") {
      const phase = parsePhase(entry);

      if (phase !== null) phases.push(phase);
    } else if (type === "workflow_agent") {
      const agent = parseAgent(entry);

      if (agent !== null) agents.push(agent);
    }
  }

  return phases.length === 0 && agents.length === 0 ? null : { phases, agents };
}

/** Returns undefined without workflow evidence; progress frames omit task_type and ordinary subagents also emit usage. */
export function mergeClaudeWorkflowProgress(input: {
  readonly previous: OrchestrationV2SubagentWorkflow | undefined;
  readonly name?: string | undefined;
  readonly runHandles?: OrchestrationV2WorkflowRunHandles | undefined;
  readonly message: unknown;
}): OrchestrationV2SubagentWorkflow | undefined {
  const { previous } = input;
  const snapshot = parseClaudeWorkflowProgress(input.message);

  if (
    previous === undefined &&
    input.name === undefined &&
    input.runHandles === undefined &&
    snapshot === null
  ) {
    return undefined;
  }

  const reported = field(input.message, "usage");

  const phasesByIndex = new Map(
    (previous?.phases ?? []).map((phase) => [phase.index, phase] as const),
  );

  for (const phase of snapshot?.phases ?? []) phasesByIndex.set(phase.index, phase);

  const agentsByIndex = new Map(
    (previous?.agents ?? []).map((agent) => [agent.index, agent] as const),
  );

  for (const agent of snapshot?.agents ?? []) {
    const prior = agentsByIndex.get(agent.index);
    const attempt = agent.attempt ?? prior?.attempt ?? 1;

    if (prior !== undefined && attempt < (prior.attempt ?? 1)) continue;
    const restarted = prior !== undefined && attempt > (prior.attempt ?? 1);

    const regressed =
      !restarted &&
      (((prior?.state === "completed" || prior?.state === "failed") &&
        agent.state !== prior.state) ||
        (prior?.state === "running" && agent.state === "queued"));

    const restartedPhase: Types.Mutable<
      Pick<OrchestrationV2WorkflowAgent, "phaseIndex" | "phaseTitle">
    > = {};

    if (restarted && prior.phaseIndex !== undefined) restartedPhase.phaseIndex = prior.phaseIndex;

    if (restarted && prior.phaseTitle !== undefined) restartedPhase.phaseTitle = prior.phaseTitle;

    agentsByIndex.set(
      agent.index,
      regressed ? { ...agent, ...prior } : { ...(restarted ? restartedPhase : prior), ...agent },
    );
  }

  const runHandles =
    input.runHandles === undefined
      ? previous?.runHandles
      : { ...previous?.runHandles, ...input.runHandles };

  const name = input.name ?? previous?.name;
  const totalTokens = count(field(reported, "total_tokens")) ?? previous?.totalTokens;
  const toolCalls = count(field(reported, "tool_uses")) ?? previous?.toolCalls;
  const durationMs = count(field(reported, "duration_ms")) ?? previous?.durationMs;

  const workflow: Types.Mutable<OrchestrationV2SubagentWorkflow> = {
    phases: Array.from(phasesByIndex.values()).sort((left, right) => left.index - right.index),
    agents: Array.from(agentsByIndex.values()).sort((left, right) => left.index - right.index),
  };

  if (name !== undefined) workflow.name = name;

  if (runHandles !== undefined) workflow.runHandles = runHandles;

  if (totalTokens !== undefined) workflow.totalTokens = totalTokens;

  if (toolCalls !== undefined) workflow.toolCalls = toolCalls;

  if (durationMs !== undefined) workflow.durationMs = durationMs;

  return workflow;
}
