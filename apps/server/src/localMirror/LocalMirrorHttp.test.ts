// @effect-diagnostics nodeBuiltinImport:off globalFetchInEffect:off -- Integration test drives a real ephemeral Node HTTP/WS server with fetch.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as C from "@t3tools/contracts";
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

const tk = (t: string, extra?: Record<string, string>) => ({
  [C.LOCAL_MIRROR_TICKET_HEADER]: t,
  ...extra,
});

describe("LocalMirrorHttp", () => {
  it.live(
    "enforces binary GET/PUT/DELETE CAS & Modify-vs-Delete races, scopes, compression bypass (L6), JSON cap (M12), and pack 409/413 (H1/H6)",
    () =>
      H.withTempDir("wino-lm-http-", (root) => {
        const manual = H.createManualWatcher();

        return Effect.gen(function* () {
          const init = Uint8Array.from([1, 2, 3, 0, 0xfe, 0xff]);
          yield* Effect.promise(() =>
            H.writeFiles(root, {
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
            }),
          );
          const base = yield* H.getTestBaseUrl;

          const envId = yield* (yield* ServerEnvironment.ServerEnvironmentIdentity)
            .getEnvironmentId;

          const fUrl = (rel: string) =>
            `${base}${C.LOCAL_MIRROR_FILE_ROUTE}?${new URLSearchParams({ workspaceRoot: root, relativePath: rel })}`;

          const pUrl = (q = "") =>
            `${base}${C.LOCAL_MIRROR_PACK_ROUTE}?workspaceRoot=${encodeURIComponent(root)}${q}`;

          const ro = yield* H.mintTestTicket([C.AuthFilesystemReadScope]);

          const getR = yield* H.httpReq(fUrl("data.bin"), {
            headers: tk(ro.ticket, { "Accept-Encoding": "gzip" }),
          });

          expect([
            getR.status,
            getR.headers.get("content-encoding"),
            getR.headers.get(C.LOCAL_MIRROR_SHA256_HEADER),
            getR.headers.get(C.LOCAL_MIRROR_ENVIRONMENT_ID_HEADER),
            getR.headers.get(C.LOCAL_MIRROR_WRITABLE_HEADER),
          ]).toEqual([200, null, H.sha256Hex(init), envId, "0"]);
          expect(
            Buffer.from(yield* Effect.promise(() => getR.arrayBuffer())).equals(Buffer.from(init)),
          ).toBe(true);
          expect(
            (yield* H.httpReq(fUrl("data.bin"), {
              method: "PUT",
              headers: tk(ro.ticket, { "If-Match": H.sha256Hex(init) }),
              body: "no",
            })).status,
          ).toBe(403);

          const mR = yield* H.postJson(
            `${base}${C.LOCAL_MIRROR_MANIFEST_ROUTE}`,
            ro.ticket,
            { workspaceRoot: root },
            { "Accept-Encoding": "gzip" },
          );

          expect([mR.status, mR.headers.get("content-encoding")]).toEqual([200, "gzip"]);
          expect((yield* H.httpReq(pUrl(), { headers: tk(ro.ticket) })).status).toBe(413);
          expect(
            (yield* H.httpReq(pUrl("&proceed=1&revision=999"), { headers: tk(ro.ticket) })).status,
          ).toBe(409);

          const rw = yield* H.mintTestTicket([
            C.AuthFilesystemReadScope,
            C.AuthFilesystemWriteScope,
          ]);

          const put = (
            rel: string,
            ifMatch: string,
            body: string | Uint8Array,
            extra?: Record<string, string>,
          ) =>
            H.httpReq(fUrl(rel), {
              method: "PUT",
              headers: tk(rw.ticket, { "If-Match": ifMatch, ...extra }),
              body,
            });

          const del = (rel: string, ifMatch: string) =>
            H.httpReq(fUrl(rel), {
              method: "DELETE",
              headers: tk(rw.ticket, { "If-Match": ifMatch }),
            });

          const upd = new TextEncoder().encode("updated content");

          const putOk = yield* put("data.bin", H.sha256Hex(init), upd, {
            [C.LOCAL_MIRROR_EXECUTABLE_HEADER]: "1",
          });

          expect([putOk.status, putOk.headers.get(C.LOCAL_MIRROR_WRITABLE_HEADER)]).toEqual([
            200,
            "1",
          ]);
          const stale = yield* put("data.bin", H.sha256Hex(init), "stale");
          expect(stale.status).toBe(409);
          expect(decConflict(yield* Effect.promise(() => stale.json())).remote?.sha256).toBe(
            H.sha256Hex(upd),
          );

          yield* Effect.promise(() =>
            NodeFSP.writeFile(NodePath.join(root, "divergent.ts"), "remote-v1\n"),
          );
          const r1 = yield* put("divergent.ts", H.sha256Hex("v0\n"), "local-v1\n");
          const c1 = decConflict(yield* Effect.promise(() => r1.json()));
          expect(
            (yield* put("divergent.ts", c1.remote!.sha256, "local-v1\n")).headers.get(
              C.LOCAL_MIRROR_SHA256_HEADER,
            ),
          ).toBe(H.sha256Hex("local-v1\n"));

          yield* Effect.promise(() => NodeFSP.unlink(NodePath.join(root, "mod-del.ts")));
          const modDel = yield* put("mod-del.ts", H.sha256Hex("v0-del\n"), "local-kept\n");
          expect([
            modDel.status,
            decConflict(yield* Effect.promise(() => modDel.json())).remote,
          ]).toEqual([409, null]);
          expect(
            (yield* put("mod-del.ts", C.LOCAL_MIRROR_IF_MATCH_NONE, "local-kept\n")).status,
          ).toBe(200);

          yield* Effect.promise(() =>
            NodeFSP.writeFile(NodePath.join(root, "del-mod.ts"), "remote-edited\n"),
          );
          const staleDel = yield* del("del-mod.ts", H.sha256Hex("v0-rem\n"));
          expect(staleDel.status).toBe(409);
          const c3 = decConflict(yield* Effect.promise(() => staleDel.json()));
          expect((yield* del("del-mod.ts", c3.remote!.sha256)).status).toBe(200);
          expect(
            (yield* Effect.promise(() => NodeFSP.readdir(root))).some((e) =>
              e.includes("conflict"),
            ),
          ).toBe(false);

          expect(
            (yield* H.postJson(`${base}${C.LOCAL_MIRROR_OPS_ROUTE}`, rw.ticket, {
              op: "mkdir",
              workspaceRoot: root,
              relativePath: "x".repeat(1_100_000),
            })).status,
          ).toBe(413);
        }).pipe(
          Effect.provide(
            H.makeMirrorHttpLayer([root], {
              watcher: manual.watcher,
              packCacheOptions: { safetyValveMaxFiles: 4 },
            }),
          ),
        );
      }),
  );

  it.live(
    "serves filtered manifest & Zstd/gzip sharded packs without ServerInternalPaths (C1), fenced POST /ops, and dirty PUT overlay",
    () =>
      H.withTempDir("wino-lm-ws-http-", (root) => {
        const stateBase = NodePath.join(root, ".t3-state");

        return Effect.gen(function* () {
          const cfg = yield* ServerConfig.ServerConfig;
          yield* Effect.promise(async () => {
            await NodeFSP.mkdir(NodePath.join(root, "empty-dir"), { recursive: true });
            await H.writeFiles(root, {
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
                Array.from({ length: 6 }, (_, i) => [
                  `src/file-${i}.ts`,
                  `export const f${i} = ${i};\n`,
                ]),
              ),
            });
            await H.writeFiles(cfg.secretsDir, { "key.bin": "SECRET" });
          });

          const base = yield* H.getTestBaseUrl;
          const packCache = yield* PackCache.LocalMirrorPackCache;
          const opsUrl = `${base}${C.LOCAL_MIRROR_OPS_ROUTE}`;

          const pUrl = (q: string) =>
            `${base}${C.LOCAL_MIRROR_PACK_ROUTE}?workspaceRoot=${encodeURIComponent(root)}${q}`;

          const ro = yield* H.mintTestTicket([C.AuthFilesystemReadScope]);

          const mR = yield* H.postJson(`${base}${C.LOCAL_MIRROR_MANIFEST_ROUTE}`, ro.ticket, {
            workspaceRoot: root,
            maxBulkFileBytes: 1024,
          });

          const manifest = decManifest(yield* Effect.promise(() => mR.json()));
          expect(manifest.entries.some((e) => /secrets|key\.bin/.test(e.relativePath))).toBe(false);
          expect(manifest.skippedLargeFiles.map((f) => f.relativePath)).toEqual(["src/big.bin"]);

          for (const enc of ["zstd", "gzip"] as const) {
            const pR = yield* H.httpReq(pUrl(`&encoding=${enc}&maxBulkFileBytes=1024`), {
              headers: tk(ro.ticket, { "Accept-Encoding": "gzip" }),
            });

            expect([pR.status, pR.headers.get("content-encoding")]).toEqual([200, "identity"]);

            const frames = Pack.createPackFrameDecoder().push(
              new Uint8Array(yield* Effect.promise(() => pR.arrayBuffer())),
            );

            expect([frames[0]?.kind, frames.at(-1)?.kind]).toEqual([K.META, K.DONE]);

            const meta = H.decodePackMeta(
              new TextDecoder().decode(
                Pack.decodePackFramePayload(frames[0]!.encoding, frames[0]!.payload),
              ),
            );

            expect([
              meta.dirs.includes("empty-dir"),
              meta.dirs.some((d) => d.includes("secrets")),
            ]).toEqual([true, false]);
            const unpacked = H.unpackPackFiles(frames, [K.WAVE0, K.WAVE1, K.WAVE2, K.WAVE3]);
            expect([
              unpacked.has(".env"),
              [...unpacked.keys()].some((p) => /key\.bin|node_modules/.test(p)),
            ]).toEqual([true, false]);
          }

          expect(
            (yield* H.postJson(opsUrl, ro.ticket, {
              op: "mkdir",
              workspaceRoot: root,
              relativePath: "nested/dir",
            })).status,
          ).toBe(403);

          const rw = yield* H.mintTestTicket([
            C.AuthFilesystemReadScope,
            C.AuthFilesystemWriteScope,
          ]);

          const sha = H.sha256Hex("hello world");
          expect(
            (yield* H.postJson(opsUrl, rw.ticket, {
              op: "mkdir",
              workspaceRoot: root,
              relativePath: "nested/dir",
            })).status,
          ).toBe(200);
          expect(
            (yield* H.postJson(opsUrl, rw.ticket, {
              op: "rename",
              workspaceRoot: root,
              fromRelativePath: "a.txt",
              toRelativePath: "nested/dir/b.txt",
              expectedFromSha256: "0".repeat(64),
            })).status,
          ).toBe(409);
          expect(
            (yield* H.postJson(opsUrl, rw.ticket, {
              op: "rename",
              workspaceRoot: root,
              fromRelativePath: "a.txt",
              toRelativePath: "nested/dir/b.txt",
              expectedFromSha256: sha,
            })).status,
          ).toBe(200);
          expect(
            (yield* H.postJson(opsUrl, rw.ticket, {
              op: "rename",
              workspaceRoot: root,
              fromRelativePath: "nested/dir/b.txt",
              toRelativePath: ".git/hooks/evil",
            })).status,
          ).toBe(403);

          const delUrl = `${base}${C.LOCAL_MIRROR_FILE_ROUTE}?${new URLSearchParams({ workspaceRoot: root, relativePath: "nested/dir/b.txt" })}`;
          expect(
            (yield* H.httpReq(delUrl, {
              method: "DELETE",
              headers: tk(rw.ticket, { "If-Match": "0".repeat(64) }),
            })).status,
          ).toBe(409);
          expect(
            (yield* H.httpReq(delUrl, {
              method: "DELETE",
              headers: tk(rw.ticket, { "If-Match": sha }),
            })).status,
          ).toBe(200);
          expect(
            (yield* H.postJson(opsUrl, rw.ticket, {
              op: "rmdir",
              workspaceRoot: root,
              relativePath: "nested/dir",
            })).status,
          ).toBe(200);

          yield* packCache.warmWorkspace({ workspaceRoot: root });
          expect((yield* H.httpReq(pUrl("&wave=9"), { headers: tk(rw.ticket) })).status).toBe(400);
          expect(
            (yield* H.httpReq(pUrl("&wave=1&shard=4&shards=4"), { headers: tk(rw.ticket) })).status,
          ).toBe(400);

          const putUrl = `${base}${C.LOCAL_MIRROR_FILE_ROUTE}?${new URLSearchParams({ workspaceRoot: root, relativePath: "src/file-0.ts" })}`;
          expect(
            (yield* H.httpReq(putUrl, {
              method: "PUT",
              headers: tk(rw.ticket, { "If-Match": H.sha256Hex("export const f0 = 0;\n") }),
              body: "export const f0 = 777;\n",
            })).status,
          ).toBe(200);
          yield* packCache.awaitPendingRebuilds();

          const shard = Pack.shardIndexForLocalMirrorPath("src/file-0.ts", 4);

          const afterR = yield* H.httpReq(pUrl(`&wave=1&shard=${shard}&shards=4`), {
            headers: tk(rw.ticket),
          });

          const afterF = Pack.createPackFrameDecoder().push(
            new Uint8Array(yield* Effect.promise(() => afterR.arrayBuffer())),
          );

          expect(
            new TextDecoder().decode(
              H.unpackPackFiles(afterF, [K.WAVE1, K.OVERLAY]).get("src/file-0.ts"),
            ),
          ).toBe("export const f0 = 777;\n");
        }).pipe(Effect.provide(H.makeMirrorHttpLayer([root], { configBaseDir: stateBase })));
      }),
  );

  it.live(
    "multiplexes /ws/local-mirror delta/invalidation events and closes 4401 on revocation",
    () =>
      H.withTempDir("wino-lm-ws-", (root) => {
        const manual = H.createManualWatcher();

        return Effect.gen(function* () {
          yield* Effect.promise(() => H.writeFiles(root, { "hello.ts": "v0", "blob.bin": "v0" }));
          const base = yield* H.getTestBaseUrl;
          const sessions = yield* SessionStore.SessionStore;
          const { session, ticket } = yield* H.mintTestTicket([C.AuthFilesystemReadScope]);

          const client = yield* Effect.promise(() =>
            H.openWatchWs(
              `${base.replace("http://", "ws://")}${C.LOCAL_MIRROR_WS_ROUTE}?wsTicket=${encodeURIComponent(ticket)}`,
            ),
          );

          client.ws.send(
            JSON.stringify({
              type: "subscribe",
              watchId: "w1",
              workspaceRoot: root,
              paths: ["hello.ts", "blob.bin"],
            }),
          );
          expect(yield* Effect.promise(() => client.nextMessage())).toEqual({
            type: "subscribed",
            watchId: "w1",
          });

          yield* Effect.promise(() =>
            NodeFSP.writeFile(NodePath.join(root, "hello.ts"), "v1 remote edit"),
          );
          manual.emit(root, { kind: "change", fileName: "hello.ts" });
          const d = yield* Effect.promise(() => client.nextMessage());
          expect(
            d.type === "delta" && Buffer.from(d.contentBase64, "base64").toString("utf8"),
          ).toBe("v1 remote edit");

          const big = new Uint8Array(C.LOCAL_MIRROR_INLINE_DELTA_MAX_BYTES + 64).fill(0x7f);
          yield* Effect.promise(() => NodeFSP.writeFile(NodePath.join(root, "blob.bin"), big));
          manual.emit(root, { kind: "change", fileName: "blob.bin" });
          const inv = yield* Effect.promise(() => client.nextMessage());
          expect(inv.type === "invalidate" && inv.sha256).toBe(H.sha256Hex(big));

          yield* sessions.revoke(session.sessionId);
          expect(yield* Effect.promise(() => client.closed)).toBe(4401);
        }).pipe(Effect.provide(H.makeMirrorHttpLayer([root], { watcher: manual.watcher })));
      }),
  );
});
