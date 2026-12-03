import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as C from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Etag from "effect/http/Etag";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerRespondable from "effect/http/HttpServerRespondable";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { isRequestOverTls } from "../requestUrl.ts";
import { makeDpopKey } from "./dpop.testkit.ts";
import * as EnvironmentAuth from "./EnvironmentAuth.ts";
import * as AuthHttp from "./http.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";
import * as SessionStore from "./SessionStore.ts";

const BOOTSTRAP = "desktop-bootstrap-token-for-local-mirror";
const decTok = Schema.decodeUnknownSync(Schema.Struct({ access_token: Schema.String }));

const decTk = Schema.decodeUnknownSync(
  Schema.Struct({ ticket: Schema.String, expiresAt: Schema.String }),
);

const META = { label: "Local Mirror Test", deviceType: "desktop" as const, os: "linux" };

const makeAuthLayer = (prefix = "t3-lm-auth-") =>
  Layer.empty.pipe(
    Layer.provideMerge(EnvironmentAuth.layer),
    Layer.provideMerge(ManagedPolicy.layerTest()),
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provideMerge(ServerSecretStore.layer),
    Layer.provideMerge(ServerEnvironment.layerIdentity),
    Layer.provideMerge(
      Layer.effect(
        ServerConfig.ServerConfig,
        Effect.map(ServerConfig.ServerConfig, (c) => ({
          ...c,
          mode: "desktop" as const,
          desktopBootstrapToken: BOOTSTRAP,
        })),
      ).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix }))),
    ),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

const mkReq = (input: {
  readonly method?: string;
  readonly url: string;
  readonly headers?: Record<string, string> | undefined;
  readonly protocol?: "http" | "https" | undefined;
  readonly remoteAddress?: string | undefined;
  readonly encrypted?: boolean | undefined;
}): HttpServerRequest.HttpServerRequest =>
  // SAFETY: authentication reads method, url, protocol, cookies, headers, and Node socket metadata.
  ({
    method: input.method ?? "GET",
    url: input.url,
    originalUrl: input.url,
    protocol: input.protocol ?? "http",
    cookies: {},
    headers: { host: "192.168.1.50:3773", ...input.headers },
    source: {
      socket: input.encrypted
        ? { remoteAddress: input.remoteAddress ?? "127.0.0.1", encrypted: true }
        : { remoteAddress: input.remoteAddress ?? "127.0.0.1" },
    },
    modify(p: { readonly protocol?: string }) {
      return mkReq({ ...input, protocol: p.protocol === "https" ? "https" : "http" });
    },
  }) as never;

describe("local-mirror auth scopes & TLS trust", () => {
  it("gates reads/writes on filesystem scopes and trusts X-Forwarded-Proto only from loopback (Audit 1 M1)", () => {
    for (const op of [
      "pack",
      "worktreeDelta",
      "manifest",
      "readFile",
      "watch",
    ] as const satisfies readonly C.LocalMirrorOperation[]) {
      expect(C.localMirrorRequiredScope(op)).toBe(C.AuthFilesystemReadScope);
      expect(C.LOCAL_MIRROR_REQUIRED_SCOPES[op]).not.toBe(C.AuthTerminalOperateScope);
    }

    for (const op of [
      "writeFile",
      "deleteFile",
      "applyOps",
    ] as const satisfies readonly C.LocalMirrorOperation[]) {
      expect(C.localMirrorRequiredScope(op)).toBe(C.AuthFilesystemWriteScope);
      expect(C.LOCAL_MIRROR_REQUIRED_SCOPES[op]).not.toBe(C.AuthTerminalOperateScope);
    }

    const tls = (remoteAddress: string, headers?: Record<string, string>, encrypted?: boolean) =>
      isRequestOverTls(mkReq({ url: "/x", remoteAddress, headers, encrypted }));

    const xfp = { "x-forwarded-proto": "https" };
    expect([
      tls("192.168.1.99", xfp),
      tls("10.0.0.5", xfp),
      tls("127.0.0.1", xfp),
      tls("::ffff:127.0.0.1", xfp),
      tls("::1", xfp),
      tls("192.168.1.99", undefined, true),
    ]).toEqual([false, false, true, true, true, true]);
  });
});

