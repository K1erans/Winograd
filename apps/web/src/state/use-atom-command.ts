import { RegistryContext } from "@effect/atom-react";
import {
  type AtomCommand,
  type AtomCommandOptions,
  type AtomCommandResult,
  runAtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import { useContext } from "react";
import { Predicate } from "effect";

export function useAtomCommand<A, E, W>(
  command: AtomCommand<W, A, E>,
  options?: string | Omit<AtomCommandOptions, "signal">,
): (value: W, call?: Pick<AtomCommandOptions, "signal">) => Promise<AtomCommandResult<A, E>> {
  const registry = useContext(RegistryContext);
  const label = Predicate.isString(options) ? options : (options?.label ?? command.label);
  const reportFailure = Predicate.isString(options) ? true : (options?.reportFailure ?? true);
  const reportDefect = Predicate.isString(options) ? true : (options?.reportDefect ?? true);

  return (value, call) =>
    runAtomCommand(registry, command, value, { label, reportFailure, reportDefect, ...call });
}
