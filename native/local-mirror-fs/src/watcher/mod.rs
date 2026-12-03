#[cfg(target_os = "linux")]
pub mod linux;
#[cfg(target_os = "macos")]
pub mod macos;
pub mod polling;
#[cfg(target_os = "windows")]
pub mod windows;

use crate::filter::{is_ignored_dir_segment, is_ignored_file_name, is_ignored_relative_path};
use serde::Serialize;
use std::collections::HashMap;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::mpsc::Sender;
use std::sync::{Arc, Mutex};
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
    Change(String, String),
    Overflow(String, String, Option<String>),
}

pub type WatchAddResult = (WatchMode, Option<String>);
pub type WatchSub = (String, String, bool, Vec<String>);

#[derive(Default)]
pub struct RootDispatch {
    exact: HashMap<String, Vec<WatchSub>>,
    recursive: Vec<WatchSub>,
}

fn dir_key(d: &str) -> String {
    if cfg!(target_os = "windows") {
        d.to_lowercase()
    } else {
        d.into()
    }
}

pub fn rel_under_root(root: &Path, target: &Path) -> Option<String> {
    if let Ok(rel) = target.strip_prefix(root) {
        return Some(rel.to_string_lossy().replace('\\', "/"));
    }
    #[cfg(target_os = "windows")]
    {
        let r = root.to_string_lossy().replace('\\', "/");
        let r = r.trim_end_matches('/').to_lowercase();
        let t = target.to_string_lossy().replace('\\', "/");
        let tl = t.to_lowercase();
        if tl == r {
            return Some(String::new());
        }
        if tl.starts_with(&format!("{r}/")) {
            return Some(t[r.len() + 1..].into());
        }
    }
    None
}

impl RootDispatch {
    pub fn add(&mut self, sub: WatchSub) {
        self.remove(&sub.0);
        if sub.2 {
            self.recursive.push(sub);
        } else {
            self.exact.entry(dir_key(&sub.1)).or_default().push(sub);
        }
    }

    pub fn remove(&mut self, id: &str) -> bool {
        let prev = self.recursive.len();
        self.recursive.retain(|s| s.0 != id);
        let mut found = self.recursive.len() != prev;
        self.exact.retain(|_, l| {
            let n = l.len();
            l.retain(|s| s.0 != id);
            found |= l.len() != n;
            !l.is_empty()
        });
        found
    }

    pub fn is_empty(&self) -> bool {
        self.exact.is_empty() && self.recursive.is_empty()
    }

    pub fn emit_overflow(&self, tx: &Sender<RawWatchEvent>, reason: &str, msg: Option<String>) {
        for s in self.exact.values().flatten().chain(&self.recursive) {
            let _ = tx.send(RawWatchEvent::Overflow(
                s.0.clone(),
                reason.into(),
                msg.clone(),
            ));
        }
    }

    pub fn dispatch_change(&self, tx: &Sender<RawWatchEvent>, stream_rel: &str) {
        let (parent, name) = stream_rel.rsplit_once('/').unwrap_or(("", stream_rel));
        if let Some(subs) = self.exact.get(&dir_key(parent)) {
            for s in subs {
                if !is_ignored_file_name(name) && !is_ignored_dir_segment(name, &s.3) {
                    let _ = tx.send(RawWatchEvent::Change(s.0.clone(), name.into()));
                }
            }
        }
        for s in &self.recursive {
            let rel = if s.1.is_empty() {
                Some(stream_rel)
            } else {
                stream_rel
                    .strip_prefix(&s.1)
                    .and_then(|r| r.strip_prefix('/'))
            };
            if let Some(rel) = rel
                && !is_ignored_relative_path(rel, &s.3)
            {
                let _ = tx.send(RawWatchEvent::Change(s.0.clone(), rel.into()));
            }
        }
    }
}

pub trait RootStream: Sized {
    fn canonicalize_root(root: &Path) -> PathBuf {
        fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf())
    }
    fn start(
        r: PathBuf,
        d: Arc<Mutex<RootDispatch>>,
        tx: Sender<RawWatchEvent>,
    ) -> io::Result<Self>;
    fn stop(self);
}

