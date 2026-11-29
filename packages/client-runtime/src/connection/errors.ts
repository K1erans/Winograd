import type { ClientConnectionMethod, EnvironmentId } from "@t3tools/contracts";
import type { RelayProtectedError } from "@t3tools/contracts/relay";
import type { ManagedRelayClientError } from "../relay/managedRelay.ts";
import { msg } from "gt-i18n";
import { dpopFailureText, relayProtectedErrorText } from "../relay/errorPresentation.ts";
import type { RemoteEnvironmentAuthError } from "../authorization/remote.ts";
import { NETWORK_BLOCKING_HINT } from "../errors/network.ts";
import {
  detailFromError,
  errorI18nMessage,
  markedTextEnglish,
  translatableDetail,
} from "../errors/translatable.ts";
import {
  ConnectionBlockedError,
  type ConnectionAttemptError,
  ConnectionTransientError,
} from "./model.ts";
import { Match, Predicate } from "effect";

export function profileMissingError(connectionId: string): ConnectionBlockedError {
  return new ConnectionBlockedError({
    reason: "configuration",
    ...translatableDetail(
      msg("Connection profile {connectionId} is unavailable.", { connectionId }),
    ),
    hop: "device",
  });
}

export function credentialMissingError(connectionId: string): ConnectionBlockedError {
  return new ConnectionBlockedError({
    reason: "authentication",
    ...translatableDetail(
      msg("Connection credential {connectionId} is unavailable.", { connectionId }),
    ),
    hop: "device",
  });
}

/** The host itself answered and refused this device's credential, which pairing again fixes. */
export function isHostCredentialRefusal(error: ConnectionAttemptError): boolean {
  return (
    Predicate.isTagged(error, "ConnectionBlockedError") &&
    error.hop === "server" &&
    (error.reason === "authentication" || error.reason === "permission") &&
    error.failureCause !== "clock_skew"
  );
}

export function environmentMismatchError(input: {
  readonly expected: EnvironmentId;
  readonly actual: EnvironmentId;
}): ConnectionBlockedError {
  return new ConnectionBlockedError({
    reason: "configuration",
    ...translatableDetail(
      msg(
        "This address now runs a different Winograd install ({actual}, not {expected}). Remove this connection and add it again.",
        { actual: input.actual, expected: input.expected },
      ),
    ),
  });
}

type TransientErrorFields = ConstructorParameters<typeof ConnectionTransientError>[0];

