// oxlint-disable effecttsgo/node-builtin-import -- Integration test drives a real ephemeral Node HTTP/WS server with fetch.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { AuthFilesystemReadScope, AuthFilesystemWriteScope } from "@t3tools/contracts/auth";
import * as C from "@t3tools/contracts/localMirror";
import * as Pack from "@t3tools/shared/localMirrorPack";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as PackCache from "./LocalMirrorPackCache.ts";
import * as H from "./testHarness.ts";

const K = Pack.LOCAL_MIRROR_PACK_FRAME_KIND;
const decConflict = Schema.decodeUnknownSync(C.LocalMirrorConflictResponseSchema);
const decManifest = Schema.decodeUnknownSync(C.LocalMirrorManifestResponseSchema);

const mkUrls = (base: string, root: string) => ({
  file: (rel: string) =>
    `${base}${C.LOCAL_MIRROR_FILE_ROUTE}?${new URLSearchParams({ workspaceRoot: root, relativePath: rel })}`,
  pack: (q = "") =>
    `${base}${C.LOCAL_MIRROR_PACK_ROUTE}?workspaceRoot=${encodeURIComponent(root)}${q}`,
  ops: `${base}${C.LOCAL_MIRROR_OPS_ROUTE}`,
  manifest: `${base}${C.LOCAL_MIRROR_MANIFEST_ROUTE}`,
});

const runCasAndCaps = (root: string) => {
  const manual = H.createManualWatcher();

  return Effect.gen(function* () {
    const init = Uint8Array.from([1, 2, 3, 0, 0xfe, 0xff]);
    yield* H.wf(root, {
      "data.bin": init,
      "divergent.ts": "v0\n",
      "mod-del.ts": "v0-del\n",
      "del-mod.ts": "v0-rem\n",
      ...Object.fromEntries(
        Array.from({ length: 6 }, (_, i) => [
          `extra-${i}.ts`,
          `export const e${i} = "${"x".repeat(400)}";\n`,
        ]),
      ),
    });
    const base = yield* H.getTestBaseUrl;
    const envId = yield* (yield* ServerEnvironment.ServerEnvironmentIdentity).getEnvironmentId;
    const ro = yield* H.mintTestTicket([AuthFilesystemReadScope]);
    const u = mkUrls(base, root);
    let rwTicket = "";

    const req = (
      rel: string,
      method: "PUT" | "DELETE",
      ifMatch: string,
      body?: string | Uint8Array,
      t = rwTicket,
      extra?: Record<string, string>,
    ) =>
      H.httpReq(u.file(rel), {
        method,
        headers: H.tk(t, { "If-Match": ifMatch, ...extra }),
        ...(body !== undefined && { body }),
      });

    const getR = yield* H.httpReq(u.file("data.bin"), {
      headers: H.tk(ro.ticket, { "Accept-Encoding": "gzip" }),
    });

    expect([
      getR.status,
      getR.headers.get("content-encoding"),
      getR.headers.get(C.LOCAL_MIRROR_SHA256_HEADER),
      getR.headers.get(C.LOCAL_MIRROR_ENVIRONMENT_ID_HEADER),
      getR.headers.get(C.LOCAL_MIRROR_WRITABLE_HEADER),
      Buffer.from(yield* H.httpBuf(getR)).equals(Buffer.from(init)),
      (yield* req("data.bin", "PUT", H.sha256Hex(init), "no", ro.ticket)).status,
    ]).toEqual([200, null, H.sha256Hex(init), envId, "0", true, 403]);

    const mR = yield* H.postJson(
      u.manifest,
      ro.ticket,
      { workspaceRoot: root },
      { "Accept-Encoding": "gzip" },
    );

    expect([
      mR.status,
      mR.headers.get("content-encoding"),
      (yield* H.httpReq(u.pack(), { headers: H.tk(ro.ticket) })).status,
      (yield* H.httpReq(u.pack("&proceed=1&revision=999"), { headers: H.tk(ro.ticket) })).status,
    ]).toEqual([200, "gzip", 413, 409]);

    rwTicket = (yield* H.mintTestTicket([AuthFilesystemReadScope, AuthFilesystemWriteScope]))
      .ticket;
    const upd = H.encUtf8("updated content");

    const putOk = yield* req("data.bin", "PUT", H.sha256Hex(init), upd, rwTicket, {
      [C.LOCAL_MIRROR_EXECUTABLE_HEADER]: "1",
    });

    const stale = yield* req("data.bin", "PUT", H.sha256Hex(init), "stale");
    expect(putOk.status).toBe(200);
    expect(putOk.headers.get(C.LOCAL_MIRROR_WRITABLE_HEADER)).toBe("1");
    expect(stale.status).toBe(409);
    expect(decConflict(yield* H.httpJson(stale)).remote?.sha256).toBe(H.sha256Hex(upd));

    yield* H.wf(root, { "divergent.ts": "remote-v1\n", "del-mod.ts": "remote-edited\n" });
    yield* Effect.promise(() => NodeFSP.unlink(NodePath.join(root, "mod-del.ts")));

    const c1 = decConflict(
      yield* H.httpJson(yield* req("divergent.ts", "PUT", H.sha256Hex("v0\n"), "local-v1\n")),
    );

    const modDel = yield* req("mod-del.ts", "PUT", H.sha256Hex("v0-del\n"), "local-kept\n");
    const staleDel = yield* req("del-mod.ts", "DELETE", H.sha256Hex("v0-rem\n"));
    const c3 = decConflict(yield* H.httpJson(staleDel));
    expect([
      (yield* req("divergent.ts", "PUT", c1.remote!.sha256, "local-v1\n")).headers.get(
        C.LOCAL_MIRROR_SHA256_HEADER,
      ),
      modDel.status,
      decConflict(yield* H.httpJson(modDel)).remote,
      (yield* req("mod-del.ts", "PUT", C.LOCAL_MIRROR_IF_MATCH_NONE, "local-kept\n")).status,
      staleDel.status,
      (yield* req("del-mod.ts", "DELETE", c3.remote!.sha256)).status,
      (yield* Effect.promise(() => NodeFSP.readdir(root))).some((e) => e.includes("conflict")),
      (yield* H.postJson(u.ops, rwTicket, {
        op: "mkdir",
        workspaceRoot: root,
        relativePath: "x".repeat(1_100_000),
      })).status,
    ]).toEqual([H.sha256Hex("local-v1\n"), 409, null, 200, 409, 200, false, 413]);
  }).pipe(
    Effect.provide(
      H.makeMirrorHttpLayer([root], {
        watcher: manual.watcher,
        packCacheOptions: { safetyValveMaxFiles: 4 },
      }),
    ),
  );
};

