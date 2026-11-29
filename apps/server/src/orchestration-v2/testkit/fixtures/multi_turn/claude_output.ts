import { assert } from "@effect/vitest";
import type { ProviderReplayTranscript } from "@t3tools/contracts";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import { assertMultiTurnOutput } from "./codex_output.ts";
import { field, projectionFor, replayFrames } from "../shared.ts";

export function assertMultiTurnClaudeOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  assertMultiTurnOutput(result, transcript);

  const projection = projectionFor(result, transcript.scenario);
  assert.lengthOf(projection.providerThreads, 1);
  const providerThread = projection.providerThreads[0];
  assert.isDefined(providerThread);
  assert.isNotNull(providerThread.nativeThreadRef);
  assert.deepEqual(
    projection.runs.map((run) => run.providerThreadId),
    projection.runs.map(() => providerThread.id),
  );

  const outboundFrames = replayFrames(transcript, "expect_outbound");
  const queryOpenFrames = outboundFrames.filter((frame) => field(frame, "type") === "query.open");

  const promptOfferFrames = outboundFrames.filter(
    (frame) => field(frame, "type") === "prompt.offer",
  );

  assert.lengthOf(promptOfferFrames, 2);

  if (transcript.scenario === "multi_turn_restart") {
    assert.lengthOf(queryOpenFrames, 2);
    assert.isString(field(field(queryOpenFrames[1], "options"), "resume"));
  } else {
    assert.lengthOf(queryOpenFrames, 1);
  }
}
