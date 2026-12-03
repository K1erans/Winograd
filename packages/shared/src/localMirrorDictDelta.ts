// @effect-diagnostics nodeBuiltinImport:off -- Uses node:zlib Zstd dictionary compression and binary framing for Local Mirror worktree and live deltas.
import * as NodeUtil from "node:util";
import * as NodeZlib from "node:zlib";

import {
  createPackFrameDecoder,
  encodePackFrame,
  type LocalMirrorPackFrame,
} from "./localMirrorPack.ts";

const zstdCompAsync = NodeUtil.promisify(NodeZlib.zstdCompress);
const zstdDecompAsync = NodeUtil.promisify(NodeZlib.zstdDecompress);
const SYNC_LIMIT = 64 * 1024;
const enc = new TextEncoder();
const dec = new TextDecoder();

export const LOCAL_MIRROR_WORKTREE_DELTA_FRAME_KIND = { META: 1, RECORDS: 2, DONE: 3 } as const;

export type LocalMirrorWorktreeDeltaFrameKind =
  (typeof LOCAL_MIRROR_WORKTREE_DELTA_FRAME_KIND)[keyof typeof LOCAL_MIRROR_WORKTREE_DELTA_FRAME_KIND];

export const LOCAL_MIRROR_DELTA_OP = {
  DELETE: 0,
  FULL_RAW: 1,
  FULL_ZSTD: 2,
  DICT_DELTA_ZSTD: 3,
  CHMOD: 4,
} as const;

export type LocalMirrorDeltaOp = (typeof LOCAL_MIRROR_DELTA_OP)[keyof typeof LOCAL_MIRROR_DELTA_OP];

export type LocalMirrorWorktreeDeltaFrame = LocalMirrorPackFrame;

export interface LocalMirrorWorktreeDeltaRecord {
  readonly op: LocalMirrorDeltaOp;
  readonly relativePath: string;
  readonly sha256: string;
  readonly baseSha256?: string;
  readonly executable: boolean;
  readonly payload: Uint8Array;
}

export interface LocalMirrorZstdDictOptions {
  readonly level?: number;
}

const u8 = (b: Buffer): Uint8Array => new Uint8Array(b.buffer, b.byteOffset, b.byteLength);

/** Never sets `ZSTD_c_nbWorkers > 0` (avoids Node 26 multithreaded Zstd truncation). */
const params = (level = 3) => ({
  [NodeZlib.constants.ZSTD_c_compressionLevel]: level,
  [NodeZlib.constants.ZSTD_c_checksumFlag]: 1,
});

const runComp = async (bytes: Uint8Array, dict?: Uint8Array, level?: number) => {
  const o = dict ? { dictionary: dict, params: params(level) } : { params: params(level) };

  return u8(
    bytes.byteLength <= SYNC_LIMIT && (dict?.byteLength ?? 0) <= SYNC_LIMIT
      ? NodeZlib.zstdCompressSync(bytes, o)
      : await zstdCompAsync(bytes, o),
  );
};

const runDecomp = async (bytes: Uint8Array, dict?: Uint8Array, maxOutputLength?: number) => {
  const o = {
    ...(dict ? { dictionary: dict } : undefined),
    ...(maxOutputLength !== undefined ? { maxOutputLength } : undefined),
  };

  return u8(
    bytes.byteLength <= SYNC_LIMIT && (dict?.byteLength ?? 0) <= SYNC_LIMIT
      ? NodeZlib.zstdDecompressSync(bytes, o)
      : await zstdDecompAsync(bytes, o),
  );
};

export const compressZstd = (bytes: Uint8Array, opts?: LocalMirrorZstdDictOptions) =>
  runComp(bytes, undefined, opts?.level);

export const decompressZstd = (bytes: Uint8Array, opts?: { readonly maxOutputLength?: number }) =>
  runDecomp(bytes, undefined, opts?.maxOutputLength);

export const compressZstdWithDictionary = (
  next: Uint8Array,
  dict: Uint8Array,
  opts?: LocalMirrorZstdDictOptions,
) => runComp(next, dict, opts?.level);

export const decompressZstdWithDictionary = (
  delta: Uint8Array,
  dict: Uint8Array,
  opts?: { readonly maxOutputLength?: number },
) => runDecomp(delta, dict, opts?.maxOutputLength);

export async function encodeSingleFileDictDelta(input: {
  readonly baseBytes: Uint8Array;
  readonly nextBytes: Uint8Array;
  readonly level?: number;
}): Promise<{ readonly encoding: "zstd-dict" | "raw"; readonly payload: Uint8Array }> {
  if (!input.nextBytes.byteLength) return { encoding: "raw", payload: input.nextBytes };
  const d = await runComp(input.nextBytes, input.baseBytes, input.level);

  return d.byteLength < input.nextBytes.byteLength
    ? { encoding: "zstd-dict", payload: d }
    : { encoding: "raw", payload: input.nextBytes };
}

