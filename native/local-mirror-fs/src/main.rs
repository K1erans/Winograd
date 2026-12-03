use local_mirror_fs::scanner::{DEFAULT_MAX_FILE_BYTES, ScanResult, StatCacheEntry, scan_tree};
use local_mirror_fs::watcher::{
    DEFAULT_POLL_INTERVAL_MS, RawWatchEvent, WatchManager, WatchSpec, backend_name,
};
use serde::{Deserialize, Serialize};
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
    Line(String),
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

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ScanCmd {
    version: u64,
    request_id: String,
    root: PathBuf,
    #[serde(default)]
    stat_cache: HashMap<String, StatCacheEntry>,
    #[serde(default = "def_max_b")]
    max_file_bytes: u64,
    #[serde(default)]
    ignore_dirs: Vec<String>,
    #[serde(default = "def_true")]
    compute_sha256: bool,
}
fn def_max_b() -> u64 {
    DEFAULT_MAX_FILE_BYTES
}
fn def_true() -> bool {
    true
}

fn handle_line<W: Write>(
    w: &mut W,
    mgr: &WatchManager,
    settles: &mut HashMap<String, Duration>,
    pending: &mut HashMap<String, Pending>,
    line: &str,
) -> bool {
    if line.contains("\"scan\"")
        && let Ok(sc) = serde_json::from_str::<ScanCmd>(line)
    {
        if sc.version != VER {
            err(
                w,
                Some(&sc.request_id),
                None,
                "unsupported_version",
                "bad version",
            );
            return true;
        }
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct ScanMsg<'a> {
            version: u64,
            #[serde(rename = "type")]
            kind: &'static str,
            request_id: &'a str,
            #[serde(flatten)]
            result: ScanResult,
        }
        match scan_tree(
            &sc.root,
            &sc.stat_cache,
            sc.max_file_bytes,
            &sc.ignore_dirs,
            sc.compute_sha256,
        ) {
            Ok(result) => {
                let msg = ScanMsg {
                    version: VER,
                    kind: "scanResult",
                    request_id: &sc.request_id,
                    result,
                };
                let _ = serde_json::to_writer(&mut *w, &msg)
                    .map_err(io::Error::other)
                    .and_then(|()| w.write_all(b"\n"))
                    .and_then(|()| w.flush());
            }
            Err(e) => err(w, Some(&sc.request_id), None, "scan_failed", e),
        }
        return true;
    }
    let mut c: Value = match serde_json::from_str(line) {
        Ok(v) => v,
        Err(e) => {
            err(w, None, None, "invalid_command", e);
            return true;
        }
    };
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
            #[derive(Serialize)]
            #[serde(rename_all = "camelCase")]
            struct ScanMsg<'a> {
                version: u64,
                #[serde(rename = "type")]
                kind: &'static str,
                request_id: &'a str,
                #[serde(flatten)]
                result: ScanResult,
            }
            let (Some(rid), Some(root)) = (
                req.map(str::to_owned),
                c["root"].as_str().map(PathBuf::from),
            ) else {
                err(w, req, None, "invalid_command", "missing requestId/root");
                return true;
            };
            let max_b = c["maxFileBytes"].as_u64().unwrap_or(DEFAULT_MAX_FILE_BYTES);
            let hash = c["computeSha256"].as_bool().unwrap_or(true);
            let ign = strs(&c["ignoreDirs"]);
            let cache: HashMap<String, StatCacheEntry> =
                serde_json::from_value(c["statCache"].take()).unwrap_or_default();
            match scan_tree(&root, &cache, max_b, &ign, hash) {
                Ok(result) => {
                    let msg = ScanMsg {
                        version: VER,
                        kind: "scanResult",
                        request_id: &rid,
                        result,
                    };
                    let _ = serde_json::to_writer(&mut *w, &msg)
                        .map_err(io::Error::other)
                        .and_then(|()| w.write_all(b"\n"))
                        .and_then(|()| w.flush());
                }
                Err(e) => err(w, Some(&rid), None, "scan_failed", e),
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
            if !t.is_empty() && stx.send(Msg::Line(t.to_owned())).is_err() {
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
            Msg::Line(s) => {
                if !handle_line(&mut w, &mgr, &mut settles, &mut pending, &s) {
                    break;
                }
            }
        }
    }
}
