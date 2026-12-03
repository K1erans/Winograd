// @effect-diagnostics nodeBuiltinImport:off globalFetch:off globalFetchInEffect:off -- Integration tests drive real git worktrees and an ephemeral Node HTTP server.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as C from "@t3tools/contracts";
import * as Dict from "@t3tools/shared/localMirrorDictDelta";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as ServerConfig from "../config.ts";
import * as PackCache from "./LocalMirrorPackCache.ts";
import * as H from "./testHarness.ts";

const OP = Dict.LOCAL_MIRROR_DELTA_OP;

describe("LocalMirrorWorktreeDelta & POST /api/local-mirror/worktree-delta", () => {
  it.live(
    "streams git deltas with dict compression, gitignored .env (H7), project filters (M7), fenced baseEntries (M6), --batch-check skip (M8), type-change T (M9), and internal exclusion (C1)",
    () =>
      H.withTempDir("wino-wt-delta-git-", (tmp) => {
        const repo = NodePath.join(tmp, "repo");
        const wt = NodePath.join(tmp, "wt-feature");
        const stateBase = NodePath.join(tmp, ".t3-state");

        return Effect.gen(function* () {
          const cfg = yield* ServerConfig.ServerConfig;

          const baseLines = Array.from(
            { length: 250 },
            (_, i) =>
              `export const fn_${i} = () => "${NodeCrypto.createHash("sha256").update(`b-${i}`).digest("hex")}";`,
          );

          const baseSrc = `${baseLines.join("\n")}\n`;
          const nextSrc = `${baseLines.map((l, i) => (i === 100 ? `export const fn_100 = () => "PATCHED";` : l)).join("\n")}\n`;
          const baseBin = new Uint8Array(16 * 1024).map((_, i) => (i * 29 + 7) & 0xff);
          const nextBin = new Uint8Array(baseBin);
          nextBin[4096] = 0xde;
          const addedSrc = `${Array.from({ length: 40 }, (_, i) => `export const add_${i} = "val-${i}";`).join("\n")}\n`;

          const { baseSha, targetSha } = yield* Effect.promise(async () => {
            await NodeFSP.mkdir(repo, { recursive: true });
            H.runGit(repo, ["init", "-b", "main"]);
            await H.writeFiles(repo, {
              ".gitignore": ".env\n",
              "src/big.ts": baseSrc,
              "src/removed.ts": "old\n",
              "src/to-link.ts": "was-file\n",
              "assets/data.bin": baseBin,
              "scripts/run.sh": { body: "#!/bin/sh\necho ok\n", mode: 0o644 },
            });
            H.runGit(repo, ["add", "."]);
            H.runGit(repo, ["commit", "-m", "base"]);
            const bSha = H.runGit(repo, ["rev-parse", "HEAD"]);

            H.runGit(repo, ["worktree", "add", "-b", "feature", wt]);
            await H.writeFiles(wt, {
              "src/big.ts": nextSrc,
              "src/added.ts": addedSrc,
              "src/empty.txt": new Uint8Array(0),
              "assets/data.bin": nextBin,
              "datasets/skip.csv": "a,b\n",
              "src/oversized.bin": Buffer.alloc(60_000, 0x42),
            });
            await NodeFSP.unlink(NodePath.join(wt, "src/removed.ts"));

            if (symlinksSupported) {
              await NodeFSP.unlink(NodePath.join(wt, "src/to-link.ts"));
              await NodeFSP.symlink("./added.ts", NodePath.join(wt, "src/to-link.ts"));
            }

            await NodeFSP.chmod(NodePath.join(wt, "scripts/run.sh"), 0o755);
            H.runGit(wt, ["add", "-A"]);
            H.runGit(wt, ["update-index", "--chmod=+x", "scripts/run.sh"]);
            H.runGit(wt, ["commit", "-m", "feature"]);
            const tSha = H.runGit(wt, ["rev-parse", "HEAD"]);
            await H.writeFiles(wt, {
              "src/untracked.ts": "export const u = 1;\n",
              ".env": "API_KEY=from-worktree\n",
            });
            await H.writeFiles(cfg.secretsDir, { "leak.key": "NOPE" });

            return { baseSha: bSha, targetSha: tSha };
          });

          const url = `${yield* H.getTestBaseUrl}${C.LOCAL_MIRROR_WORKTREE_DELTA_ROUTE}`;
          const { ticket } = yield* H.mintTestTicket([C.AuthFilesystemReadScope]);

          const resp = yield* H.postJson(url, ticket, {
            workspaceRoot: wt,
            baseCommitSha: baseSha,
            maxBulkFileBytes: 40_000,
            baseEntries: [
              { relativePath: "../outside-secret.txt", sha256: "a".repeat(64), executable: false },
              { relativePath: ".git/config", sha256: "a".repeat(64), executable: false },
            ],
          });

          expect([resp.status, resp.headers.get("content-encoding")]).toEqual([200, "identity"]);

          const { meta, records, sawDone } = H.decodeDeltaBytes(
            new Uint8Array(yield* Effect.promise(() => resp.arrayBuffer())),
          );

          expect([
            sawDone,
            Number(resp.headers.get(C.LOCAL_MIRROR_DELTA_COUNT_HEADER)),
            meta?.appliedFilter,
          ]).toEqual([true, records.length, { includeGlobs: [], excludeGlobs: ["datasets/**"] }]);

          const byPath = new Map(records.map((r) => [r.relativePath, r]));
          expect([
            byPath.has(".env"),
            byPath.has("datasets/skip.csv"),
            records.some((r) => /leak\.key|outside-secret|\.git/.test(r.relativePath)),
          ]).toEqual([true, false, false]);

          if (symlinksSupported) expect(byPath.get("src/to-link.ts")?.op).toBe(OP.DELETE);

          const big = byPath.get("src/big.ts")!;
          expect([big.op, big.payload.byteLength < nextSrc.length / 15]).toEqual([
            OP.DICT_DELTA_ZSTD,
            true,
          ]);
          expect(
            new TextDecoder().decode(
              yield* Effect.promise(() =>
                Dict.decompressZstdWithDictionary(big.payload, new TextEncoder().encode(baseSrc)),
              ),
            ),
          ).toBe(nextSrc);

          const bin = byPath.get("assets/data.bin")!;
          expect(bin.op).toBe(OP.DICT_DELTA_ZSTD);
          expect(
            Buffer.compare(
              Buffer.from(
                yield* Effect.promise(() =>
                  Dict.decompressZstdWithDictionary(bin.payload, baseBin),
                ),
              ),
              Buffer.from(nextBin),
            ),
          ).toBe(0);
          expect(
            new TextDecoder().decode(
              yield* Effect.promise(() => Dict.decompressZstd(byPath.get("src/added.ts")!.payload)),
            ),
          ).toBe(addedSrc);
          expect([
            byPath.get("src/empty.txt")?.op,
            byPath.get("scripts/run.sh")?.op,
            byPath.get("src/removed.ts")?.op,
            byPath.has("src/untracked.ts"),
          ]).toEqual([OP.FULL_RAW, OP.CHMOD, OP.DELETE, true]);

          const cResp = yield* H.postJson(url, ticket, {
            workspaceRoot: wt,
            baseCommitSha: baseSha,
            targetCommitSha: targetSha,
            maxBulkFileBytes: 40_000,
          });

          const cDec = H.decodeDeltaBytes(
            new Uint8Array(yield* Effect.promise(() => cResp.arrayBuffer())),
          );

          expect([
            cDec.meta?.skippedLargeFiles.some((s) => s.relativePath === "src/oversized.bin"),
            cDec.records.some((r) => r.relativePath === "src/oversized.bin"),
          ]).toEqual([true, false]);
        }).pipe(
          Effect.provide(
            H.makeMirrorHttpLayer([tmp], {
              configBaseDir: stateBase,
              filter: { includeGlobs: [], excludeGlobs: ["datasets/**"] },
            }),
          ),
        );
      }),
  );

  it.live(
    "diffs sibling fenced worktrees and rejects unauthorized baseWorkspaceRoot or ref injection",
    () =>
      H.withTempDir("wino-wt-pair-", (tmp) =>
        H.withTempDir("wino-wt-out-", (outside) => {
          const baseDir = NodePath.join(tmp, "base");
          const targetDir = NodePath.join(tmp, "target");

          return Effect.gen(function* () {
            const baseText = `${Array.from({ length: 100 }, (_, i) => `k_${i}=${NodeCrypto.createHash("sha256").update(`v${i}`).digest("hex")}`).join("\n")}\n`;
            const targetText = baseText.replace("k_50=", "k_50=CHANGED_");
            yield* Effect.promise(async () => {
              await H.writeFiles(baseDir, { ".env": baseText, "old.txt": "rm" });
              await H.writeFiles(targetDir, { ".env": targetText, "new.txt": "add" });
            });
            const url = `${yield* H.getTestBaseUrl}${C.LOCAL_MIRROR_WORKTREE_DELTA_ROUTE}`;
            const { ticket } = yield* H.mintTestTicket([C.AuthFilesystemReadScope]);
            expect(
              (yield* H.postJson(url, ticket, {
                workspaceRoot: targetDir,
                baseWorkspaceRoot: outside,
              })).status,
            ).toBe(403);
            expect(
              (yield* H.postJson(url, ticket, {
                workspaceRoot: targetDir,
                baseCommitSha: "--exec=evil",
              })).status,
            ).toBe(400);

            const ok = yield* H.postJson(url, ticket, {
              workspaceRoot: targetDir,
              baseWorkspaceRoot: baseDir,
            });

            expect(ok.status).toBe(200);

            const byPath = new Map(
              H.decodeDeltaBytes(
                new Uint8Array(yield* Effect.promise(() => ok.arrayBuffer())),
              ).records.map((r) => [r.relativePath, r]),
            );

            expect(byPath.get(".env")?.op).toBe(OP.DICT_DELTA_ZSTD);
            expect(
              new TextDecoder().decode(
                yield* Effect.promise(() =>
                  Dict.decompressZstdWithDictionary(
                    byPath.get(".env")!.payload,
                    new TextEncoder().encode(baseText),
                  ),
                ),
              ),
            ).toBe(targetText);
            expect([byPath.get("old.txt")?.op, byPath.has("new.txt")]).toEqual([OP.DELETE, true]);
          }).pipe(Effect.provide(H.makeMirrorHttpLayer([baseDir, targetDir])));
        }),
      ),
  );

  it.live(
    "supports zstd-dict PUT (marking pack cache dirty, M2) and WS inline zstd-dict delta frames",
    () =>
      H.withTempDir("wino-live-dict-", (root) => {
        const manual = H.createManualWatcher();

        return Effect.gen(function* () {
          const enc = new TextEncoder();

          const v1L = Array.from(
            { length: 250 },
            (_, i) =>
              `export const v_${i} = "${NodeCrypto.createHash("sha256").update(`l-${i}`).digest("hex")}";`,
          );

          const v1 = enc.encode(`${v1L.join("\n")}\n`);
          const v2L = v1L.map((l, i) => (i === 100 ? `export const v_100 = "PUT_EDIT";` : l));
          const v2 = enc.encode(`${v2L.join("\n")}\n`);

          const v3 = enc.encode(
            `${v2L.map((l, i) => (i === 200 ? `export const v_200 = "WS_EDIT";` : l)).join("\n")}\n`,
          );

          const filePath = NodePath.join(root, "live.ts");
          yield* Effect.promise(() => NodeFSP.writeFile(filePath, v1));
          const packCache = yield* PackCache.LocalMirrorPackCache;
          yield* packCache.warmWorkspace({ workspaceRoot: root });

          const baseUrl = yield* H.getTestBaseUrl;

          const { ticket } = yield* H.mintTestTicket([
            C.AuthFilesystemReadScope,
            C.AuthFilesystemWriteScope,
          ]);

          const delta = yield* Effect.promise(() => Dict.compressZstdWithDictionary(v2, v1));
          const fileUrl = `${baseUrl}${C.LOCAL_MIRROR_FILE_ROUTE}?workspaceRoot=${encodeURIComponent(root)}&relativePath=live.ts`;

          const put = (ifMatch: string) =>
            H.httpReq(fileUrl, {
              method: "PUT",
              headers: {
                [C.LOCAL_MIRROR_TICKET_HEADER]: ticket,
                "If-Match": ifMatch,
                [C.LOCAL_MIRROR_DELTA_ENCODING_HEADER]: C.LOCAL_MIRROR_ZSTD_DICT_ENCODING,
              },
              body: delta,
            });

          expect([
            (yield* put(C.LOCAL_MIRROR_IF_MATCH_NONE)).status,
            (yield* put("f".repeat(64))).status,
          ]).toEqual([400, 409]);
          const ok = yield* put(H.sha256Hex(v1));
          expect([
            ok.status,
            ok.headers.get(C.LOCAL_MIRROR_SHA256_HEADER),
            (yield* packCache.getCacheStats(root))!.revision > 1,
          ]).toEqual([200, H.sha256Hex(v2), true]);

          const client = yield* Effect.promise(() =>
            H.openWatchWs(
              `${baseUrl.replace("http://", "ws://")}${C.LOCAL_MIRROR_WS_ROUTE}?wsTicket=${encodeURIComponent(ticket)}`,
            ),
          );

          client.ws.send(
            JSON.stringify({
              type: "subscribe",
              watchId: "w-dict",
              workspaceRoot: root,
              paths: ["live.ts"],
              supportsZstdDictDelta: true,
            }),
          );
          expect(yield* Effect.promise(() => client.nextMessage())).toEqual({
            type: "subscribed",
            watchId: "w-dict",
          });

          yield* Effect.promise(() => NodeFSP.writeFile(filePath, v3));
          manual.emit(root, { kind: "change", fileName: "live.ts" });
          const msg = yield* Effect.promise(() => client.nextMessage());
          expect(msg.type === "delta" && msg.encoding).toBe("zstd-dict");

          if (msg.type === "delta") {
            const restored = yield* Effect.promise(() =>
              Dict.decompressZstdWithDictionary(
                new Uint8Array(Buffer.from(msg.contentBase64, "base64")),
                v2,
              ),
            );

            expect(Buffer.compare(Buffer.from(restored), Buffer.from(v3))).toBe(0);
          }

          client.ws.close();
        }).pipe(Effect.provide(H.makeMirrorHttpLayer([root], { watcher: manual.watcher })));
      }),
  );
});
