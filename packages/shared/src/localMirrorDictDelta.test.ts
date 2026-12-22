// oxlint-disable effecttsgo/node-builtin-import -- Tests node:zlib Zstd dictionary delta encoding/decoding and SHA-256 verification.
import * as NodeCrypto from "node:crypto";
import { describe, expect, it } from "vite-plus/test";
import * as D from "./localMirrorDictDelta.ts";

const [OP, FK] = [D.LOCAL_MIRROR_DELTA_OP, D.LOCAL_MIRROR_WORKTREE_DELTA_FRAME_KIND];
const sha = (b: Uint8Array) => NodeCrypto.createHash("sha256").update(b).digest("hex");
const enc = (s: string) => new TextEncoder().encode(s);

const sameBuf = (a: Uint8Array, b: Uint8Array) =>
  Buffer.compare(Buffer.from(a), Buffer.from(b)) === 0;

describe("localMirrorDictDelta", () => {
  it("round-trips Zstd dict deltas with high ratio, empty dict transitions, smallest selection, and wrong-dict rejection", async () => {
    const baseLines = Array.from(
      { length: 400 },
      (_, i) =>
        `export function handler_${i}(input: string) { return "${sha(enc(`line-${i}`))}:" + input; }`,
    );

    const nextLines = [...baseLines];
    nextLines[150] = `export function handler_150(input: string) { return "PATCHED:" + input; }`;
    nextLines[320] = `export function handler_320(input: string) { return "SECOND_EDIT:" + input; }`;
    const [base, next] = [enc(baseLines.join("\n")), enc(nextLines.join("\n"))];

    const [delta, full] = [
      await D.compressZstdWithDictionary(next, base),
      await D.compressZstd(next),
    ];

    const [nonEmpty, empty] = [enc("hello world ".repeat(100)), new Uint8Array(0)];
    const patched = enc(`${"hello world ".repeat(50)}DELTA${"hello world ".repeat(50)}`);
    const single = await D.encodeSingleFileDictDelta({ baseBytes: nonEmpty, nextBytes: patched });
    const raw = await D.encodeSingleFileDictDelta({ baseBytes: enc("y"), nextBytes: enc("x") });

    const emptyDictRt = await D.decompressZstdWithDictionary(
      await D.compressZstdWithDictionary(nonEmpty, empty),
      empty,
    );

    const toEmptyRt = await D.decompressZstdWithDictionary(
      await D.compressZstdWithDictionary(empty, nonEmpty),
      nonEmpty,
    );

    expect(delta.byteLength < next.byteLength / 20 && delta.byteLength < full.byteLength / 5).toBe(
      true,
    );
    expect(sameBuf(await D.decompressZstdWithDictionary(delta, base), next)).toBe(true);
    expect(sameBuf(emptyDictRt, nonEmpty) && toEmptyRt.byteLength === 0).toBe(true);
    expect(
      single.encoding === "zstd-dict" && single.payload.byteLength < patched.byteLength / 10,
    ).toBe(true);
    expect(raw.encoding).toBe("raw");
    await expect(
      D.decompressZstdWithDictionary(
        await D.compressZstdWithDictionary(patched, nonEmpty),
        enc("omega ".repeat(200)),
      ),
    ).rejects.toThrow();
  });

  it("round-trips binary, empty, add, delete, and chmod framed records across arbitrary chunk splits", async () => {
    const baseBin = Uint8Array.from({ length: 32 * 1024 }, (_, i) => (i * 31 + 17) & 0xff);
    const nextBin = new Uint8Array(baseBin);
    nextBin[1024] = 0xfe;
    nextBin[20_000] = 0xca;
    const [added, empty] = [enc("new file on branch\n"), new Uint8Array(0)];

    const mk = (
      op: D.LocalMirrorDeltaOp,
      relativePath: string,
      sha256: string,
      payload: Uint8Array,
      executable = false,
      baseSha256?: string,
    ): D.LocalMirrorWorktreeDeltaRecord => ({
      op,
      relativePath,
      sha256,
      executable,
      payload,
      ...(baseSha256 && { baseSha256 }),
    });

    const records = [
      mk(
        OP.DICT_DELTA_ZSTD,
        "assets/model.bin",
        sha(nextBin),
        await D.compressZstdWithDictionary(nextBin, baseBin),
        false,
        sha(baseBin),
      ),
      mk(OP.FULL_ZSTD, "src/added.ts", sha(added), await D.compressZstd(added)),
      mk(OP.FULL_RAW, "src/empty.txt", sha(empty), empty),
      mk(OP.CHMOD, "scripts/deploy.sh", sha(enc("#!/bin/sh\n")), empty, true),
      mk(OP.DELETE, "src/removed.ts", "0".repeat(64), empty),
    ];

    const wire = Buffer.concat([
      D.encodeWorktreeDeltaFrame(FK.META, enc(JSON.stringify({ deltaCount: 5 })), {
        compress: true,
      }),
      D.encodeWorktreeDeltaFrame(FK.RECORDS, D.encodeWorktreeDeltaRecords(records)),
      D.encodeWorktreeDeltaFrame(FK.DONE, empty),
    ]);

    const dec = D.createWorktreeDeltaFrameDecoder();
    const frames = [];

    for (let i = 0; i < wire.byteLength; i += 7) frames.push(...dec.push(wire.subarray(i, i + 7)));

    const decoded = D.decodeWorktreeDeltaRecords(
      D.decodeWorktreeDeltaFramePayload(frames[1]!.encoding, frames[1]!.payload),
    );

    expect(dec.pendingBytes()).toBe(0);
    expect(frames.map((f) => f.kind)).toEqual([FK.META, FK.RECORDS, FK.DONE]);
    expect(decoded.length).toBe(5);
    expect(
      sameBuf(await D.decompressZstdWithDictionary(decoded[0]!.payload, baseBin), nextBin),
    ).toBe(true);
    expect(sameBuf(await D.decompressZstd(decoded[1]!.payload), added)).toBe(true);
    expect([decoded[2]!.op, decoded[3]!.executable, decoded[4]!.op]).toEqual([
      OP.FULL_RAW,
      true,
      OP.DELETE,
    ]);
  });
});
