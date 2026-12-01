#[cfg(target_os = "linux")]
pub mod linux;
#[cfg(target_os = "macos")]
pub mod macos;
pub mod polling;
#[cfg(target_os = "windows")]
pub mod windows;

use serde::Serialize;
use std::io;
use std::path::PathBuf;
use std::sync::mpsc::Sender;
use std::time::Duration;

pub const DEFAULT_POLL_INTERVAL_MS: u64 = 1_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum WatchMode {
    Native,
    Polling,
}

#[derive(Debug, Clone)]
pub struct WatchSpec {
    pub watch_id: String,
    pub root: PathBuf,
    pub recursive: bool,
    pub ignore_dirs: Vec<String>,
    pub poll_interval: Duration,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RawWatchEvent {
    Change {
        watch_id: String,
        rel_path: String,
    },
    Overflow {
        watch_id: String,
        reason: String,
        message: Option<String>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WatchAddResult {
    pub mode: WatchMode,
    pub warning: Option<String>,
}

pub fn backend_name() -> &'static str {
    #[cfg(target_os = "linux")]
    {
        "inotify"
    }
    #[cfg(target_os = "macos")]
    {
        "fsevents"
    }
    #[cfg(target_os = "windows")]
    {
        "rdcw"
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
    {
        "polling"
    }
}

pub struct WatchManager {
    #[cfg(target_os = "linux")]
    inner: linux::LinuxInotifyBackend,
    #[cfg(target_os = "macos")]
    inner: macos::MacOsFsEventsBackend,
    #[cfg(target_os = "windows")]
    inner: windows::WindowsRdcwBackend,
    #[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
    inner: polling::PollingWatcher,
}

impl WatchManager {
    pub fn new(tx: Sender<RawWatchEvent>) -> Self {
        #[cfg(target_os = "linux")]
        {
            Self {
                inner: linux::LinuxInotifyBackend::new(tx),
            }
        }
        #[cfg(target_os = "macos")]
        {
            Self {
                inner: macos::MacOsFsEventsBackend::new(tx),
            }
        }
        #[cfg(target_os = "windows")]
        {
            Self {
                inner: windows::WindowsRdcwBackend::new(tx),
            }
        }
        #[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
        {
            Self {
                inner: polling::PollingWatcher::new(tx),
            }
        }
    }

    pub fn add_watch(&self, spec: WatchSpec) -> io::Result<WatchAddResult> {
        #[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
        {
            self.inner.add_watch(spec)
        }
        #[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
        {
            self.inner.add_watch(spec);
            Ok(WatchAddResult {
                mode: WatchMode::Polling,
                warning: None,
            })
        }
    }

    pub fn remove_watch(&self, watch_id: &str) -> bool {
        self.inner.remove_watch(watch_id)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::coalesce::{CoalescedBatch, EventCoalescer};
    use std::fs;
    use std::sync::mpsc;
    use std::time::Instant;

    fn wait_for_change(
        rx: &mpsc::Receiver<RawWatchEvent>,
        watch_id: &str,
        expected_rel: &str,
        timeout: Duration,
    ) -> bool {
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            let remaining = deadline.saturating_duration_since(Instant::now());
            match rx.recv_timeout(remaining.min(Duration::from_millis(50))) {
                Ok(RawWatchEvent::Change {
                    watch_id: got_id,
                    rel_path,
                }) if got_id == watch_id && rel_path == expected_rel => return true,
                Ok(_) => continue,
                Err(mpsc::RecvTimeoutError::Timeout) => continue,
                Err(mpsc::RecvTimeoutError::Disconnected) => return false,
            }
        }
        false
    }

    #[test]
    fn watches_real_os_events_and_coalesces_vscode_emacs_jetbrains_atomic_saves() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        fs::write(root.join("app.ts"), "initial\n").unwrap();

        let (tx, rx) = mpsc::channel();
        let manager = WatchManager::new(tx);
        let added = manager
            .add_watch(WatchSpec {
                watch_id: "w-atomic".to_string(),
                root: root.to_path_buf(),
                recursive: true,
                ignore_dirs: Vec::new(),
                poll_interval: Duration::from_millis(50),
            })
            .unwrap();
        assert_eq!(added.mode, WatchMode::Native);

        // Give OS watcher a brief moment to settle initial registration on macOS/Windows.
        std::thread::sleep(Duration::from_millis(50));
        while rx.try_recv().is_ok() {}

        // 1. VS Code atomic save: write sibling temp, rename over target
        fs::write(root.join(".wino-stage-vscode"), "v1\n").unwrap();
        fs::rename(root.join(".wino-stage-vscode"), root.join("app.ts")).unwrap();

        // 2. Emacs lock + autosave + backup + write
        fs::write(root.join(".#app.ts"), "lock").unwrap();
        fs::write(root.join("#app.ts#"), "autosave").unwrap();
        fs::write(root.join("app.ts~"), "backup").unwrap();
        fs::write(root.join("app.ts"), "v2\n").unwrap();

        // 3. JetBrains safe write: write ___jb_tmp___, rename old to ___jb_old___, rename tmp to target
        fs::write(root.join("app.ts___jb_tmp___"), "v3\n").unwrap();
        fs::rename(root.join("app.ts"), root.join("app.ts___jb_old___")).unwrap();
        fs::rename(root.join("app.ts___jb_tmp___"), root.join("app.ts")).unwrap();
        let _ = fs::remove_file(root.join("app.ts___jb_old___"));

        let mut coalescer = EventCoalescer::new(Duration::from_millis(50));
        let deadline = Instant::now() + Duration::from_secs(3);
        let mut emitted = Vec::new();

        while Instant::now() < deadline {
            match rx.recv_timeout(Duration::from_millis(20)) {
                Ok(RawWatchEvent::Change { watch_id, rel_path }) => {
                    assert_eq!(
                        rel_path, "app.ts",
                        "editor temp/lock file leaked: {rel_path}"
                    );
                    coalescer.push_change(&watch_id, rel_path, Instant::now());
                }
                Ok(RawWatchEvent::Overflow { .. }) => {}
                Err(mpsc::RecvTimeoutError::Timeout) => {}
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
            }
            let ready = coalescer.drain_ready(Instant::now());
            if !ready.is_empty() {
                emitted.extend(ready);
                break;
            }
        }

        assert_eq!(
            emitted,
            vec![CoalescedBatch::Changes {
                watch_id: "w-atomic".to_string(),
                paths: vec!["app.ts".to_string()],
            }]
        );
    }

    #[test]
    fn race_free_nested_directory_creation_detects_deep_files() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();

        let (tx, rx) = mpsc::channel();
        let manager = WatchManager::new(tx);
        manager
            .add_watch(WatchSpec {
                watch_id: "w-nested".to_string(),
                root: root.to_path_buf(),
                recursive: true,
                ignore_dirs: Vec::new(),
                poll_interval: Duration::from_millis(50),
            })
            .unwrap();

        std::thread::sleep(Duration::from_millis(50));

        // Immediately create nested directories and a file inside to exercise race-free attach.
        let deep = root.join("a/b/c");
        fs::create_dir_all(&deep).unwrap();
        fs::write(deep.join("leaf.ts"), "export const x = 1;\n").unwrap();

        assert!(
            wait_for_change(&rx, "w-nested", "a/b/c/leaf.ts", Duration::from_secs(3)),
            "expected nested file a/b/c/leaf.ts to be detected"
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_multiplexes_multiple_roots_over_single_inotify_fd() {
        let dir1 = tempfile::tempdir().unwrap();
        let dir2 = tempfile::tempdir().unwrap();
        let dir3 = tempfile::tempdir().unwrap();

        let (tx, rx) = mpsc::channel();
        let backend = linux::LinuxInotifyBackend::new(tx);
        assert_eq!(backend.inotify_fd_count(), 1);

        for (id, d) in [("m1", &dir1), ("m2", &dir2), ("m3", &dir3)] {
            let res = backend
                .add_watch(WatchSpec {
                    watch_id: id.to_string(),
                    root: d.path().to_path_buf(),
                    recursive: true,
                    ignore_dirs: Vec::new(),
                    poll_interval: Duration::from_millis(50),
                })
                .unwrap();
            assert_eq!(res.mode, WatchMode::Native);
        }

        // Still strictly 1 inotify FD across all 3 mirrors.
        assert_eq!(backend.inotify_fd_count(), 1);

        fs::write(dir1.path().join("one.txt"), "1").unwrap();
        fs::write(dir2.path().join("two.txt"), "2").unwrap();
        fs::write(dir3.path().join("three.txt"), "3").unwrap();

        let mut seen = std::collections::HashSet::new();
        let deadline = Instant::now() + Duration::from_secs(3);
        while seen.len() < 3 && Instant::now() < deadline {
            if let Ok(RawWatchEvent::Change { watch_id, rel_path }) =
                rx.recv_timeout(Duration::from_millis(100))
            {
                seen.insert((watch_id, rel_path));
            }
        }

        assert!(seen.contains(&("m1".to_string(), "one.txt".to_string())));
        assert!(seen.contains(&("m2".to_string(), "two.txt".to_string())));
        assert!(seen.contains(&("m3".to_string(), "three.txt".to_string())));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_in_q_overflow_emits_explicit_rescan_for_all_multiplexed_watches() {
        let dir1 = tempfile::tempdir().unwrap();
        let dir2 = tempfile::tempdir().unwrap();

        let (tx, rx) = mpsc::channel();
        let backend = linux::LinuxInotifyBackend::new(tx);

        for (id, d) in [("m1", &dir1), ("m2", &dir2)] {
            backend
                .add_watch(WatchSpec {
                    watch_id: id.to_string(),
                    root: d.path().to_path_buf(),
                    recursive: true,
                    ignore_dirs: Vec::new(),
                    poll_interval: Duration::from_millis(50),
                })
                .unwrap();
        }

        backend.simulate_q_overflow();

        let mut overflows = std::collections::HashSet::new();
        let deadline = Instant::now() + Duration::from_secs(2);
        while overflows.len() < 2 && Instant::now() < deadline {
            if let Ok(RawWatchEvent::Overflow {
                watch_id, reason, ..
            }) = rx.recv_timeout(Duration::from_millis(100))
            {
                assert_eq!(reason, "watcher_overflow");
                overflows.insert(watch_id);
            }
        }

        assert!(overflows.contains("m1"));
        assert!(overflows.contains("m2"));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_degrades_gracefully_to_warm_polling_on_enospc_watch_exhaustion() {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir_all(dir.path().join("sub1")).unwrap();
        fs::create_dir_all(dir.path().join("sub2")).unwrap();

        let (tx, rx) = mpsc::channel();
        // Cap inotify watches at 1 so attaching root + sub1 + sub2 triggers ENOSPC fallback.
        let backend = linux::LinuxInotifyBackend::with_max_watches(tx, Some(1));

        let res = backend
            .add_watch(WatchSpec {
                watch_id: "m-enospc".to_string(),
                root: dir.path().to_path_buf(),
                recursive: true,
                ignore_dirs: Vec::new(),
                poll_interval: Duration::from_millis(40),
            })
            .unwrap();
        assert_eq!(res.mode, WatchMode::Polling);
        assert!(res.warning.is_some());

        // Verify explicit polling_fallback overflow notification was emitted.
        let mut saw_fallback_signal = false;
        let deadline = Instant::now() + Duration::from_secs(2);
        while Instant::now() < deadline {
            match rx.recv_timeout(Duration::from_millis(50)) {
                Ok(RawWatchEvent::Overflow {
                    watch_id, reason, ..
                }) if watch_id == "m-enospc" && reason == "polling_fallback" => {
                    saw_fallback_signal = true;
                    break;
                }
                Ok(_) => continue,
                Err(_) => break,
            }
        }
        assert!(
            saw_fallback_signal,
            "expected polling_fallback overflow signal"
        );

        // Subsequent file edits must still be detected via warm polling!
        fs::write(
            dir.path().join("sub2/polled.ts"),
            "export const ok = true;\n",
        )
        .unwrap();
        assert!(
            wait_for_change(&rx, "m-enospc", "sub2/polled.ts", Duration::from_secs(2)),
            "expected polling fallback to detect sub2/polled.ts"
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_f_getpath_verifies_exact_on_disk_casing() {
        let dir = tempfile::tempdir().unwrap();
        let real_file = dir.path().join("CamelCase.ts");
        fs::write(&real_file, "export {};\n").unwrap();

        let wrong_case = dir.path().join("camelcase.ts");
        let verified = macos::verify_on_disk_casing(&wrong_case).expect("F_GETPATH should succeed");
        assert_eq!(
            verified.file_name().and_then(|n| n.to_str()),
            Some("CamelCase.ts")
        );
    }
}
