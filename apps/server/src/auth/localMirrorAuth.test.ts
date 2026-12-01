import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthOrchestrationReadScope,
  AuthTerminalOperateScope,
  EnvironmentHttpApi,
  LOCAL_MIRROR_REQUIRED_SCOPES,
  localMirrorRequiredScope,
  type LocalMirrorOperation,
} from "@t3tools/contracts";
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
import { makeDpopKey } from "./dpop.testkit.ts";
import * as EnvironmentAuth from "./EnvironmentAuth.ts";
import * as AuthHttp from "./http.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";
import * as SessionStore from "./SessionStore.ts";

const BOOTSTRAP_TOKEN = "desktop-bootstrap-token-for-local-mirror";

const decodeTokenResponse = Schema.decodeUnknownSync(
  Schema.Struct({ access_token: Schema.String }),
);

const decodeTicketResponse = Schema.decodeUnknownSync(
  Schema.Struct({ ticket: Schema.String, expiresAt: Schema.String }),
);

const requestMetadata = {
  label: "Local Mirror Test",
  deviceType: "desktop" as const,
  os: "linux",
};

const layerAuthTest = Layer.empty.pipe(
  Layer.provideMerge(EnvironmentAuth.layer),
  Layer.provideMerge(ManagedPolicy.layerTest()),
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provideMerge(ServerSecretStore.layer),
  Layer.provideMerge(ServerEnvironment.layerIdentity),
  Layer.provideMerge(
    Layer.effect(
      ServerConfig.ServerConfig,
      Effect.map(ServerConfig.ServerConfig, (config) => ({
        ...config,
        mode: "desktop" as const,
        desktopBootstrapToken: BOOTSTRAP_TOKEN,
      })),
    ).pipe(
      Layer.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-local-mirror-auth-test-" }),
      ),
    ),
  ),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const makeHttpRequest = (input: {
  readonly method?: string;
  readonly url: string;
  readonly headers?: Record<string, string>;
  readonly protocol?: "http" | "https";
}): HttpServerRequest.HttpServerRequest =>
  // SAFETY: authentication reads only method, url, protocol, cookies, and headers.
  ({
    method: input.method ?? "GET",
    url: input.url,
    originalUrl: input.url,
    protocol: input.protocol ?? "http",
    cookies: {},
    headers: {
      host: "192.168.1.50:3773",
      ...input.headers,
    },
    modify(patch: { readonly protocol?: string }) {
      return makeHttpRequest({
        ...input,
        protocol: patch.protocol === "https" ? "https" : "http",
      });
    },
  }) as never;

describe("local-mirror auth scopes", () => {
  it("gates reads/list/watch on filesystem:read and mutations on filesystem:write without terminal:operate", () => {
    const readOps: ReadonlyArray<LocalMirrorOperation> = [
      "pack",
      "worktreeDelta",
      "manifest",
      "readFile",
      "watch",
    ];

    const writeOps: ReadonlyArray<LocalMirrorOperation> = ["writeFile", "deleteFile", "applyOps"];

    for (const op of readOps) {
      expect(localMirrorRequiredScope(op)).toBe(AuthFilesystemReadScope);
      expect(LOCAL_MIRROR_REQUIRED_SCOPES[op]).not.toBe(AuthTerminalOperateScope);
    }

    for (const op of writeOps) {
      expect(localMirrorRequiredScope(op)).toBe(AuthFilesystemWriteScope);
      expect(LOCAL_MIRROR_REQUIRED_SCOPES[op]).not.toBe(AuthTerminalOperateScope);
    }
  });
});

