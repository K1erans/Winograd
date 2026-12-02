// @effect-diagnostics nodeBuiltinImport:off globalFetch:off globalFetchInEffect:off -- Integration test drives a real ephemeral Node HTTP server with fetch.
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
  LOCAL_MIRROR_MANIFEST_ROUTE,
  LOCAL_MIRROR_OPS_ROUTE,
  LOCAL_MIRROR_PACK_ROUTE,
  LOCAL_MIRROR_TICKET_HEADER,
  LocalMirrorManifestResponseSchema,
  LocalMirrorPackMetaSchema,
} from "@t3tools/contracts";
import {
  createPackFrameDecoder,
  decodeDedupFileRecords,
  decodePackFramePayload,
  LOCAL_MIRROR_PACK_FRAME_KIND,
} from "@t3tools/shared/localMirrorPack";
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

const decodeManifest = Schema.decodeUnknownSync(LocalMirrorManifestResponseSchema);
const decodePackMeta = Schema.decodeUnknownSync(LocalMirrorPackMetaSchema);

function sha256Hex(data: Uint8Array | string): string {
  return NodeCrypto.createHash("sha256").update(data).digest("hex");
}

const noopWatcher: WorkspaceWatcher = {
  watchDirectory: () => ({ close: () => undefined }),
};

const BOOTSTRAP_TOKEN = "desktop-bootstrap-token-for-workspace-http";

