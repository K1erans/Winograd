# Throwaway Prototype: Max-Speed Local Mirror (Streaming Framed Zstd + CoW Worktree Seeding)

> **Status:** Throwaway performance prototype for [K1erans/Winograd#5](https://github.com/K1erans/Winograd/issues/5) (Protocol [#15](https://github.com/K1erans/Winograd/issues/15), Cache [#16](https://github.com/K1erans/Winograd/issues/16)). **Never merge into `main`.**

## Goal

Cut cold bulk Local Mirror open latency on Winograd's real 9,353-file working tree (182.56 MB raw under [#11](https://github.com/K1erans/Winograd/issues/11)'s denylist-first + 10 MB cap) from **6.00–8.43 s** down to **≤ 400 ms** across LAN (0 ms RTT) and Tailscale / T3 Connect relay (80 ms RTT), using **zero npm dependencies** (pure Node `>= 22.16` `node:zlib` Zstd + `fs.constants.COPYFILE_FICLONE`).

## What This Prototype Implements

1. **Streaming Framed Zstd (`node:zlib`) over Warm Keep-Alive Pool**: Length-prefixed envelopes (`application/octet-stream`, never proxied/buffered as HTTP `Content-Encoding`) with zero-copy incremental parsing and exact SHA-256 deduplicated records (`75` duplicate files cloned locally via `COPYFILE_FICLONE`).
2. **4-Wave Priority Ordering + 4-Shard Parallel Wave 1**:
   - **Wave 0** (`225.9 KB` wire): leaf dirs + root configs (`package.json`, `tsconfig*.json`, `.env*`, excl. lockfiles).
   - **Wave 1** (`13.67 MB` across 4 contiguous ext+path-sorted `zstd-6 + LDM` shards): **100% of production source** (6,059 files) — defeats TCP Slow Start on cold direct flows and drives 4-core parallel decompression.
   - **Wave 2** (`6.41 MB`): tests, snapshots, fixtures, lockfiles — streams asynchronously behind Wave 1.
   - **Wave 3** (`34.98 MB`): heavy binaries ≤ 10 MB (pre-compressed `.png`/`.webp`/`.woff2`/`.gz` bypass compression; `.glb` stays Zstd-compressed).
3. **Cold Direct-Write Staging**: Pre-creates deduped leaf dirs once and writes directly into `.stage-<id>/` at concurrency 32–64 (`UV_THREADPOOL_SIZE=4`), followed by **one atomic `fs.rename(.stage, mirrorDir)`** (`759 ms → 120 ms`). Live post-open updates switch to out-of-tree `atomicWriteFile`.
4. **Standby CoW Worktree Pool + Per-File Zstd Dictionary Deltas**: Maintains a pre-cloned CoW standby copy (`COPYFILE_FICLONE`) + speculative-overlapped fallback, applying per-file Zstd prefix-dictionary deltas (`zlib.zstdCompress(newFile, { dictionary: oldFile })` via a single `git cat-file --batch` call on the server).
5. **Live 3-Way Ancestor Sync**: Echo absorption (`0` duplicate uploads), CAS `If-Match` 409 conflict hold, and Zstd-compressed single-file GET/PUT.

## Measured Baselines (9,353 Real Winograd Files, 182.56 MB Raw, Byte-for-Byte SHA-256 Verified)

| Scenario | Wire | 0 ms RTT (LAN) | 80 ms RTT (Relay / Tailscale) |
| :--- | ---: | ---: | ---: |
| **Previous prototype (`#10`, gzip-3 sequential)** | 92.3 MB | 6,000 ms | 6,570–8,430 ms |
| **On-Demand Single File** (`package.json`, Zstd) | 1.6 KB | **2.3 ms** | **85.9 ms** |
| **Standby CoW Worktree + 20-file Zstd dict delta** (live `git diff` + `cat-file --batch`) | **3.0 KB** | **54 ms** | **136 ms** |
| **Standby CoW Worktree + 203-file / 11 MB refactor** (`2f35fd8951`, 203/203 SHA-256 verified) | **53.3 KB** | **286 ms** | **367 ms** |
| **Speculative CoW Worktree (no standby) + 20-file delta** | 3.0 KB | **226 ms** | **214 ms** |
| **First-ever cold Project — 100% Prod Source** (4-shard parallel Zstd, Gigabit) | **13.90 MB** | **224 ms** *(W0: 80 ms)* | **272 ms** *(W0: 151 ms)* |
| **First-ever cold Project — 100% All 9,353 Files** (incl. tests & binaries, Gigabit) | **55.29 MB** | **703 ms** | **810 ms** |
| **First-ever cold Project — 200 Mbps WAN** (shared-link throttle) | 13.90 MB | — | **W0: 134 ms / Prod: 796 ms** |
| **First-ever cold Project — 50 Mbps WAN** (shared-link throttle) | 13.90 MB | — | **W0: 134 ms / Prod: 2,545 ms** |
| **Live local atomic save → remote / remote edit → local** (80 ms RTT) | — | — | **113 ms / 72 ms** (0 echo uploads, CAS 409 PASS) |

## Key Runtime Traps Proven

- **Never pass `ZSTD_c_nbWorkers > 0` to `node:zlib`**: Node 26 returns truncated/empty buffers (`Z_BUF_ERROR` on decompress). Parallelize across 4 shards on the default `libuv` pool instead.
- **Keep default `UV_THREADPOOL_SIZE=4`**: Bumping to 16 doubled cold ext4 writes (`120 ms → 240 ms`) from kernel directory-inode lock contention.
- **Per-file Zstd dictionary deltas, never whole-bundle**: Per-file `{ dictionary: oldFile }` achieved **66×** reduction on the 203-file commit; whole-bundle `{ dictionary: oldBundle }` yielded `1.0×`.

## Run Locally (Zero Dependencies, Node >= 22.16)

```bash
# Full automated E2E benchmark & byte-for-byte SHA-256 verification (strictly read-only on --root):
node prototypes/local-mirror-fast/PROTOTYPE-local-mirror-fast.mjs benchmark --root /path/to/Winograd

# Remote Environment server:
node prototypes/local-mirror-fast/PROTOTYPE-local-mirror-fast.mjs server --root /path/to/repo --port 4320

# Cold Local Mirror client (launches editor as soon as 100% prod source is atomic-renamed into place):
node prototypes/local-mirror-fast/PROTOTYPE-local-mirror-fast.mjs mirror --url http://127.0.0.1:4320 --dir /tmp/my-mirror --open vscode

# Fast Worktree open seeded from an existing local base mirror:
node prototypes/local-mirror-fast/PROTOTYPE-local-mirror-fast.mjs worktree --url http://127.0.0.1:4320 --base /tmp/my-mirror --dir /tmp/my-wt
```