const runPackAndOps = (root: string) => {
  const stateBase = NodePath.join(root, ".t3-state");

  return Effect.gen(function* () {
    const cfg = yield* ServerConfig.ServerConfig;
    yield* Effect.promise(() =>
      NodeFSP.mkdir(NodePath.join(root, "empty-dir"), { recursive: true }),
    );
    yield* H.wf(root, {
      ".env": "SECRET=1\n",
      "notes.md": "note\n",
      "a.txt": "hello world",
      "package.json": '{"name":"sharded"}\n',
      "src/index.ts": "export const a = 1;\n",
      "src/dup.ts": "export const a = 1;\n",
      "src/run.sh": { body: "#!/bin/sh\necho ok\n", mode: 0o755 },
      "src/big.bin": new Uint8Array(2048).fill(0x41),
      ".git/config": "[core]\n",
      "node_modules/pkg/index.js": "x",
      "dist/bundle.js": "x",
      ".yarn/cache/pkg.zip": "x",
      ".DS_Store": "x",
      "src/index.ts.swp": "x",
      ...Object.fromEntries(
        Array.from({ length: 6 }, (_, i) => [`src/file-${i}.ts`, `export const f${i} = ${i};\n`]),
      ),
    });
    yield* H.wf(cfg.secretsDir, { "key.bin": "SECRET" });
    const base = yield* H.getTestBaseUrl;
    const packCache = yield* PackCache.LocalMirrorPackCache;
    const ro = yield* H.mintTestTicket([AuthFilesystemReadScope]);
    const u = mkUrls(base, root);
    let rwTicket = "";

    const opSt = (body: C.LocalMirrorOpsRequest, t = rwTicket) =>
      H.postJson(u.ops, t, body).pipe(Effect.map((r) => r.status));

    const manifest = decManifest(
      yield* H.httpJson(
        yield* H.postJson(u.manifest, ro.ticket, { workspaceRoot: root, maxBulkFileBytes: 1024 }),
      ),
    );

    expect(manifest.entries.some((e) => /secrets|key\.bin/.test(e.relativePath))).toBe(false);
    expect(manifest.skippedLargeFiles.map((f) => f.relativePath)).toEqual(["src/big.bin"]);

    for (const enc of ["zstd", "gzip"] as const) {
      const pR = yield* H.httpReq(u.pack(`&encoding=${enc}&maxBulkFileBytes=1024`), {
        headers: H.tk(ro.ticket, { "Accept-Encoding": "gzip" }),
      });

      const frames = Pack.createPackFrameDecoder().push(yield* H.httpBuf(pR));
      const meta = H.decMeta(frames[0]!);
      const unpacked = H.unpackPackFiles(frames, [K.WAVE0, K.WAVE1, K.WAVE2, K.WAVE3]);
      expect([
        pR.status,
        pR.headers.get("content-encoding"),
        frames[0]?.kind,
        frames.at(-1)?.kind,
        meta.dirs.includes("empty-dir"),
        meta.dirs.some((d) => d.includes("secrets")),
        unpacked.has(".env"),
        [...unpacked.keys()].some((p) => /key\.bin|node_modules/.test(p)),
      ]).toEqual([200, "identity", K.META, K.DONE, true, false, true, false]);
    }

    expect(
      yield* opSt({ op: "mkdir", workspaceRoot: root, relativePath: "nested/dir" }, ro.ticket),
    ).toBe(403);
    rwTicket = (yield* H.mintTestTicket([AuthFilesystemReadScope, AuthFilesystemWriteScope]))
      .ticket;
    const sha = H.sha256Hex("hello world");

    const ren = (fromRelativePath: string, toRelativePath: string, expectedFromSha256?: string) =>
      opSt({
        op: "rename",
        workspaceRoot: root,
        fromRelativePath,
        toRelativePath,
        ...(expectedFromSha256 && { expectedFromSha256 }),
      });

    const del = (rel: string, ifMatch: string) =>
      H.httpReq(u.file(rel), {
        method: "DELETE",
        headers: H.tk(rwTicket, { "If-Match": ifMatch }),
      }).pipe(Effect.map((r) => r.status));

    expect([
      yield* opSt({ op: "mkdir", workspaceRoot: root, relativePath: "nested/dir" }),
      yield* ren("a.txt", "nested/dir/b.txt", "0".repeat(64)),
      yield* ren("a.txt", "nested/dir/b.txt", sha),
      yield* ren("nested/dir/b.txt", ".git/hooks/evil"),
      yield* del("nested/dir/b.txt", "0".repeat(64)),
      yield* del("nested/dir/b.txt", sha),
      yield* opSt({ op: "rmdir", workspaceRoot: root, relativePath: "nested/dir" }),
    ]).toEqual([200, 409, 200, 403, 409, 200, 200]);

    yield* packCache.warmWorkspace({ workspaceRoot: root });
    expect([
      (yield* H.httpReq(u.pack("&wave=9"), { headers: H.tk(rwTicket) })).status,
      (yield* H.httpReq(u.pack("&wave=1&shard=4&shards=4"), { headers: H.tk(rwTicket) })).status,
    ]).toEqual([400, 400]);

    const putR = yield* H.httpReq(u.file("src/file-0.ts"), {
      method: "PUT",
      headers: H.tk(rwTicket, { "If-Match": H.sha256Hex("export const f0 = 0;\n") }),
      body: "export const f0 = 777;\n",
    });

    expect(putR.status).toBe(200);
    yield* packCache.awaitPendingRebuilds();
    const shard = Pack.shardIndexForLocalMirrorPath("src/file-0.ts", 4);

    const afterR = yield* H.httpReq(u.pack(`&wave=1&shard=${shard}&shards=4`), {
      headers: H.tk(rwTicket),
    });

    const afterF = Pack.createPackFrameDecoder().push(yield* H.httpBuf(afterR));
    expect(H.decUtf8(H.unpackPackFiles(afterF, [K.WAVE1, K.OVERLAY]).get("src/file-0.ts"))).toBe(
      "export const f0 = 777;\n",
    );
  }).pipe(Effect.provide(H.makeMirrorHttpLayer([root], { configBaseDir: stateBase })));
};

