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
  LOCAL_MIRROR_PACK_ENCODING,
  LOCAL_MIRROR_PACK_FRAME_KIND,
  shardPackFiles,
  type LocalMirrorPackDedupRecord,
} from "./localMirrorPack.ts";

function sha256Hex(bytes: Uint8Array): string {
  return NodeCrypto.createHash("sha256").update(bytes).digest("hex");
}

describe("localMirrorPack", () => {
  it("encodes and incrementally decodes [u8 kind][u8 enc][u32 len][payload] across arbitrary chunk splits", () => {
    const rawMeta = new TextEncoder().encode(JSON.stringify({ dirs: ["src"], totalFiles: 2 }));
    const rawBody = new TextEncoder().encode("export const x = 42;\n".repeat(40));

    const frame1 = encodePackFrame(
      LOCAL_MIRROR_PACK_FRAME_KIND.META,
      LOCAL_MIRROR_PACK_ENCODING.RAW,
      rawMeta,
    );

    const frame2 = encodePackFrame(
      LOCAL_MIRROR_PACK_FRAME_KIND.WAVE1,
      LOCAL_MIRROR_PACK_ENCODING.ZSTD,
      rawBody,
    );

    const frame3 = encodePackFrame(
      LOCAL_MIRROR_PACK_FRAME_KIND.WAVE2,
      LOCAL_MIRROR_PACK_ENCODING.GZIP,
      rawBody,
    );

    const frame4 = encodePackFrame(
      LOCAL_MIRROR_PACK_FRAME_KIND.DONE,
      LOCAL_MIRROR_PACK_ENCODING.RAW,
      new Uint8Array(0),
    );

    const combined = Buffer.concat([frame1, frame2, frame3, frame4]);
    const decoder = createPackFrameDecoder();
    const received = [];

    // Feed 3 bytes at a time to stress header & payload boundary reassembly.
    for (let i = 0; i < combined.length; i += 3) {
      received.push(...decoder.push(combined.subarray(i, i + 3)));
    }

    expect(decoder.pendingBytes()).toBe(0);
    expect(received.map((frame) => [frame.kind, frame.encoding])).toEqual([
      [LOCAL_MIRROR_PACK_FRAME_KIND.META, LOCAL_MIRROR_PACK_ENCODING.RAW],
      [LOCAL_MIRROR_PACK_FRAME_KIND.WAVE1, LOCAL_MIRROR_PACK_ENCODING.ZSTD],
      [LOCAL_MIRROR_PACK_FRAME_KIND.WAVE2, LOCAL_MIRROR_PACK_ENCODING.GZIP],
      [LOCAL_MIRROR_PACK_FRAME_KIND.DONE, LOCAL_MIRROR_PACK_ENCODING.RAW],
    ]);

    expect(
      Buffer.from(decodePackFramePayload(received[0]!.encoding, received[0]!.payload)),
    ).toEqual(Buffer.from(rawMeta));
    expect(
      Buffer.from(decodePackFramePayload(received[1]!.encoding, received[1]!.payload)),
    ).toEqual(Buffer.from(rawBody));
    expect(
      Buffer.from(decodePackFramePayload(received[2]!.encoding, received[2]!.payload)),
    ).toEqual(Buffer.from(rawBody));
    expect(decodePackFramePayload(received[3]!.encoding, received[3]!.payload).byteLength).toBe(0);
  });

  it("deduplicates identical file blobs by (sha256, executable) and round-trips all paths", () => {
    const dupBytes = new TextEncoder().encode("identical license header\n".repeat(10));
    const scriptBytes = new TextEncoder().encode("#!/bin/sh\necho hi\n");
    const dupSha = sha256Hex(dupBytes);
    const scriptSha = sha256Hex(scriptBytes);

    const encoded = encodeDedupFileRecords([
      { relativePath: "packages/a/LICENSE", sha256: dupSha, executable: false, bytes: dupBytes },
      { relativePath: "packages/b/LICENSE", sha256: dupSha, executable: false, bytes: dupBytes },
      { relativePath: "scripts/run.sh", sha256: scriptSha, executable: true, bytes: scriptBytes },
    ]);

    const decoded = decodeDedupFileRecords(encoded);
    expect(decoded).toHaveLength(2);

    const licenseGroup = decoded.find((record) => record.sha256 === dupSha);
    expect(licenseGroup?.paths).toEqual(["packages/a/LICENSE", "packages/b/LICENSE"]);
    expect(licenseGroup?.executable).toBe(false);
    expect(Buffer.from(licenseGroup?.bytes ?? [])).toEqual(Buffer.from(dupBytes));

    const scriptGroup = decoded.find((record) => record.sha256 === scriptSha);
    expect(scriptGroup?.paths).toEqual(["scripts/run.sh"]);
    expect(scriptGroup?.executable).toBe(true);
    expect(Buffer.from(scriptGroup?.bytes ?? [])).toEqual(Buffer.from(scriptBytes));
  });

  it("classifies files into 4 priority waves (configs, prod source, tests/lockfiles, binaries)", () => {
    expect(classifyLocalMirrorWave("package.json", 512)).toBe(0);
    expect(classifyLocalMirrorWave(".env.local", 128)).toBe(0);
    expect(classifyLocalMirrorWave("apps/web/tsconfig.json", 1024)).toBe(0);
    expect(classifyLocalMirrorWave("apps/web/src/App.tsx", 4096)).toBe(1);
    expect(classifyLocalMirrorWave("apps/web/src/App.test.tsx", 4096)).toBe(2);
    expect(classifyLocalMirrorWave("pnpm-lock.yaml", 200_000)).toBe(2);
    expect(classifyLocalMirrorWave("assets/hero.png", 50_000)).toBe(3);
  });

  it("builds Zstd params with warm LDM and cold levels while never setting ZSTD_c_nbWorkers", () => {
    const warmParams = buildZstdCompressParams({ zstdLevel: 6, enableLdm: true });
    expect(warmParams[NodeZlib.constants.ZSTD_c_compressionLevel]).toBe(6);
    expect(warmParams[NodeZlib.constants.ZSTD_c_enableLongDistanceMatching]).toBe(1);
    expect(warmParams[NodeZlib.constants.ZSTD_c_windowLog]).toBe(26);
    expect(warmParams[NodeZlib.constants.ZSTD_c_nbWorkers]).toBeUndefined();

    const coldParams = buildZstdCompressParams({ zstdLevel: 1, enableLdm: false });
    expect(coldParams[NodeZlib.constants.ZSTD_c_compressionLevel]).toBe(1);
    expect(coldParams[NodeZlib.constants.ZSTD_c_enableLongDistanceMatching]).toBeUndefined();
    expect(coldParams[NodeZlib.constants.ZSTD_c_nbWorkers]).toBeUndefined();
  });

  it("deduplicates leaf directories and balances Wave 1 files across 4 shards", () => {
    expect(
      dedupeLeafDirectories([
        "apps",
        "apps/web",
        "apps/web/src",
        "apps/web/src/components",
        "apps/server/src",
        "packages/shared/src",
        "apps/web",
      ]),
    ).toEqual(["apps/server/src", "apps/web/src/components", "packages/shared/src"]);

    const items = [
      { id: "a", sizeBytes: 100 },
      { id: "b", sizeBytes: 100 },
      { id: "c", sizeBytes: 100 },
      { id: "d", sizeBytes: 100 },
      { id: "e", sizeBytes: 100 },
      { id: "f", sizeBytes: 100 },
      { id: "g", sizeBytes: 100 },
      { id: "h", sizeBytes: 100 },
    ];

    const shards = shardPackFiles(items, 4);
    expect(shards).toHaveLength(4);
    expect(shards.map((s) => s.map((item) => item.id))).toEqual([
      ["a", "b"],
      ["c", "d"],
      ["e", "f"],
      ["g", "h"],
    ]);
  });

  it("streams Zstd, gzip, and raw pack frames through incremental decompression into dedup records", async () => {
    const fileA = new TextEncoder().encode("export const alpha = 1;\n".repeat(120));
    const fileB = new TextEncoder().encode("export const beta = 2;\n".repeat(80));
    const pngBytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

    const metaFrame = await encodePackFrameAsync(
      LOCAL_MIRROR_PACK_FRAME_KIND.META,
      LOCAL_MIRROR_PACK_ENCODING.ZSTD,
      new TextEncoder().encode(JSON.stringify({ totalFiles: 4 })),
      { zstdLevel: 3 },
    );

    const zstdWave1Frame = await encodePackFrameAsync(
      LOCAL_MIRROR_PACK_FRAME_KIND.WAVE1,
      LOCAL_MIRROR_PACK_ENCODING.ZSTD,
      encodeDedupFileRecords([
        { relativePath: "src/a.ts", sha256: sha256Hex(fileA), executable: false, bytes: fileA },
        { relativePath: "src/a-dup.ts", sha256: sha256Hex(fileA), executable: false, bytes: fileA },
        { relativePath: "src/b.ts", sha256: sha256Hex(fileB), executable: true, bytes: fileB },
      ]),
      { zstdLevel: 6, enableLdm: true },
    );

    const rawWave3Frame = await encodePackFrameAsync(
      LOCAL_MIRROR_PACK_FRAME_KIND.WAVE3,
      LOCAL_MIRROR_PACK_ENCODING.RAW,
      encodeDedupFileRecords([
        {
          relativePath: "assets/logo.png",
          sha256: sha256Hex(pngBytes),
          executable: false,
          bytes: pngBytes,
        },
      ]),
    );

    const gzipOverlayFrame = await encodePackFrameAsync(
      LOCAL_MIRROR_PACK_FRAME_KIND.OVERLAY,
      LOCAL_MIRROR_PACK_ENCODING.GZIP,
      encodeDedupFileRecords([
        {
          relativePath: "src/hot.ts",
          sha256: sha256Hex(fileB),
          executable: false,
          bytes: fileB,
        },
      ]),
      { gzipLevel: 3 },
    );

    const doneFrame = encodePackFrame(
      LOCAL_MIRROR_PACK_FRAME_KIND.DONE,
      LOCAL_MIRROR_PACK_ENCODING.RAW,
      new Uint8Array(0),
    );

    const wire = Buffer.concat([
      metaFrame,
      zstdWave1Frame,
      rawWave3Frame,
      gzipOverlayFrame,
      doneFrame,
    ]);

    const controlFrames: Array<{ kind: number; payload: Uint8Array }> = [];
    const records: Array<{ kind: number; record: LocalMirrorPackDedupRecord }> = [];

    const streamingDecoder = createStreamingPackDecoder({
      onControlFrame: (kind, payload) => {
        controlFrames.push({ kind, payload });
      },
      onRecord: (kind, record) => {
        records.push({ kind, record });
      },
    });

    // Feed tiny 17-byte network chunks to verify incremental framing + streaming Zstd/gzip decompression.
    for (let offset = 0; offset < wire.length; offset += 17) {
      await streamingDecoder.push(wire.subarray(offset, offset + 17));
    }

    await streamingDecoder.finish();

    expect(controlFrames.map((f) => f.kind)).toEqual([
      LOCAL_MIRROR_PACK_FRAME_KIND.META,
      LOCAL_MIRROR_PACK_FRAME_KIND.DONE,
    ]);
    expect(JSON.parse(new TextDecoder().decode(controlFrames[0]!.payload))).toEqual({
      totalFiles: 4,
    });

    expect(records).toHaveLength(4);
    expect(records[0]!.kind).toBe(LOCAL_MIRROR_PACK_FRAME_KIND.WAVE1);
    expect(records[0]!.record.paths).toEqual(["src/a.ts", "src/a-dup.ts"]);
    expect(Buffer.from(records[0]!.record.bytes)).toEqual(Buffer.from(fileA));

    expect(records[1]!.record.paths).toEqual(["src/b.ts"]);
    expect(records[1]!.record.executable).toBe(true);
    expect(Buffer.from(records[1]!.record.bytes)).toEqual(Buffer.from(fileB));

    expect(records[2]!.kind).toBe(LOCAL_MIRROR_PACK_FRAME_KIND.WAVE3);
    expect(records[2]!.record.paths).toEqual(["assets/logo.png"]);
    expect(Buffer.from(records[2]!.record.bytes)).toEqual(Buffer.from(pngBytes));

    expect(records[3]!.kind).toBe(LOCAL_MIRROR_PACK_FRAME_KIND.OVERLAY);
    expect(records[3]!.record.paths).toEqual(["src/hot.ts"]);
  });
});
