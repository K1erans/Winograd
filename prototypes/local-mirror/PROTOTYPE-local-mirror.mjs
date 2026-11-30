#!/usr/bin/env node
/**
 * THROWAWAY PROTOTYPE — DO NOT SHIP TO PRODUCTION
 *
 * Wayfinder Ticket: #10 — Prototype chosen local-access mechanism on macOS with VS Code and Finder
 * Question: Does a TypeScript bidirectional Local Mirror + On-Demand Local File over HTTP/SSE
 * feel fast and native enough in VS Code and Finder on macOS (connected to a remote Linux/WSL2
 * Environment) to commit to in the spec, or does it surface latency/CPU/watcher blockers that
 * warrant a pivot (e.g., to a native Rust watcher/scanner or virtual FS)?
 *
 * Zero npm dependencies. Requires Node.js >= 20.
 *
 * Usage:
 *   # 1. Remote Environment (Linux/WSL2):
 *   node PROTOTYPE-local-mirror.mjs server --root /tmp/PROTOTYPE-winograd-remote-fixture --port 4319
 *
 *   # 2. Local macOS (Full Local Mirror):
 *   node PROTOTYPE-local-mirror.mjs mirror --url http://127.0.0.1:4319 --open vscode
 *
 *   # 3. Local macOS (Tiered On-Demand Local File):
 *   node PROTOTYPE-local-mirror.mjs file --url http://127.0.0.1:4319 --path README.md --open vscode
 *
 *   # 4. Automated Benchmark (0ms and 80ms simulated RTT):
 *   node PROTOTYPE-local-mirror.mjs benchmark --root /tmp/PROTOTYPE-winograd-remote-fixture
 */

import http from "node:http";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import zlib from "node:zlib";
import { promisify } from "node:util";
import { spawn } from "node:child_process";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

const gzipAsync = promisify(zlib.gzip);
const gunzipAsync = promisify(zlib.gunzip);
const SELF_PATH = fileURLToPath(import.meta.url);

// ---------------------------------------------------------------------------
// Shared ignore & path helpers (prototype equivalent of packages/shared)
// ---------------------------------------------------------------------------

const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "target",
  ".venv",
  ".turbo",
  ".next",
  ".cache",
  ".Spotlight-V100",
  ".fseventsd",
  ".Trashes",
  ".proto-stage",
]);

