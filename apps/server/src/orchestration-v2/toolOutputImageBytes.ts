import type { OrchestrationV2TurnItem } from "@t3tools/contracts";
import { viewedImagePreviewPath } from "@t3tools/shared/mediaPreview";
import {
  MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH,
  readToolOutputImage,
  toolOutputImageBlocks,
} from "@t3tools/shared/toolOutput";
import { Predicate } from "effect";

const IMAGE_MIME_KEYS = ["mimeType", "mime_type", "media_type", "type"] as const;
const IMAGE_BODY_KEYS = new Set(["data", "blob", "base64"]);
const MAX_DEPTH = 32;
const MIN_BODY_LENGTH = 64;
const BASE64_BODY = /^[A-Za-z0-9+/_-]+={0,2}$/;

type DynamicToolOutput = Extract<OrchestrationV2TurnItem, { type: "dynamic_tool" }>["output"];

type ToolOutputRecord = Record<string, DynamicToolOutput>;

function hasImageMime(record: ToolOutputRecord): boolean {
  return IMAGE_MIME_KEYS.some((key) => {
    const mime = record[key];

    return Predicate.isString(mime) && mime.toLowerCase().startsWith("image/");
  });
}

function isImageBody(record: ToolOutputRecord, key: string | undefined): boolean {
  if (record.type === "image" || key === "image") return true;

  if (!hasImageMime(record)) return false;

  return (
    record.type === undefined ||
    record.type === "base64" ||
    (Predicate.isString(record.type) && record.type.toLowerCase().startsWith("image/"))
  );
}

function isBase64Body(value: unknown): value is string {
  return Predicate.isString(value) && value.length >= MIN_BODY_LENGTH && BASE64_BODY.test(value);
}

function base64DecodedLength(encoded: string): number {
  let length = encoded.length;

  while (length > 0 && encoded.charCodeAt(length - 1) === 0x3d) {
    length -= 1;
  }

  return Math.floor((length * 3) / 4);
}

interface StripContext {
  readonly output: unknown;
  served: ReadonlyArray<unknown> | undefined;
}

function isServed(context: StripContext, record: ToolOutputRecord): boolean {
  context.served ??= toolOutputImageBlocks(context.output);

  if (!context.served.includes(record)) return false;
  const data = readToolOutputImage(record)?.data;

  return data === undefined || data.length <= MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH;
}

function strip(
  value: DynamicToolOutput,
  key: string | undefined,
  context: StripContext,
  depth: number,
): DynamicToolOutput {
  if (depth > MAX_DEPTH) return value;

  if (Array.isArray(value)) {
    let next: Array<DynamicToolOutput> | undefined;

    for (let index = 0; index < value.length; index += 1) {
      const entry = value[index];
      const stripped = strip(entry, undefined, context, depth + 1);

      if (stripped !== entry) {
        next ??= value.slice();
        next[index] = stripped;
      }
    }

    return next ?? value;
  }

  if (!Predicate.isObject(value)) return value;
  const record: ToolOutputRecord = value;

  if (record.type === "image" && isServed(context, record)) return record;
  const imageBody = isImageBody(record, key);
  let next: ToolOutputRecord | undefined;
  let removedBody: string | undefined;

  for (const entryKey in record) {
    if (!Object.hasOwn(record, entryKey)) continue;
    const entry = record[entryKey];

    if (imageBody && IMAGE_BODY_KEYS.has(entryKey) && isBase64Body(entry)) {
      next ??= { ...record };
      delete next[entryKey];
      removedBody = entry;
      continue;
    }

    const stripped = strip(entry, entryKey, context, depth + 1);

    if (stripped !== entry) {
      next ??= { ...record };
      next[entryKey] = stripped;
    }
  }

  if (next !== undefined && removedBody !== undefined) {
    next.sizeBytes = base64DecodedLength(removedBody);
  }

  return next ?? record;
}

/** Image bytes are stored twice; retain only size-limited toolOutputImageBlocks that are served.
 * A viewedImagePath previews the file itself, so its item serves none; context handoffs skip tools. */
export function stripUnservedToolOutputImageBytes(
  item: OrchestrationV2TurnItem,
): OrchestrationV2TurnItem {
  if (
    item.type !== "dynamic_tool" ||
    !(Array.isArray(item.output) || Predicate.isObject(item.output))
  ) {
    return item;
  }

  const served = viewedImagePreviewPath(item.viewedImagePath) === undefined ? undefined : [];
  const output = strip(item.output, undefined, { output: item.output, served }, 0);

  return output === item.output ? item : { ...item, output };
}
