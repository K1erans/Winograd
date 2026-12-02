import { describe, expect, it } from "@effect/vitest";
import {
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  EnvironmentId,
  type AuthSessionState,
  type DesktopLocalMirrorRouteUpdateInput,
} from "@t3tools/contracts";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { HttpClient, HttpClientResponse } from "effect/http";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import {
  BearerConnectionTarget,
  type PreparedConnection,
  type PreparedHttpAuthorization,
} from "../connection/model.ts";
import * as ManagedRelay from "../relay/managedRelay.ts";
import {
  createLocalMirrorAccessReader,
  createLocalMirrorRouteWatcher,
} from "./localMirrorAccess.ts";

const ENVIRONMENT_ID = EnvironmentId.make("environment-1");
const HttpAuthorization = Data.taggedEnum<PreparedHttpAuthorization>();

function makePrepared(httpBaseUrl: string): PreparedConnection {
  return {
    environmentId: ENVIRONMENT_ID,
    label: "Remote environment",
    httpBaseUrl,
    socketUrl: `${httpBaseUrl.replace(/^http/, "ws")}/ws`,
    httpAuthorization: HttpAuthorization.Bearer({ token: "token" }),
    target: new BearerConnectionTarget({
      environmentId: ENVIRONMENT_ID,
      label: "Remote environment",
      connectionId: "connection-1",
    }),
  };
}

function makeSessionState(
  scopes: ReadonlyArray<typeof AuthFilesystemReadScope | typeof AuthFilesystemWriteScope>,
): AuthSessionState {
  return {
    authenticated: true,
    auth: {
      policy: "remote-reachable",
      bootstrapMethods: ["one-time-token"],
      sessionMethods: ["bearer-access-token"],
      sessionCookieName: "t3_session",
    },
    scopes: [],
    permissions: [...scopes],
  };
}

