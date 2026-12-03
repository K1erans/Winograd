import {
  AuthFilesystemWriteScope,
  sessionGrantsScope,
  type AuthSessionState,
  type DesktopLocalMirrorAccessCredentials,
  type DesktopLocalMirrorAccessRequest,
  type DesktopLocalMirrorRouteUpdateInput,
  type EnvironmentId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import type { HttpClient } from "effect/http";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import type { PreparedConnection } from "../connection/model.ts";
import { environmentEndpointUrl } from "../environment/endpoint.ts";
import * as ManagedRelay from "../relay/managedRelay.ts";
import { executeAuthenticatedEnvironmentHttpRequest } from "./environmentHttpAuth.ts";
import { sessionDeniesScope } from "./session.ts";

type AccessAtoms = {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly preparedConnectionAtom: (
    id: EnvironmentId,
  ) => Atom.Atom<Option.Option<PreparedConnection>>;
  readonly sessionStateAtom?: (
    id: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<AuthSessionState, unknown>>;
};

const readOnlyOf = (res: AsyncResult.AsyncResult<AuthSessionState, unknown>): boolean | undefined =>
  sessionDeniesScope(res, AuthFilesystemWriteScope)
    ? true
    : Predicate.isTagged(res, "Success")
      ? !sessionGrantsScope(res.value, AuthFilesystemWriteScope)
      : undefined;

/** Brokers short-lived `local-mirror` tickets and per-request DPoP proofs to the Desktop sync engine. */
export function createLocalMirrorAccessReader<R, E>(
  input: AccessAtoms & { readonly runtime: Atom.AtomRuntime<HttpClient.HttpClient | R, E> },
) {
  const accessAtom = Atom.family((envId: EnvironmentId) =>
    input.runtime
      .atom((get) => {
        const p = Option.getOrNull(get(input.preparedConnectionAtom(envId)));

        if (p === null) return Effect.never;

        if (p.httpAuthorization === null) return Effect.succeed(null);

        return Effect.gen(function* () {
          const t = yield* executeAuthenticatedEnvironmentHttpRequest({
            prepared: p,
            signer: yield* Effect.serviceOption(ManagedRelay.ManagedRelayDpopSigner),
            remoteAuthorization: yield* Effect.serviceOption(
              RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization,
            ),
            group: "auth",
            method: "POST",
            url: (urls) => urls.webSocketTicketFor({ params: { use: "local-mirror" } }),
            timeoutMs: 8_000,
            request: ({ client, headers }) =>
              client.webSocketTicketFor({ headers, params: { use: "local-mirror" } }),
          });

          return {
            httpBaseUrl: p.httpBaseUrl,
            environmentId: p.descriptor?.environmentId ?? p.environmentId,
            ticket: Redacted.value(t.ticket),
            expiresAtMillis: DateTime.toEpochMillis(t.expiresAt),
            isDpop: Predicate.isTagged(p.httpAuthorization, "Dpop"),
          };
        });
      })
      .pipe(Atom.setIdleTTL(60_000), Atom.withLabel(`local-mirror-access:${envId}`)),
  );

  return (
    req: Pick<
      DesktopLocalMirrorAccessRequest,
      "environmentId" | "method" | "path" | "forceRefresh"
    >,
  ): Promise<DesktopLocalMirrorAccessCredentials | null> =>
    Effect.runPromise(
      Effect.gen(function* () {
        const atom = accessAtom(req.environmentId);
        const cur = input.registry.get(atom);
        const now = yield* Clock.currentTimeMillis;

        const fresh =
          req.forceRefresh !== true &&
          AsyncResult.isSuccess(cur) &&
          cur.value !== null &&
          cur.value.expiresAtMillis - now > 30_000;

        if (!fresh && !cur.waiting) input.registry.refresh(atom);

        const access = yield* AtomRegistry.getResult(input.registry, atom, {
          suspendOnWaiting: true,
        });

        if (access === null) return null;

        let dpopProof: string | undefined;

        if (access.isDpop && req.path !== undefined) {
          const ctx = yield* AtomRegistry.getResult(input.registry, input.runtime, {
            suspendOnWaiting: true,
          });

          const signer = yield* Effect.serviceOption(ManagedRelay.ManagedRelayDpopSigner).pipe(
            Effect.provide(ctx),
          );

          if (Option.isSome(signer)) {
            const method =
              req.method === "PUT" || req.method === "POST" || req.method === "DELETE"
                ? req.method
                : "GET";

            dpopProof = yield* signer.value
              .createProof({
                method,
                url: environmentEndpointUrl(access.httpBaseUrl, req.path),
                accessToken: access.ticket,
              })
              .pipe(Effect.orElseSucceed(() => undefined));
          }
        }

        const readOnly = input.sessionStateAtom
          ? readOnlyOf(input.registry.get(input.sessionStateAtom(req.environmentId)))
          : undefined;

        return {
          httpBaseUrl: access.httpBaseUrl,
          ticket: access.ticket,
          expiresAtMillis: access.expiresAtMillis,
          environmentId: access.environmentId,
          ...(dpopProof !== undefined && { dpopProof }),
          ...(readOnly !== undefined && { readOnly }),
        };
      }).pipe(
        Effect.timeout("10 seconds"),
        Effect.orElseSucceed(() => null),
      ),
    );
}

/** Pushes deduplicated LAN <-> Tailscale <-> T3 Connect route & write-scope updates to Desktop main. */
export function createLocalMirrorRouteWatcher(
  input: AccessAtoms & {
    readonly onRouteChange: (update: DesktopLocalMirrorRouteUpdateInput) => void;
  },
) {
  const watched = new Map<EnvironmentId, () => void>();

  const watchEnvironment = (environmentId: EnvironmentId) => {
    if (watched.has(environmentId)) return;
    const pAtom = input.preparedConnectionAtom(environmentId);
    const sAtom = input.sessionStateAtom?.(environmentId);
    let lastSig: string | null = null;

    const emit = () => {
      const prep = Option.getOrNull(input.registry.get(pAtom));
      const readOnly = sAtom ? readOnlyOf(input.registry.get(sAtom)) : undefined;

      const verifiedEnvironmentId = prep
        ? (prep.descriptor?.environmentId ?? prep.environmentId)
        : undefined;

      const sig = `${prep?.httpBaseUrl ?? ""}\0${verifiedEnvironmentId ?? ""}\0${String(readOnly ?? "")}`;

      if (sig === lastSig) return;
      lastSig = sig;
      input.onRouteChange({
        environmentId,
        httpBaseUrl: prep?.httpBaseUrl ?? null,
        ...(verifiedEnvironmentId !== undefined && { verifiedEnvironmentId }),
        ...(readOnly !== undefined && { readOnly }),
      });
    };

    const stops = [
      input.registry.subscribe(pAtom, emit, { immediate: true }),
      ...(sAtom ? [input.registry.subscribe(sAtom, emit)] : []),
    ];

    watched.set(environmentId, () => stops.forEach((s) => s()));
  };

  const unwatchEnvironment = (id: EnvironmentId) => {
    watched.get(id)?.();
    watched.delete(id);
  };

  return {
    watchEnvironment,
    unwatchEnvironment,
    syncWatchedEnvironments: (ids: ReadonlySet<EnvironmentId>) => {
      for (const id of ids) watchEnvironment(id);

      for (const id of watched.keys()) if (!ids.has(id)) unwatchEnvironment(id);
    },
    dispose: () => {
      for (const stop of watched.values()) stop();
      watched.clear();
    },
  };
}
