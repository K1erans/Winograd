// @effect-diagnostics nodeBuiltinImport:off -- Uses node:zlib Zstd/gzip framing for streaming Local Mirror packs.
import * as NodeUtil from "node:util";
import * as NodeZlib from "node:zlib";

const zstdAsync = NodeUtil.promisify(NodeZlib.zstdCompress);
const gzipAsync = NodeUtil.promisify(NodeZlib.gzip);
const HDR = 6;
const MAX_FRAME = 64 * 1024 * 1024;
const enc = new TextEncoder();
const dec = new TextDecoder();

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

export const LOCAL_MIRROR_PACK_ENCODING = { RAW: 0, ZSTD: 1, GZIP: 2 } as const;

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

export interface LocalMirrorZstdParamsOptions {
  readonly zstdLevel?: number;
  readonly enableLdm?: boolean;
  readonly windowLog?: number;
}

const SRC_EXTS = new Set(
  ".ts .tsx .js .jsx .mjs .cjs .json .md .mdx .css .scss .less .html .yml .yaml .toml .sh .ps1 .py .rs .go .swift .kt .java .c .h .cpp .hpp .sql .graphql .gql .env .txt .xml .svg .lock .npmrc .nvmrc .gitignore .gitattributes .editorconfig".split(
    " ",
  ),
);

const LOCKS = new Set(
  "pnpm-lock.yaml package-lock.json yarn.lock Cargo.lock bun.lock bun.lockb".split(" "),
);

const W0_NAMES = new Set("package.json Cargo.toml pyproject.toml go.mod .env".split(" "));
const REC_KINDS = new Set([2, 4, 6, 8, 9]);

export function classifyLocalMirrorWave(rel: string, size: number): 0 | 1 | 2 | 3 {
  const slash = rel.lastIndexOf("/");
  const base = slash === -1 ? rel : rel.slice(slash + 1);
  const dot = base.lastIndexOf(".");
  const ext = dot <= 0 ? "" : base.slice(dot).toLowerCase();

  if (LOCKS.has(base)) return 2;

  if (size <= 1024 * 1024) {
    if (
      slash === -1 ||
      W0_NAMES.has(base) ||
      base.startsWith("tsconfig") ||
      base.startsWith(".env.") ||
      /\.config\.(ts|js|mjs)$/.test(base)
    )
      return 0;

    if (SRC_EXTS.has(ext) || !ext)
      return /\.(test|spec|snap)\b|__snapshots__|\/fixtures\/|replay/.test(rel) ||
        ext === ".ndjson" ||
        rel.endsWith(".snap")
        ? 2
        : 1;
  }

  return 3;
}

/** Never sets `ZSTD_c_nbWorkers` (avoids Node 26 multithreaded Zstd stream truncation). */
export function buildZstdCompressParams(opts?: LocalMirrorZstdParamsOptions) {
  const c = NodeZlib.constants;
  const level = opts?.zstdLevel ?? 3;

  return opts?.enableLdm === true
    ? {
        [c.ZSTD_c_compressionLevel]: level,
        [c.ZSTD_c_checksumFlag]: 1,
        [c.ZSTD_c_enableLongDistanceMatching]: 1,
        [c.ZSTD_c_windowLog]: opts.windowLog ?? 26,
      }
    : {
        [c.ZSTD_c_compressionLevel]: level,
        [c.ZSTD_c_checksumFlag]: 1,
      };
}

function wrapFrame(kind: number, encoding: number, payload: Uint8Array): Uint8Array {
  const out = Buffer.allocUnsafe(HDR + payload.byteLength);
  out.writeUInt8(kind, 0);
  out.writeUInt8(encoding, 1);
  out.writeUInt32BE(payload.byteLength, 2);
  out.set(payload, HDR);

  return out;
}

export function encodePackFrame(
  kind: LocalMirrorPackFrameKind,
  encoding: LocalMirrorPackEncoding,
  raw: Uint8Array,
  opts?: LocalMirrorZstdParamsOptions & { readonly gzipLevel?: number },
): Uint8Array {
  if (!raw.byteLength || encoding === 0) return wrapFrame(kind, 0, raw);

  const body =
    encoding === 1
      ? NodeZlib.zstdCompressSync(raw, { params: buildZstdCompressParams(opts) })
      : NodeZlib.gzipSync(raw, { level: opts?.gzipLevel ?? 3 });

  return wrapFrame(kind, encoding, body);
}

