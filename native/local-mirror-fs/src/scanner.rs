use crate::filter::{is_ignored_dir_segment, is_ignored_file_name};
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs::{self, File, Metadata};
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Instant, UNIX_EPOCH};

pub const DEFAULT_MAX_FILE_BYTES: u64 = 10 * 1024 * 1024;
const HASH_BUFFER_BYTES: usize = 64 * 1024;

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StatCacheEntry {
    pub size_bytes: u64,
    pub mtime_ms: i64,
    pub ino: u64,
    pub sha256: String,
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ScanEntryKind {
    File,
    Symlink,
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum SymlinkTargetKind {
    File,
    Dir,
    Dangling,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ScanEntry {
    pub relative_path: String,
    pub kind: ScanEntryKind,
    pub size_bytes: u64,
    pub mtime_ms: i64,
    pub ino: u64,
    pub executable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub symlink_target: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub symlink_target_kind: Option<SymlinkTargetKind>,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SkippedEntry {
    pub relative_path: String,
    pub size_bytes: u64,
    pub reason: String,
}

#[derive(Debug, Clone)]
pub struct ScanOptions {
    pub stat_cache: HashMap<String, StatCacheEntry>,
    pub max_file_bytes: u64,
    pub ignore_dirs: Vec<String>,
    pub compute_sha256: bool,
}

impl Default for ScanOptions {
    fn default() -> Self {
        Self {
            stat_cache: HashMap::new(),
            max_file_bytes: DEFAULT_MAX_FILE_BYTES,
            ignore_dirs: Vec::new(),
            compute_sha256: true,
        }
    }
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ScanResult {
    pub entries: Vec<ScanEntry>,
    pub skipped_large: Vec<SkippedEntry>,
    pub cache_hits: usize,
    pub hashed_files: usize,
    pub duration_ms: u64,
}

fn scan_pool() -> &'static rayon::ThreadPool {
    static POOL: OnceLock<rayon::ThreadPool> = OnceLock::new();
    POOL.get_or_init(|| {
        let threads = std::thread::available_parallelism()
            .map(|n| n.get().clamp(2, 8))
            .unwrap_or(4);
        rayon::ThreadPoolBuilder::new()
            .num_threads(threads)
            .thread_name(|idx| format!("local-mirror-scan-{idx}"))
            .build()
            .expect("failed to build local-mirror scanner thread pool")
    })
}

fn metadata_mtime_ms(meta: &Metadata) -> i64 {
    match meta.modified() {
        Ok(time) => match time.duration_since(UNIX_EPOCH) {
            Ok(dur) => dur.as_millis().min(i64::MAX as u128) as i64,
            Err(err) => -(err.duration().as_millis().min(i64::MAX as u128) as i64),
        },
        Err(_) => 0,
    }
}

#[cfg(unix)]
fn metadata_ino(meta: &Metadata) -> u64 {
    use std::os::unix::fs::MetadataExt;
    meta.ino()
}

#[cfg(not(unix))]
fn metadata_ino(_meta: &Metadata) -> u64 {
    0
}

#[cfg(unix)]
fn metadata_executable(meta: &Metadata) -> bool {
    use std::os::unix::fs::PermissionsExt;
    (meta.permissions().mode() & 0o111) != 0
}

#[cfg(not(unix))]
fn metadata_executable(_meta: &Metadata) -> bool {
    false
}

fn hex_encode_32(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

pub fn sha256_file(path: &Path) -> io::Result<String> {
    let mut file = File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; HASH_BUFFER_BYTES];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    let digest = hasher.finalize();
    Ok(hex_encode_32(&digest))
}

fn cache_matches(cached: &StatCacheEntry, size_bytes: u64, mtime_ms: i64, ino: u64) -> bool {
    if cached.size_bytes != size_bytes || cached.mtime_ms != mtime_ms {
        return false;
    }
    if cfg!(unix) {
        cached.ino != 0 && cached.ino == ino
    } else {
        true
    }
}

enum DiscoveredItem {
    File { abs_path: PathBuf, rel_path: String },
    Symlink { abs_path: PathBuf, rel_path: String },
}

fn collect_directory(
    dir_path: &Path,
    rel_prefix: &str,
    ignore_dirs: &[String],
) -> (Vec<DiscoveredItem>, Vec<(PathBuf, String)>) {
    let mut items = Vec::new();
    let mut subdirs = Vec::new();

    let Ok(read_dir) = fs::read_dir(dir_path) else {
        return (items, subdirs);
    };

    for entry in read_dir.flatten() {
        let file_name_os = entry.file_name();
        let Some(name) = file_name_os.to_str() else {
            continue;
        };

        if name.is_empty() {
            continue;
        }

        let Ok(file_type) = entry.file_type() else {
            continue;
        };

        let rel_path = if rel_prefix.is_empty() {
            name.to_string()
        } else {
            format!("{rel_prefix}/{name}")
        };

        if file_type.is_dir() {
            if is_ignored_dir_segment(name, ignore_dirs)
                || (rel_prefix == ".yarn" && name == "cache")
            {
                continue;
            }
            subdirs.push((entry.path(), rel_path));
        } else if file_type.is_symlink() {
            if is_ignored_file_name(name) {
                continue;
            }
            items.push(DiscoveredItem::Symlink {
                abs_path: entry.path(),
                rel_path,
            });
        } else if file_type.is_file() {
            if is_ignored_file_name(name) {
                continue;
            }
            items.push(DiscoveredItem::File {
                abs_path: entry.path(),
                rel_path,
            });
        }
    }

    (items, subdirs)
}

fn walk_parallel(root: &Path, ignore_dirs: &[String]) -> Vec<DiscoveredItem> {
    let mut all_items = Vec::new();
    let mut frontier = vec![(root.to_path_buf(), String::new())];

    while !frontier.is_empty() {
        let results: Vec<(Vec<DiscoveredItem>, Vec<(PathBuf, String)>)> = frontier
            .into_par_iter()
            .map(|(dir_path, rel_prefix)| collect_directory(&dir_path, &rel_prefix, ignore_dirs))
            .collect();

        let mut next_frontier = Vec::new();
        for (items, subdirs) in results {
            all_items.extend(items);
            next_frontier.extend(subdirs);
        }
        frontier = next_frontier;
    }

    all_items
}

enum ProcessedItem {
    Entry(ScanEntry),
    Skipped(SkippedEntry),
    Ignored,
}

pub fn scan_tree(root: &Path, options: &ScanOptions) -> io::Result<ScanResult> {
    let started = Instant::now();
    let meta = fs::metadata(root)?;
    if !meta.is_dir() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "scan root must be a directory",
        ));
    }

    let cache_hits = AtomicUsize::new(0);
    let hashed_files = AtomicUsize::new(0);

    let (mut entries, mut skipped_large) = scan_pool().install(|| {
        let discovered = walk_parallel(root, &options.ignore_dirs);
        let processed: Vec<ProcessedItem> = discovered
            .into_par_iter()
            .map(|item| match item {
                DiscoveredItem::Symlink { abs_path, rel_path } => {
                    let Ok(meta) = fs::symlink_metadata(&abs_path) else {
                        return ProcessedItem::Ignored;
                    };
                    let Ok(target) = fs::read_link(&abs_path) else {
                        return ProcessedItem::Ignored;
                    };
                    let target_str = target.to_string_lossy().replace('\\', "/");
                    let target_kind = match fs::metadata(&abs_path) {
                        Ok(target_meta) if target_meta.is_dir() => SymlinkTargetKind::Dir,
                        Ok(_) => SymlinkTargetKind::File,
                        Err(_) => SymlinkTargetKind::Dangling,
                    };
                    ProcessedItem::Entry(ScanEntry {
                        relative_path: rel_path,
                        kind: ScanEntryKind::Symlink,
                        size_bytes: meta.len(),
                        mtime_ms: metadata_mtime_ms(&meta),
                        ino: metadata_ino(&meta),
                        executable: false,
                        sha256: None,
                        symlink_target: Some(target_str),
                        symlink_target_kind: Some(target_kind),
                    })
                }
                DiscoveredItem::File { abs_path, rel_path } => {
                    let Ok(meta) = fs::symlink_metadata(&abs_path) else {
                        return ProcessedItem::Ignored;
                    };
                    if !meta.is_file() {
                        return ProcessedItem::Ignored;
                    }
                    let size_bytes = meta.len();
                    if options.max_file_bytes > 0 && size_bytes > options.max_file_bytes {
                        return ProcessedItem::Skipped(SkippedEntry {
                            relative_path: rel_path,
                            size_bytes,
                            reason: "exceeds_max_file_bytes".to_string(),
                        });
                    }
                    let mtime_ms = metadata_mtime_ms(&meta);
                    let ino = metadata_ino(&meta);
                    let executable = metadata_executable(&meta);

                    let sha256 = if !options.compute_sha256 {
                        None
                    } else if let Some(cached) = options.stat_cache.get(&rel_path)
                        && cache_matches(cached, size_bytes, mtime_ms, ino)
                    {
                        cache_hits.fetch_add(1, Ordering::Relaxed);
                        Some(cached.sha256.clone())
                    } else {
                        match sha256_file(&abs_path) {
                            Ok(digest) => {
                                hashed_files.fetch_add(1, Ordering::Relaxed);
                                Some(digest)
                            }
                            Err(_) => return ProcessedItem::Ignored,
                        }
                    };

                    ProcessedItem::Entry(ScanEntry {
                        relative_path: rel_path,
                        kind: ScanEntryKind::File,
                        size_bytes,
                        mtime_ms,
                        ino,
                        executable,
                        sha256,
                        symlink_target: None,
                        symlink_target_kind: None,
                    })
                }
            })
            .collect();

        let mut entries = Vec::with_capacity(processed.len());
        let mut skipped = Vec::new();
        for item in processed {
            match item {
                ProcessedItem::Entry(e) => entries.push(e),
                ProcessedItem::Skipped(s) => skipped.push(s),
                ProcessedItem::Ignored => {}
            }
        }
        (entries, skipped)
    });

    entries.sort_by(|a, b| a.relative_path.cmp(&b.relative_path));
    skipped_large.sort_by(|a, b| a.relative_path.cmp(&b.relative_path));

    Ok(ScanResult {
        entries,
        skipped_large,
        cache_hits: cache_hits.load(Ordering::Relaxed),
        hashed_files: hashed_files.load(Ordering::Relaxed),
        duration_ms: started.elapsed().as_millis() as u64,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn scans_tree_computes_sha256_filters_ignored_and_skips_large_files() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();

        fs::create_dir_all(root.join("src")).unwrap();
        fs::create_dir_all(root.join("node_modules/pkg")).unwrap();
        fs::create_dir_all(root.join(".git")).unwrap();

        fs::write(root.join("src/hello.txt"), b"hello world\n").unwrap();
        fs::write(root.join("src/.#hello.txt"), b"lock").unwrap();
        fs::write(root.join("node_modules/pkg/index.js"), b"ignored").unwrap();
        fs::write(root.join(".git/HEAD"), b"ref: refs/heads/main\n").unwrap();
        fs::write(root.join("big.bin"), vec![0u8; 256]).unwrap();

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let script = root.join("src/run.sh");
            fs::write(&script, b"#!/bin/sh\necho hi\n").unwrap();
            fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();
            std::os::unix::fs::symlink("hello.txt", root.join("src/link.txt")).unwrap();
            std::os::unix::fs::symlink("..", root.join("src/parent-dir-link")).unwrap();
            std::os::unix::fs::symlink("missing.txt", root.join("src/dangling-link")).unwrap();
        }

        let result = scan_tree(
            root,
            &ScanOptions {
                max_file_bytes: 128,
                ..Default::default()
            },
        )
        .unwrap();

        let hello = result
            .entries
            .iter()
            .find(|e| e.relative_path == "src/hello.txt")
            .expect("missing src/hello.txt");
        assert_eq!(hello.kind, ScanEntryKind::File);
        assert_eq!(hello.size_bytes, 12);
        // Known-good SHA-256 of "hello world\n"
        assert_eq!(
            hello.sha256.as_deref(),
            Some("a948904f2f0f479b8f8197694b30184b0d2ed1c1cd2a1ec0fb85d299a192a447")
        );

        assert!(
            !result
                .entries
                .iter()
                .any(|e| e.relative_path.contains("node_modules"))
        );
        assert!(
            !result
                .entries
                .iter()
                .any(|e| e.relative_path.contains(".git"))
        );
        assert!(
            !result
                .entries
                .iter()
                .any(|e| e.relative_path.contains(".#hello.txt"))
        );

        assert_eq!(result.skipped_large.len(), 1);
        assert_eq!(result.skipped_large[0].relative_path, "big.bin");
        assert_eq!(result.skipped_large[0].size_bytes, 256);

        #[cfg(unix)]
        {
            let run_sh = result
                .entries
                .iter()
                .find(|e| e.relative_path == "src/run.sh")
                .expect("missing src/run.sh");
            assert!(run_sh.executable);

            let link = result
                .entries
                .iter()
                .find(|e| e.relative_path == "src/link.txt")
                .expect("missing src/link.txt");
            assert_eq!(link.kind, ScanEntryKind::Symlink);
            assert_eq!(link.symlink_target.as_deref(), Some("hello.txt"));
            assert_eq!(link.symlink_target_kind, Some(SymlinkTargetKind::File));

            let dir_link = result
                .entries
                .iter()
                .find(|e| e.relative_path == "src/parent-dir-link")
                .expect("missing src/parent-dir-link");
            assert_eq!(dir_link.kind, ScanEntryKind::Symlink);
            assert_eq!(dir_link.symlink_target.as_deref(), Some(".."));
            assert_eq!(dir_link.symlink_target_kind, Some(SymlinkTargetKind::Dir));

            let dangling_link = result
                .entries
                .iter()
                .find(|e| e.relative_path == "src/dangling-link")
                .expect("missing src/dangling-link");
            assert_eq!(dangling_link.kind, ScanEntryKind::Symlink);
            assert_eq!(dangling_link.symlink_target.as_deref(), Some("missing.txt"));
            assert_eq!(
                dangling_link.symlink_target_kind,
                Some(SymlinkTargetKind::Dangling)
            );
        }
    }

    #[test]
    fn warm_stat_cache_skips_re_hashing_unchanged_files() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();

        for i in 0..32 {
            fs::write(root.join(format!("file-{i}.txt")), format!("payload-{i}")).unwrap();
        }

        let cold = scan_tree(root, &ScanOptions::default()).unwrap();
        assert_eq!(cold.entries.len(), 32);
        assert_eq!(cold.cache_hits, 0);
        assert_eq!(cold.hashed_files, 32);

        let stat_cache: HashMap<String, StatCacheEntry> = cold
            .entries
            .iter()
            .filter_map(|entry| {
                Some((
                    entry.relative_path.clone(),
                    StatCacheEntry {
                        size_bytes: entry.size_bytes,
                        mtime_ms: entry.mtime_ms,
                        ino: entry.ino,
                        sha256: entry.sha256.clone()?,
                    },
                ))
            })
            .collect();

        let warm = scan_tree(
            root,
            &ScanOptions {
                stat_cache: stat_cache.clone(),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(warm.entries.len(), 32);
        assert_eq!(warm.cache_hits, 32);
        assert_eq!(warm.hashed_files, 0);

        fs::write(root.join("file-5.txt"), "updated-longer-payload").unwrap();
        let incremental = scan_tree(
            root,
            &ScanOptions {
                stat_cache,
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(incremental.cache_hits, 31);
        assert_eq!(incremental.hashed_files, 1);
    }

    #[test]
    fn parallel_warm_scan_handles_large_nested_tree_accurately() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();

        for pkg in 0..20 {
            let sub = root.join(format!("packages/pkg-{pkg}/src"));
            fs::create_dir_all(&sub).unwrap();
            for file in 0..50 {
                fs::write(
                    sub.join(format!("mod_{file}.ts")),
                    format!("export const v_{pkg}_{file} = {file};\n"),
                )
                .unwrap();
            }
        }

        let cold = scan_tree(root, &ScanOptions::default()).unwrap();
        assert_eq!(cold.entries.len(), 1_000);
        assert_eq!(cold.hashed_files, 1_000);

        let stat_cache: HashMap<String, StatCacheEntry> = cold
            .entries
            .iter()
            .filter_map(|entry| {
                Some((
                    entry.relative_path.clone(),
                    StatCacheEntry {
                        size_bytes: entry.size_bytes,
                        mtime_ms: entry.mtime_ms,
                        ino: entry.ino,
                        sha256: entry.sha256.clone()?,
                    },
                ))
            })
            .collect();

        let warm = scan_tree(
            root,
            &ScanOptions {
                stat_cache,
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(warm.entries.len(), 1_000);
        assert_eq!(warm.cache_hits, 1_000);
        assert_eq!(warm.hashed_files, 0);
    }
}
