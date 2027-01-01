import { describe, expect, it } from "@effect/vitest";
import {
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  type AuthSessionState,
} from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { DesktopLocalMirrorRouteUpdateInput } from "@t3tools/contracts/ipc";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import * as Auth from "../authorization/service.ts";
import {
  BearerConnectionTarget,
  type PreparedConnection,
  type PreparedHttpAuthorization,
} from "../connection/model.ts";
import * as Relay from "../relay/managedRelay.ts";
import {
  createLocalMirrorAccessReader,
  createLocalMirrorRouteWatcher,
} from "./localMirrorAccess.ts";

const ENV = EnvironmentId.make("environment-1");
const HttpAuth = Data.taggedEnum<PreparedHttpAuthorization>();

const prep = (
  url: string,
  httpAuthorization: PreparedHttpAuthorization = HttpAuth.Bearer({ token: "tok" }),
): PreparedConnection => ({
  environmentId: ENV,
  label: "Remote",
  httpBaseUrl: url,
  socketUrl: `${url.replace(/^http/, "ws")}/ws`,
  httpAuthorization,
  target: new BearerConnectionTarget({ environmentId: ENV, label: "Remote", connectionId: "c1" }),
});

const sess = (
  ...permissions: Array<typeof AuthFilesystemReadScope | typeof AuthFilesystemWriteScope>
): AuthSessionState => ({
  authenticated: true,
  auth: {
    policy: "remote-reachable",
    bootstrapMethods: ["one-time-token"],
    sessionMethods: ["bearer-access-token"],
    sessionCookieName: "t3_session",
  },
  scopes: [],
  permissions,
});

describe("localMirrorAccess", () => {
  it.live(
    "caches tickets, honors forceRefresh, propagates readOnly, mints fresh DPoP proofs, and pushes route transitions",
    () =>
      Effect.gen(function* () {
        const prepared = Atom.make(Option.some(prep("https://lan.example.test")));

        const session = Atom.make<AsyncResult.AsyncResult<AuthSessionState, unknown>>(
          AsyncResult.success(sess(AuthFilesystemReadScope)),
        );

        let [mints, n] = [0, 0];

        const client = HttpClient.make((req) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              req,
              Response.json({ ticket: `t-${++mints}`, expiresAt: "2999-01-01T00:00:00.000Z" }),
            ),
          ),
        );

        const registry = AtomRegistry.make();
        yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));

        const read = createLocalMirrorAccessReader({
          runtime: Atom.runtime(Layer.succeed(HttpClient.HttpClient, client)),
          registry,
          preparedConnectionAtom: () => prepared,
          sessionStateAtom: () => session,
        });

        const get = (
          path: string,
          extra?: { method?: "GET" | "POST" | "PUT"; forceRefresh?: boolean },
        ) =>
          Effect.promise(() =>
            read({ environmentId: ENV, method: extra?.method ?? "GET", path, ...extra }),
          );

        const a = yield* get("/api/local-mirror/pack");
        const b = yield* get("/api/local-mirror/file");
        const c = yield* get("/api/local-mirror/manifest", { method: "POST", forceRefresh: true });
        expect([a?.ticket, a?.readOnly, b?.ticket, c?.ticket, mints]).toEqual([
          "t-1",
          true,
          "t-1",
          "t-2",
          2,
        ]);

        registry.set(
          session,
          AsyncResult.success(sess(AuthFilesystemReadScope, AuthFilesystemWriteScope)),
        );
        expect((yield* get("/api/local-mirror/file", { method: "PUT" }))?.readOnly).toBe(false);

        const dpopAuth = HttpAuth.Dpop({
          accessToken: "dtok",
          expiresAtEpochMs: Date.parse("2999-01-01T00:00:00.000Z"),
        });

        const relayPrep = prep("https://relay.example.test", dpopAuth);
        const die = () => Effect.die("unexpected");

        const dpopLayer = Layer.mergeAll(
          Layer.succeed(HttpClient.HttpClient, client),
          Layer.succeed(
            Relay.ManagedRelayDpopSigner,
            Relay.ManagedRelayDpopSigner.of({
              thumbprint: Effect.succeed("th"),
              createProof: (p) =>
                Effect.sync(() => `jti-${++n}:${p.method}:${p.url}:${p.accessToken ?? ""}`),
            }),
          ),
          Layer.succeed(
            Auth.RemoteEnvironmentAuthorization,
            Auth.RemoteEnvironmentAuthorization.of({
              authorizeBearer: die,
              authorizeDpop: die,
              authorizeDirectDpop: die,
              authorizeDirectDpopHttp: die,
              authorizeDpopHttp: () =>
                Effect.succeed({ ...relayPrep, httpAuthorization: dpopAuth }),
              rememberCheckedDescriptor: () => Effect.void,
              renewDpopBeforeExpiry: die,
            }),
          ),
        );

        const readDpop = createLocalMirrorAccessReader({
          runtime: Atom.runtime(dpopLayer),
          registry,
          preparedConnectionAtom: () => Atom.make(Option.some(relayPrep)),
        });

        const getDpop = () =>
          Effect.promise(() =>
            readDpop({ environmentId: ENV, method: "GET", path: "/api/local-mirror/file" }),
          );

        const [d1, d2] = [yield* getDpop(), yield* getDpop()];
        expect([d1?.dpopProof, d2?.dpopProof]).toEqual([
          `jti-2:GET:https://relay.example.test/api/local-mirror/file:${d1?.ticket}`,
          `jti-3:GET:https://relay.example.test/api/local-mirror/file:${d2?.ticket}`,
        ]);

        const updates: DesktopLocalMirrorRouteUpdateInput[] = [];

        const watcher = createLocalMirrorRouteWatcher({
          registry,
          preparedConnectionAtom: () => prepared,
          sessionStateAtom: () => session,
          onRouteChange: (u) => updates.push(u),
        });

        yield* Effect.addFinalizer(() => Effect.sync(() => watcher.dispose()));
        watcher.watchEnvironment(ENV);
        registry.set(prepared, Option.some(prep("https://box.tailnet.ts.net")));
        registry.set(prepared, Option.none());
        registry.set(prepared, Option.some(prep("https://relay.t3.codes/env/abc")));
        registry.set(session, AsyncResult.success(sess(AuthFilesystemReadScope)));
        expect(updates.map((u) => [u.httpBaseUrl, u.readOnly])).toEqual([
          ["https://lan.example.test", false],
          ["https://box.tailnet.ts.net", false],
          [null, false],
          ["https://relay.t3.codes/env/abc", false],
          ["https://relay.t3.codes/env/abc", true],
        ]);
      }),
  );
});
