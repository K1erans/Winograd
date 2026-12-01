use crate::filter::{is_ignored_dir_segment, is_ignored_file_name};
use crate::watcher::{RawWatchEvent, WatchSpec};
use std::collections::HashMap;
use std::fs::{self, Metadata};
use std::path::Path;
use std::sync::mpsc::Sender;
use std::sync::{Arc, Condvar, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant, UNIX_EPOCH};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct FileFingerprint {
    size_bytes: u64,
    mtime_ns: i128,
    ino: u64,
}

fn fingerprint(meta: &Metadata) -> FileFingerprint {
    let mtime_ns = match meta.modified() {
        Ok(time) => match time.duration_since(UNIX_EPOCH) {
            Ok(d) => d.as_nanos() as i128,
            Err(e) => -(e.duration().as_nanos() as i128),
        },
        Err(_) => 0,
    };

    #[cfg(unix)]
    let ino = {
        use std::os::unix::fs::MetadataExt;
        meta.ino()
    };
    #[cfg(not(unix))]
    let ino = 0;

    FileFingerprint {
        size_bytes: meta.len(),
        mtime_ns,
        ino,
    }
}

fn snapshot_tree(spec: &WatchSpec) -> HashMap<String, FileFingerprint> {
    let mut out = HashMap::new();
    let mut stack = vec![(spec.root.clone(), String::new(), 0usize)];

    while let Some((dir, prefix, depth)) = stack.pop() {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };

        for entry in entries.flatten() {
            let file_name = entry.file_name();
            let Some(name) = file_name.to_str() else {
                continue;
            };
            if name.is_empty() {
                continue;
            }

            let Ok(ft) = entry.file_type() else {
                continue;
            };

            let rel = if prefix.is_empty() {
                name.to_string()
            } else {
                format!("{prefix}/{name}")
            };

            if ft.is_dir() {
                if !spec.recursive {
                    continue;
                }
                if is_ignored_dir_segment(name, &spec.ignore_dirs)
                    || (prefix == ".yarn" && name == "cache")
                {
                    continue;
                }
                stack.push((entry.path(), rel, depth + 1));
            } else {
                if is_ignored_file_name(name) {
                    continue;
                }
                if let Ok(meta) = fs::symlink_metadata(entry.path()) {
                    out.insert(rel, fingerprint(&meta));
                }
            }
        }
    }

    out
}

struct PolledEntry {
    spec: WatchSpec,
    snapshot: HashMap<String, FileFingerprint>,
    next_poll: Instant,
}

struct SharedState {
    watches: HashMap<String, PolledEntry>,
    shutdown: bool,
}

pub struct PollingWatcher {
    state: Arc<(Mutex<SharedState>, Condvar)>,
    worker: Option<JoinHandle<()>>,
}

impl PollingWatcher {
    pub fn new(tx: Sender<RawWatchEvent>) -> Self {
        let state = Arc::new((
            Mutex::new(SharedState {
                watches: HashMap::new(),
                shutdown: false,
            }),
            Condvar::new(),
        ));
        let thread_state = Arc::clone(&state);

        let worker = thread::Builder::new()
            .name("local-mirror-poll".to_string())
            .spawn(move || Self::run_loop(thread_state, tx))
            .expect("failed to spawn polling fallback thread");

        Self {
            state,
            worker: Some(worker),
        }
    }

    pub fn add_watch(&self, spec: WatchSpec) {
        let snapshot = snapshot_tree(&spec);
        let interval = spec.poll_interval.max(Duration::from_millis(25));
        let (lock, cvar) = &*self.state;
        let mut guard = lock.lock().unwrap();
        guard.watches.insert(
            spec.watch_id.clone(),
            PolledEntry {
                spec,
                snapshot,
                next_poll: Instant::now() + interval,
            },
        );
        cvar.notify_all();
    }

    pub fn remove_watch(&self, watch_id: &str) -> bool {
        let (lock, cvar) = &*self.state;
        let mut guard = lock.lock().unwrap();
        let removed = guard.watches.remove(watch_id).is_some();
        if removed {
            cvar.notify_all();
        }
        removed
    }

    pub fn watch_count(&self) -> usize {
        let (lock, _) = &*self.state;
        lock.lock().unwrap().watches.len()
    }

    fn run_loop(state: Arc<(Mutex<SharedState>, Condvar)>, tx: Sender<RawWatchEvent>) {
        let (lock, cvar) = &*state;

        loop {
            let due: Vec<(String, WatchSpec, HashMap<String, FileFingerprint>)>;
            {
                let mut guard = lock.lock().unwrap();
                if guard.shutdown {
                    break;
                }

                let now = Instant::now();
                let next_wakeup = guard.watches.values().map(|entry| entry.next_poll).min();

                match next_wakeup {
                    None => {
                        drop(cvar.wait(guard).unwrap());
                        continue;
                    }
                    Some(deadline) if deadline > now => {
                        drop(cvar.wait_timeout(guard, deadline - now).unwrap());
                        continue;
                    }
                    Some(_) => {}
                }

                let mut collected = Vec::new();
                for (watch_id, entry) in guard.watches.iter_mut() {
                    if entry.next_poll <= now {
                        let interval = entry.spec.poll_interval.max(Duration::from_millis(25));
                        entry.next_poll = now + interval;
                        collected.push((
                            watch_id.clone(),
                            entry.spec.clone(),
                            entry.snapshot.clone(),
                        ));
                    }
                }
                due = collected;
            }

            for (watch_id, spec, previous) in due {
                if !Path::new(&spec.root).exists() {
                    let _ = tx.send(RawWatchEvent::Overflow {
                        watch_id: watch_id.clone(),
                        reason: "watcher_error".to_string(),
                        message: Some("watched root no longer exists".to_string()),
                    });
                    continue;
                }

                let current = snapshot_tree(&spec);
                let mut changed_paths = Vec::new();

                for (path, fp) in &current {
                    if previous.get(path) != Some(fp) {
                        changed_paths.push(path.clone());
                    }
                }
                for path in previous.keys() {
                    if !current.contains_key(path) {
                        changed_paths.push(path.clone());
                    }
                }

                {
                    let mut guard = lock.lock().unwrap();
                    if let Some(entry) = guard.watches.get_mut(&watch_id) {
                        entry.snapshot = current;
                    } else {
                        continue;
                    }
                }

                for rel_path in changed_paths {
                    let _ = tx.send(RawWatchEvent::Change {
                        watch_id: watch_id.clone(),
                        rel_path,
                    });
                }
            }
        }
    }
}

impl Drop for PollingWatcher {
    fn drop(&mut self) {
        {
            let (lock, cvar) = &*self.state;
            let mut guard = lock.lock().unwrap();
            guard.shutdown = true;
            cvar.notify_all();
        }
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}
