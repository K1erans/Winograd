// @effect-diagnostics nodeBuiltinImport:off -- Uses node:zlib Zstd dictionary compression and binary framing for Local Mirror worktree and live deltas.
import * as NodeUtil from "node:util";
import * as NodeZlib from "node:zlib";

const zstdCompressAsync = NodeUtil.promisify(NodeZlib.zstdCompress);
const zstdDecompressAsync = NodeUtil.promisify(NodeZlib.zstdDecompress);
const SYNC_ZSTD_THRESHOLD_BYTES = 64 * 1024;

const FRAME_HEADER_BYTES = 6;
const MAX_DELTA_FRAME_PAYLOAD_BYTES = 64 * 1024 * 1024;
const RECORD_FLAG_EXECUTABLE = 1 << 0;
const RECORD_FLAG_HAS_BASE_SHA = 1 << 1;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export const LOCAL_MIRROR_WORKTREE_DELTA_FRAME_KIND = {
  META: 1,
  RECORDS: 2,
  DONE: 3,
} as const;

export type LocalMirrorWorktreeDeltaFrameKind =
  (typeof LOCAL_MIRROR_WORKTREE_DELTA_FRAME_KIND)[keyof typeof LOCAL_MIRROR_WORKTREE_DELTA_FRAME_KIND];

const LOCAL_MIRROR_WORKTREE_DELTA_FRAME_ENCODING = {
  RAW: 0,
  ZSTD: 1,
} as const;

export const LOCAL_MIRROR_DELTA_OP = {
  DELETE: 0,
  FULL_RAW: 1,
  FULL_ZSTD: 2,
  DICT_DELTA_ZSTD: 3,
  CHMOD: 4,
} as const;

export type LocalMirrorDeltaOp = (typeof LOCAL_MIRROR_DELTA_OP)[keyof typeof LOCAL_MIRROR_DELTA_OP];

export interface LocalMirrorWorktreeDeltaFrame {
  readonly kind: number;
  readonly encoding: number;
  readonly payload: Uint8Array;
}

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

/**
 * Builds single-threaded Zstd parameters with checksum enabled.
 * Never sets `ZSTD_c_nbWorkers > 0` (avoids Node 26 multithreaded Zstd truncation).
 */
function buildDictDeltaZstdParams(level = 3) {
  return {
    [NodeZlib.constants.ZSTD_c_compressionLevel]: level,
    [NodeZlib.constants.ZSTD_c_checksumFlag]: 1,
  };
}

export async function compressZstd(
  bytes: Uint8Array,
  options?: LocalMirrorZstdDictOptions,
): Promise<Uint8Array> {
  const params = buildDictDeltaZstdParams(options?.level ?? 3);

  const out =
    bytes.byteLength <= SYNC_ZSTD_THRESHOLD_BYTES
      ? NodeZlib.zstdCompressSync(bytes, { params })
      : await zstdCompressAsync(bytes, { params });

  return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
}

export async function decompressZstd(
  compressedBytes: Uint8Array,
  options?: { readonly maxOutputLength?: number },
): Promise<Uint8Array> {
  const opts =
    options?.maxOutputLength !== undefined
      ? { maxOutputLength: options.maxOutputLength }
      : undefined;

  const out =
    compressedBytes.byteLength <= SYNC_ZSTD_THRESHOLD_BYTES
      ? NodeZlib.zstdDecompressSync(compressedBytes, opts)
      : await zstdDecompressAsync(compressedBytes, opts);

  return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
}

export async function compressZstdWithDictionary(
  nextBytes: Uint8Array,
  dictionaryBytes: Uint8Array,
  options?: LocalMirrorZstdDictOptions,
): Promise<Uint8Array> {
  const opts = {
    dictionary: dictionaryBytes,
    params: buildDictDeltaZstdParams(options?.level ?? 3),
  };

  const out =
    nextBytes.byteLength <= SYNC_ZSTD_THRESHOLD_BYTES &&
    dictionaryBytes.byteLength <= SYNC_ZSTD_THRESHOLD_BYTES
      ? NodeZlib.zstdCompressSync(nextBytes, opts)
      : await zstdCompressAsync(nextBytes, opts);

  return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
}

export async function decompressZstdWithDictionary(
  deltaBytes: Uint8Array,
  dictionaryBytes: Uint8Array,
  options?: { readonly maxOutputLength?: number },
): Promise<Uint8Array> {
  const opts =
    options?.maxOutputLength !== undefined
      ? { dictionary: dictionaryBytes, maxOutputLength: options.maxOutputLength }
      : { dictionary: dictionaryBytes };

  const out =
    deltaBytes.byteLength <= SYNC_ZSTD_THRESHOLD_BYTES &&
    dictionaryBytes.byteLength <= SYNC_ZSTD_THRESHOLD_BYTES
      ? NodeZlib.zstdDecompressSync(deltaBytes, opts)
      : await zstdDecompressAsync(deltaBytes, opts);

  return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
}

