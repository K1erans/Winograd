use crate::filter::{is_ignored_dir, is_ignored_file_name};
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

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StatCacheEntry {
    pub size_bytes: u64,
    pub mtime_ms: i64,
    pub ino: u64,
    pub sha256: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScannedEntry {
    pub relative_path: String,
    pub kind: &'static str,
    pub size_bytes: u64,
    pub mtime_ms: i64,
    pub ino: u64,
    pub executable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub symlink_target: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub symlink_target_kind: Option<&'static str>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkippedLarge {
    pub relative_path: String,
    pub size_bytes: u64,
    pub reason: &'static str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanResult {
    pub entries: Vec<ScannedEntry>,
    pub skipped_large: Vec<SkippedLarge>,
    pub cache_hits: usize,
    pub hashed_files: usize,
    pub duration_ms: u64,
}

fn pool() -> &'static rayon::ThreadPool {
    static POOL: OnceLock<rayon::ThreadPool> = OnceLock::new();
    POOL.get_or_init(|| {
        let n = std::thread::available_parallelism().map_or(4, |v| v.get().clamp(2, 8));
        rayon::ThreadPoolBuilder::new()
            .num_threads(n)
            .build()
            .expect("pool")
    })
}

pub fn meta_stats(m: &Metadata) -> (u64, i64, u64, bool) {
    let mt = m
        .modified()
        .ok()
        .map_or(0, |t| match t.duration_since(UNIX_EPOCH) {
            Ok(d) => d.as_millis().min(i64::MAX as u128) as i64,
            Err(e) => -(e.duration().as_millis().min(i64::MAX as u128) as i64),
        });
    #[cfg(unix)]
    let (ino, exec) = {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        (m.ino(), (m.permissions().mode() & 0o111) != 0)
    };
    #[cfg(not(unix))]
    let (ino, exec) = (0, false);
    (m.len(), mt, ino, exec)
}

pub fn walk_tree(
    root: &Path,
    recursive: bool,
    ignore: &[String],
    mut visit: impl FnMut(fs::FileType, PathBuf, String),
) {
    let mut stack = vec![(root.to_path_buf(), String::new())];
    while let Some((dir, pfx)) = stack.pop() {
        let Ok(rd) = fs::read_dir(&dir) else { continue };
        for e in rd.flatten() {
            let fnm = e.file_name();
            let (Some(nm), Ok(ft)) = (fnm.to_str().filter(|s| !s.is_empty()), e.file_type()) else {
                continue;
            };
            let rel = if pfx.is_empty() {
                nm.into()
            } else {
                format!("{pfx}/{nm}")
            };
            if ft.is_dir() {
                if recursive && !is_ignored_dir(&pfx, nm, ignore) {
                    stack.push((e.path(), rel));
                }
            } else if !is_ignored_file_name(nm) {
                visit(ft, e.path(), rel);
            }
        }
    }
}

fn sha256_file(path: &Path) -> io::Result<String> {
    // Heap buffer: this inlines into rayon's recursive splitter, where a stack array costs 64 KiB per level.
    let (mut f, mut h, mut buf) = (File::open(path)?, Sha256::new(), vec![0u8; 64 * 1024]);
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 {
            return Ok(format!("{:x}", h.finalize()));
        }
        h.update(&buf[..n]);
    }
}