function relayProtectedError(error: RelayProtectedError): ConnectionAttemptError {
  const text = relayProtectedErrorText(error);
  const detail = markedTextEnglish(text);
  const i18nMessage = text;
  const traceId = error.traceId;

  return Match.value(error).pipe(
    Match.tag(
      "RelayAuthInvalidError",
      (error) =>
        new ConnectionBlockedError(
          error.dpopFailureReason === "time_window"
            ? {
                reason: "authentication",
                detail,
                i18nMessage,
                traceId,
                hop: "relay",
                failureCause: "clock_skew",
              }
            : { reason: "authentication", detail, i18nMessage, traceId, hop: "relay" },
        ),
    ),
    Match.tag(
      "RelayEnvironmentLinkProofExpiredError",
      "RelayAgentActivityPublishProofExpiredError",
      "RelayAgentActivityPublishProofInvalidError",
      () =>
        new ConnectionBlockedError({
          reason: "authentication",
          detail,
          i18nMessage,
          traceId,
          hop: "relay",
        }),
    ),
    Match.tag("RelayEnvironmentConnectNotAuthorizedError", (error) => {
      // A host swapping in a new tunnel leaves its allocation unready until
      // the tunnel is up, and nothing on the client changes when it is.
      if (error.reason === "managed_endpoint_allocation_not_ready") {
        return new ConnectionTransientError({
          reason: "endpoint-unavailable",
          detail,
          i18nMessage,
          traceId,
          hop: "tunnel",
          failureCause: "tunnel_pending",
        });
      }

      if (error.reason === "endpoint_provider_not_managed") {
        return new ConnectionBlockedError({
          reason: "permission",
          detail,
          i18nMessage,
          traceId,
          hop: "tunnel",
          failureCause: "tunnel_not_enabled",
        });
      }

      return new ConnectionBlockedError(
        error.reason === "environment_link_not_found"
          ? {
              reason: "permission",
              detail,
              i18nMessage,
              traceId,
              hop: "relay",
              failureCause: "not_linked",
            }
          : { reason: "permission", detail, i18nMessage, traceId, hop: "relay" },
      );
    }),
    Match.tag(
      "RelayEnvironmentLinkProofInvalidError",
      "RelayEnvironmentLinkLimitExceededError",
      () =>
        new ConnectionBlockedError({
          reason: "permission",
          detail,
          i18nMessage,
          traceId,
          hop: "relay",
        }),
    ),
    Match.tag(
      "RelayEnvironmentEndpointTimedOutError",
      () =>
        new ConnectionTransientError({
          reason: "timeout",
          detail,
          i18nMessage,
          traceId,
          hop: "tunnel",
          failureCause: "timeout",
        }),
    ),
    Match.tag("RelayEnvironmentEndpointUnavailableError", (error) => {
      const endpointFailure =
        error.endpointFailure ??
        (error.reason === "endpoint_response_invalid" ? "invalid_response" : undefined);

      const fields: TransientErrorFields = {
        reason: "endpoint-unavailable",
        detail,
        i18nMessage,
        traceId,
        // The tunnel carried the request when Winograd is what failed to answer.
        hop:
          endpointFailure === "origin_unreachable" || endpointFailure === "invalid_response"
            ? "server"
            : "tunnel",
        via: "relay",
      };

      const withCause = endpointFailure ? { ...fields, failureCause: endpointFailure } : fields;

      return new ConnectionTransientError(
        error.endpointStatus ? { ...withCause, httpStatus: error.endpointStatus } : withCause,
      );
    }),
    Match.tag(
      "RelayEnvironmentLinkUnavailableError",
      () =>
        new ConnectionTransientError({
          reason: "endpoint-unavailable",
          detail,
          i18nMessage,
          traceId,
          hop: "tunnel",
        }),
    ),
    Match.tag(
      "RelayEnvironmentLinkFailedError",
      "RelayInternalError",
      () =>
        new ConnectionTransientError({
          reason: "relay-unavailable",
          detail,
          i18nMessage,
          traceId,
          hop: "relay",
          failureCause: "relay_error",
        }),
    ),
    Match.exhaustive,
  );
}

export function mapManagedRelayError(error: ManagedRelayClientError): ConnectionAttemptError {
  return Match.value(error).pipe(
    Match.tag("ManagedRelayRequestFailedError", (error) => {
      if (error.relayError) {
        return relayProtectedError(error.relayError);
      }

      const fields: TransientErrorFields = {
        reason: "relay-unavailable",
        ...detailFromError(error),
        hop: "relay",
      };

      // A status means the relay answered, so this device did reach it.
      const withStatus: TransientErrorFields =
        error.status !== undefined
          ? { ...fields, httpStatus: error.status, failureCause: "relay_error" }
          : fields;

      return new ConnectionTransientError(
        error.traceId ? { ...withStatus, traceId: error.traceId } : withStatus,
      );
    }),
    Match.tag(
      "ManagedRelayRequestTimeoutError",
      (error) =>
        new ConnectionTransientError({
          reason: "timeout",
          ...detailFromError(error),
          hop: "relay",
        }),
    ),
    Match.tag(
      "ManagedRelayUrlInvalidError",
      (error) =>
        new ConnectionBlockedError({
          reason: "configuration",
          ...detailFromError(error),
          hop: "relay",
        }),
    ),
    Match.tag(
      "ManagedRelayAccessTokenScopesUnexpectedError",
      (error) =>
        new ConnectionBlockedError({
          reason: "permission",
          ...detailFromError(error),
          hop: "relay",
        }),
    ),
    Match.tag(
      "ManagedRelayDpopKeyLoadError",
      "ManagedRelayTokenProofCreationError",
      "ManagedRelayRequestProofCreationError",
      (error) =>
        new ConnectionBlockedError({
          reason: "authentication",
          ...detailFromError(error),
          hop: "device",
        }),
    ),
    Match.exhaustive,
  );
}

