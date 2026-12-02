use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use local_mirror_fs::coalesce::{CoalescedBatch, EventCoalescer};
use local_mirror_fs::fs_ops::{clone_cow, rename_case_safe, write_atomic};
use local_mirror_fs::protocol::{
    Capabilities, Command, DEFAULT_SETTLE_MS, Event, PROTOCOL_VERSION,
};
use local_mirror_fs::scanner::{DEFAULT_MAX_FILE_BYTES, ScanOptions, scan_tree};
use local_mirror_fs::watcher::{
    DEFAULT_POLL_INTERVAL_MS, RawWatchEvent, WatchManager, WatchSpec, backend_name,
};
use std::io::{self, BufRead, BufWriter, Write};
use std::path::PathBuf;
use std::sync::mpsc::{self, RecvTimeoutError};
use std::thread;
use std::time::{Duration, Instant};

enum LoopMsg {
    Command(Command),
    InvalidCommand(String),
    WatchEvent(RawWatchEvent),
    StdinClosed,
}

fn write_event<W: Write>(writer: &mut W, event: &Event) -> io::Result<()> {
    serde_json::to_writer(&mut *writer, event).map_err(io::Error::other)?;
    writer.write_all(b"\n")?;
    writer.flush()
}

fn emit_batch<W: Write>(writer: &mut W, batch: CoalescedBatch) -> io::Result<()> {
    match batch {
        CoalescedBatch::Changes { watch_id, paths } => write_event(
            writer,
            &Event::Changes {
                version: PROTOCOL_VERSION,
                watch_id,
                paths,
            },
        ),
        CoalescedBatch::Overflow {
            watch_id,
            reason,
            message,
        } => write_event(
            writer,
            &Event::Overflow {
                version: PROTOCOL_VERSION,
                watch_id,
                reason,
                message,
            },
        ),
    }
}

