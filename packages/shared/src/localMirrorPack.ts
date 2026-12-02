// @effect-diagnostics nodeBuiltinImport:off -- Uses node:zlib Zstd/gzip framing for streaming Local Mirror packs.
import * as NodeUtil from "node:util";
import * as NodeZlib from "node:zlib";

const zstdCompressAsync = NodeUtil.promisify(NodeZlib.zstdCompress);
const gzipAsync = NodeUtil.promisify(NodeZlib.gzip);

export const LOCAL_MIRROR_PACK_FRAME_KIND = {
  META: 1,
  WAVE0: 2,
  WAVE0_DONE: 3,
  WAVE1: 4,
  WAVE1_DONE: 5,
  WAVE2: 6,
  WAVE2_DONE: 7,
  WAVE3: 8,
  OVERLAY: 9,
  OVERLAY_DELETES: 10,
  DONE: 11,
} as const;

export type LocalMirrorPackFrameKind =
  (typeof LOCAL_MIRROR_PACK_FRAME_KIND)[keyof typeof LOCAL_MIRROR_PACK_FRAME_KIND];

export const LOCAL_MIRROR_PACK_ENCODING = {
  RAW: 0,
  ZSTD: 1,
  GZIP: 2,
} as const;

export type LocalMirrorPackEncoding =
  (typeof LOCAL_MIRROR_PACK_ENCODING)[keyof typeof LOCAL_MIRROR_PACK_ENCODING];

export interface LocalMirrorPackFrame {
  readonly kind: number;
  readonly encoding: number;
  readonly payload: Uint8Array;
}

export interface LocalMirrorPackFileInput {
  readonly relativePath: string;
  readonly sha256: string;
  readonly executable: boolean;
  readonly bytes: Uint8Array;
}

export interface LocalMirrorPackDedupRecord {
  readonly sha256: string;
  readonly executable: boolean;
  readonly paths: readonly string[];
  readonly bytes: Uint8Array;
}

const FRAME_HEADER_BYTES = 6;
const MAX_FRAME_PAYLOAD_BYTES = 64 * 1024 * 1024;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const SOURCE_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".json",
  ".md",
  ".mdx",
  ".css",
  ".scss",
  ".less",
  ".html",
  ".yml",
  ".yaml",
  ".toml",
  ".sh",
  ".ps1",
  ".py",
  ".rs",
  ".go",
  ".swift",
  ".kt",
  ".java",
  ".c",
  ".h",
  ".cpp",
  ".hpp",
  ".sql",
  ".graphql",
  ".gql",
  ".env",
  ".txt",
  ".xml",
  ".svg",
  ".lock",
  ".npmrc",
  ".nvmrc",
  ".gitignore",
  ".gitattributes",
  ".editorconfig",
]);

const LOCKFILE_NAMES = new Set([
  "pnpm-lock.yaml",
  "package-lock.json",
  "yarn.lock",
  "Cargo.lock",
  "bun.lock",
  "bun.lockb",
]);

function baseNameOf(relativePath: string): string {
  const idx = relativePath.lastIndexOf("/");

  return idx === -1 ? relativePath : relativePath.slice(idx + 1);
}

function extNameOf(baseName: string): string {
  const idx = baseName.lastIndexOf(".");

  return idx <= 0 ? "" : baseName.slice(idx).toLowerCase();
}

