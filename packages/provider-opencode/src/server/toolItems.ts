import type { ToolStateCompleted } from "@opencode-ai/sdk/v2";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import * as Predicate from "effect/Predicate";
import type * as Schema from "effect/Schema";
import type * as Types from "effect/Types";
import { parseGrepOutput } from "@t3tools/shared/grepOutput";
import { HTML_RENDER_TOOL_NAME } from "@t3tools/shared/htmlRender";
import { resolveT3McpToolId } from "@t3tools/shared/t3McpToolPresentation";
import { formatReadToolLabel, formatSearchToolLabel } from "@t3tools/shared/toolActivity";
import {
  MAX_TOOL_OUTPUT_IMAGES,
  readToolOutputImage,
  SEND_TO_USER_TOOL_NAME,
  sentMessageFromToolItem,
  type ToolOutputImage,
} from "@t3tools/shared/toolOutput";

export function openCodeToolOutput(
  output: string | undefined,
  files: ReadonlyArray<{ readonly uri: string; readonly mime: string }> = [],
) {
  const images: Array<ToolOutputImage & { type: "image" }> = [];

  for (const file of files) {
    const match = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/]+={0,2})$/i.exec(file.uri);

    if (match?.[1]?.toLowerCase() !== file.mime.toLowerCase()) continue;
    const image = readToolOutputImage({ type: "image", mimeType: file.mime, data: match?.[2] });

    if (image === null) continue;
    images.push({ type: "image", ...image });

    if (images.length === MAX_TOOL_OUTPUT_IMAGES) break;
  }

  return images.length === 0
    ? output
    : { content: [...(output ? [{ type: "text", text: output }] : []), ...images] };
}

// Search results stay on the timeline wire, so keep their text a preview.
const SEARCH_PREVIEW_MAX_CHARS = 8_000;

type TurnItemOfType<T extends OrchestrationV2TurnItem["type"]> = Extract<
  OrchestrationV2TurnItem,
  { type: T }
>;

const searchPreview = (output: string) =>
  output.slice(
    0,
    splitsSurrogatePair(output, SEARCH_PREVIEW_MAX_CHARS)
      ? SEARCH_PREVIEW_MAX_CHARS - 1
      : SEARCH_PREVIEW_MAX_CHARS,
  );

type ToolItemBase = Omit<
  Extract<OrchestrationV2TurnItem, { type: "dynamic_tool" }>,
  "type" | "toolName" | "input" | "output"
>;

function openCodeToolProjectionKind(
  toolName: string,
): "command_execution" | "file_change" | "file_search" | "web_search" | "dynamic_tool" {
  if (toolName.startsWith("mcp__") || resolveT3McpToolId(toolName) !== null) return "dynamic_tool";
  const normalized = toolName.toLowerCase();

  if (normalized === "todowrite") {
    return "dynamic_tool";
  }

  if (normalized.includes("bash") || normalized.includes("shell")) {
    return "command_execution";
  }

  if (normalized.includes("edit") || normalized.includes("write") || normalized.includes("patch")) {
    return "file_change";
  }

  if (normalized.includes("web") || normalized === "codesearch" || normalized === "code_search") {
    return "web_search";
  }

  if (normalized === "read") {
    return "dynamic_tool";
  }

  if (
    normalized.includes("glob") ||
    normalized.includes("grep") ||
    normalized.includes("search") ||
    normalized.includes("lsp")
  ) {
    return "file_search";
  }

  return "dynamic_tool";
}

/** OpenCode's record of a tool call's input or metadata. */
export type OpenCodeToolFields = ToolStateCompleted["input"];

// Duplicate-message stripping walks JSON that OpenCode returned as tool output text.
type ToolJson = Schema.Json | undefined;

const isJsonObject = (value: ToolJson): value is Schema.JsonObject => Predicate.isObject(value);

const isJsonArray = (value: ToolJson): value is ReadonlyArray<Schema.Json> => Array.isArray(value);

function recordString(
  input: OpenCodeToolFields | undefined,
  ...keys: ReadonlyArray<string>
): string | undefined {
  if (input === undefined) return undefined;

  for (const key of keys) {
    const value = input[key];

    if (Predicate.isString(value) && value.trim().length > 0) return value;
  }

  return undefined;
}

