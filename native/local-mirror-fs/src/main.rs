use local_mirror_fs::scanner::{DEFAULT_MAX_FILE_BYTES, StatCacheEntry, scan_tree_json};
use local_mirror_fs::watcher::{
    DEFAULT_POLL_INTERVAL_MS, RawWatchEvent, WatchManager, WatchSpec, backend_name,
};
use serde_json::{Value, json};
use std::collections::{BTreeSet, HashMap};
use std::io::{self, BufRead, BufWriter, Write};
use std::path::PathBuf;
use std::sync::mpsc::{self, RecvTimeoutError};
use std::thread;
use std::time::{Duration, Instant};

const VER: u64 = 1;
const SETTLE_MS: u64 = 50;
enum Msg {
    Cmd(Value),
    Bad(String),
    Watch(RawWatchEvent),
    Eof,
}
type Pending = (BTreeSet<String>, Instant, Instant, Duration);

fn dl(v: &Pending) -> Instant {
    (v.2 + v.3).min(v.1 + v.3.saturating_mul(4))
}

fn send<W: Write>(w: &mut W, req: Option<&str>, mut v: Value) -> io::Result<()> {
    v["version"] = json!(VER);
    if let Some(r) = req {
        v["requestId"] = json!(r);
    }
    serde_json::to_writer(&mut *w, &v).map_err(io::Error::other)?;
    w.write_all(b"\n")?;
    w.flush()
}

fn err<W: Write>(w: &mut W, req: Option<&str>, wid: Option<&str>, code: &str, msg: impl ToString) {
    let mut o = json!({"type": "error", "code": code, "message": msg.to_string()});
    if let Some(id) = wid {
        o["watchId"] = json!(id);
    }
    let _ = send(w, req, o);
}

fn strs(v: &Value) -> Vec<String> {
    v.as_array()
        .into_iter()
        .flatten()
        .filter_map(|x| x.as_str().map(String::from))
        .collect()
}

fn handle_cmd<W: Write>(
    w: &mut W,
    mgr: &WatchManager,
    settles: &mut HashMap<String, Duration>,
    pending: &mut HashMap<String, Pending>,
    c: Value,
) -> bool {
    let req = c["requestId"].as_str();
    if c["version"].as_u64() != Some(VER) {
        err(w, req, None, "unsupported_version", "bad version");
        return true;
    }
    match c["type"].as_str().unwrap_or("") {
        "shutdown" => return false,
        "watch" => {
            let (Some(wid), Some(root)) = (c["watchId"].as_str(), c["root"].as_str()) else {
                err(w, req, None, "invalid_command", "missing watchId/root");
                return true;
            };
            settles.insert(
                wid.into(),
                Duration::from_millis(c["settleMs"].as_u64().unwrap_or(SETTLE_MS)),
            );
            let pms = c["pollIntervalMs"]
                .as_u64()
                .unwrap_or(DEFAULT_POLL_INTERVAL_MS);
            let spec = WatchSpec {
                watch_id: wid.into(),
                root: PathBuf::from(root),
                recursive: c["recursive"].as_bool().unwrap_or(true),
                ignore_dirs: strs(&c["ignoreDirs"]),
                poll_interval: Duration::from_millis(pms),
            };
            match mgr.add_watch(spec) {
                Ok((mode, warn)) => {
                    let mut o = json!({"type": "watchAck", "watchId": wid, "mode": mode});
                    if let Some(m) = warn {
                        o["warning"] = json!(m);
                    }
                    let _ = send(w, req, o);
                }
                Err(e) => {
                    settles.remove(wid);
                    pending.remove(wid);
                    err(w, req, Some(wid), "watch_failed", e);
                }
            }
        }
        "unwatch" => {
            if let Some(wid) = c["watchId"].as_str() {
                mgr.remove_watch(wid);
                settles.remove(wid);
                pending.remove(wid);
                let _ = send(w, req, json!({"type": "unwatchAck", "watchId": wid}));
            }
        }
        "scan" => {
            let (Some(rid), Some(root)) = (req, c["root"].as_str()) else {
                err(w, req, None, "invalid_command", "missing requestId/root");
                return true;
            };
            let cache: HashMap<String, StatCacheEntry> =
                serde_json::from_value(c["statCache"].clone()).unwrap_or_default();
            let max_b = c["maxFileBytes"].as_u64().unwrap_or(DEFAULT_MAX_FILE_BYTES);
            let hash = c["computeSha256"].as_bool().unwrap_or(true);
            let ign = strs(&c["ignoreDirs"]);
            match scan_tree_json(&PathBuf::from(root), &cache, max_b, &ign, hash) {
                Ok(mut res) => {
                    res["type"] = json!("scanResult");
                    let _ = send(w, Some(rid), res);
                }
                Err(e) => err(w, Some(rid), None, "scan_failed", e),
            }
        }
        other => err(w, req, None, "invalid_command", format!("unknown: {other}")),
    }
    true
}

