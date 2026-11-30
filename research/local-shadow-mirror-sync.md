# Local Bidirectional Shadow-Mirror Sync Architectures for Coding Workspaces

> **Research Ticket:** [K1erans/Winograd#7](https://github.com/K1erans/Winograd/issues/7) (Parent: [#5](https://github.com/K1erans/Winograd/issues/5), Blocking: [#9](https://github.com/K1erans/Winograd/issues/9))
> **Question:** How viable is a local disk shadow-mirror (materializing a local directory and bidirectionally syncing changes with a remote Winograd Environment over its existing HTTP/WebSocket connection) for real-time read-write editing of coding workspaces alongside remote coding agents?

---

## Executive Summary

**Verdict: Viable and high-performing for source-file editing, but only with a stateful 3-way reconciliation engine and explicit workspace boundaries.**

A local shadow-mirror delivers **native local disk latency** for editors, ripgrep, and file navigation regardless of WAN, Tailscale, or T3 Connect relay round-trip times—solving the fundamental latency cliff of remote virtual filesystems (SSHFS, SMB, FUSE over HTTP/WS). That same advantage is why [Docker Desktop's Synchronized File Shares](https://docs.docker.com/desktop/features/synchronized-file-sharing/) embed [Mutagen](https://mutagen.io/documentation/synchronization) (reporting 2x–10x speedups on 100k+ file repositories) and why [DevPod](https://devpod.sh/docs/what-is-devpod) relies on asynchronous sync for remote cloud workspaces.

However, a naive "watch both sides and replay file events over WebSocket" implementation **will fail catastrophically** in coding workspaces shared with autonomous agents. Primary-source analysis of Mutagen, Syncthing, Unison, `@parcel/watcher`, Chokidar, VS Code, and OS kernel APIs reveals five non-negotiable engineering requirements and four irreducible limitations that directly shape Winograd's architecture decision in [#9](https://github.com/K1erans/Winograd/issues/9):

1. **Watching is an acceleration hint, never a reliable event log.** Every OS watcher drops events under bursty agent workloads (`IN_Q_OVERFLOW` on Linux, `kFSEventStreamEventFlagMustScanSubDirs` on macOS, `ERROR_NOTIFY_ENUM_DIR` on Windows). Worse, `@parcel/watcher`'s Linux backend **silently swallows `IN_Q_OVERFLOW`** ([`InotifyBackend.cc`](https://github.com/parcel-bundler/watcher/blob/master/src/linux/InotifyBackend.cc)). Reliable sync requires watcher-triggered *re-scans* backed by a cached manifest and periodic reconciliation.
2. **State-based 3-way reconciliation (Unison/Mutagen model) is mandatory.** Comparing Local ($L$) and Remote ($R$) against a persisted last-agreed **Ancestor** ($O$) with content digests solves concurrent agent edits, distinguishes deletes from creates, enables conflict-free identical edits, and provides **mathematically loop-free echo absorption** without racy time-window muting.
3. **Never bidirectionally sync `.git` or platform-native build/dependency trees (`node_modules`, `target`, `.venv`).** Concurrent Git index/ref writes between a local IDE and a remote coding agent corrupt `.git/index` and refs (explicitly warned against by [Syncthing](https://docs.syncthing.net/users/syncing.html) and excluded via [Mutagen's VCS ignore](https://mutagen.io/documentation/synchronization/version-control-systems)). Syncing `node_modules`/`target` exhausts Linux `inotify` watches, blows WAN wire budgets, and copies incompatible native binaries across OSes.
4. **Cross-platform filesystem translation must be first-class.** Default macOS APFS and Windows NTFS are case-insensitive (and macOS APIs can emit NFD Unicode), whereas Linux `ext4`/WSL2 are case-sensitive raw byte sequences. Windows lacks unprivileged symlinks unless Developer Mode is enabled (`SYMBOLIC_LINK_FLAG_ALLOW_UNPRIVILEGED_CREATE`) and lacks POSIX executable bits.
5. **Atomic staging + CAS transitions prevent partial reads and clobbered agent edits.** Incoming updates must be staged to a temp file and atomically renamed into place after verifying the target's on-disk `(mode, mtime, size, inode, cachedDigest)` hasn't changed since scan ([Mutagen `transition.go`](https://github.com/mutagen-io/mutagen/blob/master/pkg/synchronization/core/transition.go)).

### Architecture Trade-Off Breakdown (for Decision [#9](https://github.com/K1erans/Winograd/issues/9))

| Dimension | Local Shadow-Mirror (Bidirectional Sync) | Virtual Mount (FUSE / FileProvider / SMB / NFS) | Hybrid (Shadow-Mirror Source + On-Demand Read-Only / Virtualized Heavy Trees) |
| :--- | :--- | :--- | :--- |
| **Local editor / search (`rg`) latency over WAN/relay** | **Native (<1 ms)** — all reads/writes hit local SSD | **Poor on cache miss (10–150 ms RTT/syscall)** — recursive `stat`/search stalls over Tailscale/T3 Connect | **Native for source**; lazy-loaded on demand for excluded trees |
| **OS privileges & packaging (macOS/Win/Linux)** | **Zero kernel/driver dependencies** — pure user-space files in Electron/sidecar | **High friction** — macFUSE/FUSE-T/FileProvider on macOS, WinFsp/ProjFS on Windows, FUSE3 on Linux | **Moderate** — depends on whether lazy trees use virtual mount or selective sync |
| **Consistency with remote coding agent** | **Eventual (~50–300 ms)** — explicit conflict detection required when both edit same file | **Strong (single source of truth)** — agent and editor see same bytes immediately (subject to client VFS cache) | **Eventual for source**, strong/read-only for proxied trees |
| **Disk & initial bootstrap cost** | **High if unfiltered**; fast (~seconds) if scoped to tracked source via compressed HTTP archive | **Near-zero** — only fetched blocks occupy cache | **Low** — source only on disk, heavy deps fetched lazily |
| **Local IDE intelligence (TSServer, rust-analyzer) & local `git`** | **Degraded when `node_modules`/`target`/`.git` are excluded** — local LSP misses types unless installed locally or proxied | **Full filesystem visibility**, though LSP indexing over WAN is slow without aggressive caching | **Best balance** — e.g. sync source + `.d.ts`/manifests or pair with remote LSP / read-only `.git` mirror |
| **Offline / flaky link resilience** | **Strong** — local files remain readable/editable during reconnects; 3-way merge reconciles on reconnect | **Brittle** — dropped mounts hang editors (`D`-state processes on FUSE/SMB) | **Strong for source**; degraded for lazy trees while offline |
| **Engineering complexity** | **High in sync state machine** (3-way reconciler, CAS transitions, watcher recovery, case/Unicode/symlink translation) | **High in OS/VFS adapters** (3 distinct kernel/OS interfaces, caching coherency, mount lifecycle) | **Highest** — combines sync state machine with selective materialization |

---

## 1. Cross-Platform Filesystem Watching: OS Limits, Latency & Node/Electron Trade-Offs

### 1.1 OS Native Watcher Primitives & Hard Limits

Every major desktop OS exposes a fundamentally different kernel notification subsystem with distinct scalability limits and failure modes:

| Platform / API | Native Recursion | Kernel Limits & Defaults | Overflow / Drop Signal | Known Quirks & Failure Modes |
| :--- | :--- | :--- | :--- | :--- |
| **macOS `FSEvents`** ([Apple Docs](https://developer.apple.com/documentation/coreservices/file_system_events), [ProgGuide](https://developer.apple.com/library/archive/documentation/Darwin/Conceptual/FSEvents_ProgGuide/UsingtheFSEventsFramework/UsingtheFSEventsFramework.html)) | **Yes** (single stream covers whole subtree) | No per-directory watch limit; coalesced in kernel via `latency` parameter | `kFSEventStreamEventFlagMustScanSubDirs` (with `UserDropped` or `KernelDropped`) | Default `latency > 0` delays single edits unless `kFSEventStreamCreateFlagNoDefer` is set ([Mutagen uses `10ms` + `NoDefer`](https://github.com/mutagen-io/mutagen/blob/master/pkg/filesystem/watching/watch_recursive_darwin_cgo.go)); resolves symlinks in watch root; case-only renames require `fcntl(fd, F_GETPATH)` verification ([`@parcel/watcher`](https://github.com/parcel-bundler/watcher/blob/master/src/macos/FSEventsBackend.cc)); event paths can arrive in NFD Unicode. |
| **Linux `inotify(7)`** ([man7.org](https://man7.org/linux/man-pages/man7/inotify.7.html), [Linux `inotify_user.c`](https://github.com/torvalds/linux/blob/master/fs/notify/inotify/inotify_user.c)) | **No** (1 watch descriptor per subdirectory via `inotify_add_watch`) | `max_user_watches`: dynamic since Linux 5.11, up to 1% of RAM clamped to **`[8192, 1048576]`** (static `8192`/`65536` on older kernels).<br>`max_user_instances`: **`128`** per UID.<br>`max_queued_events`: **`16384`** per instance. | `IN_Q_OVERFLOW` event in read stream (subsequent events dropped until drained); `ENOSPC` when watches exhausted; `EMFILE` when instances exhausted | Non-recursive tree walk creates a **race window** when `mkdir -p a/b/c` creates files inside `c` before `inotify_add_watch` attaches; does not propagate events on NFS/SMB/some container mounts; watching an individual file loses tracking when an editor replaces its inode via atomic save. |
| **Linux `fanotify(7)`** ([man7.org](https://man7.org/linux/man-pages/man7/fanotify.7.html)) | Mount/filesystem-wide (`FAN_MARK_MOUNT` / `FAN_MARK_FILESYSTEM`) | Requires **`CAP_SYS_ADMIN`** for mount/filesystem marks | `FAN_Q_OVERFLOW` | Unprivileged `FAN_CLASS_NOTIF` with `FAN_REPORT_FID` (Linux 5.1+) still cannot attach unprivileged recursive subtree marks without `CAP_SYS_ADMIN`. Mutagen's `fanotify` backend is separately SSPL-licensed and only activates when privileges exist ([`watch_recursive_linux_sspl_fanotify.go`](https://github.com/mutagen-io/mutagen/blob/master/pkg/filesystem/watching/watch_recursive_linux_sspl_fanotify.go)). Not viable as a default unprivileged Electron desktop mechanism. |
| **Windows `ReadDirectoryChangesW`** ([Microsoft Learn](https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-readdirectorychangesw)) | **Yes** (`bWatchSubtree = TRUE`) | Caller-supplied buffer (typically 64 KB–1 MB locally); **hard 64 KB cap over network/SMB shares** (`ERROR_INVALID_PARAMETER` if >64 KB) | `ERROR_NOTIFY_ENUM_DIR` or `TRUE` with `lpBytesReturned == 0` (entire buffer discarded; must re-enumerate subtree) | Does not cross symlink boundaries; open directory handle can interact with root deletion/rename (returns `ERROR_ACCESS_DENIED` or Node `EPERM` on root delete, no event if watched directory itself is renamed); requires polling root metadata or watching parent dir ([Mutagen `watch_recursive_windows.go`](https://github.com/mutagen-io/mutagen/blob/master/pkg/filesystem/watching/watch_recursive_windows.go)). |

#### The Hidden Linux Gotcha: `max_user_instances = 128`
While modern Linux kernels (5.11+) dynamically scale `fs.inotify.max_user_watches` up to 1,048,576 on high-RAM machines ([`inotify_user_setup`](https://github.com/torvalds/linux/blob/master/fs/notify/inotify/inotify_user.c)), **`fs.inotify.max_user_instances` remains hardcoded to `128` per user**. On a developer workstation already running VS Code, systemd, Chrome/Electron, Docker, and LSP servers, creating a new `inotify` instance per watched directory or per workspace tab quickly triggers `EMFILE`. Any Linux watcher in Winograd must multiplex all watches over a **single shared `inotify` file descriptor** (as `@parcel/watcher` does) or cap watch usage tightly (as Mutagen's non-recursive Linux watcher does with an **LRU of just 50 `inotify` watches** combined with background scanning — [`watch_non_recursive_linux.go`](https://github.com/mutagen-io/mutagen/blob/master/pkg/filesystem/watching/watch_non_recursive_linux.go)).

### 1.2 Node.js / Electron Watcher Libraries vs. Native Sidecar

| Option | Architecture & Backends | Strengths | Critical Limitations & Source-Verified Gotchas |
| :--- | :--- | :--- | :--- |
| **`@parcel/watcher`** ([GitHub](https://github.com/parcel-bundler/watcher)) | Native C++ N-API addon (`FSEventsBackend`, `InotifyBackend`, `WindowsBackend`, `WatchmanBackend`, `kqueue`, WASM fallback); powers [VS Code's file watcher](https://github.com/microsoft/vscode/blob/main/src/vs/platform/files/node/watcher/parcel/parcelWatcher.ts) | Low CPU/RAM; shares one `inotify` fd across subscriptions; native `FSEvents` & 1 MB `ReadDirectoryChangesW` (auto-downsizing to 64 KB on `ERROR_INVALID_PARAMETER` — [`WindowsBackend.cc`](https://github.com/parcel-bundler/watcher/blob/master/src/windows/WindowsBackend.cc)); collapses rapid delete+create into `update` ([`Event.hh`](https://github.com/parcel-bundler/watcher/blob/master/src/Event.hh)); built-in `writeSnapshot` / `getEventsSince` offline diffing. | **1. Silently drops Linux `IN_Q_OVERFLOW`:** [`src/linux/InotifyBackend.cc`](https://github.com/parcel-bundler/watcher/blob/master/src/linux/InotifyBackend.cc) literally executes `if ((event->mask & IN_Q_OVERFLOW) == IN_Q_OVERFLOW) { continue; }` without emitting an error!<br>**2. First-event immediate emission:** [`Debounce.hh`](https://github.com/parcel-bundler/watcher/blob/master/src/Debounce.hh) (`MIN_WAIT_TIME = 50ms`, `MAX_WAIT_TIME = 500ms`) emits the very first event immediately if idle >500ms, splitting atomic saves unless wrapped in an outer aggregator (VS Code adds a **75 ms `RunOnceWorker`** + `ThrottledWorker` capped at 500 events/200ms and 30k buffered events — [`parcelWatcher.ts`](https://github.com/microsoft/vscode/blob/main/src/vs/platform/files/node/watcher/parcel/parcelWatcher.ts)).<br>**3. Native addon packaging:** Must be unpacked from Electron ASAR (`asarUnpack`) with prebuilds per OS/arch. |
| **`chokidar` (v6)** ([README](https://github.com/paulmillr/chokidar/blob/main/README.md)) | Pure JS wrapper around Node `fs.watch` (`backend: 'auto' \| 'native' \| 'native-recursive' \| 'polling'`); dropped native `fsevents` addon in v4+ | Zero native compilation; built-in `atomic` (100ms `unlink`+`add` collapse + `.swp`/`~`/`.subl*.tmp` filtering) and `awaitWriteFinish` (size-stability polling). | Higher JS heap/CPU overhead on large directory trees (the primary reason VS Code migrated Chokidar → NSFW → `@parcel/watcher`); on Linux still opens per-directory `fs.watch` handles subject to `max_user_watches` and `max_user_instances`; polling backend (`100ms`/`300ms`) burns CPU and I/O on large repos. |
| **Raw Node.js `fs.watch`** ([Node.js API docs](https://nodejs.org/api/fs.html)) | Direct libuv binding (`FSEvents` dirs / `kqueue` files on macOS, `ReadDirectoryChangesW` on Windows, `inotify` on Linux) | Built-in, zero deps; `recursive: true` now works on Linux (Node 20+) via internal subtree walking. | `filename` may be `null`; emits ambiguous `rename` and duplicate `change` events; Linux `recursive: true` still walks and consumes 1 `inotify` watch per subdir without overflow recovery; Windows emits `EPERM` on root delete and no event on root rename. Only suitable as a building block, never raw. |
| **Dedicated Native Sidecar (Rust/Go)** | Separate process (e.g., Rust `notify` / custom OS backends or embedded Mutagen-style daemon) communicating over IPC/stdio/Unix socket | **Complete isolation** from Electron main/renderer event loops (heavy scanning, SHA-256/BLAKE3 hashing, zstd compression, and staging never jank UI); full control over `IN_Q_OVERFLOW` signaling, macOS `kFSEventStreamCreateFlagNoDefer`, and Mutagen-style bounded Linux watch budgets + hybrid polling; **reusable on both Desktop client and remote Environment server** (Winograd already maintains a Rust native crate at `native/resource-monitor`). | Adds cross-platform binary build/signing/distribution complexity in `electron-builder` and server packaging. |

**Recommendation for Winograd:**
- Never run recursive watching or file hashing on the Electron main thread. Even if starting with `@parcel/watcher` in Node, run it inside a **dedicated Electron UtilityProcess** (matching VS Code's architecture) **and** treat watcher events strictly as dirty-path hints backed by a periodic/on-demand warm scan (required to recover from `@parcel/watcher`'s silent `IN_Q_OVERFLOW` drop on Linux).
- For production scale across Linux/macOS/Windows, a **Rust/Go sync sidecar** (or patched native watcher) that surfaces `IN_Q_OVERFLOW`, handles hashing/staging off the JS heap, and shares identical scan/reconcile logic with the remote server is the cleanest long-term design.

---

## 2. Initial Sync, Incremental Deltas & Ignore-Rule Strategies

### 2.1 Initial Sync & Wire Budget Over HTTP/WebSocket

Winograd connects Desktop to remote Environments over HTTP and WebSocket—frequently across Tailscale, SSH tunnels, or T3 Connect relays ([`docs/internals/05_remote.md`](https://github.com/K1erans/Winograd/blob/main/docs/internals/05_remote.md)). Latency and framing overhead dominate small-file sync:

- **Never bootstrap with per-file RPCs.** Sending 15,000 source files as individual JSON/WS messages causes severe serialization overhead, head-of-line blocking on the shared WS control channel (starving agent streaming/UI updates!), and multi-second/minute startup stalls.
- **Proven Bootstrap Pattern (Bulk Stream + Manifest):**
  1. **Separate bulk data plane from the WS control plane:** Use a dedicated authenticated HTTP streaming endpoint (e.g., `POST /api/sync/bootstrap` returning a `zstd`-compressed tar/custom frame stream, or content-addressed batch blob fetch) so multi-megabyte sync bursts never stall WebSocket RPCs or agent output streams.
  2. **Git-aware cold bootstrap (when workspace is a Git repo):** Enumerate candidate files via `git ls-files --cached --others --exclude-standard -z` (or respect `.gitignore` directly), stream the compressed archive + computed manifest in one pass, and initialize the persisted **Ancestor** snapshot $O$ from that exact manifest.
  3. **Warm reconnect / incremental catch-up:** Exchange compact tree snapshots (path, kind, size, executable bit, symlink target, SHA-256/BLAKE3 digest) — or Merkle directory hashes so unchanged subtrees skip wire transfer entirely — and only transfer modified files.
- **Metadata Scan Caching (Critical for Fast Rescans):**
  - Both [Unison](https://github.com/bcpierce00/unison/blob/master/doc/unison-manual.tex) (`fastcheck`) and [Mutagen](https://github.com/mutagen-io/mutagen/blob/master/pkg/synchronization/core/scan.go) (`Cache`) avoid re-hashing unchanged files by caching `(mode, mtime, ctime, size, inode/fileID) → digest`. Only files whose stat metadata changed (or whose path was dirtied by the OS watcher) are re-read and hashed.
  - Mutagen persists this scan cache asynchronously at most once per 60 seconds ([`minimumCacheSaveInterval = 60s`](https://github.com/mutagen-io/mutagen/blob/master/pkg/synchronization/endpoint/local/endpoint.go)) to avoid self-induced disk churn.
- **Sub-File Delta Transfer:**
  - For small source files (<64–128 KiB), whole-file compressed transfer over HTTP/WS is simpler and faster than delta negotiation.
  - For large mutable files (SQLite test DBs, large fixtures, bundles), [Mutagen's `rsync` engine](https://github.com/mutagen-io/mutagen/tree/master/pkg/synchronization/rsync) uses rolling + strong checksums and [Syncthing's Block Exchange Protocol (BEP)](https://docs.syncthing.net/specs/bep-v1.html) splits files into 128 KiB–16 MiB SHA-256 blocks to transmit only changed blocks. Winograd can start with whole-file `zstd` transfers + a configurable max file size cap (e.g., 10–25 MB) and add rolling/chunked block deltas later only if large binary editing is needed.

### 2.2 Ignore Rules: `.git`, `node_modules`, `target`, Build Artifacts & Large Binaries

Ignore handling is the single biggest determinant of whether a shadow-mirror feels instantaneous or collapses under load.

#### 1. `.git` Must NOT Be Bidirectionally Synced
Both [Syncthing](https://docs.syncthing.net/users/syncing.html) and [Mutagen (`version-control-systems`)](https://mutagen.io/documentation/synchronization/version-control-systems) highlight `.git` as a top failure mode:
- Git mutates `.git/index` (including `stat` caches on read-only `git status`!), `.git/HEAD`, `.git/refs/*`, `.git/logs/*`, and `.git/index.lock` atomically and rapidly.
- If a remote coding agent runs `git status`/`git commit`/`git checkout` while the user's local editor (VS Code Git extension, Zed, JetBrains) concurrently runs `git status` or stages hunks, bidirectional sync causes `.git/index` corruption, competing `.git/index.lock` files, dangling refs, or conflict copies inside `.git/`.
- **Proven patterns for `.git` in a shadow-mirror:**
  - **Exclude `.git` by default** (matching Mutagen's `--ignore-vcs` / default safe posture).
  - If local editors need Git gutter diffs/branch indicators, either: (a) run a **strictly one-way Remote → Local read-only snapshot** of `.git/HEAD` and packed/loose refs (never syncing `.git/index` back to remote), or (b) rely on Winograd's own Git UI/RPCs rather than running local `git` commands inside the shadow mirror.

#### 2. Dependency & Build Trees (`node_modules`, `target`, `.venv`, `dist`, `.next`, `.turbo`, `build`)
- **Why they must be excluded by default:**
  - **Volume:** A typical JS/Rust monorepo has 50k–300k files inside `node_modules`/`target`, blowing `inotify` watch budgets, scan times, and initial sync bandwidth.
  - **ABI incompatibility:** Native artifacts compiled on a remote Linux `x86_64` host (`.node`, `.so`, Cargo `target/debug/deps`, Python `.so` wheels) cannot execute on a local macOS `arm64` or Windows host anyway.
  - **Agent churn:** When a remote agent runs `pnpm install`, `cargo test`, or `vite build`, thousands of transient files churn per second, triggering watcher overflows and starving source-file sync.
- **The IDE/LSP Trade-Off (Critical Input for [#9](https://github.com/K1erans/Winograd/issues/9)):**
  - Excluding `node_modules` and `target` means a local editor opening the shadow-mirror directory **will show missing-module red squiggles** in local TypeScript/Rust/Python language servers unless either: (a) the user installs dependencies locally too, (b) Winograd selectively syncs lightweight type/manifest subsets (e.g., `package.json`, `**/*.d.ts`), or (c) Winograd pairs the shadow-mirror with a remote-proxied LSP or hybrid virtual mount for read-only dependency trees.

#### 3. Ignore Syntax, Negation Traps & Guardrails
- **Gitignore-compatible syntax** ([Mutagen `ignores`](https://mutagen.io/documentation/synchronization/ignores)) is familiar to developers and lets Winograd honor `.gitignore` by default with an explicit workspace sync allowlist/denylist override (e.g., allowing `.env.local` if the user wants to edit gitignored config).
- **Negation (`!`) trap:** As documented in [Syncthing's `.stignore` docs](https://docs.syncthing.net/users/ignoring.html), adding an include exception (`!node_modules/@types/**`) inside an ignored directory forces the OS watcher and scanner to traverse the entire ignored directory tree anyway—negating the watch-count savings on Linux.
- **Hard entry-count & file-size limits:** Adopt Mutagen's explicit safety ceilings ([`size-limits`](https://mutagen.io/documentation/synchronization/size-limits), `maximumEntryCount` in [`endpoint.go`](https://github.com/mutagen-io/mutagen/blob/master/pkg/synchronization/endpoint/local/endpoint.go))—e.g., skip or require opt-in for files >25 MB and abort/warn before syncing >50k–100k entries so an accidental `unzip` or dataset dump never freezes a user's machine or tunnel.

### 2.3 Lessons from OrbStack, Colima, Docker Desktop & DevPod

| Tool | Primary Sync / Share Mechanism | Key Takeaway for Winograd |
| :--- | :--- | :--- |
| **Docker Desktop Synchronized File Shares** ([Docker Docs](https://docs.docker.com/desktop/features/synchronized-file-sharing/)) | Embedded **Mutagen** syncing host ↔ ext4 VM cache | Proves bidirectional shadow-mirror sync beats synchronous FUSE/VirtioFS by **2x–10x** on 100k+ file coding repos; notably disabled on WSL2 because local Linux-to-Linux access needs no sync. |
| **OrbStack** ([OrbStack Architecture](https://docs.orbstack.dev/architecture), [File Sharing](https://docs.orbstack.dev/docker/file-sharing)) | Deeply optimized **VirtioFS** + custom metadata/file caching | Achieves near-native speeds (75–95%) *without* sync daemons, **only because** it exploits local hypervisor shared memory (<1 ms). That advantage does **not** transfer to WAN / Tailscale / T3 Connect HTTP+WS connections. |
| **Colima** ([Colima FAQ](https://github.com/abiosoft/colima/blob/main/docs/FAQ.md)) | **VirtioFS** (preferred) or SSHFS / 9p over Lima VM | Confirms SSHFS/network mounts bottleneck badly on small-file-heavy coding workloads; users still isolate heavy caches/dependencies to native volumes. |
| **DevPod** ([DevPod Docs](https://devpod.sh/docs/what-is-devpod)) | Remote container/VM workspaces with IDE integration & Mutagen/SSH-based file transfer | Demonstrates that for truly remote Environments, either the IDE runs remotely (VS Code Server / Zed Remote) or files are asynchronously synced locally—raw remote mounts are too slow for interactive coding. |

---

## 3. Cross-Platform Filesystem Semantics & Atomic Editor Saves

Syncing a Linux remote Environment (or WSL2 `ext4`) with macOS (APFS) or Windows (NTFS) exposes four classic filesystem impedance mismatches.

### 3.1 Symbolic Links
- **OS Differences:** POSIX allows arbitrary absolute or relative symlinks unconditionally. Windows [`CreateSymbolicLinkW`](https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-createsymboliclinkw) requires either Administrator privileges (`SeCreateSymbolicLinkPrivilege`) or **Windows Developer Mode** enabled with `SYMBOLIC_LINK_FLAG_ALLOW_UNPRIVILEGED_CREATE` (`0x2`), distinguishes file vs. directory symlinks (`SYMBOLIC_LINK_FLAG_DIRECTORY`), uses `\` separators, and converts targets ≥248 chars to `\\?\` extended paths (which break round-tripping).
- **Security & Correctness Hazard:** Blindly syncing absolute symlinks (e.g., `/etc/passwd` or `/home/remote/.ssh/id_rsa`) or `../../../` escaping symlinks enables **sync-root escape** and arbitrary file disclosure/overwrite across machines.
- **Proven Policy ([Mutagen `symbolic_link.go`](https://github.com/mutagen-io/mutagen/blob/master/pkg/synchronization/core/symbolic_link.go), [Symbolic Links Docs](https://mutagen.io/documentation/synchronization/symbolic-links)):**
  - Default to **`portable` mode**: propagate only relative symlinks whose target stays strictly within the sync root (depth check across path components), contains no `:` or `\` (normalizing `\` → `/` on Windows), and is ≤247 bytes (`maximumPortableSymbolicLinkTargetLength = 247`).
  - Quarantine/ignore non-portable/escaping symlinks with a visible warning rather than dereferencing and duplicating their targets.
  - On unprivileged Windows without Developer Mode, detect failure at root probe time and degrade cleanly (skip symlinks with a one-click "Enable Developer Mode" hint, or emulate Git's [`core.symlinks = false`](https://git-scm.com/docs/git-config) behavior without ever writing plain text back as a real file to Linux).

### 3.2 File Modes & Executable Bits
- **Proven Policy ([Mutagen `permissions`](https://mutagen.io/documentation/synchronization/permissions), [`executability.go`](https://github.com/mutagen-io/mutagen/blob/master/pkg/synchronization/core/executability.go), [Git `core.fileMode`](https://git-scm.com/docs/git-config)):**
  - **Do not sync raw UIDs, GIDs, or arbitrary Unix octal masks** (e.g., `0600` vs `0664` or ACLs); apply the destination's default file/dir mode (`0644`/`0755` masked by umask).
  - Track **only the POSIX executable bit** (`anyExecutableBitSet` → `mode & 0111 != 0`).
  - **Crucial Windows/NTFS preservation rule:** When a file is edited on a non-preserving filesystem (Windows NTFS), the scanner reports `executable = false`. Before reconciliation, run an executability-propagation pass (Mutagen's `PropagateExecutability`) that **inherits the executable bit from the Ancestor $O$ (or the preserving POSIX endpoint)** so saving `scripts/deploy.sh` in VS Code on Windows does not strip `+x` on the remote Linux server!

### 3.3 Case-Sensitivity & Unicode Normalization (macOS APFS & Windows NTFS ↔ Linux `ext4`/WSL2)

| Filesystem | Case Sensitivity | Unicode Normalization |
| :--- | :--- | :--- |
| **Linux `ext4` / WSL2 native `/`** | **Case-sensitive** (`Config.ts` ≠ `config.ts`) | **Byte-preserving, normalization-sensitive** (typically NFC from Linux apps) |
| **macOS APFS (default)** ([Apple APFS Docs](https://developer.apple.com/documentation/foundation/about-apple-file-system), [APFS FAQ](https://developer.apple.com/library/archive/documentation/FileManagement/Conceptual/APFS_Guide/FAQ/FAQ.html)) | **Case-insensitive, case-preserving** (optional case-sensitive volume) | **Normalization-preserving, normalization-insensitive** (macOS 10.13+ uses normalized hash lookup; legacy HFS+ forced NFD; macOS APIs/FSEvents may still surface NFD) |
| **Windows NTFS / WSL2 `DrvFs`** ([Microsoft WSL Case Sensitivity](https://learn.microsoft.com/en-us/windows/wsl/case-sensitivity)) | **Case-insensitive by default**; supports opt-in per-directory case sensitivity via `fsutil file setCaseSensitiveInfo <dir> enable` (exposed in WSL2 as `system.wsl_case_sensitive` xattr, requires empty dir initially) | **Normalization-sensitive, UTF-16 preserving** (usually NFC) |

#### Required Mitigations
1. **Case-Collision Prevention ([Syncthing ≥1.9](https://docs.syncthing.net/users/syncing.html#case-sensitivity), [Mutagen `transition.go`](https://github.com/mutagen-io/mutagen/blob/master/pkg/synchronization/core/transition.go)):**
   - Wire protocol and Ancestor $O$ operate on **case-sensitive canonical paths**.
   - Before writing to a case-insensitive endpoint, check for existing case-folded siblings (`nameExistsInDirectoryWithProperCase` on disk). If Linux remote contains both `README.md` and `readme.md`, **refuse to pull the colliding sibling** and report an explicit **Case Conflict** rather than silently overwriting data.
   - **Case-only renames (`Foo.ts` → `foo.ts`):** On macOS/Windows, a direct `rename("Foo.ts", "foo.ts")` can be a no-op or fail depending on API/filesystem; execute a **two-step rename** (`Foo.ts` → `.wino-tmp-<uuid>` → `foo.ts`) and verify real on-disk casing (`fcntl(fd, F_GETPATH)` on macOS, `readdir` exact-match on Windows).
   - *Windows bonus option:* Because Winograd creates the empty local shadow-mirror directory itself, on Windows 10/11 (with WSL feature present) Winograd could optionally enable per-directory NTFS case sensitivity (`fsutil`)—though be aware some Windows editors/tools still assume case-insensitivity, so case-collision checking remains mandatory regardless.
2. **Unicode Canonicalization ([Git `core.precomposeUnicode`](https://git-scm.com/docs/git-config), [VS Code `normalizeNFC`](https://github.com/microsoft/vscode/blob/main/src/vs/platform/files/node/watcher/parcel/parcelWatcher.ts), [Syncthing `autoNormalize`](https://docs.syncthing.net/users/config.html), [Mutagen `scan.go`](https://github.com/mutagen-io/mutagen/blob/master/pkg/synchronization/core/scan.go)):**
   - Normalize all paths in the wire protocol and Ancestor $O$ to **UTF-8 NFC**.
   - Probe root filesystem behavior (case-sensitivity, Unicode decomposition, executability preservation, symlink support) **once per mount/device ID** and cache it (Mutagen explicitly caches probe results per device ID in `behaviorCache` so probe files don't trigger infinite watcher feedback loops!).
   - Reject/flag NFC-equivalent collisions (two Linux files whose NFC forms match) before syncing to macOS.

### 3.4 Atomic Editor-Save Patterns (VS Code, Zed, JetBrains, Vim/Neovim)

Modern editors protect against crashes/disk-full truncation via **write-temp-then-rename** (JetBrains ["Safe Write"](https://www.jetbrains.com/help/idea/system-settings.html), Zed atomic saves, Vim/Neovim swap+rename, VS Code atomic settings/writes):
1. Editor writes new content to a sibling temporary file (e.g., `foo.ts___jb_tmp___`, `.foo.ts.swp`, `foo.ts~`, `.#foo.ts`).
2. Editor `fsync`s and atomically `rename()`s the temp file over `foo.ts` (replacing its **inode**).

**Failure modes on naive sync engines:**
- Syncing transient temp files to the remote Environment (polluting the workspace and confusing remote agents/tests).
- Seeing `UNLINK foo.ts` + `CREATE foo.ts` as a deletion propagated to remote, deleting the file out from under a running agent or test runner, then recreating it 100ms later.
- Losing file tracking on Linux if an `inotify` watch was attached to the file's old inode instead of its parent directory.

**Proven Mitigations:**
1. **Always watch directories, never individual file inodes.**
2. **Filter standard editor temporary/lock patterns** before triggering sync cycles (`*.swp`, `*.swx`, `*~`, `*___jb_tmp___`, `*___jb_old___`, `.#*`, `.syncthing.*.tmp`, `.wino-stage-*`).
3. **Coalesce events over a short quiet window (75–150 ms):** `@parcel/watcher`'s [`EventList`](https://github.com/parcel-bundler/watcher/blob/master/src/Event.hh) cancels `isDeleted` if `create` arrives in the same batch; VS Code adds a **75 ms** `RunOnceWorker` delay ([`parcelWatcher.ts`](https://github.com/microsoft/vscode/blob/main/src/vs/platform/files/node/watcher/parcel/parcelWatcher.ts)); Chokidar's [`atomic: 100`](https://github.com/paulmillr/chokidar/blob/main/README.md) merges `unlink`+`add` within 100 ms into `change`. Because our sync engine reconciles **filesystem snapshots** rather than replaying raw `unlink`/`create` events, as long as the scan runs after the 50–100 ms settle window, an atomic rename simply presents as a modified file with the new digest!
4. **Stage incoming sync writes atomically too ([Mutagen `staging`](https://mutagen.io/documentation/synchronization/staging)):** Write incoming remote files to a hidden staging directory **on the same filesystem/volume** (e.g., neighboring `.wino-stage/` outside the watched tree, or an ignored internal staging dir) and `rename()` atomically into the target path so local editors/LSPs never observe half-written files. On Windows, retry `rename()` on transient `EACCES`/`EBUSY` (antivirus/editor lock) with short bounded backoff (e.g., 20 ms → 50 ms → 100 ms → 250 ms) before recording a retryable transition problem.

---

## 4. Concurrent Mutation, Conflict Detection & Echo Suppression

### 4.1 Why Coding Agents Are Harder Than Normal File Sync

Traditional multi-device sync tools (Dropbox, Syncthing) assume one human edits at a time across minutes or hours (Syncthing defaults to a **10-second** [`fsWatcherDelayS`](https://docs.syncthing.net/users/config.html) debounce). In Winograd, a local developer in VS Code/Zed/Cursor and a remote coding agent (Claude Code, Codex, etc.) can mutate the **same repository simultaneously within milliseconds**—including mass edits (`git checkout`, formatters, codemods, `cargo fix`, multi-file refactors).

### 4.2 Three-Way Ancestor Reconciliation (Unison / Mutagen Model)

Both [Unison's formal specification](https://github.com/bcpierce00/unison/blob/master/doc/unison-manual.tex) and [Mutagen's `reconcile.go`](https://github.com/mutagen-io/mutagen/blob/master/pkg/synchronization/core/reconcile.go) prove that **timestamp-only (last-write-wins) sync is unsafe** (clock skew across hosts, coarse mtime granularity, `git checkout` setting older mtimes, inability to distinguish creation from deletion).

Instead, persist an **Ancestor Archive** $O$ representing the last mutually agreed tree state (`path → {kind, digest, executable, symlinkTarget}`). On every sync cycle, compare current Local ($L$) and Remote ($R$) snapshots against $O$:

| Local Change ($O \to L$) | Remote Change ($O \to R$) | Reconciliation Action | Why It Matters with Coding Agents |
| :--- | :--- | :--- | :--- |
| Unchanged | Unchanged | **No-op** | Absorbs self-induced watcher echoes cleanly |
| Created / Modified / Deleted | Unchanged | **Propagate $L \to R$** | Normal local developer save |
| Unchanged | Created / Modified / Deleted | **Propagate $R \to L$** | Normal remote agent edit |
| Modified to digest $D$ | Modified to identical digest $D$ | **Converge (update $O$ to $D$, no transfer)** | Eliminates false conflicts when both sides run Prettier/rustfmt or check out the same commit |
| Deleted | Deleted | **Converge (remove from $O$)** | Clean convergence |
| Modified (digest $D_L$) | Modified (digest $D_R \neq D_L$) | **CONFLICT** (path-scoped) | Prevents silently clobbering either the user's or agent's concurrent edit |
| Modified | Deleted (or vice versa) | **CONFLICT** (or `two-way-safe` preserves modified content — configurable) | Prevents a stale delete from wiping new code |
| Unsynchronizable / ignored content blocks delete | Deleted | **CONFLICT** ([Mutagen `reconcile.go`](https://github.com/mutagen-io/mutagen/blob/master/pkg/synchronization/core/reconcile.go)) | Prevents failing transitions when local ignored files sit inside a directory the remote agent deleted |

#### Essential Safety Guards ([Mutagen `safety.go`](https://github.com/mutagen-io/mutagen/blob/master/pkg/synchronization/safety.go))
Before executing any batch of transitions, enforce hard circuit-breakers:
- **Root deletion / type change guard (`containsRootDeletion`):** Never propagate deletion of the workspace root itself.
- **Mass-empty guard (`oneEndpointEmptiedRoot`):** If $O$ had ≥2 top-level entries and one side suddenly has 0 entries (e.g., user unmounted an external drive, deleted the shadow folder, or remote container reset), **halt synchronization and ask the user** instead of wiping the opposite side!
- **Optional mass-deletion threshold:** If a single cycle proposes deleting >N% (e.g., >50% and >50 files) of tracked files without a matching Git branch switch, require confirmation or pause rather than risking accidental nuke propagation.

### 4.3 Compare-And-Swap (CAS) Transitions Under Live Mutation

Even with 3-way reconciliation, a race exists between `Scan` (at $t_0$) and `Transition` (at $t_1$): a remote agent may edit `src/app.ts` while Desktop is transmitting the user's update to `src/app.ts`.
- **Proven Pattern ([Mutagen `ensureExpectedFile` in `transition.go`](https://github.com/mutagen-io/mutagen/blob/master/pkg/synchronization/core/transition.go)):** Before overwriting or deleting any target file during `Transition`, `stat()` the target and verify `(mode, mtime, size, fileID/inode)` still matches the exact cached scan metadata whose digest matched `change.Old`.
- If a concurrent mutation occurred between $t_0$ and $t_1$, **abort that single file's transition** (leaving the newer write untouched), do **not** advance $O$ for that path, and let the next sync cycle re-scan and detect the true conflict cleanly.
- *(Note: POSIX/Win32 lack an atomic "rename-only-if-target-inode-and-mtime-unchanged" syscall, so a sub-millisecond TOCTOU window between `stat` and `rename` remains theoretically unavoidable—which Mutagen explicitly documents in `transition.go`—but CAS eliminates >99.9% of real-world agent races.)*

### 4.4 Conflict Resolution Policies for Local Editor + Remote Agent

| Strategy | Reference | Pros | Cons in Coding Workspaces |
| :--- | :--- | :--- | :--- |
| **1. Path-scoped halt + explicit resolution (Recommended default)** | [Mutagen `two-way-safe`](https://github.com/mutagen-io/mutagen/blob/master/pkg/synchronization/core/mode.proto) | Zero silent data loss; unaffected files keep syncing; workspace stays buildable and clean (no junk files). | Conflicting file stays diverged until resolved in Winograd UI (Keep Local / Keep Remote / 3-way merge). |
| **2. Materialize `.sync-conflict` sibling files** | [Syncthing](https://docs.syncthing.net/users/syncing.html#conflicting-changes) | Never pauses sync; preserves both copies directly on disk. | **Bad for codebases:** breaks glob-based compilers/bundlers/test runners (Go, Rust, Vite, Next.js pages), pollutes `git status`, and tricks coding agents into reading or committing `.sync-conflict` files! |
| **3. Last-write-wins / side-wins** | [Mutagen `two-way-resolved`](https://github.com/mutagen-io/mutagen/blob/master/pkg/synchronization/core/mode.proto) (alpha-wins) | Zero user prompts. | Silently overwrites user edits or agent edits; unacceptable as default without an out-of-tree backup/undo snapshot. |

**Winograd-Specific Advantage (Turn-Aware Conflict UX):**
Unlike generic sync daemons, Winograd **orchestrates the remote coding agent**. Winograd knows when an agent turn is active and can:
1. Store any conflicted competing version **out-of-tree** (in Winograd's app data directory, never as a `.sync-conflict` sibling in the repo) while holding the path in a conflicted state.
2. Surface an immediate in-app conflict banner (with 3-way diff using $O$, $L$, $R$—since Winograd can cache recent ancestor text blobs for small source files!).
3. Optionally notify the running agent (or let the user click "Use Local / Use Remote / Auto-Merge") rather than leaving the agent silently testing stale code.

### 4.5 Echo Suppression Without Feedback Loops or Dropped Edits

A classic bidirectional sync bug is **echo oscillation**: Remote writes `a.ts` → Desktop writes `a.ts` to local disk → macOS `FSEvents` fires a change event 20 ms later → Desktop pushes `a.ts` back to Remote → infinite loop.

- **Why naive time-window muting (`ignore a.ts for 200ms`) is broken:** If the user hits save (or a format-on-save hook runs) 50 ms after a remote update lands, muting `a.ts` silently drops the user's edit until the next full scan!
- **Proven Solution — State-Based Echo Absorption ([Mutagen `endpoint.go`](https://github.com/mutagen-io/mutagen/blob/master/pkg/synchronization/endpoint/local/endpoint.go)):**
  1. **Do NOT mute the watcher during writes** (and release scan locks during `Transition` so OS watcher queues don't overflow).
  2. Immediately after `Transition` atomically renames a remote file onto local disk, record the written file's post-write `(mtime, size, inode, digest)` in the local scan cache and advance **Ancestor $O$** to the new digest.
  3. **Prevent stale-scan inversions:** Mark every transitioned path in `recheckPaths` (or invalidate any cached pre-transition watcher snapshot). As Mutagen's [`endpoint.go`](https://github.com/mutagen-io/mutagen/blob/master/pkg/synchronization/endpoint/local/endpoint.go) warns, if the next `Scan` accidentally returns a pre-transition snapshot, the reconciler will see `local == old` while `ancestor == new` and **invert (undo) the write on the remote side**!
  4. When the delayed OS watcher event fires for our own write, the local scanner checks `(mtime, size, inode)` against the post-write cache entry:
     - **If unchanged:** Digest equals Ancestor $O$ → **short-circuit locally as a no-op** (zero network round-trip, zero loop).
     - **If changed (user/formatter edited 5 ms later):** `(mtime, size, inode)` differs → re-hash → `local != ancestor` → **captured immediately and synced cleanly with zero dropped edits**.

---

## 5. Concrete Shadow-Mirror Blueprint & Irreducible Limits for Winograd

### 5.1 If Winograd Chooses Shadow-Mirror (or Hybrid): Minimum Viable Architecture

1. **Process Placement:**
   - **Desktop side:** Isolated sync worker (Electron `UtilityProcess` with `@parcel/watcher` + periodic warm reconciliation, or a dedicated Rust/Go sidecar binary) managing local shadow directories under a Winograd-owned workspace mirror path (e.g., `~/Winograd/mirrors/<env-id>/<project-slug>`).
   - **Remote Environment side (`apps/server`):** Effect service owning remote directory watching, warm stat/digest scanning, CAS transitions, and HTTP bulk bootstrap/blob endpoints alongside WS control notifications (negotiated via server capabilities per [`docs/internals/05_remote.md`](https://github.com/K1erans/Winograd/blob/main/docs/internals/05_remote.md)).
2. **Protocol Split:**
   - **HTTP streaming (`zstd`):** Cold bootstrap archive + batch blob upload/download (content-addressed by SHA-256/BLAKE3), keeping the existing WS connection snappy for agent streams.
   - **WebSocket RPC/events:** Lightweight dirty signals, manifest diffs, conflict notifications, and flush barriers (e.g., `flush()` before an agent runs tests or before a user switches branches).
3. **Sync State Machine:**
   - Persisted Ancestor $O$ + warm stat→digest cache per `(environmentId, workspaceId)`.
   - 3-way reconciliation (`two-way-safe` default) + CAS `Transition` via same-volume hidden staging directory + state-based echo absorption + root-emptying/deletion safety guards.
   - Default ignores: `.git`, `node_modules`, `target`, `.venv`, `__pycache__`, `dist`, `build`, `.next`, editor swap/temp files, plus `.gitignore` honoring and file-size/entry-count caps.
   - Cross-platform normalization: NFC wire paths, case-collision detection + two-step case-only renames, portable-only relative symlinks, and executable-bit propagation across non-preserving Windows hosts.

### 5.2 Irreducible Limitations (What Shadow-Mirror Cannot Solve Alone)

These constraints remain even in a best-in-class implementation and should be weighed directly against Virtual Mount and Hybrid options in [#9](https://github.com/K1erans/Winograd/issues/9):

1. **Local LSP / Typechecker Gap:** Excluding `node_modules`/`target`/`.venv` makes sync fast and cross-OS safe, but opening the shadow mirror in local VS Code/Zed/Cursor without local dependencies yields broken imports and missing types unless paired with selective type syncing, local installs, or remote LSP/virtualization.
2. **No Native Local `git` Workflow:** Excluding `.git` prevents index/ref corruption, which means external editors lose native Git diff/stage/commit inside the mirror unless `.git` is read-only projected or users use Winograd's built-in Git controls.
3. **Eventual Consistency Window (~50–300 ms):** If a user hits `Cmd+S` locally and *immediately* triggers a remote agent turn or remote terminal command without an explicit sync flush barrier, the remote side can briefly see the previous file version.
4. **Disk Duplication & Large-Repo Bootstrap:** Materializing source trees duplicates disk space locally and incurs an initial download proportional to tracked source size (fast for typical repos of 1k–30k files, heavier for 100k+ file monorepos).

---

## Primary Source References

### Sync Engines & Formal Specifications
- **Mutagen Documentation:** [Synchronization Overview](https://mutagen.io/documentation/synchronization), [Watching](https://mutagen.io/documentation/synchronization/watching), [Probing & Scanning](https://mutagen.io/documentation/synchronization/probing-and-scanning), [Ignores](https://mutagen.io/documentation/synchronization/ignores), [Version Control Systems](https://mutagen.io/documentation/synchronization/version-control-systems), [Permissions](https://mutagen.io/documentation/synchronization/permissions), [Symbolic Links](https://mutagen.io/documentation/synchronization/symbolic-links), [Staging](https://mutagen.io/documentation/synchronization/staging), [Safety Mechanisms](https://mutagen.io/documentation/synchronization/safety-mechanisms), [Size Limits](https://mutagen.io/documentation/synchronization/size-limits)
- **Mutagen Source Code (`mutagen-io/mutagen`):** [`controller.go`](https://github.com/mutagen-io/mutagen/blob/master/pkg/synchronization/controller.go), [`reconcile.go`](https://github.com/mutagen-io/mutagen/blob/master/pkg/synchronization/core/reconcile.go), [`mode.proto`](https://github.com/mutagen-io/mutagen/blob/master/pkg/synchronization/core/mode.proto), [`scan.go`](https://github.com/mutagen-io/mutagen/blob/master/pkg/synchronization/core/scan.go), [`transition.go`](https://github.com/mutagen-io/mutagen/blob/master/pkg/synchronization/core/transition.go), [`symbolic_link.go`](https://github.com/mutagen-io/mutagen/blob/master/pkg/synchronization/core/symbolic_link.go), [`executability.go`](https://github.com/mutagen-io/mutagen/blob/master/pkg/synchronization/core/executability.go), [`safety.go`](https://github.com/mutagen-io/mutagen/blob/master/pkg/synchronization/safety.go), [`endpoint/local/endpoint.go`](https://github.com/mutagen-io/mutagen/blob/master/pkg/synchronization/endpoint/local/endpoint.go), [`rsync/`](https://github.com/mutagen-io/mutagen/tree/master/pkg/synchronization/rsync), [`watch_non_recursive_linux.go`](https://github.com/mutagen-io/mutagen/blob/master/pkg/filesystem/watching/watch_non_recursive_linux.go), [`watch_recursive_linux_sspl_fanotify.go`](https://github.com/mutagen-io/mutagen/blob/master/pkg/filesystem/watching/watch_recursive_linux_sspl_fanotify.go), [`watch_recursive_darwin_cgo.go`](https://github.com/mutagen-io/mutagen/blob/master/pkg/filesystem/watching/watch_recursive_darwin_cgo.go), [`watch_recursive_windows.go`](https://github.com/mutagen-io/mutagen/blob/master/pkg/filesystem/watching/watch_recursive_windows.go)
- **Unison Formal Specification & Manual:** [`unison-manual.tex`](https://github.com/bcpierce00/unison/blob/master/doc/unison-manual.tex)
- **Syncthing Documentation:** [Understanding Synchronization (Conflicts & Case Sensitivity)](https://docs.syncthing.net/users/syncing.html), [Ignoring Files](https://docs.syncthing.net/users/ignoring.html), [Configuration (`fsWatcherDelayS`, `autoNormalize`)](https://docs.syncthing.net/users/config.html), [Block Exchange Protocol v1](https://docs.syncthing.net/specs/bep-v1.html)
- **Workspace / Container Sync Systems:** [Docker Desktop Synchronized File Shares](https://docs.docker.com/desktop/features/synchronized-file-sharing/), [OrbStack Architecture](https://docs.orbstack.dev/architecture) & [File Sharing](https://docs.orbstack.dev/docker/file-sharing), [Colima FAQ](https://github.com/abiosoft/colima/blob/main/docs/FAQ.md), [DevPod Documentation](https://devpod.sh/docs/what-is-devpod)

### Filesystem Watchers & OS APIs
- **`@parcel/watcher` Source (`parcel-bundler/watcher`):** [`InotifyBackend.cc`](https://github.com/parcel-bundler/watcher/blob/master/src/linux/InotifyBackend.cc), [`FSEventsBackend.cc`](https://github.com/parcel-bundler/watcher/blob/master/src/macos/FSEventsBackend.cc), [`WindowsBackend.cc`](https://github.com/parcel-bundler/watcher/blob/master/src/windows/WindowsBackend.cc), [`Debounce.hh`](https://github.com/parcel-bundler/watcher/blob/master/src/Debounce.hh), [`Event.hh`](https://github.com/parcel-bundler/watcher/blob/master/src/Event.hh)
- **VS Code File Watcher (`microsoft/vscode`):** [`parcelWatcher.ts`](https://github.com/microsoft/vscode/blob/main/src/vs/platform/files/node/watcher/parcel/parcelWatcher.ts)
- **Chokidar (`paulmillr/chokidar`):** [`README.md` (v6 backends, `atomic`, `awaitWriteFinish`)](https://github.com/paulmillr/chokidar/blob/main/README.md)
- **Node.js `fs.watch`:** [Node.js File System API Documentation](https://nodejs.org/api/fs.html)
- **Linux Kernel:** [`inotify(7)`](https://man7.org/linux/man-pages/man7/inotify.7.html), [`fanotify(7)`](https://man7.org/linux/man-pages/man7/fanotify.7.html), [`fs/notify/inotify/inotify_user.c`](https://github.com/torvalds/linux/blob/master/fs/notify/inotify/inotify_user.c)
- **Apple macOS / APFS:** [File System Events API](https://developer.apple.com/documentation/coreservices/file_system_events), [FSEvents Programming Guide](https://developer.apple.com/library/archive/documentation/Darwin/Conceptual/FSEvents_ProgGuide/UsingtheFSEventsFramework/UsingtheFSEventsFramework.html), [About Apple File System](https://developer.apple.com/documentation/foundation/about-apple-file-system), [APFS FAQ](https://developer.apple.com/library/archive/documentation/FileManagement/Conceptual/APFS_Guide/FAQ/FAQ.html)
- **Microsoft Windows / WSL2:** [`ReadDirectoryChangesW`](https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-readdirectorychangesw), [`CreateSymbolicLinkW`](https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-createsymboliclinkw), [WSL Case Sensitivity](https://learn.microsoft.com/en-us/windows/wsl/case-sensitivity)
- **Git & Editors:** [`git-config` (`core.precomposeUnicode`, `core.ignoreCase`, `core.fileMode`, `core.symlinks`)](https://git-scm.com/docs/git-config), [JetBrains System Settings ("Safe Write")](https://www.jetbrains.com/help/idea/system-settings.html)