function isIgnoredRelPath(relPath) {
  if (!relPath) return true;
  const normalized = relPath.split(path.sep).join("/").normalize("NFC");
  if (normalized.startsWith("/") || normalized.includes("..")) return true;
  const parts = normalized.split("/");
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i];
    if (!seg) return true;
    if (i < parts.length - 1 && IGNORED_DIRS.has(seg)) return true;
    if (i === parts.length - 1) {
      if (IGNORED_DIRS.has(seg)) return true;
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

function normalizeRelPath(relPath) {
  return relPath.split(path.sep).join("/").normalize("NFC");
}

function resolveInside(rootDir, relPath) {
  const norm = normalizeRelPath(relPath);
  if (isIgnoredRelPath(norm)) return null;
  const abs = path.resolve(rootDir, norm);
  const rel = path.relative(rootDir, abs);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
  return { abs, norm };
}

function sha256Buf(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function isExecutableMode(mode) {
  return (mode & 0o111) !== 0;
}

async function sleep(ms) {
  if (ms <= 0) return;
  await new Promise((r) => setTimeout(r, ms));
}

function formatBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function rssMB() {
  return (process.memoryUsage().rss / (1024 * 1024)).toFixed(1);
}

// ---------------------------------------------------------------------------
// Warm stat-cache scanner (proves TS scan latency on 9k+ files)
// ---------------------------------------------------------------------------

async function scanTree(rootDir, prevCache = new Map()) {
  const t0 = performance.now();
  const next = new Map();
  let hashedCount = 0;
  let cacheHits = 0;
  let totalBytes = 0;

  async function walk(dir, prefix) {
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const subdirs = [];
    for (const ent of entries) {
      const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
      const norm = rel.normalize("NFC");
      if (isIgnoredRelPath(norm)) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        subdirs.push([full, norm]);
      } else if (ent.isFile()) {
        let st;
        try {
          st = await fsp.lstat(full);
        } catch {
          continue;
        }
        if (!st.isFile()) continue;
        totalBytes += st.size;
        const exec = isExecutableMode(st.mode);
        const cached = prevCache.get(norm);
        if (
          cached &&
          cached.size === st.size &&
          Math.abs(cached.mtimeMs - st.mtimeMs) < 1 &&
          cached.ino === st.ino
        ) {
          cacheHits++;
          next.set(norm, {
            sha256: cached.sha256,
            size: st.size,
            mtimeMs: st.mtimeMs,
            ino: st.ino,
            executable: exec,
          });
        } else {
          let buf;
          try {
            buf = await fsp.readFile(full);
          } catch {
            continue;
          }
          hashedCount++;
          next.set(norm, {
            sha256: sha256Buf(buf),
            size: buf.length,
            mtimeMs: st.mtimeMs,
            ino: st.ino,
            executable: exec,
          });
        }
      }
    }
    // Bounded concurrency for subdirs
    for (let i = 0; i < subdirs.length; i += 16) {
      await Promise.all(subdirs.slice(i, i + 16).map(([d, p]) => walk(d, p)));
    }
  }

  await walk(rootDir, "");
  return {
    entries: next,
    scanMs: performance.now() - t0,
    hashedCount,
    cacheHits,
    totalBytes,
  };
}

// ---------------------------------------------------------------------------
// Atomic staging write outside target tree (never drops temp files in tree)
// ---------------------------------------------------------------------------

async function atomicWriteFile(stageDir, targetAbs, buf, executable) {
  await fsp.mkdir(path.dirname(targetAbs), { recursive: true });
  await fsp.mkdir(stageDir, { recursive: true });
  const tmpName = `stage-${process.pid}-${crypto.randomBytes(6).toString("hex")}`;
  const tmpPath = path.join(stageDir, tmpName);
  await fsp.writeFile(tmpPath, buf);
  if (process.platform !== "win32") {
    await fsp.chmod(tmpPath, executable ? 0o755 : 0o644);
  }
  try {
    await fsp.rename(tmpPath, targetAbs);
  } catch (err) {
    // Cross-device fallback (e.g. if stageDir and targetAbs are on different mounts)
    if (err && err.code === "EXDEV") {
      const sameDirTmp = `${targetAbs}.proto-tmp-${crypto.randomBytes(4).toString("hex")}`;
      await fsp.copyFile(tmpPath, sameDirTmp);
      await fsp.unlink(tmpPath).catch(() => {});
      if (process.platform !== "win32") {
        await fsp.chmod(sameDirTmp, executable ? 0o755 : 0o644);
      }
      await fsp.rename(sameDirTmp, targetAbs);
    } else {
      await fsp.unlink(tmpPath).catch(() => {});
      throw err;
    }
  }
  const st = await fsp.lstat(targetAbs);
  return { size: st.size, mtimeMs: st.mtimeMs, ino: st.ino };
}

// ---------------------------------------------------------------------------
// Remote Environment Prototype Server (HTTP + SSE)
// ---------------------------------------------------------------------------

async function startServer({ rootDir, host = "127.0.0.1", port = 4319, rttMs = 0, quiet = false }) {
  const absRoot = path.resolve(rootDir);
  const stageDir = path.join(path.dirname(absRoot), `.proto-server-stage-${path.basename(absRoot)}`);
  await fsp.mkdir(stageDir, { recursive: true });

  const log = (...args) => {
    if (!quiet) console.log(`[server ${new Date().toISOString().slice(11, 23)}]`, ...args);
  };

  log(`Scanning remote workspace: ${absRoot} ...`);
  const initial = await scanTree(absRoot);
  let state = initial.entries;
  log(
    `Indexed ${state.size} files (${formatBytes(initial.totalBytes)}) in ${initial.scanMs.toFixed(0)} ms (RSS ${rssMB()} MB)`
  );

  const sseClients = new Set();
  const pendingWatchPaths = new Set();
  let watchTimer = null;
  let watcherIgnoredEvents = 0;

  function broadcastEvent(eventName, payload) {
    const data = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(data);
      } catch {
        sseClients.delete(res);
      }
    }
  }

  async function processRemoteDirtyPaths() {
    const batch = Array.from(pendingWatchPaths);
    pendingWatchPaths.clear();
    for (const norm of batch) {
      const resolved = resolveInside(absRoot, norm);
      if (!resolved) continue;
      const prev = state.get(norm);
      try {
        const st = await fsp.lstat(resolved.abs);
        if (!st.isFile()) continue;
        const buf = await fsp.readFile(resolved.abs);
        const sha = sha256Buf(buf);
        const exec = isExecutableMode(st.mode);
        if (prev && prev.sha256 === sha && prev.executable === exec) {
          continue; // Echo from our own PUT write — absorb silently!
        }
        state.set(norm, { sha256: sha, size: buf.length, mtimeMs: st.mtimeMs, ino: st.ino, executable: exec });
        const payload = {
          path: norm,
          sha256: sha,
          size: buf.length,
          executable: exec,
          serverSentAt: Date.now(),
          // Inline small files (<= 128 KB) for 0.5-RTT remote->local sync!
          contentBase64: buf.length <= 128 * 1024 ? buf.toString("base64") : undefined,
        };
        if (rttMs > 0) {
          setTimeout(() => broadcastEvent("change", payload), Math.floor(rttMs / 2));
        } else {
          broadcastEvent("change", payload);
        }
        log(`remote->clients change: ${norm} (${formatBytes(buf.length)}, sha=${sha.slice(0, 8)})`);
      } catch (err) {
        if (err && err.code === "ENOENT" && prev) {
          state.delete(norm);
          const payload = { path: norm, serverSentAt: Date.now() };
          if (rttMs > 0) {
            setTimeout(() => broadcastEvent("delete", payload), Math.floor(rttMs / 2));
          } else {
            broadcastEvent("delete", payload);
          }
          log(`remote->clients delete: ${norm}`);
        }
      }
    }
  }

  let watcher = null;
  try {
    watcher = fs.watch(absRoot, { recursive: true }, (_eventType, filename) => {
      if (!filename) return;
      const norm = normalizeRelPath(String(filename));
      if (isIgnoredRelPath(norm)) {
        watcherIgnoredEvents++;
        return;
      }
      pendingWatchPaths.add(norm);
      if (!watchTimer) {
        watchTimer = setTimeout(() => {
          watchTimer = null;
          processRemoteDirtyPaths().catch(() => {});
        }, 25);
      }
    });
    watcher.on("error", (err) => log("remote watcher error:", err.message));
  } catch (err) {
    log("remote recursive watcher unavailable:", err.message);
  }

  function readBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => resolve(Buffer.concat(chunks)));
      req.on("error", reject);
    });
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);

      // Simulated RTT for WAN/relay benchmarking
      if (rttMs > 0 && url.pathname !== "/events") {
        await sleep(rttMs);
      }

      if (req.method === "GET" && url.pathname === "/client.mjs") {
        const src = await fsp.readFile(SELF_PATH);
        res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8" });
        res.end(src);
        return;
      }

      if (req.method === "GET" && url.pathname === "/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            hostname: os.hostname(),
            platform: process.platform,
            rootName: path.basename(absRoot),
            fileCount: state.size,
            simulatedRttMs: rttMs,
            sseClients: sseClients.size,
            watcherIgnoredEvents,
            rssMB: Number(rssMB()),
          })
        );
        return;
      }

      if (req.method === "GET" && url.pathname === "/manifest") {
        const rescan = url.searchParams.get("rescan") === "1";
        let scanMs = 0;
        if (rescan) {
          const r = await scanTree(absRoot, state);
          state = r.entries;
          scanMs = r.scanMs;
        }
        const entries = {};
        for (const [k, v] of state.entries()) {
          entries[k] = { sha256: v.sha256, size: v.size, executable: v.executable };
        }
        const raw = Buffer.from(
          JSON.stringify({
            rootName: path.basename(absRoot),
            hostname: os.hostname(),
            fileCount: state.size,
            scanMs,
            entries,
          })
        );
        const gz = await gzipAsync(raw, { level: 6 });
        res.writeHead(200, {
          "Content-Type": "application/json",
          "Content-Encoding": "gzip",
          "X-Raw-Bytes": String(raw.length),
          "X-Wire-Bytes": String(gz.length),
        });
        res.end(gz);
        return;
      }

      if (req.method === "POST" && url.pathname === "/bundle") {
        const body = await readBody(req);
        const { paths } = JSON.parse(body.toString("utf8"));
        const t0 = performance.now();
        // Format: newline-delimited JSON header + base64? Even faster & smaller: binary length-prefixed frames gzipped!
        // Frame: [u32 pathLen][u32 dataLen][u8 exec][pathUtf8][dataBytes]
        const frames = [];
        let rawBytes = 0;
        for (const p of paths) {
          const resolved = resolveInside(absRoot, p);
          if (!resolved) continue;
          let buf;
          let st;
          try {
            st = await fsp.lstat(resolved.abs);
            if (!st.isFile()) continue;
            buf = await fsp.readFile(resolved.abs);
          } catch {
            continue;
          }
          const pathBuf = Buffer.from(resolved.norm, "utf8");
          const hdr = Buffer.allocUnsafe(9);
          hdr.writeUInt32BE(pathBuf.length, 0);
          hdr.writeUInt32BE(buf.length, 4);
          hdr.writeUInt8(isExecutableMode(st.mode) ? 1 : 0, 8);
          frames.push(hdr, pathBuf, buf);
          rawBytes += buf.length;
        }
        const raw = Buffer.concat(frames);
        const gz = await gzipAsync(raw, { level: 3 }); // Fast level-3 gzip for high throughput
        const packMs = performance.now() - t0;
        log(
          `bundle: ${paths.length} files, raw ${formatBytes(rawBytes)} -> wire ${formatBytes(gz.length)} in ${packMs.toFixed(0)} ms`
        );
        res.writeHead(200, {
          "Content-Type": "application/octet-stream",
          "Content-Encoding": "gzip",
          "X-Raw-Bytes": String(rawBytes),
          "X-Wire-Bytes": String(gz.length),
          "X-Pack-Ms": packMs.toFixed(1),
        });
        res.end(gz);
        return;
      }

      if (req.method === "GET" && url.pathname === "/file") {
        const rel = url.searchParams.get("path") || "";
        const resolved = resolveInside(absRoot, rel);
        if (!resolved) {
          res.writeHead(400);
          res.end("Invalid path");
          return;
        }
        try {
          const st = await fsp.lstat(resolved.abs);
          if (!st.isFile()) {
            res.writeHead(404);
            res.end("Not a file");
            return;
          }
          const buf = await fsp.readFile(resolved.abs);
          const sha = sha256Buf(buf);
          const exec = isExecutableMode(st.mode);
          state.set(resolved.norm, { sha256: sha, size: buf.length, mtimeMs: st.mtimeMs, ino: st.ino, executable: exec });
          res.writeHead(200, {
            "Content-Type": "application/octet-stream",
            "X-File-Sha256": sha,
            "X-File-Exec": exec ? "1" : "0",
            "X-Server-Time": String(Date.now()),
          });
          res.end(buf);
        } catch {
          res.writeHead(404);
          res.end("Not found");
        }
        return;
      }

      if (req.method === "PUT" && url.pathname === "/file") {
        const rel = url.searchParams.get("path") || "";
        const resolved = resolveInside(absRoot, rel);
        if (!resolved) {
          res.writeHead(400);
          res.end("Invalid path");
          return;
        }
        const ifMatch = req.headers["if-match"] ? String(req.headers["if-match"]) : null;
        const exec = req.headers["x-file-exec"] === "1";
        const body = await readBody(req);
        const newSha = sha256Buf(body);

        // CAS check against actual on-disk remote file
        let currentSha = "NONE";
        try {
          const curBuf = await fsp.readFile(resolved.abs);
          currentSha = sha256Buf(curBuf);
        } catch (err) {
          if (!err || err.code !== "ENOENT") throw err;
        }

        if (ifMatch && ifMatch !== currentSha && currentSha !== newSha) {
          log(`CONFLICT on PUT ${resolved.norm}: expected=${ifMatch.slice(0, 8)} actual=${currentSha.slice(0, 8)}`);
          res.writeHead(409, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ conflict: true, path: resolved.norm, expectedSha: ifMatch, remoteSha: currentSha }));
          return;
        }

        const st = await atomicWriteFile(stageDir, resolved.abs, body, exec);
        state.set(resolved.norm, { sha256: newSha, size: body.length, mtimeMs: st.mtimeMs, ino: st.ino, executable: exec });
        log(`client->remote PUT: ${resolved.norm} (${formatBytes(body.length)}, sha=${newSha.slice(0, 8)})`);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, sha256: newSha, size: body.length }));
        return;
      }

      if (req.method === "DELETE" && url.pathname === "/file") {
        const rel = url.searchParams.get("path") || "";
        const resolved = resolveInside(absRoot, rel);
        if (!resolved) {
          res.writeHead(400);
          res.end("Invalid path");
          return;
        }
        const ifMatch = req.headers["if-match"] ? String(req.headers["if-match"]) : null;
        let currentSha = "NONE";
        try {
          const curBuf = await fsp.readFile(resolved.abs);
          currentSha = sha256Buf(curBuf);
        } catch (err) {
          if (!err || err.code !== "ENOENT") throw err;
        }
        if (ifMatch && currentSha !== "NONE" && ifMatch !== currentSha) {
          res.writeHead(409, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ conflict: true, path: resolved.norm, expectedSha: ifMatch, remoteSha: currentSha }));
          return;
        }
        await fsp.unlink(resolved.abs).catch(() => {});
        state.delete(resolved.norm);
        log(`client->remote DELETE: ${resolved.norm}`);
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
        res.write(`event: hello\ndata: ${JSON.stringify({ hostname: os.hostname(), fileCount: state.size })}\n\n`);
        sseClients.add(res);
        req.on("close", () => sseClients.delete(res));
        return;
      }

      if (req.method === "POST" && url.pathname === "/simulate-agent") {
        const body = await readBody(req);
        const opts = body.length ? JSON.parse(body.toString("utf8")) : {};
        const count = Math.min(Math.max(Number(opts.count || 1), 1), 100);
        const targetPath = opts.path || "PROTOTYPE-AGENT-DEMO.md";
        const touched = [];

        if (count === 1) {
          const resolved = resolveInside(absRoot, targetPath);
          const now = new Date().toISOString();
          const line = `- [${now}] Remote coding agent edit on ${os.hostname()} (${process.platform})\n`;
          let existing = "# Winograd Local Mirror Prototype — Live Agent Edit Log\n\nEdit this file in VS Code on your Mac, or press `[a]` to simulate a remote coding agent edit.\n\n";
          try {
            existing = await fsp.readFile(resolved.abs, "utf8");
          } catch {}
          const nextBuf = Buffer.from(existing + line, "utf8");
          const st = await atomicWriteFile(stageDir, resolved.abs, nextBuf, false);
          const sha = sha256Buf(nextBuf);
          state.set(resolved.norm, { sha256: sha, size: nextBuf.length, mtimeMs: st.mtimeMs, ino: st.ino, executable: false });
          const payload = {
            path: resolved.norm,
            sha256: sha,
            size: nextBuf.length,
            executable: false,
            serverSentAt: Date.now(),
            contentBase64: nextBuf.toString("base64"),
          };
          broadcastEvent("change", payload);
          touched.push(resolved.norm);
        } else {
          for (let i = 1; i <= count; i++) {
            const p = `PROTOTYPE-AGENT-BURST/agent-file-${String(i).padStart(2, "0")}.ts`;
            const resolved = resolveInside(absRoot, p);
            const content = `// Simulated remote coding agent refactor #${i} at ${new Date().toISOString()}\nexport const step = ${i};\nexport const host = ${JSON.stringify(os.hostname())};\n`;
            const buf = Buffer.from(content, "utf8");
            const st = await atomicWriteFile(stageDir, resolved.abs, buf, false);
            const sha = sha256Buf(buf);
            state.set(resolved.norm, { sha256: sha, size: buf.length, mtimeMs: st.mtimeMs, ino: st.ino, executable: false });
            broadcastEvent("change", {
              path: resolved.norm,
              sha256: sha,
              size: buf.length,
              executable: false,
              serverSentAt: Date.now(),
              contentBase64: buf.toString("base64"),
            });
            touched.push(resolved.norm);
            if (opts.intervalMs) await sleep(Number(opts.intervalMs));
          }
        }
        log(`simulate-agent: wrote ${touched.length} file(s)`);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, count: touched.length, touched }));
        return;
      }

      res.writeHead(404);
      res.end("Not found");
    } catch (err) {
      log("HTTP error:", err);
      if (!res.headersSent) res.writeHead(500);
      res.end(String(err));
    }
  });

  await new Promise((resolve) => server.listen(port, host, resolve));
  const addr = server.address();
  log(`Listening on http://${host}:${addr.port} (simulatedRTT=${rttMs}ms)`);
  return {
    server,
    port: addr.port,
    close: async () => {
      watcher?.close();
      for (const r of sseClients) r.end();
      await new Promise((r) => server.close(r));
      await fsp.rm(stageDir, { recursive: true, force: true }).catch(() => {});
    },
  };
}

