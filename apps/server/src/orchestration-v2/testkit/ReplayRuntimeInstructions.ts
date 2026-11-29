import type { ProviderDriverKind, ProviderReplayTranscript } from "@t3tools/contracts";

import { buildRuntimeInstructions } from "@t3tools/provider-core/server/runtimeInstructions";
import { Predicate, Match } from "effect";
import type * as Schema from "effect/Schema";

import { field, type ReplayFrame, replayFrame } from "./fixtures/shared.ts";

export function materializeReplayTranscriptRuntimeInstructions(
  transcript: ProviderReplayTranscript,
  runtime: { readonly driver: ProviderDriverKind; readonly model: string },
): ProviderReplayTranscript {
  const harness = Match.value(runtime.driver).pipe(
    Match.when("cursor", () => "Cursor"),
    Match.when("grok", () => "Grok"),
    Match.when("kiro", () => "Kiro"),
    Match.when("acpRegistry", () => "acpRegistry"),
    Match.when("fx", () => "fx"),
    Match.orElse(() => undefined),
  );

  if (harness === undefined) return transcript;
  const instructions = buildRuntimeInstructions({ harness, model: runtime.model });
  // The notes name the model, so each prompt expects the ones for its session's current model.
  const sessionModels = new Map<ReplayFrame, string>();

  const notesFor = (sessionId: ReplayFrame) => {
    const model = sessionModels.get(sessionId) ?? runtime.model;

    return model === runtime.model ? instructions : buildRuntimeInstructions({ harness, model });
  };

  // Grok's flavor sets `supportsCompaction`; Kiro compacts through its own request instead.
  const compactsThroughPrompt = runtime.driver === "grok";
  // Like the adapter: notes go out until a prompt carrying that text succeeds, and a new runtime
  // or compaction resets that. Not mirrored, as no recording has them: Copilot compaction events,
  // child-session compactions, and ACP v2 prompts that settle through an idle `state_update`.
  const deliveredNotes = new Map<ReplayFrame, string>();
  // A prompt's success records delivery only if no compaction completed after it was sent.
  const compactionCounts = new Map<ReplayFrame, number>();
  const completedCompactionIds = new Set<string>();
  // A turn that completes with a compaction still open projects it as completed.
  const openCompactions = new Map<ReplayFrame, Set<ReplayFrame>>();

  const markCompacted = (sessionId: ReplayFrame, compactionId?: ReplayFrame) => {
    if (Predicate.isString(compactionId)) {
      const key = `${String(sessionId)}\u0000${compactionId}`;

      if (completedCompactionIds.has(key)) return;
      completedCompactionIds.add(key);
    }

    deliveredNotes.delete(sessionId);
    compactionCounts.set(sessionId, (compactionCounts.get(sessionId) ?? 0) + 1);
  };

  let pendingPrompt:
    | {
        readonly sessionId: ReplayFrame;
        /** The runtime notes the prompt carried, if any. */
        readonly notes: string | undefined;
        readonly compact: boolean;
        readonly compactionsAtSend: number;
      }
    | undefined;

  let pendingKiroCompact: { readonly sessionId: ReplayFrame } | undefined;
  const cursorSessionKey = "cursor";
  let cursorAgentId: string | undefined;

  let interruptedCursorNotes:
    | {
        readonly agentId: string | undefined;
        readonly notes: string;
      }
    | undefined;

  let pendingCursorRun:
    | {
        readonly notes: string | undefined;
        readonly compact: boolean;
        compacted: boolean;
      }
    | undefined;

  return {
    ...transcript,
    entries: transcript.entries.map((entry) => {
      if (entry.type === "emit_inbound") {
        const frame = replayFrame(entry);
        const frameType = field(frame, "type");

        if (runtime.driver === "cursor") {
          const agentId = field(frame, "agentId");

          if (
            (frameType === "agent.opened" || frameType === "run.started") &&
            Predicate.isString(agentId)
          ) {
            cursorAgentId = agentId;
          }

          const cursorUpdate =
            frameType === "interaction.update" ? field(frame, "update") : undefined;

          if (
            field(cursorUpdate, "type") === "summary-completed" &&
            field(cursorUpdate, "failed") !== true
          ) {
            deliveredNotes.delete(cursorSessionKey);

            if (interruptedCursorNotes?.agentId === cursorAgentId) {
              interruptedCursorNotes = undefined;
            }

            if (pendingCursorRun !== undefined) pendingCursorRun.compacted = true;
          }

          if (frameType === "run.completed" && pendingCursorRun !== undefined) {
            const status = field(field(frame, "result"), "status");

            if (pendingCursorRun.compact) {
              deliveredNotes.delete(cursorSessionKey);
            } else if (
              status === "finished" &&
              !pendingCursorRun.compacted &&
              pendingCursorRun.notes !== undefined
            ) {
              deliveredNotes.set(cursorSessionKey, pendingCursorRun.notes);
              interruptedCursorNotes = undefined;
            } else if (status !== "finished") {
              if (pendingCursorRun.notes !== undefined) {
                deliveredNotes.delete(cursorSessionKey);
              }

              interruptedCursorNotes =
                status === "cancelled" &&
                !pendingCursorRun.compacted &&
                pendingCursorRun.notes !== undefined
                  ? { agentId: cursorAgentId, notes: pendingCursorRun.notes }
                  : undefined;
            }

            pendingCursorRun = undefined;
          }

          return entry;
        }

        const frameKind = field(frame, "kind");
        const frameMethod = field(frame, "method");
        const frameParams = field(frame, "params");

        if (frameKind === "response" && frameMethod === "session/prompt" && pendingPrompt) {
          const stopReason = field(field(frame, "result"), "stopReason");

          const delivered =
            field(frame, "error") === undefined &&
            stopReason !== "cancelled" &&
            stopReason !== "refusal" &&
            stopReason !== "error";

          const open = openCompactions.get(pendingPrompt.sessionId);

          if (delivered && open !== undefined && open.size > 0) {
            openCompactions.delete(pendingPrompt.sessionId);
            markCompacted(pendingPrompt.sessionId);
          }

          if (delivered && pendingPrompt.compact) {
            markCompacted(pendingPrompt.sessionId);
          } else if (
            delivered &&
            pendingPrompt.notes !== undefined &&
            (compactionCounts.get(pendingPrompt.sessionId) ?? 0) === pendingPrompt.compactionsAtSend
          ) {
            deliveredNotes.set(pendingPrompt.sessionId, pendingPrompt.notes);
          }

          pendingPrompt = undefined;
        }

        if (
          frameKind === "response" &&
          frameMethod === "_kiro/session/compact" &&
          pendingKiroCompact
        ) {
          // Kiro's adapter accepts only `{ success: true }`.
          if (field(field(frame, "result"), "success") === true) {
            markCompacted(pendingKiroCompact.sessionId);
          }

          pendingKiroCompact = undefined;
        }

        const update = frameMethod === "session/update" ? field(frameParams, "update") : undefined;

        if (field(update, "sessionUpdate") === "compaction_update") {
          const sessionId = field(frameParams, "sessionId");
          const open = openCompactions.get(sessionId) ?? new Set<ReplayFrame>();
          const status = field(update, "status");
          const compactionId = field(update, "compactionId");

          if (status === "in_progress") {
            openCompactions.set(sessionId, open.add(compactionId));
          } else {
            open.delete(compactionId);
          }

          if (status === "completed") markCompacted(sessionId, compactionId);
        }

        return entry;
      }

      if (entry.type !== "expect_outbound") return entry;
      const frame = replayFrame(entry);

      if (!isJsonObject(frame)) return entry;
      const frameType = field(frame, "type");
      const method = field(frame, "method");
      const params = field(frame, "params");

      if (runtime.driver === "cursor" && frameType !== undefined) {
        if (frameType === "agent.close") {
          deliveredNotes.clear();
          cursorAgentId = undefined;
          interruptedCursorNotes = undefined;
          pendingCursorRun = undefined;

          return entry;
        }

        if (frameType === "run.resume") {
          pendingCursorRun = {
            notes:
              interruptedCursorNotes !== undefined &&
              interruptedCursorNotes.agentId === cursorAgentId
                ? interruptedCursorNotes.notes
                : undefined,
            compact: false,
            compacted: false,
          };

          return entry;
        }

        if (frameType === "run.start") {
          const message = field(frame, "message");

          if (
            field(frame, "summarize") === true ||
            (Predicate.isString(message) && message.trim() === "/compress")
          ) {
            deliveredNotes.delete(cursorSessionKey);
            pendingCursorRun = { notes: undefined, compact: true, compacted: false };

            return entry;
          }

          if (Predicate.isString(message)) {
            const modelId = field(field(field(frame, "options"), "model"), "id");
            const model = Predicate.isString(modelId) ? modelId : runtime.model;

            const expected =
              model === runtime.model ? instructions : buildRuntimeInstructions({ harness, model });

            const recorded = message.endsWith(expected);
            const resend = !recorded && deliveredNotes.get(cursorSessionKey) !== expected;
            interruptedCursorNotes = undefined;
            pendingCursorRun = {
              notes: recorded || resend ? expected : undefined,
              compact: false,
              compacted: false,
            };

            if (!resend) return entry;

            return {
              ...entry,
              frame: {
                ...frame,
                message: message.length === 0 ? expected : `${message}\n\n${expected}`,
              },
            };
          }
        }

        return entry;
      }

      if (method === "session/close" || method === "initialize") {
        // A closed or restarted session comes back in a new runtime, which resends the instructions.
        deliveredNotes.clear();
        completedCompactionIds.clear();
        openCompactions.clear();
        pendingPrompt = undefined;
        pendingKiroCompact = undefined;

        return entry;
      }

      const selectedModel = Match.value(method).pipe(
        Match.when("session/set_config_option", () =>
          field(params, "configId") === "model" ? field(params, "value") : undefined,
        ),
        Match.when("session/set_model", () => field(params, "modelId")),
        Match.orElse(() => undefined),
      );

      if (Predicate.isString(selectedModel)) {
        sessionModels.set(field(params, "sessionId"), selectedModel);

        return entry;
      }

      const kiroSessionId = field(params, "sessionId");

      if (method === "_kiro/session/compact" && kiroSessionId !== undefined) {
        // Once it succeeds, Kiro's native compaction makes the next prompt resend them.
        pendingKiroCompact = { sessionId: kiroSessionId };

        return entry;
      }

      const promptParts = field(params, "prompt");

      if (method === "session/prompt" && isJsonObject(params) && Array.isArray(promptParts)) {
        const promptSessionId = field(params, "sessionId");
        const prompt: ReadonlyArray<ReplayFrame> = promptParts;
        const firstText = promptPartText(prompt[0])?.trim();

        // Like the adapter, native slash commands go out without instructions. Where the agent
        // compacts through the prompt, a successful `/compact` makes the next prompt resend them.
        if (firstText?.startsWith("/") === true) {
          pendingPrompt = {
            sessionId: promptSessionId,
            notes: undefined,
            compact:
              compactsThroughPrompt && prompt.length === 1 && /^\/compact(?:\s|$)/.test(firstText),
            compactionsAtSend: compactionCounts.get(promptSessionId) ?? 0,
          };

          return entry;
        }

        const lastText = promptPartText(prompt.at(-1));
        const expected = notesFor(promptSessionId);

        // A recording that switched models mid-thread already carries the
        // instructions for the model each prompt ran on.
        const recordedNotes =
          lastText === expected || lastText?.startsWith("<runtime_info>") === true
            ? lastText
            : undefined;

        const resend =
          recordedNotes === undefined && deliveredNotes.get(promptSessionId) !== expected;

        pendingPrompt = {
          sessionId: promptSessionId,
          // Recorders normalize the notes they keep, so a recorded block stands for this model's.
          notes: recordedNotes !== undefined || resend ? expected : undefined,
          compact: false,
          compactionsAtSend: compactionCounts.get(promptSessionId) ?? 0,
        };

        if (!resend) return entry;

        return {
          ...entry,
          frame: {
            ...frame,
            params: { ...params, prompt: [...prompt, { type: "text", text: expected }] },
          },
        };
      }

      return entry;
    }),
  };
}

function promptPartText(part: ReplayFrame): string | undefined {
  const text = field(part, "text");

  return field(part, "type") === "text" && Predicate.isString(text) ? text : undefined;
}

function isJsonObject(value: ReplayFrame): value is Schema.JsonObject {
  return Predicate.isObject(value);
}
