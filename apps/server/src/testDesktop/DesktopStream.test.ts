import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  AuthEnvironmentMaintainScope,
  AuthFilesystemReadScope,
  AuthOrchestrationReadScope,
} from "@t3tools/contracts/auth";
import { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as TestDesktop from "./TestDesktop.ts";
import { routeLayer } from "./DesktopStream.ts";

it.effect.each(["credential revocation", "device heartbeat timeout"])(
  "rejects viewers missing filesystem read and detaches on %s",
  (reason) =>
    Effect.gen(function* () {
      const invalidated = yield* Deferred.make<void>();
      const detached = yield* Deferred.make<void>();
      let attached = 0;

      const auth = Layer.mock(EnvironmentAuth.EnvironmentAuth, {
        authenticateWebSocketUpgrade: (request) =>
          Effect.succeed({
            sessionId: AuthSessionId.make("desktop-stream-test"),
            subject: "stream-test",
            method: "bearer-access-token",
            scopes: request.url.endsWith("denied")
              ? [AuthEnvironmentMaintainScope, AuthOrchestrationReadScope]
              : [AuthEnvironmentMaintainScope, AuthFilesystemReadScope, AuthOrchestrationReadScope],
          }),
      });

      const sessions = Layer.mock(SessionStore.SessionStore, {
        cookieName: "test",
        legacyCookieName: undefined,
        awaitInvalidation: () => Deferred.await(invalidated),
      });

      const desktop = Layer.mock(TestDesktop.TestDesktop, {
        attach: (_id, send) =>
          Effect.acquireRelease(
            Effect.sync(() => {
              attached++;
              send({ type: "pong", time: 1 });

              return { receive: () => {}, leave: () => {} };
            }),
            () => Deferred.succeed(detached, undefined),
          ),
      });

      const services = yield* Layer.build(
        HttpRouter.serve(
          routeLayer.pipe(
            Layer.provide(desktop),
            Layer.provide(NodeHttpPlatform.layer.pipe(Layer.provideMerge(NodeServices.layer))),
          ),
          { disableListenLog: true },
        ).pipe(
          Layer.provideMerge(NodeHttpServer.layerTest),
          Layer.provide(Layer.merge(auth, sessions)),
        ),
      );

      const server = Context.get(services, HttpServer.HttpServer);
      const origin = HttpServer.formatAddress(server.address).replace(/^http/, "ws");

      const connect = (id: string) =>
        Effect.acquireRelease(
          Effect.sync(() => new WebSocket(origin + "/api/test-desktop/" + id)),
          (socket) => Effect.sync(() => socket.close()),
        );

      const denied = yield* connect("denied");
      yield* Effect.promise(
        () =>
          new Promise<void>((resolve) =>
            denied.addEventListener("error", () => resolve(), { once: true }),
          ),
      );
      expect(attached).toBe(0);
      const device = reason === "device heartbeat timeout";
      const socket = yield* connect(device ? "device-active" : "allowed");

      const closed = new Promise<void>((resolve) =>
        socket.addEventListener("close", () => resolve(), { once: true }),
      );

      yield* Effect.promise(
        () =>
          new Promise<void>((resolve) =>
            socket.addEventListener("message", () => resolve(), { once: true }),
          ),
      );
      expect(attached).toBe(1);

      if (device) {
        yield* TestClock.adjust("12 seconds");
        expect(yield* Deferred.isDone(detached)).toBe(true);
      } else {
        yield* Deferred.succeed(invalidated, undefined);
      }

      yield* Deferred.await(detached);
      yield* Effect.promise(() => closed);
    }),
);
