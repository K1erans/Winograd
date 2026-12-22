// oxlint-disable effecttsgo/node-builtin-import -- Computes SHA-256 fixtures and checks zlib constants for binary pack round-trip tests.
import * as NodeCrypto from "node:crypto";
import * as NodeZlib from "node:zlib";
import { describe, expect, it } from "vite-plus/test";
import * as P from "./localMirrorPack.ts";

const E = P.LOCAL_MIRROR_PACK_ENCODING;
const K = P.LOCAL_MIRROR_PACK_FRAME_KIND;
const sha = (b: Uint8Array) => NodeCrypto.createHash("sha256").update(b).digest("hex");
const utf8 = (s: string) => new TextEncoder().encode(s);

const rec = (relativePath: string, bytes: Uint8Array, executable = false) => ({
  relativePath,
  sha256: sha(bytes),
  executable,
  bytes,
});

describe("localMirrorPack", () => {
  it("encodes/decodes frames across arbitrary chunk splits and deduplicates blobs by (sha256, executable)", () => {
    const rawMeta = utf8(JSON.stringify({ dirs: ["src"], totalFiles: 2 }));
    const rawBody = utf8("export const x = 42;\n".repeat(40));

    const combined = Buffer.concat([
      P.encodePackFrame(K.META, E.RAW, rawMeta),
      P.encodePackFrame(K.WAVE1, E.ZSTD, rawBody),
      P.encodePackFrame(K.WAVE2, E.GZIP, rawBody),
      P.encodePackFrame(K.DONE, E.RAW, new Uint8Array(0)),
    ]);

    const dec = P.createPackFrameDecoder();
    const got = [];

    for (let i = 0; i < combined.length; i += 3) got.push(...dec.push(combined.subarray(i, i + 3)));
    expect(dec.pendingBytes()).toBe(0);
    expect(got.map((f) => [f.kind, f.encoding])).toEqual([
      [K.META, E.RAW],
      [K.WAVE1, E.ZSTD],
      [K.WAVE2, E.GZIP],
      [K.DONE, E.RAW],
    ]);
    expect(got.map((f) => Buffer.from(P.decodePackFramePayload(f.encoding, f.payload)))).toEqual([
      Buffer.from(rawMeta),
      Buffer.from(rawBody),
      Buffer.from(rawBody),
      Buffer.alloc(0),
    ]);

    const dup = utf8("identical license\n".repeat(10));
    const sh = utf8("#!/bin/sh\necho hi\n");

    const recs = P.decodeDedupFileRecords(
      P.encodeDedupFileRecords([
        rec("packages/a/LICENSE", dup),
        rec("packages/b/LICENSE", dup),
        rec("scripts/run.sh", sh, true),
      ]),
    );

    expect(recs.length).toBe(2);
    expect(recs.find((r) => r.sha256 === sha(dup))?.paths).toEqual([
      "packages/a/LICENSE",
      "packages/b/LICENSE",
    ]);
    expect(recs.find((r) => r.sha256 === sha(sh))?.executable).toBe(true);
  });

  it("classifies 4 waves, builds Zstd params without nbWorkers, dedupes leaf dirs, and shards deterministically", () => {
    const zc = NodeZlib.constants;
    const warm = P.buildZstdCompressParams({ zstdLevel: 6, enableLdm: true });

    for (const [p, sz, w] of [
      ["package.json", 512, 0],
      [".env.local", 128, 0],
      ["apps/web/tsconfig.json", 1024, 0],
      ["apps/web/src/App.tsx", 4096, 1],
      ["apps/web/src/App.test.tsx", 4096, 2],
      ["pnpm-lock.yaml", 200_000, 2],
      ["assets/hero.png", 50_000, 3],
    ] as const)
      expect(P.classifyLocalMirrorWave(p, sz)).toBe(w);
    expect(warm[zc.ZSTD_c_compressionLevel]).toBe(6);
    expect(warm[zc.ZSTD_c_enableLongDistanceMatching]).toBe(1);
    expect(warm[zc.ZSTD_c_nbWorkers]).toBeUndefined();
    expect(
      P.buildZstdCompressParams({ zstdLevel: 1, enableLdm: false })[zc.ZSTD_c_nbWorkers],
    ).toBeUndefined();
    expect(
      P.dedupeLeafDirectories(
        "apps apps/web apps/web/src apps/web/src/components apps/server/src packages/shared/src".split(
          " ",
        ),
      ),
    ).toEqual(["apps/server/src", "apps/web/src/components", "packages/shared/src"]);

    const items = Array.from({ length: 16 }, (_, i) => ({ relativePath: `src/mod-${i}.ts` }));
    const a = P.shardPackFiles(items, 4);
    const b = P.shardPackFiles([...items].reverse(), 4);

    for (let s = 0; s < 4; s++) {
      expect(a[s]!.map((x) => x.relativePath).sort()).toEqual(
        b[s]!.map((x) => x.relativePath).sort(),
      );

      for (const item of a[s]!)
        expect(P.shardIndexForLocalMirrorPath(item.relativePath, 4)).toBe(s);
    }
  });

  it("streams Zstd, gzip, and raw frames incrementally into dedup records", async () => {
    const fileA = utf8("export const alpha = 1;\n".repeat(120));
    const fileB = utf8("export const beta = 2;\n".repeat(80));
    const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

    const wire = Buffer.concat([
      await P.encodePackFrameAsync(K.META, E.ZSTD, utf8(JSON.stringify({ totalFiles: 4 })), {
        zstdLevel: 3,
      }),
      await P.encodePackFrameAsync(
        K.WAVE1,
        E.ZSTD,
        P.encodeDedupFileRecords([
          rec("src/a.ts", fileA),
          rec("src/a-dup.ts", fileA),
          rec("src/b.ts", fileB, true),
        ]),
        { zstdLevel: 6, enableLdm: true },
      ),
      await P.encodePackFrameAsync(
        K.WAVE3,
        E.RAW,
        P.encodeDedupFileRecords([rec("assets/logo.png", png)]),
      ),
      await P.encodePackFrameAsync(
        K.OVERLAY,
        E.GZIP,
        P.encodeDedupFileRecords([rec("src/hot.ts", fileB)]),
        { gzipLevel: 3 },
      ),
      P.encodePackFrame(K.DONE, E.RAW, new Uint8Array(0)),
    ]);

    const ctrl: number[] = [];
    const recs: Array<{ kind: number; record: P.LocalMirrorPackDedupRecord }> = [];

    const dec = P.createStreamingPackDecoder({
      onControlFrame: (kind) => void ctrl.push(kind),
      onRecord: (kind, record) => void recs.push({ kind, record }),
    });

    for (let o = 0; o < wire.length; o += 17) await dec.push(wire.subarray(o, o + 17));
    await dec.finish();
    expect(ctrl).toEqual([K.META, K.DONE]);
    expect(recs.length).toBe(4);
    expect(recs[0]!.record.paths).toEqual(["src/a.ts", "src/a-dup.ts"]);
    expect(recs[1]!.record.executable).toBe(true);
    expect(recs[2]!.kind).toBe(K.WAVE3);
    expect(recs[3]!.kind).toBe(K.OVERLAY);
  });
});
