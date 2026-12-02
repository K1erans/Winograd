// @effect-diagnostics nodeBuiltinImport:off globalFetchInEffect:off -- Integration test drives a real ephemeral Node HTTP/WS server with fetch.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as PlatformNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  LOCAL_MIRROR_ENVIRONMENT_ID_HEADER,
  LOCAL_MIRROR_EXECUTABLE_HEADER,
  LOCAL_MIRROR_FILE_ROUTE,
  LOCAL_MIRROR_INLINE_DELTA_MAX_BYTES,
  LOCAL_MIRROR_SHA256_HEADER,
  LOCAL_MIRROR_TICKET_HEADER,
  LOCAL_MIRROR_WRITABLE_HEADER,
  LOCAL_MIRROR_WS_ROUTE,
  LocalMirrorConflictResponseSchema,
  LocalMirrorWatchServerMessageSchema,
  type LocalMirrorWatchServerMessage,
} from "@t3tools/contracts";
import type { WorkspaceWatchEvent, WorkspaceWatcher } from "@t3tools/shared/localMirrorWatcher";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerInternalPaths from "../auth/serverInternalPaths.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerHttp from "../http.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as KnownWorkspaces from "../workspace/KnownWorkspaces.ts";
import * as LocalMirrorFileService from "./LocalMirrorFileService.ts";
import * as LocalMirrorHttp from "./LocalMirrorHttp.ts";
import * as LocalMirrorPackCache from "./LocalMirrorPackCache.ts";
import * as LocalMirrorWorkspaceFence from "./LocalMirrorWorkspaceFence.ts";
import * as LocalMirrorWorktreeDelta from "./LocalMirrorWorktreeDelta.ts";
import * as WorkspaceWatchService from "./WorkspaceWatchService.ts";

const decodeWatchServerMessage = Schema.decodeUnknownSync(
  Schema.fromJsonString(LocalMirrorWatchServerMessageSchema),
);

const decodeConflictResponse = Schema.decodeUnknownSync(LocalMirrorConflictResponseSchema);

function sha256Hex(data: Uint8Array | string): string {
  return NodeCrypto.createHash("sha256").update(data).digest("hex");
}

function createManualWatcher() {
  const listeners = new Map<string, Set<(event: WorkspaceWatchEvent) => void>>();

  const watcher: WorkspaceWatcher = {
    watchDirectory(directoryPath, onEvent) {
      let set = listeners.get(directoryPath);

      if (!set) {
        set = new Set();
        listeners.set(directoryPath, set);
      }

      set.add(onEvent);

      return {
        close() {
          set?.delete(onEvent);
        },
      };
    },
  };

  const emit = (directoryPath: string, event: WorkspaceWatchEvent) => {
    const set = listeners.get(directoryPath);

    if (!set) return;

    for (const listener of set) listener(event);
  };

  return { watcher, emit };
}

async function openWs(url: string) {
  const ws = new WebSocket(url);
  const messages: LocalMirrorWatchServerMessage[] = [];
  const waiters: Array<(msg: LocalMirrorWatchServerMessage) => void> = [];
  let resolveClosed!: (code: number) => void;

  const closed = new Promise<number>((resolve) => {
    resolveClosed = resolve;
  });

  ws.addEventListener("message", (event) => {
    const text = Predicate.isString(event.data)
      ? event.data
      : new TextDecoder().decode(
          event.data instanceof ArrayBuffer
            ? new Uint8Array(event.data)
            : new Uint8Array(Buffer.from(String(event.data))),
        );

    const parsed = decodeWatchServerMessage(text);
    const waiter = waiters.shift();

    if (waiter) waiter(parsed);
    else messages.push(parsed);
  });

  ws.addEventListener("close", (event) => resolveClosed(event.code));

  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("error", (err) => reject(err), { once: true });
  });

  const nextMessage = (): Promise<LocalMirrorWatchServerMessage> => {
    const queued = messages.shift();

    if (queued !== undefined) return Promise.resolve(queued);

    return new Promise((resolve) => waiters.push(resolve));
  };

  return { ws, nextMessage, closed };
}

const BOOTSTRAP_TOKEN = "desktop-bootstrap-token-for-local-mirror-http";

