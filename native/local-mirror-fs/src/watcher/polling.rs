use crate::scanner::{meta_stats, walk_tree};
use crate::watcher::{RawWatchEvent, WatchAddResult, WatchMode, WatchSpec};
use std::collections::HashMap;
use std::fs;
use std::io;
use std::sync::mpsc::Sender;
use std::sync::{Arc, Condvar, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

type Fp = (u64, i64, u64, bool);
type PollMap = HashMap<String, (WatchSpec, HashMap<String, Fp>, Instant)>;

fn snapshot(sp: &WatchSpec) -> HashMap<String, Fp> {
    let mut out = HashMap::new();
    walk_tree(&sp.root, sp.recursive, &sp.ignore_dirs, |_, abs, rel| {
        if let Ok(m) = fs::symlink_metadata(abs) {
            out.insert(rel, meta_stats(&m));
        }
    });
    out
}

pub struct PollingWatcher {
    state: Arc<(Mutex<(PollMap, bool)>, Condvar)>,
    worker: Option<JoinHandle<()>>,
}

impl PollingWatcher {
    pub fn new(tx: Sender<RawWatchEvent>) -> Self {
        let state = Arc::new((Mutex::new((PollMap::new(), false)), Condvar::new()));
        let s = Arc::clone(&state);
        let worker = thread::spawn(move || {
            loop {
                let mut g = s.0.lock().unwrap();
                if g.1 {
                    break;
                }
                let now = Instant::now();
                let min = g.0.values().map(|(_, _, n)| *n).min();
                let dur = min.map_or(Duration::from_secs(60), |d| {
                    d.saturating_duration_since(now)
                });
                if min.is_none() || !dur.is_zero() {
                    drop(s.1.wait_timeout(g, dur).unwrap());
                    continue;
                }
                let mut due = Vec::new();
                for (id, (sp, sn, n)) in g.0.iter_mut() {
                    if *n <= now {
                        *n = now + sp.poll_interval.max(Duration::from_millis(25));
                        due.push((id.clone(), sp.clone(), sn.clone()));
                    }
                }
                drop(g);
                for (id, sp, prev) in due {
                    if !sp.root.exists() {
                        let _ = tx.send(RawWatchEvent::Overflow(
                            id,
                            "watcher_error".into(),
                            Some("root removed".into()),
                        ));
                        continue;
                    }
                    let cur = snapshot(&sp);
                    let mut g = s.0.lock().unwrap();
                    let Some((_, sn, _)) = g.0.get_mut(&id) else {
                        continue;
                    };
                    for (p, f) in &cur {
                        if prev.get(p) != Some(f) {
                            let _ = tx.send(RawWatchEvent::Change(id.clone(), p.clone()));
                        }
                    }
                    for p in prev.keys() {
                        if !cur.contains_key(p) {
                            let _ = tx.send(RawWatchEvent::Change(id.clone(), p.clone()));
                        }
                    }
                    *sn = cur;
                }
            }
        });
        Self {
            state,
            worker: Some(worker),
        }
    }

    pub fn add_watch(&self, sp: WatchSpec) -> io::Result<WatchAddResult> {
        let snap = snapshot(&sp);
        let next = Instant::now() + sp.poll_interval.max(Duration::from_millis(25));
        self.state
            .0
            .lock()
            .unwrap()
            .0
            .insert(sp.watch_id.clone(), (sp, snap, next));
        self.state.1.notify_all();
        Ok((WatchMode::Polling, None))
    }

    pub fn remove_watch(&self, id: &str) -> bool {
        let ok = self.state.0.lock().unwrap().0.remove(id).is_some();
        if ok {
            self.state.1.notify_all();
        }
        ok
    }
}

impl Drop for PollingWatcher {
    fn drop(&mut self) {
        self.state.0.lock().unwrap().1 = true;
        self.state.1.notify_all();
        if let Some(w) = self.worker.take() {
            let _ = w.join();
        }
    }
}