// ---------------------------------------------------------------------------
// HTTP helpers for client (Node built-in http, zero deps)
// ---------------------------------------------------------------------------

function httpRequest(baseUrl, pathname, { method = "GET", headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(pathname, baseUrl);
    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: u.pathname + u.search,
        method,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      }
    );
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

function subscribeSSE(baseUrl, onEvent, onStatus) {
  let destroyed = false;
  let activeReq = null;

  function connect() {
    if (destroyed) return;
    const u = new URL("/events", baseUrl);
    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: u.pathname,
        method: "GET",
        headers: { Accept: "text/event-stream" },
      },
      (res) => {
        onStatus?.("connected");
        let buf = "";
        let eventName = "message";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          buf += chunk;
          let idx;
          while ((idx = buf.indexOf("\n\n")) !== -1) {
            const frame = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            let dataLines = [];
            eventName = "message";
            for (const line of frame.split("\n")) {
              if (line.startsWith("event:")) eventName = line.slice(6).trim();
              else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
            }
            if (dataLines.length) {
              try {
                onEvent(eventName, JSON.parse(dataLines.join("\n")));
              } catch {}
            }
          }
        });
        res.on("end", () => {
          onStatus?.("disconnected");
          if (!destroyed) setTimeout(connect, 1000);
        });
      }
    );
    req.on("error", () => {
      onStatus?.("reconnecting");
      if (!destroyed) setTimeout(connect, 1000);
    });
    req.end();
    activeReq = req;
  }

  connect();
  return {
    close() {
      destroyed = true;
      activeReq?.destroy();
    },
  };
}

