import { Predicate } from "effect";

export function field(source: unknown, key: string): unknown {
  return Predicate.isObjectOrArray(source) && Predicate.hasProperty(source, key)
    ? source[key]
    : undefined;
}

export function text(value: unknown): string | undefined {
  if (!Predicate.isString(value)) return undefined;
  const trimmed = value.trim();

  return trimmed.length === 0 ? undefined : trimmed;
}