export async function encodeSingleFileDictDelta(input: {
  readonly baseBytes: Uint8Array;
  readonly nextBytes: Uint8Array;
  readonly level?: number;
}): Promise<
  | { readonly encoding: "zstd-dict"; readonly payload: Uint8Array }
  | { readonly encoding: "raw"; readonly payload: Uint8Array }
> {
  if (input.nextBytes.byteLength === 0) {
    return { encoding: "raw", payload: input.nextBytes };
  }

  const delta = await compressZstdWithDictionary(
    input.nextBytes,
    input.baseBytes,
    input.level !== undefined ? { level: input.level } : undefined,
  );

  if (delta.byteLength < input.nextBytes.byteLength) {
    return { encoding: "zstd-dict", payload: delta };
  }

  return { encoding: "raw", payload: input.nextBytes };
}

/**
 * Encodes one worktree-delta stream envelope: `[u8 kind][u8 enc][u32be payloadLen][payload]`.
 */
export function encodeWorktreeDeltaFrame(
  kind: LocalMirrorWorktreeDeltaFrameKind,
  rawPayload: Uint8Array,
  options?: { readonly compress?: boolean; readonly level?: number },
): Uint8Array {
  let payload = rawPayload;
  let encoding: number = LOCAL_MIRROR_WORKTREE_DELTA_FRAME_ENCODING.RAW;

  if (options?.compress === true && rawPayload.byteLength > 0) {
    const compressed = NodeZlib.zstdCompressSync(rawPayload, {
      params: buildDictDeltaZstdParams(options.level ?? 3),
    });

    payload = new Uint8Array(compressed.buffer, compressed.byteOffset, compressed.byteLength);
    encoding = LOCAL_MIRROR_WORKTREE_DELTA_FRAME_ENCODING.ZSTD;
  }

  const out = Buffer.allocUnsafe(FRAME_HEADER_BYTES + payload.byteLength);
  out.writeUInt8(kind, 0);
  out.writeUInt8(encoding, 1);
  out.writeUInt32BE(payload.byteLength, 2);
  out.set(payload, FRAME_HEADER_BYTES);

  return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
}

export function decodeWorktreeDeltaFramePayload(encoding: number, payload: Uint8Array): Uint8Array {
  if (payload.byteLength === 0 || encoding === LOCAL_MIRROR_WORKTREE_DELTA_FRAME_ENCODING.RAW) {
    return payload;
  }

  if (encoding === LOCAL_MIRROR_WORKTREE_DELTA_FRAME_ENCODING.ZSTD) {
    const out = NodeZlib.zstdDecompressSync(payload);

    return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
  }

  throw new Error(`Unsupported Local Mirror worktree delta frame encoding: ${encoding}`);
}

export function createWorktreeDeltaFrameDecoder() {
  let buffered = Buffer.alloc(0);

  return {
    push(chunk: Uint8Array): readonly LocalMirrorWorktreeDeltaFrame[] {
      if (chunk.byteLength > 0) {
        buffered =
          buffered.byteLength === 0
            ? Buffer.from(chunk)
            : Buffer.concat([buffered, Buffer.from(chunk)]);
      }

      const frames: LocalMirrorWorktreeDeltaFrame[] = [];
      let offset = 0;

      while (buffered.byteLength - offset >= FRAME_HEADER_BYTES) {
        const kind = buffered.readUInt8(offset);
        const encoding = buffered.readUInt8(offset + 1);
        const payloadLen = buffered.readUInt32BE(offset + 2);

        if (payloadLen > MAX_DELTA_FRAME_PAYLOAD_BYTES) {
          throw new Error(
            `Local Mirror worktree delta frame exceeds maximum size (${payloadLen} bytes).`,
          );
        }

        const totalFrameLen = FRAME_HEADER_BYTES + payloadLen;

        if (buffered.byteLength - offset < totalFrameLen) break;

        const payload = new Uint8Array(
          buffered.subarray(offset + FRAME_HEADER_BYTES, offset + totalFrameLen),
        );

        frames.push({ kind, encoding, payload });
        offset += totalFrameLen;
      }

      if (offset > 0) {
        buffered = offset === buffered.byteLength ? Buffer.alloc(0) : buffered.subarray(offset);
      }

      return frames;
    },
    pendingBytes(): number {
      return buffered.byteLength;
    },
  };
}

function sha256HexToBytes(hex: string, label: string): Buffer {
  const bytes = Buffer.from(hex, "hex");

  if (bytes.byteLength !== 32) {
    throw new Error(`Invalid ${label} sha256 digest length: ${hex}`);
  }

  return bytes;
}

