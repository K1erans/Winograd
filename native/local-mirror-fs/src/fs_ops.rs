use std::fs::{self, File};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

static STAGE_SEQ: AtomicU64 = AtomicU64::new(1);

pub const WINDOWS_RENAME_RETRY_MS: [u64; 4] = [20, 50, 100, 250];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CloneResult {
    pub cow_used: bool,
    pub bytes_written: u64,
}

fn next_temp_path(target: &Path, prefix: &str) -> io::Result<PathBuf> {
    let parent = target.parent().ok_or_else(|| {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            "target path has no parent directory",
        )
    })?;
    let seq = STAGE_SEQ.fetch_add(1, Ordering::Relaxed);
    let pid = std::process::id();
    Ok(parent.join(format!("{prefix}{pid}-{seq}")))
}

fn next_stage_path(target: &Path) -> io::Result<PathBuf> {
    next_temp_path(target, ".wino-stage-")
}

pub fn is_retryable_lock_error(err: &io::Error) -> bool {
    if matches!(
        err.kind(),
        io::ErrorKind::PermissionDenied | io::ErrorKind::ResourceBusy
    ) {
        return true;
    }

    match err.raw_os_error() {
        // Windows: ERROR_ACCESS_DENIED (5), ERROR_SHARING_VIOLATION (32), ERROR_LOCK_VIOLATION (33)
        Some(5 | 32 | 33) => true,
        #[cfg(unix)]
        Some(code) if code == libc::EACCES || code == libc::EBUSY => true,
        _ => false,
    }
}

pub fn rename_with_retry_using<R, S>(
    stage: &Path,
    target: &Path,
    delays_ms: &[u64],
    mut rename_fn: R,
    mut sleep_fn: S,
) -> io::Result<()>
where
    R: FnMut(&Path, &Path) -> io::Result<()>,
    S: FnMut(Duration),
{
    match rename_fn(stage, target) {
        Ok(()) => return Ok(()),
        Err(err) if !is_retryable_lock_error(&err) => return Err(err),
        Err(err) if delays_ms.is_empty() => return Err(err),
        Err(_) => {}
    }

    for (idx, &delay_ms) in delays_ms.iter().enumerate() {
        sleep_fn(Duration::from_millis(delay_ms));
        match rename_fn(stage, target) {
            Ok(()) => return Ok(()),
            Err(err) if !is_retryable_lock_error(&err) || idx + 1 == delays_ms.len() => {
                return Err(err);
            }
            Err(_) => {}
        }
    }

    unreachable!("non-empty delays_ms always returns inside loop")
}

fn rename_with_retry(stage: &Path, target: &Path) -> io::Result<()> {
    #[cfg(target_os = "windows")]
    {
        rename_with_retry_using(
            stage,
            target,
            &WINDOWS_RENAME_RETRY_MS,
            fs::rename,
            std::thread::sleep,
        )
    }

    #[cfg(not(target_os = "windows"))]
    {
        fs::rename(stage, target)
    }
}

pub fn is_case_only_rename(from: &Path, to: &Path) -> bool {
    let from_str = from.to_string_lossy();
    let to_str = to.to_string_lossy();
    from_str != to_str && from_str.to_lowercase() == to_str.to_lowercase()
}

pub fn rename_case_safe_using<R>(from: &Path, to: &Path, mut rename_fn: R) -> io::Result<bool>
where
    R: FnMut(&Path, &Path) -> io::Result<()>,
{
    if !is_case_only_rename(from, to) {
        rename_fn(from, to)?;
        return Ok(false);
    }

    let temp = next_temp_path(from, ".wino-case-")?;
    rename_fn(from, &temp)?;

    if let Err(err) = rename_fn(&temp, to) {
        let _ = rename_fn(&temp, from);
        return Err(err);
    }

    Ok(true)
}

