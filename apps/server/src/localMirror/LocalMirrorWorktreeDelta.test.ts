// @effect-diagnostics nodeBuiltinImport:off globalFetch:off globalFetchInEffect:off -- Integration tests drive real git worktrees and an ephemeral Node HTTP server.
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

const genLines = (n: number, p: string) =>
  Array.from({ length: n }, (_, i) => `export const ${p}_${i} = "${H.sha256Hex(`${p}-${i}`)}";`);

const decDict = (delta: Uint8Array, base: Uint8Array) =>
  Effect.promise(() => Dict.decompressZstdWithDictionary(delta, base));

const decZstd = (buf: Uint8Array) => Effect.promise(() => Dict.decompressZstd(buf));

const runGitDelta = (tmp: string) => {
  const repo = NodePath.join(tmp, "repo");
  const wt = NodePath.join(tmp, "wt-feature");
  const stateBase = NodePath.join(tmp, ".t3-state");

  return Effect.gen(function* () {
    const cfg = yield* ServerConfig.ServerConfig;
    const baseLines = genLines(250, "fn");
    const baseSrc = `${baseLines.join("\n")}\n`;
    const nextSrc = `${baseLines.map((l, i) => (i === 100 ? `export const fn_100 = "PATCHED";` : l)).join("\n")}\n`;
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

    const { meta, records, sawDone } = H.decodeDeltaBytes(yield* H.httpBuf(resp));
    const byPath = new Map(records.map((r) => [r.relativePath, r]));
    const big = byPath.get("src/big.ts")!;
    const bin = byPath.get("assets/data.bin")!;
    expect([
      resp.status,
      resp.headers.get("content-encoding"),
      sawDone,
      Number(resp.headers.get(C.LOCAL_MIRROR_DELTA_COUNT_HEADER)),
      byPath.has(".env"),
      byPath.has("datasets/skip.csv"),
      records.some((r) => /leak\.key|outside-secret|\.git/.test(r.relativePath)),
      big.payload.byteLength < nextSrc.length / 15,
      byPath.has("src/untracked.ts"),
    ]).toEqual([200, "identity", true, records.length, true, false, false, true, true]);
    expect([
      big.op,
      bin.op,
      byPath.get("src/empty.txt")?.op,
      byPath.get("scripts/run.sh")?.op,
      byPath.get("src/removed.ts")?.op,
    ]).toEqual([OP.DICT_DELTA_ZSTD, OP.DICT_DELTA_ZSTD, OP.FULL_RAW, OP.CHMOD, OP.DELETE]);
    expect(meta?.appliedFilter).toEqual({ includeGlobs: [], excludeGlobs: ["datasets/**"] });

    if (symlinksSupported) expect(byPath.get("src/to-link.ts")?.op).toBe(OP.DELETE);
    expect(H.decUtf8(yield* decDict(big.payload, H.encUtf8(baseSrc)))).toBe(nextSrc);
    expect(
      Buffer.compare(Buffer.from(yield* decDict(bin.payload, baseBin)), Buffer.from(nextBin)),
    ).toBe(0);
    expect(H.decUtf8(yield* decZstd(byPath.get("src/added.ts")!.payload))).toBe(addedSrc);

    const cDec = H.decodeDeltaBytes(
      yield* H.httpBuf(
        yield* H.postJson(url, ticket, {
          workspaceRoot: wt,
          baseCommitSha: baseSha,
          targetCommitSha: targetSha,
          maxBulkFileBytes: 40_000,
        }),
      ),
    );

    expect(cDec.meta?.skippedLargeFiles.some((s) => s.relativePath === "src/oversized.bin")).toBe(
      true,
    );
    expect(cDec.records.some((r) => r.relativePath === "src/oversized.bin")).toBe(false);
  }).pipe(
    Effect.provide(
      H.makeMirrorHttpLayer([tmp], {
        configBaseDir: stateBase,
        filter: { includeGlobs: [], excludeGlobs: ["datasets/**"] },
      }),
    ),
  );
};

const runSiblingDiff = (tmp: string, outside: string) => {
  const baseDir = NodePath.join(tmp, "base");
  const targetDir = NodePath.join(tmp, "target");

  return Effect.gen(function* () {
    const baseText = `${genLines(100, "k").join("\n")}\n`;
    const targetText = baseText.replace("k_50 = ", "k_50 = CHANGED_");
    yield* H.wf(baseDir, { ".env": baseText, "old.txt": "rm" });
    yield* H.wf(targetDir, { ".env": targetText, "new.txt": "add" });
    const url = `${yield* H.getTestBaseUrl}${C.LOCAL_MIRROR_WORKTREE_DELTA_ROUTE}`;
    const { ticket } = yield* H.mintTestTicket([C.AuthFilesystemReadScope]);

    const ok = yield* H.postJson(url, ticket, {
      workspaceRoot: targetDir,
      baseWorkspaceRoot: baseDir,
    });

    const byPath = new Map(
      H.decodeDeltaBytes(yield* H.httpBuf(ok)).records.map((r) => [r.relativePath, r]),
    );

    expect(
      (yield* H.postJson(url, ticket, { workspaceRoot: targetDir, baseWorkspaceRoot: outside }))
        .status,
    ).toBe(403);
    expect(
      (yield* H.postJson(url, ticket, { workspaceRoot: targetDir, baseCommitSha: "--exec=evil" }))
        .status,
    ).toBe(400);
    expect(ok.status).toBe(200);
    expect(byPath.get(".env")?.op).toBe(OP.DICT_DELTA_ZSTD);
    expect(byPath.get("old.txt")?.op).toBe(OP.DELETE);
    expect(byPath.has("new.txt")).toBe(true);
    expect(H.decUtf8(yield* decDict(byPath.get(".env")!.payload, H.encUtf8(baseText)))).toBe(
      targetText,
    );
  }).pipe(Effect.provide(H.makeMirrorHttpLayer([baseDir, targetDir])));
};