pub fn scan_tree(
    root: &Path,
    cache: &HashMap<String, StatCacheEntry>,
    max_b: u64,
    ignore: &[String],
    hash: bool,
) -> io::Result<ScanResult> {
    let t0 = Instant::now();
    if !fs::metadata(root)?.is_dir() {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "not a dir"));
    }
    let mut all = Vec::new();
    walk_tree(root, true, ignore, |ft, abs, rel| {
        if ft.is_symlink() || ft.is_file() {
            all.push((ft.is_symlink(), abs, rel));
        }
    });
    let (hits, hashed) = (AtomicUsize::new(0), AtomicUsize::new(0));
    let out: Vec<_> = pool().install(|| {
        all.into_par_iter()
            .filter_map(|(link, abs, rel)| {
                let meta = fs::symlink_metadata(&abs).ok()?;
                let (sz, mt, ino, exec) = meta_stats(&meta);
                if link {
                    let tgt = fs::read_link(&abs)
                        .ok()?
                        .to_string_lossy()
                        .replace('\\', "/");
                    let tk = match fs::metadata(&abs) {
                        Ok(m) if m.is_dir() => "dir",
                        Ok(_) => "file",
                        Err(_) => "dangling",
                    };
                    return Some(Ok(ScannedEntry {
                        relative_path: rel,
                        kind: "symlink",
                        size_bytes: sz,
                        mtime_ms: mt,
                        ino,
                        executable: false,
                        sha256: None,
                        symlink_target: Some(tgt),
                        symlink_target_kind: Some(tk),
                    }));
                }
                if !meta.is_file() {
                    return None;
                }
                if max_b > 0 && sz > max_b {
                    return Some(Err(SkippedLarge {
                        relative_path: rel,
                        size_bytes: sz,
                        reason: "exceeds_max_file_bytes",
                    }));
                }
                let sha256 = if hash {
                    let d = if let Some(c) = cache.get(&rel)
                        && c.size_bytes == sz
                        && c.mtime_ms == mt
                        && (!cfg!(unix) || (c.ino != 0 && c.ino == ino))
                    {
                        hits.fetch_add(1, Ordering::Relaxed);
                        c.sha256.clone()
                    } else {
                        let d = sha256_file(&abs).ok()?;
                        hashed.fetch_add(1, Ordering::Relaxed);
                        d
                    };
                    Some(d)
                } else {
                    None
                };
                Some(Ok(ScannedEntry {
                    relative_path: rel,
                    kind: "file",
                    size_bytes: sz,
                    mtime_ms: mt,
                    ino,
                    executable: exec,
                    sha256,
                    symlink_target: None,
                    symlink_target_kind: None,
                }))
            })
            .collect()
    });
    let (mut entries, mut skipped_large) = (Vec::with_capacity(out.len()), Vec::new());
    for r in out {
        match r {
            Ok(e) => entries.push(e),
            Err(s) => skipped_large.push(s),
        }
    }
    entries.sort_by(|a, b| a.relative_path.cmp(&b.relative_path));
    skipped_large.sort_by(|a, b| a.relative_path.cmp(&b.relative_path));
    Ok(ScanResult {
        entries,
        skipped_large,
        cache_hits: hits.load(Ordering::Relaxed),
        hashed_files: hashed.load(Ordering::Relaxed),
        duration_ms: t0.elapsed().as_millis() as u64,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn scans_filters_skips_large_and_uses_warm_stat_cache() {
        let dir = crate::TestDir::new("scan");
        let r = dir.path();
        for d in ["src", "node_modules/pkg", ".git"] {
            fs::create_dir_all(r.join(d)).unwrap();
        }
        fs::write(r.join("src/hello.txt"), b"hello world\n").unwrap();
        fs::write(r.join("src/.#hello.txt"), b"lock").unwrap();
        fs::write(r.join("big.bin"), vec![0u8; 256]).unwrap();
        let cold = scan_tree(r, &HashMap::new(), 128, &[], true).unwrap();
        let e = &cold.entries[0];
        assert_eq!((cold.entries.len(), cold.skipped_large.len()), (1, 1));
        assert_eq!(
            e.sha256.as_deref(),
            Some("a948904f2f0f479b8f8197694b30184b0d2ed1c1cd2a1ec0fb85d299a192a447")
        );
        let c = HashMap::from([(
            "src/hello.txt".into(),
            StatCacheEntry {
                size_bytes: e.size_bytes,
                mtime_ms: e.mtime_ms,
                ino: e.ino,
                sha256: e.sha256.clone().unwrap(),
            },
        )]);
        assert_eq!(scan_tree(r, &c, 128, &[], true).unwrap().cache_hits, 1);
        fs::write(r.join("src/hello.txt"), b"changed\n").unwrap();
        assert_eq!(scan_tree(r, &c, 128, &[], true).unwrap().hashed_files, 1);
    }
}
