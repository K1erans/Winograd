// @effect-diagnostics nodeBuiltinImport:off globalFetch:off globalFetchInEffect:off -- Integration tests drive real git worktrees and an ephemeral Node HTTP server.
import * as NodeChildProcess from "node:child_process";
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
  LOCAL_MIRROR_DELTA_COUNT_HEADER,
  LOCAL_MIRROR_DELTA_ENCODING_HEADER,
  LOCAL_MIRROR_FILE_ROUTE,
  LOCAL_MIRROR_IF_MATCH_NONE,
  LOCAL_MIRROR_SHA256_HEADER,
  LOCAL_MIRROR_TICKET_HEADER,
  LOCAL_MIRROR_WORKTREE_DELTA_ROUTE,
  LOCAL_MIRROR_WS_ROUTE,
  LOCAL_MIRROR_ZSTD_DICT_ENCODING,
  LocalMirrorWatchServerMessageSchema,
  LocalMirrorWorktreeDeltaMetaSchema,
  type LocalMirrorWatchServerMessage,
} from "@t3tools/contracts";
import {
  compressZstdWithDictionary,
  createWorktreeDeltaFrameDecoder,
  decodeWorktreeDeltaFramePayload,
  decodeWorktreeDeltaRecords,
  decompressZstd,
  decompressZstdWithDictionary,
  LOCAL_MIRROR_DELTA_OP,
  LOCAL_MIRROR_WORKTREE_DELTA_FRAME_KIND,
  type LocalMirrorWorktreeDeltaRecord,
} from "@t3tools/shared/localMirrorDictDelta";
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

const decodeDeltaMeta = Schema.decodeUnknownSync(
  Schema.fromJsonString(LocalMirrorWorktreeDeltaMetaSchema),
);

const decodeWatchServerMessage = Schema.decodeUnknownSync(
  Schema.fromJsonString(LocalMirrorWatchServerMessageSchema),
);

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

function openWs(url: string) {
  return new Promise<{
    readonly ws: WebSocket;
    readonly nextMessage: () => Promise<LocalMirrorWatchServerMessage>;
  }>((resolve, reject) => {
    const ws = new globalThis.WebSocket(url);
    const backlog: LocalMirrorWatchServerMessage[] = [];
    const waiters: Array<(msg: LocalMirrorWatchServerMessage) => void> = [];

    ws.addEventListener("message", (event) => {
      const text = Predicate.isString(event.data) ? event.data : "";
      const msg = decodeWatchServerMessage(text);
      const waiter = waiters.shift();

      if (waiter) waiter(msg);
      else backlog.push(msg);
    });

    ws.addEventListener("open", () => {
      resolve({
        ws,
        nextMessage: () => {
          const queued = backlog.shift();

          if (queued) return Promise.resolve(queued);

          return new Promise<LocalMirrorWatchServerMessage>((res) => waiters.push(res));
        },
      });
    });

    ws.addEventListener("error", () => reject(new Error("WebSocket failed to open")));
  });
}

const noopWatcher: WorkspaceWatcher = {
  watchDirectory: () => ({ close: () => undefined }),
};

const BOOTSTRAP_TOKEN = "desktop-bootstrap-token-for-worktree-delta";

const requestMetadata = {
  label: "Local Mirror Worktree Delta Test",
  deviceType: "desktop" as const,
  os: "linux",
};

function sha256Hex(bytes: Uint8Array): string {
  return NodeCrypto.createHash("sha256").update(bytes).digest("hex");
}

function runGit(cwd: string, args: readonly string[]): string {
  return NodeChildProcess.execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  }).trim();
}

