// @effect-diagnostics nodeBuiltinImport:off globalFetchInEffect:off -- Integration test drives a real ephemeral Node HTTP server with fetch.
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
  LOCAL_MIRROR_FILE_ROUTE,
  LOCAL_MIRROR_IF_MATCH_NONE,
  LOCAL_MIRROR_SHA256_HEADER,
  LOCAL_MIRROR_TICKET_HEADER,
  LocalMirrorConflictResponseSchema,
} from "@t3tools/contracts";
import type { WorkspaceWatcher } from "@t3tools/shared/localMirrorWatcher";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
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

const decodeConflictResponse = Schema.decodeUnknownSync(LocalMirrorConflictResponseSchema);

function sha256Hex(data: Uint8Array | string): string {
  return NodeCrypto.createHash("sha256").update(data).digest("hex");
}

const noopWatcher: WorkspaceWatcher = {
  watchDirectory: () => ({ close: () => undefined }),
};

const BOOTSTRAP_TOKEN = "desktop-bootstrap-token-for-conflict-http";

const requestMetadata = {
  label: "Local Mirror Conflict HTTP Test",
  deviceType: "desktop" as const,
  os: "linux",
};

function makeServerLayer(allowedWorkspaceRoot: string) {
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
          ServerConfig.layerTest(allowedWorkspaceRoot, { prefix: "wino-lm-conflict-http-" }),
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
    WorkspaceWatchService.layer({ watcher: noopWatcher }),
  ).pipe(Layer.provide(Layer.mergeAll(coreLayer, fenceLayer)));

  return HttpRouter.serve(
    LocalMirrorHttp.routeLayer.pipe(Layer.provide(ServerHttp.layerHttpCompression)),
  ).pipe(
    Layer.provideMerge(NodeHttpServer.layer(NodeHttp.createServer, { port: 0, host: "127.0.0.1" })),
    Layer.provideMerge(Layer.mergeAll(coreLayer, mirrorServicesLayer)),
  );
}

