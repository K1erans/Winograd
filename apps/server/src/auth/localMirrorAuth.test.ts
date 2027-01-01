import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthOrchestrationReadScope,
  AuthTerminalOperateScope,
} from "@t3tools/contracts/auth";
import {
  type LocalMirrorOperation,
  localMirrorRequiredScope,
} from "@t3tools/contracts/clientRpcPermissions";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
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
import { flipTag } from "../localMirror/testHarness.ts";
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
      socket: {
        remoteAddress: input.remoteAddress ?? "127.0.0.1",
        ...(input.encrypted && { encrypted: true }),
      },
    },
    modify: (p: { readonly protocol?: string }) =>
      mkReq({ ...input, protocol: p.protocol === "https" ? "https" : "http" }),
  }) as never;

const testTicketVerification = Effect.gen(function* () {
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const sessions = yield* SessionStore.SessionStore;

  const checkReq = (op: LocalMirrorOperation, req: HttpServerRequest.HttpServerRequest) =>
    AuthHttp.authenticateLocalMirrorRequest(op).pipe(
      Effect.provideService(HttpServerRequest.HttpServerRequest, req),
    );

  const failTag = (
    req: HttpServerRequest.HttpServerRequest,
    use: "local-mirror" | "rpc" | "media" = "local-mirror",
  ) => flipTag(auth.authenticateWebSocketUpgrade(req, use));

  const exchange = (
    scopes: Parameters<typeof auth.exchangeBootstrapCredentialForAccessToken>[1],
    opts?: { readonly proofKeyThumbprint?: string },
  ) => auth.exchangeBootstrapCredentialForAccessToken(BOOTSTRAP, scopes, META, opts);

  const ro = yield* exchange([AuthFilesystemReadScope]);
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
    checkReq("writeFile", mkReq({ method: "PUT", url: "/api/local-mirror/file", headers: roH })),
  );

  expect(Predicate.isTagged(wErr, "EnvironmentScopeRequiredError") && wErr.requiredPermission).toBe(
    AuthFilesystemWriteScope,
  );

  const term = yield* exchange([AuthTerminalOperateScope]);

  const mcp = yield* auth.issueMcpClientSession({
    label: "MCP",
    access: "full-access",
    peerLink: false,
    client: META,
  });

  const rdErr = (url: string, headers?: Record<string, string>) =>
    flipTag(checkReq("readFile", mkReq({ url, headers })));

  for (const [url, headers, want] of [
    [
      "/api/local-mirror/file",
      { authorization: `Bearer ${term.access_token}` },
      "EnvironmentScopeRequiredError",
    ],
    [
      "/api/local-mirror/file",
      { authorization: `Bearer ${mcp.token}` },
      "EnvironmentAuthInvalidError",
    ],
    ["/api/local-mirror/file?wsTicket=guest.hmac.token", undefined, "EnvironmentAuthInvalidError"],
  ] as const)
    expect(yield* rdErr(url, headers)).toBe(want);

  const key = makeDpopKey();
  const other = makeDpopKey();

  const rw = yield* exchange([AuthFilesystemReadScope, AuthFilesystemWriteScope], {
    proofKeyThumbprint: key.thumbprint,
  });

  const sess = yield* sessions.verify(rw.access_token);
  const host = "env.example.test";
  const iat = Math.floor((yield* DateTime.now).epochMilliseconds / 1_000);

  const raw = Redacted.value(
    (yield* auth.issueWebSocketTicket(sess, { use: "local-mirror", requireTls: true })).ticket,
  );

  const wsPath = `/ws/local-mirror?wsTicket=${encodeURIComponent(raw)}`;

  const sign = (k: typeof key, url: string, token = raw, ts = iat) =>
    k.sign({ method: "GET", url, token, iat: ts });

  const https = (dpop?: string) => ({ host, "x-forwarded-proto": "https", ...(dpop && { dpop }) });
  const wsUrl = `https://${host}/ws/local-mirror`;

  const wsReq = (t = raw, k = key, url = wsUrl, path = "/ws/local-mirror", ts = iat) =>
    mkReq({
      url: `${path}?wsTicket=${encodeURIComponent(t)}`,
      headers: https(sign(k, url, t, ts)),
    });

  for (const bad of [
    mkReq({ url: wsPath, headers: https() }),
    wsReq(raw, other),
    mkReq({ url: wsPath, headers: { host, dpop: sign(key, `http://${host}/ws/local-mirror`) } }),
    mkReq({ url: wsPath, remoteAddress: "192.168.1.99", headers: https(sign(key, wsUrl)) }),
  ])
    expect(yield* failTag(bad)).toBe("ServerAuthInvalidCredentialError");

  const validReq = wsReq();
  expect((yield* auth.authenticateWebSocketUpgrade(validReq, "local-mirror")).sessionId).toBe(
    sess.sessionId,
  );
  expect(yield* failTag(validReq)).toBe("ServerAuthInvalidCredentialError");

  for (const opt of [{ use: "rpc" as const }, { use: "media" as const }, undefined])
    expect(
      yield* failTag(wsReq(Redacted.value((yield* auth.issueWebSocketTicket(sess, opt)).ticket))),
    ).toBe("ServerAuthInvalidCredentialError");

  for (const use of ["rpc", "media"] as const)
    expect(yield* failTag(wsReq(raw, key, `https://${host}/ws`, "/ws"), use)).toBe(
      "ServerAuthInvalidCredentialError",
    );

  yield* TestClock.adjust("5 minutes");
  expect(
    yield* failTag(
      wsReq(
        raw,
        key,
        wsUrl,
        "/ws/local-mirror",
        Math.floor((yield* DateTime.now).epochMilliseconds / 1_000),
      ),
    ),
  ).toBe("ServerAuthInvalidCredentialError");
}).pipe(Effect.provide(makeAuthLayer()));