const toBuf = (b: Uint8Array) => Buffer.from(b.buffer, b.byteOffset, b.byteLength);

export const encodeWorktreeDeltaFrame = (
  kind: LocalMirrorWorktreeDeltaFrameKind,
  raw: Uint8Array,
  opts?: { readonly compress?: boolean; readonly level?: number },
): Uint8Array =>
  encodePackFrame(
    kind,
    opts?.compress ? 1 : 0,
    raw,
    opts?.level !== undefined ? { zstdLevel: opts.level } : undefined,
  );

export function decodeWorktreeDeltaFramePayload(encoding: number, payload: Uint8Array): Uint8Array {
  if (!payload.byteLength || encoding === 0) return payload;

  if (encoding === 1) return u8(NodeZlib.zstdDecompressSync(payload));
  throw new Error(`Unsupported Local Mirror worktree delta frame encoding: ${encoding}`);
}

export const createWorktreeDeltaFrameDecoder = () =>
  createPackFrameDecoder("Local Mirror worktree delta");

const shaBytes = (hex: string, label: string) => {
  const b = Buffer.from(hex, "hex");

  if (b.byteLength !== 32) throw new Error(`Invalid ${label} sha256 digest length: ${hex}`);

  return b;
};

/** `[u8 op][u8 flags][u16be pathLen][32B targetSha256][optional 32B baseSha256][u32be payloadLen][pathUtf8][payload]` */
export function encodeWorktreeDeltaRecords(
  records: readonly LocalMirrorWorktreeDeltaRecord[],
): Uint8Array {
  const parts: Buffer[] = [];

  for (const r of records) {
    const pb = enc.encode(r.relativePath);

    if (pb.byteLength > 0xffff)
      throw new Error(`Worktree delta path exceeds 65535 bytes: ${r.relativePath}`);
    const sha = shaBytes(r.sha256, "target");
    const base = r.baseSha256 !== undefined ? shaBytes(r.baseSha256, "base") : null;
    const hdr = Buffer.allocUnsafe(base ? 72 : 40);
    hdr.writeUInt8(r.op, 0);
    hdr.writeUInt8((r.executable ? 1 : 0) | (base ? 2 : 0), 1);
    hdr.writeUInt16BE(pb.byteLength, 2);
    sha.copy(hdr, 4);

    if (base) base.copy(hdr, 36);
    hdr.writeUInt32BE(r.payload.byteLength, base ? 68 : 36);
    parts.push(hdr, toBuf(pb), toBuf(r.payload));
  }

  return u8(Buffer.concat(parts));
}

export function decodeWorktreeDeltaRecords(
  buffer: Uint8Array,
): readonly LocalMirrorWorktreeDeltaRecord[] {
  const v = toBuf(buffer);
  const out: LocalMirrorWorktreeDeltaRecord[] = [];

  for (let off = 0; off < v.byteLength;) {
    if (off + 36 > v.byteLength)
      throw new Error("Truncated Local Mirror worktree delta record header.");
    const op = v.readUInt8(off);

    if (op < 0 || op > 4) throw new Error(`Unsupported Local Mirror worktree delta op: ${op}`);
    const [flags, pl] = [v.readUInt8(off + 1), v.readUInt16BE(off + 2)];
    const sha256 = v.subarray(off + 4, (off += 36)).toString("hex");
    let baseSha256: string | undefined;

    if ((flags & 2) !== 0) {
      if (off + 32 > v.byteLength)
        throw new Error("Truncated Local Mirror worktree delta base sha256.");
      baseSha256 = v.subarray(off, (off += 32)).toString("hex");
    }

    if (off + 4 > v.byteLength)
      throw new Error("Truncated Local Mirror worktree delta payload length.");
    const dlen = v.readUInt32BE(off);
    off += 4;

    if (off + pl + dlen > v.byteLength)
      throw new Error("Truncated Local Mirror worktree delta record body.");
    const relativePath = dec.decode(v.subarray(off, (off += pl)));
    const payload = new Uint8Array(v.subarray(off, (off += dlen)));
    // SAFETY: `op` was validated to be within `0..4` above, matching `LocalMirrorDeltaOp`.
    out.push({
      op: op as LocalMirrorDeltaOp,
      relativePath,
      sha256,
      ...(baseSha256 !== undefined ? { baseSha256 } : undefined),
      executable: (flags & 1) !== 0,
      payload,
    });
  }

  return out;
}