fn run_loop() -> io::Result<()> {
    let stdout = io::stdout();
    let mut writer = BufWriter::new(stdout.lock());

    write_event(
        &mut writer,
        &Event::Hello {
            version: PROTOCOL_VERSION,
            helper_version: env!("CARGO_PKG_VERSION"),
            pid: std::process::id(),
            platform: std::env::consts::OS,
            arch: std::env::consts::ARCH,
            backend: backend_name(),
            capabilities: Capabilities {
                single_fd_multiplex: cfg!(target_os = "linux"),
                overflow_detection: true,
                cow_clone: cfg!(any(target_os = "linux", target_os = "macos")),
                atomic_write: true,
                parallel_scan: true,
                hardware_sha256: true,
            },
        },
    )?;

    let (loop_tx, loop_rx) = mpsc::channel::<LoopMsg>();

    // Forward watch events into the unified event loop.
    let (raw_watch_tx, raw_watch_rx) = mpsc::channel::<RawWatchEvent>();
    let watch_forward_tx = loop_tx.clone();
    thread::Builder::new()
        .name("local-mirror-watch-fwd".to_string())
        .spawn(move || {
            while let Ok(ev) = raw_watch_rx.recv() {
                if watch_forward_tx.send(LoopMsg::WatchEvent(ev)).is_err() {
                    break;
                }
            }
        })
        .map_err(io::Error::other)?;

    // Read NDJSON commands from stdin on a dedicated thread.
    let stdin_tx = loop_tx.clone();
    thread::Builder::new()
        .name("local-mirror-stdin".to_string())
        .spawn(move || {
            let stdin = io::stdin();
            for line in stdin.lock().lines() {
                match line {
                    Ok(text) => {
                        let trimmed = text.trim();
                        if trimmed.is_empty() {
                            continue;
                        }
                        match serde_json::from_str::<Command>(trimmed) {
                            Ok(cmd) => {
                                if stdin_tx.send(LoopMsg::Command(cmd)).is_err() {
                                    break;
                                }
                            }
                            Err(err) => {
                                if stdin_tx
                                    .send(LoopMsg::InvalidCommand(err.to_string()))
                                    .is_err()
                                {
                                    break;
                                }
                            }
                        }
                    }
                    Err(_) => break,
                }
            }
            let _ = stdin_tx.send(LoopMsg::StdinClosed);
        })
        .map_err(io::Error::other)?;

    let manager = WatchManager::new(raw_watch_tx);
    let mut coalescer = EventCoalescer::new(Duration::from_millis(DEFAULT_SETTLE_MS));

    loop {
        let now = Instant::now();
        for batch in coalescer.drain_ready(now) {
            if write_batch(&mut writer, batch).is_err() {
                return Ok(());
            }
        }

        let msg = match coalescer.next_deadline() {
            Some(deadline) => {
                let timeout = deadline.saturating_duration_since(Instant::now());
                match loop_rx.recv_timeout(timeout) {
                    Ok(m) => m,
                    Err(RecvTimeoutError::Timeout) => continue,
                    Err(RecvTimeoutError::Disconnected) => break,
                }
            }
            None => match loop_rx.recv() {
                Ok(m) => m,
                Err(_) => break,
            },
        };

        match msg {
            LoopMsg::StdinClosed => break,
            LoopMsg::InvalidCommand(err) => {
                let _ = write_event(
                    &mut writer,
                    &Event::Error {
                        version: PROTOCOL_VERSION,
                        request_id: None,
                        code: "invalid_command".to_string(),
                        message: err,
                    },
                );
            }
            LoopMsg::WatchEvent(RawWatchEvent::Change { watch_id, rel_path }) => {
                coalescer.push_change(&watch_id, rel_path, Instant::now());
            }
            LoopMsg::WatchEvent(RawWatchEvent::Overflow {
                watch_id,
                reason,
                message,
            }) => {
                let batch = coalescer.push_overflow(&watch_id, reason, message);
                if write_batch(&mut writer, batch).is_err() {
                    break;
                }
            }
            LoopMsg::Command(cmd) => {
                if cmd.version() != PROTOCOL_VERSION {
                    let _ = write_event(
                        &mut writer,
                        &Event::Error {
                            version: PROTOCOL_VERSION,
                            request_id: cmd.request_id().map(str::to_string),
                            code: "unsupported_version".to_string(),
                            message: format!(
                                "Expected protocol version {PROTOCOL_VERSION}, got {}",
                                cmd.version()
                            ),
                        },
                    );
                    continue;
                }

                match cmd {
                    Command::Shutdown { .. } => break,
                    Command::Watch {
                        request_id,
                        watch_id,
                        root,
                        recursive,
                        settle_ms,
                        ignore_dirs,
                        poll_interval_ms,
                        ..
                    } => {
                        let settle = Duration::from_millis(settle_ms.unwrap_or(DEFAULT_SETTLE_MS));
                        coalescer.set_watch_settle(&watch_id, settle);

                        let spec = WatchSpec {
                            watch_id: watch_id.clone(),
                            root: PathBuf::from(&root),
                            recursive,
                            ignore_dirs,
                            poll_interval: Duration::from_millis(
                                poll_interval_ms.unwrap_or(DEFAULT_POLL_INTERVAL_MS),
                            ),
                        };

                        match manager.add_watch(spec) {
                            Ok(added) => {
                                let _ = write_event(
                                    &mut writer,
                                    &Event::WatchAck {
                                        version: PROTOCOL_VERSION,
                                        request_id,
                                        watch_id,
                                        mode: added.mode,
                                        warning: added.warning,
                                    },
                                );
                            }
                            Err(err) => {
                                coalescer.remove_watch(&watch_id);
                                let _ = write_event(
                                    &mut writer,
                                    &Event::Error {
                                        version: PROTOCOL_VERSION,
                                        request_id,
                                        code: "watch_failed".to_string(),
                                        message: err.to_string(),
                                    },
                                );
                            }
                        }
                    }
                    Command::Unwatch {
                        request_id,
                        watch_id,
                        ..
                    } => {
                        manager.remove_watch(&watch_id);
                        coalescer.remove_watch(&watch_id);
                        let _ = write_event(
                            &mut writer,
                            &Event::UnwatchAck {
                                version: PROTOCOL_VERSION,
                                request_id,
                                watch_id,
                            },
                        );
                    }
                    Command::Scan {
                        request_id,
                        root,
                        stat_cache,
                        max_file_bytes,
                        ignore_dirs,
                        compute_sha256,
                        ..
                    } => {
                        let options = ScanOptions {
                            stat_cache,
                            max_file_bytes: max_file_bytes.unwrap_or(DEFAULT_MAX_FILE_BYTES),
                            ignore_dirs,
                            compute_sha256,
                        };
                        match scan_tree(&PathBuf::from(&root), &options) {
                            Ok(result) => {
                                let _ = write_event(
                                    &mut writer,
                                    &Event::ScanResult {
                                        version: PROTOCOL_VERSION,
                                        request_id,
                                        entries: result.entries,
                                        skipped_large: result.skipped_large,
                                        cache_hits: result.cache_hits,
                                        hashed_files: result.hashed_files,
                                        duration_ms: result.duration_ms,
                                    },
                                );
                            }
                            Err(err) => {
                                let _ = write_event(
                                    &mut writer,
                                    &Event::Error {
                                        version: PROTOCOL_VERSION,
                                        request_id: Some(request_id),
                                        code: "scan_failed".to_string(),
                                        message: err.to_string(),
                                    },
                                );
                            }
                        }
                    }
                    Command::CloneCow {
                        request_id,
                        src,
                        dst,
                        ..
                    } => match clone_cow(&PathBuf::from(&src), &PathBuf::from(&dst)) {
                        Ok(res) => {
                            let _ = write_event(
                                &mut writer,
                                &Event::OpResult {
                                    version: PROTOCOL_VERSION,
                                    request_id,
                                    ok: true,
                                    cow_used: Some(res.cow_used),
                                    bytes_written: Some(res.bytes_written),
                                    error: None,
                                },
                            );
                        }
                        Err(err) => {
                            let _ = write_event(
                                &mut writer,
                                &Event::OpResult {
                                    version: PROTOCOL_VERSION,
                                    request_id,
                                    ok: false,
                                    cow_used: None,
                                    bytes_written: None,
                                    error: Some(err.to_string()),
                                },
                            );
                        }
                    },
                    Command::WriteAtomic {
                        request_id,
                        path,
                        content_base64,
                        executable,
                        ..
                    } => match BASE64_STANDARD.decode(&content_base64) {
                        Ok(bytes) => {
                            match write_atomic(&PathBuf::from(&path), &bytes, executable) {
                                Ok(()) => {
                                    let _ = write_event(
                                        &mut writer,
                                        &Event::OpResult {
                                            version: PROTOCOL_VERSION,
                                            request_id,
                                            ok: true,
                                            cow_used: None,
                                            bytes_written: Some(bytes.len() as u64),
                                            error: None,
                                        },
                                    );
                                }
                                Err(err) => {
                                    let _ = write_event(
                                        &mut writer,
                                        &Event::OpResult {
                                            version: PROTOCOL_VERSION,
                                            request_id,
                                            ok: false,
                                            cow_used: None,
                                            bytes_written: None,
                                            error: Some(err.to_string()),
                                        },
                                    );
                                }
                            }
                        }
                        Err(err) => {
                            let _ = write_event(
                                &mut writer,
                                &Event::OpResult {
                                    version: PROTOCOL_VERSION,
                                    request_id,
                                    ok: false,
                                    cow_used: None,
                                    bytes_written: None,
                                    error: Some(format!("invalid base64: {err}")),
                                },
                            );
                        }
                    },
                    Command::RenameCaseSafe {
                        request_id,
                        from,
                        to,
                        ..
                    } => match rename_case_safe(&PathBuf::from(&from), &PathBuf::from(&to)) {
                        Ok(_) => {
                            let _ = write_event(
                                &mut writer,
                                &Event::OpResult {
                                    version: PROTOCOL_VERSION,
                                    request_id,
                                    ok: true,
                                    cow_used: None,
                                    bytes_written: None,
                                    error: None,
                                },
                            );
                        }
                        Err(err) => {
                            let _ = write_event(
                                &mut writer,
                                &Event::OpResult {
                                    version: PROTOCOL_VERSION,
                                    request_id,
                                    ok: false,
                                    cow_used: None,
                                    bytes_written: None,
                                    error: Some(err.to_string()),
                                },
                            );
                        }
                    },
                }
            }
        }
    }

    Ok(())
}

fn write_batch<W: Write>(writer: &mut W, batch: CoalescedBatch) -> io::Result<()> {
    emit_batch(writer, batch)
}

fn main() {
    if let Err(err) = run_loop() {
        eprintln!("local-mirror-fs fatal error: {err}");
        std::process::exit(1);
    }
}
