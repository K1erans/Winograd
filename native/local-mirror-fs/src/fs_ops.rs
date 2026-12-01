use std::fs::{self, File};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

static STAGE_SEQ: AtomicU64 = AtomicU64::new(1);

#[cfg(target_os = "windows")]
const WINDOWS_RENAME_RETRY_MS: [u64; 4] = [20, 50, 100, 250];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CloneResult {
    pub cow_used: bool,
    pub bytes_written: u64,
}

fn next_stage_path(target: &Path) -> io::Result<PathBuf> {
    let parent = target.parent().ok_or_else(|| {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            "target path has no parent directory",
        )
    })?;
    let seq = STAGE_SEQ.fetch_add(1, Ordering::Relaxed);
    let pid = std::process::id();
    Ok(parent.join(format!(".wino-stage-{pid}-{seq}")))
}

fn rename_with_retry(stage: &Path, target: &Path) -> io::Result<()> {
    #[cfg(target_os = "windows")]
    {
        for delay_ms in WINDOWS_RENAME_RETRY_MS {
            match fs::rename(stage, target) {
                Ok(()) => return Ok(()),
                Err(err)
                    if err.kind() == io::ErrorKind::PermissionDenied
                        || err.raw_os_error() == Some(32)
                        || err.raw_os_error() == Some(5) =>
                {
                    std::thread::sleep(Duration::from_millis(delay_ms));
                }
                Err(err) => return Err(err),
            }
        }
        fs::rename(stage, target)
    }

    #[cfg(not(target_os = "windows"))]
    {
        let _ = Duration::ZERO;
        fs::rename(stage, target)
    }
}

#[cfg(unix)]
fn apply_executable_bit(path: &Path, executable: bool) -> io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    let meta = fs::metadata(path)?;
    let mut mode = meta.permissions().mode();
    if executable {
        mode |= 0o111;
    } else {
        mode &= !0o111;
    }
    fs::set_permissions(path, fs::Permissions::from_mode(mode))
}

#[cfg(not(unix))]
fn apply_executable_bit(_path: &Path, _executable: bool) -> io::Result<()> {
    Ok(())
}

pub fn write_atomic(target: &Path, bytes: &[u8], executable: Option<bool>) -> io::Result<()> {
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent)?;
    }

    let stage = next_stage_path(target)?;
    let write_result = (|| -> io::Result<()> {
        let mut file = File::create(&stage)?;
        file.write_all(bytes)?;
        file.flush()?;
        drop(file);

        if let Some(exec) = executable {
            apply_executable_bit(&stage, exec)?;
        }

        rename_with_retry(&stage, target)
    })();

    if write_result.is_err() {
        let _ = fs::remove_file(&stage);
    }

    write_result
}

#[cfg(target_os = "linux")]
fn try_cow_clone(src: &Path, stage: &Path) -> io::Result<(bool, u64)> {
    use std::os::unix::io::AsRawFd;

    // Linux ioctl FICLONE = _IOW(0x94, 9, int)
    const FICLONE: libc::c_ulong = 0x4004_9409;

    let mut src_file = File::open(src)?;
    let expected_len = src_file.metadata()?.len();
    let mut dst_file = File::create(stage)?;

    let rc = unsafe { libc::ioctl(dst_file.as_raw_fd(), FICLONE as _, src_file.as_raw_fd()) };
    if rc == 0 {
        return Ok((true, expected_len));
    }

    let copied = io::copy(&mut src_file, &mut dst_file)?;
    dst_file.flush()?;
    Ok((false, copied))
}

#[cfg(target_os = "macos")]
fn try_cow_clone(src: &Path, stage: &Path) -> io::Result<(bool, u64)> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;

    unsafe extern "C" {
        fn clonefile(src: *const libc::c_char, dst: *const libc::c_char, flags: u32)
        -> libc::c_int;
    }

    let src_len = fs::metadata(src)?.len();
    let c_src = CString::new(src.as_os_str().as_bytes())
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "interior NUL in src path"))?;
    let c_dst = CString::new(stage.as_os_str().as_bytes())
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "interior NUL in dst path"))?;

    let rc = unsafe { clonefile(c_src.as_ptr(), c_dst.as_ptr(), 0) };
    if rc == 0 {
        return Ok((true, src_len));
    }

    let copied = fs::copy(src, stage)?;
    Ok((false, copied))
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn try_cow_clone(src: &Path, stage: &Path) -> io::Result<(bool, u64)> {
    let copied = fs::copy(src, stage)?;
    Ok((false, copied))
}

pub fn clone_cow(src: &Path, dst: &Path) -> io::Result<CloneResult> {
    if let Some(parent) = dst.parent() {
        fs::create_dir_all(parent)?;
    }

    let stage = next_stage_path(dst)?;
    let result = (|| -> io::Result<CloneResult> {
        let (cow_used, bytes_written) = try_cow_clone(src, &stage)?;
        if let Ok(src_meta) = fs::metadata(src) {
            let _ = fs::set_permissions(&stage, src_meta.permissions());
        }
        rename_with_retry(&stage, dst)?;
        Ok(CloneResult {
            cow_used,
            bytes_written,
        })
    })();

    if result.is_err() {
        let _ = fs::remove_file(&stage);
    }

    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn write_atomic_creates_parents_sets_exec_and_leaves_no_stage_files() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("nested/dir/script.sh");

        write_atomic(&target, b"#!/bin/sh\necho v1\n", Some(true)).unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"#!/bin/sh\necho v1\n");

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&target).unwrap().permissions().mode();
            assert_ne!(mode & 0o111, 0);
        }

        write_atomic(&target, b"#!/bin/sh\necho v2\n", Some(false)).unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"#!/bin/sh\necho v2\n");

        let siblings: Vec<String> = fs::read_dir(target.parent().unwrap())
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(siblings, vec!["script.sh".to_string()]);
    }

    #[test]
    fn clone_cow_clones_bytes_and_leaves_no_stage_files() {
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("src.bin");
        let dst = dir.path().join("out/dst.bin");
        let payload = vec![0x42u8; 65_536];
        fs::write(&src, &payload).unwrap();

        let result = clone_cow(&src, &dst).unwrap();
        assert_eq!(result.bytes_written, payload.len() as u64);
        assert_eq!(fs::read(&dst).unwrap(), payload);

        let siblings: Vec<String> = fs::read_dir(dst.parent().unwrap())
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(siblings, vec!["dst.bin".to_string()]);
    }
}
