/** Reconcile closes removed/replaced scopes before creating replacements: at most one live instance per id. */
import type { AnyProviderDriver } from "@t3tools/provider-core/server/driver";
import type {
  ProviderInstanceConfigMap,
  ProviderInstanceId,
  SecretReference,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

export interface ProviderInstanceRegistryMutatorApi {
  readonly reconcile: (configMap: ProviderInstanceConfigMap) => Effect.Effect<void>;
  /** Re-reads the secrets of every instance, or one, and rebuilds those whose secrets changed. */
  readonly reloadSecrets: (instanceId?: ProviderInstanceId) => Effect.Effect<void>;
  /** Rebuilds these live instances from their current configuration and the host environment. */
  readonly rebuild: (instanceIds: ReadonlyArray<ProviderInstanceId>) => Effect.Effect<void>;
  /**
   * Rebuilds the instances that read `reference` with `value`, keeping the other secrets a live
   * instance holds, and returns them. A parked instance reads its other secrets from the resolver.
   */
  readonly applySecret: (
    reference: SecretReference,
    value: string,
  ) => Effect.Effect<ReadonlyArray<ProviderInstanceId>>;
  /**
   * Replaces the drivers registered beside the built-in ones, such as add-ons'. Each gets a
   * default instance; instances of a driver that changed are rebuilt, and of one that left, removed.
   */
  readonly setExtraDrivers: (drivers: ReadonlyArray<AnyProviderDriver>) => Effect.Effect<void>;
}

export class ProviderInstanceRegistryMutator extends Context.Service<
  ProviderInstanceRegistryMutator,
  ProviderInstanceRegistryMutatorApi
>()("wino/provider/ProviderInstanceRegistryMutator") {}