export function mapRemoteEnvironmentError(
  error: RemoteEnvironmentAuthError,
  connectionMethod: ClientConnectionMethod = "direct",
): ConnectionAttemptError {
  const withNetworkHint = (cause: { readonly message: string }) => {
    if (connectionMethod !== "relay") return detailFromError(cause);
    const text = errorI18nMessage(cause);

    return text === undefined
      ? { detail: `${cause.message} ${NETWORK_BLOCKING_HINT}` }
      : translatableDetail(...text, NETWORK_BLOCKING_HINT);
  };

  // Over T3 Connect the relay already reached the host, so a request that never
  // arrives was blocked between this device and the tunnel.
  const unreachableHop = connectionMethod === "relay" ? "tunnel" : "server";
  const via = connectionMethod === "relay" ? "relay" : "direct";

  return Match.value(error).pipe(
    Match.tag(
      "EnvironmentAuthInvalidError",
      (error) =>
        new ConnectionBlockedError({
          reason: "authentication",
          ...translatableDetail(msg("The environment credential is invalid.")),
          traceId: error.traceId,
          hop: "server",
          via,
        }),
    ),
    Match.tag(
      "EnvironmentScopeRequiredError",
      "EnvironmentOperationForbiddenError",
      (error) =>
        new ConnectionBlockedError({
          reason: "permission",
          ...translatableDetail(
            msg("The environment credential does not grant the required access."),
          ),
          traceId: error.traceId,
          hop: "server",
          via,
        }),
    ),
    Match.tag(
      "EnvironmentRequestInvalidError",
      (error) =>
        new ConnectionBlockedError({
          reason: "configuration",
          ...translatableDetail(msg("The environment rejected the authentication request.")),
          traceId: error.traceId,
          hop: "server",
          via,
        }),
    ),
    Match.tag(
      "EnvironmentResourceNotFoundError",
      (error) =>
        new ConnectionBlockedError({
          reason: "configuration",
          ...translatableDetail(msg("The environment endpoint could not be found.")),
          traceId: error.traceId,
          hop: "server",
          via,
        }),
    ),
    Match.tag(
      "RemoteEnvironmentAuthTimeoutError",
      (error) =>
        new ConnectionTransientError({
          reason: "timeout",
          ...withNetworkHint(error),
          hop: unreachableHop,
          via,
        }),
    ),
    Match.tag(
      "RemoteEnvironmentAuthFetchError",
      (error) =>
        new ConnectionTransientError({
          reason: "network",
          ...withNetworkHint(error),
          hop: unreachableHop,
          via,
        }),
    ),
    Match.tag(
      "EnvironmentConnectApprovalPendingError",
      (error) =>
        new ConnectionTransientError({
          reason: "approval-pending",
          ...translatableDetail(msg("This device is waiting for approval on the host.")),
          traceId: error.traceId,
          hop: "server",
          via,
          failureCause: "approval_pending",
        }),
    ),
    Match.tag(
      "EnvironmentInternalError",
      (error) =>
        new ConnectionTransientError({
          reason: "remote-unavailable",
          ...translatableDetail(msg("The environment could not authorize the connection.")),
          traceId: error.traceId,
          hop: "server",
          via,
        }),
    ),
    Match.tag(
      "RemoteEnvironmentAuthInvalidJsonError",
      "RemoteEnvironmentAuthUndeclaredStatusError",
      (error) =>
        new ConnectionTransientError({
          reason: "remote-unavailable",
          ...detailFromError(error),
          hop: "server",
          via,
        }),
    ),
    Match.exhaustive,
  );
}

/**
 * An older environment server reports a DPoP clock failure as the same generic
 * invalid-credential response as other failures, so keep the compatibility hint
 * cautious when the server omits the category.
 */
export function mapRemoteDpopEnvironmentError(
  error: RemoteEnvironmentAuthError,
  connectionMethod: "relay" | "direct" = "relay",
): ConnectionAttemptError {
  if (
    Predicate.isTagged(error, "EnvironmentAuthInvalidError") &&
    error.reason === "invalid_credential"
  ) {
    return new ConnectionBlockedError(
      error.dpopFailureReason === "time_window"
        ? {
            reason: "authentication",
            ...translatableDetail(
              ...dpopFailureText(
                msg("The environment credential is invalid."),
                error.dpopFailureReason,
              ),
            ),
            traceId: error.traceId,
            hop: "server",
            via: connectionMethod,
            failureCause: "clock_skew",
          }
        : {
            reason: "authentication",
            ...translatableDetail(
              ...dpopFailureText(
                msg("The environment credential is invalid."),
                error.dpopFailureReason,
              ),
            ),
            traceId: error.traceId,
            hop: "server",
            via: connectionMethod,
          },
    );
  }

  return mapRemoteEnvironmentError(error, connectionMethod);
}
