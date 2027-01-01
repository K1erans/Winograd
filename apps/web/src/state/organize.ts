import { useAtomValue } from "@effect/atom-react";
import { createOrganizeEnvironmentAtoms } from "@t3tools/client-runtime/state/organize";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { OrganizeBoard } from "@t3tools/contracts/organize";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../connection/runtime";
import { environmentPresentations } from "./presentation";
import { serverEnvironment } from "./server";

export const organizeEnvironment = createOrganizeEnvironmentAtoms(connectionAtomRuntime);

/** Older servers lack the organize.* methods. */
const organizeSupportedAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      get(serverEnvironment.configValueAtom(environmentId))?.environment.capabilities.organize ===
      true,
  ).pipe(Atom.withLabel(`web-organize-supported:${environmentId}`)),
);

const organizeBoardAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): OrganizeBoard | null => {
    if (!get(organizeSupportedAtom(environmentId))) return null;
    const result = get(organizeEnvironment.board({ environmentId, input: {} }));

    return AsyncResult.getOrElse(result, () => null);
  }).pipe(Atom.withLabel(`web-organize-board:${environmentId}`)),
);

/** The board stream failed before it sent a board. */
const organizeBoardFailedAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    if (!get(organizeSupportedAtom(environmentId))) return false;
    const result = get(organizeEnvironment.board({ environmentId, input: {} }));

    return AsyncResult.isFailure(result) && AsyncResult.getOrElse(result, () => null) === null;
  }).pipe(Atom.withLabel(`web-organize-board-failed:${environmentId}`)),
);

export function useOrganizeBoardFailed(environmentId: EnvironmentId): boolean {
  return useAtomValue(organizeBoardFailedAtom(environmentId));
}

/** Connected environments whose server supports Organize. */
const organizeEnvironmentIdsAtom = Atom.make((get): ReadonlyArray<EnvironmentId> =>
  [...get(environmentPresentations.serverConfigsAtom)].flatMap(([environmentId, config]) =>
    config.environment.capabilities.organize === true ? [environmentId] : [],
  ),
).pipe(Atom.withLabel("web-organize-environments"));

export function useOrganizeEnvironmentIds(): ReadonlyArray<EnvironmentId> {
  return useAtomValue(organizeEnvironmentIdsAtom);
}

export function useOrganizeSupported(environmentId: EnvironmentId): boolean {
  return useAtomValue(organizeSupportedAtom(environmentId));
}

/** Null while the board loads, or where the server has no Organize. */
export function useOrganizeBoard(environmentId: EnvironmentId): OrganizeBoard | null {
  return useAtomValue(organizeBoardAtom(environmentId));
}
