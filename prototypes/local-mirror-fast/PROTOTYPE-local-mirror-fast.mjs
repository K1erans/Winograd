#!/usr/bin/env node
/**
 * THROWAWAY PROTOTYPE — DO NOT SHIP TO PRODUCTION (NEVER MERGE INTO main)
 *
 * Max-Speed Local Mirror Prototype (Parent map: K1erans/Winograd#5, Protocol: #15, Cache: #16)
 *
 * Implements the full maximum-speed architecture:
 *   1. Native node:zlib framed Zstd streaming (zero npm dependencies, Node >= 22.16)
 *   2. Warm server-side 4-shard Zstd+LDM pack cache + immutable base + dirty overlay + exact SHA-256 dedup
 *   3. 4-wave priority ordering (Wave 0 configs -> Wave 1 100% prod source -> Wave 2 tests/lockfiles -> Wave 3 binaries)
 *   4. Warm keep-alive multiplexed transport + 4-stream parallel Wave 1 (beats TCP Slow Start + 4-core decompress)
 *   5. Cold-dir direct write into .stage-<id>/ + single atomic root rename (default UV_THREADPOOL_SIZE=4)
 *   6. Standby pre-cloned CoW worktree pool (COPYFILE_FICLONE) + speculative-overlapped fallback
 *   7. Per-file Zstd prefix-dictionary deltas (oldFile -> newFile) for worktree/branch switches
 *   8. Full 3-way Ancestor live bidirectional sync (echo absorption + CAS If-Match 409 conflict hold)
 *
 * Usage:
 *   node PROTOTYPE-local-mirror-fast.mjs server    --root /path/to/repo [--port 4320] [--rtt 0] [--mbps 0]
 *   node PROTOTYPE-local-mirror-fast.mjs mirror    --url http://127.0.0.1:4320 --dir /path/to/mirror [--open vscode]
 *   node PROTOTYPE-local-mirror-fast.mjs worktree  --url http://127.0.0.1:4320 --base /path/to/base --dir /path/to/wt
 *   node PROTOTYPE-local-mirror-fast.mjs file      --url http://127.0.0.1:4320 --path package.json
 *   node PROTOTYPE-local-mirror-fast.mjs benchmark --root /path/to/repo
 */

import http from "node:http";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import zlib from "node:zlib";
import { Transform, PassThrough } from "node:stream";
import { execFileSync, spawn } from "node:child_process";
import { promisify } from "node:util";
import { performance } from "node:perf_hooks";

const zstdCompress = promisify(zlib.zstdCompress);
const zstdDecompress = promisify(zlib.zstdDecompress);

const MAX_BULK_FILE_BYTES = 10 * 1024 * 1024; // Issue #11: 10 MB bulk cap
const WAVE1_SHARDS = 4;

// ---------------------------------------------------------------------------
// Issue #11 Denylist-First Filter & 4-Wave Classifier
// ---------------------------------------------------------------------------

const DEFAULT_IGNORED_DIRS = new Set([
  ".git", ".hg", ".svn",
  "node_modules", "target", ".venv", "venv", "__pycache__",
  "dist", "build", ".next", ".nuxt", ".turbo", ".cache",
  ".gradle", "Pods", "DerivedData", "coverage", ".terraform",
  ".vite", ".parcel-cache", ".pnpm-store",
  ".Spotlight-V100", ".fseventsd", ".Trashes",
  ".repos", // Heavy external reference repos (triggers Issue #11 >25k-file prompt)
]);

const SOURCE_EXTS = new Set([
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".json", ".md", ".mdx",
  ".css", ".scss", ".less", ".html", ".yml", ".yaml", ".toml", ".sh", ".ps1",
  ".py", ".rs", ".go", ".swift", ".kt", ".java", ".c", ".h", ".cpp", ".hpp",
  ".sql", ".graphql", ".gql", ".env", ".txt", ".xml", ".svg", ".lock",
  ".npmrc", ".nvmrc", ".gitignore", ".gitattributes", ".editorconfig",
]);

const LOCKFILES = new Set([
  "pnpm-lock.yaml", "package-lock.json", "yarn.lock", "Cargo.lock", "bun.lock", "bun.lockb",
]);

// Truly entropy-coded formats sent raw (enc=0); note .glb stays compressed (~55% savings).
const PRECOMPRESSED_EXTS = new Set([
  ".png", ".jpg", ".jpeg", ".webp", ".gif", ".avif", ".ico",
  ".gz", ".tgz", ".zip", ".zst", ".br", ".xz", ".bz2", ".7z",
  ".woff", ".woff2", ".mp4", ".webm", ".mov", ".mp3", ".ogg", ".flac",
]);

function normalizeRelPath(relPath) {
  return relPath.split(path.sep).join("/").normalize("NFC");
}

function isIgnoredRelPath(relPath, extraIgnored = DEFAULT_IGNORED_DIRS) {
  if (!relPath) return true;
  const norm = normalizeRelPath(relPath);
  if (norm.startsWith("/") || norm.includes("..")) return true;
  if (norm === ".yarn/cache" || norm.startsWith(".yarn/cache/")) return true;
  const parts = norm.split("/");
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i];
    if (!seg) return true;
    if (extraIgnored.has(seg)) return true;
    if (i === parts.length - 1) {
      if (
        seg === ".DS_Store" ||
        seg.startsWith("._") ||
        seg.startsWith(".#") ||
        (seg.startsWith("#") && seg.endsWith("#")) ||
        seg.endsWith(".swp") ||
        seg.endsWith(".swo") ||
        seg.endsWith("~") ||
        seg.endsWith(".tmp") ||
        seg.includes(".proto-tmp-")
      ) {
        return true;
      }
    }
  }
  return false;
}

function resolveInside(rootDir, relPath) {
  const norm = normalizeRelPath(relPath);
  if (isIgnoredRelPath(norm)) return null;
  const abs = path.resolve(rootDir, norm);
  const rel = path.relative(rootDir, abs);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
  return { abs, norm };
}

function isWave0Path(rel) {
  const base = path.basename(rel);
  if (LOCKFILES.has(base)) return false;
  const depth = rel.split("/").length;
  return (
    depth === 1 ||
    base === "package.json" ||
    base.startsWith("tsconfig") ||
    base === "Cargo.toml" ||
    base === "pyproject.toml" ||
    base === "go.mod" ||
    base.endsWith(".config.ts") ||
    base.endsWith(".config.js") ||
    base.endsWith(".config.mjs") ||
    base === ".env" ||
    base.startsWith(".env.")
  );
}

function isTestOrFixturePath(rel, ext) {
  const base = path.basename(rel);
  return (
    LOCKFILES.has(base) ||
    rel.includes(".test.") ||
    rel.includes(".spec.") ||
    rel.includes("__snapshots__") ||
    rel.includes("/fixtures/") ||
    rel.includes("replay") ||
    ext === ".ndjson" ||
    rel.endsWith(".snap")
  );
}

function classifyWave(rel, size) {
  const ext = path.extname(rel).toLowerCase() || "(none)";
  if (isWave0Path(rel) && size <= 1024 * 1024) return 0;
  if ((SOURCE_EXTS.has(ext) || ext === "(none)") && size <= 1024 * 1024) {
    return isTestOrFixturePath(rel, ext) ? 2 : 1;
  }
  return 3;
}

// ---------------------------------------------------------------------------
// Utility Helpers
// ---------------------------------------------------------------------------

function sha256Raw(buf) {
  return crypto.createHash("sha256").update(buf).digest();
}