export function classifyLocalMirrorWave(relativePath: string, sizeBytes: number): 0 | 1 | 2 | 3 {
  const base = baseNameOf(relativePath);
  const ext = extNameOf(base);

  if (LOCKFILE_NAMES.has(base)) return 2;

  const isWave0 =
    !relativePath.includes("/") ||
    base === "package.json" ||
    base.startsWith("tsconfig") ||
    base === "Cargo.toml" ||
    base === "pyproject.toml" ||
    base === "go.mod" ||
    base.endsWith(".config.ts") ||
    base.endsWith(".config.js") ||
    base.endsWith(".config.mjs") ||
    base === ".env" ||
    base.startsWith(".env.");

  if (isWave0 && sizeBytes <= 1024 * 1024) return 0;

  if ((SOURCE_EXTENSIONS.has(ext) || ext === "") && sizeBytes <= 1024 * 1024) {
    const isTestOrFixture =
      relativePath.includes(".test.") ||
      relativePath.includes(".spec.") ||
      relativePath.includes("__snapshots__") ||
      relativePath.includes("/fixtures/") ||
      relativePath.includes("replay") ||
      ext === ".ndjson" ||
      relativePath.endsWith(".snap");

    return isTestOrFixture ? 2 : 1;
  }

  return 3;
}

export interface LocalMirrorZstdParamsOptions {
  readonly zstdLevel?: number;
  readonly enableLdm?: boolean;
  readonly windowLog?: number;
}

/**
 * Builds Zstd compression parameters for warm (`zstd-6 + LDM`) or cold (`zstd-1/3`) packs.
 * Never sets `ZSTD_c_nbWorkers` (avoids Node 26 multithreaded Zstd stream truncation).
 */
export function buildZstdCompressParams(options?: LocalMirrorZstdParamsOptions) {
  const compressionLevel = options?.zstdLevel ?? 3;

  if (options?.enableLdm === true) {
    return {
      [NodeZlib.constants.ZSTD_c_compressionLevel]: compressionLevel,
      [NodeZlib.constants.ZSTD_c_checksumFlag]: 1,
      [NodeZlib.constants.ZSTD_c_enableLongDistanceMatching]: 1,
      [NodeZlib.constants.ZSTD_c_windowLog]: options.windowLog ?? 26,
    };
  }

  return {
    [NodeZlib.constants.ZSTD_c_compressionLevel]: compressionLevel,
    [NodeZlib.constants.ZSTD_c_checksumFlag]: 1,
  };
}

/**
 * Encodes one pack envelope: `[u8 kind][u8 enc][u32be payloadLen][payload]`.
 * Never sets `ZSTD_c_nbWorkers > 0` (avoids Node 26 multithreaded Zstd truncation).
 */
export function encodePackFrame(
  kind: LocalMirrorPackFrameKind,
  encoding: LocalMirrorPackEncoding,
  rawPayload: Uint8Array,
  options?: LocalMirrorZstdParamsOptions & { readonly gzipLevel?: number },
): Uint8Array {
  let payload: Uint8Array = rawPayload;
  let actualEncoding: LocalMirrorPackEncoding = encoding;

  if (rawPayload.byteLength === 0) {
    actualEncoding = LOCAL_MIRROR_PACK_ENCODING.RAW;
  } else if (encoding === LOCAL_MIRROR_PACK_ENCODING.ZSTD) {
    payload = NodeZlib.zstdCompressSync(rawPayload, {
      params: buildZstdCompressParams(options),
    });
  } else if (encoding === LOCAL_MIRROR_PACK_ENCODING.GZIP) {
    payload = NodeZlib.gzipSync(rawPayload, { level: options?.gzipLevel ?? 3 });
  }

  const out = Buffer.allocUnsafe(FRAME_HEADER_BYTES + payload.byteLength);
  out.writeUInt8(kind, 0);
  out.writeUInt8(actualEncoding, 1);
  out.writeUInt32BE(payload.byteLength, 2);
  out.set(payload, FRAME_HEADER_BYTES);

  return out;
}

/**
 * Async variant of `encodePackFrame` using libuv worker-pool Zstd/gzip compression
 * without setting `ZSTD_c_nbWorkers > 0`.
 */