type StreamEntry<S> = (PathBuf, Arc<Mutex<RootDispatch>>, S);
pub struct RootStreamPool<S: RootStream> {
    tx: Sender<RawWatchEvent>,
    streams: Mutex<Vec<StreamEntry<S>>>,
}

impl<S: RootStream> RootStreamPool<S> {
    pub fn new(tx: Sender<RawWatchEvent>) -> Self {
        Self {
            tx,
            streams: Mutex::new(Vec::new()),
        }
    }

    pub fn add_watch(&self, sp: WatchSpec) -> io::Result<WatchAddResult> {
        if !fs::metadata(&sp.root)?.is_dir() {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "not a dir"));
        }
        let canon = S::canonicalize_root(&sp.root);
        self.remove_watch(&sp.watch_id);
        let mut streams = self.streams.lock().unwrap();
        for (root, d, _) in streams.iter() {
            if let Some(rel) = rel_under_root(root, &canon) {
                d.lock()
                    .unwrap()
                    .add((sp.watch_id, rel, sp.recursive, sp.ignore_dirs));
                return Ok((WatchMode::Native, None));
            }
        }
        let d = Arc::new(Mutex::new(RootDispatch::default()));
        d.lock()
            .unwrap()
            .add((sp.watch_id, String::new(), sp.recursive, sp.ignore_dirs));
        let stream = S::start(canon.clone(), Arc::clone(&d), self.tx.clone())?;
        streams.push((canon, d, stream));
        Ok((WatchMode::Native, None))
    }

    pub fn remove_watch(&self, id: &str) -> bool {
        let mut streams = self.streams.lock().unwrap();
        let Some(i) = streams
            .iter()
            .position(|(_, d, _)| d.lock().unwrap().remove(id))
        else {
            return false;
        };
        let empty = streams[i].1.lock().unwrap().is_empty();
        let to_stop = empty.then(|| streams.swap_remove(i).2);
        drop(streams);
        if let Some(s) = to_stop {
            s.stop();
        }
        true
    }
}

impl<S: RootStream> Drop for RootStreamPool<S> {
    fn drop(&mut self) {
        for (_, _, s) in self.streams.lock().unwrap().drain(..) {
            s.stop();
        }
    }
}

pub fn backend_name() -> &'static str {
    if cfg!(target_os = "linux") {
        "inotify"
    } else if cfg!(target_os = "macos") {
        "fsevents"
    } else if cfg!(target_os = "windows") {
        "rdcw"
    } else {
        "polling"
    }
}