export async function encodePackFrameAsync(
  kind: LocalMirrorPackFrameKind,
  encoding: LocalMirrorPackEncoding,
  raw: Uint8Array,
  opts?: LocalMirrorZstdParamsOptions & { readonly gzipLevel?: number },
): Promise<Uint8Array> {
  if (!raw.byteLength || encoding === 0) return wrapFrame(kind, 0, raw);

  const body =
    encoding === 1
      ? await zstdAsync(raw, { params: buildZstdCompressParams(opts) })
      : await gzipAsync(raw, { level: opts?.gzipLevel ?? 3 });

  return wrapFrame(kind, encoding, body);
}

export function dedupeLeafDirectories(dirs: readonly string[]): readonly string[] {
  const unique = new Set<string>();

  for (const d of dirs) {
    const n = d.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");

    if (n) unique.add(n);
  }

  const s = [...unique].sort();

  return s.filter((c, i) => !s[i + 1]?.startsWith(`${c}/`));
}

/** Deterministic path-only shard assignment so cold, warm, and rebuilt packs share identical boundaries. */
export function shardIndexForLocalMirrorPath(rel: string, shardCount: number): number {
  const n = Math.max(1, Math.floor(shardCount));

  if (n === 1) return 0;
  let h = 0x811c9dc5;

  for (let i = 0; i < rel.length; i++) h = Math.imul(h ^ rel.charCodeAt(i), 0x01000193);

  return (h >>> 0) % n;
}

export function shardPackFiles<T extends { readonly relativePath: string }>(
  files: readonly T[],
  shardCount: number,
): readonly (readonly T[])[] {
  const n = Math.max(1, Math.floor(shardCount));
  const shards: T[][] = Array.from({ length: n }, () => []);

  for (const f of files) shards[shardIndexForLocalMirrorPath(f.relativePath, n)]!.push(f);

  return shards;
}

export function decodePackFramePayload(encoding: number, payload: Uint8Array): Uint8Array {
  if (!payload.byteLength || encoding === 0) return payload;

  if (encoding === 1) return new Uint8Array(NodeZlib.zstdDecompressSync(payload));

  if (encoding === 2) return new Uint8Array(NodeZlib.gunzipSync(payload));
  throw new Error(`Unsupported Local Mirror pack encoding: ${encoding}`);
}

export function createPackFrameDecoder(label = "Local Mirror pack") {
  let buf = Buffer.alloc(0);

  return {
    push(chunk: Uint8Array): readonly LocalMirrorPackFrame[] {
      if (chunk.byteLength)
        buf = buf.byteLength ? Buffer.concat([buf, Buffer.from(chunk)]) : Buffer.from(chunk);
      const frames: LocalMirrorPackFrame[] = [];
      let off = 0;

      while (buf.byteLength - off >= HDR) {
        const len = buf.readUInt32BE(off + 2);

        if (len > MAX_FRAME) throw new Error(`${label} frame exceeds maximum size (${len} bytes).`);

        if (buf.byteLength - off < HDR + len) break;
        frames.push({
          kind: buf.readUInt8(off),
          encoding: buf.readUInt8(off + 1),
          payload: new Uint8Array(buf.subarray(off + HDR, off + HDR + len)),
        });
        off += HDR + len;
      }

      if (off) buf = off === buf.byteLength ? Buffer.alloc(0) : buf.subarray(off);

      return frames;
    },
    pendingBytes: () => buf.byteLength,
  };
}

/** `[u16be pathCount][32B sha256][u32be dataLen][u8 exec] pathCount*([u16be pathLen][pathUtf8]) [dataBytes]` */
export function encodeDedupFileRecords(files: readonly LocalMirrorPackFileInput[]): Uint8Array {
  const groups = new Map<
    string,
    { sha256: string; executable: boolean; bytes: Uint8Array; paths: string[] }
  >();

  for (const f of files) {
    const k = `${f.sha256}:${f.executable ? 1 : 0}`;
    const g = groups.get(k);

    if (g) g.paths.push(f.relativePath);
    else
      groups.set(k, {
        sha256: f.sha256,
        executable: f.executable,
        bytes: f.bytes,
        paths: [f.relativePath],
      });
  }

  const parts: Buffer[] = [];

  for (const g of groups.values()) {
    const sha = Buffer.from(g.sha256, "hex");

    if (sha.byteLength !== 32)
      throw new Error(`Invalid sha256 digest length for pack record: ${g.sha256}`);
    const hdr = Buffer.allocUnsafe(39);
    hdr.writeUInt16BE(g.paths.length, 0);
    sha.copy(hdr, 2);
    hdr.writeUInt32BE(g.bytes.byteLength, 34);
    hdr.writeUInt8(g.executable ? 1 : 0, 38);
    parts.push(hdr);

    for (const rel of g.paths) {
      const pb = enc.encode(rel);
      const ph = Buffer.allocUnsafe(2);
      ph.writeUInt16BE(pb.byteLength, 0);
      parts.push(ph, Buffer.from(pb));
    }

    parts.push(Buffer.from(g.bytes));
  }

  return Buffer.concat(parts);
}