function sha256Hex(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function isExecutableMode(mode) {
  return (mode & 0o111) !== 0;
}

function sleep(ms) {
  return ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve();
}

function fmtBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1048576).toFixed(2)} MB`;
}

function rssMB() {
  return Number((process.memoryUsage().rss / 1048576).toFixed(1));
}

async function runConc(items, concurrency, fn) {
  let idx = 0;
  const count = Math.min(concurrency, items.length);
  await Promise.all(
    Array.from({ length: count }, async () => {
      while (idx < items.length) {
        await fn(items[idx++]);
      }
    })
  );
}

function getLeafDirs(relPaths) {
  const dirs = new Set();
  for (const r of relPaths) {
    const d = path.dirname(r);
    if (d !== "." && d !== "") dirs.add(d);
  }
  const sorted = [...dirs].sort();
  return sorted.filter((d, i) => !sorted[i + 1] || !sorted[i + 1].startsWith(`${d}/`));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function createThrottleStream(mbps) {
  if (!mbps || mbps <= 0) return new PassThrough();
  const bytesPerMs = (mbps * 1_000_000) / 8 / 1000;
  let start = 0;
  let sent = 0;
  return new Transform({
    transform(chunk, _enc, cb) {
      if (!start) start = performance.now();
      const SLICE = 64 * 1024;
      let off = 0;
      const pump = () => {
        if (off >= chunk.length) return cb();
        const end = Math.min(off + SLICE, chunk.length);
        const sub = chunk.subarray(off, end);
        off = end;
        sent += sub.length;
        const wait = sent / bytesPerMs - (performance.now() - start);
        if (wait > 1) setTimeout(() => { this.push(sub); pump(); }, wait);
        else { this.push(sub); pump(); }
      };
      pump();
    },
  });
}

// ---------------------------------------------------------------------------
// Binary Framing & Exact SHA-256 Deduplicated File Packs
// ---------------------------------------------------------------------------
// Outer envelope: [u8 kind][u8 enc: 0=raw, 1=zstd][u32 payloadLen][payload]
//   kind 1: DIRS/META JSON
//   kind 2: WAVE0_FILES
//   kind 3: WAVE0_DONE
//   kind 4: WAVE1_FILES
//   kind 5: WAVE1_DONE
//   kind 6: WAVE2_FILES
//   kind 7: WAVE2_DONE
//   kind 8: WAVE3_FILES
//   kind 9: OVERLAY_FILES
//   kind 10: OVERLAY_DELETES (JSON array)
//   kind 11: STREAM_DONE
//
// Inner deduped record:
//   [u16 pathCount][32B sha256][u32 dataLen][u8 exec]
//   pathCount * ([u16 pathLen][pathUtf8])
//   [dataBytes]
//
// Worktree delta record:
//   [u8 op: 1=FULL_ZSTD, 2=DICT_DELTA_ZSTD, 3=DELETE][u16 pathLen][32B newSha][u32 payloadLen][u8 exec][pathUtf8][payload]

const FRAME = {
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
};

const DELTA_OP = {
  FULL_ZSTD: 1,
  DICT_DELTA_ZSTD: 2,
  DELETE: 3,
};

function makeEnvelope(kind, enc, payload) {
  const hdr = Buffer.allocUnsafe(6);
  hdr.writeUInt8(kind, 0);
  hdr.writeUInt8(enc, 1);
  hdr.writeUInt32BE(payload.length, 2);
  return Buffer.concat([hdr, payload]);
}

function packDedupRecords(items) {
  // Group identical (shaHex, exec) blobs so duplicates are transmitted once!
  const groups = new Map();
  let dedupSavedBytes = 0;
  let dedupFileCount = 0;
  for (const item of items) {
    const key = `${item.shaHex}:${item.executable ? 1 : 0}`;
    const existing = groups.get(key);
    if (existing) {
      existing.paths.push(item.rel);
      dedupSavedBytes += item.buf.length;
      dedupFileCount++;
    } else {
      groups.set(key, {
        shaRaw: item.shaRaw,
        executable: item.executable,
        buf: item.buf,
        paths: [item.rel],
      });
    }
  }

  const parts = [];
  for (const g of groups.values()) {
    const hdr = Buffer.allocUnsafe(39);
    hdr.writeUInt16BE(g.paths.length, 0);
    g.shaRaw.copy(hdr, 2);
    hdr.writeUInt32BE(g.buf.length, 34);
    hdr.writeUInt8(g.executable ? 1 : 0, 38);
    parts.push(hdr);
    for (const p of g.paths) {
      const pBuf = Buffer.from(p, "utf8");
      const pl = Buffer.allocUnsafe(2);
      pl.writeUInt16BE(pBuf.length, 0);
      parts.push(pl, pBuf);
    }
    parts.push(g.buf);
  }
  return { packed: Buffer.concat(parts), dedupSavedBytes, dedupFileCount };
}

function unpackDedupRecords(buf) {
  const groups = [];
  let off = 0;
  while (off + 39 <= buf.length) {
    const pathCount = buf.readUInt16BE(off);
    const shaHex = buf.subarray(off + 2, off + 34).toString("hex");
    const dataLen = buf.readUInt32BE(off + 34);
    const executable = buf.readUInt8(off + 38) === 1;
    off += 39;
    const paths = [];
    for (let i = 0; i < pathCount; i++) {
      const pLen = buf.readUInt16BE(off);
      off += 2;
      paths.push(buf.subarray(off, off + pLen).toString("utf8"));
      off += pLen;
    }
    const data = buf.subarray(off, off + dataLen);
    off += dataLen;
    groups.push({ paths, shaHex, executable, data });
  }
  return groups;
}

function packDeltaRecords(records) {
  const parts = [];
  for (const r of records) {
    const pBuf = Buffer.from(r.rel, "utf8");
    const hdr = Buffer.allocUnsafe(40);
    hdr.writeUInt8(r.op, 0);
    hdr.writeUInt16BE(pBuf.length, 1);
    (r.shaRaw || Buffer.alloc(32)).copy(hdr, 3);
    hdr.writeUInt32BE(r.payload.length, 35);
    hdr.writeUInt8(r.executable ? 1 : 0, 39);
    parts.push(hdr, pBuf, r.payload);
  }
  return Buffer.concat(parts);
}

function unpackDeltaRecords(buf) {
  const out = [];
  let off = 0;
  while (off + 40 <= buf.length) {
    const op = buf.readUInt8(off);
    const pLen = buf.readUInt16BE(off + 1);
    const shaHex = buf.subarray(off + 3, off + 35).toString("hex");
    const dLen = buf.readUInt32BE(off + 35);
    const executable = buf.readUInt8(off + 39) === 1;
    off += 40;
    const rel = buf.subarray(off, off + pLen).toString("utf8");
    off += pLen;
    const payload = buf.subarray(off, off + dLen);
    off += dLen;
    out.push({ op, rel, shaHex, executable, payload });
  }
  return out;
}

// Zero-copy incremental envelope parser (avoids O(n^2) Buffer.concat on TCP chunks)
class EnvelopeStreamParser {
  constructor(onEnvelope) {
    this.onEnvelope = onEnvelope;
    this.chunks = [];
    this.totalLen = 0;
    this.headOffset = 0;
  }

  push(chunk) {
    if (!chunk.length) return;
    this.chunks.push(chunk);
    this.totalLen += chunk.length;
    this.drain();
  }

  peekHeader() {
    const hdr = Buffer.allocUnsafe(6);
    let copied = 0;
    let ci = 0;
    let off = this.headOffset;
    while (copied < 6) {
      const c = this.chunks[ci];
      const avail = c.length - off;
      const take = Math.min(6 - copied, avail);
      c.copy(hdr, copied, off, off + take);
      copied += take;
      ci++;
      off = 0;
    }
    return { kind: hdr.readUInt8(0), enc: hdr.readUInt8(1), len: hdr.readUInt32BE(2) };
  }

  consume(n) {
    const out = Buffer.allocUnsafe(n);
    let copied = 0;
    while (copied < n) {
      const c = this.chunks[0];
      const avail = c.length - this.headOffset;
      const take = Math.min(n - copied, avail);
      c.copy(out, copied, this.headOffset, this.headOffset + take);
      copied += take;
      this.headOffset += take;
      this.totalLen -= take;
      if (this.headOffset >= c.length) {
        this.chunks.shift();
        this.headOffset = 0;
      }
    }
    return out;
  }

  drain() {
    while (this.totalLen >= 6) {
      const { kind, enc, len } = this.peekHeader();
      if (this.totalLen < 6 + len) break;
      this.consume(6);
      const payload = len > 0 ? this.consume(len) : Buffer.alloc(0);
      this.onEnvelope({ kind, enc, payload });
    }
  }
}

// ---------------------------------------------------------------------------
// Local Disk Writers: Cold Direct-Write vs Post-Open Atomic Write
// ---------------------------------------------------------------------------

async function writeDedupGroupCold(rootDir, group, ancestor) {
  const [firstRel, ...dups] = group.paths;
  const firstAbs = path.join(rootDir, firstRel);
  await fsp.writeFile(firstAbs, group.data, group.executable ? { mode: 0o755 } : undefined);
  ancestor.set(firstRel, {
    sha256: group.shaHex,
    size: group.data.length,
    mtimeMs: 0,
    ino: 0,
    executable: group.executable,
  });
  for (const dupRel of dups) {
    const dupAbs = path.join(rootDir, dupRel);
    await fsp.copyFile(firstAbs, dupAbs, fs.constants.COPYFILE_FICLONE);
    if (group.executable && process.platform !== "win32") {
      await fsp.chmod(dupAbs, 0o755);
    }
    ancestor.set(dupRel, {
      sha256: group.shaHex,
      size: group.data.length,
      mtimeMs: 0,
      ino: 0,
      executable: group.executable,
    });
  }
}

async function atomicWriteFile(stageDir, targetAbs, buf, executable) {
  await fsp.mkdir(path.dirname(targetAbs), { recursive: true });
  const tmpPath = path.join(stageDir, `s-${process.pid}-${crypto.randomBytes(6).toString("hex")}`);
  await fsp.writeFile(tmpPath, buf, executable ? { mode: 0o755 } : undefined);
  try {
    await fsp.rename(tmpPath, targetAbs);
  } catch (err) {
    if (err && err.code === "EXDEV") {
      const sameTmp = `${targetAbs}.proto-tmp-${crypto.randomBytes(4).toString("hex")}`;
      await fsp.copyFile(tmpPath, sameTmp);
      await fsp.unlink(tmpPath).catch(() => {});
      if (executable && process.platform !== "win32") await fsp.chmod(sameTmp, 0o755);
      await fsp.rename(sameTmp, targetAbs);
    } else {
      await fsp.unlink(tmpPath).catch(() => {});
      throw err;
    }
  }
  const st = await fsp.lstat(targetAbs);
  return { size: st.size, mtimeMs: st.mtimeMs, ino: st.ino };
}

async function writeDedupGroupAtomic(stageDir, rootDir, group, ancestor) {
  for (const rel of group.paths) {
    const targetAbs = path.join(rootDir, rel);
    const st = await atomicWriteFile(stageDir, targetAbs, group.data, group.executable);
    ancestor.set(rel, {
      sha256: group.shaHex,
      size: group.data.length,
      mtimeMs: st.mtimeMs,
      ino: st.ino,
      executable: group.executable,
    });
  }
}

async function cloneDirectoryCoW(srcRoot, dstRoot, relPaths) {
  await fsp.mkdir(dstRoot, { recursive: true });
  const leaves = getLeafDirs(relPaths);
  await runConc(leaves, 64, (d) => fsp.mkdir(path.join(dstRoot, d), { recursive: true }));
  await runConc(relPaths, 64, (rel) =>
    fsp.copyFile(path.join(srcRoot, rel), path.join(dstRoot, rel), fs.constants.COPYFILE_FICLONE)
  );
}

// ---------------------------------------------------------------------------
// Standby Pre-Cloned CoW Worktree Pool (Zero-Latency Worktree Seeding)
// ---------------------------------------------------------------------------

class StandbyWorktreePool {
  constructor(baseMirrorDir, getRelPaths, poolDir) {
    this.baseMirrorDir = baseMirrorDir;
    this.getRelPaths = getRelPaths;
    this.poolDir = poolDir;
    this.readyPath = null;
    this.buildingPromise = null;
    this.closed = false;
  }

  async ensureWarm() {
    if (this.readyPath || this.closed) return;
    if (this.buildingPromise) return this.buildingPromise;
    this.buildingPromise = (async () => {
      await fsp.mkdir(this.poolDir, { recursive: true });
      const slot = path.join(this.poolDir, `standby-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`);
      await cloneDirectoryCoW(this.baseMirrorDir, slot, this.getRelPaths());
      if (this.closed) {
        await fsp.rm(slot, { recursive: true, force: true }).catch(() => {});
      } else {
        this.readyPath = slot;
      }
      this.buildingPromise = null;
    })();
    return this.buildingPromise;
  }

  claim() {
    const claimed = this.readyPath;
    this.readyPath = null;
    if (claimed && !this.closed) {
      // Replenish asynchronously in the background after handoff
      setImmediate(() => this.ensureWarm().catch(() => {}));
    }
    return claimed;
  }

  async close() {
    this.closed = true;
    if (this.buildingPromise) await this.buildingPromise.catch(() => {});
    if (this.readyPath) await fsp.rm(this.readyPath, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(this.poolDir, { recursive: true, force: true }).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// Remote Environment Fast Server (Warm Sharded Zstd Packs + Dirty Overlay)
// ---------------------------------------------------------------------------

async function startFastServer({ rootDir, host = "127.0.0.1", port = 0, rttMs = 0, mbps = 0, quiet = false, enableWatch = true }) {
  const absRoot = path.resolve(rootDir);
  const stageDir = path.join(os.tmpdir(), `.proto-fast-srv-stage-${path.basename(absRoot)}-${process.pid}-${Date.now()}`);
  await fsp.mkdir(stageDir, { recursive: true });

  const log = (...args) => {
    if (!quiet) console.log(`[fast-server ${new Date().toISOString().slice(11, 23)}]`, ...args);
  };

  // 1. Scan workspace once & build warm sharded Zstd pack cache
  const tScan0 = performance.now();
  const state = new Map(); // normPath -> { abs, rel, size, mtimeMs, ino, executable, shaRaw, shaHex, wave }
  let skippedOver10MB = 0;

  async function scanWorkspace() {
    const collected = [];
    async function walk(dir, prefix) {
      let entries;
      try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
      const subdirs = [];
      for (const ent of entries) {
        const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
        const norm = normalizeRelPath(rel);
        if (isIgnoredRelPath(norm)) continue;
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) {
          subdirs.push([full, norm]);
        } else if (ent.isFile()) {
          let st;
          try { st = await fsp.lstat(full); } catch { continue; }
          if (!st.isFile()) continue;
          if (st.size > MAX_BULK_FILE_BYTES) {
            skippedOver10MB++;
            continue;
          }
          collected.push({ abs: full, rel: norm, size: st.size, mtimeMs: st.mtimeMs, ino: st.ino, executable: isExecutableMode(st.mode) });
        }
      }
      for (let i = 0; i < subdirs.length; i += 16) {
        await Promise.all(subdirs.slice(i, i + 16).map(([d, p]) => walk(d, p)));
      }
    }
    await walk(absRoot, "");
    await runConc(collected, 64, async (item) => {
      try {
        const buf = await fsp.readFile(item.abs);
        const shaRaw = sha256Raw(buf);
        state.set(item.rel, {
          ...item,
          shaRaw,
          shaHex: shaRaw.toString("hex"),
          wave: classifyWave(item.rel, item.size),
        });
      } catch {}
    });
  }

  await scanWorkspace();
  const scanMs = performance.now() - tScan0;

  // Build immutable warm sharded pack cache
  let packRevision = 1;
  const dirtyOverlay = new Map(); // normPath -> { deleted: boolean }
  let packCache = null;

  async function buildPackCache() {
    const t0 = performance.now();
    const byWave = [[], [], [], []];
    for (const entry of state.values()) byWave[entry.wave].push(entry);
    for (const arr of byWave) {
      arr.sort((a, b) => {
        const ea = path.extname(a.rel).toLowerCase();
        const eb = path.extname(b.rel).toLowerCase();
        return ea.localeCompare(eb) || a.rel.localeCompare(b.rel);
      });
    }

    const loadItems = async (entries) => {
      const out = [];
      await runConc(entries, 64, async (e) => {
        try {
          out.push({ ...e, buf: await fsp.readFile(e.abs) });
        } catch {}
      });
      return out;
    };

    const [w0Items, w1Items, w2Items, w3Items] = await Promise.all([
      loadItems(byWave[0]),
      loadItems(byWave[1]),
      loadItems(byWave[2]),
      loadItems(byWave[3]),
    ]);

    // Split Wave 1 (100% prod source) into 4 contiguous shards for 4-stream parallel transfer + 4-core decompress!
    const w1TotalRaw = w1Items.reduce((a, x) => a + x.size, 0);
    const shardTarget = Math.max(1, w1TotalRaw / WAVE1_SHARDS);
    const w1ShardsItems = Array.from({ length: WAVE1_SHARDS }, () => []);
    let curShard = 0;
    let curBytes = 0;
    for (const item of w1Items) {
      if (curShard < WAVE1_SHARDS - 1 && curBytes >= shardTarget) {
        curShard++;
        curBytes = 0;
      }
      w1ShardsItems[curShard].push(item);
      curBytes += item.size;
    }

    let totalDedupFiles = 0;
    let totalDedupSavedBytes = 0;

    async function compressWaveItems(items, kind, level, useLdm) {
      if (!items.length) return [];
      const compItems = items.filter((f) => !PRECOMPRESSED_EXTS.has(path.extname(f.rel).toLowerCase()));
      const rawItems = items.filter((f) => PRECOMPRESSED_EXTS.has(path.extname(f.rel).toLowerCase()));
      const envs = [];
      if (compItems.length) {
        const { packed, dedupSavedBytes, dedupFileCount } = packDedupRecords(compItems);
        totalDedupFiles += dedupFileCount;
        totalDedupSavedBytes += dedupSavedBytes;
        const params = {
          [zlib.constants.ZSTD_c_compressionLevel]: level,
          [zlib.constants.ZSTD_c_checksumFlag]: 1,
        };
        if (useLdm) {
          params[zlib.constants.ZSTD_c_enableLongDistanceMatching] = 1;
          params[zlib.constants.ZSTD_c_windowLog] = 26;
        }
        const comp = await zstdCompress(packed, { params });
        envs.push(makeEnvelope(kind, 1, comp));
      }
      if (rawItems.length) {
        const { packed, dedupSavedBytes, dedupFileCount } = packDedupRecords(rawItems);
        totalDedupFiles += dedupFileCount;
        totalDedupSavedBytes += dedupSavedBytes;
        envs.push(makeEnvelope(kind, 0, packed));
      }
      return envs;
    }

    const [w0Envs, w1ShardEnvs, w2Envs, w3Envs] = await Promise.all([
      compressWaveItems(w0Items, FRAME.WAVE0, 3, false),
      Promise.all(w1ShardsItems.map((s) => compressWaveItems(s, FRAME.WAVE1, 6, true))),
      compressWaveItems(w2Items, FRAME.WAVE2, 6, true),
      compressWaveItems(w3Items, FRAME.WAVE3, 3, false),
    ]);

    const allRels = [...state.keys()];
    const wave01Rels = [...byWave[0], ...byWave[1]].map((e) => e.rel);
    const metaObj = {
      revision: packRevision,
      rootName: path.basename(absRoot),
      totalFiles: state.size,
      skippedOver10MB,
      waveCounts: byWave.map((w) => w.length),
      prodLeafDirs: getLeafDirs(wave01Rels),
      allLeafDirs: getLeafDirs(allRels),
      shards: WAVE1_SHARDS,
    };
    const metaComp = await zstdCompress(Buffer.from(JSON.stringify(metaObj)), {
      params: { [zlib.constants.ZSTD_c_compressionLevel]: 3, [zlib.constants.ZSTD_c_checksumFlag]: 1 },
    });
    const metaEnv = makeEnvelope(FRAME.META, 1, metaComp);
    const buildMs = performance.now() - t0;

    const sumLen = (arr) => arr.reduce((a, b) => a + b.length, 0);
    const w0Wire = sumLen(w0Envs);
    const w1Wire = w1ShardEnvs.reduce((a, s) => a + sumLen(s), 0);
    const w2Wire = sumLen(w2Envs);
    const w3Wire = sumLen(w3Envs);

    dirtyOverlay.clear();
    packCache = {
      revision: packRevision,
      buildMs,
      metaEnv,
      w0Envs,
      w1ShardEnvs,
      w2Envs,
      w3Envs,
      stats: {
        metaWire: metaEnv.length,
        w0Wire,
        w1Wire,
        w2Wire,
        w3Wire,
        totalWire: metaEnv.length + w0Wire + w1Wire + w2Wire + w3Wire,
        dedupFiles: totalDedupFiles,
        dedupSavedBytes: totalDedupSavedBytes,
        waveCounts: metaObj.waveCounts,
      },
    };
    log(
      `Pack cache rev=${packRevision} built in ${buildMs.toFixed(0)}ms ` +
      `(W0=${fmtBytes(w0Wire)}, W1=${fmtBytes(w1Wire)} [4 shards], W2=${fmtBytes(w2Wire)}, W3=${fmtBytes(w3Wire)}, dedup=${totalDedupFiles} files)`
    );
  }

  await buildPackCache();

  // SSE clients & remote watcher
  const sseClients = new Set();
  function broadcastEvent(eventName, payload) {
    const msg = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of sseClients) {
      try { res.write(msg); } catch { sseClients.delete(res); }
    }
  }

  let watcher = null;
  const pendingWatch = new Set();
  let watchTimer = null;

  async function processRemoteDirty() {
    const batch = [...pendingWatch];
    pendingWatch.clear();
    for (const norm of batch) {
      const resolved = resolveInside(absRoot, norm);
      if (!resolved) continue;
      const prev = state.get(norm);
      try {
        const st = await fsp.lstat(resolved.abs);
        if (!st.isFile() || st.size > MAX_BULK_FILE_BYTES) continue;
        const buf = await fsp.readFile(resolved.abs);
        const shaRaw = sha256Raw(buf);
        const shaHex = shaRaw.toString("hex");
        const exec = isExecutableMode(st.mode);
        if (prev && prev.shaHex === shaHex && prev.executable === exec) continue;
        state.set(norm, {
          abs: resolved.abs, rel: norm, size: buf.length, mtimeMs: st.mtimeMs, ino: st.ino,
          executable: exec, shaRaw, shaHex, wave: classifyWave(norm, buf.length),
        });
        dirtyOverlay.set(norm, { deleted: false });
        packRevision++;
        const ev = {
          path: norm, sha256: shaHex, size: buf.length, executable: exec,
          serverSentAt: Date.now(),
          contentBase64: buf.length <= 128 * 1024 ? buf.toString("base64") : undefined,
        };
        if (rttMs > 0) setTimeout(() => broadcastEvent("change", ev), Math.floor(rttMs / 2));
        else broadcastEvent("change", ev);
      } catch (err) {
        if (err && err.code === "ENOENT" && prev) {
          state.delete(norm);
          dirtyOverlay.set(norm, { deleted: true });
          packRevision++;
          const ev = { path: norm, serverSentAt: Date.now() };
          if (rttMs > 0) setTimeout(() => broadcastEvent("delete", ev), Math.floor(rttMs / 2));
          else broadcastEvent("delete", ev);
        }
      }
    }
  }

  if (enableWatch) {
    try {
      watcher = fs.watch(absRoot, { recursive: true }, (_ev, filename) => {
        if (!filename) return;
        const norm = normalizeRelPath(String(filename));
        if (isIgnoredRelPath(norm)) return;
        pendingWatch.add(norm);
        if (!watchTimer) {
          watchTimer = setTimeout(() => {
            watchTimer = null;
            processRemoteDirty().catch(() => {});
          }, 25);
        }
      });
      watcher.on("error", () => {});
    } catch {}
  }

  async function buildOverlayEnvelopes() {
    if (dirtyOverlay.size === 0) return [];
    const modifiedItems = [];
    const deletedPaths = [];
    for (const [rel, info] of dirtyOverlay.entries()) {
      if (info.deleted) {
        deletedPaths.push(rel);
      } else {
        const entry = state.get(rel);
        if (!entry) continue;
        try {
          modifiedItems.push({ ...entry, buf: await fsp.readFile(entry.abs) });
        } catch {}
      }
    }
    const envs = [];
    if (modifiedItems.length) {
      const { packed } = packDedupRecords(modifiedItems);
      const comp = await zstdCompress(packed, {
        params: { [zlib.constants.ZSTD_c_compressionLevel]: 1, [zlib.constants.ZSTD_c_checksumFlag]: 1 },
      });
      envs.push(makeEnvelope(FRAME.OVERLAY, 1, comp));
    }
    if (deletedPaths.length) {
      envs.push(makeEnvelope(FRAME.OVERLAY_DELETES, 0, Buffer.from(JSON.stringify(deletedPaths))));
    }
    return envs;
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
      const reqRtt = url.searchParams.has("rtt") ? Number(url.searchParams.get("rtt")) : rttMs;
      const reqMbps = url.searchParams.has("mbps") ? Number(url.searchParams.get("mbps")) : mbps;

      if (reqRtt > 0 && url.pathname !== "/events") {
        await sleep(reqRtt);
      }

      if (req.method === "GET" && url.pathname === "/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            protocol: "winograd-mirror-fast/1",
            compression: "zstd",
            fileCount: state.size,
            skippedOver10MB,
            scanMs: Math.round(scanMs),
            packRevision,
            packStats: packCache.stats,
            rssMB: rssMB(),
          })
        );
        return;
      }

      // Parallel Shard / Meta endpoints for 4-stream Wave 0 + Wave 1 fast cold open
      if (req.method === "GET" && url.pathname === "/sync/meta") {
        res.writeHead(200, { "Content-Type": "application/octet-stream" });
        const out = createThrottleStream(reqMbps);
        out.pipe(res);
        out.write(packCache.metaEnv);
        for (const e of packCache.w0Envs) out.write(e);
        out.write(makeEnvelope(FRAME.WAVE0_DONE, 0, Buffer.alloc(0)));
        out.end();
        return;
      }

      if (req.method === "GET" && url.pathname === "/sync/shard") {
        const shardId = Number(url.searchParams.get("id") || 0);
        const envs = packCache.w1ShardEnvs[shardId] || [];
        res.writeHead(200, { "Content-Type": "application/octet-stream" });
        // 4 parallel shards share one physical link, so cap each shard to linkMbps / WAVE1_SHARDS
        const out = createThrottleStream(reqMbps > 0 ? reqMbps / WAVE1_SHARDS : 0);
        out.pipe(res);
        for (const e of envs) out.write(e);
        if (shardId === WAVE1_SHARDS - 1) {
          for (const e of await buildOverlayEnvelopes()) out.write(e);
        }
        out.write(makeEnvelope(FRAME.DONE, 0, Buffer.alloc(0)));
        out.end();
        return;
      }

      // Background tail stream (Wave 2 tests/lockfiles + Wave 3 heavy binaries)
      if (req.method === "GET" && url.pathname === "/sync/tail") {
        const fromWave = Number(url.searchParams.get("fromWave") || 2);
        res.writeHead(200, { "Content-Type": "application/octet-stream" });
        const out = createThrottleStream(reqMbps);
        out.pipe(res);
        if (fromWave <= 2) {
          for (const e of packCache.w2Envs) out.write(e);
          out.write(makeEnvelope(FRAME.WAVE2_DONE, 0, Buffer.alloc(0)));
        }
        if (fromWave <= 3) {
          for (const e of packCache.w3Envs) out.write(e);
        }
        for (const e of await buildOverlayEnvelopes()) out.write(e);
        out.write(makeEnvelope(FRAME.DONE, 0, Buffer.alloc(0)));
        out.end();
        return;
      }

      // Single-stream cold endpoint (all waves in strict priority order on 1 connection)
      if (req.method === "POST" && url.pathname === "/sync/cold-stream") {
        const maxWave = Number(url.searchParams.get("maxWave") || 3);
        res.writeHead(200, { "Content-Type": "application/octet-stream" });
        const out = createThrottleStream(reqMbps);
        out.pipe(res);
        out.write(packCache.metaEnv);
        for (const e of packCache.w0Envs) out.write(e);
        out.write(makeEnvelope(FRAME.WAVE0_DONE, 0, Buffer.alloc(0)));
        if (maxWave >= 1) {
          for (const shard of packCache.w1ShardEnvs) {
            for (const e of shard) out.write(e);
          }
          out.write(makeEnvelope(FRAME.WAVE1_DONE, 0, Buffer.alloc(0)));
        }
        if (maxWave >= 2) {
          for (const e of packCache.w2Envs) out.write(e);
          out.write(makeEnvelope(FRAME.WAVE2_DONE, 0, Buffer.alloc(0)));
        }
        if (maxWave >= 3) {
          for (const e of packCache.w3Envs) out.write(e);
        }
        for (const e of await buildOverlayEnvelopes()) out.write(e);
        out.write(makeEnvelope(FRAME.DONE, 0, Buffer.alloc(0)));
        out.end();
        return;
      }

      // Worktree / Branch Delta endpoint: computes per-file Zstd prefix-dictionary deltas!
      // Supports:
      //   - { baseCommit, targetCommit } using a single `git cat-file --batch` (zero per-file spawns!)
      //   - { baseDir, changedPaths } reading real sibling worktree files from disk
      //   - { baseHashes: { relPath: shaHex } } generic 3-way manifest diff against live workspace
      if (req.method === "POST" && url.pathname === "/sync/worktree-delta") {
        const body = JSON.parse((await readBody(req)).toString("utf8") || "{}");
        const deltaRecords = [];

        if (body.baseCommit && body.targetCommit) {
          const limit = body.limit ? Number(body.limit) : Infinity;
          const diffOut = execFileSync(
            "git",
            ["diff", "--name-status", body.baseCommit, body.targetCommit],
            { cwd: absRoot, encoding: "utf8" }
          ).trim();
          const lines = diffOut ? diffOut.split("\n") : [];
          const ops = [];
          for (const line of lines) {
            if (ops.length >= limit) break;
            const [status, relRaw] = line.split("\t");
            const rel = normalizeRelPath(relRaw || "");
            if (!rel || isIgnoredRelPath(rel)) continue;
            if (status === "D" || status === "M" || status === "A") {
              ops.push({ status, rel });
            }
          }
          // Fetch ALL needed old+new git blobs in ONE single `git cat-file --batch` call!
          const specs = [];
          for (const o of ops) {
            if (o.status === "M") {
              specs.push(`${body.baseCommit}:${o.rel}`);
              specs.push(`${body.targetCommit}:${o.rel}`);
            } else if (o.status === "A") {
              specs.push(`${body.targetCommit}:${o.rel}`);
            }
          }
          const blobMap = new Map();
          if (specs.length > 0) {
            const rawBatch = execFileSync("git", ["cat-file", "--batch"], {
              cwd: absRoot,
              input: `${specs.join("\n")}\n`,
              maxBuffer: 128 * 1024 * 1024,
            });
            let off = 0;
            for (const spec of specs) {
              const nl = rawBatch.indexOf(0x0a, off);
              if (nl === -1) break;
              const header = rawBatch.subarray(off, nl).toString("utf8");
              off = nl + 1;
              if (header.endsWith(" missing")) continue;
              const size = Number(header.split(" ")[2]);
              blobMap.set(spec, rawBatch.subarray(off, off + size));
              off += size + 1; // trailing LF
            }
          }

          await runConc(ops, 8, async (o) => {
            if (o.status === "D") {
              deltaRecords.push({ op: DELTA_OP.DELETE, rel: o.rel, shaRaw: Buffer.alloc(32), executable: false, payload: Buffer.alloc(0) });
            } else if (o.status === "M") {
              const oldBuf = blobMap.get(`${body.baseCommit}:${o.rel}`);
              const newBuf = blobMap.get(`${body.targetCommit}:${o.rel}`);
              if (!oldBuf || !newBuf || newBuf.length > MAX_BULK_FILE_BYTES) return;
              const payload = await zstdCompress(newBuf, {
                dictionary: oldBuf,
                params: { [zlib.constants.ZSTD_c_compressionLevel]: 3, [zlib.constants.ZSTD_c_checksumFlag]: 1 },
              });
              deltaRecords.push({ op: DELTA_OP.DICT_DELTA_ZSTD, rel: o.rel, shaRaw: sha256Raw(newBuf), executable: false, payload });
            } else if (o.status === "A") {
              const newBuf = blobMap.get(`${body.targetCommit}:${o.rel}`);
              if (!newBuf || newBuf.length > MAX_BULK_FILE_BYTES) return;
              const payload = await zstdCompress(newBuf, {
                params: { [zlib.constants.ZSTD_c_compressionLevel]: 3, [zlib.constants.ZSTD_c_checksumFlag]: 1 },
              });
              deltaRecords.push({ op: DELTA_OP.FULL_ZSTD, rel: o.rel, shaRaw: sha256Raw(newBuf), executable: false, payload });
            }
          });
        } else {
          // Generic manifest hash diff against live server state
          const baseHashes = body.baseHashes || {};
          for (const [rel, entry] of state.entries()) {
            const baseSha = baseHashes[rel];
            if (baseSha === entry.shaHex) continue;
            const newBuf = await fsp.readFile(entry.abs);
            const payload = await zstdCompress(newBuf, {
              params: { [zlib.constants.ZSTD_c_compressionLevel]: 3, [zlib.constants.ZSTD_c_checksumFlag]: 1 },
            });
            deltaRecords.push({
              op: DELTA_OP.FULL_ZSTD,
              rel,
              shaRaw: entry.shaRaw,
              executable: entry.executable,
              payload,
            });
          }
          for (const rel of Object.keys(baseHashes)) {
            if (!state.has(rel)) {
              deltaRecords.push({ op: DELTA_OP.DELETE, rel, shaRaw: Buffer.alloc(32), executable: false, payload: Buffer.alloc(0) });
            }
          }
        }

        const packed = packDeltaRecords(deltaRecords);
        res.writeHead(200, {
          "Content-Type": "application/octet-stream",
          "X-Delta-Count": String(deltaRecords.length),
        });
        const out = createThrottleStream(reqMbps);
        out.pipe(res);
        out.end(packed);
        return;
      }

      // Single-file On-Demand GET / CAS PUT / CAS DELETE
      if (req.method === "GET" && url.pathname === "/file") {
        const resolved = resolveInside(absRoot, url.searchParams.get("path") || "");
        if (!resolved) { res.writeHead(400); res.end("Invalid path"); return; }
        try {
          const st = await fsp.lstat(resolved.abs);
          if (!st.isFile()) { res.writeHead(404); res.end("Not a file"); return; }
          const buf = await fsp.readFile(resolved.abs);
          const shaHex = sha256Hex(buf);
          const exec = isExecutableMode(st.mode);
          const wantZstd = (req.headers["accept-encoding"] || "").includes("zstd") && buf.length > 512 && !PRECOMPRESSED_EXTS.has(path.extname(resolved.norm).toLowerCase());
          const wire = wantZstd
            ? await zstdCompress(buf, { params: { [zlib.constants.ZSTD_c_compressionLevel]: 3 } })
            : buf;
          res.writeHead(200, {
            "Content-Type": "application/octet-stream",
            ...(wantZstd ? { "Content-Encoding": "zstd" } : {}),
            "X-File-Sha256": shaHex,
            "X-File-Exec": exec ? "1" : "0",
          });
          res.end(wire);
        } catch {
          res.writeHead(404); res.end("Not found");
        }
        return;
      }

      if (req.method === "PUT" && url.pathname === "/file") {
        const resolved = resolveInside(absRoot, url.searchParams.get("path") || "");
        if (!resolved) { res.writeHead(400); res.end("Invalid path"); return; }
        const ifMatch = req.headers["if-match"] ? String(req.headers["if-match"]) : null;
        const exec = req.headers["x-file-exec"] === "1";
        let body = await readBody(req);
        if (req.headers["content-encoding"] === "zstd") body = await zstdDecompress(body);
        const newShaRaw = sha256Raw(body);
        const newSha = newShaRaw.toString("hex");

        let currentSha = "NONE";
        try {
          currentSha = sha256Hex(await fsp.readFile(resolved.abs));
        } catch (err) {
          if (!err || err.code !== "ENOENT") throw err;
        }
        if (ifMatch && ifMatch !== currentSha && currentSha !== newSha) {
          res.writeHead(409, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ conflict: true, path: resolved.norm, expectedSha: ifMatch, remoteSha: currentSha }));
          return;
        }
        const st = await atomicWriteFile(stageDir, resolved.abs, body, exec);
        state.set(resolved.norm, {
          abs: resolved.abs, rel: resolved.norm, size: body.length, mtimeMs: st.mtimeMs, ino: st.ino,
          executable: exec, shaRaw: newShaRaw, shaHex: newSha, wave: classifyWave(resolved.norm, body.length),
        });
        dirtyOverlay.set(resolved.norm, { deleted: false });
        packRevision++;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, sha256: newSha, size: body.length }));
        return;
      }

      if (req.method === "DELETE" && url.pathname === "/file") {
        const resolved = resolveInside(absRoot, url.searchParams.get("path") || "");
        if (!resolved) { res.writeHead(400); res.end("Invalid path"); return; }
        const ifMatch = req.headers["if-match"] ? String(req.headers["if-match"]) : null;
        let currentSha = "NONE";
        try { currentSha = sha256Hex(await fsp.readFile(resolved.abs)); } catch {}
        if (ifMatch && currentSha !== "NONE" && ifMatch !== currentSha) {
          res.writeHead(409, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ conflict: true, path: resolved.norm, expectedSha: ifMatch, remoteSha: currentSha }));
          return;
        }
        await fsp.unlink(resolved.abs).catch(() => {});
        state.delete(resolved.norm);
        dirtyOverlay.set(resolved.norm, { deleted: true });
        packRevision++;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      if (req.method === "GET" && url.pathname === "/events") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        res.write(`event: hello\ndata: ${JSON.stringify({ revision: packRevision, fileCount: state.size })}\n\n`);
        sseClients.add(res);
        req.on("close", () => sseClients.delete(res));
        return;
      }

      res.writeHead(404);
      res.end("Not found");
    } catch (err) {
      if (!res.headersSent) res.writeHead(500);
      res.end(String(err));
    }
  });

  // Match Winograd server.ts keepAliveTimeout (95s for cloudflared / Tailscale Serve)
  server.keepAliveTimeout = 95_000;

  await new Promise((r) => server.listen(port, host, r));
  const actualPort = server.address().port;
  log(`Listening on http://${host}:${actualPort} (files=${state.size}, rtt=${rttMs}ms, mbps=${mbps || "unlim"})`);

  return {
    port: actualPort,
    state,
    packCache,
    close: async () => {
      watcher?.close();
      if (watchTimer) clearTimeout(watchTimer);
      for (const r of sseClients) r.end();
      await new Promise((r) => server.close(r));
      await fsp.rm(stageDir, { recursive: true, force: true }).catch(() => {});
    },
  };
}

