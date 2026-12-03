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
  LOCAL_MIRROR_DELTA_OP as OP,
  LOCAL_MIRROR_WORKTREE_DELTA_FRAME_KIND as FK,
  type LocalMirrorWorktreeDeltaRecord,
} from "./localMirrorDictDelta.ts";

const sha = (b: Uint8Array) => NodeCrypto.createHash("sha256").update(b).digest("hex");
const enc = (s: string) => new TextEncoder().encode(s);

describe("localMirrorDictDelta", () => {
  it("round-trips Zstd dict deltas with high ratio, empty dict transitions, smallest selection, and wrong-dict rejection", async () => {
    const baseLines = Array.from(
      { length: 400 },
      (_, i) =>
        `export function handler_${i}(input: string) { return "${NodeCrypto.createHash("sha256").update(`line-${i}`).digest("hex")}:" + input; }`,
    );

    const nextLines = [...baseLines];
    nextLines[150] = `export function handler_150(input: string) { return "PATCHED:" + input; }`;
    nextLines[320] = `export function handler_320(input: string) { return "SECOND_EDIT:" + input; }`;

    const base = enc(baseLines.join("\n"));
    const next = enc(nextLines.join("\n"));
    const delta = await compressZstdWithDictionary(next, base);
    const full = await compressZstd(next);
    expect(delta.byteLength).toBeLessThan(next.byteLength / 20);
    expect(delta.byteLength).toBeLessThan(full.byteLength / 5);
    expect(
      Buffer.compare(
        Buffer.from(await decompressZstdWithDictionary(delta, base)),
        Buffer.from(next),
      ),
    ).toBe(0);

    const nonEmpty = enc("hello world ".repeat(100));
    const empty = new Uint8Array(0);
    expect(
      Buffer.from(
        await decompressZstdWithDictionary(
          await compressZstdWithDictionary(nonEmpty, empty),
          empty,
        ),
      ),
    ).toEqual(Buffer.from(nonEmpty));
    expect(
      (
        await decompressZstdWithDictionary(
          await compressZstdWithDictionary(empty, nonEmpty),
          nonEmpty,
        )
      ).byteLength,
    ).toBe(0);

    const patched = enc(`${"hello world ".repeat(50)}DELTA${"hello world ".repeat(50)}`);
    const single = await encodeSingleFileDictDelta({ baseBytes: nonEmpty, nextBytes: patched });
    expect(single.encoding).toBe("zstd-dict");
    expect(single.payload.byteLength).toBeLessThan(patched.byteLength / 10);
    expect(
      (await encodeSingleFileDictDelta({ baseBytes: enc("y"), nextBytes: enc("x") })).encoding,
    ).toBe("raw");
    await expect(
      decompressZstdWithDictionary(
        await compressZstdWithDictionary(patched, nonEmpty),
        enc("omega ".repeat(200)),
      ),
    ).rejects.toThrow();
  });

  it("round-trips binary, empty, add, delete, and chmod framed records across arbitrary chunk splits", async () => {
    const baseBin = Uint8Array.from({ length: 32 * 1024 }, (_, i) => (i * 31 + 17) & 0xff);
    const nextBin = new Uint8Array(baseBin);
    nextBin[1024] = 0xfe;
    nextBin[20_000] = 0xca;
    const added = enc("new file on branch\n");
    const empty = new Uint8Array(0);

    const records: LocalMirrorWorktreeDeltaRecord[] = [
      {
        op: OP.DICT_DELTA_ZSTD,
        relativePath: "assets/model.bin",
        sha256: sha(nextBin),
        baseSha256: sha(baseBin),
        executable: false,
        payload: await compressZstdWithDictionary(nextBin, baseBin),
      },
      {
        op: OP.FULL_ZSTD,
        relativePath: "src/added.ts",
        sha256: sha(added),
        executable: false,
        payload: await compressZstd(added),
      },
      {
        op: OP.FULL_RAW,
        relativePath: "src/empty.txt",
        sha256: sha(empty),
        executable: false,
        payload: empty,
      },
      {
        op: OP.CHMOD,
        relativePath: "scripts/deploy.sh",
        sha256: sha(enc("#!/bin/sh\n")),
        executable: true,
        payload: empty,
      },
      {
        op: OP.DELETE,
        relativePath: "src/removed.ts",
        sha256: "0".repeat(64),
        executable: false,
        payload: empty,
      },
    ];

    const wire = Buffer.concat([
      Buffer.from(
        encodeWorktreeDeltaFrame(FK.META, enc(JSON.stringify({ deltaCount: 5 })), {
          compress: true,
        }),
      ),
      Buffer.from(encodeWorktreeDeltaFrame(FK.RECORDS, encodeWorktreeDeltaRecords(records))),
      Buffer.from(encodeWorktreeDeltaFrame(FK.DONE, empty)),
    ]);

    const dec = createWorktreeDeltaFrameDecoder();
    const frames = [];

    for (let i = 0; i < wire.byteLength; i += 7) frames.push(...dec.push(wire.subarray(i, i + 7)));
    expect(dec.pendingBytes()).toBe(0);
    expect(frames.map((f) => f.kind)).toEqual([FK.META, FK.RECORDS, FK.DONE]);

    const decoded = decodeWorktreeDeltaRecords(
      decodeWorktreeDeltaFramePayload(frames[1]!.encoding, frames[1]!.payload),
    );

    expect(decoded).toHaveLength(5);
    expect(
      Buffer.compare(
        Buffer.from(await decompressZstdWithDictionary(decoded[0]!.payload, baseBin)),
        Buffer.from(nextBin),
      ),
    ).toBe(0);
    expect(
      Buffer.compare(Buffer.from(await decompressZstd(decoded[1]!.payload)), Buffer.from(added)),
    ).toBe(0);
    expect([decoded[2]!.op, decoded[3]!.executable, decoded[4]!.op]).toEqual([
      OP.FULL_RAW,
      true,
      OP.DELETE,
    ]);
  });
});