function makeServerLayer(allowedRoots: readonly string[], watcher: WorkspaceWatcher = noopWatcher) {
  const knownWorkspacesLayer = Layer.succeed(
    KnownWorkspaces.KnownWorkspaces,
    KnownWorkspaces.KnownWorkspaces.of({
      contains: (candidate) =>
        Effect.sync(() => {
          const resolvedCandidate = NodePath.resolve(candidate);

          return allowedRoots.some((root) => {
            const resolvedAllowed = NodePath.resolve(root);

            return (
              resolvedCandidate === resolvedAllowed ||
              resolvedCandidate.startsWith(`${resolvedAllowed}${NodePath.sep}`)
            );
          });
        }),
      assertContains: (candidate) =>
        Effect.gen(function* () {
          const resolvedCandidate = NodePath.resolve(candidate);

          const allowed = allowedRoots.some((root) => {
            const resolvedAllowed = NodePath.resolve(root);

            return (
              resolvedCandidate === resolvedAllowed ||
              resolvedCandidate.startsWith(`${resolvedAllowed}${NodePath.sep}`)
            );
          });

          if (!allowed) {
            return yield* new KnownWorkspaces.UnknownWorkspaceError({ cwd: candidate });
          }

          return resolvedCandidate;
        }),
    }),
  );

  const primaryRoot = allowedRoots[0] ?? NodeOS.tmpdir();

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
        Layer.provide(ServerConfig.layerTest(primaryRoot, { prefix: "wino-lm-wt-delta-test-" })),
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

  return HttpRouter.serve(
    LocalMirrorHttp.routeLayer.pipe(Layer.provide(ServerHttp.layerHttpCompression)),
  ).pipe(
    Layer.provideMerge(NodeHttpServer.layer(NodeHttp.createServer, { port: 0, host: "127.0.0.1" })),
    Layer.provideMerge(Layer.mergeAll(coreLayer, mirrorServicesLayer)),
  );
}

function decodeDeltaStream(bytes: Uint8Array) {
  const decoder = createWorktreeDeltaFrameDecoder();
  const frames = decoder.push(bytes);
  expect(decoder.pendingBytes()).toBe(0);

  let meta: ReturnType<typeof decodeDeltaMeta> | null = null;
  const records: LocalMirrorWorktreeDeltaRecord[] = [];
  let sawDone = false;

  for (const frame of frames) {
    if (frame.kind === LOCAL_MIRROR_WORKTREE_DELTA_FRAME_KIND.META) {
      const raw = decodeWorktreeDeltaFramePayload(frame.encoding, frame.payload);
      meta = decodeDeltaMeta(new TextDecoder().decode(raw));
    } else if (frame.kind === LOCAL_MIRROR_WORKTREE_DELTA_FRAME_KIND.RECORDS) {
      const raw = decodeWorktreeDeltaFramePayload(frame.encoding, frame.payload);
      records.push(...decodeWorktreeDeltaRecords(raw));
    } else if (frame.kind === LOCAL_MIRROR_WORKTREE_DELTA_FRAME_KIND.DONE) {
      sawDone = true;
    }
  }

  return { meta, records, sawDone };
}

