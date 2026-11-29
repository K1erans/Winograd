import { Predicate } from "effect";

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
