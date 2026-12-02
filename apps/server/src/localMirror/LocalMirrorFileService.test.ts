// @effect-diagnostics nodeBuiltinImport:off -- Tests real filesystem reads/writes and SHA-256 verification.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as PlatformNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  LOCAL_MIRROR_EXECUTABLE_HEADER,
  LOCAL_MIRROR_FILE_ROUTE,
  LOCAL_MIRROR_IF_MATCH_NONE,
  LOCAL_MIRROR_SHA256_HEADER,
  LOCAL_MIRROR_SIZE_HEADER,
  LocalMirrorConflictResponseSchema,
  LocalMirrorFileMetadataSchema,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerInternalPaths from "../auth/serverInternalPaths.ts";
import * as ServerConfig from "../config.ts";
import * as KnownWorkspaces from "../workspace/KnownWorkspaces.ts";
import * as LocalMirrorFileService from "./LocalMirrorFileService.ts";
import * as LocalMirrorWorkspaceFence from "./LocalMirrorWorkspaceFence.ts";

const decodeMetadata = Schema.decodeUnknownSync(LocalMirrorFileMetadataSchema);
const decodeConflictResponse = Schema.decodeUnknownSync(LocalMirrorConflictResponseSchema);

function sha256Hex(data: Uint8Array | string): string {
  return NodeCrypto.createHash("sha256").update(data).digest("hex");
}

function makeTestLayer(allowedWorkspaceRoot: string, maxSingleFileBytes?: number) {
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

  const serverConfigLayer = ServerConfig.layerTest(allowedWorkspaceRoot, {
    prefix: "wino-local-mirror-file-test-",
  }).pipe(Layer.provide(NodeServices.layer));

  const baseLayer = Layer.mergeAll(
    NodeServices.layer,
    PlatformNodeCrypto.layer,
    serverConfigLayer,
    knownWorkspacesLayer,
  );

  const internalPathsLayer = ServerInternalPaths.layer.pipe(Layer.provide(baseLayer));

  const fenceLayer = LocalMirrorWorkspaceFence.layer.pipe(
    Layer.provide(Layer.mergeAll(baseLayer, internalPathsLayer)),
  );

  const fileServiceLayer = LocalMirrorFileService.layer(
    maxSingleFileBytes === undefined ? undefined : { maxSingleFileBytes },
  ).pipe(Layer.provide(Layer.mergeAll(baseLayer, fenceLayer)));

  return Layer.mergeAll(baseLayer, internalPathsLayer, fenceLayer, fileServiceLayer);
}

const readBodyBytes = Effect.fn("LocalMirrorFileServiceTest.readBodyBytes")(function* (
  body: LocalMirrorFileService.LocalMirrorReadBody,
) {
  if (Predicate.isTagged(body, "Bytes")) return body.bytes;

  const chunks = yield* Stream.runCollect(body.stream);

  return Buffer.concat(chunks);
});