describe("localMirrorAccess", () => {
  it.live(
    "propagates readOnly, environmentId, and honors forceRefresh for 5-min ticket rotation",
    () =>
      Effect.gen(function* () {
        const prepared = Atom.make(Option.some(makePrepared("https://lan.example.test")));

        const session = Atom.make<AsyncResult.AsyncResult<AuthSessionState, unknown>>(
          AsyncResult.success(makeSessionState([AuthFilesystemReadScope])),
        );

        let mintCount = 0;

        const client = HttpClient.make((request) => {
          mintCount += 1;

          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({
                ticket: `mirror-ticket-${mintCount}`,
                expiresAt: "2999-01-01T00:00:00.000Z",
              }),
            ),
          );
        });

        const registry = AtomRegistry.make();
        yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));

        const read = createLocalMirrorAccessReader({
          runtime: Atom.runtime(Layer.succeed(HttpClient.HttpClient, client)),
          registry,
          preparedConnectionAtom: () => prepared,
          sessionStateAtom: () => session,
        });

        const first = yield* Effect.promise(() =>
          read({ environmentId: ENVIRONMENT_ID, method: "GET", path: "/api/local-mirror/pack" }),
        );

        expect(first).not.toBeNull();
        expect(first?.ticket).toBe("mirror-ticket-1");
        expect(first?.environmentId).toBe(ENVIRONMENT_ID);
        expect(first?.readOnly).toBe(true);

        // Cached ticket reused when forceRefresh is omitted
        const cached = yield* Effect.promise(() =>
          read({ environmentId: ENVIRONMENT_ID, method: "GET", path: "/api/local-mirror/file" }),
        );

        expect(cached?.ticket).toBe("mirror-ticket-1");
        expect(mintCount).toBe(1);

        // forceRefresh mints a fresh ticket immediately
        const refreshed = yield* Effect.promise(() =>
          read({
            environmentId: ENVIRONMENT_ID,
            method: "POST",
            path: "/api/local-mirror/manifest",
            forceRefresh: true,
          }),
        );

        expect(refreshed?.ticket).toBe("mirror-ticket-2");
        expect(mintCount).toBe(2);

        // Upgrading session scopes to include filesystem:write clears readOnly
        registry.set(
          session,
          AsyncResult.success(
            makeSessionState([AuthFilesystemReadScope, AuthFilesystemWriteScope]),
          ),
        );

        const writable = yield* Effect.promise(() =>
          read({ environmentId: ENVIRONMENT_ID, method: "PUT", path: "/api/local-mirror/file" }),
        );

        expect(writable?.readOnly).toBe(false);
      }),
  );

  it.live("mints a fresh DPoP proof on consecutive requests to the same route and ticket", () =>
    Effect.gen(function* () {
      const preparedDpop: PreparedConnection = {
        ...makePrepared("https://relay.example.test"),
        httpAuthorization: HttpAuthorization.Dpop({
          accessToken: "dpop-access-token",
          expiresAtEpochMs: Date.parse("2999-01-01T00:00:00.000Z"),
        }),
      };

      const prepared = Atom.make(Option.some(preparedDpop));
      let proofCounter = 0;

      const signer = ManagedRelay.ManagedRelayDpopSigner.of({
        thumbprint: Effect.succeed("test-thumbprint"),
        createProof: (proofInput) =>
          Effect.sync(() => {
            proofCounter += 1;

            return `dpop-proof-jti-${proofCounter}:${proofInput.method}:${proofInput.url}:${proofInput.accessToken ?? ""}`;
          }),
      });

      const remoteAuthorization = RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization.of({
        authorizeBearer: () => Effect.die("Unexpected bearer authorization."),
        authorizeDpop: () => Effect.die("Unexpected DPoP socket authorization."),
        authorizeDirectDpop: () => Effect.die("Unexpected direct DPoP socket authorization."),
        authorizeDirectDpopHttp: () => Effect.die("Unexpected direct DPoP HTTP authorization."),
        authorizeDpopHttp: () =>
          Effect.succeed({
            environmentId: ENVIRONMENT_ID,
            label: "Remote environment",
            httpBaseUrl: "https://relay.example.test",
            httpAuthorization: {
              _tag: "Dpop" as const,
              accessToken: "dpop-access-token",
              expiresAtEpochMs: Date.parse("2999-01-01T00:00:00.000Z"),
            },
          }),
        rememberCheckedDescriptor: () => Effect.void,
        renewDpopBeforeExpiry: () => Effect.die("Unexpected renewal."),
      });

      const client = HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            Response.json({
              ticket: "dpop-mirror-ticket-1",
              expiresAt: "2999-01-01T00:00:00.000Z",
            }),
          ),
        ),
      );

      const registry = AtomRegistry.make();
      yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));

      const read = createLocalMirrorAccessReader({
        runtime: Atom.runtime(
          Layer.mergeAll(
            Layer.succeed(HttpClient.HttpClient, client),
            Layer.succeed(ManagedRelay.ManagedRelayDpopSigner, signer),
            Layer.succeed(
              RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization,
              remoteAuthorization,
            ),
          ),
        ),
        registry,
        preparedConnectionAtom: () => prepared,
      });

      const first = yield* Effect.promise(() =>
        read({ environmentId: ENVIRONMENT_ID, method: "GET", path: "/api/local-mirror/file" }),
      );

      const second = yield* Effect.promise(() =>
        read({ environmentId: ENVIRONMENT_ID, method: "GET", path: "/api/local-mirror/file" }),
      );

      expect(first?.ticket).toBe("dpop-mirror-ticket-1");
      expect(second?.ticket).toBe("dpop-mirror-ticket-1");
      expect(first?.dpopProof).toBe(
        "dpop-proof-jti-2:GET:https://relay.example.test/api/local-mirror/file:dpop-mirror-ticket-1",
      );
      expect(second?.dpopProof).toBe(
        "dpop-proof-jti-3:GET:https://relay.example.test/api/local-mirror/file:dpop-mirror-ticket-1",
      );
      expect(first?.dpopProof).not.toBe(second?.dpopProof);
    }),
  );

  it.effect("pushes deduplicated route and read-only scope transitions to Desktop main", () =>
    Effect.gen(function* () {
      const prepared = Atom.make(Option.some(makePrepared("http://192.168.1.50:3773")));

      const session = Atom.make<AsyncResult.AsyncResult<AuthSessionState, unknown>>(
        AsyncResult.success(makeSessionState([AuthFilesystemReadScope, AuthFilesystemWriteScope])),
      );

      const registry = AtomRegistry.make();
      yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));

      const updates: DesktopLocalMirrorRouteUpdateInput[] = [];

      const watcher = createLocalMirrorRouteWatcher({
        registry,
        preparedConnectionAtom: () => prepared,
        sessionStateAtom: () => session,
        onRouteChange: (update) => {
          updates.push(update);
        },
      });

      yield* Effect.addFinalizer(() => Effect.sync(() => watcher.dispose()));

      watcher.watchEnvironment(ENVIRONMENT_ID);

      // Initial emit on subscribe
      expect(updates).toEqual([
        {
          environmentId: ENVIRONMENT_ID,
          httpBaseUrl: "http://192.168.1.50:3773",
          verifiedEnvironmentId: ENVIRONMENT_ID,
          readOnly: false,
        },
      ]);

      // Switch to Tailscale HTTPS
      registry.set(prepared, Option.some(makePrepared("https://box.tailnet.ts.net")));

      // Drop offline
      registry.set(prepared, Option.none());

      // Reconnect over T3 Connect HTTPS and narrow to read-only
      registry.set(prepared, Option.some(makePrepared("https://relay.t3.codes/env/abc")));
      registry.set(session, AsyncResult.success(makeSessionState([AuthFilesystemReadScope])));

      expect(updates).toEqual([
        {
          environmentId: ENVIRONMENT_ID,
          httpBaseUrl: "http://192.168.1.50:3773",
          verifiedEnvironmentId: ENVIRONMENT_ID,
          readOnly: false,
        },
        {
          environmentId: ENVIRONMENT_ID,
          httpBaseUrl: "https://box.tailnet.ts.net",
          verifiedEnvironmentId: ENVIRONMENT_ID,
          readOnly: false,
        },
        {
          environmentId: ENVIRONMENT_ID,
          httpBaseUrl: null,
          readOnly: false,
        },
        {
          environmentId: ENVIRONMENT_ID,
          httpBaseUrl: "https://relay.t3.codes/env/abc",
          verifiedEnvironmentId: ENVIRONMENT_ID,
          readOnly: false,
        },
        {
          environmentId: ENVIRONMENT_ID,
          httpBaseUrl: "https://relay.t3.codes/env/abc",
          verifiedEnvironmentId: ENVIRONMENT_ID,
          readOnly: true,
        },
      ]);
    }),
  );
});