function decodeBinaryBundle(rawBuf) {
  const files = [];
  let offset = 0;
  while (offset + 9 <= rawBuf.length) {
    const pathLen = rawBuf.readUInt32BE(offset);
    const dataLen = rawBuf.readUInt32BE(offset + 4);
    const exec = rawBuf.readUInt8(offset + 8) === 1;
    offset += 9;
    const relPath = rawBuf.subarray(offset, offset + pathLen).toString("utf8");
    offset += pathLen;
    const content = rawBuf.subarray(offset, offset + dataLen);
    offset += dataLen;
    files.push({ relPath, content, executable: exec });
  }
  return files;
}

function openExternal(tool, targetPath) {
  const spawnWithMacFallback = (cmd, args, macApp) => {
    const child = spawn(cmd, args, { stdio: "ignore", detached: true });
    child.on("error", () => {
      if (process.platform === "darwin" && macApp) {
        spawn("open", ["-a", macApp, targetPath], { stdio: "ignore", detached: true }).unref();
      }
    });
    child.unref();
  };
  if (tool === "vscode") {
    spawnWithMacFallback("code", [targetPath], "Visual Studio Code");
  } else if (tool === "cursor") {
    spawnWithMacFallback("cursor", [targetPath], "Cursor");
  } else if (tool === "zed") {
    spawnWithMacFallback("zed", [targetPath], "Zed");
  } else if (tool === "finder") {
    const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open";
    spawn(cmd, [targetPath], { stdio: "ignore", detached: true }).unref();
  }
}

// ---------------------------------------------------------------------------
// Local Mirror Client (3-way Ancestor Sync Engine)
// ---------------------------------------------------------------------------

