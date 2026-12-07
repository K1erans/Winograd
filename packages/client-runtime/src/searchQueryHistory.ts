import * as Predicate from "effect/Predicate";

export function rememberSearchQuery(history: ReadonlyArray<string>, value: string) {
  const query = value.trim();

  return query.length === 0
    ? history
    : [query, ...history.filter((previous) => previous !== query)].slice(0, 10);
}

/** Reads saved queries from a persisted value of any shape; anything but an array reads as none. */
export function readSearchQueryHistory<Value>(value: Value): ReadonlyArray<string> {
  if (!Array.isArray(value)) return [];

  return [
    ...new Set(
      value
        .filter(Predicate.isString)
        .map((query) => query.trim())
        .filter(Boolean),
    ),
  ].slice(0, 10);
}