const testRevocation = Effect.gen(function* () {
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const sessions = yield* SessionStore.SessionStore;

  const tok = (yield* auth.exchangeBootstrapCredentialForAccessToken(
    BOOTSTRAP,
    [AuthFilesystemReadScope],
    META,
  )).access_token;

  const sess = yield* sessions.verify(tok);
  const started = yield* Deferred.make<void>();
  const cleaned = yield* Deferred.make<void>();
  const first = yield* Deferred.make<void>();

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

  const sf = yield* Effect.forkChild(
    AuthHttp.interruptStreamOnSessionInvalidation(
      sess,
      Stream.fromQueue(q).pipe(Stream.tap(() => Deferred.succeed(first, undefined))),
    ).pipe(Stream.runCollect),
  );

  yield* Deferred.await(first);
  expect(yield* sessions.revoke(sess.sessionId)).toBe(true);
  expect(yield* Fiber.join(hf)).toBe("invalidated");
  expect(yield* Deferred.isDone(cleaned)).toBe(true);
  expect(Array.from(yield* Fiber.join(sf))).toEqual(["event-1"]);
}).pipe(Effect.provide(makeAuthLayer()));

const testHttpTicketEndpoint = Effect.gen(function* () {
  class AuthTestApi extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.auth) {}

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

        const mint = (tok: string, extra?: Record<string, string>) =>
          call("/api/auth/websocket-ticket/local-mirror", {
            method: "POST",
            headers: { authorization: `Bearer ${tok}`, ...extra },
          });

        expect((await mint(await exch(AuthOrchestrationReadScope))).status).toBe(403);

        const mintedRes = await mint(await exch(AuthFilesystemReadScope), {
          "x-forwarded-proto": "https",
        });

        expect(mintedRes.status).toBe(200);
        expect(mintedRes.headers.get("cache-control")).toBe("no-store");
        const { ticket } = decTk(await mintedRes.json());

        const check = (extra?: Record<string, string>) =>
          call("/api/local-mirror/check", {
            headers: { "x-t3-local-mirror-ticket": ticket, ...extra },
          }).then((r) => r.status);

        expect(await check()).toBe(401);
        expect(await check({ "x-forwarded-proto": "https" })).toBe(200);
      }),
    (env) => Effect.promise(() => env.dispose()),
  );
}).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

describe("local-mirror auth scopes & TLS trust", () => {
  it("gates reads/writes on filesystem scopes and trusts X-Forwarded-Proto only from loopback (Audit 1 M1)", () => {
    for (const [ops, scope] of [
      [["pack", "worktreeDelta", "manifest", "readFile", "watch"], AuthFilesystemReadScope],
      [["writeFile", "deleteFile", "applyOps"], AuthFilesystemWriteScope],
    ] as const satisfies ReadonlyArray<readonly [readonly LocalMirrorOperation[], string]>) {
      for (const op of ops) {
        expect(localMirrorRequiredScope(op)).toBe(scope);
      }
    }

    const tls = (remoteAddress: string, headers?: Record<string, string>, encrypted?: boolean) =>
      isRequestOverTls(mkReq({ url: "/x", remoteAddress, headers, encrypted }));

    const xfp = { "x-forwarded-proto": "https" };
    expect(tls("192.168.1.99", xfp)).toBe(false);
    expect(tls("10.0.0.5", xfp)).toBe(false);
    expect(tls("127.0.0.1", xfp)).toBe(true);
    expect(tls("::ffff:127.0.0.1", xfp)).toBe(true);
    expect(tls("::1", xfp)).toBe(true);
    expect(tls("192.168.1.99", undefined, true)).toBe(true);
  });
});

describe("local-mirror ticket minting and verification", () => {
  it.effect(
    "enforces scopes, 5-min TTL, audience isolation, DPoP binding, and TLS downgrade protection",
    () => testTicketVerification,
  );
  it.effect(
    "terminates live handlers and streams immediately on session revocation",
    () => testRevocation,
  );
  it.effect(
    "enforces filesystem:read and HTTPS downgrade protection on POST /api/auth/websocket-ticket/local-mirror",
    () => testHttpTicketEndpoint,
  );
});
