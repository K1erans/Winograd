import type { OrchestrationV2TurnItem, OrchestrationV2TurnItemStatus } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { MuseItem } from "./protocol.ts";
import { Match, Predicate } from "effect";

const decodeToolArgs = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json)),
);

const decodeWebSearchOutput = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      results: Schema.Array(
        Schema.Struct({
          url: Schema.optional(Schema.String),
          title: Schema.optional(Schema.String),
          snippet: Schema.optional(Schema.String),
        }),
      ),
    }),
  ),
);

type Fields<
  T extends OrchestrationV2TurnItem["type"],
  K extends keyof Extract<OrchestrationV2TurnItem, { type: T }>,
> = Pick<Extract<OrchestrationV2TurnItem, { type: T }>, K>;

type MuseToolPresentation = {
  readonly status: OrchestrationV2TurnItemStatus;
  readonly title: string | null;
} & (
  | Fields<"command_execution", "type" | "input" | "output" | "exitCode">
  | Fields<"file_change", "type" | "fileName" | "oldStr" | "newStr" | "diffStr">
  | Fields<"web_search", "type" | "patterns" | "results">
  | Fields<"dynamic_tool", "type" | "toolName" | "input" | "output">
);

export function museItemStatus(item: MuseItem): OrchestrationV2TurnItemStatus {
  if (item.status === "inProgress") return "running";

  if (item.status === "cancelled") return "cancelled";

  if (
    item.status === "completed" &&
    !(item.kind === "compaction" && item.outcome && item.outcome !== "compacted")
  )
    return "completed";

  return "failed";
}

interface MutableFileChangePresentation {
  status: OrchestrationV2TurnItemStatus;
  title: string | null;
  type: "file_change";
  fileName: string;
  oldStr?: string;
  newStr?: string;
  diffStr?: string;
}

interface MutableWebSearchHit {
  url?: string;
  title?: string;
  snippet?: string;
}

interface MutableWebSearchPresentation {
  status: OrchestrationV2TurnItemStatus;
  title: string | null;
  type: "web_search";
  patterns?: ReadonlyArray<string>;
  results?: ReadonlyArray<MutableWebSearchHit>;
}

export function museToolPresentation(
  item: MuseItem,
  status = museItemStatus(item),
): MuseToolPresentation {
  let args: Record<string, Schema.Json> | undefined;

  if (item.args) {
    try {
      args = decodeToolArgs(item.args);
    } catch {
      // Streaming model-authored arguments may not be valid JSON yet.
    }
  }

  const stringArg = (...keys: string[]) => {
    for (const key of keys) {
      const value = args?.[key];

      if (Predicate.isString(value)) return value;
    }

    return undefined;
  };

  const toolName = item.tool ?? item.kind;

  const title = Match.value(item.kind).pipe(
    Match.when("subagent", () => item.objective || item.role || "Muse agent"),
    Match.when("workflow", () => item.entryId || "Workflow"),
    Match.orElse(() => toolName),
  );

  const detail =
    status === "failed" ? item.failureReason || `Muse reported ${item.status}.` : undefined;

  const shared = { status, title: detail ? `${title}: ${detail}` : title };

  const text =
    item.visibleOutput ??
    item.result?.summary ??
    item.text ??
    item.summary?.join("\n") ??
    item.finalSummary ??
    item.fallbackText ??
    item.objective ??
    "";

  const output = detail ? [detail, text].filter(Boolean).join("\n") : text;

  if (item.kind === "userShell" || /shell|bash|exec_command/i.test(item.tool ?? "")) {
    return item.exitCode === undefined
      ? {
          ...shared,
          type: "command_execution",
          input: item.commandText ?? stringArg("command", "cmd") ?? item.args ?? "",
          output,
        }
      : {
          ...shared,
          type: "command_execution",
          input: item.commandText ?? stringArg("command", "cmd") ?? item.args ?? "",
          output,
          exitCode: item.exitCode,
        };
  }

  if (item.kind === "toolCall" && /write|edit|patch/i.test(toolName)) {
    const fileName = stringArg("file_path", "path", "filePath")?.trim();

    if (fileName) {
      const oldStr = stringArg("old_string", "old_str", "oldStr", "oldText");
      const newStr = stringArg("new_string", "new_str", "newStr", "newText", "content");
      const diffStr = stringArg("diff", "patch", "diffStr");

      const presentation: MutableFileChangePresentation = {
        ...shared,
        type: "file_change",
        fileName,
      };

      if (oldStr !== undefined) presentation.oldStr = oldStr;

      if (newStr !== undefined) presentation.newStr = newStr;

      if (diffStr !== undefined) presentation.diffStr = diffStr;

      return presentation;
    }
  }

  if (item.kind === "toolCall" && /web|browse|fetch/i.test(toolName)) {
    const query = stringArg("query", "url", "pattern")?.trim();
    const pageUrl = stringArg("url")?.trim();

    const hits =
      item.tool === "web_search" && !detail
        ? Option.getOrUndefined(decodeWebSearchOutput(text))?.results.map(
            ({ url, title: hitTitle, snippet }) => {
              const hit: MutableWebSearchHit = {};
              const trimmedUrl = url?.trim();
              const trimmedTitle = hitTitle?.trim();

              if (trimmedUrl) hit.url = trimmedUrl;

              if (trimmedTitle) hit.title = trimmedTitle;

              if (snippet) hit.snippet = snippet;

              return hit;
            },
          )
        : undefined;

    const results =
      hits ?? (output ? [pageUrl ? { url: pageUrl, snippet: output } : { snippet: output }] : []);

    const presentation: MutableWebSearchPresentation = {
      ...shared,
      type: "web_search",
    };

    if (query) presentation.patterns = [query];

    if (results.length) presentation.results = results;

    return presentation;
  }

  return {
    ...shared,
    type: "dynamic_tool",
    toolName,
    input: args ?? item.args ?? "",
    output,
  };
}