async function startMirrorClient({ baseUrl, localDir, openTool = null, interactive = true, quiet = false }) {
  const absLocal = path.resolve(localDir);
  const stageDir = path.join(path.dirname(absLocal), `.proto-client-stage-${path.basename(absLocal)}`);
  await fsp.mkdir(absLocal, { recursive: true });
  await fsp.mkdir(stageDir, { recursive: true });

  const log = (...args) => {
    if (!quiet) console.log(`[mirror ${new Date().toISOString().slice(11, 23)}]`, ...args);
  };

  // In-memory 3-way Ancestor table (O) & warm stat-cache
  const ancestor = new Map(); // normPath -> { sha256, size, mtimeMs, ino, executable }
  const conflicts = new Map(); // normPath -> { localSha, remoteSha, detectedAt }

  const metrics = {
    initialFiles: 0,
    initialRawBytes: 0,
    initialWireBytes: 0,
    manifestMs: 0,
    bundleTransferMs: 0,
    diskWriteMs: 0,
    initialTotalMs: 0,
    localToRemoteLatenciesMs: [],
    remoteToLocalLatenciesMs: [],
    uploads: 0,
    downloads: 0,
    deletesUp: 0,
    deletesDown: 0,
    echoesAbsorbed: 0,
    ignoredNoiseEvents: 0,
    conflictsDetected: 0,
    warmRescansMs: [],
  };

  // 1. Initial sync: fetch compressed manifest + diff against local dir
  const tStart = performance.now();
  const mRes = await httpRequest(baseUrl, "/manifest");
  if (mRes.status !== 200) throw new Error(`Manifest failed: HTTP ${mRes.status}`);
  const manifestRaw = mRes.headers["content-encoding"] === "gzip" ? await gunzipAsync(mRes.body) : mRes.body;
  const manifest = JSON.parse(manifestRaw.toString("utf8"));
  metrics.manifestMs = performance.now() - tStart;

  const localScan = await scanTree(absLocal);
  const toDownload = [];
  for (const [relPath, rEntry] of Object.entries(manifest.entries)) {
    const lEntry = localScan.entries.get(relPath);
    if (lEntry && lEntry.sha256 === rEntry.sha256 && lEntry.executable === rEntry.executable) {
      ancestor.set(relPath, lEntry);
    } else {
      toDownload.push(relPath);
    }
  }

  // Delete stale local files that don't exist remotely (fresh mirror sync)
  for (const [relPath] of localScan.entries) {
    if (!manifest.entries[relPath]) {
      await fsp.unlink(path.join(absLocal, relPath)).catch(() => {});
    }
  }

  // Fetch missing/changed files in compressed chunks bounded by <=500 files and <=12 MB raw
  const MAX_CHUNK_FILES = 500;
  const MAX_CHUNK_RAW_BYTES = 12 * 1024 * 1024;
  const chunks = [];
  let curChunk = [];
  let curBytes = 0;
  for (const p of toDownload) {
    const sz = manifest.entries[p]?.size || 0;
    if (curChunk.length > 0 && (curChunk.length >= MAX_CHUNK_FILES || curBytes + sz > MAX_CHUNK_RAW_BYTES)) {
      chunks.push(curChunk);
      curChunk = [];
      curBytes = 0;
    }
    curChunk.push(p);
    curBytes += sz;
  }
  if (curChunk.length > 0) chunks.push(curChunk);

  let totalRaw = 0;
  let totalWire = mRes.body.length;
  let transferMs = 0;
  let writeMs = 0;

  for (let cIdx = 0; cIdx < chunks.length; cIdx++) {
    const chunk = chunks[cIdx];
    const tFetch = performance.now();
    const bRes = await httpRequest(baseUrl, "/bundle", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: Buffer.from(JSON.stringify({ paths: chunk })),
    });
    if (bRes.status !== 200) throw new Error(`Bundle failed: HTTP ${bRes.status}`);
    const rawBuf = bRes.headers["content-encoding"] === "gzip" ? await gunzipAsync(bRes.body) : bRes.body;
    transferMs += performance.now() - tFetch;
    totalWire += bRes.body.length;

    const files = decodeBinaryBundle(rawBuf);
    const tWrite = performance.now();
    // Bounded parallel atomic disk writes
    for (let j = 0; j < files.length; j += 32) {
      await Promise.all(
        files.slice(j, j + 32).map(async (f) => {
          const resolved = resolveInside(absLocal, f.relPath);
          if (!resolved) return;
          totalRaw += f.content.length;
          const st = await atomicWriteFile(stageDir, resolved.abs, f.content, f.executable);
          ancestor.set(resolved.norm, {
            sha256: sha256Buf(f.content),
            size: f.content.length,
            mtimeMs: st.mtimeMs,
            ino: st.ino,
            executable: f.executable,
          });
        })
      );
    }
    writeMs += performance.now() - tWrite;
    if (!quiet) {
      process.stdout.write(`\r  syncing chunk ${cIdx + 1}/${chunks.length} (${formatBytes(totalWire)} wire)...`);
    }
  }
  if (!quiet && chunks.length > 0) process.stdout.write("\n");

  metrics.initialFiles = Object.keys(manifest.entries).length;
  metrics.initialRawBytes = totalRaw;
  metrics.initialWireBytes = totalWire;
  metrics.bundleTransferMs = transferMs;
  metrics.diskWriteMs = writeMs;
  metrics.initialTotalMs = performance.now() - tStart;

  log(
    `Initial Local Mirror ready at ${absLocal}\n` +
      `  Remote: ${manifest.hostname} (${manifest.rootName})\n` +
      `  Files: ${metrics.initialFiles} (downloaded ${toDownload.length}, reused ${metrics.initialFiles - toDownload.length})\n` +
      `  Bytes: ${formatBytes(totalRaw)} raw -> ${formatBytes(totalWire)} wire\n` +
      `  Timing: total=${metrics.initialTotalMs.toFixed(0)}ms (manifest=${metrics.manifestMs.toFixed(0)}ms, transfer=${transferMs.toFixed(0)}ms, disk=${writeMs.toFixed(0)}ms) | RSS=${rssMB()}MB`
  );

  // 2. Remote -> Local push stream (SSE)
  const applyRemoteChange = async (ev) => {
    const t0 = performance.now();
    const resolved = resolveInside(absLocal, ev.path);
    if (!resolved) return;

    const prevO = ancestor.get(resolved.norm);
    // Check if local file diverged from ancestor (conflict guard!)
    let localSha = "NONE";
    try {
      const curBuf = await fsp.readFile(resolved.abs);
      localSha = sha256Buf(curBuf);
    } catch {}

    if (localSha === ev.sha256) {
      // Already matches remote (e.g. identical edit or our own upload echo)
      metrics.echoesAbsorbed++;
      return;
    }

    if (prevO && localSha !== "NONE" && localSha !== prevO.sha256) {
      metrics.conflictsDetected++;
      conflicts.set(resolved.norm, { localSha, remoteSha: ev.sha256, detectedAt: new Date().toISOString() });
      log(
        `CONFLICT HELD (no .sync-conflict file written): ${resolved.norm} (local=${localSha.slice(0, 8)} vs remote=${ev.sha256.slice(0, 8)}, ancestor=${prevO.sha256.slice(0, 8)})`
      );
      return;
    }

    let contentBuf;
    if (ev.contentBase64 !== undefined) {
      contentBuf = Buffer.from(ev.contentBase64, "base64");
    } else {
      const fRes = await httpRequest(baseUrl, `/file?path=${encodeURIComponent(resolved.norm)}`);
      if (fRes.status !== 200) return;
      contentBuf = fRes.body;
    }

    const st = await atomicWriteFile(stageDir, resolved.abs, contentBuf, Boolean(ev.executable));
    ancestor.set(resolved.norm, {
      sha256: ev.sha256,
      size: contentBuf.length,
      mtimeMs: st.mtimeMs,
      ino: st.ino,
      executable: Boolean(ev.executable),
    });
    const applyMs = performance.now() - t0;
    const transitMs = ev.serverSentAt ? Math.max(0, Date.now() - ev.serverSentAt) : applyMs;
    metrics.downloads++;
    metrics.remoteToLocalLatenciesMs.push(transitMs);
    log(
      `remote->local applied: ${resolved.norm} (${formatBytes(contentBuf.length)}, transit=${transitMs.toFixed(0)}ms, write=${applyMs.toFixed(1)}ms)`
    );
  };

  const applyRemoteDelete = async (ev) => {
    const resolved = resolveInside(absLocal, ev.path);
    if (!resolved) return;
    await fsp.unlink(resolved.abs).catch(() => {});
    ancestor.delete(resolved.norm);
    metrics.deletesDown++;
    log(`remote->local deleted: ${resolved.norm}`);
  };

  const sse = subscribeSSE(
    baseUrl,
    (eventName, data) => {
      if (eventName === "change") applyRemoteChange(data).catch((e) => log("remote change err:", e.message));
      else if (eventName === "delete") applyRemoteDelete(data).catch((e) => log("remote delete err:", e.message));
    },
    (status) => log(`SSE stream: ${status}`)
  );

  // 3. Local -> Remote watcher (dirty-path hint + 3-way echo absorption + CAS PUT)
  const dirtyPaths = new Map(); // normPath -> firstSeenPerfNow
  let flushTimer = null;

  async function flushLocalDirty() {
    const batch = Array.from(dirtyPaths.entries());
    dirtyPaths.clear();

    for (const [norm, seenAt] of batch) {
      const resolved = resolveInside(absLocal, norm);
      if (!resolved) continue;
      const prevO = ancestor.get(norm);

      let st;
      try {
        st = await fsp.lstat(resolved.abs);
      } catch (err) {
        if (err && err.code === "ENOENT" && prevO) {
          // Local delete!
          const dRes = await httpRequest(baseUrl, `/file?path=${encodeURIComponent(norm)}`, {
            method: "DELETE",
            headers: { "If-Match": prevO.sha256 },
          });
          if (dRes.status === 200) {
            ancestor.delete(norm);
            metrics.deletesUp++;
            log(`local->remote DELETE: ${norm} (${(performance.now() - seenAt).toFixed(0)}ms)`);
          } else if (dRes.status === 409) {
            metrics.conflictsDetected++;
            log(`CONFLICT on local DELETE ${norm}`);
          }
        }
        continue;
      }

      if (!st.isFile()) continue;

      // Fast warm stat-cache echo check before hashing
      const exec = process.platform === "win32" ? Boolean(prevO?.executable) : isExecutableMode(st.mode);
      if (
        prevO &&
        prevO.size === st.size &&
        Math.abs(prevO.mtimeMs - st.mtimeMs) < 1 &&
        prevO.ino === st.ino &&
        prevO.executable === exec
      ) {
        metrics.echoesAbsorbed++;
        continue;
      }

      let buf;
      try {
        buf = await fsp.readFile(resolved.abs);
      } catch {
        continue;
      }
      const sha = sha256Buf(buf);

      // State-based 3-way echo absorption: L === O => ZERO uploads!
      if (prevO && prevO.sha256 === sha && prevO.executable === exec) {
        ancestor.set(norm, { ...prevO, mtimeMs: st.mtimeMs, ino: st.ino });
        metrics.echoesAbsorbed++;
        continue;
      }

      const tPut = performance.now();
      const putRes = await httpRequest(baseUrl, `/file?path=${encodeURIComponent(norm)}`, {
        method: "PUT",
        headers: {
          "If-Match": prevO ? prevO.sha256 : "NONE",
          "X-File-Exec": exec ? "1" : "0",
        },
        body: buf,
      });

      if (putRes.status === 200) {
        const totalMs = performance.now() - seenAt;
        const rtt = performance.now() - tPut;
        ancestor.set(norm, { sha256: sha, size: buf.length, mtimeMs: st.mtimeMs, ino: st.ino, executable: exec });
        conflicts.delete(norm);
        metrics.uploads++;
        metrics.localToRemoteLatenciesMs.push(totalMs);
        log(
          `local->remote synced: ${norm} (${formatBytes(buf.length)}, total=${totalMs.toFixed(0)}ms, http=${rtt.toFixed(0)}ms, echoesAbsorbed=${metrics.echoesAbsorbed})`
        );
      } else if (putRes.status === 409) {
        metrics.conflictsDetected++;
        const detail = JSON.parse(putRes.body.toString("utf8"));
        conflicts.set(norm, { localSha: sha, remoteSha: detail.remoteSha, detectedAt: new Date().toISOString() });
        log(
          `CONFLICT HELD on local save ${norm}: local=${sha.slice(0, 8)}, remote=${detail.remoteSha.slice(0, 8)} (remote NOT clobbered)`
        );
      } else {
        log(`PUT error ${putRes.status} for ${norm}`);
      }
    }
  }

  const watcher = fs.watch(absLocal, { recursive: true }, (_eventType, filename) => {
    if (!filename) return;
    const norm = normalizeRelPath(String(filename));
    if (isIgnoredRelPath(norm)) {
      metrics.ignoredNoiseEvents++;
      return;
    }
    if (!dirtyPaths.has(norm)) dirtyPaths.set(norm, performance.now());
    if (flushTimer) clearTimeout(flushTimer);
    flushTimer = setTimeout(() => {
      flushTimer = null;
      flushLocalDirty().catch((e) => log("flush err:", e.message));
    }, 35);
  });

  // Periodic warm stat-cache scan benchmark (fallback safety net for dropped watcher events)
  async function runWarmRescan() {
    const res = await scanTree(absLocal, ancestor);
    metrics.warmRescansMs.push(res.scanMs);
    log(
      `Warm stat-cache scan: ${res.entries.size} files in ${res.scanMs.toFixed(1)} ms (cacheHits=${res.cacheHits}, rehashed=${res.hashedCount}, RSS=${rssMB()}MB)`
    );
    return res;
  }

  if (openTool === "both") {
    openExternal("vscode", absLocal);
    openExternal("finder", absLocal);
  } else if (openTool) {
    openExternal(openTool, absLocal);
  }

  if (interactive && process.stdin.isTTY) {
    console.log(
      "\nInteractive controls:\n" +
        "  [a] Simulate 1 remote coding-agent edit (PROTOTYPE-AGENT-DEMO.md)\n" +
        "  [b] Simulate 25-file remote agent burst\n" +
        "  [s] Run warm stat-cache full rescan & print timing/RSS\n" +
        "  [v] Open Local Mirror in VS Code\n" +
        "  [f] Open Local Mirror in Finder\n" +
        "  [p] Print telemetry summary\n" +
        "  [q] Quit\n"
    );
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", async (key) => {
      if (key === "q" || key === "\u0003") {
        await close();
        process.exit(0);
      } else if (key === "a") {
        await httpRequest(baseUrl, "/simulate-agent", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: Buffer.from(JSON.stringify({ count: 1 })),
        });
      } else if (key === "b") {
        await httpRequest(baseUrl, "/simulate-agent", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: Buffer.from(JSON.stringify({ count: 25, intervalMs: 20 })),
        });
      } else if (key === "s") {
        await runWarmRescan();
      } else if (key === "v") {
        openExternal("vscode", absLocal);
      } else if (key === "f") {
        openExternal("finder", absLocal);
      } else if (key === "p") {
        console.log("\n--- PROTOTYPE TELEMETRY ---\n" + JSON.stringify({ ...metrics, rssMB: Number(rssMB()), activeConflicts: conflicts.size }, null, 2) + "\n");
      }
    });
  }

  async function close() {
    watcher.close();
    sse.close();
    if (flushTimer) clearTimeout(flushTimer);
    await fsp.rm(stageDir, { recursive: true, force: true }).catch(() => {});
  }

  return { absLocal, metrics, conflicts, ancestor, runWarmRescan, flushLocalDirty, close };
}

