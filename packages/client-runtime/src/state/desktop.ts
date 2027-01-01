import { WS_METHODS } from "@t3tools/contracts/rpc";
import type * as Atom from "effect/reactivity/Atom";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

export function createDesktopEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    inventory: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:desktop:inventory",
      tag: WS_METHODS.subscribeDesktopInventory,
    }),
    state: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:desktop:state",
      tag: WS_METHODS.subscribeDesktopState,
    }),
    command: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:desktop:command",
      tag: WS_METHODS.desktopCommand,
    }),
  };
}