const requestMetadata = {
  label: "Local Mirror Workspace HTTP Test",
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
          ServerConfig.layerTest(allowedWorkspaceRoot, { prefix: "wino-lm-ws-http-test-" }),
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

describe("LocalMirrorHttp workspace endpoints", () => {
  it.live(
    "serves denylist-filtered manifest and streaming Zstd/gzip pack with Content-Encoding: identity",
    () =>
      Effect.gen(function* () {
        const workspace = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-lm-pack-")),
        );

        const realWorkspace = yield* Effect.promise(() => NodeFSP.realpath(workspace));

        yield* Effect.ensuring(
          Effect.gen(function* () {
            // Seed workspace with synced files (including .env & notes), heavy/excluded dirs, and editor temp files
            yield* Effect.promise(async () => {
              await NodeFSP.mkdir(NodePath.join(realWorkspace, "src"), { recursive: true });
              await NodeFSP.mkdir(NodePath.join(realWorkspace, "empty-dir"), { recursive: true });
              await NodeFSP.mkdir(NodePath.join(realWorkspace, ".git", "hooks"), {
                recursive: true,
              });
              await NodeFSP.mkdir(NodePath.join(realWorkspace, "node_modules", "pkg"), {
                recursive: true,
              });
              await NodeFSP.mkdir(NodePath.join(realWorkspace, "dist"), { recursive: true });
              await NodeFSP.mkdir(NodePath.join(realWorkspace, ".yarn", "cache"), {
                recursive: true,
              });

              await NodeFSP.writeFile(NodePath.join(realWorkspace, ".env"), "SECRET=1\n");
              await NodeFSP.writeFile(NodePath.join(realWorkspace, "notes.md"), "local note\n");
              await NodeFSP.writeFile(
                NodePath.join(realWorkspace, "src", "index.ts"),
                "export const a = 1;\n",
              );
              await NodeFSP.writeFile(
                NodePath.join(realWorkspace, "src", "dup.ts"),
                "export const a = 1;\n",
              );
              await NodeFSP.writeFile(
                NodePath.join(realWorkspace, "src", "run.sh"),
                "#!/bin/sh\necho ok\n",
                { mode: 0o755 },
              );
              await NodeFSP.writeFile(
                NodePath.join(realWorkspace, "src", "big.bin"),
                new Uint8Array(2048).fill(0x41),
              );

              // Excluded VCS, heavy trees, and temp files
              await NodeFSP.writeFile(NodePath.join(realWorkspace, ".git", "config"), "[core]\n");
              await NodeFSP.writeFile(
                NodePath.join(realWorkspace, "node_modules", "pkg", "index.js"),
                "module.exports = 1;\n",
              );
              await NodeFSP.writeFile(NodePath.join(realWorkspace, "dist", "bundle.js"), "/* */");
              await NodeFSP.writeFile(
                NodePath.join(realWorkspace, ".yarn", "cache", "pkg.zip"),
                "zip",
              );
              await NodeFSP.writeFile(NodePath.join(realWorkspace, ".DS_Store"), "mac");
              await NodeFSP.writeFile(NodePath.join(realWorkspace, "src", ".#index.ts"), "emacs");
              await NodeFSP.writeFile(NodePath.join(realWorkspace, "src", "index.ts.swp"), "vim");
              await NodeFSP.writeFile(
                NodePath.join(realWorkspace, "src", "index.ts___jb_tmp___"),
                "jb",
              );
            });

            const server = yield* HttpServer.HttpServer;
            const address = server.address;

            if (!("port" in address)) throw new Error("Expected TCP server");

            const baseUrl = `http://127.0.0.1:${address.port}`;
            const sessions = yield* SessionStore.SessionStore;
            const auth = yield* EnvironmentAuth.EnvironmentAuth;

            const roToken = yield* auth.exchangeBootstrapCredentialForAccessToken(
              BOOTSTRAP_TOKEN,
              [AuthFilesystemReadScope],
              requestMetadata,
            );

            const roSession = yield* sessions.verify(roToken.access_token);
            const roTicket = yield* auth.issueWebSocketTicket(roSession, { use: "local-mirror" });

            // 1. POST /api/local-mirror/manifest
            const manifestResp = yield* Effect.promise(() =>
              fetch(`${baseUrl}${LOCAL_MIRROR_MANIFEST_ROUTE}`, {
                method: "POST",
                headers: {
                  [LOCAL_MIRROR_TICKET_HEADER]: Redacted.value(roTicket.ticket),
                  "Content-Type": "application/json",
                },
                body: JSON.stringify({
                  workspaceRoot: realWorkspace,
                  maxBulkFileBytes: 1024,
                }),
              }),
            );

            expect(manifestResp.status).toBe(200);
            const manifest = decodeManifest(yield* Effect.promise(() => manifestResp.json()));
            const entryPaths = manifest.entries.map((entry) => entry.relativePath).sort();

            expect(entryPaths).toEqual([
              ".env",
              ".yarn",
              "empty-dir",
              "notes.md",
              "src",
              "src/dup.ts",
              "src/index.ts",
              "src/run.sh",
            ]);
            expect(entryPaths).not.toContain(".yarn/cache");
            expect(manifest.skippedLargeFiles.map((file) => file.relativePath)).toEqual([
              "src/big.bin",
            ]);

            const runEntry = manifest.entries.find((e) => e.relativePath === "src/run.sh");
            expect(runEntry?.kind === "file" && runEntry.executable).toBe(true);

            // 2. GET /api/local-mirror/pack (Zstd & gzip)
            for (const encoding of ["zstd", "gzip"] as const) {
              const packUrl = `${baseUrl}${LOCAL_MIRROR_PACK_ROUTE}?workspaceRoot=${encodeURIComponent(realWorkspace)}&encoding=${encoding}&maxBulkFileBytes=1024`;

              const packResp = yield* Effect.promise(() =>
                fetch(packUrl, {
                  headers: {
                    [LOCAL_MIRROR_TICKET_HEADER]: Redacted.value(roTicket.ticket),
                    "Accept-Encoding": "gzip",
                  },
                }),
              );

              expect(packResp.status).toBe(200);
              expect(packResp.headers.get("content-encoding")).toBe("identity");

              const rawBytes = new Uint8Array(yield* Effect.promise(() => packResp.arrayBuffer()));
              const decoder = createPackFrameDecoder();
              const frames = decoder.push(rawBytes);

              expect(decoder.pendingBytes()).toBe(0);
              expect(frames[0]?.kind).toBe(LOCAL_MIRROR_PACK_FRAME_KIND.META);
              expect(frames.at(-1)?.kind).toBe(LOCAL_MIRROR_PACK_FRAME_KIND.DONE);

              const metaJson = new TextDecoder().decode(
                decodePackFramePayload(frames[0]!.encoding, frames[0]!.payload),
              );

              const meta = decodePackMeta(JSON.parse(metaJson));
              expect(meta.dirs).toContain("empty-dir");
              expect(meta.skippedLargeFiles.map((f) => f.relativePath)).toEqual(["src/big.bin"]);

              const unpacked = new Map<
                string,
                { sha256: string; executable: boolean; text: string }
              >();

              for (const frame of frames) {
                if (
                  frame.kind === LOCAL_MIRROR_PACK_FRAME_KIND.WAVE0 ||
                  frame.kind === LOCAL_MIRROR_PACK_FRAME_KIND.WAVE1 ||
                  frame.kind === LOCAL_MIRROR_PACK_FRAME_KIND.WAVE2 ||
                  frame.kind === LOCAL_MIRROR_PACK_FRAME_KIND.WAVE3
                ) {
                  const payload = decodePackFramePayload(frame.encoding, frame.payload);
                  const records = decodeDedupFileRecords(payload);

                  for (const rec of records) {
                    const text = new TextDecoder().decode(rec.bytes);

                    for (const rel of rec.paths) {
                      unpacked.set(rel, {
                        sha256: rec.sha256,
                        executable: rec.executable,
                        text,
                      });
                    }
                  }
                }
              }

              expect([...unpacked.keys()].sort()).toEqual([
                ".env",
                "notes.md",
                "src/dup.ts",
                "src/index.ts",
                "src/run.sh",
              ]);
              expect(unpacked.get(".env")?.text).toBe("SECRET=1\n");
              expect(unpacked.get("src/run.sh")?.executable).toBe(true);
            }
          }).pipe(Effect.provide(makeServerLayer(realWorkspace))),
          Effect.promise(() => NodeFSP.rm(workspace, { recursive: true, force: true })),
        );
      }),
  );

  it.live(
    "enforces CAS DELETE /file and fenced POST /ops (mkdir, rename, rmdir) with write scope",
    () =>
      Effect.gen(function* () {
        const workspace = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-lm-ops-")),
        );

        const realWorkspace = yield* Effect.promise(() => NodeFSP.realpath(workspace));

        yield* Effect.ensuring(
          Effect.gen(function* () {
            const initialContent = "hello world";
            const initialSha = sha256Hex(initialContent);
            yield* Effect.promise(() =>
              NodeFSP.writeFile(NodePath.join(realWorkspace, "a.txt"), initialContent),
            );

            const server = yield* HttpServer.HttpServer;
            const address = server.address;

            if (!("port" in address)) throw new Error("Expected TCP server");

            const baseUrl = `http://127.0.0.1:${address.port}`;
            const sessions = yield* SessionStore.SessionStore;
            const auth = yield* EnvironmentAuth.EnvironmentAuth;

            const roToken = yield* auth.exchangeBootstrapCredentialForAccessToken(
              BOOTSTRAP_TOKEN,
              [AuthFilesystemReadScope],
              requestMetadata,
            );

            const roTicket = yield* auth.issueWebSocketTicket(
              yield* sessions.verify(roToken.access_token),
              { use: "local-mirror" },
            );

            // Read-only cannot mkdir or delete
            const roOps = yield* Effect.promise(() =>
              fetch(`${baseUrl}${LOCAL_MIRROR_OPS_ROUTE}`, {
                method: "POST",
                headers: {
                  [LOCAL_MIRROR_TICKET_HEADER]: Redacted.value(roTicket.ticket),
                  "Content-Type": "application/json",
                },
                body: JSON.stringify({
                  op: "mkdir",
                  workspaceRoot: realWorkspace,
                  relativePath: "nested/dir",
                }),
              }),
            );

            expect(roOps.status).toBe(403);

            const rwToken = yield* auth.exchangeBootstrapCredentialForAccessToken(
              BOOTSTRAP_TOKEN,
              [AuthFilesystemReadScope, AuthFilesystemWriteScope],
              requestMetadata,
            );

            const rwTicket = yield* auth.issueWebSocketTicket(
              yield* sessions.verify(rwToken.access_token),
              { use: "local-mirror" },
            );

            // RW mkdir succeeds
            const mkdirResp = yield* Effect.promise(() =>
              fetch(`${baseUrl}${LOCAL_MIRROR_OPS_ROUTE}`, {
                method: "POST",
                headers: {
                  [LOCAL_MIRROR_TICKET_HEADER]: Redacted.value(rwTicket.ticket),
                  "Content-Type": "application/json",
                },
                body: JSON.stringify({
                  op: "mkdir",
                  workspaceRoot: realWorkspace,
                  relativePath: "nested/dir",
                }),
              }),
            );

            expect(mkdirResp.status).toBe(200);

            // RW rename with stale sha fails 409; valid sha succeeds
            const staleRename = yield* Effect.promise(() =>
              fetch(`${baseUrl}${LOCAL_MIRROR_OPS_ROUTE}`, {
                method: "POST",
                headers: {
                  [LOCAL_MIRROR_TICKET_HEADER]: Redacted.value(rwTicket.ticket),
                  "Content-Type": "application/json",
                },
                body: JSON.stringify({
                  op: "rename",
                  workspaceRoot: realWorkspace,
                  fromRelativePath: "a.txt",
                  toRelativePath: "nested/dir/b.txt",
                  expectedFromSha256: "0".repeat(64),
                }),
              }),
            );

            expect(staleRename.status).toBe(409);

            const okRename = yield* Effect.promise(() =>
              fetch(`${baseUrl}${LOCAL_MIRROR_OPS_ROUTE}`, {
                method: "POST",
                headers: {
                  [LOCAL_MIRROR_TICKET_HEADER]: Redacted.value(rwTicket.ticket),
                  "Content-Type": "application/json",
                },
                body: JSON.stringify({
                  op: "rename",
                  workspaceRoot: realWorkspace,
                  fromRelativePath: "a.txt",
                  toRelativePath: "nested/dir/b.txt",
                  expectedFromSha256: initialSha,
                }),
              }),
            );

            expect(okRename.status).toBe(200);

            // Blocked rename into .git fails 403
            const blockedRename = yield* Effect.promise(() =>
              fetch(`${baseUrl}${LOCAL_MIRROR_OPS_ROUTE}`, {
                method: "POST",
                headers: {
                  [LOCAL_MIRROR_TICKET_HEADER]: Redacted.value(rwTicket.ticket),
                  "Content-Type": "application/json",
                },
                body: JSON.stringify({
                  op: "rename",
                  workspaceRoot: realWorkspace,
                  fromRelativePath: "nested/dir/b.txt",
                  toRelativePath: ".git/hooks/evil",
                }),
              }),
            );

            expect(blockedRename.status).toBe(403);

            // CAS DELETE: stale sha -> 409, matching sha -> 200
            const deleteUrl = `${baseUrl}${LOCAL_MIRROR_FILE_ROUTE}?workspaceRoot=${encodeURIComponent(realWorkspace)}&relativePath=${encodeURIComponent("nested/dir/b.txt")}`;

            const staleDel = yield* Effect.promise(() =>
              fetch(deleteUrl, {
                method: "DELETE",
                headers: {
                  [LOCAL_MIRROR_TICKET_HEADER]: Redacted.value(rwTicket.ticket),
                  "If-Match": "0".repeat(64),
                },
              }),
            );

            expect(staleDel.status).toBe(409);

            const okDel = yield* Effect.promise(() =>
              fetch(deleteUrl, {
                method: "DELETE",
                headers: {
                  [LOCAL_MIRROR_TICKET_HEADER]: Redacted.value(rwTicket.ticket),
                  "If-Match": initialSha,
                },
              }),
            );

            expect(okDel.status).toBe(200);

            // RW rmdir removes empty directory
            const rmdirResp = yield* Effect.promise(() =>
              fetch(`${baseUrl}${LOCAL_MIRROR_OPS_ROUTE}`, {
                method: "POST",
                headers: {
                  [LOCAL_MIRROR_TICKET_HEADER]: Redacted.value(rwTicket.ticket),
                  "Content-Type": "application/json",
                },
                body: JSON.stringify({
                  op: "rmdir",
                  workspaceRoot: realWorkspace,
                  relativePath: "nested/dir",
                }),
              }),
            );

            expect(rmdirResp.status).toBe(200);
          }).pipe(Effect.provide(makeServerLayer(realWorkspace))),
          Effect.promise(() => NodeFSP.rm(workspace, { recursive: true, force: true })),
        );
      }),
  );

  it.live(
    "serves sharded wave packs (wave=0..3, shard=0..3) and invalidates dirty overlay on PUT /file",
    () =>
      Effect.gen(function* () {
        const workspace = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-lm-shard-http-")),
        );

        const realWorkspace = yield* Effect.promise(() => NodeFSP.realpath(workspace));

        yield* Effect.ensuring(
          Effect.gen(function* () {
            yield* Effect.promise(async () => {
              await NodeFSP.mkdir(NodePath.join(realWorkspace, "src"), { recursive: true });
              await NodeFSP.writeFile(
                NodePath.join(realWorkspace, "package.json"),
                '{"name":"sharded"}\n',
              );

              for (let i = 0; i < 6; i++) {
                await NodeFSP.writeFile(
                  NodePath.join(realWorkspace, "src", `file-${i}.ts`),
                  `export const f${i} = ${i};\n`,
                );
              }
            });

            const server = yield* HttpServer.HttpServer;
            const address = server.address;

            if (!("port" in address)) throw new Error("Expected TCP server");

            const baseUrl = `http://127.0.0.1:${address.port}`;
            const sessions = yield* SessionStore.SessionStore;
            const auth = yield* EnvironmentAuth.EnvironmentAuth;
            const packCache = yield* LocalMirrorPackCache.LocalMirrorPackCache;

            const rwToken = yield* auth.exchangeBootstrapCredentialForAccessToken(
              BOOTSTRAP_TOKEN,
              [AuthFilesystemReadScope, AuthFilesystemWriteScope],
              requestMetadata,
            );

            const rwTicket = yield* auth.issueWebSocketTicket(
              yield* sessions.verify(rwToken.access_token),
              { use: "local-mirror" },
            );

            const headers = {
              [LOCAL_MIRROR_TICKET_HEADER]: Redacted.value(rwTicket.ticket),
            };

            // Warm cache explicitly
            yield* packCache.warmWorkspace({ workspaceRoot: realWorkspace });

            // Invalid wave / shard query params return 400
            const badWave = yield* Effect.promise(() =>
              fetch(
                `${baseUrl}${LOCAL_MIRROR_PACK_ROUTE}?workspaceRoot=${encodeURIComponent(realWorkspace)}&wave=9`,
                { headers },
              ),
            );

            expect(badWave.status).toBe(400);

            const badShard = yield* Effect.promise(() =>
              fetch(
                `${baseUrl}${LOCAL_MIRROR_PACK_ROUTE}?workspaceRoot=${encodeURIComponent(realWorkspace)}&wave=1&shard=4&shards=4`,
                { headers },
              ),
            );

            expect(badShard.status).toBe(400);

            // Fetch Wave 0 + 4 Wave 1 shards in parallel
            const [w0Resp, ...w1Resps] = yield* Effect.promise(() =>
              Promise.all([
                fetch(
                  `${baseUrl}${LOCAL_MIRROR_PACK_ROUTE}?workspaceRoot=${encodeURIComponent(realWorkspace)}&wave=0`,
                  { headers },
                ),
                ...Array.from({ length: 4 }, (_, shard) =>
                  fetch(
                    `${baseUrl}${LOCAL_MIRROR_PACK_ROUTE}?workspaceRoot=${encodeURIComponent(realWorkspace)}&wave=1&shard=${shard}&shards=4`,
                    { headers },
                  ),
                ),
              ]),
            );

            expect(w0Resp.status).toBe(200);
            expect(w0Resp.headers.get("x-local-mirror-pack-cache")).toBe("warm");

            const files = new Set<string>();

            for (const resp of [w0Resp, ...w1Resps]) {
              expect(resp.status).toBe(200);
              const raw = new Uint8Array(yield* Effect.promise(() => resp.arrayBuffer()));
              const decoder = createPackFrameDecoder();

              for (const frame of decoder.push(raw)) {
                if (
                  frame.kind === LOCAL_MIRROR_PACK_FRAME_KIND.WAVE0 ||
                  frame.kind === LOCAL_MIRROR_PACK_FRAME_KIND.WAVE1
                ) {
                  for (const rec of decodeDedupFileRecords(
                    decodePackFramePayload(frame.encoding, frame.payload),
                  )) {
                    for (const rel of rec.paths) files.add(rel);
                  }
                }
              }
            }

            expect([...files].sort()).toEqual([
              "package.json",
              "src/file-0.ts",
              "src/file-1.ts",
              "src/file-2.ts",
              "src/file-3.ts",
              "src/file-4.ts",
              "src/file-5.ts",
            ]);

            // PUT /file invalidates warm cache via dirty overlay
            const oldSha = sha256Hex("export const f0 = 0;\n");

            const putResp = yield* Effect.promise(() =>
              fetch(
                `${baseUrl}${LOCAL_MIRROR_FILE_ROUTE}?workspaceRoot=${encodeURIComponent(realWorkspace)}&relativePath=${encodeURIComponent("src/file-0.ts")}`,
                {
                  method: "PUT",
                  headers: {
                    ...headers,
                    "If-Match": oldSha,
                  },
                  body: "export const f0 = 777;\n",
                },
              ),
            );

            expect(putResp.status).toBe(200);

            yield* packCache.awaitPendingRebuilds();

            const afterPutResp = yield* Effect.promise(() =>
              fetch(
                `${baseUrl}${LOCAL_MIRROR_PACK_ROUTE}?workspaceRoot=${encodeURIComponent(realWorkspace)}&wave=1&shard=0&shards=4`,
                { headers },
              ),
            );

            expect(afterPutResp.status).toBe(200);

            const afterRaw = new Uint8Array(
              yield* Effect.promise(() => afterPutResp.arrayBuffer()),
            );

            const afterDecoder = createPackFrameDecoder();
            const afterFrames = afterDecoder.push(afterRaw);
            let latestFile0 = "";

            for (const frame of afterFrames) {
              if (
                frame.kind === LOCAL_MIRROR_PACK_FRAME_KIND.WAVE1 ||
                frame.kind === LOCAL_MIRROR_PACK_FRAME_KIND.OVERLAY
              ) {
                for (const rec of decodeDedupFileRecords(
                  decodePackFramePayload(frame.encoding, frame.payload),
                )) {
                  if (rec.paths.includes("src/file-0.ts")) {
                    latestFile0 = new TextDecoder().decode(rec.bytes);
                  }
                }
              }
            }

            expect(latestFile0).toBe("export const f0 = 777;\n");
          }).pipe(Effect.provide(makeServerLayer(realWorkspace))),
          Effect.promise(() => NodeFSP.rm(workspace, { recursive: true, force: true })),
        );
      }),
  );
});
