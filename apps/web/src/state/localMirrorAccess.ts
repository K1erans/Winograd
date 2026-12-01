import { createLocalMirrorAccessReader } from "@t3tools/client-runtime/state/localMirrorAccess";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentSession } from "./session";

const readLocalMirrorAccess = createLocalMirrorAccessReader({
  runtime: connectionAtomRuntime,
  registry: appAtomRegistry,
  preparedConnectionAtom: environmentSession.preparedConnectionValueAtom,
});

/** Subscribes the renderer to Desktop Local Mirror access-ticket requests for the page lifetime. */
export function startDesktopLocalMirrorHost(): () => void {
  const localMirror = window.desktopBridge?.localMirror;

  if (!localMirror) return () => {};

  return localMirror.onAccessRequest((request) => {
    void readLocalMirrorAccess(request).then((access) =>
      localMirror.resolveAccess({ requestId: request.requestId, access }),
    );
  });
}