describe("local-mirror ticket minting and verification", () => {
  it.effect(
    "enforces filesystem:read for read/list/watch and filesystem:write for mutations, rejecting terminal-only, mcp-client, and guest tokens",
    () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const sessions = yield* SessionStore.SessionStore;

        // Read-only mirror session (filesystem:read only — no terminal:operate, no filesystem:write)
        const readOnly = yield* serverAuth.exchangeBootstrapCredentialForAccessToken(
          BOOTSTRAP_TOKEN,
          [AuthFilesystemReadScope],
          requestMetadata,
        );

        const readOnlySession = yield* sessions.verify(readOnly.access_token);

        const readOnlyTicket = yield* serverAuth.issueWebSocketTicket(readOnlySession, {
          use: "local-mirror",
        });

        // Verify 5-minute TTL
        const now = yield* DateTime.now;
        expect(readOnlyTicket.expiresAt.epochMilliseconds - now.epochMilliseconds).toBe(
          Duration.toMillis(Duration.minutes(5)),
        );

        const ticketHeader = { "x-t3-local-mirror-ticket": Redacted.value(readOnlyTicket.ticket) };

        // Read/list/watch operations succeed with filesystem:read only
        const readResult = yield* AuthHttp.authenticateLocalMirrorRequest("watch").pipe(
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            makeHttpRequest({ url: "/ws/local-mirror", headers: ticketHeader }),
          ),
        );

        expect(readResult.sessionId).toBe(readOnlySession.sessionId);

        // Mutations are rejected with 403 filesystem:write
        const writeDenied = yield* Effect.flip(
          AuthHttp.authenticateLocalMirrorRequest("writeFile").pipe(
            Effect.provideService(
              HttpServerRequest.HttpServerRequest,
              makeHttpRequest({
                method: "PUT",
                url: "/api/local-mirror/file",
                headers: ticketHeader,
              }),
            ),
          ),
        );

        expect(writeDenied._tag).toBe("EnvironmentScopeRequiredError");

        if (Predicate.isTagged(writeDenied, "EnvironmentScopeRequiredError")) {
          expect(writeDenied.requiredPermission).toBe(AuthFilesystemWriteScope);
        }

        // Read-write session succeeds on mutations
        const readWrite = yield* serverAuth.exchangeBootstrapCredentialForAccessToken(
          BOOTSTRAP_TOKEN,
          [AuthFilesystemReadScope, AuthFilesystemWriteScope],
          requestMetadata,
        );

        const readWriteSession = yield* sessions.verify(readWrite.access_token);

        const readWriteTicket = yield* serverAuth.issueWebSocketTicket(readWriteSession, {
          use: "local-mirror",
        });

        const writeAllowed = yield* AuthHttp.authenticateLocalMirrorRequest("writeFile").pipe(
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            makeHttpRequest({
              method: "PUT",
              url: `/api/local-mirror/file?wsTicket=${encodeURIComponent(Redacted.value(readWriteTicket.ticket))}`,
            }),
          ),
        );

        expect(writeAllowed.sessionId).toBe(readWriteSession.sessionId);

        // Session with terminal:operate only (no filesystem:read) is rejected
        const terminalOnly = yield* serverAuth.exchangeBootstrapCredentialForAccessToken(
          BOOTSTRAP_TOKEN,
          [AuthTerminalOperateScope],
          requestMetadata,
        );

        const terminalDenied = yield* Effect.flip(
          AuthHttp.authenticateLocalMirrorRequest("readFile").pipe(
            Effect.provideService(
              HttpServerRequest.HttpServerRequest,
              makeHttpRequest({
                url: "/api/local-mirror/file",
                headers: { authorization: `Bearer ${terminalOnly.access_token}` },
              }),
            ),
          ),
        );

        expect(terminalDenied._tag).toBe("EnvironmentScopeRequiredError");

        if (Predicate.isTagged(terminalDenied, "EnvironmentScopeRequiredError")) {
          expect(terminalDenied.requiredPermission).toBe(AuthFilesystemReadScope);
        }

        // MCP client session is rejected even when presenting a token or minted ticket
        const mcpClient = yield* serverAuth.issueMcpClientSession({
          label: "Outside MCP Agent",
          access: "full-access",
          peerLink: false,
          client: requestMetadata,
        });

        const mcpRejected = yield* Effect.flip(
          AuthHttp.authenticateLocalMirrorRequest("readFile").pipe(
            Effect.provideService(
              HttpServerRequest.HttpServerRequest,
              makeHttpRequest({
                url: "/api/local-mirror/file",
                headers: { authorization: `Bearer ${mcpClient.token}` },
              }),
            ),
          ),
        );

        expect(mcpRejected._tag).toBe("EnvironmentAuthInvalidError");

        // Guest HMAC-like token is rejected
        const guestRejected = yield* Effect.flip(
          AuthHttp.authenticateLocalMirrorRequest("readFile").pipe(
            Effect.provideService(
              HttpServerRequest.HttpServerRequest,
              makeHttpRequest({
                url: "/api/local-mirror/file?wsTicket=guest.hmac.token",
              }),
            ),
          ),
        );

        expect(guestRejected._tag).toBe("EnvironmentAuthInvalidError");
      }).pipe(Effect.provide(layerAuthTest)),
  );

  it.effect(
    "isolates local-mirror ticket audience, enforces 5-minute TTL, DPoP proof binding, and prevents HTTPS->HTTP downgrade",
    () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const sessions = yield* SessionStore.SessionStore;
        const key = makeDpopKey();
        const otherKey = makeDpopKey();

        const exchanged = yield* serverAuth.exchangeBootstrapCredentialForAccessToken(
          BOOTSTRAP_TOKEN,
          [AuthFilesystemReadScope, AuthFilesystemWriteScope],
          requestMetadata,
          { proofKeyThumbprint: key.thumbprint },
        );

        const session = yield* sessions.verify(exchanged.access_token);
        const host = "env.example.test";
        const iat = Math.floor((yield* DateTime.now).epochMilliseconds / 1_000);

        const mirrorTicket = yield* serverAuth.issueWebSocketTicket(session, {
          use: "local-mirror",
          requireTls: true,
        });

        const rawTicket = Redacted.value(mirrorTicket.ticket);

        // Missing DPoP proof is rejected
        const missingProof = yield* Effect.flip(
          serverAuth.authenticateWebSocketUpgrade(
            makeHttpRequest({
              url: `/ws/local-mirror?wsTicket=${encodeURIComponent(rawTicket)}`,
              headers: { host, "x-forwarded-proto": "https" },
            }),
            "local-mirror",
          ),
        );

        expect(missingProof._tag).toBe("ServerAuthInvalidCredentialError");

        // Wrong DPoP key is rejected
        const wrongKeyProof = otherKey.sign({
          method: "GET",
          url: `https://${host}/ws/local-mirror`,
          token: rawTicket,
          iat,
        });

        const wrongKey = yield* Effect.flip(
          serverAuth.authenticateWebSocketUpgrade(
            makeHttpRequest({
              url: `/ws/local-mirror?wsTicket=${encodeURIComponent(rawTicket)}`,
              headers: { host, "x-forwarded-proto": "https", dpop: wrongKeyProof },
            }),
            "local-mirror",
          ),
        );

        expect(wrongKey._tag).toBe("ServerAuthInvalidCredentialError");

        // HTTPS -> HTTP downgrade is rejected even with a freshly signed DPoP proof for http://
        const downgradedProof = key.sign({
          method: "GET",
          url: `http://${host}/ws/local-mirror`,
          token: rawTicket,
          iat,
        });

        const downgraded = yield* Effect.flip(
          serverAuth.authenticateWebSocketUpgrade(
            makeHttpRequest({
              url: `/ws/local-mirror?wsTicket=${encodeURIComponent(rawTicket)}`,
              headers: { host, dpop: downgradedProof },
            }),
            "local-mirror",
          ),
        );

        expect(downgraded._tag).toBe("ServerAuthInvalidCredentialError");

        // Valid HTTPS + DPoP proof succeeds
        const validProof = key.sign({
          method: "GET",
          url: `https://${host}/ws/local-mirror`,
          token: rawTicket,
          iat,
        });

        const verified = yield* serverAuth.authenticateWebSocketUpgrade(
          makeHttpRequest({
            url: `/ws/local-mirror?wsTicket=${encodeURIComponent(rawTicket)}`,
            headers: { host, "x-forwarded-proto": "https", dpop: validProof },
          }),
          "local-mirror",
        );

        expect(verified.sessionId).toBe(session.sessionId);

        // Replaying the same DPoP proof is rejected
        const replayed = yield* Effect.flip(
          serverAuth.authenticateWebSocketUpgrade(
            makeHttpRequest({
              url: `/ws/local-mirror?wsTicket=${encodeURIComponent(rawTicket)}`,
              headers: { host, "x-forwarded-proto": "https", dpop: validProof },
            }),
            "local-mirror",
          ),
        );

        expect(replayed._tag).toBe("ServerAuthInvalidCredentialError");

        // Cross-audience isolation: rpc, media, and legacy unbound tickets are rejected on local-mirror
        const rpcTicket = yield* serverAuth.issueWebSocketTicket(session, { use: "rpc" });
        const mediaTicket = yield* serverAuth.issueWebSocketTicket(session, { use: "media" });
        const legacyTicket = yield* serverAuth.issueWebSocketTicket(session);

        for (const wrongTicket of [rpcTicket, mediaTicket, legacyTicket]) {
          const raw = Redacted.value(wrongTicket.ticket);

          const proof = key.sign({
            method: "GET",
            url: `https://${host}/ws/local-mirror`,
            token: raw,
            iat,
          });

          const rejected = yield* Effect.flip(
            serverAuth.authenticateWebSocketUpgrade(
              makeHttpRequest({
                url: `/ws/local-mirror?wsTicket=${encodeURIComponent(raw)}`,
                headers: { host, "x-forwarded-proto": "https", dpop: proof },
              }),
              "local-mirror",
            ),
          );

          expect(rejected._tag).toBe("ServerAuthInvalidCredentialError");
        }

        // local-mirror ticket cannot be used on rpc or media routes
        for (const wrongUse of ["rpc", "media"] as const) {
          const proof = key.sign({
            method: "GET",
            url: `https://${host}/ws`,
            token: rawTicket,
            iat,
          });

          const rejected = yield* Effect.flip(
            serverAuth.authenticateWebSocketUpgrade(
              makeHttpRequest({
                url: `/ws?wsTicket=${encodeURIComponent(rawTicket)}`,
                headers: { host, "x-forwarded-proto": "https", dpop: proof },
              }),
              wrongUse,
            ),
          );

          expect(rejected._tag).toBe("ServerAuthInvalidCredentialError");
        }

        // After 5-minute TTL, ticket expires deterministically via TestClock
        yield* TestClock.adjust("5 minutes");
        const expiredIat = Math.floor((yield* DateTime.now).epochMilliseconds / 1_000);

        const expiredProof = key.sign({
          method: "GET",
          url: `https://${host}/ws/local-mirror`,
          token: rawTicket,
          iat: expiredIat,
        });

        const expired = yield* Effect.flip(
          serverAuth.authenticateWebSocketUpgrade(
            makeHttpRequest({
              url: `/ws/local-mirror?wsTicket=${encodeURIComponent(rawTicket)}`,
              headers: { host, "x-forwarded-proto": "https", dpop: expiredProof },
            }),
            "local-mirror",
          ),
        );

        expect(expired._tag).toBe("ServerAuthInvalidCredentialError");
      }).pipe(Effect.provide(layerAuthTest)),
  );

  it.effect(
    "terminates live handlers and streams immediately on session revocation via SessionStore.awaitInvalidation",
    () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const sessions = yield* SessionStore.SessionStore;

        const exchanged = yield* serverAuth.exchangeBootstrapCredentialForAccessToken(
          BOOTSTRAP_TOKEN,
          [AuthFilesystemReadScope],
          requestMetadata,
        );

        const session = yield* sessions.verify(exchanged.access_token);

        // 1. Live handler bound via runUntilSessionInvalidated
        const started = yield* Deferred.make<void>();
        const cleanedUp = yield* Deferred.make<void>();

        const handlerFiber = yield* Effect.forkChild(
          AuthHttp.runUntilSessionInvalidated(
            session,
            Effect.acquireUseRelease(
              Deferred.succeed(started, undefined),
              () => Effect.never,
              () => Deferred.succeed(cleanedUp, undefined),
            ).pipe(Effect.as("completed" as const)),
            Effect.succeed("invalidated" as const),
          ),
        );

        yield* Deferred.await(started);

        // 2. Live stream bound via interruptStreamOnSessionInvalidation
        const streamQueue = yield* Queue.unbounded<string>();
        yield* Queue.offer(streamQueue, "event-1");
        const firstReceived = yield* Deferred.make<void>();

        const streamFiber = yield* Effect.forkChild(
          AuthHttp.interruptStreamOnSessionInvalidation(
            session,
            Stream.fromQueue(streamQueue).pipe(
              Stream.tap(() => Deferred.succeed(firstReceived, undefined)),
            ),
          ).pipe(Stream.runCollect),
        );

        yield* Deferred.await(firstReceived);

        // Revoke the session: both handler and stream must stop immediately
        expect(yield* sessions.revoke(session.sessionId)).toBe(true);

        const handlerResult = yield* Fiber.join(handlerFiber);
        expect(handlerResult).toBe("invalidated");
        expect(yield* Deferred.isDone(cleanedUp)).toBe(true);

        const streamItems = yield* Fiber.join(streamFiber);
        expect(Array.from(streamItems)).toEqual(["event-1"]);
      }).pipe(Effect.provide(layerAuthTest)),
  );

  it.effect(
    "enforces filesystem:read and HTTPS downgrade protection on POST /api/auth/websocket-ticket/local-mirror",
    () =>
      Effect.gen(function* () {
        class AuthTestApi extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.auth) {}

        const layerConfig = Layer.effect(
          ServerConfig.ServerConfig,
          Effect.map(ServerConfig.ServerConfig, (config) => ({
            ...config,
            mode: "desktop" as const,
            desktopBootstrapToken: BOOTSTRAP_TOKEN,
          })),
        ).pipe(
          Layer.provide(
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-local-mirror-http-test-" }),
          ),
        );

        const layerEnvAuth = EnvironmentAuth.layer.pipe(
          Layer.provide(ManagedPolicy.layerTest()),
          Layer.provide(SqlitePersistence.layerMemory),
          Layer.provide(ServerSecretStore.layer),
          Layer.provide(ServerEnvironment.layerIdentity),
          Layer.provide(layerConfig),
        );

        const layerCheckRoute = HttpRouter.add(
          "GET",
          "/api/local-mirror/check",
          Effect.gen(function* () {
            const session = yield* AuthHttp.authenticateLocalMirrorRequest("readFile");

            return HttpServerResponse.text(session.sessionId, { status: 200 });
          }).pipe(
            Effect.catchTags({
              EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
              EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
              EnvironmentInternalError: HttpServerRespondable.toResponse,
            }),
          ),
        );

        const fullLayer = Layer.mergeAll(HttpApiBuilder.layer(AuthTestApi), layerCheckRoute).pipe(
          Layer.provide(AuthHttp.layer),
          Layer.provide(AuthHttp.layerAuthenticatedAuth),
          Layer.provideMerge(layerEnvAuth),
          Layer.provide(layerConfig),
          Layer.provideMerge(
            HttpPlatform.layer.pipe(
              Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
              Layer.provideMerge(Etag.layerWeak),
            ),
          ),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );

        const random = yield* SecureRandom.SecureRandom;

        const unusedSecretStore = ServerSecretStore.ServerSecretStore.of({
          get: () => Effect.succeedNone,
          set: () => Effect.void,
          create: () => Effect.void,
          getOrCreateRandom: () => Effect.die("Not used by these routes."),
          remove: () => Effect.void,
        });

        const requestContext = Context.make(SecureRandom.SecureRandom, random).pipe(
          Context.add(ServerSecretStore.ServerSecretStore, unusedSecretStore),
        );

        return yield* Effect.acquireUseRelease(
          Effect.sync(() => HttpRouter.toWebHandler(fullLayer, { disableLogger: true })),
          (env) =>
            Effect.promise(async () => {
              // Exchange for orchestration:read only (no filesystem:read)
              const noFsRes = await env.handler(
                new Request("http://127.0.0.1/oauth/token", {
                  method: "POST",
                  body: new URLSearchParams({
                    grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
                    subject_token: BOOTSTRAP_TOKEN,
                    subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
                    requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
                    scope: AuthOrchestrationReadScope,
                  }),
                }),
                requestContext,
              );

              expect(noFsRes.status).toBe(200);
              const noFsToken = decodeTokenResponse(await noFsRes.json()).access_token;

              // Minting a local-mirror ticket without filesystem:read returns 403
              const deniedMint = await env.handler(
                new Request("http://127.0.0.1/api/auth/websocket-ticket/local-mirror", {
                  method: "POST",
                  headers: { authorization: `Bearer ${noFsToken}` },
                }),
                requestContext,
              );

              expect(deniedMint.status).toBe(403);
              expect(await deniedMint.json()).toMatchObject({
                code: "insufficient_scope",
                requiredPermission: AuthFilesystemReadScope,
              });

              // Exchange for filesystem:read over HTTPS
              const fsRes = await env.handler(
                new Request("http://127.0.0.1/oauth/token", {
                  method: "POST",
                  headers: { "x-forwarded-proto": "https" },
                  body: new URLSearchParams({
                    grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
                    subject_token: BOOTSTRAP_TOKEN,
                    subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
                    requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
                    scope: AuthFilesystemReadScope,
                  }),
                }),
                requestContext,
              );

              expect(fsRes.status).toBe(200);
              const fsToken = decodeTokenResponse(await fsRes.json()).access_token;

              // Minting over HTTPS succeeds with no-store header
              const mintedRes = await env.handler(
                new Request("http://127.0.0.1/api/auth/websocket-ticket/local-mirror", {
                  method: "POST",
                  headers: {
                    authorization: `Bearer ${fsToken}`,
                    "x-forwarded-proto": "https",
                  },
                }),
                requestContext,
              );

              expect(mintedRes.status).toBe(200);
              expect(mintedRes.headers.get("cache-control")).toBe("no-store");
              const minted = decodeTicketResponse(await mintedRes.json());

              // Presenting the HTTPS-minted ticket over plaintext HTTP fails (401)
              const downgradedCheck = await env.handler(
                new Request("http://127.0.0.1/api/local-mirror/check", {
                  headers: { "x-t3-local-mirror-ticket": minted.ticket },
                }),
                requestContext,
              );

              expect(downgradedCheck.status).toBe(401);

              // Presenting over HTTPS succeeds (200)
              const httpsCheck = await env.handler(
                new Request("http://127.0.0.1/api/local-mirror/check", {
                  headers: {
                    "x-t3-local-mirror-ticket": minted.ticket,
                    "x-forwarded-proto": "https",
                  },
                }),
                requestContext,
              );

              expect(httpsCheck.status).toBe(200);
            }),
          (env) => Effect.promise(() => env.dispose()),
        );
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});