export async function encodePackFrameAsync(
  kind: LocalMirrorPackFrameKind,
  encoding: LocalMirrorPackEncoding,
  rawPayload: Uint8Array,
  options?: LocalMirrorZstdParamsOptions & { readonly gzipLevel?: number },
): Promise<Uint8Array> {
  let payload: Uint8Array = rawPayload;
  let actualEncoding: LocalMirrorPackEncoding = encoding;

  if (rawPayload.byteLength === 0) {
    actualEncoding = LOCAL_MIRROR_PACK_ENCODING.RAW;
  } else if (encoding === LOCAL_MIRROR_PACK_ENCODING.ZSTD) {
    payload = await zstdCompressAsync(rawPayload, {
      params: buildZstdCompressParams(options),
    });
  } else if (encoding === LOCAL_MIRROR_PACK_ENCODING.GZIP) {
    payload = await gzipAsync(rawPayload, { level: options?.gzipLevel ?? 3 });
  }

  const out = Buffer.allocUnsafe(FRAME_HEADER_BYTES + payload.byteLength);
  out.writeUInt8(kind, 0);
  out.writeUInt8(actualEncoding, 1);
  out.writeUInt32BE(payload.byteLength, 2);
  out.set(payload, FRAME_HEADER_BYTES);

  return out;
}

/** Returns only leaf directories (omitting ancestors already implied by deeper dirs). */
export function dedupeLeafDirectories(dirs: readonly string[]): readonly string[] {
  const unique = new Set<string>();

  for (const dir of dirs) {
    const normalized = dir.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");

    if (normalized.length > 0) unique.add(normalized);
  }

  const sorted = [...unique].sort();
  const leaves: string[] = [];

  for (let i = 0; i < sorted.length; i++) {
    const candidate = sorted[i]!;
    const next = sorted[i + 1];

    if (next !== undefined && next.startsWith(`${candidate}/`)) {
      continue;
    }

    leaves.push(candidate);
  }

  return leaves;
}

/** Partitions pre-ordered pack files into contiguous byte-balanced shards. */
export function shardPackFiles<T extends { readonly sizeBytes: number }>(
  files: readonly T[],
  shardCount: number,
): readonly (readonly T[])[] {
  const normalizedCount = Math.max(1, Math.floor(shardCount));
  const shards: T[][] = Array.from({ length: normalizedCount }, () => []);

  if (files.length === 0) return shards;

  let totalBytes = 0;

  for (const file of files) {
    totalBytes += Math.max(1, file.sizeBytes);
  }

  const targetBytesPerShard = totalBytes / normalizedCount;
  let currentShard = 0;
  let currentBytes = 0;

  for (const file of files) {
    if (currentShard < normalizedCount - 1 && currentBytes >= targetBytesPerShard) {
      currentShard += 1;
      currentBytes = 0;
    }

    shards[currentShard]!.push(file);
    currentBytes += Math.max(1, file.sizeBytes);
  }

  return shards;
}

export function decodePackFramePayload(encoding: number, payload: Uint8Array): Uint8Array {
  if (payload.byteLength === 0 || encoding === LOCAL_MIRROR_PACK_ENCODING.RAW) {
    return payload;
  }

  if (encoding === LOCAL_MIRROR_PACK_ENCODING.ZSTD) {
    return new Uint8Array(NodeZlib.zstdDecompressSync(payload));
  }

  if (encoding === LOCAL_MIRROR_PACK_ENCODING.GZIP) {
    return new Uint8Array(NodeZlib.gunzipSync(payload));
  }

  throw new Error(`Unsupported Local Mirror pack encoding: ${encoding}`);
}

