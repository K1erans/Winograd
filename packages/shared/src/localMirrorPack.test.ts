// @effect-diagnostics nodeBuiltinImport:off -- Computes SHA-256 fixtures and checks zlib constants for binary pack round-trip tests.
import * as NodeCrypto from "node:crypto";
import * as NodeZlib from "node:zlib";
import { describe, expect, it } from "vite-plus/test";

import {
  buildZstdCompressParams,
  classifyLocalMirrorWave,
  createPackFrameDecoder,
  createStreamingPackDecoder,
  decodeDedupFileRecords,
  decodePackFramePayload,
  dedupeLeafDirectories,
  encodeDedupFileRecords,
  encodePackFrame,
  encodePackFrameAsync,
  LOCAL_MIRROR_PACK_ENCODING as E,
  LOCAL_MIRROR_PACK_FRAME_KIND as K,
  shardIndexForLocalMirrorPath,
  shardPackFiles,
  type LocalMirrorPackDedupRecord,
} from "./localMirrorPack.ts";

const sha = (b: Uint8Array) => NodeCrypto.createHash("sha256").update(b).digest("hex");
const utf8 = (s: string) => new TextEncoder().encode(s);

describe("localMirrorPack", () => {
  it("encodes/decodes frames across arbitrary chunk splits and deduplicates blobs by (sha256, executable)", () => {
    const rawMeta = utf8(JSON.stringify({ dirs: ["src"], totalFiles: 2 }));
    const rawBody = utf8("export const x = 42;\n".repeat(40));

    const combined = Buffer.concat([
      encodePackFrame(K.META, E.RAW, rawMeta),
      encodePackFrame(K.WAVE1, E.ZSTD, rawBody),
      encodePackFrame(K.WAVE2, E.GZIP, rawBody),
      encodePackFrame(K.DONE, E.RAW, new Uint8Array(0)),
    ]);

    const dec = createPackFrameDecoder();
    const got = [];

    for (let i = 0; i < combined.length; i += 3) got.push(...dec.push(combined.subarray(i, i + 3)));
    expect(dec.pendingBytes()).toBe(0);
    expect(got.map((f) => [f.kind, f.encoding])).toEqual([
      [K.META, E.RAW],
      [K.WAVE1, E.ZSTD],
      [K.WAVE2, E.GZIP],
      [K.DONE, E.RAW],
    ]);
    expect(Buffer.from(decodePackFramePayload(got[0]!.encoding, got[0]!.payload))).toEqual(
      Buffer.from(rawMeta),
    );
    expect(Buffer.from(decodePackFramePayload(got[1]!.encoding, got[1]!.payload))).toEqual(
      Buffer.from(rawBody),
    );
    expect(Buffer.from(decodePackFramePayload(got[2]!.encoding, got[2]!.payload))).toEqual(
      Buffer.from(rawBody),
    );
    expect(decodePackFramePayload(got[3]!.encoding, got[3]!.payload).byteLength).toBe(0);

    const dup = utf8("identical license\n".repeat(10));
    const sh = utf8("#!/bin/sh\necho hi\n");

    const recs = decodeDedupFileRecords(
      encodeDedupFileRecords([
        { relativePath: "packages/a/LICENSE", sha256: sha(dup), executable: false, bytes: dup },
        { relativePath: "packages/b/LICENSE", sha256: sha(dup), executable: false, bytes: dup },
        { relativePath: "scripts/run.sh", sha256: sha(sh), executable: true, bytes: sh },
      ]),
    );

    expect(recs).toHaveLength(2);
    expect(recs.find((r) => r.sha256 === sha(dup))?.paths).toEqual([
      "packages/a/LICENSE",
      "packages/b/LICENSE",
    ]);
    expect(recs.find((r) => r.sha256 === sha(sh))?.executable).toBe(true);
  });

  it("classifies 4 waves, builds Zstd params without nbWorkers, dedupes leaf dirs, and shards deterministically", () => {
    expect([
      classifyLocalMirrorWave("package.json", 512),
      classifyLocalMirrorWave(".env.local", 128),
      classifyLocalMirrorWave("apps/web/tsconfig.json", 1024),
      classifyLocalMirrorWave("apps/web/src/App.tsx", 4096),
      classifyLocalMirrorWave("apps/web/src/App.test.tsx", 4096),
      classifyLocalMirrorWave("pnpm-lock.yaml", 200_000),
      classifyLocalMirrorWave("assets/hero.png", 50_000),
    ]).toEqual([0, 0, 0, 1, 2, 2, 3]);

    const warm = buildZstdCompressParams({ zstdLevel: 6, enableLdm: true });
    expect([
      warm[NodeZlib.constants.ZSTD_c_compressionLevel],
      warm[NodeZlib.constants.ZSTD_c_enableLongDistanceMatching],
      warm[NodeZlib.constants.ZSTD_c_nbWorkers],
    ]).toEqual([6, 1, undefined]);
    expect(
      buildZstdCompressParams({ zstdLevel: 1, enableLdm: false })[
        NodeZlib.constants.ZSTD_c_nbWorkers
      ],
    ).toBeUndefined();
    expect(
      dedupeLeafDirectories([
        "apps",
        "apps/web",
        "apps/web/src",
        "apps/web/src/components",
        "apps/server/src",
        "packages/shared/src",
      ]),
    ).toEqual(["apps/server/src", "apps/web/src/components", "packages/shared/src"]);

    const items = Array.from({ length: 16 }, (_, i) => ({ relativePath: `src/mod-${i}.ts` }));
    const a = shardPackFiles(items, 4);
    const b = shardPackFiles([...items].reverse(), 4);

    for (let s = 0; s < 4; s++) {
      expect(a[s]!.map((x) => x.relativePath).sort()).toEqual(
        b[s]!.map((x) => x.relativePath).sort(),
      );

      for (const item of a[s]!) expect(shardIndexForLocalMirrorPath(item.relativePath, 4)).toBe(s);
    }
  });

  it("streams Zstd, gzip, and raw frames incrementally into dedup records", async () => {
    const fileA = utf8("export const alpha = 1;\n".repeat(120));
    const fileB = utf8("export const beta = 2;\n".repeat(80));
    const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

    const wire = Buffer.concat([
      await encodePackFrameAsync(K.META, E.ZSTD, utf8(JSON.stringify({ totalFiles: 4 })), {
        zstdLevel: 3,
      }),
      await encodePackFrameAsync(
        K.WAVE1,
        E.ZSTD,
        encodeDedupFileRecords([
          { relativePath: "src/a.ts", sha256: sha(fileA), executable: false, bytes: fileA },
          { relativePath: "src/a-dup.ts", sha256: sha(fileA), executable: false, bytes: fileA },
          { relativePath: "src/b.ts", sha256: sha(fileB), executable: true, bytes: fileB },
        ]),
        { zstdLevel: 6, enableLdm: true },
      ),
      await encodePackFrameAsync(
        K.WAVE3,
        E.RAW,
        encodeDedupFileRecords([
          { relativePath: "assets/logo.png", sha256: sha(png), executable: false, bytes: png },
        ]),
      ),
      await encodePackFrameAsync(
        K.OVERLAY,
        E.GZIP,
        encodeDedupFileRecords([
          { relativePath: "src/hot.ts", sha256: sha(fileB), executable: false, bytes: fileB },
        ]),
        { gzipLevel: 3 },
      ),
      encodePackFrame(K.DONE, E.RAW, new Uint8Array(0)),
    ]);

    const ctrl: number[] = [];
    const recs: Array<{ kind: number; record: LocalMirrorPackDedupRecord }> = [];

    const dec = createStreamingPackDecoder({
      onControlFrame: (kind) => {
        ctrl.push(kind);
      },
      onRecord: (kind, record) => {
        recs.push({ kind, record });
      },
    });

    for (let o = 0; o < wire.length; o += 17) await dec.push(wire.subarray(o, o + 17));
    await dec.finish();

    expect(ctrl).toEqual([K.META, K.DONE]);
    expect(recs).toHaveLength(4);
    expect(recs[0]!.record.paths).toEqual(["src/a.ts", "src/a-dup.ts"]);
    expect([recs[1]!.record.executable, recs[2]!.kind, recs[3]!.kind]).toEqual([
      true,
      K.WAVE3,
      K.OVERLAY,
    ]);
  });
});
