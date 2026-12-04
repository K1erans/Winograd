import type { AgentFeedbackMode } from "@t3tools/contracts";
import type { V2TurnStartParams__AdditionalContextEntry } from "effect-codex-app-server/schema";
import { buildRuntimeInstructions } from "@t3tools/provider-core/server/runtimeInstructions";

import {
  T3_CODE_BROWSER_TOOL_INSTRUCTIONS,
  T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
  t3CodeOrchestrationSections,
} from "@t3tools/provider-core/server/orchestrationInstructions";
import { Predicate } from "effect";

/** Codex silently truncates additionalContext values over 1,000 tokens, counted as UTF-8 bytes / 4. */
export const CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES = 4_000;

export interface T3CodeToolAvailability {
  readonly browser: boolean;
  readonly device: boolean;
  readonly nativeSubagents?: boolean;
}

const normalizeAvailability = (
  availability: boolean | T3CodeToolAvailability,
): T3CodeToolAvailability =>
  Predicate.isBoolean(availability) ? { browser: availability, device: false } : availability;

/** Instructions for unavailable tools would steer the model away from its remaining automation. */
const toolInstructions = (tools: T3CodeToolAvailability): string =>
  [
    tools.browser ? T3_CODE_BROWSER_TOOL_INSTRUCTIONS : "",
    tools.device ? T3_CODE_DEVICE_TOOL_INSTRUCTIONS : "",
  ]
    .filter(Boolean)
    .join("\n\n");

export interface CodexRuntimeInfo {
  readonly agentFeedback?: AgentFeedbackMode;
  readonly model: string;
  readonly modelName?: string | undefined;
  readonly reasoningEffort?: string | undefined;
}

/** Keep this outside collaboration mode; model-catalog mode text overrides client developer_instructions. */
export function buildCodexAdditionalContext(
  runtime: CodexRuntimeInfo,
  toolsAvailable: boolean | T3CodeToolAvailability = true,
): Record<string, V2TurnStartParams__AdditionalContextEntry> {
  const availability = normalizeAvailability(toolsAvailable);
  const tools = toolInstructions(availability);

  // Split values to fit per-entry caps; number keys because Codex emits them in key order.
  return tools
    ? {
        ...Object.fromEntries(
          t3CodeOrchestrationSections(availability.nativeSubagents).map((section, index) => [
            `t3_code_orchestration_${String(index + 1).padStart(2, "0")}`,
            { kind: "application" as const, value: section },
          ]),
        ),
        t3_code_runtime: {
          kind: "application",
          value: buildRuntimeInstructions({ harness: "Codex", ...runtime }),
        },
        t3_code_tools: { kind: "application", value: tools },
      }
    : {
        ...Object.fromEntries(
          t3CodeOrchestrationSections(availability.nativeSubagents).map((section, index) => [
            `t3_code_orchestration_${String(index + 1).padStart(2, "0")}`,
            { kind: "application" as const, value: section },
          ]),
        ),
        t3_code_runtime: {
          kind: "application",
          value: buildRuntimeInstructions({ harness: "Codex", ...runtime }),
        },
      };
}

const textEncoder = new TextEncoder();

/** Splits text into chunks under Codex's per-entry cap that join back to it, cutting after a newline where one fits. */
function splitCodexContextValue(text: string): ReadonlyArray<string> {
  const chunks: Array<string> = [];
  let rest = text;

  while (textEncoder.encode(rest).length > CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES) {
    let bytes = 0;
    let end = 0;

    for (const character of rest) {
      bytes += textEncoder.encode(character).length;

      if (bytes > CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES) break;
      end += character.length;
    }

    const newline = rest.lastIndexOf("\n", end - 1);
    const cut = newline > 0 ? newline + 1 : end;
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }

  if (rest !== "") chunks.push(rest);

  return chunks;
}

/** The project's instructions and context as numbered entries, or none when the project sets neither. */
export function codexProjectContextEntries(
  projectInstructions: string,
): Record<string, V2TurnStartParams__AdditionalContextEntry> | undefined {
  if (projectInstructions === "") return undefined;

  return Object.fromEntries(
    splitCodexContextValue(projectInstructions).map((value, index) => [
      `t3_code_project_${String(index + 1).padStart(2, "0")}`,
      { kind: "application" as const, value },
    ]),
  );
}