export function createPackFrameDecoder() {
  let buffered = Buffer.alloc(0);

  return {
    push(chunk: Uint8Array): readonly LocalMirrorPackFrame[] {
      if (chunk.byteLength > 0) {
        buffered =
          buffered.byteLength === 0
            ? Buffer.from(chunk)
            : Buffer.concat([buffered, Buffer.from(chunk)]);
      }

      const frames: LocalMirrorPackFrame[] = [];
      let offset = 0;

      while (buffered.byteLength - offset >= FRAME_HEADER_BYTES) {
        const kind = buffered.readUInt8(offset);
        const encoding = buffered.readUInt8(offset + 1);
        const payloadLen = buffered.readUInt32BE(offset + 2);

        if (payloadLen > MAX_FRAME_PAYLOAD_BYTES) {
          throw new Error(`Local Mirror pack frame exceeds maximum size (${payloadLen} bytes).`);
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

/**
 * Encodes deduplicated file records:
 * `[u16be pathCount][32B sha256][u32be dataLen][u8 exec] pathCount*([u16be pathLen][pathUtf8]) [dataBytes]`
 */
export function encodeDedupFileRecords(files: readonly LocalMirrorPackFileInput[]): Uint8Array {
  const groups = new Map<
    string,
    {
      readonly sha256: string;
      readonly executable: boolean;
      readonly bytes: Uint8Array;
      readonly paths: string[];
    }
  >();

  for (const file of files) {
    const key = `${file.sha256}:${file.executable ? 1 : 0}`;
    const existing = groups.get(key);

    if (existing !== undefined) {
      existing.paths.push(file.relativePath);
    } else {
      groups.set(key, {
        sha256: file.sha256,
        executable: file.executable,
        bytes: file.bytes,
        paths: [file.relativePath],
      });
    }
  }

  const parts: Buffer[] = [];

  for (const group of groups.values()) {
    const shaRaw = Buffer.from(group.sha256, "hex");

    if (shaRaw.byteLength !== 32) {
      throw new Error(`Invalid sha256 digest length for pack record: ${group.sha256}`);
    }

    const header = Buffer.allocUnsafe(39);
    header.writeUInt16BE(group.paths.length, 0);
    shaRaw.copy(header, 2);
    header.writeUInt32BE(group.bytes.byteLength, 34);
    header.writeUInt8(group.executable ? 1 : 0, 38);
    parts.push(header);

    for (const rel of group.paths) {
      const pathBytes = textEncoder.encode(rel);
      const pathHeader = Buffer.allocUnsafe(2);
      pathHeader.writeUInt16BE(pathBytes.byteLength, 0);
      parts.push(pathHeader, Buffer.from(pathBytes));
    }

    parts.push(Buffer.from(group.bytes));
  }

  return Buffer.concat(parts);
}

export function decodeDedupFileRecords(buffer: Uint8Array): readonly LocalMirrorPackDedupRecord[] {
  const view = Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const records: LocalMirrorPackDedupRecord[] = [];
  let offset = 0;

  while (offset < view.byteLength) {
    if (offset + 39 > view.byteLength) {
      throw new Error("Truncated Local Mirror pack file record header.");
    }

    const pathCount = view.readUInt16BE(offset);
    const sha256 = view.subarray(offset + 2, offset + 34).toString("hex");
    const dataLen = view.readUInt32BE(offset + 34);
    const executable = view.readUInt8(offset + 38) === 1;
    offset += 39;

    const paths: string[] = [];

    for (let i = 0; i < pathCount; i++) {
      if (offset + 2 > view.byteLength) {
        throw new Error("Truncated Local Mirror pack path length.");
      }

      const pathLen = view.readUInt16BE(offset);
      offset += 2;

      if (offset + pathLen > view.byteLength) {
        throw new Error("Truncated Local Mirror pack path bytes.");
      }

      paths.push(textDecoder.decode(view.subarray(offset, offset + pathLen)));
      offset += pathLen;
    }

    if (offset + dataLen > view.byteLength) {
      throw new Error("Truncated Local Mirror pack file data.");
    }

    const bytes = new Uint8Array(view.subarray(offset, offset + dataLen));
    offset += dataLen;

    records.push({ sha256, executable, paths, bytes });
  }

  return records;
}

class ChunkRingBuffer {
  private readonly chunks: Buffer[] = [];
  private headOffset = 0;
  private totalBytes = 0;

  get length(): number {
    return this.totalBytes;
  }

  push(chunk: Uint8Array): void {
    if (chunk.byteLength === 0) return;
    this.chunks.push(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength));
    this.totalBytes += chunk.byteLength;
  }

  peekBytes(count: number): Buffer | null {
    if (this.totalBytes < count) return null;
    const out = Buffer.allocUnsafe(count);
    let copied = 0;
    let chunkIndex = 0;
    let offset = this.headOffset;

    while (copied < count) {
      const chunk = this.chunks[chunkIndex]!;
      const available = chunk.byteLength - offset;
      const take = Math.min(count - copied, available);
      chunk.copy(out, copied, offset, offset + take);
      copied += take;
      chunkIndex += 1;
      offset = 0;
    }

    return out;
  }

  consume(count: number): Buffer {
    if (count === 0) return Buffer.alloc(0);

    if (this.chunks.length > 0) {
      const first = this.chunks[0]!;
      const available = first.byteLength - this.headOffset;

      if (available >= count) {
        const slice = first.subarray(this.headOffset, this.headOffset + count);
        this.headOffset += count;
        this.totalBytes -= count;

        if (this.headOffset >= first.byteLength) {
          this.chunks.shift();
          this.headOffset = 0;
        }

        return slice;
      }
    }

    const out = Buffer.allocUnsafe(count);
    let copied = 0;

    while (copied < count) {
      const chunk = this.chunks[0]!;
      const available = chunk.byteLength - this.headOffset;
      const take = Math.min(count - copied, available);
      chunk.copy(out, copied, this.headOffset, this.headOffset + take);
      copied += take;
      this.headOffset += take;
      this.totalBytes -= take;

      if (this.headOffset >= chunk.byteLength) {
        this.chunks.shift();
        this.headOffset = 0;
      }
    }

    return out;
  }
}

class IncrementalDedupRecordParser {
  private readonly buffer = new ChunkRingBuffer();

  private state:
    | { readonly step: "header" }
    | {
        readonly step: "paths";
        readonly pathCount: number;
        readonly sha256: string;
        readonly dataLen: number;
        readonly executable: boolean;
        readonly paths: string[];
      }
    | {
        readonly step: "data";
        readonly sha256: string;
        readonly dataLen: number;
        readonly executable: boolean;
        readonly paths: readonly string[];
      } = { step: "header" };

  push(chunk: Uint8Array): readonly LocalMirrorPackDedupRecord[] {
    this.buffer.push(chunk);
    const completed: LocalMirrorPackDedupRecord[] = [];

    while (true) {
      if (this.state.step === "header") {
        if (this.buffer.length < 39) break;
        const hdr = this.buffer.consume(39);
        const pathCount = hdr.readUInt16BE(0);
        const sha256 = hdr.subarray(2, 34).toString("hex");
        const dataLen = hdr.readUInt32BE(34);
        const executable = hdr.readUInt8(38) === 1;

        this.state = {
          step: "paths",
          pathCount,
          sha256,
          dataLen,
          executable,
          paths: [],
        };
        continue;
      }

      if (this.state.step === "paths") {
        let waiting = false;

        while (this.state.paths.length < this.state.pathCount) {
          const lenBuf = this.buffer.peekBytes(2);

          if (lenBuf === null) {
            waiting = true;
            break;
          }

          const pathLen = lenBuf.readUInt16BE(0);

          if (this.buffer.length < 2 + pathLen) {
            waiting = true;
            break;
          }

          this.buffer.consume(2);
          const pathBuf = this.buffer.consume(pathLen);
          this.state.paths.push(textDecoder.decode(pathBuf));
        }

        if (waiting) break;

        this.state = {
          step: "data",
          sha256: this.state.sha256,
          dataLen: this.state.dataLen,
          executable: this.state.executable,
          paths: this.state.paths,
        };
        continue;
      }

      if (this.buffer.length < this.state.dataLen) break;
      const dataBuf = this.buffer.consume(this.state.dataLen);

      completed.push({
        sha256: this.state.sha256,
        executable: this.state.executable,
        paths: this.state.paths,
        bytes: new Uint8Array(dataBuf.buffer, dataBuf.byteOffset, dataBuf.byteLength),
      });
      this.state = { step: "header" };
    }

    return completed;
  }

  assertComplete(): void {
    if (this.state.step !== "header" || this.buffer.length !== 0) {
      throw new Error("Truncated Local Mirror pack dedup record stream.");
    }
  }
}

function isFileRecordFrameKind(kind: number): boolean {
  return (
    kind === LOCAL_MIRROR_PACK_FRAME_KIND.WAVE0 ||
    kind === LOCAL_MIRROR_PACK_FRAME_KIND.WAVE1 ||
    kind === LOCAL_MIRROR_PACK_FRAME_KIND.WAVE2 ||
    kind === LOCAL_MIRROR_PACK_FRAME_KIND.WAVE3 ||
    kind === LOCAL_MIRROR_PACK_FRAME_KIND.OVERLAY
  );
}

export interface StreamingPackDecoderHandlers {
  readonly onRecord: (kind: number, record: LocalMirrorPackDedupRecord) => void | Promise<void>;
  readonly onControlFrame?: (kind: number, payload: Uint8Array) => void | Promise<void>;
}

interface ActiveFrameStream {
  readonly kind: number;
  readonly encoding: number;
  remaining: number;
  readonly isRecordFrame: boolean;
  readonly decompressor: NodeZlib.ZstdDecompress | NodeZlib.Gunzip | null;
  readonly recordParser: IncrementalDedupRecordParser | null;
  readonly controlChunks: Buffer[];
  readonly pendingOutputs: Uint8Array[];
  streamError: Error | null;
  ended: boolean;
  resolveEnd: (() => void) | null;
  rejectEnd: ((error: Error) => void) | null;
}

/**
 * True streaming pack decoder: pipes incoming frame bytes directly into
 * `node:zlib` `createZstdDecompress()` / `createGunzip()` and emits deduplicated
 * file records incrementally without buffering whole decompressed frames.
 */
export function createStreamingPackDecoder(handlers: StreamingPackDecoderHandlers) {
  const headerBuffer = new ChunkRingBuffer();
  let activeFrame: ActiveFrameStream | null = null;

  const startFrame = (kind: number, encoding: number, payloadLen: number): ActiveFrameStream => {
    let decompressor: NodeZlib.ZstdDecompress | NodeZlib.Gunzip | null = null;

    if (payloadLen > 0) {
      if (encoding === LOCAL_MIRROR_PACK_ENCODING.ZSTD) {
        decompressor = NodeZlib.createZstdDecompress({ chunkSize: 256 * 1024 });
      } else if (encoding === LOCAL_MIRROR_PACK_ENCODING.GZIP) {
        decompressor = NodeZlib.createGunzip({ chunkSize: 256 * 1024 });
      } else if (encoding !== LOCAL_MIRROR_PACK_ENCODING.RAW) {
        throw new Error(`Unsupported Local Mirror pack encoding: ${encoding}`);
      }
    }

    const isRecordFrame = isFileRecordFrameKind(kind);

    const frame: ActiveFrameStream = {
      kind,
      encoding,
      remaining: payloadLen,
      isRecordFrame,
      decompressor,
      recordParser: isRecordFrame ? new IncrementalDedupRecordParser() : null,
      controlChunks: [],
      pendingOutputs: [],
      streamError: null,
      ended: decompressor === null,
      resolveEnd: null,
      rejectEnd: null,
    };

    if (decompressor !== null) {
      decompressor.on("data", (chunk: Buffer) => {
        frame.pendingOutputs.push(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
      });
      decompressor.on("error", (error: Error) => {
        frame.streamError = error;
        frame.rejectEnd?.(error);
      });
      decompressor.on("end", () => {
        frame.ended = true;
        frame.resolveEnd?.();
      });
    }

    return frame;
  };

  const drainFrameOutputs = async (frame: ActiveFrameStream): Promise<void> => {
    if (frame.streamError !== null) {
      throw frame.streamError;
    }

    while (frame.pendingOutputs.length > 0) {
      const next = frame.pendingOutputs.shift()!;

      if (frame.isRecordFrame && frame.recordParser !== null) {
        const records = frame.recordParser.push(next);

        for (const record of records) {
          await handlers.onRecord(frame.kind, record);
        }
      } else {
        frame.controlChunks.push(Buffer.from(next.buffer, next.byteOffset, next.byteLength));
      }
    }
  };

  const writeToDecompressor = (
    decompressor: NodeZlib.ZstdDecompress | NodeZlib.Gunzip,
    chunk: Uint8Array,
  ): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => {
        decompressor.off("error", onError);
        reject(error);
      };

      decompressor.once("error", onError);

      decompressor.write(chunk, (error) => {
        decompressor.off("error", onError);

        if (error) {
          reject(error);
        } else {
          resolve();
        }
      });
    });

  const finishFrame = async (frame: ActiveFrameStream): Promise<void> => {
    if (frame.decompressor !== null && !frame.ended) {
      await new Promise<void>((resolve, reject) => {
        if (frame.streamError !== null) {
          reject(frame.streamError);

          return;
        }

        if (frame.ended) {
          resolve();

          return;
        }

        frame.resolveEnd = resolve;
        frame.rejectEnd = reject;
        frame.decompressor!.end();
      });
      frame.decompressor.close();
    } else if (frame.decompressor !== null) {
      frame.decompressor.close();
    }

    await drainFrameOutputs(frame);

    if (frame.isRecordFrame) {
      frame.recordParser?.assertComplete();
    } else if (handlers.onControlFrame !== undefined) {
      const merged =
        frame.controlChunks.length === 0
          ? new Uint8Array(0)
          : new Uint8Array(Buffer.concat(frame.controlChunks));

      await handlers.onControlFrame(frame.kind, merged);
    }
  };

  const push = async (chunk: Uint8Array): Promise<void> => {
    let offset = 0;

    while (offset < chunk.byteLength) {
      if (activeFrame === null) {
        const needed = FRAME_HEADER_BYTES - headerBuffer.length;
        const take = Math.min(needed, chunk.byteLength - offset);
        headerBuffer.push(chunk.subarray(offset, offset + take));
        offset += take;

        if (headerBuffer.length < FRAME_HEADER_BYTES) {
          break;
        }

        const hdr = headerBuffer.consume(FRAME_HEADER_BYTES);
        const kind = hdr.readUInt8(0);
        const encoding = hdr.readUInt8(1);
        const payloadLen = hdr.readUInt32BE(2);

        if (payloadLen > MAX_FRAME_PAYLOAD_BYTES) {
          throw new Error(`Local Mirror pack frame exceeds maximum size (${payloadLen} bytes).`);
        }

        const started = startFrame(kind, encoding, payloadLen);

        if (payloadLen === 0) {
          await finishFrame(started);
        } else {
          activeFrame = started;
        }

        continue;
      }

      const frame = activeFrame;
      const take = Math.min(frame.remaining, chunk.byteLength - offset);
      const slice = chunk.subarray(offset, offset + take);
      offset += take;
      frame.remaining -= take;

      if (frame.decompressor !== null) {
        await writeToDecompressor(frame.decompressor, slice);
        await drainFrameOutputs(frame);
      } else {
        frame.pendingOutputs.push(slice);
        await drainFrameOutputs(frame);
      }

      if (frame.remaining === 0) {
        activeFrame = null;
        await finishFrame(frame);
      }
    }
  };

  const finish = async (): Promise<void> => {
    if (activeFrame !== null || headerBuffer.length > 0) {
      throw new Error("Truncated Local Mirror pack stream.");
    }
  };

  return {
    push,
    finish,
  };
}
