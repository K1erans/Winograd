import {
  resolveDeviceHubAccess,
  withDeviceHubQuery,
} from "@t3tools/client-runtime/state/deviceHubAccess";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Atom, AtomRegistry } from "effect/reactivity";
import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentSession } from "./session";

const mediaAccess = Atom.family((environmentId: EnvironmentId) =>
  connectionAtomRuntime
    .atom((get) => {
      const prepared = Option.getOrNull(
        get(environmentSession.preparedConnectionValueAtom(environmentId)),
      );

      if (!prepared) return Effect.never;

      return resolveDeviceHubAccess({ prepared, hubBasePath: "/api/test-desktop" });
    })
    .pipe(Atom.withLabel(`desktop-media:${environmentId}`)),
);

export function desktopUrl(environmentId: EnvironmentId, id: string) {
  const atom = mediaAccess(environmentId);
  appAtomRegistry.refresh(atom);

  return Effect.runPromise(
    AtomRegistry.getResult(appAtomRegistry, atom, { suspendOnWaiting: true }).pipe(
      Effect.map((access) =>
        withDeviceHubQuery(access.wsBase + "/" + encodeURIComponent(id), access),
      ),
      Effect.timeout("10 seconds"),
      Effect.orElseSucceed(() => null),
    ),
  );
}