const runWsMultiplex = (root: string) => {
  const manual = H.createManualWatcher();

  return Effect.gen(function* () {
    yield* H.wf(root, { "hello.ts": "v0", "blob.bin": "v0" });
    const base = yield* H.getTestBaseUrl;
    const sessions = yield* SessionStore.SessionStore;
    const { session, ticket } = yield* H.mintTestTicket([AuthFilesystemReadScope]);
    const client = yield* H.openWatchWs(base, ticket);
    client.send({
      type: "subscribe",
      watchId: "w1",
      workspaceRoot: root,
      paths: ["hello.ts", "blob.bin"],
    });
    expect(yield* client.next()).toEqual({ type: "subscribed", watchId: "w1" });

    yield* H.wf(root, { "hello.ts": "v1 remote edit" });
    manual.emit(root, { kind: "change", fileName: "hello.ts" });
    const d = yield* client.next();
    expect(d.type === "delta" && Buffer.from(d.contentBase64, "base64").toString("utf8")).toBe(
      "v1 remote edit",
    );

    const big = new Uint8Array(C.LOCAL_MIRROR_INLINE_DELTA_MAX_BYTES + 64).fill(0x7f);
    yield* H.wf(root, { "blob.bin": big });
    manual.emit(root, { kind: "change", fileName: "blob.bin" });
    const inv = yield* client.next();
    expect(inv.type === "invalidate" && inv.sha256).toBe(H.sha256Hex(big));

    yield* sessions.revoke(session.sessionId);
    expect(yield* client.closed).toBe(4401);
  }).pipe(Effect.provide(H.makeMirrorHttpLayer([root], { watcher: manual.watcher })));
};

describe("LocalMirrorHttp", () => {
  it.live(
    "enforces binary GET/PUT/DELETE CAS & Modify-vs-Delete races, scopes, compression bypass (L6), JSON cap (M12), and pack 409/413 (H1/H6)",
    () => H.withTempDir("wino-lm-http-", runCasAndCaps),
  );
  it.live(
    "serves filtered manifest & Zstd/gzip sharded packs without ServerInternalPaths (C1), fenced POST /ops, and dirty PUT overlay",
    () => H.withTempDir("wino-lm-ws-http-", runPackAndOps),
  );
  it.live(
    "multiplexes /ws/local-mirror delta/invalidation events and closes 4401 on revocation",
    () => H.withTempDir("wino-lm-ws-", runWsMultiplex),
  );
});