// ---------------------------------------------------------------------------
// Warm Keep-Alive Client Transport Helpers
// ---------------------------------------------------------------------------

function createKeepAliveAgent() {
  return new http.Agent({ keepAlive: true, maxSockets: 8, keepAliveMsecs: 30_000 });
}

function httpFetch(baseUrl, pathname, { method = "GET", headers = {}, body = null, agent } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(pathname, baseUrl);
    const req = http.request(
      { hostname: u.hostname, port: u.port, path: u.pathname + u.search, method, headers, agent },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
        res.on("error", reject);
      }
    );
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

function httpStreamEnvelopes(baseUrl, pathname, { method = "GET", headers = {}, body = null, agent, onEnvelope } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(pathname, baseUrl);
    let wireBytes = 0;
    const req = http.request(
      { hostname: u.hostname, port: u.port, path: u.pathname + u.search, method, headers, agent },
      (res) => {
        if (res.statusCode !== 200) {
          reject(new Error(`HTTP ${res.statusCode} on ${pathname}`));
          return;
        }
        const parser = new EnvelopeStreamParser((env) => onEnvelope(env, res));
        res.on("data", (c) => {
          wireBytes += c.length;
          parser.push(c);
        });
        res.on("end", () => resolve({ wireBytes }));
        res.on("error", reject);
      }
    );
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

function subscribeSSE(baseUrl, onEvent) {
  let closed = false;
  let activeReq = null;
  const connect = () => {
    if (closed) return;
    const u = new URL("/events", baseUrl);
    const req = http.request(
      { hostname: u.hostname, port: u.port, path: u.pathname, method: "GET", headers: { Accept: "text/event-stream" } },
      (res) => {
        let buf = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          buf += chunk;
          let idx;
          while ((idx = buf.indexOf("\n\n")) !== -1) {
            const frame = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            let eventName = "message";
            const dataLines = [];
            for (const ln of frame.split("\n")) {
              if (ln.startsWith("event:")) eventName = ln.slice(6).trim();
              else if (ln.startsWith("data:")) dataLines.push(ln.slice(5).trim());
            }
            if (dataLines.length) {
              try { onEvent(eventName, JSON.parse(dataLines.join("\n"))); } catch {}
            }
          }
        });
        res.on("end", () => { if (!closed) setTimeout(connect, 500); });
      }
    );
    req.on("error", () => { if (!closed) setTimeout(connect, 500); });
    req.end();
    activeReq = req;
  };
  connect();
  return { close() { closed = true; activeReq?.destroy(); } };
}

