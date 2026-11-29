import { assert } from "@effect/vitest";
import type { ProviderReplayTranscript } from "@t3tools/contracts";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import {
  assertAssistantTextIncludes,
  assertBaseProjection,
  assertSemanticProjectionIntegrity,
  assertUserMessagesInclude,
  projectionFor,
  SKILL_INVOCATION_CURSOR_MESSAGE,
  SKILL_INVOCATION_PROMPT,
  field,
  replayFrame,
} from "../shared.ts";
import { SKILL_INVOCATION_FINAL } from "./input.ts";
import { Predicate } from "effect";

export function assertSkillInvocationCursorOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  const sentMessages = transcript.entries.flatMap((entry) => {
    if (entry.type !== "expect_outbound") return [];
    const frame = replayFrame(entry);
    const message = field(frame, "message");

    return field(frame, "type") === "run.start" && Predicate.isString(message) ? [message] : [];
  });

  assert.lengthOf(sentMessages, 1);
  assert.isTrue(
    sentMessages[0]?.startsWith(`${SKILL_INVOCATION_CURSOR_MESSAGE}\n\n`),
    "discovered $skill mentions must reach Cursor as native slash invocations",
  );

  assertBaseProjection({ result, transcript, runCount: 1, runStatuses: ["completed"] });
  const projection = projectionFor(result, transcript.scenario);
  assertSemanticProjectionIntegrity(projection);
  assertUserMessagesInclude(projection, [SKILL_INVOCATION_PROMPT]);
  assertAssistantTextIncludes(projection, SKILL_INVOCATION_FINAL);
}
