import { Predicate } from "effect";

import {
  terminalOutputCollapseRedraws,
  terminalOutputPlainText,
  terminalOutputReplayLineEdits,
} from "./terminalOutput.ts";

const ERASE_IN_LINE = /(?:\u001b\0*\[|\u009b)[\d;\0]*K/u;

export function notebookStreamText(
  text: string,
  stripControls: (text: string) => string = terminalOutputPlainText,
): string {
  if (!ERASE_IN_LINE.test(text)) return terminalOutputCollapseRedraws(stripControls(text));

  // Replay horizontal commands on lines with erases. Other cursor commands stay
  // out of the replay so a saved stream cannot overwrite previous rows.
  const lines = text.split(/(\r?\n)/u);

  for (let index = 0; index < lines.length; index += 2) {
    const line = lines[index]!;
    lines[index] = ERASE_IN_LINE.test(line)
      ? (terminalOutputReplayLineEdits(line) ?? stripControls(line))
      : stripControls(line);
  }

  return terminalOutputCollapseRedraws(lines.join(""));
}

function notebookStream<Output>(output: Output) {
  if (
    !Predicate.isObject(output) ||
    !("output_type" in output) ||
    output.output_type !== "stream" ||
    !("name" in output) ||
    (output.name !== "stdout" && output.name !== "stderr") ||
    !("text" in output) ||
    (!Predicate.isString(output.text) && !Array.isArray(output.text)) ||
    "data" in output
  ) {
    return undefined;
  }

  return { name: output.name, text: output.text };
}

export function* notebookOutputGroups<Output>(
  outputs: readonly Output[],
  readText: (value: string | readonly unknown[]) => string,
) {
  let streamName: string | undefined;
  let chunks: string[] = [];

  for (const output of outputs) {
    const stream = notebookStream(output);

    if (streamName !== undefined && streamName !== stream?.name) {
      yield { kind: "stream" as const, text: chunks.join("") };
      chunks = [];
    }

    streamName = stream?.name;

    if (stream) chunks.push(readText(stream.text));
    else yield { kind: "output" as const, output };
  }

  if (streamName !== undefined) yield { kind: "stream" as const, text: chunks.join("") };
}
