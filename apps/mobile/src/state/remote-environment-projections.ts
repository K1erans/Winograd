import type {
  EnvironmentPresentation,
  PreparedConnection,
} from "@t3tools/client-runtime/connection";
import { connectionCatalogDisplayUrl } from "@t3tools/client-runtime/connection";
import type { EnvironmentId, ServerConfig } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";

import type { SavedRemoteConnection } from "../lib/connection";
import type { EnvironmentRuntimeState } from "./remote-runtime-types";
import { Predicate, type Types } from "effect";

export function createRemoteEnvironmentProjectionAtoms(input: {
  readonly presentationAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<EnvironmentPresentation | null>;
  readonly preparedConnectionAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<Option.Option<PreparedConnection>>;
  readonly serverConfigAtom: (environmentId: EnvironmentId) => Atom.Atom<ServerConfig | null>;
}) {
  const savedConnectionAtom = Atom.family((environmentId: EnvironmentId) => {
    let previousEntry: EnvironmentPresentation["entry"] | null = null;
    let previousPrepared: PreparedConnection | null = null;
    let previous: SavedRemoteConnection | null = null;

    return Atom.make((get) => {
      const presentation = get(input.presentationAtom(environmentId));

      if (presentation === null) {
        previousEntry = null;
        previousPrepared = null;
        previous = null;

        return null;
      }

      const prepared = Option.getOrNull(get(input.preparedConnectionAtom(environmentId)));

      if (
        previous !== null &&
        presentation.entry === previousEntry &&
        prepared === previousPrepared
      ) {
        return previous;
      }

      const displayUrl = connectionCatalogDisplayUrl(presentation.entry) ?? "";
      const httpBaseUrl = prepared?.httpBaseUrl ?? displayUrl;
      const socketUrl = prepared?.socketUrl ?? "";

      const wsBaseUrl =
        socketUrl === ""
          ? displayUrl.startsWith("https://")
            ? displayUrl.replace(/^https:/, "wss:")
            : displayUrl.replace(/^http:/, "ws:")
          : new URL(socketUrl).origin;

      const authorization = prepared?.httpAuthorization ?? null;

      // Credentials follow the route in use, which may not be the preferred one.
      const relayManaged = prepared
        ? Predicate.isTagged(prepared.target, "RelayConnectionTarget")
        : Predicate.isTagged(presentation.entry.target, "RelayConnectionTarget");

      previousEntry = presentation.entry;
      previousPrepared = prepared;
      previous = {
        environmentId,
        environmentLabel: presentation.entry.target.label,
        pairingUrl: displayUrl,
        displayUrl,
        httpBaseUrl,
        wsBaseUrl,
        bearerToken: authorization?._tag === "Bearer" ? authorization.token : null,
        ...(relayManaged
          ? authorization?._tag === "Dpop"
            ? {
                authenticationMethod: "dpop" as const,
                relayManaged: true as const,
                dpopAccessToken: authorization.accessToken,
              }
            : { authenticationMethod: "dpop" as const, relayManaged: true as const }
          : { authenticationMethod: "bearer" as const }),
      };

      return previous;
    }).pipe(Atom.withLabel(`mobile:saved-connection:${environmentId}`));
  });

  const runtimeStateAtom = Atom.family((environmentId: EnvironmentId) => {
    let previousConnection: EnvironmentPresentation["connection"] | null = null;
    let previousServerConfig: ServerConfig | null = null;
    let previous: EnvironmentRuntimeState | null = null;

    return Atom.make((get) => {
      const presentation = get(input.presentationAtom(environmentId));

      if (presentation === null) {
        previousConnection = null;
        previousServerConfig = null;
        previous = null;

        return null;
      }

      const connection = presentation.connection;
      const serverConfig = get(input.serverConfigAtom(environmentId));

      if (
        previous !== null &&
        connection.phase === previousConnection?.phase &&
        connection.error === previousConnection?.error &&
        connection.i18nError === previousConnection?.i18nError &&
        connection.traceId === previousConnection?.traceId &&
        connection.awaitingApproval === previousConnection?.awaitingApproval &&
        serverConfig === previousServerConfig
      ) {
        return previous;
      }

      previousConnection = connection;
      previousServerConfig = serverConfig;

      const runtimeState: Types.Mutable<EnvironmentRuntimeState> = {
        connectionState: connection.phase,
        connectionError: connection.error,
        connectionErrorTraceId: connection.traceId,
        serverConfig,
      };

      if (connection.i18nError !== undefined) {
        runtimeState.i18nConnectionError = connection.i18nError;
      }

      if (connection.awaitingApproval) runtimeState.connectionAwaitingApproval = true;
      previous = runtimeState;

      return previous;
    }).pipe(Atom.withLabel(`mobile:environment-runtime-state:${environmentId}`));
  });

  return { savedConnectionAtom, runtimeStateAtom };
}