const requestMetadata = {
  label: "Local Mirror HTTP Test",
  deviceType: "desktop" as const,
  os: "linux",
};

function makeHttpTestServerLayer(allowedWorkspaceRoot: string, watcher: WorkspaceWatcher) {
  const knownWorkspacesLayer = Layer.succeed(
    KnownWorkspaces.KnownWorkspaces,
    KnownWorkspaces.KnownWorkspaces.of({
      contains: (candidate) =>
        Effect.sync(() => {
          const resolvedAllowed = NodePath.resolve(allowedWorkspaceRoot);
          const resolvedCandidate = NodePath.resolve(candidate);

          return (
            resolvedCandidate === resolvedAllowed ||
            resolvedCandidate.startsWith(`${resolvedAllowed}${NodePath.sep}`)
          );
        }),
      assertContains: (candidate) =>
        Effect.gen(function* () {
          const resolvedAllowed = NodePath.resolve(allowedWorkspaceRoot);
          const resolvedCandidate = NodePath.resolve(candidate);

          if (
            resolvedCandidate !== resolvedAllowed &&
            !resolvedCandidate.startsWith(`${resolvedAllowed}${NodePath.sep}`)
          ) {
            return yield* new KnownWorkspaces.UnknownWorkspaceError({ cwd: candidate });
          }

          return resolvedCandidate;
        }),
    }),
  );

  const coreLayer = Layer.empty.pipe(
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
          ServerConfig.layerTest(allowedWorkspaceRoot, { prefix: "wino-lm-http-test-" }),
        ),
      ),
    ),
    Layer.provideMerge(knownWorkspacesLayer),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, PlatformNodeCrypto.layer)),
  );

  const internalPathsLayer = ServerInternalPaths.layer.pipe(Layer.provide(coreLayer));

  const fenceLayer = LocalMirrorWorkspaceFence.layer.pipe(
    Layer.provide(Layer.mergeAll(coreLayer, internalPathsLayer)),
  );

  const packCacheLayer = LocalMirrorPackCache.layer().pipe(
    Layer.provide(Layer.mergeAll(coreLayer, fenceLayer)),
  );

  const mirrorServicesLayer = Layer.mergeAll(
    LocalMirrorFileService.layer().pipe(Layer.provide(packCacheLayer)),
    packCacheLayer,
    LocalMirrorWorktreeDelta.layer.pipe(Layer.provide(packCacheLayer)),
    WorkspaceWatchService.layer({ watcher }),
  ).pipe(Layer.provide(Layer.mergeAll(coreLayer, fenceLayer)));

  const routesLayer = HttpRouter.serve(
    LocalMirrorHttp.routeLayer.pipe(Layer.provide(ServerHttp.layerHttpCompression)),
  ).pipe(
    Layer.provideMerge(NodeHttpServer.layer(NodeHttp.createServer, { port: 0, host: "127.0.0.1" })),
    Layer.provideMerge(Layer.mergeAll(coreLayer, mirrorServicesLayer)),
  );

  return routesLayer;
}