pub fn rename_case_safe(from: &Path, to: &Path) -> io::Result<bool> {
    if let Some(parent) = to.parent() {
        fs::create_dir_all(parent)?;
    }
    rename_case_safe_using(from, to, rename_with_retry)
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

    #[test]
    fn windows_rename_retry_backoff_uses_20_50_100_250_ms_schedule() {
        let mut sleeps = Vec::new();
        let mut attempts = 0usize;

        rename_with_retry_using(
            Path::new("stage"),
            Path::new("target"),
            &WINDOWS_RENAME_RETRY_MS,
            |_, _| {
                attempts += 1;
                match attempts {
                    1 => Err(io::Error::from_raw_os_error(32)),
                    2 => Err(io::Error::new(io::ErrorKind::PermissionDenied, "EACCES")),
                    3 => Err(io::Error::new(io::ErrorKind::ResourceBusy, "EBUSY")),
                    _ => Ok(()),
                }
            },
            |dur| sleeps.push(dur.as_millis() as u64),
        )
        .unwrap();

        assert_eq!(attempts, 4);
        assert_eq!(sleeps, vec![20, 50, 100]);

        let mut exhausted_sleeps = Vec::new();
        let err = rename_with_retry_using(
            Path::new("stage"),
            Path::new("locked"),
            &WINDOWS_RENAME_RETRY_MS,
            |_, _| Err(io::Error::new(io::ErrorKind::ResourceBusy, "EBUSY")),
            |dur| exhausted_sleeps.push(dur.as_millis() as u64),
        )
        .unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::ResourceBusy);
        assert_eq!(exhausted_sleeps, vec![20, 50, 100, 250]);

        let mut non_retry_sleeps = Vec::new();
        let err = rename_with_retry_using(
            Path::new("stage"),
            Path::new("missing"),
            &WINDOWS_RENAME_RETRY_MS,
            |_, _| Err(io::Error::new(io::ErrorKind::NotFound, "ENOENT")),
            |dur| non_retry_sleeps.push(dur.as_millis() as u64),
        )
        .unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::NotFound);
        assert!(non_retry_sleeps.is_empty());
    }

    #[test]
    fn case_only_rename_uses_two_step_temp_and_rolls_back_on_failure() {
        assert!(is_case_only_rename(
            Path::new("/repo/src/Foo.ts"),
            Path::new("/repo/src/foo.ts")
        ));
        assert!(!is_case_only_rename(
            Path::new("/repo/src/Foo.ts"),
            Path::new("/repo/src/Foo.ts")
        ));
        assert!(!is_case_only_rename(
            Path::new("/repo/src/Foo.ts"),
            Path::new("/repo/src/Bar.ts")
        ));

        let mut steps = Vec::new();
        let used_two_step = rename_case_safe_using(
            Path::new("/repo/src/Foo.ts"),
            Path::new("/repo/src/foo.ts"),
            |from, to| {
                steps.push((from.to_path_buf(), to.to_path_buf()));
                Ok(())
            },
        )
        .unwrap();
        assert!(used_two_step);
        assert_eq!(steps.len(), 2);
        let temp_name = steps[0].1.file_name().unwrap().to_string_lossy();
        assert!(temp_name.starts_with(".wino-case-"));
        assert_eq!(steps[0].1, steps[1].0);
        assert_eq!(steps[1].1, Path::new("/repo/src/foo.ts"));

        // Rollback on second rename failure
        let mut rollback_steps = Vec::new();
        let mut call_num = 0usize;
        let err = rename_case_safe_using(
            Path::new("/repo/src/Foo.ts"),
            Path::new("/repo/src/foo.ts"),
            |from, to| {
                rollback_steps.push((from.to_path_buf(), to.to_path_buf()));
                call_num += 1;
                if call_num == 2 {
                    return Err(io::Error::new(io::ErrorKind::PermissionDenied, "denied"));
                }
                Ok(())
            },
        )
        .unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::PermissionDenied);
        assert_eq!(rollback_steps.len(), 3);
        assert_eq!(rollback_steps[2].1, Path::new("/repo/src/Foo.ts"));

        // Real filesystem case-only rename round-trip
        let dir = tempfile::tempdir().unwrap();
        let from = dir.path().join("Foo.ts");
        let to = dir.path().join("foo.ts");
        fs::write(&from, b"export const ok = true;\r\n").unwrap();
        assert!(rename_case_safe(&from, &to).unwrap());
        assert_eq!(fs::read(&to).unwrap(), b"export const ok = true;\r\n");

        let siblings: Vec<String> = fs::read_dir(dir.path())
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(siblings, vec!["foo.ts".to_string()]);
    }

    #[test]
    fn write_atomic_preserves_crlf_lf_and_binary_bytes_verbatim() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("mixed.bin");
        let payload = b"line1\r\nline2\nline3\r\n\x00\xff\xfe\x89PNG\r\n";

        write_atomic(&target, payload, None).unwrap();
        assert_eq!(fs::read(&target).unwrap(), payload);
    }
}
