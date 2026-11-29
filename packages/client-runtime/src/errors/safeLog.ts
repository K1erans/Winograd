import { Predicate } from "effect";
import type * as Types from "effect/Types";

const SAFE_ERROR_LABEL =
  /^(?:Error|EvalError|RangeError|ReferenceError|SyntaxError|TypeError|URIError|AggregateError|DOMException|[A-Za-z][A-Za-z0-9]*(?:Error|Failure))$/;

const SAFE_TRACE_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const STACK_FRAME_LIMIT = 32;

export interface SafeErrorLogAttributes {
  readonly errorType: "error" | "array" | "null" | "object" | "primitive";
  readonly errorName?: string;
  readonly errorTag?: string;
  readonly traceId?: string;
  readonly stack?: string;
}

function isSafeLabel(value: unknown): value is string {
  return Predicate.isString(value) && SAFE_ERROR_LABEL.test(value);
}

function sanitizeStackUrl(value: string): string {
  try {
    const url = new URL(value);
    // A frame's trailing :line:column parses as part of the query or fragment when one is present.
    const position = /(?::\d+){1,2}$/.exec(url.hash || url.search)?.[0] ?? "";
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";

    return url.toString() + position;
  } catch {
    return value;
  }
}

function sanitizeStackFrame(frame: string): string {
  return frame.replace(/(?:https?|file):\/\/[^\s)]+/g, sanitizeStackUrl);
}

function readSafeStack(error: Error): string | undefined {
  try {
    const frames = error.stack
      ?.split(/\r?\n/)
      .filter((line) => /^\s*at\s+/.test(line) || /^[^@\s]+@(?:https?|file):\/\//.test(line))
      .slice(0, STACK_FRAME_LIMIT)
      .map(sanitizeStackFrame);

    return frames && frames.length > 0 ? frames.join("\n") : undefined;
  } catch {
    return undefined;
  }
}

function readErrorTag(cause: unknown): string | undefined {
  try {
    if (!Predicate.isObjectOrArray(cause)) {
      return undefined;
    }

    const tag = "_tag" in cause ? cause._tag : undefined;

    return isSafeLabel(tag) ? tag : undefined;
  } catch {
    return undefined;
  }
}

function readTraceId(cause: unknown): string | undefined {
  try {
    const seen = new Set<object>();
    let current: unknown = cause;

    while (Predicate.isObjectOrArray(current) && !seen.has(current)) {
      seen.add(current);
      const traceId = "traceId" in current ? current.traceId : undefined;

      if (Predicate.isString(traceId) && SAFE_TRACE_ID.test(traceId)) {
        return traceId;
      }

      current = "cause" in current ? current.cause : undefined;
    }

    return undefined;
  } catch {
    return undefined;
  }
}

export function safeErrorLogAttributes(cause: unknown): SafeErrorLogAttributes {
  const errorTag = readErrorTag(cause);
  const traceId = readTraceId(cause);

  if (cause instanceof Error) {
    const attributes: Types.Mutable<SafeErrorLogAttributes> = { errorType: "error" };

    if (isSafeLabel(cause.name)) attributes.errorName = cause.name;

    if (errorTag !== undefined) attributes.errorTag = errorTag;

    if (traceId !== undefined) attributes.traceId = traceId;
    const stack = readSafeStack(cause);

    if (stack !== undefined) attributes.stack = stack;

    return attributes;
  }

  const attributes: Types.Mutable<SafeErrorLogAttributes> = {
    errorType:
      cause === null
        ? "null"
        : Array.isArray(cause)
          ? "array"
          : Predicate.isObject(cause) && !Predicate.isFunction(cause)
            ? "object"
            : "primitive",
  };

  if (errorTag !== undefined) attributes.errorTag = errorTag;

  if (traceId !== undefined) attributes.traceId = traceId;

  return attributes;
}