#[cfg(target_os = "linux")]
pub type WatchManager = linux::LinuxInotifyBackend;
#[cfg(target_os = "macos")]
pub type WatchManager = RootStreamPool<macos::MacOsFsEventsStream>;
#[cfg(target_os = "windows")]
pub type WatchManager = RootStreamPool<windows::WindowsRdcwStream>;
#[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
pub type WatchManager = polling::PollingWatcher;

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};
    use std::sync::mpsc;
    use std::time::Instant;

    fn sp(id: &str, root: &Path, recursive: bool) -> WatchSpec {
        WatchSpec {
            watch_id: id.into(),
            root: root.into(),
            recursive,
            ignore_dirs: vec![],
            poll_interval: Duration::from_millis(40),
        }
    }

    #[test]
    fn root_stream_pool_multiplexes_subdirs_onto_single_stream() {
        static OPS: [AtomicUsize; 2] = [AtomicUsize::new(0), AtomicUsize::new(0)];
        struct Fake(Arc<Mutex<RootDispatch>>, Sender<RawWatchEvent>);
        impl RootStream for Fake {
            fn start(
                _: PathBuf,
                d: Arc<Mutex<RootDispatch>>,
                tx: Sender<RawWatchEvent>,
            ) -> io::Result<Self> {
                OPS[0].fetch_add(1, SeqCst);
                Ok(Self(d, tx))
            }
            fn stop(self) {
                OPS[1].fetch_add(1, SeqCst);
            }
        }
        let dir = crate::TestDir::new("pool");
        let (tx, rx) = mpsc::channel();
        let pool = RootStreamPool::<Fake>::new(tx);
        pool.add_watch(sp("root", dir.path(), true)).unwrap();
        for i in 0..5 {
            let sub = dir.path().join(format!("p/d{i}"));
            fs::create_dir_all(&sub).unwrap();
            pool.add_watch(sp(&format!("s{i}"), &sub, false)).unwrap();
        }
        assert_eq!(
            (pool.streams.lock().unwrap().len(), OPS[0].load(SeqCst)),
            (1, 1)
        );
        {
            let g = pool.streams.lock().unwrap();
            let d = g[0].2.0.lock().unwrap();
            d.dispatch_change(&g[0].2.1, "p/d2/app.ts");
            d.dispatch_change(&g[0].2.1, "p/d2/.#lock");
        }
        assert_eq!(rx.try_iter().count(), 2);
        assert!(pool.remove_watch("root") && pool.streams.lock().unwrap().len() == 1);
        for i in 0..5 {
            assert!(pool.remove_watch(&format!("s{i}")));
        }
        assert_eq!(
            (pool.streams.lock().unwrap().len(), OPS[1].load(SeqCst)),
            (0, 1)
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_multiplex_overflow_enospc_eacces_and_moved_out_cleanup() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = crate::TestDir::new("inotify");
        let p = |s: &str| tmp.path().join(s);
        for s in ["r1/no-access", "r1/movable", "r2", "out", "r3/s1", "r3/s2"] {
            fs::create_dir_all(p(s)).unwrap();
        }
        let (tx, rx) = mpsc::channel();
        let b = linux::LinuxInotifyBackend::new(tx);
        let _ = fs::set_permissions(p("r1/no-access"), fs::Permissions::from_mode(0o000));
        assert_eq!(
            b.add_watch(sp("m1", &p("r1"), true)).unwrap().0,
            WatchMode::Native
        );
        assert_eq!(
            b.add_watch(sp("m2", &p("r2"), true)).unwrap().0,
            WatchMode::Native
        );
        let _ = fs::set_permissions(p("r1/no-access"), fs::Permissions::from_mode(0o755));
        assert_eq!(b.inotify_fd_count(), 1);
        let before = b.wd_count();
        fs::rename(p("r1/movable"), p("out/movable")).unwrap();
        let dl = Instant::now() + Duration::from_secs(2);
        while b.wd_count() >= before && Instant::now() < dl {
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(b.wd_count() < before);
        while rx.try_recv().is_ok() {}
        fs::write(p("out/movable/outside.txt"), "nope").unwrap();
        std::thread::sleep(Duration::from_millis(40));
        assert!(
            !rx.try_iter()
                .any(|e| matches!(e, RawWatchEvent::Change(_, f) if f.contains("outside.txt")))
        );
        b.simulate_q_overflow();
        let (mut ov, dl) = (
            std::collections::HashSet::new(),
            Instant::now() + Duration::from_secs(2),
        );
        while ov.len() < 2 && Instant::now() < dl {
            if let Ok(RawWatchEvent::Overflow(w, r, _)) = rx.recv_timeout(Duration::from_millis(30))
                && r == "watcher_overflow"
            {
                ov.insert(w);
            }
        }
        assert!(ov.contains("m1") && ov.contains("m2"));
        let (ptx, prx) = mpsc::channel();
        let cap = linux::LinuxInotifyBackend::with_max_watches(ptx, Some(1));
        assert_eq!(
            cap.add_watch(sp("c", &p("r3"), true)).unwrap().0,
            WatchMode::Polling
        );
        fs::write(p("r3/s2/polled.ts"), "ok").unwrap();
        let dl = Instant::now() + Duration::from_secs(3);
        let mut hit = false;
        while Instant::now() < dl && !hit {
            hit = matches!(prx.recv_timeout(Duration::from_millis(30)), Ok(RawWatchEvent::Change(w, f)) if w == "c" && f == "s2/polled.ts");
        }
        assert!(hit);
    }
}
