import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import type { AnyRouter } from "@tanstack/react-router";
import { Predicate } from "effect";
import { Atom } from "effect/reactivity";

import { appAtomRegistry } from "../rpc/atomRegistry";

export interface ShownView {
  readonly environmentId: EnvironmentId | null;
  readonly threadId: ThreadId | null;
}

/** The environment and thread the router shows; Settings and other pages without one keep the last environment. */
export const shownViewAtom = Atom.make<ShownView>({ environmentId: null, threadId: null }).pipe(
  Atom.keepAlive,
  Atom.withLabel("web-addons-shown-view"),
);

export function recordShownView(router: AnyRouter): void {
  const params: object = router.state.matches.at(-1)?.params ?? {};
  const previous = appAtomRegistry.get(shownViewAtom);

  const routedEnvironmentId =
    "environmentId" in params && Predicate.isString(params.environmentId)
      ? params.environmentId
      : "";

  const environmentId =
    routedEnvironmentId === "" ? previous.environmentId : EnvironmentId.make(routedEnvironmentId);

  const threadId =
    routedEnvironmentId !== "" &&
    "threadId" in params &&
    Predicate.isString(params.threadId) &&
    params.threadId !== ""
      ? ThreadId.make(params.threadId)
      : null;

  if (previous.environmentId === environmentId && previous.threadId === threadId) return;
  appAtomRegistry.set(shownViewAtom, { environmentId, threadId });
}
