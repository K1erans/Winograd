use crate::filter::{is_ignored_dir_segment, is_ignored_file_name};
use crate::watcher::polling::PollingWatcher;
use crate::watcher::{RawWatchEvent, WatchAddResult, WatchMode, WatchSpec};
use std::collections::{HashMap, HashSet};
use std::ffi::{CStr, CString};
use std::fs;
use std::io;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::io::RawFd;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, Receiver, Sender};
use std::thread::{self, JoinHandle};

const WATCH_MASK: u32 = libc::IN_MODIFY
    | libc::IN_CLOSE_WRITE
    | libc::IN_ATTRIB
    | libc::IN_MOVED_FROM
    | libc::IN_MOVED_TO
    | libc::IN_CREATE
    | libc::IN_DELETE
    | libc::IN_DELETE_SELF
    | libc::IN_MOVE_SELF
    | libc::IN_ONLYDIR;

enum ControlMsg {
    AddWatch {
        spec: WatchSpec,
        reply: Sender<io::Result<WatchAddResult>>,
    },
    RemoveWatch {
        watch_id: String,
        reply: Sender<bool>,
    },
    #[cfg(test)]
    SimulateOverflow {
        reply: Sender<()>,
    },
    Shutdown,
}

struct WatchedDir {
    watch_id: String,
    abs_path: PathBuf,
    rel_prefix: String,
}

struct ActiveNativeWatch {
    spec: WatchSpec,
    wds: HashSet<i32>,
}

enum AttachError {
    LimitExhausted(io::Error),
    Other(io::Error),
}

pub struct LinuxInotifyBackend {
    ctrl_tx: Sender<ControlMsg>,
    wake_write_fd: RawFd,
    inotify_active: bool,
    worker: Option<JoinHandle<()>>,
}

impl LinuxInotifyBackend {
    pub fn new(event_tx: Sender<RawWatchEvent>) -> Self {
        Self::with_max_watches(event_tx, None)
    }

    pub fn with_max_watches(
        event_tx: Sender<RawWatchEvent>,
        max_watches_override: Option<usize>,
    ) -> Self {
        let inotify_fd = unsafe { libc::inotify_init1(libc::IN_NONBLOCK | libc::IN_CLOEXEC) };
        let inotify_fd = if inotify_fd >= 0 {
            Some(inotify_fd)
        } else {
            None
        };

        let mut pipe_fds = [0i32; 2];
        let rc = unsafe { libc::pipe2(pipe_fds.as_mut_ptr(), libc::O_NONBLOCK | libc::O_CLOEXEC) };
        assert_eq!(rc, 0, "failed to create wakeup pipe for inotify loop");
        let (wake_read_fd, wake_write_fd) = (pipe_fds[0], pipe_fds[1]);

        let (ctrl_tx, ctrl_rx) = mpsc::channel();
        let inotify_active = inotify_fd.is_some();

        let worker = thread::Builder::new()
            .name("local-mirror-inotify".to_string())
            .spawn(move || {
                let mut runner = InotifyRunner::new(
                    inotify_fd,
                    wake_read_fd,
                    ctrl_rx,
                    event_tx,
                    max_watches_override,
                );
                runner.run();
            })
            .expect("failed to spawn linux inotify thread");

        Self {
            ctrl_tx,
            wake_write_fd,
            inotify_active,
            worker: Some(worker),
        }
    }

    fn wake(&self) {
        let byte: u8 = 1;
        unsafe {
            let _ = libc::write(self.wake_write_fd, (&byte as *const u8).cast(), 1);
        }
    }

    pub fn inotify_fd_count(&self) -> usize {
        if self.inotify_active { 1 } else { 0 }
    }

    pub fn add_watch(&self, spec: WatchSpec) -> io::Result<WatchAddResult> {
        let (reply_tx, reply_rx) = mpsc::channel();
        self.ctrl_tx
            .send(ControlMsg::AddWatch {
                spec,
                reply: reply_tx,
            })
            .map_err(|_| io::Error::new(io::ErrorKind::BrokenPipe, "inotify worker stopped"))?;
        self.wake();
        reply_rx
            .recv()
            .map_err(|_| io::Error::new(io::ErrorKind::BrokenPipe, "inotify worker exited"))?
    }