/**
 * Encodes binary worktree delta records:
 * `[u8 op][u8 flags][u16be pathLen][32B targetSha256][optional 32B baseSha256][u32be payloadLen][pathUtf8][payload]`
 */
export function encodeWorktreeDeltaRecords(
  records: readonly LocalMirrorWorktreeDeltaRecord[],
): Uint8Array {
  const parts: Buffer[] = [];

  for (const record of records) {
    const pathBytes = textEncoder.encode(record.relativePath);

    if (pathBytes.byteLength > 0xffff) {
      throw new Error(`Worktree delta path exceeds 65535 bytes: ${record.relativePath}`);
    }

    const shaRaw = sha256HexToBytes(record.sha256, "target");
    const hasBaseSha = record.baseSha256 !== undefined;
    const baseShaRaw = hasBaseSha ? sha256HexToBytes(record.baseSha256, "base") : null;

    const flags =
      (record.executable ? RECORD_FLAG_EXECUTABLE : 0) |
      (hasBaseSha ? RECORD_FLAG_HAS_BASE_SHA : 0);

    const headerLen = 1 + 1 + 2 + 32 + (hasBaseSha ? 32 : 0) + 4;
    const header = Buffer.allocUnsafe(headerLen);
    let offset = 0;

    header.writeUInt8(record.op, offset);
    offset += 1;
    header.writeUInt8(flags, offset);
    offset += 1;
    header.writeUInt16BE(pathBytes.byteLength, offset);
    offset += 2;
    shaRaw.copy(header, offset);
    offset += 32;

    if (baseShaRaw !== null) {
      baseShaRaw.copy(header, offset);
      offset += 32;
    }

    header.writeUInt32BE(record.payload.byteLength, offset);

    parts.push(
      header,
      Buffer.from(pathBytes.buffer, pathBytes.byteOffset, pathBytes.byteLength),
      Buffer.from(record.payload.buffer, record.payload.byteOffset, record.payload.byteLength),
    );
  }

  const combined = Buffer.concat(parts);

  return new Uint8Array(combined.buffer, combined.byteOffset, combined.byteLength);
}

function isValidDeltaOp(value: number): value is LocalMirrorDeltaOp {
  return (
    value === LOCAL_MIRROR_DELTA_OP.DELETE ||
    value === LOCAL_MIRROR_DELTA_OP.FULL_RAW ||
    value === LOCAL_MIRROR_DELTA_OP.FULL_ZSTD ||
    value === LOCAL_MIRROR_DELTA_OP.DICT_DELTA_ZSTD ||
    value === LOCAL_MIRROR_DELTA_OP.CHMOD
  );
}

export function decodeWorktreeDeltaRecords(
  buffer: Uint8Array,
): readonly LocalMirrorWorktreeDeltaRecord[] {
  const view = Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const records: LocalMirrorWorktreeDeltaRecord[] = [];
  let offset = 0;

  while (offset < view.byteLength) {
    if (offset + 4 + 32 > view.byteLength) {
      throw new Error("Truncated Local Mirror worktree delta record header.");
    }

    const op = view.readUInt8(offset);

    if (!isValidDeltaOp(op)) {
      throw new Error(`Unsupported Local Mirror worktree delta op: ${op}`);
    }

    const flags = view.readUInt8(offset + 1);
    const pathLen = view.readUInt16BE(offset + 2);
    const executable = (flags & RECORD_FLAG_EXECUTABLE) !== 0;
    const hasBaseSha = (flags & RECORD_FLAG_HAS_BASE_SHA) !== 0;
    offset += 4;

    const sha256 = view.subarray(offset, offset + 32).toString("hex");
    offset += 32;

    let baseSha256: string | undefined;

    if (hasBaseSha) {
      if (offset + 32 > view.byteLength) {
        throw new Error("Truncated Local Mirror worktree delta base sha256.");
      }

      baseSha256 = view.subarray(offset, offset + 32).toString("hex");
      offset += 32;
    }

    if (offset + 4 > view.byteLength) {
      throw new Error("Truncated Local Mirror worktree delta payload length.");
    }

    const payloadLen = view.readUInt32BE(offset);
    offset += 4;

    if (offset + pathLen + payloadLen > view.byteLength) {
      throw new Error("Truncated Local Mirror worktree delta record body.");
    }

    const relativePath = textDecoder.decode(view.subarray(offset, offset + pathLen));
    offset += pathLen;

    const payload = new Uint8Array(view.subarray(offset, offset + payloadLen));
    offset += payloadLen;

    records.push(
      baseSha256 !== undefined
        ? { op, relativePath, sha256, baseSha256, executable, payload }
        : { op, relativePath, sha256, executable, payload },
    );
  }

  return records;
}