describe("LocalMirrorWorktreeDelta & POST /api/local-mirror/worktree-delta", () => {
  it.live(
    "streams per-file Zstd dictionary deltas for git commit/worktree diffs with exact byte-for-byte integrity",
    () =>
      Effect.gen(function* () {
        const tmpRoot = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-wt-delta-git-")),
        );

        const realTmpRoot = yield* Effect.promise(() => NodeFSP.realpath(tmpRoot));
        const repoDir = NodePath.join(realTmpRoot, "repo");
        const wtDir = NodePath.join(realTmpRoot, "wt-feature");

        yield* Effect.ensuring(
          Effect.gen(function* () {
            const baseSourceLines = Array.from({ length: 300 }, (_, i) => {
              const digest = NodeCrypto.createHash("sha256").update(`base-${i}`).digest("hex");

              return `export const fn_${i} = () => "${digest}";`;
            });

            const baseSource = `${baseSourceLines.join("\n")}\n`;

            const baseBinary = new Uint8Array(16 * 1024);

            for (let i = 0; i < baseBinary.length; i++) {
              baseBinary[i] = (i * 29 + 7) & 0xff;
            }

            const nextSourceLines = [...baseSourceLines];
            nextSourceLines[120] = `export const fn_120 = () => "BRANCH_FEATURE_PATCH";`;
            const nextSource = `${nextSourceLines.join("\n")}\n`;

            const nextBinary = new Uint8Array(baseBinary);
            nextBinary[4096] = 0xde;
            nextBinary[4097] = 0xad;

            const addedContent = `${Array.from({ length: 40 }, (_, i) => `export const addedOnBranch_${i} = "worktree-feature-module-value-${i}";`).join("\n")}\n`;
            const scriptContent = "#!/bin/sh\necho hello\n";

            const baseCommitSha = yield* Effect.promise(async () => {
              await NodeFSP.mkdir(NodePath.join(repoDir, "src"), { recursive: true });
              await NodeFSP.mkdir(NodePath.join(repoDir, "assets"), { recursive: true });
              await NodeFSP.mkdir(NodePath.join(repoDir, "scripts"), { recursive: true });

              runGit(repoDir, ["init", "-b", "main"]);
              await NodeFSP.writeFile(NodePath.join(repoDir, "src", "big.ts"), baseSource);
              await NodeFSP.writeFile(NodePath.join(repoDir, "src", "removed.ts"), "old\n");
              await NodeFSP.writeFile(NodePath.join(repoDir, "assets", "data.bin"), baseBinary);
              await NodeFSP.writeFile(NodePath.join(repoDir, "scripts", "run.sh"), scriptContent, {
                mode: 0o644,
              });
              runGit(repoDir, ["add", "."]);
              runGit(repoDir, ["commit", "-m", "base commit"]);
              const baseSha = runGit(repoDir, ["rev-parse", "HEAD"]);

              runGit(repoDir, ["worktree", "add", "-b", "feature", wtDir]);
              await NodeFSP.writeFile(NodePath.join(wtDir, "src", "big.ts"), nextSource);
              await NodeFSP.unlink(NodePath.join(wtDir, "src", "removed.ts"));
              await NodeFSP.writeFile(NodePath.join(wtDir, "src", "added.ts"), addedContent);
              await NodeFSP.writeFile(NodePath.join(wtDir, "src", "empty.txt"), new Uint8Array(0));
              await NodeFSP.writeFile(NodePath.join(wtDir, "assets", "data.bin"), nextBinary);
              await NodeFSP.chmod(NodePath.join(wtDir, "scripts", "run.sh"), 0o755);
              runGit(wtDir, ["add", "-A"]);
              runGit(wtDir, ["update-index", "--chmod=+x", "scripts/run.sh"]);
              runGit(wtDir, ["commit", "-m", "feature commit"]);

              // Also add an uncommitted untracked file in the live worktree.
              await NodeFSP.writeFile(
                NodePath.join(wtDir, "src", "untracked.ts"),
                "export const u = 1;\n",
              );

              return baseSha;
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

            const response = yield* Effect.promise(() =>
              fetch(`${baseUrl}${LOCAL_MIRROR_WORKTREE_DELTA_ROUTE}`, {
                method: "POST",
                headers: {
                  "Content-Type": "application/json",
                  [LOCAL_MIRROR_TICKET_HEADER]: Redacted.value(roTicket.ticket),
                },
                body: JSON.stringify({
                  workspaceRoot: wtDir,
                  baseCommitSha,
                }),
              }),
            );

            expect(response.status).toBe(200);
            expect(response.headers.get("content-encoding")).toBe("identity");

            const bodyBytes = new Uint8Array(yield* Effect.promise(() => response.arrayBuffer()));

            const { meta, records, sawDone } = decodeDeltaStream(bodyBytes);

            expect(records.map((r) => r.relativePath).sort()).toEqual([
              "assets/data.bin",
              "scripts/run.sh",
              "src/added.ts",
              "src/big.ts",
              "src/empty.txt",
              "src/removed.ts",
              "src/untracked.ts",
            ]);
            expect(Number(response.headers.get(LOCAL_MIRROR_DELTA_COUNT_HEADER))).toBe(7);

            expect(sawDone).toBe(true);
            expect(meta).not.toBeNull();
            expect(meta?.baseCommitSha).toBe(baseCommitSha);
            expect(meta?.targetCommitSha).toMatch(/^[0-9a-f]{40}$/);

            const byPath = new Map(records.map((r) => [r.relativePath, r]));

            // Modified text file uses DICT_DELTA_ZSTD and is dramatically smaller than full source
            const bigRec = byPath.get("src/big.ts");
            expect(bigRec?.op).toBe(LOCAL_MIRROR_DELTA_OP.DICT_DELTA_ZSTD);
            expect(bigRec!.payload.byteLength).toBeLessThan(nextSource.length / 20);

            const restoredBig = yield* Effect.promise(() =>
              decompressZstdWithDictionary(bigRec!.payload, new TextEncoder().encode(baseSource)),
            );

            expect(new TextDecoder().decode(restoredBig)).toBe(nextSource);

            // Modified binary file uses DICT_DELTA_ZSTD and reconstructs byte-for-byte
            const binRec = byPath.get("assets/data.bin");
            expect(binRec?.op).toBe(LOCAL_MIRROR_DELTA_OP.DICT_DELTA_ZSTD);

            const restoredBin = yield* Effect.promise(() =>
              decompressZstdWithDictionary(binRec!.payload, baseBinary),
            );

            expect(Buffer.compare(Buffer.from(restoredBin), Buffer.from(nextBinary))).toBe(0);

            // Added file (committed) + untracked file
            const addedRec = byPath.get("src/added.ts");
            expect(addedRec?.op).toBe(LOCAL_MIRROR_DELTA_OP.FULL_ZSTD);
            const restoredAdded = yield* Effect.promise(() => decompressZstd(addedRec!.payload));
            expect(new TextDecoder().decode(restoredAdded)).toBe(addedContent);

            const untrackedRec = byPath.get("src/untracked.ts");
            expect(untrackedRec).toBeDefined();

            // Empty file
            const emptyRec = byPath.get("src/empty.txt");
            expect(emptyRec?.op).toBe(LOCAL_MIRROR_DELTA_OP.FULL_RAW);
            expect(emptyRec?.payload.byteLength).toBe(0);
            expect(emptyRec?.sha256).toBe(sha256Hex(new Uint8Array(0)));

            // Exec-bit only change -> CHMOD
            const scriptRec = byPath.get("scripts/run.sh");
            expect(scriptRec?.op).toBe(LOCAL_MIRROR_DELTA_OP.CHMOD);
            expect(scriptRec?.executable).toBe(true);

            // Deleted file -> DELETE
            const delRec = byPath.get("src/removed.ts");
            expect(delRec?.op).toBe(LOCAL_MIRROR_DELTA_OP.DELETE);
          }).pipe(Effect.provide(makeServerLayer([realTmpRoot]))),
          Effect.promise(() => NodeFSP.rm(tmpRoot, { recursive: true, force: true })),
        );
      }),
  );

  it.live(
    "computes Zstd dictionary deltas between two fenced worktrees including dotfiles and rejects unauthorized baseWorkspaceRoot",
    () =>
      Effect.gen(function* () {
        const tmpRoot = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-wt-delta-pair-")),
        );

        const realTmpRoot = yield* Effect.promise(() => NodeFSP.realpath(tmpRoot));
        const baseDir = NodePath.join(realTmpRoot, "base");
        const targetDir = NodePath.join(realTmpRoot, "target");

        const outsideDir = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-wt-delta-outside-")),
        );

        yield* Effect.ensuring(
          Effect.gen(function* () {
            const baseText = `${Array.from({ length: 120 }, (_, i) => `k_${i}=${NodeCrypto.createHash("sha256").update(`v${i}`).digest("hex")}`).join("\n")}\n`;
            const targetText = baseText.replace("k_50=", "k_50=CHANGED_");

            yield* Effect.promise(async () => {
              await NodeFSP.mkdir(baseDir, { recursive: true });
              await NodeFSP.mkdir(targetDir, { recursive: true });
              await NodeFSP.writeFile(NodePath.join(baseDir, ".env"), baseText);
              await NodeFSP.writeFile(NodePath.join(baseDir, "old.txt"), "remove me");
              await NodeFSP.writeFile(NodePath.join(targetDir, ".env"), targetText);
              await NodeFSP.writeFile(NodePath.join(targetDir, "new.txt"), "added");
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

            // Unauthorized baseWorkspaceRoot must be blocked (403)
            const blockedResp = yield* Effect.promise(() =>
              fetch(`${baseUrl}${LOCAL_MIRROR_WORKTREE_DELTA_ROUTE}`, {
                method: "POST",
                headers: {
                  "Content-Type": "application/json",
                  [LOCAL_MIRROR_TICKET_HEADER]: Redacted.value(roTicket.ticket),
                },
                body: JSON.stringify({
                  workspaceRoot: targetDir,
                  baseWorkspaceRoot: outsideDir,
                }),
              }),
            );

            expect(blockedResp.status).toBe(403);

            // Invalid baseCommitSha ref injection must be rejected (400)
            const invalidRefResp = yield* Effect.promise(() =>
              fetch(`${baseUrl}${LOCAL_MIRROR_WORKTREE_DELTA_ROUTE}`, {
                method: "POST",
                headers: {
                  "Content-Type": "application/json",
                  [LOCAL_MIRROR_TICKET_HEADER]: Redacted.value(roTicket.ticket),
                },
                body: JSON.stringify({
                  workspaceRoot: targetDir,
                  baseCommitSha: "--exec=evil",
                }),
              }),
            );

            expect(invalidRefResp.status).toBe(400);

            // Authorized sibling comparison produces DICT_DELTA_ZSTD for `.env`
            const okResp = yield* Effect.promise(() =>
              fetch(`${baseUrl}${LOCAL_MIRROR_WORKTREE_DELTA_ROUTE}`, {
                method: "POST",
                headers: {
                  "Content-Type": "application/json",
                  [LOCAL_MIRROR_TICKET_HEADER]: Redacted.value(roTicket.ticket),
                },
                body: JSON.stringify({
                  workspaceRoot: targetDir,
                  baseWorkspaceRoot: baseDir,
                }),
              }),
            );

            expect(okResp.status).toBe(200);

            const { records } = decodeDeltaStream(
              new Uint8Array(yield* Effect.promise(() => okResp.arrayBuffer())),
            );

            const byPath = new Map(records.map((r) => [r.relativePath, r]));

            const envRec = byPath.get(".env");
            expect(envRec?.op).toBe(LOCAL_MIRROR_DELTA_OP.DICT_DELTA_ZSTD);

            const restoredEnv = yield* Effect.promise(() =>
              decompressZstdWithDictionary(envRec!.payload, new TextEncoder().encode(baseText)),
            );

            expect(new TextDecoder().decode(restoredEnv)).toBe(targetText);
            expect(byPath.get("old.txt")?.op).toBe(LOCAL_MIRROR_DELTA_OP.DELETE);
            expect(byPath.get("new.txt")).toBeDefined();
          }).pipe(Effect.provide(makeServerLayer([baseDir, targetDir]))),
          Effect.promise(() =>
            Promise.all([
              NodeFSP.rm(tmpRoot, { recursive: true, force: true }),
              NodeFSP.rm(outsideDir, { recursive: true, force: true }),
            ]),
          ),
        );
      }),
  );

  it.live(
    "supports per-file Zstd dictionary delta bodies on PUT /api/local-mirror/file and <=64KB WS inline dict-delta frames",
    () =>
      Effect.gen(function* () {
        const workspace = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-live-dict-delta-")),
        );

        const realWorkspace = yield* Effect.promise(() => NodeFSP.realpath(workspace));
        const manual = createManualWatcher();

        yield* Effect.ensuring(
          Effect.gen(function* () {
            const encoder = new TextEncoder();

            const v1Lines = Array.from({ length: 300 }, (_, i) => {
              const digest = NodeCrypto.createHash("sha256").update(`live-${i}`).digest("hex");

              return `export const v_${i} = "${digest}";`;
            });

            const v1Text = `${v1Lines.join("\n")}\n`;
            const v1Bytes = encoder.encode(v1Text);
            const v1Sha = sha256Hex(v1Bytes);

            const v2Lines = [...v1Lines];
            v2Lines[100] = `export const v_100 = "LIVE_PUT_DICT_DELTA_EDIT";`;
            const v2Text = `${v2Lines.join("\n")}\n`;
            const v2Bytes = encoder.encode(v2Text);
            const v2Sha = sha256Hex(v2Bytes);

            const v3Lines = [...v2Lines];
            v3Lines[200] = `export const v_200 = "LIVE_WS_DICT_DELTA_EDIT";`;
            const v3Text = `${v3Lines.join("\n")}\n`;
            const v3Bytes = encoder.encode(v3Text);
            const v3Sha = sha256Hex(v3Bytes);

            const liveFilePath = NodePath.join(realWorkspace, "live.ts");
            yield* Effect.promise(() => NodeFSP.writeFile(liveFilePath, v1Bytes));

            const server = yield* HttpServer.HttpServer;
            const address = server.address;

            if (!("port" in address)) throw new Error("Expected TCP server");
            const baseUrl = `http://127.0.0.1:${address.port}`;

            const sessions = yield* SessionStore.SessionStore;
            const auth = yield* EnvironmentAuth.EnvironmentAuth;

            const rwToken = yield* auth.exchangeBootstrapCredentialForAccessToken(
              BOOTSTRAP_TOKEN,
              [AuthFilesystemReadScope, AuthFilesystemWriteScope],
              requestMetadata,
            );

            const rwSession = yield* sessions.verify(rwToken.access_token);
            const rwTicket = yield* auth.issueWebSocketTicket(rwSession, { use: "local-mirror" });

            // 1. PUT /api/local-mirror/file with X-Local-Mirror-Delta: zstd-dict
            const putDelta = yield* Effect.promise(() =>
              compressZstdWithDictionary(v2Bytes, v1Bytes),
            );

            expect(putDelta.byteLength).toBeLessThan(v2Bytes.byteLength / 20);

            const fileUrl = `${baseUrl}${LOCAL_MIRROR_FILE_ROUTE}?workspaceRoot=${encodeURIComponent(realWorkspace)}&relativePath=${encodeURIComponent("live.ts")}`;

            // Reject zstd-dict when If-Match is NONE
            const noneResp = yield* Effect.promise(() =>
              fetch(fileUrl, {
                method: "PUT",
                headers: {
                  [LOCAL_MIRROR_TICKET_HEADER]: Redacted.value(rwTicket.ticket),
                  "If-Match": LOCAL_MIRROR_IF_MATCH_NONE,
                  [LOCAL_MIRROR_DELTA_ENCODING_HEADER]: LOCAL_MIRROR_ZSTD_DICT_ENCODING,
                },
                body: putDelta,
              }),
            );

            expect(noneResp.status).toBe(400);

            // Reject stale If-Match with 409 Conflict
            const staleResp = yield* Effect.promise(() =>
              fetch(fileUrl, {
                method: "PUT",
                headers: {
                  [LOCAL_MIRROR_TICKET_HEADER]: Redacted.value(rwTicket.ticket),
                  "If-Match": "f".repeat(64),
                  [LOCAL_MIRROR_DELTA_ENCODING_HEADER]: LOCAL_MIRROR_ZSTD_DICT_ENCODING,
                },
                body: putDelta,
              }),
            );

            expect(staleResp.status).toBe(409);

            // Valid zstd-dict PUT applies exact v2 bytes atomically
            const okPut = yield* Effect.promise(() =>
              fetch(fileUrl, {
                method: "PUT",
                headers: {
                  [LOCAL_MIRROR_TICKET_HEADER]: Redacted.value(rwTicket.ticket),
                  "If-Match": v1Sha,
                  [LOCAL_MIRROR_DELTA_ENCODING_HEADER]: LOCAL_MIRROR_ZSTD_DICT_ENCODING,
                },
                body: putDelta,
              }),
            );

            expect(okPut.status).toBe(200);
            expect(okPut.headers.get(LOCAL_MIRROR_SHA256_HEADER)).toBe(v2Sha);

            const onDiskAfterPut = yield* Effect.promise(() => NodeFSP.readFile(liveFilePath));
            expect(Buffer.compare(onDiskAfterPut, Buffer.from(v2Bytes))).toBe(0);

            // 2. /ws/local-mirror with supportsZstdDictDelta: true emits inline zstd-dict delta frames
            const wsUrl = `ws://127.0.0.1:${address.port}${LOCAL_MIRROR_WS_ROUTE}?wsTicket=${encodeURIComponent(Redacted.value(rwTicket.ticket))}`;
            const client = yield* Effect.promise(() => openWs(wsUrl));

            client.ws.send(
              JSON.stringify({
                type: "subscribe",
                watchId: "w-dict",
                workspaceRoot: realWorkspace,
                paths: ["live.ts"],
                supportsZstdDictDelta: true,
              }),
            );

            const subAck = yield* Effect.promise(() => client.nextMessage());
            expect(subAck).toEqual({ type: "subscribed", watchId: "w-dict" });

            // Remote edit v2 -> v3 triggers inline zstd-dict delta against known v2 blob!
            yield* Effect.promise(() => NodeFSP.writeFile(liveFilePath, v3Bytes));
            manual.emit(realWorkspace, { kind: "change", fileName: "live.ts" });

            const deltaMsg = yield* Effect.promise(() => client.nextMessage());
            expect(deltaMsg.type).toBe("delta");

            if (deltaMsg.type === "delta") {
              expect(deltaMsg.encoding).toBe("zstd-dict");
              expect(deltaMsg.baseSha256).toBe(v2Sha);
              expect(deltaMsg.sha256).toBe(v3Sha);
              const compressedBytes = new Uint8Array(Buffer.from(deltaMsg.contentBase64, "base64"));
              expect(compressedBytes.byteLength).toBeLessThan(v3Bytes.byteLength / 20);

              const reconstructed = yield* Effect.promise(() =>
                decompressZstdWithDictionary(compressedBytes, v2Bytes),
              );

              expect(Buffer.compare(Buffer.from(reconstructed), Buffer.from(v3Bytes))).toBe(0);
            }

            client.ws.close();
          }).pipe(Effect.provide(makeServerLayer([realWorkspace], manual.watcher))),
          Effect.promise(() => NodeFSP.rm(workspace, { recursive: true, force: true })),
        );
      }),
  );
});