function openExternal(tool, targetPath) {
  const spawnMac = (cmd, args, app) => {
    const child = spawn(cmd, args, { stdio: "ignore", detached: true });
    child.on("error", () => {
      if (process.platform === "darwin" && app) {
        spawn("open", ["-a", app, targetPath], { stdio: "ignore", detached: true }).unref();
      }
    });
    child.unref();
  };
  if (tool === "vscode") spawnMac("code", [targetPath], "Visual Studio Code");
  else if (tool === "cursor") spawnMac("cursor", [targetPath], "Cursor");
  else if (tool === "zed") spawnMac("zed", [targetPath], "Zed");
  else if (tool === "finder") {
    const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open";
    spawn(cmd, [targetPath], { stdio: "ignore", detached: true }).unref();
  }
}

// ---------------------------------------------------------------------------
// Fast Local Mirror Client: 4-Shard Parallel Cold Open + Background Tail + Live 3-Way Sync
// ---------------------------------------------------------------------------

async function openColdMirrorParallel({
  baseUrl,
  localDir,
  agent,
  querySuffix = "",
  openTool = null,
  waitForTail = false,
  attachLiveSync = false,
}) {
  const absLocal = path.resolve(localDir);
  const stageRoot = `${absLocal}.stage-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  const liveStageDir = `${absLocal}.live-stage-${process.pid}`;
  await fsp.rm(absLocal, { recursive: true, force: true }).catch(() => {});
  await fsp.mkdir(stageRoot, { recursive: true });

  const ancestor = new Map();
  const t0 = performance.now();
  let meta = null;
  let dirsReadyResolve;
  const dirsReady = new Promise((r) => { dirsReadyResolve = r; });
  let tWave0Ms = 0;
  let wave01Wire = 0;
  let tailWire = 0;

  // Fire Wave 0 + Meta AND all 4 Wave 1 shards simultaneously over warm connection pool!
  const w0Promise = (async () => {
    const tasks = [];
    const { wireBytes } = await httpStreamEnvelopes(baseUrl, `/sync/meta${querySuffix}`, {
      agent,
      onEnvelope: (env) => {
        if (env.kind === FRAME.META) {
          tasks.push(
            (async () => {
              const raw = env.enc === 1 ? await zstdDecompress(env.payload) : env.payload;
              meta = JSON.parse(raw.toString("utf8"));
              await runConc(meta.prodLeafDirs, 64, (d) => fsp.mkdir(path.join(stageRoot, d), { recursive: true }));
              dirsReadyResolve();
            })()
          );
        } else if (env.kind === FRAME.WAVE0) {
          tasks.push(
            (async () => {
              const raw = env.enc === 1 ? await zstdDecompress(env.payload) : env.payload;
              const groups = unpackDedupRecords(raw);
              await dirsReady;
              await runConc(groups, 64, (g) => writeDedupGroupCold(stageRoot, g, ancestor));
            })()
          );
        }
      },
    });
    await Promise.all(tasks);
    wave01Wire += wireBytes;
    tWave0Ms = performance.now() - t0;
  })();

  const shardPromises = Array.from({ length: WAVE1_SHARDS }, async (_, id) => {
    const sep = querySuffix ? "&" : "?";
    const tasks = [];
    const { wireBytes } = await httpStreamEnvelopes(baseUrl, `/sync/shard${querySuffix}${sep}id=${id}`, {
      agent,
      onEnvelope: (env) => {
        if (env.kind === FRAME.WAVE1 || env.kind === FRAME.OVERLAY) {
          tasks.push(
            (async () => {
              const raw = env.enc === 1 ? await zstdDecompress(env.payload) : env.payload;
              const groups = unpackDedupRecords(raw);
              await dirsReady;
              await runConc(groups, 32, (g) => writeDedupGroupCold(stageRoot, g, ancestor));
            })()
          );
        } else if (env.kind === FRAME.OVERLAY_DELETES) {
          tasks.push(
            (async () => {
              const dels = JSON.parse(env.payload.toString("utf8"));
              await dirsReady;
              await Promise.all(dels.map((r) => fsp.unlink(path.join(stageRoot, r)).catch(() => {})));
            })()
          );
        }
      },
    });
    await Promise.all(tasks);
    wave01Wire += wireBytes;
  });

  await Promise.all([w0Promise, ...shardPromises]);
  // ONE atomic root rename exposes the 100% production-source workspace cleanly!
  await fsp.rename(stageRoot, absLocal);
  const tProdReadyMs = performance.now() - t0;

  if (openTool) openExternal(openTool, absLocal);

  // Stream Wave 2 (tests/lockfiles) + Wave 3 (heavy binaries) cleanly in the background using atomic writes
  let tWave2Ms = 0;
  let tAllDoneMs = 0;
  await fsp.mkdir(liveStageDir, { recursive: true });

  const tailPromise = waitForTail || attachLiveSync || openTool
    ? (async () => {
        if (meta?.allLeafDirs) {
          await runConc(meta.allLeafDirs, 64, (d) => fsp.mkdir(path.join(absLocal, d), { recursive: true }));
        }
        const w2Tasks = [];
        const allTasks = [];
        const { wireBytes } = await httpStreamEnvelopes(baseUrl, `/sync/tail${querySuffix}`, {
          agent,
          onEnvelope: (env) => {
            if (env.kind === FRAME.WAVE2 || env.kind === FRAME.WAVE3 || env.kind === FRAME.OVERLAY) {
              const p = (async () => {
                const raw = env.enc === 1 ? await zstdDecompress(env.payload) : env.payload;
                const groups = unpackDedupRecords(raw);
                await runConc(groups, 32, (g) => writeDedupGroupAtomic(liveStageDir, absLocal, g, ancestor));
              })();
              if (env.kind === FRAME.WAVE2) w2Tasks.push(p);
              allTasks.push(p);
            } else if (env.kind === FRAME.WAVE2_DONE) {
              Promise.all(w2Tasks).then(() => { tWave2Ms = performance.now() - t0; });
            }
          },
        });
        await Promise.all(allTasks);
        tailWire = wireBytes;
        tAllDoneMs = performance.now() - t0;
      })()
    : Promise.resolve();

  if (waitForTail) await tailPromise;

  // Optional live 3-way Ancestor bidirectional sync
  let liveHandle = null;
  if (attachLiveSync) {
    liveHandle = attachBidirectionalSync({ baseUrl, absLocal, stageDir: liveStageDir, ancestor, agent });
  }

  return {
    absLocal,
    ancestor,
    meta,
    timing: {
      wave0Ms: Math.round(tWave0Ms),
      prodSourceReadyMs: Math.round(tProdReadyMs),
      get wave2Ms() { return Math.round(tWave2Ms); },
      get allDoneMs() { return Math.round(tAllDoneMs); },
    },
    wire: {
      prodSourceWire: wave01Wire,
      get tailWire() { return tailWire; },
      get totalWire() { return wave01Wire + tailWire; },
    },
    tailPromise,
    liveHandle,
    close: async () => {
      await tailPromise.catch(() => {});
      await liveHandle?.close();
      await fsp.rm(liveStageDir, { recursive: true, force: true }).catch(() => {});
    },
  };
}

// ---------------------------------------------------------------------------
// Fast Worktree Open: Standby Pool Hit -> Speculative CoW Fallback + Dict Deltas
// ---------------------------------------------------------------------------

async function openWorktreeFast({
  baseUrl,
  baseMirrorDir,
  baseRelPaths,
  standbyPool = null,
  targetDir,
  deltaRequestBody,
  agent,
  querySuffix = "",
}) {
  const absTarget = path.resolve(targetDir);
  await fsp.rm(absTarget, { recursive: true, force: true }).catch(() => {});
  const t0 = performance.now();

  const claimedStandby = standbyPool ? standbyPool.claim() : null;
  let workDir = claimedStandby;
  let usedStandby = Boolean(claimedStandby);

  const fetchDelta = async () => {
    const res = await httpFetch(baseUrl, `/sync/worktree-delta${querySuffix}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: Buffer.from(JSON.stringify(deltaRequestBody)),
      agent,
    });
    if (res.status !== 200) throw new Error(`Delta failed: HTTP ${res.status}`);
    return { records: unpackDeltaRecords(res.body), wireBytes: res.body.length };
  };

  let delta;
  if (usedStandby) {
    // Fast path: standby is ALREADY cloned on disk -> wait 1 RTT for tiny Zstd dict delta!
    delta = await fetchDelta();
  } else {
    // Speculative-overlapped path: clone sibling mirror IN PARALLEL with the 1-RTT delta fetch!
    workDir = `${absTarget}.stage-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
    [, delta] = await Promise.all([cloneDirectoryCoW(baseMirrorDir, workDir, baseRelPaths), fetchDelta()]);
  }

  // Apply per-file Zstd prefix-dictionary deltas + new files + deletes
  const newLeafDirs = getLeafDirs(delta.records.filter((r) => r.op !== DELTA_OP.DELETE).map((r) => r.rel));
  await runConc(newLeafDirs, 64, (d) => fsp.mkdir(path.join(workDir, d), { recursive: true }));

  await runConc(delta.records, 32, async (rec) => {
    const abs = path.join(workDir, rec.rel);
    if (rec.op === DELTA_OP.DELETE) {
      await fsp.unlink(abs).catch(() => {});
    } else if (rec.op === DELTA_OP.FULL_ZSTD) {
      const nextBuf = await zstdDecompress(rec.payload);
      await fsp.writeFile(abs, nextBuf, rec.executable ? { mode: 0o755 } : undefined);
    } else if (rec.op === DELTA_OP.DICT_DELTA_ZSTD) {
      const oldBuf = await fsp.readFile(abs);
      const nextBuf = await zstdDecompress(rec.payload, { dictionary: oldBuf });
      await fsp.writeFile(abs, nextBuf, rec.executable ? { mode: 0o755 } : undefined);
    }
  });

  await fsp.rename(workDir, absTarget);
  const totalMs = performance.now() - t0;
  return {
    absTarget,
    usedStandby,
    deltaCount: delta.records.length,
    wireBytes: delta.wireBytes,
    totalMs: Math.round(totalMs),
    records: delta.records,
  };
}

// ---------------------------------------------------------------------------
// 3-Way Ancestor Bidirectional Sync Engine (Post-Open Live Sync)
// ---------------------------------------------------------------------------

function attachBidirectionalSync({ baseUrl, absLocal, stageDir, ancestor, agent }) {
  const conflicts = new Map();
  const metrics = { uploads: 0, downloads: 0, echoesAbsorbed: 0, conflictsDetected: 0 };

  const applyRemoteChange = async (ev) => {
    const resolved = resolveInside(absLocal, ev.path);
    if (!resolved) return;
    const prevO = ancestor.get(resolved.norm);
    let localSha = "NONE";
    try { localSha = sha256Hex(await fsp.readFile(resolved.abs)); } catch {}
    if (localSha === ev.sha256) {
      metrics.echoesAbsorbed++;
      return;
    }
    if (prevO && localSha !== "NONE" && localSha !== prevO.sha256) {
      metrics.conflictsDetected++;
      conflicts.set(resolved.norm, { localSha, remoteSha: ev.sha256 });
      return;
    }
    let buf;
    if (ev.contentBase64 !== undefined) {
      buf = Buffer.from(ev.contentBase64, "base64");
    } else {
      const res = await httpFetch(baseUrl, `/file?path=${encodeURIComponent(resolved.norm)}`, {
        headers: { "Accept-Encoding": "zstd" },
        agent,
      });
      if (res.status !== 200) return;
      buf = res.headers["content-encoding"] === "zstd" ? await zstdDecompress(res.body) : res.body;
    }
    const st = await atomicWriteFile(stageDir, resolved.abs, buf, Boolean(ev.executable));
    ancestor.set(resolved.norm, {
      sha256: ev.sha256, size: buf.length, mtimeMs: st.mtimeMs, ino: st.ino, executable: Boolean(ev.executable),
    });
    metrics.downloads++;
  };

  const sse = subscribeSSE(baseUrl, (eventName, data) => {
    if (eventName === "change") applyRemoteChange(data).catch(() => {});
    else if (eventName === "delete") {
      const r = resolveInside(absLocal, data.path);
      if (r) { fsp.unlink(r.abs).catch(() => {}); ancestor.delete(r.norm); }
    }
  });

  const dirty = new Set();
  let flushTimer = null;

  async function flushDirty() {
    const batch = [...dirty];
    dirty.clear();
    for (const norm of batch) {
      const resolved = resolveInside(absLocal, norm);
      if (!resolved) continue;
      const prevO = ancestor.get(norm);
      let st;
      try { st = await fsp.lstat(resolved.abs); } catch (err) {
        if (err && err.code === "ENOENT" && prevO) {
          const dRes = await httpFetch(baseUrl, `/file?path=${encodeURIComponent(norm)}`, {
            method: "DELETE", headers: { "If-Match": prevO.sha256 }, agent,
          });
          if (dRes.status === 200) ancestor.delete(norm);
          else if (dRes.status === 409) metrics.conflictsDetected++;
        }
        continue;
      }
      if (!st.isFile()) continue;
      const exec = process.platform === "win32" ? Boolean(prevO?.executable) : isExecutableMode(st.mode);
      if (prevO && prevO.ino && prevO.size === st.size && Math.abs(prevO.mtimeMs - st.mtimeMs) < 1 && prevO.ino === st.ino && prevO.executable === exec) {
        metrics.echoesAbsorbed++;
        continue;
      }
      let buf;
      try { buf = await fsp.readFile(resolved.abs); } catch { continue; }
      const sha = sha256Hex(buf);
      if (prevO && prevO.sha256 === sha && prevO.executable === exec) {
        ancestor.set(norm, { ...prevO, mtimeMs: st.mtimeMs, ino: st.ino });
        metrics.echoesAbsorbed++;
        continue;
      }
      const useZstd = buf.length > 512;
      const wireBody = useZstd ? await zstdCompress(buf, { params: { [zlib.constants.ZSTD_c_compressionLevel]: 3 } }) : buf;
      const putRes = await httpFetch(baseUrl, `/file?path=${encodeURIComponent(norm)}`, {
        method: "PUT",
        headers: {
          "If-Match": prevO ? prevO.sha256 : "NONE",
          "X-File-Exec": exec ? "1" : "0",
          ...(useZstd ? { "Content-Encoding": "zstd" } : {}),
        },
        body: wireBody,
        agent,
      });
      if (putRes.status === 200) {
        ancestor.set(norm, { sha256: sha, size: buf.length, mtimeMs: st.mtimeMs, ino: st.ino, executable: exec });
        metrics.uploads++;
      } else if (putRes.status === 409) {
        metrics.conflictsDetected++;
        const detail = JSON.parse(putRes.body.toString("utf8"));
        conflicts.set(norm, { localSha: sha, remoteSha: detail.remoteSha });
      }
    }
  }

  const watcher = fs.watch(absLocal, { recursive: true }, (_ev, filename) => {
    if (!filename) return;
    const norm = normalizeRelPath(String(filename));
    if (isIgnoredRelPath(norm)) return;
    dirty.add(norm);
    if (flushTimer) clearTimeout(flushTimer);
    flushTimer = setTimeout(() => { flushTimer = null; flushDirty().catch(() => {}); }, 25);
  });

  return {
    metrics,
    conflicts,
    flushDirty,
    close: async () => {
      watcher.close();
      sse.close();
      if (flushTimer) clearTimeout(flushTimer);
    },
  };
}

// ---------------------------------------------------------------------------
// Automated End-to-End Correctness & Performance Benchmark Suite
// ---------------------------------------------------------------------------

async function runBenchmark({ rootDir }) {
  const absRoot = path.resolve(rootDir);
  const benchBase = path.join(os.tmpdir(), `proto-fast-bench-${process.pid}-${Date.now()}`);
  await fsp.mkdir(benchBase, { recursive: true });

  console.log(`\n========================================================================`);
  console.log(`WINOGRAD MAX-SPEED LOCAL MIRROR PROTOTYPE — E2E BENCHMARK & VERIFICATION`);
  console.log(`Repo: ${absRoot} (strictly READ-ONLY)`);
  console.log(`========================================================================`);

  const srv = await startFastServer({ rootDir: absRoot, port: 0, quiet: false, enableWatch: false });
  const baseUrl = `http://127.0.0.1:${srv.port}`;
  const agent = createKeepAliveAgent();

  // Warm keep-alive socket pool (simulating Desktop's existing connected session)
  await Promise.all(Array.from({ length: 5 }, () => httpFetch(baseUrl, "/health", { agent })));

  // 1. On-Demand Single File (0ms and 80ms RTT)
  console.log(`\n--- 1. Tiered On-Demand Single File (package.json) ---`);
  for (const rtt of [0, 80]) {
    const t0 = performance.now();
    const res = await httpFetch(baseUrl, `/file?path=package.json&rtt=${rtt}`, { headers: { "Accept-Encoding": "zstd" }, agent });
    const raw = res.headers["content-encoding"] === "zstd" ? await zstdDecompress(res.body) : res.body;
    const outPath = path.join(benchBase, `single-${rtt}.json`);
    await fsp.writeFile(outPath, raw);
    const ms = performance.now() - t0;
    console.log(`  RTT=${String(rtt).padStart(2)} ms | open=${ms.toFixed(1).padStart(5)} ms | wire=${fmtBytes(res.body.length)}`);
  }

  // 2. First-Ever Cold Open (4-Shard Parallel Streaming Zstd) + Byte-for-Byte Integrity Check
  console.log(`\n--- 2. First-Ever Cold Project Open (Empty Local Cache, 4-Shard Parallel Zstd) ---`);
  let verifiedBaseMirror = null;
  const coldCases = [
    { label: "LAN (0ms RTT, unlimited)    ", rtt: 0, mbps: 0, waitTail: true },
    { label: "Relay (80ms RTT, Gigabit)   ", rtt: 80, mbps: 0, waitTail: true },
    { label: "Relay (80ms RTT, 200 Mbps)  ", rtt: 80, mbps: 200, waitTail: false },
    { label: "Relay (80ms RTT,  50 Mbps)  ", rtt: 80, mbps: 50, waitTail: false },
  ];
  for (const c of coldCases) {
    const dir = path.join(benchBase, `cold-${c.rtt}-${c.mbps}`);
    const q = `?rtt=${c.rtt}&mbps=${c.mbps}`;
    const m = await openColdMirrorParallel({ baseUrl, localDir: dir, agent, querySuffix: q, waitForTail: c.waitTail });
    if (c.rtt === 0 && c.mbps === 0) {
      // Byte-for-byte SHA-256 verification across 250 sampled files (including Wave 0, 1, 2, 3)
      const allKeys = [...srv.state.keys()];
      const step = Math.max(1, Math.floor(allKeys.length / 250));
      let verified = 0;
      for (let i = 0; i < allKeys.length; i += step) {
        const rel = allKeys[i];
        const expected = srv.state.get(rel).shaHex;
        const actual = sha256Hex(await fsp.readFile(path.join(dir, rel)));
        if (actual !== expected) throw new Error(`Integrity mismatch on ${rel}: ${actual} !== ${expected}`);
        verified++;
      }
      console.log(`  [VERIFY] Byte-for-byte SHA-256 PASS across ${verified} sampled files (all 4 waves + dedup clones)`);
      verifiedBaseMirror = { dir, relPaths: allKeys };
    }
    console.log(
      `  ${c.label} | W0=${String(m.timing.wave0Ms).padStart(4)}ms | ` +
      `ProdSource(100%)=${String(m.timing.prodSourceReadyMs).padStart(4)}ms (${fmtBytes(m.wire.prodSourceWire)})` +
      (c.waitTail ? ` | W2=${m.timing.wave2Ms}ms | All100%=${m.timing.allDoneMs}ms (${fmtBytes(m.wire.totalWire)})` : " | (tail async)") +
      ` | RSS=${rssMB()}MB`
    );
    await m.close();
    if (verifiedBaseMirror?.dir !== dir) {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  }

  // 3. Cold New Worktree Opens: Standby CoW Pool + Speculative CoW + Per-File Zstd Dict Delta
  console.log(`\n--- 3. Cold New Worktree of Seen Project (CoW Seeding + Per-File Zstd Dict Delta) ---`);
  let hasCommit = false;
  try {
    execFileSync("git", ["cat-file", "-e", "2f35fd8951^{commit}"], { cwd: absRoot, stdio: "ignore" });
    hasCommit = true;
  } catch {}

  if (hasCommit && verifiedBaseMirror) {
    // Seed a base mirror at 2f35fd8951~1 for the 203 modified files so we can verify exact byte-for-byte patching!
    const diffOut = execFileSync("git", ["diff", "--name-only", "--diff-filter=M", "2f35fd8951~1", "2f35fd8951"], { cwd: absRoot, encoding: "utf8" }).trim();
    const modRels = diffOut.split("\n").filter((r) => r && !isIgnoredRelPath(r));
    const oldExpectedNew = new Map();
    for (const rel of modRels) {
      try {
        const oldB = execFileSync("git", ["show", `2f35fd8951~1:${rel}`], { cwd: absRoot, maxBuffer: 15 * 1024 * 1024 });
        const newB = execFileSync("git", ["show", `2f35fd8951:${rel}`], { cwd: absRoot, maxBuffer: 15 * 1024 * 1024 });
        if (newB.length > MAX_BULK_FILE_BYTES) continue;
        await fsp.mkdir(path.dirname(path.join(verifiedBaseMirror.dir, rel)), { recursive: true });
        await fsp.writeFile(path.join(verifiedBaseMirror.dir, rel), oldB);
        oldExpectedNew.set(rel, sha256Hex(newB));
      } catch {}
    }

    const poolDir = path.join(benchBase, "standby-pool");
    const pool = new StandbyWorktreePool(verifiedBaseMirror.dir, () => verifiedBaseMirror.relPaths, poolDir);
    await pool.ensureWarm();

    for (const [label, limit, usePool] of [
      ["Standby CoW + 20-file Zstd dict delta  ", 20, true],
      ["Standby CoW + 203-file Zstd dict delta ", 500, true],
      ["Speculative CoW (no standby) + 20 files", 20, false],
    ]) {
      for (const rtt of [0, 80]) {
        if (usePool) await pool.ensureWarm();
        const wtDir = path.join(benchBase, `wt-${limit}-${usePool}-${rtt}`);
        const res = await openWorktreeFast({
          baseUrl,
          baseMirrorDir: verifiedBaseMirror.dir,
          baseRelPaths: verifiedBaseMirror.relPaths,
          standbyPool: usePool ? pool : null,
          targetDir: wtDir,
          deltaRequestBody: { baseCommit: "2f35fd8951~1", targetCommit: "2f35fd8951", limit },
          agent,
          querySuffix: `?rtt=${rtt}`,
        });
        // Verify byte-for-byte SHA-256 on ALL patched files!
        let checked = 0;
        for (const rec of res.records) {
          if (rec.op === DELTA_OP.DICT_DELTA_ZSTD && oldExpectedNew.has(rec.rel)) {
            const actual = sha256Hex(await fsp.readFile(path.join(wtDir, rec.rel)));
            if (actual !== oldExpectedNew.get(rec.rel)) {
              throw new Error(`Dict delta mismatch on ${rec.rel}`);
            }
            checked++;
          }
        }
        console.log(
          `  ${label} | RTT=${String(rtt).padStart(2)}ms | total=${String(res.totalMs).padStart(4)}ms | ` +
          `wire=${fmtBytes(res.wireBytes).padStart(8)} | files=${res.deltaCount} (verified=${checked})`
        );
        await fsp.rm(wtDir, { recursive: true, force: true });
      }
    }
    await pool.close();
  }

  // 4. Isolated Live Bidirectional Sync + Echo Absorption + CAS 409 Conflict Verification
  console.log(`\n--- 4. Live 3-Way Sync, Echo Absorption & CAS 409 Conflict Verification (Isolated Fixture) ---`);
  const isoRemote = path.join(benchBase, "iso-remote");
  const isoLocal = path.join(benchBase, "iso-local");
  await fsp.mkdir(isoRemote, { recursive: true });
  await fsp.writeFile(path.join(isoRemote, "app.ts"), "export const v = 1;\n");
  await fsp.writeFile(path.join(isoRemote, "conflict.ts"), "export const x = 'base';\n");

  const isoSrv = await startFastServer({ rootDir: isoRemote, port: 0, rttMs: 80, quiet: true, enableWatch: true });
  const isoUrl = `http://127.0.0.1:${isoSrv.port}`;
  const isoMirror = await openColdMirrorParallel({
    baseUrl: isoUrl, localDir: isoLocal, agent, waitForTail: true, attachLiveSync: true,
  });
  await sleep(120);

  // Local atomic save -> Remote
  const tEdit = performance.now();
  const tmpSave = path.join(isoLocal, "app.ts.proto-tmp-save");
  await fsp.writeFile(tmpSave, "export const v = 2;\n");
  await fsp.rename(tmpSave, path.join(isoLocal, "app.ts"));
  const deadline1 = Date.now() + 3000;
  while (Date.now() < deadline1) {
    if ((await fsp.readFile(path.join(isoRemote, "app.ts"), "utf8")) === "export const v = 2;\n") break;
    await sleep(10);
  }
  const localToRemoteMs = Math.round(performance.now() - tEdit);

  // Remote agent edit -> Local (verify 0 echo uploads!)
  const uploadsBeforeRemote = isoMirror.liveHandle.metrics.uploads;
  const tRem = performance.now();
  await fsp.writeFile(path.join(isoRemote, "app.ts"), "export const v = 3;\n");
  const deadline2 = Date.now() + 3000;
  while (Date.now() < deadline2) {
    if ((await fsp.readFile(path.join(isoLocal, "app.ts"), "utf8")) === "export const v = 3;\n") break;
    await sleep(10);
  }
  const remoteToLocalMs = Math.round(performance.now() - tRem);
  await sleep(250);
  const echoUploads = isoMirror.liveHandle.metrics.uploads - uploadsBeforeRemote;

  // CAS 409 conflict test: force stale ancestor, edit local -> must NOT clobber remote!
  await fsp.writeFile(path.join(isoRemote, "conflict.ts"), "export const x = 'remote-agent';\n");
  await sleep(150);
  isoMirror.ancestor.set("conflict.ts", { sha256: "0".repeat(64), size: 1, mtimeMs: 0, ino: 0, executable: false });
  await fsp.writeFile(path.join(isoLocal, "conflict.ts"), "export const x = 'local-editor';\n");
  await sleep(300);
  const remoteAfterConflict = await fsp.readFile(path.join(isoRemote, "conflict.ts"), "utf8");
  const conflictPassed =
    isoMirror.liveHandle.metrics.conflictsDetected >= 1 &&
    remoteAfterConflict === "export const x = 'remote-agent';\n";

  console.log(
    `  [VERIFY] Local->Remote (80ms RTT): ${localToRemoteMs} ms | Remote->Local: ${remoteToLocalMs} ms | ` +
    `Echo uploads: ${echoUploads} (expected 0) | CAS 409 Conflict Hold: ${conflictPassed ? "PASS" : "FAIL"}`
  );
  if (echoUploads !== 0 || !conflictPassed) {
    throw new Error(`Live sync verification failed: echoUploads=${echoUploads}, conflictPassed=${conflictPassed}`);
  }

  await isoMirror.close();
  await isoSrv.close();
  await srv.close();
  agent.destroy();
  await fsp.rm(benchBase, { recursive: true, force: true });
  console.log(`\nALL BENCHMARKS & BYTE-FOR-BYTE VERIFICATIONS PASSED.\n`);
}

// ---------------------------------------------------------------------------
// CLI Entrypoint
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const cmd = argv[0] || "help";
  const opts = {};
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const k = a.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) opts[k] = true;
      else { opts[k] = next; i++; }
    }
  }
  return { cmd, opts };
}

