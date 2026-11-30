# Zero-Driver Virtual Filesystem Options Across macOS, Linux, and Windows

**Context:** Research for [`K1erans/Winograd#6`](https://github.com/K1erans/Winograd/issues/6) (parent map [`#5`](https://github.com/K1erans/Winograd/issues/5), blocking [`#9`](https://github.com/K1erans/Winograd/issues/9)): evaluating OS-native, zero-third-party-driver virtual filesystem and loopback mount mechanisms that work out of the box on stock macOS (Apple Silicon & Intel), desktop Linux (without root), and Windows 10/11 (Home & Pro)—without requiring kernel extensions, macFUSE, WinFsp, or administrator installers.

---

## Executive Summary & Comparison Matrix

**Bottom line:** No single OS-native virtual filesystem or loopback protocol works zero-driver and zero-admin across macOS, Linux, and Windows. Every "cross-platform" network protocol (NFSv3, SMB, WebDAV) is disqualified on at least one OS by privilege rules, missing stock-OS components, OS deprecation, or broken developer-tool semantics.

If Winograd Desktop pursues OS-native virtual mounts without third-party drivers, it must use **per-OS backends**:

- **macOS (Apple Silicon & Intel):** **Loopback NFSv3 (`mount_nfs`)** via a bundled Rust/Go sidecar is the strongest zero-driver, zero-admin, POSIX-faithful option for an unsandboxed Developer ID DMG app. **File Provider (`NSFileProviderReplicatedExtension`)** is Apple's sandbox-compatible alternative, but imposes severe dev-tool friction (fixed `~/Library/CloudStorage` path, case-insensitive filename bouncing, atomic-rename churn, and a signed Swift `.appex`).
- **Linux (stock desktop distros):** **Unprivileged FUSE3 (`fusermount3` + `/dev/fuse`)** via a bundled Rust/Go sidecar is the clear winner—installed by default on modern Ubuntu/Fedora/Debian desktops with full POSIX semantics.
- **Windows 10/11 (Home & Pro):** **Cloud Files API (`CfApi` / `cldapi.dll`)** is the **only** zero-driver, zero-admin OS-native option. Crucially, `CfApi` is a **local-NTFS placeholder sync engine**, not a live passthrough VFS—writes hit local NTFS and sync back asynchronously, which closely converges with a hybrid/shadow-mirror architecture.

### Executive Comparison Matrix

| Option | macOS (Apple Silicon & Intel) | Linux (Desktop, non-root) | Windows 10/11 (Home & Pro) | Atomic Save-via-Rename | File Locking | Symlinks | Exec Bits (`+x`) | Case Sensitivity | Electron Integration | Verdict |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **NFSv3 loopback (`mount_nfs`)** | **Yes** — zero-driver, zero-admin on user-owned dir (no `resvport`, unsandboxed) | **No** — `mount.nfs` requires `root` / `CAP_SYS_ADMIN` | **No** — `Client for NFS` absent on Home; admin optional feature on Pro | **Strong** — RFC 1813 atomic `RENAME` | **Local-only** via `-o locallocks` (never `nolocks`) | **Yes** (RFC 1813 `SYMLINK`) | **Yes** (`SETATTR` mode) | **Configurable** via `PATHCONF` | Medium — bundled Rust (`nfsserve`) or Go (`go-nfs`) sidecar + `mount_nfs` | **Top contender for macOS only** |
| **macOS File Provider (`NSFileProviderReplicatedExtension`)** | **Yes** — built into macOS 11+, works in App Sandbox | N/A | N/A | **Fragile** — temp-file + `replaceItem` causes sync/version churn | **Local NTFS/APFS only** (not forwarded to remote) | **Partial** (`symlinkTargetPath` property) | **Partial** (`userExecutable` flag) | **Broken for Linux repos** — framework enforces case-insensitive collision bouncing | **High** — signed Swift `.appex`, App Sandbox, App Groups, XPC bridge | **Fallback for macOS (only if App Store sandbox required)** |
| **WebDAV (`mount_webdav` / `WebClient` / GVFS)** | **Yes** — unprivileged `mount_webdav` | **Via GVFS** (`gvfsd-fuse`, degraded POSIX) | **Disqualified** — `WebClient` deprecated Nov 2023, disabled by default, 50 MB cap | **Poor** — RFC 4918 `MOVE` + temp files + `LOCK` overhead | **Class 2 `LOCK` required** on macOS (else forced read-only) | **No** — omitted from RFC 4918 & Apple `webdavfs` | **No** — uniform synthetic mode (`rwx`, unknown uid/gid) | Server-dependent | Low (HTTP server in Node/TS) | **Disqualified everywhere for dev tools** |
| **SMB loopback (`mount_smbfs` / SMB client / `cifs`)** | **Yes** — unprivileged `mount_smbfs` supports custom port | **No** — `mount.cifs` needs `root`; `gvfs-smb` degrades POSIX | **Disqualified** — `LanmanServer` owns TCP 445; alt ports need Win11 24H2+ **and** Admin | **Good** (macOS) / **N/A** (Win/Linux) | **Good** (SMB2/3 byte-range locks & leases) | **Workaround** (Apple `XSym`/MF symlinks; Win disables R2L/R2R by default) | **Limited** (no native Unix mode without SMB3 POSIX / Apple `AAPL` extensions) | Configurable (macOS) / Insensitive default (Win) | **Very High** — full SMB2/3 + Apple `AAPL` server is complex | **Inferior to NFSv3 on macOS; disqualified on Win/Linux** |
| **Windows Cloud Files API (`CfApi`)** | N/A | N/A | **Yes** — built into Win 10 1709+ & Win 11 (Home & Pro), no admin required | **Excellent** — real local NTFS `MoveFileExW` / `FileRenameInfo` | **Excellent** — real local NTFS `LockFileEx` | **Conditional** — requires Windows Developer Mode for unprivileged creation | **No** — NTFS has no Unix `+x` (`git` uses `core.filemode=false`) | **Insensitive by default** (per-dir case sensitivity needs WSL/NTFS flag) | Medium-High — Rust sidecar (`cloud-filter` / `windows-rs`) or N-API addon | **Only zero-driver, zero-admin option on Windows** |
| **Windows ProjFS (`ProjectedFSLib`)** | N/A | N/A | **Disqualified** — optional feature `Client-ProjFS` disabled by default; requires Admin + possible reboot | Real NTFS once materialized | Real NTFS | Conditional (Dev Mode) | No | Insensitive default | Medium — C++/Rust Win32 bindings | **Disqualified (requires Admin enablement)** |
| **Linux FUSE3 (`fusermount3` + `/dev/fuse`)** | N/A (needs macFUSE kext or FUSE-T) | **Yes** — stock kernel `/dev/fuse` + SUID `fusermount3` on Ubuntu/Fedora/Debian | N/A (needs WinFsp driver) | **Excellent** — native POSIX `rename` / `renameat2` | **Excellent** — POSIX `flock`/`fcntl` locks | **Yes** (native) | **Yes** (native POSIX mode) | **Yes** (case-sensitive by default) | **Low-Medium** — bundled Rust (`fuser`) or Go (`go-fuse`) sidecar | **Clear winner for Linux** |
| **Linux GVFS (`gvfsd-fuse`)** | N/A | **Partial** — relies on FUSE internally; no custom user backends | N/A | **Poor** — `g_file_move` fallback breaks atomic swap | **No** — `flock` not implemented in `gvfsfusedaemon` | Backend-dependent | Backend-dependent | Backend-dependent | **Disqualified** — requires system-wide backend installation | **Disqualified (use FUSE3 directly)** |

---

## Packaging Baseline: How Winograd Desktop Ships Today

Understanding Electron packaging is essential because macOS App Sandbox and Windows MSIX Package Identity directly gate which OS filesystem APIs are callable. Inspecting [`scripts/build-desktop-artifact.ts`](../scripts/build-desktop-artifact.ts) shows Winograd Desktop's current targets:

- **macOS:** `dmg` (`arm64`, `x64`, `universal`) — Developer ID-signed, **not** Mac App Store sandboxed.
- **Windows:** `nsis` (`x64`, `arm64`) — **unpackaged** Win32 installer (not MSIX).
- **Linux:** `AppImage` (`x64`, `arm64`) — unsandboxed user executable.
- **Native sidecar precedent:** The desktop build pipeline already compiles and bundles a cross-platform Rust sidecar binary (`t3-resource-monitor` / `t3-resource-monitor.exe`), establishing bundled Rust sidecars as a supported distribution path in this repo.

---

## Detailed Evaluations

### 1. NFSv3 Loopback (`mount_nfs`)

#### (a) Stock-OS Zero-Driver / Zero-Admin Availability
- **macOS (Apple Silicon & Intel) — VIABLE (unprivileged, zero-driver):**
  Contrary to common Linux-derived folklore, macOS's XNU kernel explicitly allows **non-root users** to invoke `mount(2)` / `mount_nfs(8)` on stock macOS without `sudo` and without third-party kernel extensions, subject to three kernel-enforced rules verified directly in Apple's open-source kernel and NFS client:
  1. **Mountpoint ownership:** In XNU's `prepare_coveredvp()` ([`apple-oss-distributions/xnu` `bsd/vfs/vfs_syscalls.c` L2074–L2087](https://github.com/apple-oss-distributions/xnu/blob/main/bsd/vfs/vfs_syscalls.c#L2074-L2087)), non-root mounts succeed as long as the calling UID owns the target mountpoint directory (`va.va_uid == kauth_cred_getuid(...)`). Mounting under `/Volumes` fails for non-root because `/Volumes` is owned by `root`, whereas mounting onto a user-owned directory (e.g., `~/Winograd/mounts/<env>`) succeeds without elevation.
  2. **Automatic non-root flags:** In XNU's `mount_common()` ([`vfs_syscalls.c` L1271–L1280](https://github.com/apple-oss-distributions/xnu/blob/main/bsd/vfs/vfs_syscalls.c#L1271-L1280)), non-root mounts silently enforce `MNT_NOSUID | MNT_NODEV`, and only add `MNT_NOEXEC` if the underlying covered mountpoint already has `MNT_NOEXEC`. Scripts and binaries under a user's home directory mount remain executable.
  3. **No reserved source port:** In Apple's NFS kernel client ([`apple-oss-distributions/NFS` `kext/nfs_vfsops.c` L3310–L3313](https://github.com/apple-oss-distributions/NFS/blob/main/kext/nfs_vfsops.c#L3310-L3313)), privileged-port checking (`PRIV_NETINET_RESERVEDPORT`) only runs when `-o resvport` is specified. Omitting `resvport` (the default) lets `mount_nfs` connect to a loopback server listening on an unprivileged ephemeral TCP port (`-o port=<P>,mountport=<P>,tcp,vers=3`)—or even an `AF_LOCAL` Unix domain socket path ([`mount_nfs.c` L1600–L1622](https://github.com/apple-oss-distributions/NFS/blob/main/mount_nfs/mount_nfs.c#L1600-L1622)). Production precedent includes [`rclone nfsmount`](https://github.com/rclone/rclone/blob/master/cmd/nfsmount/nfsmount.go) (which defaults `sudo = false` on macOS) and [`FUSE-T`](https://github.com/macos-fuse-t/fuse-t).
  4. **Sandbox caveat:** Inside a Mac App Store [App Sandbox](https://developer.apple.com/documentation/security/app-sandbox), `mac_mount_check_mount()` blocks `mount(2)`. This works cleanly for Developer ID-signed DMG apps like Winograd Desktop, but would not work in a Mac App Store build.
- **Linux — DISQUALIFIED (requires root):**
  Linux's [`mount(8)`](https://man7.org/linux/man-pages/man8/mount.8.html) and [`nfs(5)`](https://man7.org/linux/man-pages/man5/nfs.5.html) require `root` (`CAP_SYS_ADMIN`) unless an administrator has pre-populated a matching `user` entry in `/etc/fstab`. Unprivileged desktop apps cannot arbitrarily mount loopback NFSv3 shares.
- **Windows 10/11 — DISQUALIFIED (missing on Home, admin optional feature on Pro):**
  Windows's inbox `Client for NFS` (`ServicesForNFS-ClientOnly`) is an optional feature **disabled by default** on Windows 10/11 Pro/Enterprise (requiring elevated Administrator enablement) and **completely absent from Windows 10/11 Home**.

#### (b) Developer-Tool Semantics (on macOS)
- **Atomic save-via-rename (VS Code, Cursor, Zed, JetBrains, git):** Strong. [RFC 1813 §3.3.14 (`NFSPROC3_RENAME`)](https://datatracker.ietf.org/doc/html/rfc1813) specifies atomic within-filesystem rename with target replacement. The local NFS server sidecar can translate this directly into a remote atomic rename (or stage locally and flush atomically).
- **File locking (`flock` / `fcntl`):** Critical configuration nuance documented in Apple's [`mount_nfs(8)`](https://github.com/apple-oss-distributions/NFS/blob/main/mount_nfs/mount_nfs.8#L387-L408):
  - Default NFSv3 locking expects `rpc.lockd` / `rpc.statd` (NLM); without them, mounts fail with `EPROGUNAVAIL` or hang ([`mount_nfs.c` L697–L701](https://github.com/apple-oss-distributions/NFS/blob/main/mount_nfs/mount_nfs.c#L697-L701)).
  - **`-o nolocks` returns `ENOTSUP` for every lock call**, which breaks tools that rely on advisory locks (SQLite, Cargo, some JetBrains/git lock helpers).
  - **`-o locallocks`** performs all `flock`/`fcntl` locking locally in macOS's VFS layer without requiring NLM on the server—making local IDE/tool locks work reliably (while acknowledging locks are not coordinated with other remote hosts).
- **Symlinks:** Native via RFC 1813 `SYMLINK` and `READLINK` procedures.
- **Executable bits (`+x`):** Native via RFC 1813 `mode3` in `GETATTR`/`SETATTR`/`CREATE`.
- **Case sensitivity:** macOS's NFS client queries `PATHCONF` and propagates `NFS_FATTR_CASE_INSENSITIVE` / `NFS_FATTR_CASE_PRESERVING` directly into `VOL_CAP_FMT_CASE_SENSITIVE` ([`nfs_vfsops.c` L911–L922](https://github.com/apple-oss-distributions/NFS/blob/main/kext/nfs_vfsops.c#L911-L922)), so a remote Linux workspace can be exposed cleanly as case-sensitive even on a case-insensitive APFS host!

#### (c) Electron Integration Feasibility
- **Sidecar required:** Pure Node/TS NFSv3 servers are immature; the proven approach is a **bundled Rust or Go sidecar** managed by Electron main:
  - Rust: [`huggingface/nfsserve`](https://github.com/huggingface/nfsserve) ([docs.rs](https://docs.rs/nfsserve/latest/nfsserve/)), which already implements RFC 1813 NFSv3 + MOUNT over TCP.
  - Go: [`willscott/go-nfs`](https://github.com/willscott/go-nfs) (used by [`rclone serve nfs`](https://github.com/rclone/rclone/blob/master/cmd/serve/nfs/nfs.go)).
- **Lifecycle:** Electron spawns the sidecar bound to `127.0.0.1:0` (ephemeral loopback port), receives the port, invokes `mount_nfs -o vers=3,tcp,port=<P>,mountport=<P>,locallocks,soft,intr,deadtimeout=15,nfc,nobrowse 127.0.0.1:/ <mountpoint>`, and unmounts on exit via `diskutil unmount force <mountpoint>` (matching [`rclone/cmd/nfsmount/nfsmount.go`](https://github.com/rclone/rclone/blob/master/cmd/nfsmount/nfsmount.go#L116-L119)).
- **Signing:** No special Apple entitlements, provisioning profiles, or `.appex` bundles required under Developer ID signing.

#### (d) Real-World Pitfalls
- **Finder `.DS_Store`, Spotlight indexing, and AppleDouble `._*` storms:**
  - Apple's NFS client aggressively probes for `._<filename>` AppleDouble xattr sidecar files ([`nfs_vnops.c` L6577, L7322–L7339](https://github.com/apple-oss-distributions/NFS/blob/main/kext/nfs_vnops.c#L7322-L7339)). The NFS server should fast-path/reject or virtually absorb `._*` and `.DS_Store` (and return a virtual `.metadata_never_index` file + mount with `-o nobrowse` so Finder/Spotlight don't crawl the remote repo over the tunnel).
- **Uninterruptible kernel hangs if the sidecar crashes:** By default, NFS mounts are `hard` and hang processes in uninterruptible sleep (`D`-state) when the server vanishes ([`mount_nfs.8`](https://github.com/apple-oss-distributions/NFS/blob/main/mount_nfs/mount_nfs.8#L102-L108)). Always pass `-o soft,intr,deadtimeout=<seconds>` so macOS forcibly tears down a dead mount instead of freezing editors/terminals.
- **Unicode normalization (NFD vs NFC):** macOS callers frequently send decomposed (NFD) filenames while Linux remotes store NFC; passing `-o nfc` ([`mount_nfs.8` L513–L516](https://github.com/apple-oss-distributions/NFS/blob/main/mount_nfs/mount_nfs.8#L513-L516)) normalizes names to NFC on the wire.
- **No authentication on loopback NFSv3:** Any local process owned by any user on the same machine can connect to `127.0.0.1:<port>` ([`rclone/cmd/serve/nfs/nfs.go` L153–L156](https://github.com/rclone/rclone/blob/master/cmd/serve/nfs/nfs.go#L153-L156)); on single-user laptops this is low risk, or can be hardened via Apple's `AF_LOCAL` Unix socket support (`chmod 0700` parent directory) if validated on target macOS versions.
- **macOS Privacy prompt:** Accessing network-typed mounts from third-party apps (e.g., VS Code, Finder) may trigger macOS's *Privacy & Security → Files and Folders → Network Volumes* TCC prompt (observed in [`macos-fuse-t/fuse-t`](https://github.com/macos-fuse-t/fuse-t)).
- **Write caching & latency:** NFSv3 is chatty (`LOOKUP`, `GETATTR`, `ACCESS`, `READDIRPLUS`) and sends small synchronous writes unless the sidecar implements a local write-back/metadata cache (just as `rclone` requires `--vfs-cache-mode full` for reliable writes).

---

### 2. macOS File Provider (`NSFileProviderReplicatedExtension`)

#### (a) Stock-OS Zero-Driver / Zero-Admin Availability
- **macOS 11+ (Apple Silicon & Intel) — VIABLE (built-in, Apple-blessed, App-Sandbox compatible):**
  [`NSFileProviderReplicatedExtension`](https://developer.apple.com/documentation/fileprovider/nsfileproviderreplicatedextension) ships in every stock macOS 11+ install (used by iCloud Drive, Dropbox, OneDrive, Google Drive). Zero kexts, zero admin privileges, and works even inside the Mac App Store [App Sandbox](https://developer.apple.com/documentation/security/app-sandbox).
- **Fixed mount path:** Apple's `fileproviderd` controls the local tree under `~/Library/CloudStorage/<Provider>-<Domain>` ([Synchronizing files using File Provider extensions](https://developer.apple.com/documentation/fileprovider/synchronizing-files-using-file-provider-extensions)). Applications cannot choose arbitrary paths (such as `~/projects/<repo>`).
- *(Emerging macOS alternative — **FSKit**):* Apple introduced [`FSKit`](https://developer.apple.com/documentation/fskit) (`FSFileSystem`) in macOS 15.4 as a user-space filesystem extension framework, but its macOS 15.4+ minimum OS requirement, App Extension packaging model, and current maturity make it unsuitable as a primary target for general macOS users today.

#### (b) Developer-Tool Semantics
- **Atomic save-via-rename:** Mediated asynchronously by `fileproviderd`, which translates local POSIX / `NSFileManager.replaceItem` writes into `createItem`, `modifyItem`, and `deleteItem` callbacks on the extension ([`NSFileProviderReplicatedExtension`](https://developer.apple.com/documentation/fileprovider/nsfileproviderreplicatedextension)). Rapid temp-file creation/swap/delete loops (VS Code, JetBrains Safe Write, `git` `.lock` files, `cargo`/`node_modules` builds) frequently trigger sync queue backpressure, version-conflict retries, and race conditions when items transition between materialized and dataless states.
- **File locking:** Local `flock`/`fcntl` hits the materialized APFS inode locally; File Provider has no protocol hook to propagate POSIX advisory locks to a remote server.
- **Symlinks:** Supported via [`NSFileProviderItemProtocol.symlinkTargetPath`](https://developer.apple.com/documentation/fileprovider/nsfileprovideritemprotocol/symlinktargetpath) (`UTType.symbolicLink`).
- **Executable bits (`+x`):** Partially supported via [`NSFileProviderFileSystemFlags`](https://developer.apple.com/documentation/fileprovider/nsfileproviderfilesystemflags) (`.userReadable`, `.userWritable`, `.userExecutable`), but full POSIX group/other mode bits and special bits are not modeled.
- **Case sensitivity (major dev-tool flaw):** `fileproviderd` enforces case-insensitive filename collision checks and automatically renames ("bounces") colliding entries even when the remote filesystem is case-sensitive Linux. This corrupts Git repositories containing case-variant filenames.

#### (c) Electron Integration Feasibility
- **Very high engineering & build complexity:**
  - Cannot be written in Node/TS—must be a native **Swift/Objective-C App Extension** (`PlugIns/WinogradFileProvider.appex`) embedded inside the Electron `.app` bundle.
  - Both the `.appex` and its host app require matching code signing, [`com.apple.security.app-sandbox`](https://developer.apple.com/documentation/security/app-sandbox) on the extension, `com.apple.security.application-groups` for shared container/IPC, and an Apple provisioning profile (non-trivial in Electron Builder pipelines; see [Electron Code Signing](https://www.electronjs.org/docs/latest/tutorial/code-signing)).
  - Domain registration via [`NSFileProviderManager`](https://developer.apple.com/documentation/fileprovider/nsfileprovidermanager) / [`NSFileProviderDomain`](https://developer.apple.com/documentation/fileprovider/nsfileproviderdomain) is notoriously sensitive to bundle location (often failing with `NSFileProviderErrorDomain` when launched outside `/Applications` during development).
  - Requires an XPC or Unix-socket bridge between the sandboxed `.appex` and Electron main.

#### (d) Real-World Pitfalls
- **Spotlight indexing of the working set** happens automatically by design; exposing large repos (`node_modules`, `.git/objects`) in the working set causes heavy enumeration/hydration pressure.
- **No arbitrary mount paths** (`~/Library/CloudStorage/...` only).
- **Poor fit for ephemeral dev workspaces & build trees:** Designed for cloud document drives (PDFs, Office docs), not high-churn compiler outputs, `git` packfiles, or `npm install`.

---

### 3. WebDAV (`mount_webdav`, Windows `WebClient`, Linux GVFS `dav://`)

#### (a) Stock-OS Zero-Driver / Zero-Admin Availability
- **Windows 10/11 — DISQUALIFIED:**
  - Microsoft formally **deprecated the WebClient (WebDAV) service in November 2023** ([Deprecated features in the Windows client](https://learn.microsoft.com/en-us/windows/whats-new/deprecated-features): *"The Webclient (WebDAV) service is deprecated. The Webclient service isn't started by default in Windows."*).
  - Because the `WebClient` service is **not running by default**, mapping a WebDAV share on a stock Windows machine often fails unless the service is started/configured.
- **macOS — Technically unprivileged, but semantically broken:** [`mount_webdav(8)`](https://github.com/apple-oss-distributions/webdavfs/blob/main/mount.tproj/mount_webdav.8) runs unprivileged on a user-owned mountpoint and supports custom ports (`http://127.0.0.1:<port>/`).
- **Linux — Only via GVFS (`gvfsd-dav` + `gvfsd-fuse`):** Depends on FUSE under the hood anyway, with worse semantics than direct FUSE3.

#### (b) Developer-Tool Semantics — Disqualifying Gaps
- **No symlinks:** [RFC 4918 (WebDAV)](https://datatracker.ietf.org/doc/html/rfc4918) defines no symbolic link resource type. Apple's [`webdav_vnops.c` (`webdav_vnodeop_entries`, L4514–L4540)](https://github.com/apple-oss-distributions/webdavfs/blob/main/webdav_fs.kextproj/webdav_fs.kmodproj/webdav_vnops.c#L4514-L4540) omits `vnop_symlink_desc`, `vnop_readlink_desc`, and `vnop_link_desc` completely—every symlink call fails with `ENOTSUP`.
- **No executable bits or POSIX permissions:** Apple's [`mount_webdav(8)` L60–L61](https://github.com/apple-oss-distributions/webdavfs/blob/main/mount.tproj/mount_webdav.8#L60-L61) states explicitly: *"The user and group IDs for all files and directories are set to unknown, and the permissions default to read, write and execute for user, group and other."*
- **Write locking trap on macOS:** [`mount_webdav(8)` L76–L79](https://github.com/apple-oss-distributions/webdavfs/blob/main/mount.tproj/mount_webdav.8#L76-L79) forces any Class 1 WebDAV server (without RFC 4918 `LOCK`/`UNLOCK`) to mount **read-only**.
- **Atomic save-via-rename & performance:** Every file save triggers full-file HTTP `PUT` + `LOCK`/`UNLOCK` + `PROPFIND` + `MOVE` round-trips; random-access I/O (such as SQLite or Git packfiles) forces downloading and re-uploading whole files.

#### (c) Electron Integration & (d) Real-World Pitfalls
- While an HTTP/WebDAV server is trivial to run in pure Node/TS, **Windows `WebClient` pitfalls alone are fatal**:
  - **50 MB default file size limit (`FileSizeLimitInBytes = 50000000`):** Accessing any file >50 MB fails with `0x800700DF` unless an administrator edits `HKLM\SYSTEM\CurrentControlSet\Services\WebClient\Parameters\FileSizeLimitInBytes` ([Microsoft Learn: Cannot access WebDAV web folder](https://learn.microsoft.com/en-us/troubleshoot/windows-client/networking/cannot-access-webdav-web-folder)). Even after admin registry modification, it is a 32-bit `DWORD` hard-capped at **4 GB − 1 byte** (`4294967295`).
  - **HTTP Basic Auth blocked by default:** `BasicAuthLevel` defaults to `1` (SSL/HTTPS only), rejecting Basic Auth over `http://127.0.0.1` unless edited in `HKLM` ([Microsoft Learn: Using the WebDAV Redirector](https://learn.microsoft.com/en-us/iis/publish/using-webdav/using-the-webdav-redirector)).
  - **Severe slowness** from WPAD auto-proxy discovery timeouts and single-file HTTP serialization.

---

### 4. SMB Loopback (`mount_smbfs`, Windows SMB Client, Linux `mount.cifs` / `gvfs-smb`)

#### (a) Stock-OS Zero-Driver / Zero-Admin Availability
- **Windows 10/11 — DISQUALIFIED (Port 445 conflict & Admin requirement):**
  - Windows's built-in `LanmanServer` (`Server` service) binds **TCP port 445** at boot; an unprivileged user-space process cannot bind port 445 on localhost.
  - Windows 10 and Windows 11 through 23H2 hard-code the SMB client to TCP port 445.
  - While **Windows 11 24H2** added alternative TCP port support (`New-SmbMapping -TcpPort` / `NET USE /TCPPORT`), [Microsoft Learn: Configure SMB alternative ports](https://learn.microsoft.com/en-us/windows-server/storage/file-server/smb-ports) and [`New-SmbMapping`](https://learn.microsoft.com/en-us/powershell/module/smbshare/new-smbmapping) confirm two blockers: it requires **Windows 11 24H2 or later** (excluding Windows 10 and older Windows 11) and requires running as **Administrator**.
- **Linux — DISQUALIFIED (requires root):**
  [`mount.cifs(8)`](https://man7.org/linux/man-pages/man8/mount.cifs.8.html) requires `root` / `CAP_SYS_ADMIN` (unprivileged `gvfs-smb` delegates to `gvfsd-fuse` with degraded POSIX semantics).
- **macOS — VIABLE (unprivileged, custom port), but heavier than NFSv3:**
  [`mount_smbfs(8)`](https://github.com/apple-oss-distributions/smb/blob/main/mount_smbfs/mount_smbfs.8) runs unprivileged onto a user-owned mountpoint and accepts custom ports (`//user@127.0.0.1:<port>/share`).

#### (b) Developer-Tool Semantics
- **Atomic save-via-rename:** SMB2/3 supports `FileRenameInformation` with `ReplaceIfExists`, though Windows/SMB share-mode locking (`FILE_SHARE_DELETE`) causes classic "rename over open file" failures if any process holds a handle without `FILE_SHARE_DELETE`.
- **Symlinks:**
  - On **Windows**, remote-to-local (`R2L`) and remote-to-remote (`R2R`) symlink evaluation over SMB is **disabled by default** for security ([Microsoft Learn: `fsutil behavior`](https://learn.microsoft.com/en-us/windows-server/administration/windows-commands/fsutil-behavior)).
  - On **macOS**, Apple's [`smbfs_vnops.c` (`smbfs_vnop_symlink`, L4935–L4966)](https://github.com/apple-oss-distributions/smb/blob/main/kernel/smbfs/smbfs_vnops.c#L4935-L4966) supports symlinks either via Minshall+French (`XSym`) pseudo-files or SMB2 reparse points, requiring explicit server-side translation.
- **Executable bits & POSIX metadata:** Standard SMB2/3 has no native Unix mode bits unless the server implements either SMB3.1.1 POSIX Extensions or Apple's proprietary `AAPL` create-context extensions ([`smbfs_smb_2.c` L1843, L1980–L1987](https://github.com/apple-oss-distributions/smb/blob/main/kernel/smbfs/smbfs_smb_2.c#L1838-L1988)).

#### (c) Electron Integration & (d) Real-World Pitfalls
- Implementing a conformant SMB2/3 server (dialect negotiation, NTLM/SPNEGO auth, leases/oplocks, compound requests, credit accounting, Apple `AAPL` create contexts) in a bundled sidecar is an order of magnitude more complex than NFSv3, with no mature embeddable open-source Rust/Go/Node SMB2/3 server library comparable to `nfsserve` or `fuser`.
- On macOS, SMB still suffers from `.DS_Store`, Spotlight, AppleDouble/named streams (`-o nostreams`), and `nobrowse` requirements—without delivering any platform reach beyond macOS.

---

### 5. Windows Cloud Files API (`CfApi`) & Projected File System (`ProjFS`)

#### 5A. Windows Cloud Files API (`CfApi` / `cldapi.dll` + inbox `cldflt.sys`)

##### (a) Stock-OS Zero-Driver / Zero-Admin Availability
- **Windows 10 (1709+) & Windows 11 (Home & Pro) — VIABLE (zero-driver, zero-admin):**
  Built into the OS via the inbox `cldflt.sys` minifilter and user-mode `cldapi.dll` ([Cloud Files API Portal](https://learn.microsoft.com/en-us/windows/win32/cfapi/cloud-files-api-portal); [Build a Cloud Sync Engine](https://learn.microsoft.com/en-us/windows/win32/cfapi/build-a-cloud-file-sync-engine)).
- **No Administrator privileges required:** Per Microsoft's [`CfRegisterSyncRoot` documentation](https://learn.microsoft.com/en-us/windows/win32/api/cfapi/nf-cfapi-cfregistersyncroot), the calling process only needs `WRITE_DATA` or `WRITE_DAC` access to the target local NTFS directory (e.g., `%LOCALAPPDATA%\Winograd\workspaces\...`).
- **Unpackaged Win32 vs MSIX nuance:**
  - Winograd Desktop currently ships via an unpackaged NSIS installer. The low-level Win32 API (`CfRegisterSyncRoot` / `CfConnectSyncRoot` / `CfUnregisterSyncRoot`) works directly from unpackaged Win32 executables without MSIX package identity.
  - Richer Windows Explorer sidebar integration via WinRT [`StorageProviderSyncRootManager`](https://learn.microsoft.com/en-us/uwp/api/windows.storage.provider.storageprovidersyncrootmanager) generally expects Package Identity—achievable either via MSIX or a [sparse package / package with external location](https://learn.microsoft.com/en-us/windows/apps/desktop/modernize/grant-identity-to-nonpackaged-apps)—and requires explicit `Unregister` during uninstall for unpackaged apps.

##### (b) Developer-Tool Semantics
- **Key architectural distinction:** `CfApi` is a **placeholder-hydration sync engine backed by a real local NTFS directory**, not an intercepting VFS for every syscall. Directories and files start as zero-byte NTFS reparse-point placeholders ([Reparse Points](https://learn.microsoft.com/en-us/windows/win32/fileio/reparse-points)). When an editor opens a placeholder, `cldflt.sys` pauses the I/O and invokes `CF_CALLBACK_TYPE_FETCH_DATA` (or `CF_CALLBACK_TYPE_FETCH_PLACEHOLDERS` for lazy directory population) ([`CF_CALLBACK_TYPE`](https://learn.microsoft.com/en-us/windows/win32/api/cfapi/ne-cfapi-cf_callback_type)).
- **Atomic save-via-rename & file locking:** **Excellent.** Once hydrated (or created locally), reads, writes, atomic renames (`MoveFileExW` / `SetFileInformationByHandle`), `LockFileEx`, `mmap`, and `ReadDirectoryChangesW` run directly on **real NTFS** at native disk speed.
- **Upload / sync-back complexity:** Because writes land directly on local NTFS, the provider must upload changes back asynchronously using a combination of `CF_CALLBACK_TYPE_NOTIFY_RENAME`, `CF_CALLBACK_TYPE_NOTIFY_DELETE`, `CF_CALLBACK_TYPE_NOTIFY_FILE_CLOSE_COMPLETION` ([`CF_CALLBACK_TYPE`](https://learn.microsoft.com/en-us/windows/win32/api/cfapi/ne-cfapi-cf_callback_type)), and a directory watcher / NTFS USN journal—which is architecturally very close to a lazy-hydrating shadow mirror.
- **Windows/NTFS POSIX caveats (shared with any Windows local folder):**
  - **Executable bits:** NTFS has no Unix `+x` bit; Git on Windows disables `core.filemode` by default ([`git-config`](https://git-scm.com/docs/git-config)). Sync-back must preserve remote `+x` bits rather than clobbering them.
  - **Symlinks:** Unprivileged `CreateSymbolicLinkW` with `SYMBOLIC_LINK_FLAG_ALLOW_UNPRIVILEGED_CREATE` requires **Windows Developer Mode** enabled; otherwise it fails with `ERROR_PRIVILEGE_NOT_HELD` ([`CreateSymbolicLinkW`](https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-createsymboliclinkw)).
  - **Case sensitivity:** NTFS is case-insensitive by default. Per-directory case sensitivity exists on NTFS (`fsutil file setCaseSensitiveInfo`), but Microsoft documents that it requires Windows Subsystem for Linux (WSL) enabled or elevated configuration ([Microsoft Learn: Adjust case sensitivity](https://learn.microsoft.com/en-us/windows/wsl/case-sensitivity)).

##### (c) Electron Integration & (d) Real-World Pitfalls
- **Integration:** Best implemented in a bundled Rust sidecar using [`cloud-filter`](https://docs.rs/cloud-filter/latest/cloud_filter/) / `windows-rs` (`cldapi.dll`)—see Microsoft's reference [`CloudMirror` sample](https://github.com/microsoft/Windows-classic-samples/tree/main/Samples/CloudMirror)—or a Node N-API addon.
- **Pitfalls:**
  - **NTFS-only:** Sync roots cannot be placed on FAT32/exFAT/network drives.
  - **Hydration storms from indexing/AV/scanners:** Windows Search Indexer, Windows Defender, or `git status` reading every file in a repo will synchronously hydrate placeholders unless directory metadata (`mtime`/size) is populated accurately and `.gitignore`/hydration policies are tuned carefully.
  - **Enterprise EDR telemetry:** Unprivileged calls to `CfRegisterSyncRoot` are actively monitored by EDR products as a persistence/evasion vector; code-signing the sidecar with an Authenticode certificate is essential.
  - **Orphaned sync roots:** If the app is deleted without calling `CfUnregisterSyncRoot`, stale placeholders remain on disk and fail to open with cloud-provider errors.

#### 5B. Windows Projected File System (`ProjFS` / `ProjectedFSLib.dll`)
- **DISQUALIFIED as zero-admin:** Although built into Windows 10 1809+ and Windows 11 ([Projected File System](https://learn.microsoft.com/en-us/windows/win32/projfs/projected-file-system)), `ProjFS` ships as an **optional Windows feature disabled by default**. Enabling it requires elevated Administrator privileges (`Enable-WindowsOptionalFeature -Online -FeatureName Client-ProjFS -NoRestart`) and may require a system reboot ([Enabling Windows Projected File System](https://learn.microsoft.com/en-us/windows/win32/projfs/enabling-windows-projected-file-system)).

---

### 6. Linux Unprivileged FUSE3 (`fusermount3`), GVFS, and NFS

#### 6A. Linux Unprivileged FUSE3 (`fusermount3` + `/dev/fuse`) — Clear Winner on Linux

##### (a) Stock-OS Zero-Driver / Zero-Admin Availability
- **Desktop Linux — VIABLE (zero-driver, zero-admin):**
  - The FUSE kernel module (`fuse.ko`, exposing `/dev/fuse`) is built into mainline Linux kernels ([Linux Kernel FUSE docs](https://docs.kernel.org/filesystems/fuse/fuse.html)).
  - Unprivileged mounting works out of the box via the setuid-root `fusermount3` helper ([`fusermount3(1)`](https://man7.org/linux/man-pages/man1/fusermount3.1.html), [`libfuse/util/fusermount.c`](https://github.com/libfuse/libfuse/blob/master/util/fusermount.c#L830-L925)), which enforces `MS_NOSUID | MS_NODEV` and opens `/dev/fuse` on the user's behalf.
  - Stock **Ubuntu Desktop (22.04/24.04)**, **Fedora Workstation**, **Debian Desktop**, and **Arch** ship `fuse3` / `fusermount3` by default (notably, Ubuntu 22.04+ dropped legacy `libfuse2`, **not** `fuse3`—which is required by `gvfs`, Flatpak portals, and desktop tooling).
  - Inside unprivileged user namespaces (Linux 4.18+), the kernel also supports direct unprivileged `mount -t fuse` without `fusermount3`.

##### (b) Developer-Tool Semantics
- **Atomic save-via-rename:** Full native POSIX `rename()` and `renameat2()` (`RENAME_NOREPLACE`, `RENAME_EXCHANGE`).
- **File locking:** Full POSIX `flock()` and `fcntl()` advisory locking (handled locally by the kernel by default, or optionally forwarded to userspace via `FUSE_POSIX_LOCKS` / `FUSE_FLOCK_LOCKS`).
- **Symlinks, executable bits, case sensitivity:** 100% native Linux POSIX fidelity (`symlink`, `readlink`, `chmod`, arbitrary mode bits, exact byte-for-byte case-sensitive paths).
- **Performance & `mmap`:** Modern kernel FUSE supports page-cache reads, writable `mmap`, and write-back caching (`FUSE_WRITEBACK_CACHE`; see [Linux Kernel FUSE I/O Modes](https://docs.kernel.org/filesystems/fuse/fuse-io.html)), making Git packfiles and editor I/O fast when paired with local caching.

##### (c) Electron Integration Feasibility
- **Bundled Rust or Go sidecar (strongly recommended over Node native addons):**
  - Rust's [`fuser`](https://github.com/cberner/fuser) ([docs.rs](https://docs.rs/fuser/latest/fuser/)) speaks the kernel FUSE protocol directly over `/dev/fuse` and invokes `fusermount3` automatically—**no dynamic `libfuse3.so` runtime dependency needed**, making it ideal for Electron AppImages across distros.
  - **Avoid Node `fuse-native`:** Legacy Node FUSE bindings link against `libfuse2`, which is absent by default on Ubuntu 22.04+ and 24.04+.

##### (d) Real-World Pitfalls
- **Single-user visibility (`allow_other` restriction):** Unprivileged mounts are visible only to the mounting UID unless an admin enables `user_allow_other` in `/etc/fuse.conf` ([`libfuse/util/fusermount.c` L867–L876](https://github.com/libfuse/libfuse/blob/master/util/fusermount.c#L867-L876), [Kernel FUSE docs](https://docs.kernel.org/filesystems/fuse/fuse.html)). Single-user desktop editors (VS Code, Cursor, Zed, JetBrains, terminals) run as the same UID and work seamlessly; root-owned processes or differently mapped container UIDs cannot traverse the mount.
- **Stale mounts after daemon crash:** If the FUSE daemon is `SIGKILL`ed without clean unmount, the mountpoint returns `ENOTCONN` (*"Transport endpoint is not connected"*) until cleaned up with `fusermount3 -uz <mountpoint>` (or aborted via `/sys/fs/fuse/connections/<id>/abort`). Electron main must run cleanup on startup and exit.
- **AppImage nested FUSE note:** Winograd Desktop ships as an AppImage (which itself uses FUSE to mount the `.AppImage` bundle), so spawning a child FUSE3 mount requires cleanly pointing at the host's `/usr/bin/fusermount3` outside the AppImage's `APPDIR` if `PATH` is modified.

#### 6B. Linux GVFS (`gvfsd-fuse`) & Linux NFS
- **GVFS (`gvfsd-fuse`) — DISQUALIFIED:**
  - `gvfsd-fuse` is itself a FUSE daemon bridging GNOME's GIO backends into `$XDG_RUNTIME_DIR/gvfs` ([`GNOME/gvfs` `client/gvfsfusedaemon.c`](https://gitlab.gnome.org/GNOME/gvfs/-/blob/master/client/gvfsfusedaemon.c)).
  - It cannot host a custom zero-install Winograd backend (GVFS mounts require `.mount` descriptors in system directories), omits `flock`/xattr operations in its `fuse_operations` table ([`gvfsfusedaemon.c` L2510–L2546](https://gitlab.gnome.org/GNOME/gvfs/-/blob/master/client/gvfsfusedaemon.c#L2510-L2546)), and implements `vfs_rename` via `g_file_move` ([`gvfsfusedaemon.c` L1655–L1685](https://gitlab.gnome.org/GNOME/gvfs/-/blob/master/client/gvfsfusedaemon.c#L1655-L1685)), breaking atomic rename and `mmap` expectations for Git and IDEs.
  - Because `gvfsd-fuse` already requires `/dev/fuse` + `fusermount3`, targeting FUSE3 directly is strictly superior.
- **Linux NFS (`mount.nfs`) — DISQUALIFIED:** Requires `root` / `CAP_SYS_ADMIN` ([`mount(8)`](https://man7.org/linux/man-pages/man8/mount.8.html)).

---

## Architectural Synthesis for Winograd Desktop (Input to `#9`)

1. **Zero-driver virtual mounting is inherently a 3-backend problem:**
   - **macOS:** Loopback NFSv3 (`mount_nfs`, unprivileged, unsandboxed DMG) — *or* `NSFileProviderReplicatedExtension` (heavy, poor dev-tool UX).
   - **Linux:** Unprivileged FUSE3 (`fusermount3` + `/dev/fuse`).
   - **Windows:** Cloud Files API (`CfApi` / `cldapi.dll`).
2. **A single bundled Rust sidecar can host all three OS adapters** (`nfsserve` on macOS, `fuser` on Linux, `cloud-filter`/`windows-rs` on Windows), reusing Winograd Desktop's existing Rust sidecar build pipeline (`scripts/build-desktop-artifact.ts`) and sharing a single transport/caching core over Winograd's WebSocket/RPC channel.
3. **Important convergence with shadow-mirror / hybrid designs (`#9`):**
   - Windows `CfApi` (and macOS File Provider) *already* store materialized files on the local disk and require bidirectional sync-back (watcher + conflict/debounce handling).
   - Even loopback NFSv3 on macOS and FUSE3 on Linux require a local VFS disk/metadata cache (à la `rclone --vfs-cache-mode full`) to make `git status`, `ripgrep`, TypeScript language servers, and atomic saves fast and resilient to tunnel latency.
   - Therefore, `#9` should weigh whether the added per-OS complexity of maintaining **3 native VFS adapters** (NFSv3 + FUSE3 + `CfApi`) is justified over a **local shadow mirror** (one cross-platform sync engine on real APFS/ext4/NTFS) or a **hybrid** (lazy on-demand hydration via NFSv3/FUSE3/`CfApi` for huge repos vs shadow mirror for active workspaces).

---

## Primary Sources Cited

- **Apple XNU Kernel (`vfs_syscalls.c`):** [Non-root mount flags (`mount_common`)](https://github.com/apple-oss-distributions/xnu/blob/main/bsd/vfs/vfs_syscalls.c#L1271-L1280) and [mountpoint ownership check (`prepare_coveredvp`)](https://github.com/apple-oss-distributions/xnu/blob/main/bsd/vfs/vfs_syscalls.c#L2074-L2087)
- **Apple NFS Client (`apple-oss-distributions/NFS`):** [`mount_nfs.8`](https://github.com/apple-oss-distributions/NFS/blob/main/mount_nfs/mount_nfs.8), [`mount_nfs.c`](https://github.com/apple-oss-distributions/NFS/blob/main/mount_nfs/mount_nfs.c), [`kext/nfs_vfsops.c`](https://github.com/apple-oss-distributions/NFS/blob/main/kext/nfs_vfsops.c), [`kext/nfs_vnops.c`](https://github.com/apple-oss-distributions/NFS/blob/main/kext/nfs_vnops.c)
- **Apple WebDAV & SMB Clients:** [`mount_webdav.8`](https://github.com/apple-oss-distributions/webdavfs/blob/main/mount.tproj/mount_webdav.8), [`webdav_vnops.c`](https://github.com/apple-oss-distributions/webdavfs/blob/main/webdav_fs.kextproj/webdav_fs.kmodproj/webdav_vnops.c#L4514-L4540), [`mount_smbfs.8`](https://github.com/apple-oss-distributions/smb/blob/main/mount_smbfs/mount_smbfs.8), [`smbfs_vnops.c`](https://github.com/apple-oss-distributions/smb/blob/main/kernel/smbfs/smbfs_vnops.c#L4935-L4966), [`smbfs_smb_2.c`](https://github.com/apple-oss-distributions/smb/blob/main/kernel/smbfs/smbfs_smb_2.c#L1838-L1988)
- **Apple Developer Documentation:** [`NSFileProviderReplicatedExtension`](https://developer.apple.com/documentation/fileprovider/nsfileproviderreplicatedextension), [Synchronizing files using File Provider extensions](https://developer.apple.com/documentation/fileprovider/synchronizing-files-using-file-provider-extensions), [`NSFileProviderManager`](https://developer.apple.com/documentation/fileprovider/nsfileprovidermanager), [`NSFileProviderDomain`](https://developer.apple.com/documentation/fileprovider/nsfileproviderdomain), [`NSFileProviderFileSystemFlags`](https://developer.apple.com/documentation/fileprovider/nsfileproviderfilesystemflags), [`NSFileProviderItemProtocol.symlinkTargetPath`](https://developer.apple.com/documentation/fileprovider/nsfileprovideritemprotocol/symlinktargetpath), [App Sandbox](https://developer.apple.com/documentation/security/app-sandbox), [`FSKit` / `FSFileSystem`](https://developer.apple.com/documentation/fskit/fsfilesystem)
- **Microsoft Learn:** [Cloud Files API Portal](https://learn.microsoft.com/en-us/windows/win32/cfapi/cloud-files-api-portal), [Build a Cloud Sync Engine](https://learn.microsoft.com/en-us/windows/win32/cfapi/build-a-cloud-file-sync-engine), [`CfRegisterSyncRoot`](https://learn.microsoft.com/en-us/windows/win32/api/cfapi/nf-cfapi-cfregistersyncroot), [`CF_CALLBACK_TYPE`](https://learn.microsoft.com/en-us/windows/win32/api/cfapi/ne-cfapi-cf_callback_type), [`StorageProviderSyncRootManager`](https://learn.microsoft.com/en-us/uwp/api/windows.storage.provider.storageprovidersyncrootmanager), [Grant package identity to unpackaged apps](https://learn.microsoft.com/en-us/windows/apps/desktop/modernize/grant-identity-to-nonpackaged-apps), [CloudMirror Sample](https://github.com/microsoft/Windows-classic-samples/tree/main/Samples/CloudMirror), [Windows Projected File System (`ProjFS`)](https://learn.microsoft.com/en-us/windows/win32/projfs/projected-file-system), [Enabling ProjFS](https://learn.microsoft.com/en-us/windows/win32/projfs/enabling-windows-projected-file-system), [Deprecated features in the Windows client (WebClient)](https://learn.microsoft.com/en-us/windows/whats-new/deprecated-features), [WebDAV 50 MB / `FileSizeLimitInBytes`](https://learn.microsoft.com/en-us/troubleshoot/windows-client/networking/cannot-access-webdav-web-folder), [WebDAV Redirector (`BasicAuthLevel`)](https://learn.microsoft.com/en-us/iis/publish/using-webdav/using-the-webdav-redirector), [Configure SMB alternative ports](https://learn.microsoft.com/en-us/windows-server/storage/file-server/smb-ports), [`New-SmbMapping`](https://learn.microsoft.com/en-us/powershell/module/smbshare/new-smbmapping), [`fsutil behavior` (`SymlinkEvaluation`)](https://learn.microsoft.com/en-us/windows-server/administration/windows-commands/fsutil-behavior), [`CreateSymbolicLinkW`](https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-createsymboliclinkw), [NTFS Case Sensitivity](https://learn.microsoft.com/en-us/windows/wsl/case-sensitivity), [Reparse Points](https://learn.microsoft.com/en-us/windows/win32/fileio/reparse-points)
- **Linux Kernel, FUSE3 & GVFS:** [Linux Kernel FUSE Documentation](https://docs.kernel.org/filesystems/fuse/fuse.html), [Linux Kernel FUSE I/O Modes](https://docs.kernel.org/filesystems/fuse/fuse-io.html), [`libfuse/util/fusermount.c`](https://github.com/libfuse/libfuse/blob/master/util/fusermount.c), [`fusermount3(1)`](https://man7.org/linux/man-pages/man1/fusermount3.1.html), [`mount(8)`](https://man7.org/linux/man-pages/man8/mount.8.html), [`nfs(5)`](https://man7.org/linux/man-pages/man5/nfs.5.html), [`mount.cifs(8)`](https://man7.org/linux/man-pages/man8/mount.cifs.8.html), [`GNOME/gvfs` `client/gvfsfusedaemon.c`](https://gitlab.gnome.org/GNOME/gvfs/-/blob/master/client/gvfsfusedaemon.c)
- **Protocols, Tools & Reference Implementations:** [RFC 1813 (NFSv3)](https://datatracker.ietf.org/doc/html/rfc1813), [RFC 4918 (WebDAV)](https://datatracker.ietf.org/doc/html/rfc4918), [`rclone nfsmount`](https://github.com/rclone/rclone/blob/master/cmd/nfsmount/nfsmount.go), [`rclone serve nfs`](https://github.com/rclone/rclone/blob/master/cmd/serve/nfs/nfs.go), [`huggingface/nfsserve`](https://github.com/huggingface/nfsserve), [`willscott/go-nfs`](https://github.com/willscott/go-nfs), [`macos-fuse-t/fuse-t`](https://github.com/macos-fuse-t/fuse-t), [`cberner/fuser`](https://github.com/cberner/fuser), [`cloud-filter` crate](https://docs.rs/cloud-filter/latest/cloud_filter/), [Electron Code Signing](https://www.electronjs.org/docs/latest/tutorial/code-signing), [`git-config`](https://git-scm.com/docs/git-config)