    pub fn remove_watch(&self, watch_id: &str) -> bool {
        let (reply_tx, reply_rx) = mpsc::channel();
        if self
            .ctrl_tx
            .send(ControlMsg::RemoveWatch {
                watch_id: watch_id.to_string(),
                reply: reply_tx,
            })
            .is_err()
        {
            return false;
        }
        self.wake();
        reply_rx.recv().unwrap_or(false)
    }

    #[cfg(test)]
    pub fn simulate_q_overflow(&self) {
        let (reply_tx, reply_rx) = mpsc::channel();
        if self
            .ctrl_tx
            .send(ControlMsg::SimulateOverflow { reply: reply_tx })
            .is_ok()
        {
            self.wake();
            let _ = reply_rx.recv();
        }
    }
}

impl Drop for LinuxInotifyBackend {
    fn drop(&mut self) {
        let _ = self.ctrl_tx.send(ControlMsg::Shutdown);
        self.wake();
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
        unsafe {
            libc::close(self.wake_write_fd);
        }
    }
}

struct InotifyRunner {
    inotify_fd: Option<RawFd>,
    wake_read_fd: RawFd,
    ctrl_rx: Receiver<ControlMsg>,
    event_tx: Sender<RawWatchEvent>,
    polling: PollingWatcher,
    max_watches_override: Option<usize>,
    watches: HashMap<String, ActiveNativeWatch>,
    wds: HashMap<i32, WatchedDir>,
}

impl InotifyRunner {
    fn new(
        inotify_fd: Option<RawFd>,
        wake_read_fd: RawFd,
        ctrl_rx: Receiver<ControlMsg>,
        event_tx: Sender<RawWatchEvent>,
        max_watches_override: Option<usize>,
    ) -> Self {
        let polling = PollingWatcher::new(event_tx.clone());
        Self {
            inotify_fd,
            wake_read_fd,
            ctrl_rx,
            event_tx,
            polling,
            max_watches_override,
            watches: HashMap::new(),
            wds: HashMap::new(),
        }
    }

    fn run(&mut self) {
        let mut buf = vec![0u8; 64 * 1024];

        loop {
            let mut fds = Vec::with_capacity(2);
            fds.push(libc::pollfd {
                fd: self.wake_read_fd,
                events: libc::POLLIN,
                revents: 0,
            });
            if let Some(fd) = self.inotify_fd {
                fds.push(libc::pollfd {
                    fd,
                    events: libc::POLLIN,
                    revents: 0,
                });
            }

            let rc = unsafe { libc::poll(fds.as_mut_ptr(), fds.len() as libc::nfds_t, -1) };
            if rc < 0 {
                let err = io::Error::last_os_error();
                if err.kind() == io::ErrorKind::Interrupted {
                    continue;
                }
                break;
            }

            if (fds[0].revents & libc::POLLIN) != 0 {
                self.drain_wake_pipe();
                if !self.process_control_messages() {
                    break;
                }
            }

            if let Some(fd) = self.inotify_fd
                && fds.len() > 1
                && (fds[1].revents & libc::POLLIN) != 0
            {
                self.drain_inotify(fd, &mut buf);
            }
        }

        if let Some(fd) = self.inotify_fd.take() {
            unsafe {
                libc::close(fd);
            }
        }
        unsafe {
            libc::close(self.wake_read_fd);
        }
    }

    fn drain_wake_pipe(&self) {
        let mut scratch = [0u8; 64];
        loop {
            let n = unsafe {
                libc::read(
                    self.wake_read_fd,
                    scratch.as_mut_ptr().cast(),
                    scratch.len(),
                )
            };
            if n <= 0 {
                break;
            }
        }
    }