const { cmd, opts } = parseArgs(process.argv.slice(2));

if (cmd === "server") {
  await startFastServer({
    rootDir: opts.root || process.cwd(),
    host: opts.host || "127.0.0.1",
    port: Number(opts.port || 4320),
    rttMs: Number(opts.rtt || 0),
    mbps: Number(opts.mbps || 0),
  });
} else if (cmd === "mirror") {
  const agent = createKeepAliveAgent();
  const baseUrl = opts.url || "http://127.0.0.1:4320";
  const localDir = opts.dir || path.join(os.tmpdir(), "proto-fast-mirror");
  await httpFetch(baseUrl, "/health", { agent });
  const m = await openColdMirrorParallel({
    baseUrl,
    localDir,
    agent,
    openTool: opts.open || null,
    waitForTail: false,
    attachLiveSync: true,
  });
  console.log(
    `Local Mirror open at ${m.absLocal} — ProdSource ready in ${m.timing.prodSourceReadyMs} ms ` +
    `(W0=${m.timing.wave0Ms} ms, wire=${fmtBytes(m.wire.prodSourceWire)}). Background tail + live sync active (Ctrl+C to exit).`
  );
  m.tailPromise.then(() => {
    console.log(`Background tail complete in ${m.timing.allDoneMs} ms (total wire=${fmtBytes(m.wire.totalWire)}).`);
  });
  process.on("SIGINT", async () => { await m.close(); agent.destroy(); process.exit(0); });
} else if (cmd === "worktree") {
  const agent = createKeepAliveAgent();
  const baseUrl = opts.url || "http://127.0.0.1:4320";
  const baseDir = path.resolve(opts.base);
  const targetDir = path.resolve(opts.dir || path.join(os.tmpdir(), "proto-fast-worktree"));
  const baseRelPaths = [];
  const baseHashes = {};
  (function walk(d, p) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const rel = p ? `${p}/${e.name}` : e.name;
      if (e.isDirectory()) { if (!isIgnoredRelPath(rel)) walk(path.join(d, e.name), rel); }
      else if (e.isFile() && !isIgnoredRelPath(rel)) {
        baseRelPaths.push(rel);
        baseHashes[rel] = sha256Hex(fs.readFileSync(path.join(d, e.name)));
      }
    }
  })(baseDir, "");
  const res = await openWorktreeFast({
    baseUrl,
    baseMirrorDir: baseDir,
    baseRelPaths,
    targetDir,
    deltaRequestBody: opts.baseCommit && opts.targetCommit
      ? { baseCommit: opts.baseCommit, targetCommit: opts.targetCommit }
      : { baseHashes },
    agent,
  });
  console.log(`Worktree ready at ${res.absTarget} in ${res.totalMs} ms (${res.deltaCount} deltas, ${fmtBytes(res.wireBytes)} wire)`);
  agent.destroy();
} else if (cmd === "file") {
  const agent = createKeepAliveAgent();
  const baseUrl = opts.url || "http://127.0.0.1:4320";
  const relPath = opts.path || "package.json";
  const outDir = opts.dir || path.join(os.tmpdir(), "proto-fast-single");
  await fsp.mkdir(outDir, { recursive: true });
  const t0 = performance.now();
  const res = await httpFetch(baseUrl, `/file?path=${encodeURIComponent(relPath)}`, {
    headers: { "Accept-Encoding": "zstd" }, agent,
  });
  if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
  const raw = res.headers["content-encoding"] === "zstd" ? await zstdDecompress(res.body) : res.body;
  const target = path.join(outDir, relPath);
  await fsp.mkdir(path.dirname(target), { recursive: true });
  await fsp.writeFile(target, raw);
  console.log(`On-Demand file ready in ${(performance.now() - t0).toFixed(1)} ms -> ${target} (${fmtBytes(res.body.length)} wire)`);
  if (opts.open) openExternal(opts.open, target);
  agent.destroy();
} else if (cmd === "benchmark") {
  await runBenchmark({ rootDir: opts.root || process.cwd() });
} else {
  console.log(`Winograd Max-Speed Local Mirror Prototype (Node >= 22.16, zero deps)

Commands:
  server     --root <dir> [--port 4320] [--rtt 0] [--mbps 0]
  mirror     --url <http://...> --dir <localDir> [--open vscode|cursor|zed|finder]
  worktree   --url <http://...> --base <baseMirrorDir> --dir <targetDir> [--baseCommit <sha> --targetCommit <sha>]
  file       --url <http://...> --path <rel/path> [--open vscode|finder]
  benchmark  --root <dir>
`);
}
