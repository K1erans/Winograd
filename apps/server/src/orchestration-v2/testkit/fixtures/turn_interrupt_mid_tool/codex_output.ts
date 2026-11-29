import { assert } from "@effect/vitest";
import type { ProviderReplayTranscript } from "@t3tools/contracts";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import {
  assertBaseProjection,
  assertSemanticProjectionIntegrity,
  assertTurnItemTypes,
  assertUserMessagesInclude,
  assertVisibleTurnItemsMirrorLocalTurnItems,
  field,
  projectionFor,
  replayFrame,
  type ReplayFrame,
  TURN_INTERRUPT_MID_TOOL_PROMPT,
} from "../shared.ts";

function isCommandExecutionStartedFrame(frame: ReplayFrame): boolean {
  return (
    field(frame, "method") === "item/started" &&
    field(field(field(frame, "params"), "item"), "type") === "commandExecution"
  );
}

function assertCodexInterruptAfterCommandExecution(transcript: ProviderReplayTranscript) {
  const commandIndex = transcript.entries.findIndex(
    (entry) => entry.type === "emit_inbound" && isCommandExecutionStartedFrame(replayFrame(entry)),
  );

  const interruptIndex = transcript.entries.findIndex(
    (entry) =>
      entry.type === "expect_outbound" && field(replayFrame(entry), "method") === "turn/interrupt",
  );

  const completedIndex = transcript.entries.findIndex(
    (entry) =>
      entry.type === "emit_inbound" && field(replayFrame(entry), "method") === "turn/completed",
  );

  const terminateIndex = transcript.entries.findIndex(
    (entry) =>
      entry.type === "expect_outbound" &&
      field(replayFrame(entry), "method") === "thread/backgroundTerminals/terminate",
  );

  assert.isAtLeast(commandIndex, 0, "Codex interrupt fixture must record command execution start");
  assert.isAbove(
    interruptIndex,
    commandIndex,
    "Codex interrupt must be issued after command execution starts in replay",
  );
  assert.isAtLeast(
    completedIndex,
    0,
    "Codex interrupt fixture must record the interrupted turn completing",
  );
  assert.isAtLeast(
    terminateIndex,
    0,
    "Codex interrupt fixture must record background terminal terminate",
  );
  assert.isAbove(
    terminateIndex,
    interruptIndex,
    "The adapter stops the still-running command after it interrupts the turn",
  );
  const commandEntry = transcript.entries[commandIndex];

  const commandParams =
    commandEntry?.type === "emit_inbound" ? field(replayFrame(commandEntry), "params") : undefined;

  const commandItem = field(commandParams, "item");
  const terminateEntry = transcript.entries[terminateIndex];

  const terminateParams =
    terminateEntry?.type === "expect_outbound"
      ? field(replayFrame(terminateEntry), "params")
      : undefined;

  assert.equal(field(terminateParams, "threadId"), field(commandParams, "threadId"));
  assert.equal(field(terminateParams, "processId"), field(commandItem, "processId"));
}

export function assertTurnInterruptMidToolCodexOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  assert.equal(transcript.provider, "codex");
  assertCodexInterruptAfterCommandExecution(transcript);
  assertBaseProjection({ result, transcript, runCount: 1, runStatuses: ["interrupted"] });

  const projection = projectionFor(result, transcript.scenario);
  assertSemanticProjectionIntegrity(projection);
  assertVisibleTurnItemsMirrorLocalTurnItems(projection);
  assertTurnItemTypes(projection, [
    "user_message",
    "command_execution",
    "run_interrupt_request",
    "run_interrupt_result",
  ]);
  assertUserMessagesInclude(projection, [TURN_INTERRUPT_MID_TOOL_PROMPT]);

  const commandItem = projection.turnItems.find((item) => item.type === "command_execution");

  const interruptRequest = projection.turnItems.find(
    (item) => item.type === "run_interrupt_request",
  );

  const interruptResult = projection.turnItems.find((item) => item.type === "run_interrupt_result");
  assert.isDefined(commandItem);
  assert.isDefined(interruptRequest);
  assert.isDefined(interruptResult);
  assert.equal(commandItem.status, "interrupted");
  assert.isNotNull(commandItem.completedAt);
  assert.include(commandItem.input, "node -e");
  assert.equal(interruptRequest.status, "completed");
  assert.equal(interruptResult.status, "interrupted");
  assert.equal(interruptResult.parentItemId, interruptRequest.id);
  assert.deepEqual(
    projection.attempts.map((attempt) => attempt.status),
    ["interrupted"],
  );
  assert.equal(projection.providerThreads[0]?.status, "idle");
  assert.include(["interrupted", "cancelled"], projection.providerTurns[0]?.status);

  const runningCommands = projection.turnItems.filter(
    (item) => item.type === "command_execution" && item.status === "running",
  );

  assert.lengthOf(runningCommands, 0, "interrupted turn must not leave running command items");

  const toolNodes = projection.nodes.filter((node) => node.kind === "tool_call");

  for (const node of toolNodes) {
    assert.notEqual(node.status, "running", "interrupted turn tool nodes must be terminal");
    assert.isNotNull(node.completedAt);
  }
}