describe("LocalMirrorHttp", () => {
  it.live(
    "streams binary GET/PUT with CAS 409 conflict, bypasses double compression, and enforces scopes",
    () =>
      Effect.gen(function* () {
        const workspace = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-lm-http-")),
        );

        const realWorkspace = yield* Effect.promise(() => NodeFSP.realpath(workspace));
        const manual = createManualWatcher();

        yield* Effect.ensuring(
          Effect.gen(function* () {
            const initialBytes = Uint8Array.from([0x01, 0x02, 0x03, 0x00, 0xfe, 0xff]);
            const targetPath = NodePath.join(realWorkspace, "data.bin");
            yield* Effect.promise(() => NodeFSP.writeFile(targetPath, initialBytes));

            const server = yield* HttpServer.HttpServer;
            const address = server.address;

            if (!("port" in address)) {
              throw new Error(`Expected TCP address, got ${address._tag}`);
            }

            const baseUrl = `http://127.0.0.1:${address.port}`;
            const sessions = yield* SessionStore.SessionStore;
            const auth = yield* EnvironmentAuth.EnvironmentAuth;
            const identity = yield* ServerEnvironment.ServerEnvironmentIdentity;
            const expectedEnvironmentId = yield* identity.getEnvironmentId;

            const roToken = yield* auth.exchangeBootstrapCredentialForAccessToken(
              BOOTSTRAP_TOKEN,
              [AuthFilesystemReadScope],
              requestMetadata,
            );

            const roSession = yield* sessions.verify(roToken.access_token);
            const roTicket = yield* auth.issueWebSocketTicket(roSession, { use: "local-mirror" });

            const fileUrl = `${baseUrl}${LOCAL_MIRROR_FILE_ROUTE}?workspaceRoot=${encodeURIComponent(realWorkspace)}&relativePath=${encodeURIComponent("data.bin")}`;

            // 1. Read-only ticket can GET binary file (no double compression) but is rejected on PUT with 403
            const getResp = yield* Effect.promise(() =>
              fetch(fileUrl, {
                headers: {
                  [LOCAL_MIRROR_TICKET_HEADER]: Redacted.value(roTicket.ticket),
                  "Accept-Encoding": "gzip",
                },
              }),
            );

            expect(getResp.status).toBe(200);
            expect(getResp.headers.get("content-encoding")).toBeNull();
            expect(getResp.headers.get(LOCAL_MIRROR_SHA256_HEADER)).toBe(sha256Hex(initialBytes));
            expect(getResp.headers.get(LOCAL_MIRROR_EXECUTABLE_HEADER)).toBe("0");
            expect(getResp.headers.get(LOCAL_MIRROR_ENVIRONMENT_ID_HEADER)).toBe(
              expectedEnvironmentId,
            );
            expect(getResp.headers.get(LOCAL_MIRROR_WRITABLE_HEADER)).toBe("0");
            const bodyBytes = new Uint8Array(yield* Effect.promise(() => getResp.arrayBuffer()));
            expect(Buffer.from(bodyBytes).equals(Buffer.from(initialBytes))).toBe(true);

            const roPut = yield* Effect.promise(() =>
              fetch(fileUrl, {
                method: "PUT",
                headers: {
                  [LOCAL_MIRROR_TICKET_HEADER]: Redacted.value(roTicket.ticket),
                  "If-Match": sha256Hex(initialBytes),
                },
                body: "nope",
              }),
            );

            expect(roPut.status).toBe(403);

            // 2. Read-write ticket succeeds on valid CAS PUT
            const rwToken = yield* auth.exchangeBootstrapCredentialForAccessToken(
              BOOTSTRAP_TOKEN,
              [AuthFilesystemReadScope, AuthFilesystemWriteScope],
              requestMetadata,
            );

            const rwSession = yield* sessions.verify(rwToken.access_token);
            const rwTicket = yield* auth.issueWebSocketTicket(rwSession, { use: "local-mirror" });

            const updatedBytes = new TextEncoder().encode("updated content");

            const putResp = yield* Effect.promise(() =>
              fetch(fileUrl, {
                method: "PUT",
                headers: {
                  [LOCAL_MIRROR_TICKET_HEADER]: Redacted.value(rwTicket.ticket),
                  "If-Match": sha256Hex(initialBytes),
                  [LOCAL_MIRROR_EXECUTABLE_HEADER]: "1",
                },
                body: updatedBytes,
              }),
            );

            expect(putResp.status).toBe(200);
            expect(putResp.headers.get(LOCAL_MIRROR_SHA256_HEADER)).toBe(sha256Hex(updatedBytes));
            expect(putResp.headers.get(LOCAL_MIRROR_ENVIRONMENT_ID_HEADER)).toBe(
              expectedEnvironmentId,
            );
            expect(putResp.headers.get(LOCAL_MIRROR_WRITABLE_HEADER)).toBe("1");

            // 3. Stale CAS PUT fails with 409 Conflict carrying current remote sha256
            const conflictResp = yield* Effect.promise(() =>
              fetch(fileUrl, {
                method: "PUT",
                headers: {
                  [LOCAL_MIRROR_TICKET_HEADER]: Redacted.value(rwTicket.ticket),
                  "If-Match": sha256Hex(initialBytes),
                },
                body: "stale",
              }),
            );

            expect(conflictResp.status).toBe(409);

            const conflictBody = decodeConflictResponse(
              yield* Effect.promise(() => conflictResp.json()),
            );

            expect(conflictBody.error).toBe("conflict");
            expect(conflictBody.remote?.sha256).toBe(sha256Hex(updatedBytes));
          }).pipe(Effect.provide(makeHttpTestServerLayer(realWorkspace, manual.watcher))),
          Effect.promise(() => NodeFSP.rm(workspace, { recursive: true, force: true })),
        );
      }),
  );

  it.live(
    "multiplexes /ws/local-mirror delta/invalidation events and tears down immediately on session revocation",
    () =>
      Effect.gen(function* () {
        const workspace = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-lm-ws-")),
        );

        const realWorkspace = yield* Effect.promise(() => NodeFSP.realpath(workspace));
        const manual = createManualWatcher();

        yield* Effect.ensuring(
          Effect.gen(function* () {
            const smallFile = NodePath.join(realWorkspace, "hello.ts");
            const largeFile = NodePath.join(realWorkspace, "blob.bin");
            yield* Effect.promise(() => NodeFSP.writeFile(smallFile, "v0"));
            yield* Effect.promise(() => NodeFSP.writeFile(largeFile, "v0"));

            const server = yield* HttpServer.HttpServer;
            const address = server.address;

            if (!("port" in address)) {
              throw new Error(`Expected TCP address, got ${address._tag}`);
            }

            const sessions = yield* SessionStore.SessionStore;
            const auth = yield* EnvironmentAuth.EnvironmentAuth;

            const wsToken = yield* auth.exchangeBootstrapCredentialForAccessToken(
              BOOTSTRAP_TOKEN,
              [AuthFilesystemReadScope],
              requestMetadata,
            );

            const session = yield* sessions.verify(wsToken.access_token);

            const ticket = yield* auth.issueWebSocketTicket(session, { use: "local-mirror" });

            const wsUrl = `ws://127.0.0.1:${address.port}${LOCAL_MIRROR_WS_ROUTE}?wsTicket=${encodeURIComponent(Redacted.value(ticket.ticket))}`;
            const client = yield* Effect.promise(() => openWs(wsUrl));

            client.ws.send(
              JSON.stringify({
                type: "subscribe",
                watchId: "watch-1",
                workspaceRoot: realWorkspace,
                paths: ["hello.ts", "blob.bin"],
              }),
            );

            const subAck = yield* Effect.promise(() => client.nextMessage());
            expect(subAck).toEqual({ type: "subscribed", watchId: "watch-1" });

            // Trigger inline delta (<= 64 KB)
            yield* Effect.promise(() => NodeFSP.writeFile(smallFile, "v1 remote edit"));
            manual.emit(realWorkspace, { kind: "change", fileName: "hello.ts" });
            const deltaMsg = yield* Effect.promise(() => client.nextMessage());
            expect(deltaMsg.type).toBe("delta");

            if (deltaMsg.type === "delta") {
              expect(deltaMsg.relativePath).toBe("hello.ts");
              expect(Buffer.from(deltaMsg.contentBase64, "base64").toString("utf8")).toBe(
                "v1 remote edit",
              );
            }

            // Trigger > 64 KB invalidation
            const bigPayload = new Uint8Array(LOCAL_MIRROR_INLINE_DELTA_MAX_BYTES + 64).fill(0x7f);
            yield* Effect.promise(() => NodeFSP.writeFile(largeFile, bigPayload));
            manual.emit(realWorkspace, { kind: "change", fileName: "blob.bin" });
            const invMsg = yield* Effect.promise(() => client.nextMessage());
            expect(invMsg.type).toBe("invalidate");

            if (invMsg.type === "invalidate") {
              expect(invMsg.kind).toBe("modified");
              expect(invMsg.relativePath).toBe("blob.bin");
              expect(invMsg.sha256).toBe(sha256Hex(bigPayload));
            }

            // Revoke session -> WS must close immediately with 4401
            yield* sessions.revoke(session.sessionId);
            const closeCode = yield* Effect.promise(() => client.closed);
            expect(closeCode).toBe(4401);
          }).pipe(Effect.provide(makeHttpTestServerLayer(realWorkspace, manual.watcher))),
          Effect.promise(() => NodeFSP.rm(workspace, { recursive: true, force: true })),
        );
      }),
  );
});