// ---------------------------------------------------------------------------
// Tiered On-Demand Local File Client (<100 ms single-file open)
// ---------------------------------------------------------------------------

async function startSingleFileClient({ baseUrl, relPath, localDir, openTool = null, quiet = false }) {
  const norm = normalizeRelPath(relPath);
  const absDir = path.resolve(localDir);
  const stageDir = path.join(path.dirname(absDir), `.proto-single-stage`);
  const targetAbs = path.resolve(absDir, norm);

  const log = (...args) => {
    if (!quiet) console.log(`[single-file ${new Date().toISOString().slice(11, 23)}]`, ...args);
  };

  const t0 = performance.now();
  const res = await httpRequest(baseUrl, `/file?path=${encodeURIComponent(norm)}`);
  if (res.status !== 200) throw new Error(`GET /file?path=${norm} failed: HTTP ${res.status}`);
  const remoteSha = String(res.headers["x-file-sha256"] || sha256Buf(res.body));
  const exec = res.headers["x-file-exec"] === "1";
  await atomicWriteFile(stageDir, targetAbs, res.body, exec);
  const openMs = performance.now() - t0;

  let ancestorSha = remoteSha;
  log(`On-Demand Local File ready in ${openMs.toFixed(1)} ms -> ${targetAbs} (${formatBytes(res.body.length)})`);

  if (openTool === "vscode") openExternal("vscode", targetAbs);
  if (openTool === "finder") openExternal("finder", path.dirname(targetAbs));

  const sse = subscribeSSE(baseUrl, async (eventName, data) => {
    if (eventName !== "change" || data.path !== norm) return;
    if (data.sha256 === ancestorSha) return;
    const buf =
      data.contentBase64 !== undefined
        ? Buffer.from(data.contentBase64, "base64")
        : (await httpRequest(baseUrl, `/file?path=${encodeURIComponent(norm)}`)).body;
    await atomicWriteFile(stageDir, targetAbs, buf, Boolean(data.executable));
    ancestorSha = data.sha256;
    log(`remote->local single-file updated: ${norm}`);
  });

  // Watch parent dir (macOS atomic editor saves replace the file inode!)
  let timer = null;
  const watcher = fs.watch(path.dirname(targetAbs), (_ev, filename) => {
    if (filename && String(filename).normalize("NFC") !== path.basename(targetAbs).normalize("NFC")) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(async () => {
      try {
        const buf = await fsp.readFile(targetAbs);
        const sha = sha256Buf(buf);
        if (sha === ancestorSha) return; // echo absorbed
        const putRes = await httpRequest(baseUrl, `/file?path=${encodeURIComponent(norm)}`, {
          method: "PUT",
          headers: { "If-Match": ancestorSha, "X-File-Exec": exec ? "1" : "0" },
          body: buf,
        });
        if (putRes.status === 200) {
          ancestorSha = sha;
          log(`local->remote single-file saved: ${norm} (sha=${sha.slice(0, 8)})`);
        } else if (putRes.status === 409) {
          log(`CONFLICT on single-file save ${norm}`);
        }
      } catch {}
    }, 35);
  });

  return {
    targetAbs,
    openMs,
    close: async () => {
      watcher.close();
      sse.close();
      if (timer) clearTimeout(timer);
      await fsp.rm(stageDir, { recursive: true, force: true }).catch(() => {});
    },
  };
}