    fn process_control_messages(&mut self) -> bool {
        while let Ok(msg) = self.ctrl_rx.try_recv() {
            match msg {
                ControlMsg::AddWatch { spec, reply } => {
                    let result = self.handle_add_watch(spec);
                    let _ = reply.send(result);
                }
                ControlMsg::RemoveWatch { watch_id, reply } => {
                    let removed = self.handle_remove_watch(&watch_id);
                    let _ = reply.send(removed);
                }
                #[cfg(test)]
                ControlMsg::SimulateOverflow { reply } => {
                    self.handle_inotify_event(-1, libc::IN_Q_OVERFLOW, None);
                    let _ = reply.send(());
                }
                ControlMsg::Shutdown => return false,
            }
        }
        true
    }

    fn handle_add_watch(&mut self, spec: WatchSpec) -> io::Result<WatchAddResult> {
        let meta = fs::metadata(&spec.root)?;
        if !meta.is_dir() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "watch root must be a directory",
            ));
        }

        // Replace any existing watch with the same watch_id cleanly.
        self.handle_remove_watch(&spec.watch_id);

        if self.inotify_fd.is_none() {
            self.polling.add_watch(spec);
            return Ok(WatchAddResult {
                mode: WatchMode::Polling,
                warning: Some(
                    "inotify_init1 unavailable (EMFILE/ENFILE); fell back to warm polling"
                        .to_string(),
                ),
            });
        }

        let watch_id = spec.watch_id.clone();
        let root = spec.root.clone();
        let recursive = spec.recursive;
        let ignore_dirs = spec.ignore_dirs.clone();

        self.watches.insert(
            watch_id.clone(),
            ActiveNativeWatch {
                spec: spec.clone(),
                wds: HashSet::new(),
            },
        );

        match self.attach_dir_tree(&watch_id, &root, "", recursive, &ignore_dirs, false) {
            Ok(()) => Ok(WatchAddResult {
                mode: WatchMode::Native,
                warning: None,
            }),
            Err(AttachError::LimitExhausted(err)) => {
                self.remove_native_watch_only(&watch_id);
                self.polling.add_watch(spec);
                let warning =
                    format!("inotify watch limit reached ({err}); degraded to warm polling");
                let _ = self.event_tx.send(RawWatchEvent::Overflow {
                    watch_id,
                    reason: "polling_fallback".to_string(),
                    message: Some(warning.clone()),
                });
                Ok(WatchAddResult {
                    mode: WatchMode::Polling,
                    warning: Some(warning),
                })
            }
            Err(AttachError::Other(err)) => {
                self.remove_native_watch_only(&watch_id);
                Err(err)
            }
        }
    }

    fn remove_native_watch_only(&mut self, watch_id: &str) -> bool {
        let Some(active) = self.watches.remove(watch_id) else {
            return false;
        };
        if let Some(fd) = self.inotify_fd {
            for wd in active.wds {
                self.wds.remove(&wd);
                unsafe {
                    let _ = libc::inotify_rm_watch(fd, wd);
                }
            }
        }
        true
    }

    fn handle_remove_watch(&mut self, watch_id: &str) -> bool {
        let native_removed = self.remove_native_watch_only(watch_id);
        let poll_removed = self.polling.remove_watch(watch_id);
        native_removed || poll_removed
    }

    fn add_single_wd(
        &mut self,
        watch_id: &str,
        dir_path: &Path,
        rel_prefix: &str,
    ) -> Result<i32, AttachError> {
        let Some(fd) = self.inotify_fd else {
            return Err(AttachError::LimitExhausted(io::Error::from_raw_os_error(
                libc::EMFILE,
            )));
        };

        if let Some(limit) = self.max_watches_override
            && self.wds.len() >= limit
        {
            return Err(AttachError::LimitExhausted(io::Error::from_raw_os_error(
                libc::ENOSPC,
            )));
        }

        let c_path = CString::new(dir_path.as_os_str().as_bytes()).map_err(|_| {
            AttachError::Other(io::Error::new(
                io::ErrorKind::InvalidInput,
                "watch path contains NUL byte",
            ))
        })?;

        let wd = unsafe { libc::inotify_add_watch(fd, c_path.as_ptr(), WATCH_MASK) };
        if wd < 0 {
            let err = io::Error::last_os_error();
            let raw = err.raw_os_error().unwrap_or(0);
            if raw == libc::ENOSPC || raw == libc::EMFILE || raw == libc::ENFILE {
                return Err(AttachError::LimitExhausted(err));
            }
            return Err(AttachError::Other(err));
        }

        if let Some(active) = self.watches.get_mut(watch_id) {
            active.wds.insert(wd);
        }
        self.wds.insert(
            wd,
            WatchedDir {
                watch_id: watch_id.to_string(),
                abs_path: dir_path.to_path_buf(),
                rel_prefix: rel_prefix.to_string(),
            },
        );
        Ok(wd)
    }

    /// Race-free attachment: attaches inotify watch BEFORE enumerating children so
    /// files created concurrently during directory traversal are never missed.
    fn attach_dir_tree(
        &mut self,
        watch_id: &str,
        dir_path: &Path,
        rel_prefix: &str,
        recursive: bool,
        ignore_dirs: &[String],
        emit_existing_files: bool,
    ) -> Result<(), AttachError> {
        self.add_single_wd(watch_id, dir_path, rel_prefix)?;

        if !recursive && !emit_existing_files {
            return Ok(());
        }

        let entries = match fs::read_dir(dir_path) {
            Ok(rd) => rd,
            Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(()),
            Err(err) => return Err(AttachError::Other(err)),
        };

        for entry in entries.flatten() {
            let os_name = entry.file_name();
            let Some(name) = os_name.to_str() else {
                continue;
            };
            if name.is_empty() {
                continue;
            }
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            let child_rel = if rel_prefix.is_empty() {
                name.to_string()
            } else {
                format!("{rel_prefix}/{name}")
            };

            if ft.is_dir() {
                if !recursive {
                    continue;
                }
                if is_ignored_dir_segment(name, ignore_dirs)
                    || (rel_prefix == ".yarn" && name == "cache")
                {
                    continue;
                }
                self.attach_dir_tree(
                    watch_id,
                    &entry.path(),
                    &child_rel,
                    recursive,
                    ignore_dirs,
                    emit_existing_files,
                )?;
            } else if emit_existing_files && !is_ignored_file_name(name) {
                let _ = self.event_tx.send(RawWatchEvent::Change {
                    watch_id: watch_id.to_string(),
                    rel_path: child_rel,
                });
            }
        }

        Ok(())
    }

    fn drain_inotify(&mut self, fd: RawFd, buf: &mut [u8]) {
        loop {
            let n = unsafe { libc::read(fd, buf.as_mut_ptr().cast(), buf.len()) };
            if n < 0 {
                let err = io::Error::last_os_error();
                if err.kind() == io::ErrorKind::WouldBlock
                    || err.kind() == io::ErrorKind::Interrupted
                {
                    break;
                }
                let watch_ids: Vec<String> = self.watches.keys().cloned().collect();
                for watch_id in watch_ids {
                    let _ = self.event_tx.send(RawWatchEvent::Overflow {
                        watch_id,
                        reason: "watcher_error".to_string(),
                        message: Some(format!("inotify read failed: {err}")),
                    });
                }
                break;
            }
            if n == 0 {
                break;
            }

            let mut offset = 0usize;
            let total = n as usize;
            let header_size = std::mem::size_of::<libc::inotify_event>();

            while offset + header_size <= total {
                let event = unsafe {
                    std::ptr::read_unaligned(buf.as_ptr().add(offset).cast::<libc::inotify_event>())
                };
                let name_len = event.len as usize;
                let next_offset = offset.saturating_add(header_size).saturating_add(name_len);
                if next_offset > total {
                    break;
                }

                let name = if name_len > 0 {
                    let name_bytes = &buf[offset + header_size..next_offset];
                    let nul_pos = name_bytes
                        .iter()
                        .position(|&b| b == 0)
                        .unwrap_or(name_bytes.len());
                    CStr::from_bytes_with_nul(&name_bytes[..=nul_pos.min(name_bytes.len() - 1)])
                        .ok()
                        .and_then(|c| c.to_str().ok())
                        .or_else(|| std::str::from_utf8(&name_bytes[..nul_pos]).ok())
                        .map(str::to_string)
                } else {
                    None
                };

                self.handle_inotify_event(event.wd, event.mask, name.as_deref());
                offset = next_offset;
            }
        }
    }

    fn degrade_watch_to_polling(&mut self, watch_id: &str, reason_msg: String) {
        let Some(active) = self.watches.remove(watch_id) else {
            return;
        };
        if let Some(fd) = self.inotify_fd {
            for wd in active.wds {
                self.wds.remove(&wd);
                unsafe {
                    let _ = libc::inotify_rm_watch(fd, wd);
                }
            }
        }
        self.polling.add_watch(active.spec);
        let _ = self.event_tx.send(RawWatchEvent::Overflow {
            watch_id: watch_id.to_string(),
            reason: "polling_fallback".to_string(),
            message: Some(reason_msg),
        });
    }

    fn handle_inotify_event(&mut self, wd: i32, mask: u32, name: Option<&str>) {
        if (mask & libc::IN_Q_OVERFLOW) != 0 {
            let watch_ids: Vec<String> = self.watches.keys().cloned().collect();
            for watch_id in watch_ids {
                let _ = self.event_tx.send(RawWatchEvent::Overflow {
                    watch_id,
                    reason: "watcher_overflow".to_string(),
                    message: Some("IN_Q_OVERFLOW".to_string()),
                });
            }
            return;
        }

        if (mask & libc::IN_IGNORED) != 0 {
            if let Some(removed) = self.wds.remove(&wd)
                && let Some(active) = self.watches.get_mut(&removed.watch_id)
            {
                active.wds.remove(&wd);
            }
            return;
        }

        let Some(dir_info) = self.wds.get(&wd) else {
            return;
        };
        let watch_id = dir_info.watch_id.clone();
        let abs_dir = dir_info.abs_path.clone();
        let rel_prefix = dir_info.rel_prefix.clone();

        if (mask & (libc::IN_DELETE_SELF | libc::IN_MOVE_SELF)) != 0 {
            if rel_prefix.is_empty() {
                let _ = self.event_tx.send(RawWatchEvent::Overflow {
                    watch_id,
                    reason: "watcher_overflow".to_string(),
                    message: Some("watched root deleted or moved".to_string()),
                });
            }
            return;
        }

        let Some(entry_name) = name else {
            return;
        };
        if entry_name.is_empty() {
            return;
        }

        let Some(active) = self.watches.get(&watch_id) else {
            return;
        };
        let recursive = active.spec.recursive;
        let ignore_dirs = active.spec.ignore_dirs.clone();

        let rel_path = if rel_prefix.is_empty() {
            entry_name.to_string()
        } else {
            format!("{rel_prefix}/{entry_name}")
        };

        let is_dir = (mask & libc::IN_ISDIR) != 0;
        if is_dir {
            if !recursive {
                return;
            }
            if is_ignored_dir_segment(entry_name, &ignore_dirs)
                || (rel_prefix == ".yarn" && entry_name == "cache")
            {
                return;
            }

            if (mask & (libc::IN_CREATE | libc::IN_MOVED_TO)) != 0 {
                let child_abs = abs_dir.join(entry_name);
                if let Err(AttachError::LimitExhausted(err)) =
                    self.attach_dir_tree(&watch_id, &child_abs, &rel_path, true, &ignore_dirs, true)
                {
                    self.degrade_watch_to_polling(
                        &watch_id,
                        format!("inotify watch limit reached on subdir ({err}); degraded to warm polling"),
                    );
                }
            } else if (mask & (libc::IN_DELETE | libc::IN_MOVED_FROM)) != 0 {
                let _ = self.event_tx.send(RawWatchEvent::Overflow {
                    watch_id,
                    reason: "watcher_overflow".to_string(),
                    message: Some(format!("directory removed or moved: {rel_path}")),
                });
            }
            return;
        }

        if is_ignored_file_name(entry_name) {
            return;
        }

        let _ = self
            .event_tx
            .send(RawWatchEvent::Change { watch_id, rel_path });
    }
}
