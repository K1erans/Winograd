import * as P from "effect/Predicate";

export type DeepPartial<T> = T extends readonly (infer U)[]
  ? readonly DeepPartial<U>[]
  : T extends object
    ? { [K in keyof T]?: DeepPartial<T[K]> }
    : T;

export function deepMerge<T extends Record<string, unknown>>(current: T, patch: DeepPartial<T>): T {
  if (!P.isObject(current) || !P.isObject(patch)) {
    // SAFETY: non-object patch values replace current directly per DeepPartial<T>.
    return patch as T;
  }

  const next = new Map<string, unknown>(Object.entries(current));

  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;

    const existing = next.get(key);
    next.set(key, P.isObject(existing) && P.isObject(value) ? deepMerge(existing, value) : value);
  }

  // SAFETY: every key in next comes from current (T) or DeepPartial<T>.
  return Object.fromEntries(next) as T;
}