// ---------------------------------------------------------------------------
// Automated Self-Benchmark (0ms LAN + 80ms WAN/T3 Connect relay)
// ---------------------------------------------------------------------------

async function runBenchmark({ rootDir }) {
  const results = [];
  for (const rttMs of [0, 80]) {
    console.log(`\n============================================================`);
    console.log(`BENCHMARK: Simulated RTT = ${rttMs} ms (${rttMs === 0 ? "LAN / Local" : "Tailscale / T3 Connect Relay"})`);
    console.log(`============================================================`);
    const mirrorDir = path.join(os.tmpdir(), `PROTOTYPE-bench-mirror-${rttMs}-${Date.now()}`);
    const singleDir = path.join(os.tmpdir(), `PROTOTYPE-bench-single-${rttMs}-${Date.now()}`);

    const srv = await startServer({ rootDir, port: 0, rttMs, quiet: true });
    const baseUrl = `http://127.0.0.1:${srv.port}`;

    // 1. On-Demand single file cold open
    const single = await startSingleFileClient({
      baseUrl,
      relPath: "package.json",
      localDir: singleDir,
      quiet: true,
    });
    await single.close();

    // 2. Full Local Mirror initial sync
    const cpuStart = process.cpuUsage();
    const mirror = await startMirrorClient({
      baseUrl,
      localDir: mirrorDir,
      interactive: false,
      quiet: true,
    });

    // 3. Warm stat-cache full rescan (no changes)
    const warm1 = await mirror.runWarmRescan();
    const warm2 = await mirror.runWarmRescan();

    // 4. Local -> Remote edits (5 atomic saves via temp+rename like VS Code!)
    const localEditLatencies = [];
    const testRel = "PROTOTYPE-BENCH-EDIT.txt";
    const testAbs = path.join(mirrorDir, testRel);
    const remoteAbs = path.join(rootDir, testRel);
    for (let i = 1; i <= 5; i++) {
      const content = `benchmark edit #${i} at ${Date.now()}\n`;
      const t0 = performance.now();
      // Atomic save-via-rename (VS Code / macOS safe-save pattern)
      const tmp = `${testAbs}.proto-tmp-save`;
      await fsp.writeFile(tmp, content);
      await fsp.rename(tmp, testAbs);
      // Wait for remote to observe exact content
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        try {
          const cur = await fsp.readFile(remoteAbs, "utf8");
          if (cur === content) break;
        } catch {}
        await sleep(10);
      }
      localEditLatencies.push(performance.now() - t0);
    }

    // 5. Remote coding agent burst (25 files)
    const tBurst = performance.now();
    await httpRequest(baseUrl, "/simulate-agent", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: Buffer.from(JSON.stringify({ count: 25, intervalMs: 5 })),
    });
    const burstDeadline = Date.now() + 8000;
    while (Date.now() < burstDeadline) {
      if (mirror.metrics.downloads >= 25) break;
      await sleep(15);
    }
    const burstMs = performance.now() - tBurst;
    // Wait briefly to confirm FSEvents/inotify echoes from those 25 incoming writes are absorbed (0 extra uploads!)
    await sleep(250);
    const uploadsBeforeConflict = mirror.metrics.uploads;

    // 6. Conflict detection test (diverge remote without SSE, then edit local)
    await fsp.writeFile(remoteAbs, "remote-agent-diverged-version\n");
    await sleep(150);
    // Force stale ancestor to simulate simultaneous race
    mirror.ancestor.set(testRel, { sha256: "00000000000000000000000000000000", size: 1, mtimeMs: 0, ino: 0, executable: false });
    await fsp.writeFile(testAbs, "local-editor-diverged-version\n");
    await sleep(300 + rttMs * 2);

    const cpuDelta = process.cpuUsage(cpuStart);
    const summary = {
      rttMs,
      files: mirror.metrics.initialFiles,
      rawBytes: formatBytes(mirror.metrics.initialRawBytes),
      wireBytes: formatBytes(mirror.metrics.initialWireBytes),
      onDemandSingleFileMs: Number(single.openMs.toFixed(1)),
      initialSyncTotalMs: Number(mirror.metrics.initialTotalMs.toFixed(0)),
      initialManifestMs: Number(mirror.metrics.manifestMs.toFixed(0)),
      initialTransferMs: Number(mirror.metrics.bundleTransferMs.toFixed(0)),
      initialDiskWriteMs: Number(mirror.metrics.diskWriteMs.toFixed(0)),
      warmRescanMs: [Number(warm1.scanMs.toFixed(1)), Number(warm2.scanMs.toFixed(1))],
      localToRemoteEditMs: localEditLatencies.map((n) => Number(n.toFixed(0))),
      remoteAgent25FileBurstMs: Number(burstMs.toFixed(0)),
      remoteBurstDownloads: mirror.metrics.downloads,
      uploadsAfter5EditsAnd25RemoteWrites: uploadsBeforeConflict,
      echoesAbsorbed: mirror.metrics.echoesAbsorbed,
      conflictsDetected: mirror.metrics.conflictsDetected,
      cpuUserMs: Math.round(cpuDelta.user / 1000),
      cpuSysMs: Math.round(cpuDelta.system / 1000),
      rssMB: Number(rssMB()),
    };
    console.log(JSON.stringify(summary, null, 2));
    results.push(summary);

    // Cleanup test files on fixture + temp dirs
    await mirror.close();
    await srv.close();
    await fsp.unlink(remoteAbs).catch(() => {});
    await fsp.rm(path.join(rootDir, "PROTOTYPE-AGENT-BURST"), { recursive: true, force: true }).catch(() => {});
    await fsp.rm(mirrorDir, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(singleDir, { recursive: true, force: true }).catch(() => {});
  }
  return results;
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
      if (!next || next.startsWith("--")) {
        opts[k] = true;
      } else {
        opts[k] = next;
        i++;
      }
    }
  }
  return { cmd, opts };
}

