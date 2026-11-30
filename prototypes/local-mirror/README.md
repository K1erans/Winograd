# Throwaway Prototype: Local Mirror & On-Demand Local File

> **Status:** Throwaway primary source for [K1erans/Winograd#10](https://github.com/K1erans/Winograd/issues/10) (Parent map: [#5](https://github.com/K1erans/Winograd/issues/5)). Never merge into `main`.

## Question Answered

Does a pure-TypeScript bidirectional **Local Mirror** + tiered **On-Demand Local File** over HTTP/SSE feel fast and native enough with external editors (VS Code, Finder, and terminal editors like GNU Emacs) connected to a remote Linux/WSL2 Environment without SSH to commit to in the spec, or does it surface blockers requiring a pivot?

## Verdict

**Validated — commit to the architecture (no pivot).**

## Measured Baselines (9,328 Real Winograd Tracked Files, 240.31 MB Raw → 92.3 MB Gzipped Wire)

| Metric | 0 ms RTT (LAN) | 80 ms RTT (Tailscale / Relay) |
| :--- | ---: | ---: |
| **On-Demand Local File** cold open (`package.json`) | 9.6 ms | 89.7–92.3 ms |
| **Local Mirror** full initial sync (9,328 files, 240 MB) | 6.00 s | 6.57–8.43 s |
| Warm stat-cache full rescan (pure Node/TS, 9,328 files) | 229 ms | 234 ms |
| Local atomic save (VS Code rename / Emacs `C-x C-s`) → Remote | 46–53 ms | 128–159 ms |
| Remote coding-agent edit → Local disk / Emacs `global-auto-revert-mode` | ~2–4 ms | ~45–91 ms |
| 25-file remote coding-agent burst → Local | 164 ms | 249–585 ms |
| Echoes absorbed / redundant uploads | 100% / 0 dup | 100% / 0 dup |
| Concurrent edit CAS `If-Match` 409 conflict guard (0 `.sync-conflict` files) | Pass | Pass |
| Client peak RSS (bounded <=500 files / <=12 MB chunks) | ~164 MB | ~164 MB |

## Surprises Surfaced for Downstream Spec Tickets

1. **Large tracked binaries dominate initial sync** ([#11](https://github.com/K1erans/Winograd/issues/11), [#15](https://github.com/K1erans/Winograd/issues/15)): 4 files >5 MB = 69.2 MB (29% of Winograd) and 28 files >1 MB = 112.9 MB (47%). Per-file size caps / lazy large-file hydration and streaming bounded chunks are high-leverage wins.
2. **Terminal editors (`emacs`, `nvim`) & editor lock/backup noise** ([#11](https://github.com/K1erans/Winograd/issues/11), [#13](https://github.com/K1erans/Winograd/issues/13)): Emacs emits `.#*` lockfiles, `#*#` auto-saves, and `*~` backups; filtering them prevented 100% of temp-file leakage while `C-x C-s` and `global-auto-revert-mode` worked natively. *Open Locally* must launch real external OS apps AND support *Copy Local Path* / *Open in Terminal* / custom terminal editors.
3. **Chunk byte + file bounds** ([#15](https://github.com/K1erans/Winograd/issues/15)): Bounding bundle chunks to `<= 500 files` and `<= 12 MB raw` cut peak RSS from 342 MB to 164 MB and avoids relay HTTP body limits.

## Run Locally (Zero Dependencies, Node >= 20)

```bash
# Remote Environment:
node prototypes/local-mirror/PROTOTYPE-local-mirror.mjs server --root /path/to/workspace --port 4319

# Local Mirror:
node prototypes/local-mirror/PROTOTYPE-local-mirror.mjs mirror --url http://127.0.0.1:4319 --open vscode

# Tiered On-Demand Single File:
node prototypes/local-mirror/PROTOTYPE-local-mirror.mjs file --url http://127.0.0.1:4319 --path README.md

# Automated 0ms + 80ms RTT Benchmark:
node prototypes/local-mirror/PROTOTYPE-local-mirror.mjs benchmark --root /path/to/workspace
```