export function decodeDedupFileRecords(buffer: Uint8Array): readonly LocalMirrorPackDedupRecord[] {
  const v = Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const out: LocalMirrorPackDedupRecord[] = [];

  for (let off = 0; off < v.byteLength;) {
    if (off + 39 > v.byteLength) throw new Error("Truncated Local Mirror pack file record header.");
    const n = v.readUInt16BE(off);
    const sha256 = v.subarray(off + 2, off + 34).toString("hex");
    const len = v.readUInt32BE(off + 34);
    const executable = v.readUInt8(off + 38) === 1;
    off += 39;
    const paths: string[] = [];

    for (let i = 0; i < n; i++) {
      if (off + 2 > v.byteLength) throw new Error("Truncated Local Mirror pack path length.");
      const pl = v.readUInt16BE(off);
      off += 2;

      if (off + pl > v.byteLength) throw new Error("Truncated Local Mirror pack path bytes.");
      paths.push(dec.decode(v.subarray(off, off + pl)));
      off += pl;
    }

    if (off + len > v.byteLength) throw new Error("Truncated Local Mirror pack file data.");
    out.push({ sha256, executable, paths, bytes: new Uint8Array(v.subarray(off, off + len)) });
    off += len;
  }

  return out;
}

class ChunkRing {
  private readonly q: Buffer[] = [];
  private off = 0;
  len = 0;
  push(c: Uint8Array) {
    if (!c.byteLength) return;
    this.q.push(Buffer.from(c.buffer, c.byteOffset, c.byteLength));
    this.len += c.byteLength;
  }
  peekU16() {
    if (this.len < 2) return null;
    const a = this.q[0]!;

    return a.byteLength - this.off >= 2
      ? a.readUInt16BE(this.off)
      : (a[this.off]! << 8) | this.q[1]![0]!;
  }
  take(n: number): Buffer {
    if (!n) return Buffer.alloc(0);
    const a = this.q[0]!;

    if (a.byteLength - this.off >= n) {
      const s = a.subarray(this.off, this.off + n);
      this.off += n;
      this.len -= n;

      if (this.off >= a.byteLength) {
        this.q.shift();
        this.off = 0;
      }

      return s;
    }

    const out = Buffer.allocUnsafe(n);

    for (let got = 0; got < n;) {
      const c = this.q[0]!;
      const k = Math.min(n - got, c.byteLength - this.off);
      c.copy(out, got, this.off, this.off + k);
      got += k;
      this.off += k;
      this.len -= k;

      if (this.off >= c.byteLength) {
        this.q.shift();
        this.off = 0;
      }
    }

    return out;
  }
}

class RecordParser {
  private readonly ring = new ChunkRing();
  private step: 0 | 1 | 2 = 0;
  private pathCount = 0;
  private sha256 = "";
  private dataLen = 0;
  private executable = false;
  private paths: string[] = [];
  push(chunk: Uint8Array): readonly LocalMirrorPackDedupRecord[] {
    this.ring.push(chunk);
    const out: LocalMirrorPackDedupRecord[] = [];

    while (true) {
      if (this.step === 0) {
        if (this.ring.len < 39) break;
        const h = this.ring.take(39);
        this.pathCount = h.readUInt16BE(0);
        this.sha256 = h.subarray(2, 34).toString("hex");
        this.dataLen = h.readUInt32BE(34);
        this.executable = h.readUInt8(38) === 1;
        this.paths = [];
        this.step = 1;
      } else if (this.step === 1) {
        while (this.paths.length < this.pathCount) {
          const pl = this.ring.peekU16();

          if (pl === null || this.ring.len < 2 + pl) return out;
          this.ring.take(2);
          this.paths.push(dec.decode(this.ring.take(pl)));
        }

        this.step = 2;
      } else {
        if (this.ring.len < this.dataLen) break;
        const b = this.ring.take(this.dataLen);
        out.push({
          sha256: this.sha256,
          executable: this.executable,
          paths: this.paths,
          bytes: new Uint8Array(b.buffer, b.byteOffset, b.byteLength),
        });
        this.step = 0;
      }
    }

    return out;
  }
  assertComplete() {
    if (this.step || this.ring.len)
      throw new Error("Truncated Local Mirror pack dedup record stream.");
  }
}