describe("LocalMirrorHttp conflict CAS & Modify-vs-Delete integration", () => {
  it.live(
    "returns structured 409 Conflict for divergent edits and Modify-vs-Delete races, then converges cleanly on resolution without creating .sync-conflict files",
    () =>
      Effect.gen(function* () {
        const workspace = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-lm-conflict-srv-")),
        );

        const realWorkspace = yield* Effect.promise(() => NodeFSP.realpath(workspace));

        yield* Effect.ensuring(
          Effect.gen(function* () {
            yield* Effect.promise(async () => {
              await NodeFSP.writeFile(NodePath.join(realWorkspace, "divergent.ts"), "v0\n");
              await NodeFSP.writeFile(NodePath.join(realWorkspace, "mod-del.ts"), "v0-del\n");
              await NodeFSP.writeFile(NodePath.join(realWorkspace, "del-mod.ts"), "v0-rem\n");
            });

            const auth = yield* EnvironmentAuth.EnvironmentAuth;
            const sessions = yield* SessionStore.SessionStore;
            const server = yield* HttpServer.HttpServer;
            const address = server.address;

            if (!("port" in address)) {
              throw new Error("Expected TCP address");
            }

            const baseUrl = `http://127.0.0.1:${address.port}`;

            const issued = yield* auth.exchangeBootstrapCredentialForAccessToken(
              BOOTSTRAP_TOKEN,
              [AuthFilesystemReadScope, AuthFilesystemWriteScope],
              requestMetadata,
            );

            const authenticated = yield* sessions.verify(issued.access_token);

            const ticket = yield* auth.issueWebSocketTicket(authenticated, {
              use: "local-mirror",
            });

            const fileUrl = (rel: string) =>
              `${baseUrl}${LOCAL_MIRROR_FILE_ROUTE}?${new URLSearchParams({
                workspaceRoot: realWorkspace,
                relativePath: rel,
              }).toString()}`;

            // 1. Divergent edit: server advances to remote-v1 while client sends If-Match: sha(v0)
            const ancSha = sha256Hex("v0\n");

            yield* Effect.promise(() =>
              NodeFSP.writeFile(NodePath.join(realWorkspace, "divergent.ts"), "remote-v1\n"),
            );

            const stalePut = yield* Effect.promise(() =>
              fetch(fileUrl("divergent.ts"), {
                method: "PUT",
                headers: {
                  [LOCAL_MIRROR_TICKET_HEADER]: Redacted.value(ticket.ticket),
                  "If-Match": ancSha,
                  "Content-Type": "application/octet-stream",
                },
                body: "local-v1\n",
              }),
            );

            expect(stalePut.status).toBe(409);

            const conflictJson = decodeConflictResponse(
              yield* Effect.promise(() => stalePut.json()),
            );

            expect(conflictJson.error).toBe("conflict");
            expect(conflictJson.expectedSha256).toBe(ancSha);
            expect(conflictJson.remote?.sha256).toBe(sha256Hex("remote-v1\n"));

            // Keep Local resolution: retry PUT with current remote sha256 -> 200 OK
            const resolvedPut = yield* Effect.promise(() =>
              fetch(fileUrl("divergent.ts"), {
                method: "PUT",
                headers: {
                  [LOCAL_MIRROR_TICKET_HEADER]: Redacted.value(ticket.ticket),
                  "If-Match": conflictJson.remote!.sha256,
                  "Content-Type": "application/octet-stream",
                },
                body: "local-v1\n",
              }),
            );

            expect(resolvedPut.status).toBe(200);
            expect(resolvedPut.headers.get(LOCAL_MIRROR_SHA256_HEADER)).toBe(
              sha256Hex("local-v1\n"),
            );
            expect(
              yield* Effect.promise(() =>
                NodeFSP.readFile(NodePath.join(realWorkspace, "divergent.ts"), "utf8"),
              ),
            ).toBe("local-v1\n");

            // 2. Modify-vs-Delete (local modified, remote deleted): PUT with old ancestor sha returns 409 remote: null
            const modDelAncSha = sha256Hex("v0-del\n");
            yield* Effect.promise(() => NodeFSP.unlink(NodePath.join(realWorkspace, "mod-del.ts")));

            const modDelPut = yield* Effect.promise(() =>
              fetch(fileUrl("mod-del.ts"), {
                method: "PUT",
                headers: {
                  [LOCAL_MIRROR_TICKET_HEADER]: Redacted.value(ticket.ticket),
                  "If-Match": modDelAncSha,
                  "Content-Type": "application/octet-stream",
                },
                body: "local-kept\n",
              }),
            );

            expect(modDelPut.status).toBe(409);

            const modDelConflict = decodeConflictResponse(
              yield* Effect.promise(() => modDelPut.json()),
            );

            expect(modDelConflict.remote).toBeNull();

            // Keep Modified resolution: re-create remote using If-Match: NONE -> 200 OK
            const restorePut = yield* Effect.promise(() =>
              fetch(fileUrl("mod-del.ts"), {
                method: "PUT",
                headers: {
                  [LOCAL_MIRROR_TICKET_HEADER]: Redacted.value(ticket.ticket),
                  "If-Match": LOCAL_MIRROR_IF_MATCH_NONE,
                  "Content-Type": "application/octet-stream",
                },
                body: "local-kept\n",
              }),
            );

            expect(restorePut.status).toBe(200);
            expect(
              yield* Effect.promise(() =>
                NodeFSP.readFile(NodePath.join(realWorkspace, "mod-del.ts"), "utf8"),
              ),
            ).toBe("local-kept\n");

            // 3. Modify-vs-Delete (local deleted, remote modified): DELETE with old ancestor sha returns 409
            const delModAncSha = sha256Hex("v0-rem\n");

            yield* Effect.promise(() =>
              NodeFSP.writeFile(NodePath.join(realWorkspace, "del-mod.ts"), "remote-edited\n"),
            );

            const staleDel = yield* Effect.promise(() =>
              fetch(fileUrl("del-mod.ts"), {
                method: "DELETE",
                headers: {
                  [LOCAL_MIRROR_TICKET_HEADER]: Redacted.value(ticket.ticket),
                  "If-Match": delModAncSha,
                },
              }),
            );

            expect(staleDel.status).toBe(409);

            const delModConflict = decodeConflictResponse(
              yield* Effect.promise(() => staleDel.json()),
            );

            expect(delModConflict.remote?.sha256).toBe(sha256Hex("remote-edited\n"));

            // Confirm Delete resolution: DELETE with fresh remote sha -> 200 OK
            const confirmedDel = yield* Effect.promise(() =>
              fetch(fileUrl("del-mod.ts"), {
                method: "DELETE",
                headers: {
                  [LOCAL_MIRROR_TICKET_HEADER]: Redacted.value(ticket.ticket),
                  "If-Match": delModConflict.remote!.sha256,
                },
              }),
            );

            expect(confirmedDel.status).toBe(200);

            // Verify zero .sync-conflict sibling files were ever written to remote workspace
            const remoteEntries = yield* Effect.promise(() => NodeFSP.readdir(realWorkspace));
            expect(remoteEntries.some((entry) => entry.includes("conflict"))).toBe(false);
          }).pipe(Effect.provide(makeServerLayer(realWorkspace))),
          Effect.promise(() => NodeFSP.rm(realWorkspace, { recursive: true, force: true })),
        );
      }),
  );
});
