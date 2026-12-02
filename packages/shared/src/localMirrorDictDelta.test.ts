// @effect-diagnostics nodeBuiltinImport:off -- Tests node:zlib Zstd dictionary delta encoding/decoding and SHA-256 verification.
import * as NodeCrypto from "node:crypto";

import { describe, expect, it } from "vite-plus/test";

import {
  compressZstd,
  compressZstdWithDictionary,
  createWorktreeDeltaFrameDecoder,
  decodeWorktreeDeltaFramePayload,
  decodeWorktreeDeltaRecords,
  decompressZstd,
  decompressZstdWithDictionary,
  encodeSingleFileDictDelta,
  encodeWorktreeDeltaFrame,
  encodeWorktreeDeltaRecords,
  LOCAL_MIRROR_DELTA_OP,
  LOCAL_MIRROR_WORKTREE_DELTA_FRAME_KIND,
  type LocalMirrorWorktreeDeltaRecord,
} from "./localMirrorDictDelta.ts";

function sha256Hex(bytes: Uint8Array): string {
  return NodeCrypto.createHash("sha256").update(bytes).digest("hex");
}

describe("localMirrorDictDelta", () => {
  it("round-trips per-file Zstd dictionary deltas for modified text with high compression ratio", async () => {
    const encoder = new TextEncoder();

    const baseLines = Array.from({ length: 400 }, (_, i) => {
      const digest = NodeCrypto.createHash("sha256").update(`line-${i}`).digest("hex");

      return `export function handler_${i}(input: string) { return "${digest}:" + input; }`;
    });

    const nextLines = [...baseLines];
    nextLines[150] = `export function handler_150(input: string) { return "PATCHED:" + input; }`;
    nextLines[320] = `export function handler_320(input: string) { return "SECOND_EDIT:" + input; }`;

    const baseBytes = encoder.encode(baseLines.join("\n"));
    const nextBytes = encoder.encode(nextLines.join("\n"));

    const delta = await compressZstdWithDictionary(nextBytes, baseBytes);
    const fullZstd = await compressZstd(nextBytes);

    // Dictionary delta against the base blob must be much smaller than both raw and standalone Zstd.
    expect(delta.byteLength).toBeLessThan(nextBytes.byteLength / 20);
    expect(delta.byteLength).toBeLessThan(fullZstd.byteLength / 5);

    const restored = await decompressZstdWithDictionary(delta, baseBytes);
    expect(Buffer.compare(Buffer.from(restored), Buffer.from(nextBytes))).toBe(0);
  });

  it("round-trips binary files, empty files, adds, deletes, and exec-bit changes byte-for-byte", async () => {
    const baseBinary = new Uint8Array(32 * 1024);

    for (let i = 0; i < baseBinary.length; i++) {
      baseBinary[i] = (i * 31 + 17) & 0xff;
    }

    const nextBinary = new Uint8Array(baseBinary);
    nextBinary[1024] = 0xfe;
    nextBinary[1025] = 0xed;
    nextBinary[20_000] = 0xca;
    nextBinary[20_001] = 0xfe;

    const binaryDelta = await compressZstdWithDictionary(nextBinary, baseBinary);
    expect(binaryDelta.byteLength).toBeLessThan(baseBinary.byteLength / 10);

    const addedBytes = new TextEncoder().encode("new file created on worktree branch\n");
    const addedZstd = await compressZstd(addedBytes);

    const emptyBytes = new Uint8Array(0);
    const emptySha = sha256Hex(emptyBytes);

    const records: LocalMirrorWorktreeDeltaRecord[] = [
      {
        op: LOCAL_MIRROR_DELTA_OP.DICT_DELTA_ZSTD,
        relativePath: "assets/model.bin",
        sha256: sha256Hex(nextBinary),
        baseSha256: sha256Hex(baseBinary),
        executable: false,
        payload: binaryDelta,
      },
      {
        op: LOCAL_MIRROR_DELTA_OP.FULL_ZSTD,
        relativePath: "src/added.ts",
        sha256: sha256Hex(addedBytes),
        executable: false,
        payload: addedZstd,
      },
      {
        op: LOCAL_MIRROR_DELTA_OP.FULL_RAW,
        relativePath: "src/empty.txt",
        sha256: emptySha,
        executable: false,
        payload: emptyBytes,
      },
      {
        op: LOCAL_MIRROR_DELTA_OP.CHMOD,
        relativePath: "scripts/deploy.sh",
        sha256: sha256Hex(new TextEncoder().encode("#!/bin/sh\necho hi\n")),
        executable: true,
        payload: new Uint8Array(0),
      },
      {
        op: LOCAL_MIRROR_DELTA_OP.DELETE,
        relativePath: "src/removed.ts",
        sha256: "0".repeat(64),
        executable: false,
        payload: new Uint8Array(0),
      },
    ];

    const encodedRecords = encodeWorktreeDeltaRecords(records);

    const metaPayload = new TextEncoder().encode(
      JSON.stringify({
        workspaceRoot: "/repo-wt",
        baseCommitSha: "a".repeat(40),
        deltaCount: records.length,
        skippedLargeFiles: [],
        dirs: ["assets", "src", "scripts"],
      }),
    );

    const streamBytes = Buffer.concat([
      Buffer.from(
        encodeWorktreeDeltaFrame(LOCAL_MIRROR_WORKTREE_DELTA_FRAME_KIND.META, metaPayload, {
          compress: true,
        }),
      ),
      Buffer.from(
        encodeWorktreeDeltaFrame(LOCAL_MIRROR_WORKTREE_DELTA_FRAME_KIND.RECORDS, encodedRecords),
      ),
      Buffer.from(
        encodeWorktreeDeltaFrame(LOCAL_MIRROR_WORKTREE_DELTA_FRAME_KIND.DONE, new Uint8Array(0)),
      ),
    ]);

    // Feed decoder in awkward 7-byte chunks to verify streaming boundary handling.
    const decoder = createWorktreeDeltaFrameDecoder();
    const decodedFrames = [];

    for (let i = 0; i < streamBytes.byteLength; i += 7) {
      decodedFrames.push(
        ...decoder.push(streamBytes.subarray(i, Math.min(i + 7, streamBytes.byteLength))),
      );
    }

    expect(decoder.pendingBytes()).toBe(0);
    expect(decodedFrames.map((f) => f.kind)).toEqual([
      LOCAL_MIRROR_WORKTREE_DELTA_FRAME_KIND.META,
      LOCAL_MIRROR_WORKTREE_DELTA_FRAME_KIND.RECORDS,
      LOCAL_MIRROR_WORKTREE_DELTA_FRAME_KIND.DONE,
    ]);

    const decodedMeta = JSON.parse(
      new TextDecoder().decode(
        decodeWorktreeDeltaFramePayload(decodedFrames[0]!.encoding, decodedFrames[0]!.payload),
      ),
    );

    expect(decodedMeta.deltaCount).toBe(5);

    const decodedRecords = decodeWorktreeDeltaRecords(
      decodeWorktreeDeltaFramePayload(decodedFrames[1]!.encoding, decodedFrames[1]!.payload),
    );

    expect(decodedRecords).toHaveLength(5);

    const restoredBinary = await decompressZstdWithDictionary(
      decodedRecords[0]!.payload,
      baseBinary,
    );

    expect(Buffer.compare(Buffer.from(restoredBinary), Buffer.from(nextBinary))).toBe(0);
    expect(decodedRecords[0]!.baseSha256).toBe(sha256Hex(baseBinary));

    const restoredAdded = await decompressZstd(decodedRecords[1]!.payload);
    expect(Buffer.compare(Buffer.from(restoredAdded), Buffer.from(addedBytes))).toBe(0);

    expect(decodedRecords[2]!.op).toBe(LOCAL_MIRROR_DELTA_OP.FULL_RAW);
    expect(decodedRecords[2]!.payload.byteLength).toBe(0);
    expect(decodedRecords[2]!.sha256).toBe(emptySha);

    expect(decodedRecords[3]!.op).toBe(LOCAL_MIRROR_DELTA_OP.CHMOD);
    expect(decodedRecords[3]!.executable).toBe(true);

    expect(decodedRecords[4]!.op).toBe(LOCAL_MIRROR_DELTA_OP.DELETE);
    expect(decodedRecords[4]!.relativePath).toBe("src/removed.ts");
  });

  it("handles empty-to-nonempty and nonempty-to-empty dictionary transitions and selects smallest single-file encoding", async () => {
    const nonEmpty = new TextEncoder().encode("hello world ".repeat(100));
    const empty = new Uint8Array(0);

    const emptyToNonEmpty = await compressZstdWithDictionary(nonEmpty, empty);
    expect(
      Buffer.compare(
        Buffer.from(await decompressZstdWithDictionary(emptyToNonEmpty, empty)),
        Buffer.from(nonEmpty),
      ),
    ).toBe(0);

    const nonEmptyToEmpty = await compressZstdWithDictionary(empty, nonEmpty);
    expect((await decompressZstdWithDictionary(nonEmptyToEmpty, nonEmpty)).byteLength).toBe(0);

    const patched = new TextEncoder().encode(
      `${"hello world ".repeat(50)}DELTA${"hello world ".repeat(50)}`,
    );

    const single = await encodeSingleFileDictDelta({
      baseBytes: nonEmpty,
      nextBytes: patched,
    });

    expect(single.encoding).toBe("zstd-dict");
    expect(single.payload.byteLength).toBeLessThan(patched.byteLength / 10);

    const tiny = new TextEncoder().encode("x");

    const tinyEncoded = await encodeSingleFileDictDelta({
      baseBytes: new TextEncoder().encode("y"),
      nextBytes: tiny,
    });

    expect(tinyEncoded.encoding).toBe("raw");
    expect(Buffer.compare(Buffer.from(tinyEncoded.payload), Buffer.from(tiny))).toBe(0);
  });

  it("fails decompression cleanly when given the wrong dictionary (checksum mismatch)", async () => {
    const baseA = new TextEncoder().encode("alpha ".repeat(400));
    const baseB = new TextEncoder().encode("omega ".repeat(400));
    const nextA = new TextEncoder().encode(`${"alpha ".repeat(200)}EDIT${"alpha ".repeat(200)}`);

    const delta = await compressZstdWithDictionary(nextA, baseA);
    await expect(decompressZstdWithDictionary(delta, baseB)).rejects.toThrow();
  });
});