fn main() {
    let stdout = io::stdout();
    let mut w = BufWriter::new(stdout.lock());
    let caps = json!({"singleFdMultiplex": cfg!(target_os = "linux"), "overflowDetection": true, "parallelScan": true, "hardwareSha256": true});
    let hello = json!({"type": "hello", "helperVersion": env!("CARGO_PKG_VERSION"), "pid": std::process::id(), "platform": std::env::consts::OS, "arch": std::env::consts::ARCH, "backend": backend_name(), "capabilities": caps});
    if send(&mut w, None, hello).is_err() {
        std::process::exit(1);
    }

    let ((tx, rx), (raw_tx, raw_rx)) = (mpsc::channel(), mpsc::channel());
    let (fwd, stx) = (tx.clone(), tx.clone());
    thread::spawn(move || {
        while let Ok(ev) = raw_rx.recv() {
            if fwd.send(Msg::Watch(ev)).is_err() {
                break;
            }
        }
    });
    thread::spawn(move || {
        for line in io::stdin().lock().lines().map_while(Result::ok) {
            let t = line.trim();
            if !t.is_empty()
                && stx
                    .send(
                        serde_json::from_str::<Value>(t)
                            .map_or_else(|e| Msg::Bad(e.to_string()), Msg::Cmd),
                    )
                    .is_err()
            {
                break;
            }
        }
        let _ = stx.send(Msg::Eof);
    });

    let mgr = WatchManager::new(raw_tx);
    let (mut settles, mut pending) = (
        HashMap::<String, Duration>::new(),
        HashMap::<String, Pending>::new(),
    );

    loop {
        let now = Instant::now();
        let ready: Vec<_> = pending
            .iter()
            .filter(|(_, v)| dl(v) <= now)
            .map(|(k, _)| k.clone())
            .collect();
        for wid in ready {
            if let Some(p) = pending.remove(&wid)
                && !p.0.is_empty()
            {
                let paths: Vec<_> = p.0.into_iter().collect();
                if send(
                    &mut w,
                    None,
                    json!({"type": "changes", "watchId": wid, "paths": paths}),
                )
                .is_err()
                {
                    return;
                }
            }
        }
        let msg = match pending.values().map(dl).min() {
            Some(d) => match rx.recv_timeout(d.saturating_duration_since(Instant::now())) {
                Ok(m) => m,
                Err(RecvTimeoutError::Timeout) => continue,
                Err(RecvTimeoutError::Disconnected) => break,
            },
            None => match rx.recv() {
                Ok(m) => m,
                Err(_) => break,
            },
        };
        match msg {
            Msg::Eof => break,
            Msg::Bad(m) => err(&mut w, None, None, "invalid_command", m),
            Msg::Watch(RawWatchEvent::Change(wid, rel)) => {
                let now = Instant::now();
                let s = settles
                    .get(&wid)
                    .copied()
                    .unwrap_or(Duration::from_millis(SETTLE_MS));
                let e = pending
                    .entry(wid)
                    .or_insert_with(|| (BTreeSet::new(), now, now, s));
                e.0.insert(rel);
                e.2 = e.2.max(now);
            }
            Msg::Watch(RawWatchEvent::Overflow(wid, reason, message)) => {
                pending.remove(&wid);
                let mut o = json!({"type": "overflow", "watchId": wid, "reason": reason});
                if let Some(m) = message {
                    o["message"] = json!(m);
                }
                if send(&mut w, None, o).is_err() {
                    break;
                }
            }
            Msg::Cmd(c) => {
                if !handle_cmd(&mut w, &mgr, &mut settles, &mut pending, c) {
                    break;
                }
            }
        }
    }
}