describe("LocalMirrorFileService", () => {
  it.live("reads binary files with exact SHA-256 and executable bit metadata", () =>
    Effect.gen(function* () {
      const platform = yield* HostProcess.Platform;

      const workspace = yield* Effect.promise(() =>
        NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-lm-read-")),
      );

      yield* Effect.ensuring(
        Effect.gen(function* () {
          const binaryPayload = Uint8Array.from([0x00, 0xff, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]);
          const filePath = NodePath.join(workspace, "scripts", "run.bin");

          yield* Effect.promise(() =>
            NodeFSP.mkdir(NodePath.dirname(filePath), { recursive: true }),
          );
          yield* Effect.promise(() => NodeFSP.writeFile(filePath, binaryPayload));

          if (platform !== "win32") {
            yield* Effect.promise(() => NodeFSP.chmod(filePath, 0o755));
          }

          const service = yield* LocalMirrorFileService.LocalMirrorFileService;

          const result = yield* service.readFile({
            workspaceRoot: workspace,
            relativePath: "scripts/run.bin",
          });

          const bytes = yield* readBodyBytes(result.body);

          expect(Buffer.from(bytes).equals(Buffer.from(binaryPayload))).toBe(true);
          expect(result.metadata.sha256).toBe(sha256Hex(binaryPayload));
          expect(result.metadata.sizeBytes).toBe(binaryPayload.byteLength);
          expect(result.metadata.relativePath).toBe("scripts/run.bin");

          if (platform !== "win32") {
            expect(result.metadata.executable).toBe(true);
          }
        }).pipe(Effect.provide(makeTestLayer(workspace))),
        Effect.promise(() => NodeFSP.rm(workspace, { recursive: true, force: true })),
      );
    }),
  );

  it.live(
    "writes via off-tree atomic staging with CAS If-Match and rejects stale writers with 409 conflict metadata",
    () =>
      Effect.gen(function* () {
        const platform = yield* HostProcess.Platform;

        const workspace = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-lm-write-")),
        );

        yield* Effect.ensuring(
          Effect.gen(function* () {
            const service = yield* LocalMirrorFileService.LocalMirrorFileService;
            const v1 = new TextEncoder().encode("version 1\n");
            const v2 = new TextEncoder().encode("version 2\n");
            const vStale = new TextEncoder().encode("stale edit\n");

            const created = yield* service.writeFile({
              workspaceRoot: workspace,
              relativePath: "src/app.ts",
              ifMatch: LOCAL_MIRROR_IF_MATCH_NONE,
              executable: false,
              bodyStream: Stream.succeed(v1),
            });

            expect(created.sha256).toBe(sha256Hex(v1));

            const updated = yield* service.writeFile({
              workspaceRoot: workspace,
              relativePath: "src/app.ts",
              ifMatch: created.sha256,
              executable: true,
              bodyStream: Stream.succeed(v2),
            });

            expect(updated.sha256).toBe(sha256Hex(v2));

            if (platform !== "win32") {
              expect(updated.executable).toBe(true);
            }

            const conflictExit = yield* service
              .writeFile({
                workspaceRoot: workspace,
                relativePath: "src/app.ts",
                ifMatch: created.sha256,
                bodyStream: Stream.succeed(vStale),
              })
              .pipe(Effect.flip);

            expect(conflictExit._tag).toBe("LocalMirrorConflictError");

            if (Predicate.isTagged(conflictExit, "LocalMirrorConflictError")) {
              expect(conflictExit.expectedSha256).toBe(created.sha256);
              expect(conflictExit.remote?.sha256).toBe(updated.sha256);
              expect(conflictExit.remote?.sizeBytes).toBe(v2.byteLength);
            }

            const diskText = yield* Effect.promise(() =>
              NodeFSP.readFile(NodePath.join(workspace, "src/app.ts"), "utf8"),
            );

            expect(diskText).toBe("version 2\n");
          }).pipe(Effect.provide(makeTestLayer(workspace))),
          Effect.promise(() => NodeFSP.rm(workspace, { recursive: true, force: true })),
        );
      }),
  );

  it.live("enforces single-file byte cap on both read and write", () =>
    Effect.gen(function* () {
      const workspace = yield* Effect.promise(() =>
        NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-lm-cap-")),
      );

      yield* Effect.ensuring(
        Effect.gen(function* () {
          const bigPayload = new Uint8Array(2048).fill(0x41);

          yield* Effect.promise(() =>
            NodeFSP.writeFile(NodePath.join(workspace, "big.bin"), bigPayload),
          );

          const service = yield* LocalMirrorFileService.LocalMirrorFileService;

          const readErr = yield* service
            .readFile({ workspaceRoot: workspace, relativePath: "big.bin" })
            .pipe(Effect.flip);

          expect(readErr._tag).toBe("LocalMirrorFileTooLargeError");

          const writeErr = yield* service
            .writeFile({
              workspaceRoot: workspace,
              relativePath: "upload.bin",
              ifMatch: LOCAL_MIRROR_IF_MATCH_NONE,
              bodyStream: Stream.succeed(bigPayload),
            })
            .pipe(Effect.flip);

          expect(writeErr._tag).toBe("LocalMirrorFileTooLargeError");
        }).pipe(Effect.provide(makeTestLayer(workspace, 1024))),
        Effect.promise(() => NodeFSP.rm(workspace, { recursive: true, force: true })),
      );
    }),
  );

  it.effect("streams reads larger than the 1 MB inline buffer threshold cleanly", () =>
    Effect.gen(function* () {
      const workspace = yield* Effect.promise(() =>
        NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "local-mirror-stream-")),
      );

      yield* Effect.ensuring(
        Effect.gen(function* () {
          const payload = new Uint8Array(1024 * 1024 + 4096);

          for (let i = 0; i < payload.length; i += 1) {
            payload[i] = i % 251;
          }

          yield* Effect.promise(() =>
            NodeFSP.writeFile(NodePath.join(workspace, "large.bin"), payload),
          );

          const service = yield* LocalMirrorFileService.LocalMirrorFileService;

          const read = yield* service.readFile({
            workspaceRoot: workspace,
            relativePath: "large.bin",
          });

          expect(Predicate.isTagged(read.body, "Stream")).toBe(true);

          if (!Predicate.isTagged(read.body, "Stream")) return;

          const chunks = yield* Stream.runCollect(read.body.stream);
          const actual = Buffer.concat(Array.from(chunks));

          expect(read.metadata.sizeBytes).toBe(payload.length);
          expect(read.metadata.sha256).toBe(sha256Hex(payload));
          expect(actual.length).toBe(payload.length);
          expect(sha256Hex(actual)).toBe(sha256Hex(payload));
        }).pipe(Effect.provide(makeTestLayer(workspace))),
        Effect.promise(() => NodeFSP.rm(workspace, { recursive: true, force: true })),
      );
    }),
  );

  it("exposes wire header and schema constants cleanly", () => {
    expect(LOCAL_MIRROR_FILE_ROUTE).toBe("/api/local-mirror/file");
    expect(LOCAL_MIRROR_SHA256_HEADER).toBe("x-local-mirror-sha256");
    expect(LOCAL_MIRROR_EXECUTABLE_HEADER).toBe("x-local-mirror-executable");
    expect(LOCAL_MIRROR_SIZE_HEADER).toBe("x-local-mirror-size");

    const decodedMeta = decodeMetadata({
      relativePath: "a.txt",
      sha256: sha256Hex("a"),
      sizeBytes: 1,
      mtimeMs: 1234,
      executable: false,
    });

    expect(decodedMeta.relativePath).toBe("a.txt");

    const decodedConflict = decodeConflictResponse({
      error: "conflict",
      expectedSha256: LOCAL_MIRROR_IF_MATCH_NONE,
      remote: decodedMeta,
    });

    expect(decodedConflict.remote?.sha256).toBe(decodedMeta.sha256);
  });

  it.live(
    "propagates portable relative symlinks in manifest/ops while rejecting absolute and escaping symlinks",
    () =>
      Effect.gen(function* () {
        const workspace = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-lm-symlink-")),
        );

        const outside = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-lm-outside-")),
        );

        yield* Effect.ensuring(
          Effect.gen(function* () {
            yield* Effect.promise(async () => {
              await NodeFSP.mkdir(NodePath.join(workspace, "src"), { recursive: true });
              await NodeFSP.writeFile(
                NodePath.join(workspace, "src", "target.txt"),
                "hello\r\nworld\n",
              );
              await NodeFSP.writeFile(NodePath.join(outside, "secret.txt"), "secret\n");
              await NodeFSP.symlink(
                "./target.txt",
                NodePath.join(workspace, "src", "portable-link.txt"),
              );
              await NodeFSP.symlink(
                NodePath.join(outside, "secret.txt"),
                NodePath.join(workspace, "src", "abs-link.txt"),
              );
              await NodeFSP.symlink(
                "../../outside-escape.txt",
                NodePath.join(workspace, "src", "escape-link.txt"),
              );
            });

            const service = yield* LocalMirrorFileService.LocalMirrorFileService;

            const manifest = yield* service.scanManifest({ workspaceRoot: workspace });

            const symlinkEntries = manifest.entries.filter((e) => e.kind === "symlink");
            expect(symlinkEntries).toHaveLength(1);
            expect(symlinkEntries[0]).toMatchObject({
              kind: "symlink",
              relativePath: "src/portable-link.txt",
              target: "./target.txt",
            });

            expect(manifest.skippedSymlinks).toEqual([
              { relativePath: "src/abs-link.txt", reason: "absolute_target" },
              { relativePath: "src/escape-link.txt", reason: "escapes_root" },
            ]);

            // applyOp({ op: "symlink" }) allows portable relative links and rejects escaping/absolute ones.
            const created = yield* service.applyOp({
              op: "symlink",
              workspaceRoot: workspace,
              relativePath: "src/created-link.txt",
              target: "./target.txt",
            });

            expect(created).toEqual({ ok: true, op: "symlink" });
            expect(
              yield* Effect.promise(() =>
                NodeFSP.readlink(NodePath.join(workspace, "src", "created-link.txt")),
              ),
            ).toBe("./target.txt");

            const blockedAbs = yield* service
              .applyOp({
                op: "symlink",
                workspaceRoot: workspace,
                relativePath: "src/bad-abs.txt",
                target: "/etc/passwd",
              })
              .pipe(Effect.flip);

            expect(blockedAbs._tag).toBe("LocalMirrorPathBlockedError");

            const blockedEscape = yield* service
              .applyOp({
                op: "symlink",
                workspaceRoot: workspace,
                relativePath: "src/bad-escape.txt",
                target: "../../escape.txt",
              })
              .pipe(Effect.flip);

            expect(blockedEscape._tag).toBe("LocalMirrorPathBlockedError");
          }).pipe(Effect.provide(makeTestLayer(workspace))),
          Effect.promise(async () => {
            await NodeFSP.rm(workspace, { recursive: true, force: true });
            await NodeFSP.rm(outside, { recursive: true, force: true });
          }),
        );
      }),
  );

  it.live(
    "deduplicates NFC-colliding disk entries and handles case-only renames preserving verbatim CRLF bytes",
    () =>
      Effect.gen(function* () {
        const workspace = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-lm-nfc-case-")),
        );

        yield* Effect.ensuring(
          Effect.gen(function* () {
            const crlfBytes = new TextEncoder().encode("alpha\r\nbeta\ngamma\r\n");

            yield* Effect.promise(async () => {
              await NodeFSP.writeFile(NodePath.join(workspace, "Foo.ts"), crlfBytes);
              await NodeFSP.writeFile(NodePath.join(workspace, "caf\u00e9.md"), "nfc\n");
              await NodeFSP.writeFile(NodePath.join(workspace, "cafe\u0301.md"), "nfd\n");
            });

            const service = yield* LocalMirrorFileService.LocalMirrorFileService;
            const manifest = yield* service.scanManifest({ workspaceRoot: workspace });

            const cafeEntries = manifest.entries.filter(
              (entry) => entry.relativePath === "caf\u00e9.md",
            );

            // Must emit a single canonical NFC entry without duplicating.
            expect(cafeEntries).toHaveLength(1);

            // Case-only rename Foo.ts -> foo.ts preserves verbatim CRLF bytes.
            const renamed = yield* service.applyOp({
              op: "rename",
              workspaceRoot: workspace,
              fromRelativePath: "Foo.ts",
              toRelativePath: "foo.ts",
              expectedFromSha256: sha256Hex(crlfBytes),
            });

            expect(renamed).toEqual({ ok: true, op: "rename" });

            const read = yield* service.readFile({
              workspaceRoot: workspace,
              relativePath: "foo.ts",
            });

            const actualBytes = yield* readBodyBytes(read.body);
            expect(Buffer.from(actualBytes).equals(Buffer.from(crlfBytes))).toBe(true);
          }).pipe(Effect.provide(makeTestLayer(workspace))),
          Effect.promise(() => NodeFSP.rm(workspace, { recursive: true, force: true })),
        );
      }),
  );
});
