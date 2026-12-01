import type {
  DesktopLocalMirrorAccessCredentials,
  DesktopLocalMirrorAccessRequest,
  EnvironmentId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import type * as Types from "effect/Types";
import type { HttpClient } from "effect/http";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import type { PreparedConnection } from "../connection/model.ts";
import { environmentEndpointUrl } from "../environment/endpoint.ts";
import * as ManagedRelay from "../relay/managedRelay.ts";
import { executeAuthenticatedEnvironmentHttpRequest } from "./environmentHttpAuth.ts";

const TICKET_TIMEOUT_MS = 8_000;
const TICKET_REFRESH_MARGIN_MS = 30_000;

const SignDpopKeySchema = Schema.fromJsonString(
  Schema.Tuple([Schema.Literals(["GET", "PUT", "POST", "DELETE"]), Schema.String, Schema.String]),
);

const decodeSignDpopKey = Schema.decodeUnknownOption(SignDpopKeySchema);
const encodeSignDpopKey = Schema.encodeSync(SignDpopKeySchema);

const mintLocalMirrorTicket = Effect.fn("clientRuntime.state.mintLocalMirrorTicket")(function* (
  prepared: PreparedConnection,
) {
  const signer = yield* Effect.serviceOption(ManagedRelay.ManagedRelayDpopSigner);

  const remoteAuthorization = yield* Effect.serviceOption(
    RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization,
  );

  return yield* executeAuthenticatedEnvironmentHttpRequest({
    prepared,
    signer,
    remoteAuthorization,
    group: "auth",
    method: "POST",
    url: (urls) => urls.webSocketTicketFor({ params: { use: "local-mirror" } }),
    timeoutMs: TICKET_TIMEOUT_MS,
    request: ({ client, headers }) =>
      client.webSocketTicketFor({ headers, params: { use: "local-mirror" } }),
  });
});

/**
 * Brokers short-lived `local-mirror` scoped tickets (and per-request DPoP proofs when the
 * connection is DPoP-bound) from the renderer to the Desktop `UtilityProcess` sync engine.
 * Automatically re-mints when the prepared route changes across LAN / Tailscale / T3 Connect.
 */
export function createLocalMirrorAccessReader<R, E>(input: {
  readonly runtime: Atom.AtomRuntime<HttpClient.HttpClient | R, E>;
  readonly registry: AtomRegistry.AtomRegistry;
  readonly preparedConnectionAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<Option.Option<PreparedConnection>>;
}) {
  const accessAtom = Atom.family((environmentId: EnvironmentId) =>
    input.runtime
      .atom((get) => {
        const prepared = Option.getOrNull(get(input.preparedConnectionAtom(environmentId)));

        if (prepared === null) return Effect.never;

        if (prepared.httpAuthorization === null) return Effect.succeed(null);

        const isDpop = Predicate.isTagged(prepared.httpAuthorization, "Dpop");

        return mintLocalMirrorTicket(prepared).pipe(
          Effect.map((ticket) => ({
            httpBaseUrl: prepared.httpBaseUrl,
            ticket: Redacted.value(ticket.ticket),
            expiresAtMillis: DateTime.toEpochMillis(ticket.expiresAt),
            isDpop,
          })),
        );
      })
      .pipe(Atom.setIdleTTL(60_000), Atom.withLabel(`local-mirror-access:${environmentId}`)),
  );

  const signDpopAtom = Atom.family((key: string) =>
    input.runtime.atom(() => {
      const parsed = decodeSignDpopKey(key);

      if (Option.isNone(parsed)) return Effect.undefined;

      const [method, url, accessToken] = parsed.value;

      return Effect.gen(function* () {
        const signer = yield* Effect.serviceOption(ManagedRelay.ManagedRelayDpopSigner);

        if (Option.isNone(signer)) return undefined;

        return yield* signer.value
          .createProof({ method, url, accessToken })
          .pipe(Effect.orElseSucceed(() => undefined));
      });
    }),
  );

  return (
    request: Pick<DesktopLocalMirrorAccessRequest, "environmentId" | "method" | "path">,
  ): Promise<DesktopLocalMirrorAccessCredentials | null> =>
    Effect.runPromise(
      Effect.gen(function* () {
        const atom = accessAtom(request.environmentId);
        const current = input.registry.get(atom);
        const now = yield* Clock.currentTimeMillis;

        const reusable =
          AsyncResult.isSuccess(current) &&
          current.value !== null &&
          current.value.expiresAtMillis - now > TICKET_REFRESH_MARGIN_MS;

        if (!reusable && !current.waiting) input.registry.refresh(atom);

        const access = yield* AtomRegistry.getResult(input.registry, atom, {
          suspendOnWaiting: true,
        });

        if (access === null) return null;

        let dpopProof: string | undefined;

        if (access.isDpop && request.path !== undefined) {
          const httpMethod =
            request.method === "PUT" || request.method === "POST" || request.method === "DELETE"
              ? request.method
              : "GET";

          const targetUrl = environmentEndpointUrl(access.httpBaseUrl, request.path);

          dpopProof = yield* AtomRegistry.getResult(
            input.registry,
            signDpopAtom(encodeSignDpopKey([httpMethod, targetUrl, access.ticket])),
            { suspendOnWaiting: true },
          );
        }

        const credentials: Types.Mutable<DesktopLocalMirrorAccessCredentials> = {
          httpBaseUrl: access.httpBaseUrl,
          ticket: access.ticket,
          expiresAtMillis: access.expiresAtMillis,
        };

        if (dpopProof !== undefined) {
          credentials.dpopProof = dpopProof;
        }

        return credentials;
      }).pipe(
        Effect.timeout("10 seconds"),
        Effect.orElseSucceed(() => null),
      ),
    );
}
