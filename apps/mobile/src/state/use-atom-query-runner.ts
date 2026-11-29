import { RegistryContext } from "@effect/atom-react";
import {
  executeAtomQuery,
  type AtomQueryOptions,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { AsyncResult, type Atom } from "effect/reactivity";
import { useContext } from "react";
import { Predicate } from "effect";

export function useAtomQueryRunner<T, A, E>(
  family: (target: T) => Atom.Atom<AsyncResult.AsyncResult<A, E>>,
  options?: string | Omit<AtomQueryOptions, "signal">,
): (target: T, call?: Pick<AtomQueryOptions, "signal">) => Promise<AtomCommandResult<A, E>> {
  const registry = useContext(RegistryContext);
  const explicitLabel = Predicate.isString(options) ? options : options?.label;
  const reportFailure = Predicate.isString(options) ? true : (options?.reportFailure ?? true);
  const reportDefect = Predicate.isString(options) ? true : (options?.reportDefect ?? true);
  const refresh = Predicate.isString(options) ? false : (options?.refresh ?? false);

  return (target, call) => {
    const atom = family(target);

    return executeAtomQuery(registry, atom, {
      label: explicitLabel ?? atom.label?.[0] ?? "atom query",
      reportFailure,
      reportDefect,
      refresh,
      ...call,
    });
  };
}
