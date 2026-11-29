import { errorTag } from "@t3tools/shared/observability";
import { Predicate } from "effect";

export function structuralProtocolMethod(value: string): string {
  return value.length <= 128 && /^[A-Za-z][A-Za-z0-9._:/-]*$/.test(value) ? value : "unknown";
}

export type NativeProtocolPayloadSummary =
  | { readonly valueType: "null" }
  | { readonly valueType: "string" | "bytes"; readonly byteLength: number }
  | { readonly valueType: "array"; readonly itemCount: number }
  | {
      readonly valueType: "object";
      readonly fieldCount?: number;
      readonly messageTag?: string;
      readonly method?: string;
    }
  | {
      readonly valueType: "number" | "boolean" | "bigint" | "symbol" | "undefined" | "function";
    };

/** Never log payload values: they may contain secrets, prompts, or unbounded output. */
export function summarizeNativeProtocolPayload<Payload>(
  payload: Payload,
): NativeProtocolPayloadSummary {
  if (payload === null) return { valueType: "null" };

  if (payload === undefined) return { valueType: "undefined" };

  if (Predicate.isString(payload)) {
    return { valueType: "string", byteLength: new TextEncoder().encode(payload).byteLength };
  }

  if (payload instanceof Uint8Array) {
    return { valueType: "bytes", byteLength: payload.byteLength };
  }

  if (Array.isArray(payload)) {
    return { valueType: "array", itemCount: payload.length };
  }

  if (Predicate.isNumber(payload)) return { valueType: "number" };

  if (Predicate.isBoolean(payload)) return { valueType: "boolean" };

  if (Predicate.isBigInt(payload)) return { valueType: "bigint" };

  if (Predicate.isSymbol(payload)) return { valueType: "symbol" };

  if (Predicate.isFunction(payload)) return { valueType: "function" };

  if (!Predicate.isObject(payload)) return { valueType: "object" };

  try {
    let summary: Extract<NativeProtocolPayloadSummary, { readonly valueType: "object" }> = {
      valueType: "object",
      fieldCount: Object.keys(payload).length,
    };

    if (Predicate.hasProperty(payload, "_tag") && Predicate.isString(payload._tag)) {
      summary = { ...summary, messageTag: errorTag(payload) };
    }

    if (Predicate.hasProperty(payload, "tag") && Predicate.isString(payload.tag)) {
      summary = { ...summary, method: structuralProtocolMethod(payload.tag) };
    }

    return summary;
  } catch {
    return { valueType: "object" };
  }
}