const { cmd, opts } = parseArgs(process.argv.slice(2));

if (cmd === "server") {
  const rootDir = opts.root || process.cwd();
  const host = opts.host || "127.0.0.1";
  const port = Number(opts.port || 4319);
  const rttMs = Number(opts.rtt || 0);
  await startServer({ rootDir, host, port, rttMs });
} else if (cmd === "mirror") {
  const baseUrl = opts.url || "http://127.0.0.1:4319";
  const localDir = opts.dir || path.join(os.tmpdir(), "PROTOTYPE-winograd-local-mirror");
  await startMirrorClient({ baseUrl, localDir, openTool: opts.open || null, interactive: true });
} else if (cmd === "file") {
  const baseUrl = opts.url || "http://127.0.0.1:4319";
  const relPath = opts.path || "README.md";
  const localDir = opts.dir || path.join(os.tmpdir(), "PROTOTYPE-winograd-single-files");
  await startSingleFileClient({ baseUrl, relPath, localDir, openTool: opts.open || null });
} else if (cmd === "benchmark") {
  const rootDir = opts.root || process.cwd();
  await runBenchmark({ rootDir });
} else {
  console.log(`Winograd Local Mirror Throwaway Prototype (#10)

Commands:
  server     --root <dir> [--host 127.0.0.1] [--port 4319] [--rtt 0]
  mirror     --url <http://...> [--dir /tmp/PROTOTYPE-winograd-local-mirror] [--open vscode|finder|both]
  file       --url <http://...> --path <rel/path> [--open vscode|finder]
  benchmark  --root <dir>
`);
}
