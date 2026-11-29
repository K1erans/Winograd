import type { ServerProvider } from "@t3tools/contracts";
import * as Predicate from "effect/Predicate";

const CHECKED_AT_ONLY_KEYS = new Set(["usageLimits", "versionAdvisory"]);

function sameIgnoringCheckedAt(
  before: ReadonlyMap<string, unknown>,
  after: ReadonlyMap<string, unknown>,
  nested: boolean,
): boolean {
  if (after.size !== before.size) return false;

  return [...after].every(([key, right]) => {
    if (key === "checkedAt") return before.has(key);
    const left = before.get(key);

    if (Object.is(left, right)) return true;

    return (
      !nested &&
      CHECKED_AT_ONLY_KEYS.has(key) &&
      Predicate.isObjectOrArray(left) &&
      Predicate.isObjectOrArray(right) &&
      sameIgnoringCheckedAt(
        new Map(Object.entries(left)),
        new Map(Object.entries(right)),
        true,
      )
    );
  });
}

/** Ignores checkedAt; requires config projection to preserve unchanged nested references. */
export function reuseProvidersIgnoringCheckedAt(
  previous: ReadonlyArray<ServerProvider> | null,
  next: ReadonlyArray<ServerProvider>,
): ReadonlyArray<ServerProvider> {
  if (previous === null) return next;
  const previousById = new Map(previous.map((provider) => [provider.instanceId, provider]));
  let same = previous.length === next.length;

  const merged = next.map((provider, index) => {
    const before = previousById.get(provider.instanceId);

    const kept =
      before !== undefined &&
      sameIgnoringCheckedAt(
        new Map(Object.entries(before)),
        new Map(Object.entries(provider)),
        false,
      )
        ? before
        : provider;

    if (kept !== previous[index]) same = false;

    return kept;
  });

  return same ? previous : merged;
}
