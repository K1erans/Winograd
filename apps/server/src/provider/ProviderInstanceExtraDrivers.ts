/** Drivers registered beside the built-in ones at runtime, such as add-ons'. */
import {
  ProviderInstanceId,
  type ProviderDriverKind,
  type ProviderInstanceConfigMap,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as Types from "effect/Types";

import type { AnyProviderDriver } from "@t3tools/provider-core/server/driver";

/** Adds and removes extra drivers in `driversById`, which the registry reads for every lookup. */
export const trackExtraDrivers = <R>(
  driversById: Map<ProviderDriverKind, AnyProviderDriver<R>>,
) => {
  const builtInKinds = new Set(driversById.keys());
  let current: ReadonlyMap<ProviderDriverKind, AnyProviderDriver<R>> = new Map();

  // Extra drivers have no settings of their own until the user saves one, so each gets a default.
  const withDefaults = (configMap: ProviderInstanceConfigMap): ProviderInstanceConfigMap => {
    const merged: Types.Mutable<ProviderInstanceConfigMap> = { ...configMap };

    for (const driver of current.values()) {
      if (driver.metadata.hasDefaultInstance === false) continue;
      const instanceId = ProviderInstanceId.make(driver.driverKind);

      if (!(instanceId in merged)) merged[instanceId] = { driver: driver.driverKind };
    }

    return merged;
  };

  /** Swaps in `drivers` and returns the kinds that were added, replaced or removed. */
  const replace = Effect.fn("ProviderInstanceExtraDrivers.replace")(function* (
    drivers: ReadonlyArray<AnyProviderDriver<R>>,
  ) {
    const next = new Map<ProviderDriverKind, AnyProviderDriver<R>>();

    for (const driver of drivers) {
      if (builtInKinds.has(driver.driverKind) || next.has(driver.driverKind)) {
        yield* Effect.logWarning("Ignored a provider driver whose kind is already taken", {
          driver: driver.driverKind,
        });
        continue;
      }

      next.set(driver.driverKind, driver);
    }

    const changed = new Set<ProviderDriverKind>();

    for (const [kind, driver] of next) {
      if (current.get(kind) !== driver) changed.add(kind);
    }

    for (const kind of current.keys()) {
      if (!next.has(kind)) changed.add(kind);
    }

    if (changed.size === 0) return changed;

    for (const kind of current.keys()) driversById.delete(kind);

    for (const [kind, driver] of next) driversById.set(kind, driver);
    current = next;

    return changed;
  });

  /** The instances in `configMap` that run one of `kinds`. */
  const instancesOf = (
    configMap: ProviderInstanceConfigMap,
    kinds: ReadonlySet<ProviderDriverKind>,
  ) =>
    new Set(
      Object.entries(configMap)
        .filter(([, entry]) => kinds.has(entry.driver))
        .map(([rawInstanceId]) => ProviderInstanceId.make(rawInstanceId)),
    );

  return { withDefaults, replace, instancesOf };
};