export interface StreamingPackDecoderHandlers {
  readonly onRecord: (kind: number, record: LocalMirrorPackDedupRecord) => void | Promise<void>;
  readonly onControlFrame?: (kind: number, payload: Uint8Array) => void | Promise<void>;
}

export function createStreamingPackDecoder(handlers: StreamingPackDecoderHandlers) {
  type Frame = {
    kind: number;
    rem: number;
    decomp: NodeZlib.ZstdDecompress | NodeZlib.Gunzip | null;
    parser: RecordParser | null;
    ctrl: Buffer[];
    out: Uint8Array[];
    err: Error | null;
    ended: boolean;
    resEnd: (() => void) | null;
    rejEnd: ((e: Error) => void) | null;
  };

  const hdrRing = new ChunkRing();
  let cur: Frame | null = null;

  const openFrame = (kind: number, encoding: number, len: number): Frame => {
    const decomp =
      len === 0 || encoding === 0
        ? null
        : encoding === 1
          ? NodeZlib.createZstdDecompress({ chunkSize: 256 * 1024 })
          : encoding === 2
            ? NodeZlib.createGunzip({ chunkSize: 256 * 1024 })
            : (() => {
                throw new Error(`Unsupported Local Mirror pack encoding: ${encoding}`);
              })();

    const f: Frame = {
      kind,
      rem: len,
      decomp,
      parser: REC_KINDS.has(kind) ? new RecordParser() : null,
      ctrl: [],
      out: [],
      err: null,
      ended: !decomp,
      resEnd: null,
      rejEnd: null,
    };

    decomp?.on("data", (c: Buffer) =>
      f.out.push(new Uint8Array(c.buffer, c.byteOffset, c.byteLength)),
    );
    decomp?.on("error", (e: Error) => {
      f.err = e;
      f.rejEnd?.(e);
    });
    decomp?.on("end", () => {
      f.ended = true;
      f.resEnd?.();
    });

    return f;
  };

  const drain = async (f: Frame) => {
    if (f.err) throw f.err;

    while (f.out.length) {
      const c = f.out.shift()!;

      if (f.parser) {
        for (const r of f.parser.push(c)) {
          const p = handlers.onRecord(f.kind, r);

          if (p) await p;
        }
      } else f.ctrl.push(Buffer.from(c.buffer, c.byteOffset, c.byteLength));
    }
  };

  const finishFrame = async (f: Frame) => {
    if (f.decomp) {
      if (!f.ended) {
        await new Promise<void>((res, rej) => {
          if (f.err) return rej(f.err);

          if (f.ended) return res();
          f.resEnd = res;
          f.rejEnd = rej;
          f.decomp!.end();
        });
      }

      f.decomp.close();
    }

    await drain(f);

    if (f.parser) f.parser.assertComplete();
    else if (handlers.onControlFrame)
      await handlers.onControlFrame(
        f.kind,
        f.ctrl.length ? new Uint8Array(Buffer.concat(f.ctrl)) : new Uint8Array(0),
      );
  };

  return {
    async push(chunk: Uint8Array): Promise<void> {
      for (let off = 0; off < chunk.byteLength;) {
        if (!cur) {
          const k = Math.min(HDR - hdrRing.len, chunk.byteLength - off);
          hdrRing.push(chunk.subarray(off, off + k));
          off += k;

          if (hdrRing.len < HDR) break;
          const h = hdrRing.take(HDR);
          const len = h.readUInt32BE(2);

          if (len > MAX_FRAME)
            throw new Error(`Local Mirror pack frame exceeds maximum size (${len} bytes).`);
          const f = openFrame(h.readUInt8(0), h.readUInt8(1), len);

          if (len === 0) await finishFrame(f);
          else cur = f;
          continue;
        }

        const f = cur;
        const k = Math.min(f.rem, chunk.byteLength - off);
        const s = chunk.subarray(off, off + k);
        off += k;
        f.rem -= k;

        if (f.decomp) {
          await new Promise<void>((res, rej) => {
            const onErr = (e: Error) => {
              f.decomp!.off("error", onErr);
              rej(e);
            };

            f.decomp!.once("error", onErr);
            f.decomp!.write(s, (e) => {
              f.decomp!.off("error", onErr);

              if (e) rej(e);
              else res();
            });
          });
        } else f.out.push(s);
        await drain(f);

        if (!f.rem) {
          cur = null;
          await finishFrame(f);
        }
      }
    },
    async finish(): Promise<void> {
      if (cur || hdrRing.len) throw new Error("Truncated Local Mirror pack stream.");
    },
  };
}
