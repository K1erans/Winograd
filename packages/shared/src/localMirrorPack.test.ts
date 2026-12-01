// @effect-diagnostics nodeBuiltinImport:off -- Computes SHA-256 fixtures for binary pack round-trip tests.
import * as NodeCrypto from "node:crypto";
import { describe, expect, it } from "vite-plus/test";

import {
  classifyLocalMirrorWave,
  createPackFrameDecoder,
  decodeDedupFileRecords,
  decodePackFramePayload,
  encodeDedupFileRecords,
  encodePackFrame,
  LOCAL_MIRROR_PACK_ENCODING,
  LOCAL_MIRROR_PACK_FRAME_KIND,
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
});
