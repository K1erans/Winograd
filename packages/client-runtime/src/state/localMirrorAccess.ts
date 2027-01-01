import {
  AuthFilesystemWriteScope,
  type AuthSessionState,
  sessionGrantsScope,
} from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  DesktopLocalMirrorAccessCredentials,
  DesktopLocalMirrorAccessRequest,
  DesktopLocalMirrorRouteUpdateInput,
} from "@t3tools/contracts/ipc";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import type * as HttpClient from "effect/http/HttpClient";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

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
  i: AccessAtoms & { readonly runtime: Atom.AtomRuntime<HttpClient.HttpClient | R, E> },
) {
  const accessAtom = Atom.family((envId: EnvironmentId) =>
    i.runtime
      .atom((get) => {
        const p = Option.getOrNull(get(i.preparedConnectionAtom(envId)));

        if (p === null) return Effect.never;

        if (p.httpAuthorization === null) return Effect.succeed(null);

        return Effect.gen(function* () {
          const signer = yield* Effect.serviceOption(ManagedRelay.ManagedRelayDpopSigner);

          const remoteAuthorization = yield* Effect.serviceOption(
            RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization,
          );

          const params = { use: "local-mirror" as const };

          const t = yield* executeAuthenticatedEnvironmentHttpRequest({
            prepared: p,
            signer,
            remoteAuthorization,
            group: "auth",
            method: "POST",
            url: (urls) => urls.webSocketTicketFor({ params }),
            timeoutMs: 8_000,
            request: ({ client, headers }) => client.webSocketTicketFor({ headers, params }),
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
        const cur = i.registry.get(atom);
        const now = yield* Clock.currentTimeMillis;

        const fresh =
          req.forceRefresh !== true &&
          AsyncResult.isSuccess(cur) &&
          cur.value !== null &&
          cur.value.expiresAtMillis - now > 30_000;

        if (!fresh && !cur.waiting) i.registry.refresh(atom);
        const access = yield* AtomRegistry.getResult(i.registry, atom, { suspendOnWaiting: true });

        if (access === null) return null;
        let dpopProof: string | undefined;

        if (access.isDpop && req.path !== undefined) {
          const ctx = yield* AtomRegistry.getResult(i.registry, i.runtime, {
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

            const url = environmentEndpointUrl(access.httpBaseUrl, req.path);
            dpopProof = yield* signer.value
              .createProof({ method, url, accessToken: access.ticket })
              .pipe(Effect.orElseSucceed(() => undefined));
          }
        }

        const readOnly = i.sessionStateAtom
          ? readOnlyOf(i.registry.get(i.sessionStateAtom(req.environmentId)))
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
  i: AccessAtoms & {
    readonly onRouteChange: (update: DesktopLocalMirrorRouteUpdateInput) => void;
  },
) {
  const watched = new Map<EnvironmentId, () => void>();

  const watchEnvironment = (environmentId: EnvironmentId) => {
    if (watched.has(environmentId)) return;

    const [pAtom, sAtom] = [
      i.preparedConnectionAtom(environmentId),
      i.sessionStateAtom?.(environmentId),
    ];

    let lastSig: string | null = null;

    const emit = () => {
      const prep = Option.getOrNull(i.registry.get(pAtom));
      const readOnly = sAtom ? readOnlyOf(i.registry.get(sAtom)) : undefined;

      const verifiedEnvironmentId = prep
        ? (prep.descriptor?.environmentId ?? prep.environmentId)
        : undefined;

      const sig = `${prep?.httpBaseUrl ?? ""}\0${verifiedEnvironmentId ?? ""}\0${String(readOnly ?? "")}`;

      if (sig === lastSig) return;
      lastSig = sig;
      i.onRouteChange({
        environmentId,
        httpBaseUrl: prep?.httpBaseUrl ?? null,
        ...(verifiedEnvironmentId !== undefined && { verifiedEnvironmentId }),
        ...(readOnly !== undefined && { readOnly }),
      });
    };

    const stops = [
      i.registry.subscribe(pAtom, emit, { immediate: true }),
      ...(sAtom ? [i.registry.subscribe(sAtom, emit)] : []),
    ];

    watched.set(environmentId, () => stops.forEach((s) => s()));
  };

  const unwatchEnvironment = (id: EnvironmentId) => (watched.get(id)?.(), watched.delete(id));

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