const runLiveDict = (root: string) => {
  const manual = H.createManualWatcher();

  return Effect.gen(function* () {
    const v1L = genLines(250, "v");
    const v2L = v1L.map((l, i) => (i === 100 ? `export const v_100 = "PUT_EDIT";` : l));
    const v1 = H.encUtf8(`${v1L.join("\n")}\n`);
    const v2 = H.encUtf8(`${v2L.join("\n")}\n`);

    const v3 = H.encUtf8(
      `${v2L.map((l, i) => (i === 200 ? `export const v_200 = "WS_EDIT";` : l)).join("\n")}\n`,
    );

    yield* H.wf(root, { "live.ts": v1 });
    const packCache = yield* PackCache.LocalMirrorPackCache;
    const baseUrl = yield* H.getTestBaseUrl;

    const { ticket } = yield* H.mintTestTicket([
      C.AuthFilesystemReadScope,
      C.AuthFilesystemWriteScope,
    ]);

    yield* packCache.warmWorkspace({ workspaceRoot: root });
    const delta = yield* Effect.promise(() => Dict.compressZstdWithDictionary(v2, v1));
    const fileUrl = `${baseUrl}${C.LOCAL_MIRROR_FILE_ROUTE}?workspaceRoot=${encodeURIComponent(root)}&relativePath=live.ts`;

    const put = (ifMatch: string) =>
      H.httpReq(fileUrl, {
        method: "PUT",
        headers: H.tk(ticket, {
          "If-Match": ifMatch,
          [C.LOCAL_MIRROR_DELTA_ENCODING_HEADER]: C.LOCAL_MIRROR_ZSTD_DICT_ENCODING,
        }),
        body: delta,
      });

    const ok = yield* put(H.sha256Hex(v1));
    expect((yield* put(C.LOCAL_MIRROR_IF_MATCH_NONE)).status).toBe(400);
    expect((yield* put("f".repeat(64))).status).toBe(409);
    expect(ok.status).toBe(200);
    expect(ok.headers.get(C.LOCAL_MIRROR_SHA256_HEADER)).toBe(H.sha256Hex(v2));
    expect((yield* packCache.getCacheStats(root))!.revision > 1).toBe(true);

    const client = yield* H.openWatchWs(baseUrl, ticket);
    client.send({
      type: "subscribe",
      watchId: "w-dict",
      workspaceRoot: root,
      paths: ["live.ts"],
      supportsZstdDictDelta: true,
    });
    expect(yield* client.next()).toEqual({ type: "subscribed", watchId: "w-dict" });
    yield* H.wf(root, { "live.ts": v3 });
    manual.emit(root, { kind: "change", fileName: "live.ts" });
    const msg = yield* client.next();
    expect(msg.type === "delta" && msg.encoding).toBe("zstd-dict");

    if (msg.type === "delta")
      expect(
        Buffer.compare(
          Buffer.from(yield* decDict(new Uint8Array(Buffer.from(msg.contentBase64, "base64")), v2)),
          Buffer.from(v3),
        ),
      ).toBe(0);
    client.ws.close();
  }).pipe(Effect.provide(H.makeMirrorHttpLayer([root], { watcher: manual.watcher })));
};

describe("LocalMirrorWorktreeDelta & POST /api/local-mirror/worktree-delta", () => {
  it.live(
    "streams git deltas with dict compression, gitignored .env (H7), project filters (M7), fenced baseEntries (M6), --batch-check skip (M8), type-change T (M9), and internal exclusion (C1)",
    () => H.withTempDir("wino-wt-delta-git-", runGitDelta),
  );
  it.live(
    "diffs sibling fenced worktrees and rejects unauthorized baseWorkspaceRoot or ref injection",
    () =>
      H.withTempDir("wino-wt-pair-", (tmp) =>
        H.withTempDir("wino-wt-out-", (out) => runSiblingDiff(tmp, out)),
      ),
  );
  it.live(
    "supports zstd-dict PUT (marking pack cache dirty, M2) and WS inline zstd-dict delta frames",
    () => H.withTempDir("wino-live-dict-", runLiveDict),
  );
});