// Native apply_patch takes only patch text; the changed paths arrive in completed metadata.
function applyPatchChanges(metadata: OpenCodeToolFields | undefined) {
  const files = metadata?.["files"];

  const entries: ReadonlyArray<unknown> = Array.isArray(files) ? files : [];

  return entries.flatMap((file) => {
    if (!Predicate.isObject(file)) return [];
    const operation = recordString(file, "type")?.trim();
    const path = recordString(file, "filePath")?.trim();

    if (operation === undefined || path === undefined) return [];
    const movePath = recordString(file, "movePath")?.trim();

    return [movePath ? { operation, path: movePath, oldPath: path } : { operation, path }];
  });
}

function recordText(input: OpenCodeToolFields, ...keys: ReadonlyArray<string>) {
  for (const key of keys) {
    const value = input[key];

    if (Predicate.isString(value)) return value;
  }

  return undefined;
}

function recordNumber(
  input: OpenCodeToolFields | undefined,
  ...keys: ReadonlyArray<string>
): number | undefined {
  if (input === undefined) return undefined;

  for (const key of keys) {
    const value = input[key];

    if (Predicate.isNumber(value) && Number.isFinite(value)) return value;
  }

  return undefined;
}

function stableJson(value: OpenCodeToolFields): string {
  if (Predicate.isString(value)) return value;

  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function nativeReadOutput(output: string): string {
  const header = /^<path>[^\r\n]+<\/path>\r?\n<type>(directory|file)<\/type>\r?\n/.exec(output);

  if (header === null) return output;
  const body = output.slice(header[0].length);

  // File lines are numbered; only a closing tag on its own line ends the envelope.
  const envelope =
    header[1] === "directory"
      ? /^<entries>\r?\n([\s\S]*?)\r?\n<\/entries>(?=\r?\n|$)/.exec(body)
      : /^<content>(?:\r?\n)?([\s\S]*?)\r?\n<\/content>(?=\r?\n|$)/.exec(body);

  // OpenCode can append instructions after the envelope; keep that suffix verbatim.
  return envelope === null ? output : envelope[1] + body.slice(envelope[0].length);
}

/** OpenCode's shell tool succeeds when the command exits non-zero. */
export function openCodeCommandFailed(
  toolName: string,
  completedMetadata: OpenCodeToolFields | undefined,
): boolean {
  const exitCode = recordNumber(completedMetadata, "exit", "exitCode");

  return (
    openCodeToolProjectionKind(toolName) === "command_execution" &&
    exitCode !== undefined &&
    exitCode !== 0
  );
}

export interface OpenCodeCodeModeToolCall {
  readonly index: number;
  readonly input: OpenCodeToolFields;
}

function openCodeCodeModeToolCalls(
  completedMetadata: OpenCodeToolFields | undefined,
  mcpServerName: string,
  toolName: string,
): ReadonlyArray<OpenCodeCodeModeToolCall> {
  const toolCalls = completedMetadata?.["toolCalls"];

  if (!Array.isArray(toolCalls)) return [];

  return toolCalls.flatMap((call, index) => {
    if (!Predicate.isObjectOrArray(call)) return [];
    const tool = Predicate.hasProperty(call, "tool") ? call.tool : undefined;
    const status = Predicate.hasProperty(call, "status") ? call.status : undefined;
    const input = Predicate.hasProperty(call, "input") ? call.input : undefined;

    return tool === `${mcpServerName}.${toolName}` &&
      status === "completed" &&
      Predicate.isObject(input)
      ? [{ index, input }]
      : [];
  });
}

/** Code Mode reports nested calls with their input but no result, so pages are found by input. */
export function openCodeCodeModeHtmlRenders(
  completedMetadata: OpenCodeToolFields | undefined,
  mcpServerName: string,
): ReadonlyArray<OpenCodeCodeModeToolCall> {
  return openCodeCodeModeToolCalls(completedMetadata, mcpServerName, HTML_RENDER_TOOL_NAME);
}

/** Code Mode reports nested calls with their input but no result, so sent messages are found by input. */
export function openCodeCodeModeSentMessages(
  completedMetadata: OpenCodeToolFields | undefined,
  mcpServerName: string,
): ReadonlyArray<OpenCodeCodeModeToolCall> {
  return openCodeCodeModeToolCalls(completedMetadata, mcpServerName, SEND_TO_USER_TOOL_NAME);
}

const MAX_JSON_STRING_UNWRAP_DEPTH = 4;

function stripSentMessageFromJsonText(
  text: string,
  seen: ReadonlySet<string>,
  depth = 0,
): { readonly changed: false } | { readonly changed: true; readonly text: string | undefined } {
  if (depth >= MAX_JSON_STRING_UNWRAP_DEPTH) return { changed: false };
  const trimmed = text.trim();

  if (!trimmed.startsWith("{") && !trimmed.startsWith("[") && !trimmed.startsWith('"')) {
    return { changed: false };
  }

  try {
    const parsed: Schema.Json = JSON.parse(trimmed);

    if (Predicate.isString(parsed)) {
      const inner = stripSentMessageFromJsonText(parsed, seen, depth + 1);

      if (!inner.changed) return { changed: false };

      return {
        changed: true,
        text: inner.text === undefined ? undefined : JSON.stringify(inner.text),
      };
    }

    const stripped = stripSentMessageFromValue(parsed, seen, depth + 1);

    if (stripped === parsed) return { changed: false };

    return {
      changed: true,
      text: stripped === undefined ? undefined : JSON.stringify(stripped),
    };
  } catch {
    return { changed: false };
  }
}

function stripSentMessageFromValue(
  value: Schema.Json,
  seen: ReadonlySet<string>,
  depth = 0,
): Schema.Json | undefined {
  if (isJsonArray(value)) {
    const next = value.flatMap((entry) => {
      const stripped = stripSentMessageFromValue(entry, seen, depth);

      return stripped === undefined ? [] : [stripped];
    });

    if (next.length === value.length && next.every((entry, index) => entry === value[index])) {
      return value;
    }

    return next.length === 0 ? undefined : next;
  }

  if (!isJsonObject(value)) return value;
  const record = value;

  if (record.type === "text" && Predicate.isString(record.text)) {
    const strippedText = stripSentMessageFromJsonText(record.text, seen, depth);

    if (strippedText.changed) {
      const text = strippedText.text;

      if (text !== undefined) {
        return Object.fromEntries(
          Object.entries(record).map(([key, entry]): [string, Schema.Json] => [
            key,
            key === "text" ? text : entry,
          ]),
        );
      }

      const hasSiblings = Object.keys(record).some((key) => key !== "type" && key !== "text");

      if (!hasSiblings) return undefined;

      return Object.fromEntries(
        Object.entries(record).map(([key, entry]) => [key, key === "text" ? "" : entry]),
      );
    }

    return value;
  }

  let changed = false;
  const entries: Array<readonly [string, Schema.Json]> = [];

  for (const [key, entry] of Object.entries(record)) {
    if (key === "sentMessage" && Predicate.isString(entry) && seen.has(entry)) {
      changed = true;
      continue;
    }

    const isEnvelopeKey = key === "structuredContent" || key === "result" || key === "content";

    // compactDynamicToolOutput decodes JSON strings under these keys, so suppression must too.
    const strippedText =
      isEnvelopeKey && Predicate.isString(entry)
        ? stripSentMessageFromJsonText(entry, seen, depth + 1)
        : undefined;

    const stripped = strippedText?.changed
      ? strippedText.text
      : isEnvelopeKey
        ? stripSentMessageFromValue(entry, seen, depth)
        : entry;

    if (stripped !== entry) changed = true;

    if (stripped !== undefined) {
      entries.push([key, stripped]);
    }
  }

  if (!changed) return value;

  return entries.length === 0 ? undefined : Object.fromEntries(entries);
}

/** Remove a duplicate returned sentMessage from Code Mode text output while preserving other fields/images. */
export function stripOpenCodeReturnedSentMessage(
  toolName: string,
  output: string | undefined,
  seenSentMessages: ReadonlySet<string>,
): string | undefined {
  if (output === undefined || seenSentMessages.size === 0) return output;
  const returned = sentMessageFromToolItem({ toolName, output });

  if (returned === undefined || !seenSentMessages.has(returned)) return output;
  const stripped = stripSentMessageFromJsonText(output, seenSentMessages);

  return stripped.changed ? stripped.text : output;
}

export function openCodeToolTurnItem(
  base: ToolItemBase,
  tool: {
    readonly name: string;
    readonly input: OpenCodeToolFields;
    readonly output: string | undefined;
    readonly completedMetadata: OpenCodeToolFields | undefined;
    readonly files?: ReadonlyArray<{ readonly uri: string; readonly mime: string }> | undefined;
  },
): OrchestrationV2TurnItem {
  const { input, output } = tool;

  switch (openCodeToolProjectionKind(tool.name)) {
    case "command_execution": {
      const exitCode = recordNumber(tool.completedMetadata, "exit", "exitCode");

      const item: Types.Mutable<TurnItemOfType<"command_execution">> = {
        ...base,
        type: "command_execution",
        input: recordString(input, "command", "cmd") ?? stableJson(input),
      };

      if (output !== undefined) item.output = output;

      if (exitCode !== undefined) item.exitCode = exitCode;

      return item;
    }

    case "file_change": {
      const oldStr = recordText(input, "oldString", "oldText");
      const newStr = recordText(input, "newString", "content", "newText");

      const diffStr =
        recordString(tool.completedMetadata, "diff", "patch") ??
        (base.status === "failed" && output?.trim() ? output : undefined);

      const files = tool.name === "apply_patch" ? applyPatchChanges(tool.completedMetadata) : [];
      // Clients read the diff of a lone add or delete change as raw file contents.
      const lone = files.length === 1 && ["add", "delete"].includes(files[0]?.operation ?? "");
      const changes = lone ? [] : files;

      const item: Types.Mutable<TurnItemOfType<"file_change">> = {
        ...base,
        type: "file_change",
        fileName: recordString(input, "filePath", "path", "file") ?? files[0]?.path ?? tool.name,
      };

      if (oldStr !== undefined) item.oldStr = oldStr;

      if (newStr !== undefined) item.newStr = newStr;

      if (diffStr !== undefined) item.diffStr = diffStr;

      if (changes.length > 0) item.changes = changes;

      return item;
    }

    case "file_search": {
      const query = recordString(input, "pattern", "query");
      const path = recordString(input, "path", "filePath");
      const pattern = query ?? path;
      const searchRoot = (path ?? pattern)?.trim();
      // Glob lists paths, and a filename like `rules:12:strict.ts` reads as a grep match.
      const isListing = tool.name.toLowerCase().includes("glob");

      const item: Types.Mutable<TurnItemOfType<"file_search">> = {
        ...base,
        title:
          formatSearchToolLabel(
            isListing && query !== undefined ? { globPattern: query, path } : { input, pattern },
          ) ?? base.title,
        type: "file_search",
      };

      if (pattern !== undefined) item.pattern = pattern;

      if (output?.trim() && searchRoot !== undefined) {
        item.results = [
          ...((isListing ? undefined : parseGrepOutput(output, searchRoot)) ?? [
            { fileName: searchRoot, preview: searchPreview(output) },
          ]),
        ];
      }

      return item;
    }

    case "web_search": {
      const pattern = recordString(input, "query", "url", "pattern");
      const url = recordString(input, "url")?.trim();
      const item: Types.Mutable<TurnItemOfType<"web_search">> = { ...base, type: "web_search" };

      if (pattern !== undefined) item.patterns = [pattern];

      if (output?.trim()) {
        const snippet = searchPreview(output);
        item.results = [url === undefined ? { snippet } : { url, snippet }];
      }

      return item;
    }

    case "dynamic_tool": {
      const readPath = recordString(input, "filePath", "path", "file");

      const cleanedOutput =
        tool.name === "read" && output !== undefined ? nativeReadOutput(output) : output;

      const item: Types.Mutable<TurnItemOfType<"dynamic_tool">> = {
        ...base,
        title:
          tool.name.toLowerCase() === "read" && readPath !== undefined
            ? formatReadToolLabel(readPath)
            : base.title,
        type: "dynamic_tool",
        toolName: tool.name,
        input,
      };

      if (cleanedOutput !== undefined || tool.files?.length) {
        item.output = openCodeToolOutput(cleanedOutput, tool.files);
      }

      return item;
    }
  }
}