describe("local-mirror ticket minting and verification", () => {
  it.effect(
    "enforces scopes, 5-min TTL, audience isolation, DPoP binding, and TLS downgrade protection",
    () =>
      Effect.gen(function* () {
        const auth = yield* EnvironmentAuth.EnvironmentAuth;
        const sessions = yield* SessionStore.SessionStore;

        const checkReq = (op: C.LocalMirrorOperation, req: HttpServerRequest.HttpServerRequest) =>
          AuthHttp.authenticateLocalMirrorRequest(op).pipe(
            Effect.provideService(HttpServerRequest.HttpServerRequest, req),
          );

        const failTag = (
          req: HttpServerRequest.HttpServerRequest,
          use: "local-mirror" | "rpc" | "media" = "local-mirror",
        ) =>
          Effect.flip(auth.authenticateWebSocketUpgrade(req, use)).pipe(Effect.map((e) => e._tag));

        const ro = yield* auth.exchangeBootstrapCredentialForAccessToken(
          BOOTSTRAP,
          [C.AuthFilesystemReadScope],
          META,
        );

        const roSess = yield* sessions.verify(ro.access_token);
        const roTk = yield* auth.issueWebSocketTicket(roSess, { use: "local-mirror" });
        expect(roTk.expiresAt.epochMilliseconds - (yield* DateTime.now).epochMilliseconds).toBe(
          Duration.toMillis(Duration.minutes(5)),
        );

        const roH = { "x-t3-local-mirror-ticket": Redacted.value(roTk.ticket) };
        expect(
          (yield* checkReq("watch", mkReq({ url: "/ws/local-mirror", headers: roH }))).sessionId,
        ).toBe(roSess.sessionId);

        const wErr = yield* Effect.flip(
          checkReq(
            "writeFile",
            mkReq({ method: "PUT", url: "/api/local-mirror/file", headers: roH }),
          ),
        );

        expect(
          Predicate.isTagged(wErr, "EnvironmentScopeRequiredError") && wErr.requiredPermission,
        ).toBe(C.AuthFilesystemWriteScope);

        const term = yield* auth.exchangeBootstrapCredentialForAccessToken(
          BOOTSTRAP,
          [C.AuthTerminalOperateScope],
          META,
        );

        const mcp = yield* auth.issueMcpClientSession({
          label: "MCP",
          access: "full-access",
          peerLink: false,
          client: META,
        });

        expect(
          (yield* Effect.flip(
            checkReq(
              "readFile",
              mkReq({
                url: "/api/local-mirror/file",
                headers: { authorization: `Bearer ${term.access_token}` },
              }),
            ),
          ))._tag,
        ).toBe("EnvironmentScopeRequiredError");
        expect(
          (yield* Effect.flip(
            checkReq(
              "readFile",
              mkReq({
                url: "/api/local-mirror/file",
                headers: { authorization: `Bearer ${mcp.token}` },
              }),
            ),
          ))._tag,
        ).toBe("EnvironmentAuthInvalidError");
        expect(
          (yield* Effect.flip(
            checkReq(
              "readFile",
              mkReq({ url: "/api/local-mirror/file?wsTicket=guest.hmac.token" }),
            ),
          ))._tag,
        ).toBe("EnvironmentAuthInvalidError");

        const key = makeDpopKey();
        const other = makeDpopKey();

        const rw = yield* auth.exchangeBootstrapCredentialForAccessToken(
          BOOTSTRAP,
          [C.AuthFilesystemReadScope, C.AuthFilesystemWriteScope],
          META,
          { proofKeyThumbprint: key.thumbprint },
        );

        const sess = yield* sessions.verify(rw.access_token);
        const host = "env.example.test";
        const iat = Math.floor((yield* DateTime.now).epochMilliseconds / 1_000);

        const raw = Redacted.value(
          (yield* auth.issueWebSocketTicket(sess, { use: "local-mirror", requireTls: true }))
            .ticket,
        );

        const wsPath = `/ws/local-mirror?wsTicket=${encodeURIComponent(raw)}`;

        const sign = (k: typeof key, url: string, token = raw, ts = iat) =>
          k.sign({ method: "GET", url, token, iat: ts });

        const https = (dpop?: string) =>
          dpop
            ? { host, "x-forwarded-proto": "https", dpop }
            : { host, "x-forwarded-proto": "https" };

        for (const bad of [
          mkReq({ url: wsPath, headers: https() }),
          mkReq({ url: wsPath, headers: https(sign(other, `https://${host}/ws/local-mirror`)) }),
          mkReq({
            url: wsPath,
            headers: { host, dpop: sign(key, `http://${host}/ws/local-mirror`) },
          }),
          mkReq({
            url: wsPath,
            remoteAddress: "192.168.1.99",
            headers: https(sign(key, `https://${host}/ws/local-mirror`)),
          }),
        ])
          expect(yield* failTag(bad)).toBe("ServerAuthInvalidCredentialError");

        const validReq = mkReq({
          url: wsPath,
          headers: https(sign(key, `https://${host}/ws/local-mirror`)),
        });

        expect((yield* auth.authenticateWebSocketUpgrade(validReq, "local-mirror")).sessionId).toBe(
          sess.sessionId,
        );
        expect(yield* failTag(validReq)).toBe("ServerAuthInvalidCredentialError");

        for (const w of [
          yield* auth.issueWebSocketTicket(sess, { use: "rpc" }),
          yield* auth.issueWebSocketTicket(sess, { use: "media" }),
          yield* auth.issueWebSocketTicket(sess),
        ]) {
          const t = Redacted.value(w.ticket);
          expect(
            yield* failTag(
              mkReq({
                url: `/ws/local-mirror?wsTicket=${encodeURIComponent(t)}`,
                headers: https(sign(key, `https://${host}/ws/local-mirror`, t)),
              }),
            ),
          ).toBe("ServerAuthInvalidCredentialError");
        }

        for (const use of ["rpc", "media"] as const)
          expect(
            yield* failTag(
              mkReq({
                url: `/ws?wsTicket=${encodeURIComponent(raw)}`,
                headers: https(sign(key, `https://${host}/ws`)),
              }),
              use,
            ),
          ).toBe("ServerAuthInvalidCredentialError");

        yield* TestClock.adjust("5 minutes");

        const expP = sign(
          key,
          `https://${host}/ws/local-mirror`,
          raw,
          Math.floor((yield* DateTime.now).epochMilliseconds / 1_000),
        );

        expect(yield* failTag(mkReq({ url: wsPath, headers: https(expP) }))).toBe(
          "ServerAuthInvalidCredentialError",
        );
      }).pipe(Effect.provide(makeAuthLayer())),
  );

  it.effect("terminates live handlers and streams immediately on session revocation", () =>
    Effect.gen(function* () {
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const sessions = yield* SessionStore.SessionStore;

      const sess = yield* sessions.verify(
        (yield* auth.exchangeBootstrapCredentialForAccessToken(
          BOOTSTRAP,
          [C.AuthFilesystemReadScope],
          META,
        )).access_token,
      );

      const started = yield* Deferred.make<void>();
      const cleaned = yield* Deferred.make<void>();

      const hf = yield* Effect.forkChild(
        AuthHttp.runUntilSessionInvalidated(
          sess,
          Effect.acquireUseRelease(
            Deferred.succeed(started, undefined),
            () => Effect.never,
            () => Deferred.succeed(cleaned, undefined),
          ).pipe(Effect.as("completed" as const)),
          Effect.succeed("invalidated" as const),
        ),
      );

      yield* Deferred.await(started);
      const q = yield* Queue.unbounded<string>();
      yield* Queue.offer(q, "event-1");
      const first = yield* Deferred.make<void>();

      const sf = yield* Effect.forkChild(
        AuthHttp.interruptStreamOnSessionInvalidation(
          sess,
          Stream.fromQueue(q).pipe(Stream.tap(() => Deferred.succeed(first, undefined))),
        ).pipe(Stream.runCollect),
      );

      yield* Deferred.await(first);
      expect(yield* sessions.revoke(sess.sessionId)).toBe(true);
      expect([
        yield* Fiber.join(hf),
        yield* Deferred.isDone(cleaned),
        Array.from(yield* Fiber.join(sf)),
      ]).toEqual(["invalidated", true, ["event-1"]]);
    }).pipe(Effect.provide(makeAuthLayer())),
  );

  it.effect(
    "enforces filesystem:read and HTTPS downgrade protection on POST /api/auth/websocket-ticket/local-mirror",
    () =>
      Effect.gen(function* () {
        class AuthTestApi extends HttpApi.make("environment").add(
          C.EnvironmentHttpApi.groups.auth,
        ) {}

        const checkRoute = HttpRouter.add(
          "GET",
          "/api/local-mirror/check",
          AuthHttp.authenticateLocalMirrorRequest("readFile").pipe(
            Effect.map((s) => HttpServerResponse.text(s.sessionId, { status: 200 })),
            Effect.catchTags({
              EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
              EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
              EnvironmentInternalError: HttpServerRespondable.toResponse,
            }),
          ),
        );

        const fullLayer = Layer.mergeAll(HttpApiBuilder.layer(AuthTestApi), checkRoute).pipe(
          Layer.provide(AuthHttp.layer),
          Layer.provide(AuthHttp.layerAuthenticatedAuth),
          Layer.provideMerge(makeAuthLayer("t3-lm-auth-http-")),
          Layer.provideMerge(
            HttpPlatform.layer.pipe(
              Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
              Layer.provideMerge(Etag.layerWeak),
            ),
          ),
        );

        const ctx = Context.make(SecureRandom.SecureRandom, yield* SecureRandom.SecureRandom).pipe(
          Context.add(
            ServerSecretStore.ServerSecretStore,
            ServerSecretStore.ServerSecretStore.of({
              get: () => Effect.succeedNone,
              set: () => Effect.void,
              create: () => Effect.void,
              getOrCreateRandom: () => Effect.die("unused"),
              remove: () => Effect.void,
            }),
          ),
        );

        return yield* Effect.acquireUseRelease(
          Effect.sync(() => HttpRouter.toWebHandler(fullLayer, { disableLogger: true })),
          (env) =>
            Effect.promise(async () => {
              const call = (path: string, init?: RequestInit) =>
                env.handler(new Request(`http://127.0.0.1${path}`, init), ctx);

              const exch = async (scope: string) =>
                decTok(
                  await (
                    await call("/oauth/token", {
                      method: "POST",
                      body: new URLSearchParams({
                        grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
                        subject_token: BOOTSTRAP,
                        subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
                        requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
                        scope,
                      }),
                    })
                  ).json(),
                ).access_token;

              const noFs = await exch(C.AuthOrchestrationReadScope);
              expect(
                (
                  await call("/api/auth/websocket-ticket/local-mirror", {
                    method: "POST",
                    headers: { authorization: `Bearer ${noFs}` },
                  })
                ).status,
              ).toBe(403);
              const fsTok = await exch(C.AuthFilesystemReadScope);

              const mintedRes = await call("/api/auth/websocket-ticket/local-mirror", {
                method: "POST",
                headers: { authorization: `Bearer ${fsTok}`, "x-forwarded-proto": "https" },
              });

              expect([mintedRes.status, mintedRes.headers.get("cache-control")]).toEqual([
                200,
                "no-store",
              ]);
              const { ticket } = decTk(await mintedRes.json());
              expect(
                (
                  await call("/api/local-mirror/check", {
                    headers: { "x-t3-local-mirror-ticket": ticket },
                  })
                ).status,
              ).toBe(401);
              expect(
                (
                  await call("/api/local-mirror/check", {
                    headers: { "x-t3-local-mirror-ticket": ticket, "x-forwarded-proto": "https" },
                  })
                ).status,
              ).toBe(200);
            }),
          (env) => Effect.promise(() => env.dispose()),
        );
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});
