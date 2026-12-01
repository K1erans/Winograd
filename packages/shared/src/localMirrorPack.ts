// @effect-diagnostics nodeBuiltinImport:off -- Uses node:zlib Zstd/gzip framing for streaming Local Mirror packs.
import * as NodeZlib from "node:zlib";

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

/**
 * Encodes one pack envelope: `[u8 kind][u8 enc][u32be payloadLen][payload]`.
 * Never sets `ZSTD_c_nbWorkers > 0` (avoids Node 26 multithreaded Zstd truncation).
 */
export function encodePackFrame(
  kind: LocalMirrorPackFrameKind,
  encoding: LocalMirrorPackEncoding,
  rawPayload: Uint8Array,
  options?: { readonly zstdLevel?: number; readonly gzipLevel?: number },
): Uint8Array {
  let payload: Uint8Array = rawPayload;
  let actualEncoding: LocalMirrorPackEncoding = encoding;

  if (rawPayload.byteLength === 0) {
    actualEncoding = LOCAL_MIRROR_PACK_ENCODING.RAW;
  } else if (encoding === LOCAL_MIRROR_PACK_ENCODING.ZSTD) {
    payload = NodeZlib.zstdCompressSync(rawPayload, {
      params: {
        [NodeZlib.constants.ZSTD_c_compressionLevel]: options?.zstdLevel ?? 3,
      },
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
