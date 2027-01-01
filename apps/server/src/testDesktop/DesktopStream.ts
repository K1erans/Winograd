import * as Schema from "effect/Schema";
import * as Predicate from "effect/Predicate";
import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import {
  AuthEnvironmentMaintainScope,
  AuthFilesystemReadScope,
  AuthOrchestrationReadScope,
} from "@t3tools/contracts/auth";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Socket from "effect/socket/Socket";
import {
  authenticateMediaRequest,
  failEnvironmentInternal,
  failEnvironmentScopeRequired,
} from "../auth/http.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import { requestUrl } from "../requestUrl.ts";
import * as TestDesktop from "./TestDesktop.ts";

const prefix = "/api/test-desktop/";
const maxBuffered = 8 * 1024 * 1024;
const decodeMessage = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json));
const decoder = new TextDecoder();

const handle = Effect.fn("DesktopStream.handle")(function* (
  desktop: TestDesktop.TestDesktop["Service"],
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const url = requestUrl(request);

  if (Option.isNone(url) || request.headers.upgrade?.toLowerCase() !== "websocket")
    return HttpServerResponse.empty({ status: 404 });
  const session = yield* authenticateMediaRequest(AuthEnvironmentMaintainScope);

  for (const scope of [AuthFilesystemReadScope, AuthOrchestrationReadScope] as const) {
    if (!session.scopes.includes(scope)) return yield* failEnvironmentScopeRequired(scope);
  }

  const sessions = yield* SessionStore.SessionStore;
  const id = url.value.pathname.slice(prefix.length);
  const device = id.startsWith("device-");
  const watch = url.value.searchParams.get("watch") === "1";

  const stream = Effect.scoped(
    Effect.gen(function* () {
      const incoming = NodeHttpServerRequest.toIncomingMessage(request);
      delete incoming.headers["sec-websocket-extensions"];
      const transport = incoming.socket;
      const socket = yield* request.upgrade;
      const reader = yield* socket.reader;
      const writer = yield* socket.writer;

      const output = yield* Queue.make<string | Uint8Array | Socket.CloseEvent>({
        capacity: 64,
        strategy: "dropping",
      });

      const viewer = yield* desktop
        .attach(
          id,
          (message) => {
            const data =
              message instanceof Uint8Array
                ? message
                : message.type === "gone"
                  ? new Socket.CloseEvent(4404, "Desktop stopped")
                  : JSON.stringify(message);

            if (!Queue.offerUnsafe(output, data)) transport.destroy();
          },
          watch,
          session,
        )
        .pipe(Effect.option);

      if (Option.isNone(viewer)) {
        yield* writer.write(new Socket.CloseEvent(4404, "Desktop unavailable"));

        return HttpServerResponse.empty();
      }

      const send = Queue.take(output).pipe(
        Effect.flatMap((data) => {
          const size =
            data instanceof Socket.CloseEvent
              ? 0
              : Predicate.isString(data)
                ? Buffer.byteLength(data)
                : data.byteLength;

          if (size + transport.writableLength > maxBuffered)
            return Effect.sync(() => transport.destroy()).pipe(Effect.andThen(Effect.interrupt));

          return writer.write(data);
        }),
      );

      // A device viewer pings every two seconds. A lost link can leave keys held without a FIN.
      const pull = device ? reader.pull.pipe(Effect.timeout("10 seconds")) : reader.pull;
      const maxInput = device ? 4096 : maxBuffered;

      const receive = pull.pipe(
        Effect.flatMap((chunks) =>
          Effect.sync(() => {
            for (const chunk of chunks) {
              if (chunk.length > maxInput) {
                transport.destroy();

                return;
              }

              try {
                viewer.value.receive(
                  decodeMessage(Predicate.isString(chunk) ? chunk : decoder.decode(chunk)),
                );
              } catch {
                transport.destroy();

                return;
              }
            }
          }),
        ),
      );

      return yield* Effect.raceFirst(Effect.forever(send), Effect.forever(receive)).pipe(
        Effect.onError(() => Effect.sync(() => transport.destroy())),
      );
    }),
  ).pipe(Effect.orElseSucceed(() => HttpServerResponse.empty()));

  return yield* Effect.raceFirst(
    stream,
    sessions
      .awaitInvalidation(session.sessionId, undefined, device ? "same-session" : undefined)
      .pipe(
        Effect.as(HttpServerResponse.empty()),
        Effect.catchTags({
          SessionCredentialVerificationError: (error) =>
            failEnvironmentInternal("internal_error", error),
        }),
      ),
  );
});

const isoName = /^[^/\\\x00-\x1f]{1,128}$/;

// Installer images are gigabytes, so they stream to disk instead of riding the RPC socket.
const upload = Effect.fn("DesktopStream.upload")(function* (
  desktop: TestDesktop.TestDesktop["Service"],
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const url = requestUrl(request);

  if (Option.isNone(url)) return HttpServerResponse.empty({ status: 404 });
  const session = yield* authenticateMediaRequest(AuthEnvironmentMaintainScope);

  for (const scope of [AuthFilesystemReadScope, AuthOrchestrationReadScope] as const) {
    if (!session.scopes.includes(scope)) return yield* failEnvironmentScopeRequired(scope);
  }

  const size = Number(request.headers["content-length"]);
  const name = url.value.searchParams.get("name") ?? "";

  if (!Number.isSafeInteger(size) || size <= 0 || size > 64 * 1024 ** 3 || !isoName.test(name))
    return HttpServerResponse.text("Send an image up to 64 GiB with its name.", { status: 400 });

  const body = yield* Stream.toAsyncIterableEffect(request.stream);

  return yield* desktop.uploadIso(name, size, body).pipe(
    Effect.map((id) => HttpServerResponse.jsonUnsafe({ id })),
    Effect.catch((error) =>
      Effect.succeed(HttpServerResponse.text(error.message, { status: 400 })),
    ),
  );
});

export const routeLayer = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const desktop = yield* TestDesktop.TestDesktop;
    yield* router.add("POST", `${prefix}iso`, upload(desktop));
    yield* router.add("GET", `${prefix}*`, handle(desktop));
  }),
);
