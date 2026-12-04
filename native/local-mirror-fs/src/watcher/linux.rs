use crate::filter::{is_ignored_dir, is_ignored_file_name};
use crate::watcher::polling::PollingWatcher;
use crate::watcher::{RawWatchEvent, WatchAddResult, WatchMode, WatchSpec};
use std::collections::HashMap;
use std::ffi::{CStr, CString};
use std::fs;
use std::io;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::io::RawFd;
use std::path::{Path, PathBuf};
use std::sync::mpsc::Sender;
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};

const MASK: u32 = libc::IN_MODIFY
    | libc::IN_CLOSE_WRITE
    | libc::IN_ATTRIB
    | libc::IN_MOVED_FROM
    | libc::IN_MOVED_TO
    | libc::IN_CREATE
    | libc::IN_DELETE
    | libc::IN_DELETE_SELF
    | libc::IN_MOVE_SELF
    | libc::IN_ONLYDIR;

fn skippable(e: &io::Error) -> bool {
    matches!(
        e.kind(),
        io::ErrorKind::NotFound | io::ErrorKind::PermissionDenied
    ) || matches!(
        e.raw_os_error(),
        Some(libc::EACCES | libc::EPERM | libc::ENOENT | libc::ENOTDIR)
    )
}

struct State {
    fd: RawFd,
    tx: Sender<RawWatchEvent>,
    polling: PollingWatcher,
    max_w: Option<usize>,
    watches: HashMap<String, WatchSpec>,
    wds: HashMap<i32, (String, PathBuf, String)>,
}

impl State {
    fn ov(&self, id: String, reason: &str, msg: String) {
        let _ = self
            .tx
            .send(RawWatchEvent::Overflow(id, reason.into(), Some(msg)));
    }

    fn rm_wds(&mut self, pred: impl Fn(&(String, PathBuf, String)) -> bool) {
        let stale: Vec<_> = self
            .wds
            .iter()
            .filter(|(_, v)| pred(v))
            .map(|(&wd, _)| wd)
            .collect();
        for wd in stale {
            self.wds.remove(&wd);
            if self.fd >= 0 {
                unsafe { libc::inotify_rm_watch(self.fd, wd) };
            }
        }
    }

    fn rm_watch(&mut self, id: &str) -> bool {
        let nat = self.watches.remove(id).is_some();
        if nat {
            self.rm_wds(|(w, _, _)| w == id);
        }
        nat | self.polling.remove_watch(id)
    }

    fn degrade(&mut self, id: &str, msg: String) {
        if let Some(spec) = self.watches.remove(id) {
            self.rm_wds(|(w, _, _)| w == id);
            let _ = self.polling.add_watch(spec);
            self.ov(id.into(), "polling_fallback", msg);
        }
    }

    fn attach(&mut self, id: &str, dir: &Path, rel: &str, emit: bool) -> io::Result<bool> {
        let Some(sp) = self.watches.get(id) else {
            return Ok(false);
        };
        let (rec, ign, is_root) = (sp.recursive, sp.ignore_dirs.clone(), rel.is_empty());
        if self.fd < 0 || self.max_w.is_some_and(|lim| self.wds.len() >= lim) {
            return Ok(false);
        }
        let c = CString::new(dir.as_os_str().as_bytes())
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "NUL"))?;
        let wd = unsafe { libc::inotify_add_watch(self.fd, c.as_ptr(), MASK) };
        if wd < 0 {
            let e = io::Error::last_os_error();
            let cap = matches!(
                e.raw_os_error(),
                Some(libc::ENOSPC | libc::EMFILE | libc::ENFILE)
            );
            return if cap {
                Ok(false)
            } else if !is_root && skippable(&e) {
                Ok(true)
            } else {
                Err(e)
            };
        }
        self.wds.insert(wd, (id.into(), dir.into(), rel.into()));
        if !rec && !emit {
            return Ok(true);
        }
        let rd = match fs::read_dir(dir) {
            Ok(rd) => rd,
            Err(e) if (!is_root && skippable(&e)) || e.kind() == io::ErrorKind::NotFound => {
                return Ok(true);
            }
            Err(e) => return Err(e),
        };
        for e in rd.flatten() {
            let os = e.file_name();
            let (Some(n), Ok(ft)) = (os.to_str().filter(|s| !s.is_empty()), e.file_type()) else {
                continue;
            };
            let child = if is_root {
                n.into()
            } else {
                format!("{rel}/{n}")
            };
            if ft.is_dir() {
                if rec
                    && !is_ignored_dir(rel, n, &ign)
                    && !self.attach(id, &e.path(), &child, emit)?
                {
                    return Ok(false);
                }
            } else if emit && !is_ignored_file_name(n) {
                let _ = self.tx.send(RawWatchEvent::Change(id.into(), child));
            }
        }
        Ok(true)
    }

    fn rm_subtree(&mut self, id: &str, pfx: &str) {
        let slash = format!("{pfx}/");
        self.rm_wds(|(w, _, p)| w == id && (p == pfx || p.starts_with(&slash)));
    }

    fn on_ev(&mut self, wd: i32, mask: u32, name: Option<&str>) {
        if (mask & libc::IN_Q_OVERFLOW) != 0 {
            for id in self.watches.keys().cloned().collect::<Vec<_>>() {
                self.ov(id, "watcher_overflow", "IN_Q_OVERFLOW".into());
            }
            return;
        }
        if (mask & libc::IN_IGNORED) != 0 {
            self.wds.remove(&wd);
            return;
        }
        let Some((id, abs, pfx)) = self.wds.get(&wd).cloned() else {
            return;
        };
        if (mask & (libc::IN_DELETE_SELF | libc::IN_MOVE_SELF)) != 0 {
            if pfx.is_empty() {
                self.ov(id, "watcher_overflow", "root moved/deleted".into());
            } else {
                self.rm_subtree(&id, &pfx);
            }
            return;
        }
        let (Some(en), Some(sp)) = (name.filter(|s| !s.is_empty()), self.watches.get(&id)) else {
            return;
        };
        let (rec, ign) = (sp.recursive, sp.ignore_dirs.clone());
        let rel = if pfx.is_empty() {
            en.into()
        } else {
            format!("{pfx}/{en}")
        };
        if (mask & libc::IN_ISDIR) != 0 {
            if !rec || is_ignored_dir(&pfx, en, &ign) {
                return;
            }
            if (mask & (libc::IN_CREATE | libc::IN_MOVED_TO)) != 0 {
                if matches!(self.attach(&id, &abs.join(en), &rel, true), Ok(false)) {
                    self.degrade(&id, "inotify limit on subdir".into());
                }
            } else if (mask & (libc::IN_DELETE | libc::IN_MOVED_FROM)) != 0 {
                self.rm_subtree(&id, &rel);
                self.ov(id, "watcher_overflow", format!("dir removed/moved: {rel}"));
            }
        } else if !is_ignored_file_name(en) {
            let _ = self.tx.send(RawWatchEvent::Change(id, rel));
        }
    }
}

fn run_thread(st: Arc<Mutex<State>>, fd: RawFd, stop_r: RawFd) {
    let (mut buf, hdr) = (
        vec![0u8; 64 * 1024],
        std::mem::size_of::<libc::inotify_event>(),
    );
    let pfd = |f| libc::pollfd {
        fd: f,
        events: libc::POLLIN,
        revents: 0,
    };
    let mut fds = [pfd(stop_r), pfd(fd)];
    let nfds = if fd >= 0 { 2 } else { 1 };
    loop {
        (fds[0].revents, fds[1].revents) = (0, 0);
        if unsafe { libc::poll(fds.as_mut_ptr(), nfds, -1) } < 0 {
            if io::Error::last_os_error().kind() == io::ErrorKind::Interrupted {
                continue;
            }
            break;
        }
        if (fds[0].revents & libc::POLLIN) != 0 {
            break;
        }
        if fd < 0 || (fds[1].revents & libc::POLLIN) == 0 {
            continue;
        }
        loop {
            let n = unsafe { libc::read(fd, buf.as_mut_ptr().cast(), buf.len()) };
            if n <= 0 {
                let e = io::Error::last_os_error();
                if n < 0
                    && !matches!(
                        e.kind(),
                        io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted
                    )
                {
                    let g = st.lock().unwrap();
                    for id in g.watches.keys().cloned().collect::<Vec<_>>() {
                        g.ov(id, "watcher_error", format!("read: {e}"));
                    }
                }
                break;
            }
            let (mut off, total, mut g) = (0usize, n as usize, st.lock().unwrap());
            while off + hdr <= total {
                let ev = unsafe {
                    std::ptr::read_unaligned(buf.as_ptr().add(off).cast::<libc::inotify_event>())
                };
                let next = off.saturating_add(hdr).saturating_add(ev.len as usize);
                if next > total {
                    break;
                }
                let nm = (ev.len > 0)
                    .then(|| {
                        CStr::from_bytes_until_nul(&buf[off + hdr..next])
                            .ok()?
                            .to_str()
                            .ok()
                    })
                    .flatten()
                    .map(str::to_string);
                g.on_ev(ev.wd, ev.mask, nm.as_deref());
                off = next;
            }
        }
    }
    let mut g = st.lock().unwrap();
    if g.fd >= 0 {
        unsafe { libc::close(g.fd) };
        g.fd = -1;
    }
    unsafe { libc::close(stop_r) };
}

pub struct LinuxInotifyBackend {
    state: Arc<Mutex<State>>,
    stop_w: RawFd,
    worker: Option<JoinHandle<()>>,
}

impl LinuxInotifyBackend {
    pub fn new(tx: Sender<RawWatchEvent>) -> Self {
        Self::with_max_watches(tx, None)
    }

    pub fn with_max_watches(tx: Sender<RawWatchEvent>, max_w: Option<usize>) -> Self {
        let fd = unsafe { libc::inotify_init1(libc::IN_NONBLOCK | libc::IN_CLOEXEC) };
        let mut p = [0i32; 2];
        assert_eq!(
            unsafe { libc::pipe2(p.as_mut_ptr(), libc::O_NONBLOCK | libc::O_CLOEXEC) },
            0
        );
        let state = Arc::new(Mutex::new(State {
            fd,
            polling: PollingWatcher::new(tx.clone()),
            tx,
            max_w,
            watches: HashMap::new(),
            wds: HashMap::new(),
        }));
        let st = Arc::clone(&state);
        Self {
            state,
            stop_w: p[1],
            worker: Some(thread::spawn(move || run_thread(st, fd, p[0]))),
        }
    }

    pub fn add_watch(&self, spec: WatchSpec) -> io::Result<WatchAddResult> {
        if !fs::metadata(&spec.root)?.is_dir() {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "not a dir"));
        }
        let mut g = self.state.lock().unwrap();
        g.rm_watch(&spec.watch_id);
        if g.fd < 0 {
            let _ = g.polling.add_watch(spec);
            return Ok((WatchMode::Polling, Some("inotify unavailable".into())));
        }
        let (id, root) = (spec.watch_id.clone(), spec.root.clone());
        g.watches.insert(id.clone(), spec);
        match g.attach(&id, &root, "", false) {
            Ok(true) => Ok((WatchMode::Native, None)),
            Ok(false) => {
                let w = "inotify watch limit reached; polling".to_string();
                g.degrade(&id, w.clone());
                Ok((WatchMode::Polling, Some(w)))
            }
            Err(e) => {
                g.rm_watch(&id);
                Err(e)
            }
        }
    }

    pub fn remove_watch(&self, id: &str) -> bool {
        self.state.lock().unwrap().rm_watch(id)
    }
    #[cfg(test)]
    pub fn inotify_fd_count(&self) -> usize {
        usize::from(self.state.lock().unwrap().fd >= 0)
    }
    #[cfg(test)]
    pub fn simulate_q_overflow(&self) {
        self.state
            .lock()
            .unwrap()
            .on_ev(-1, libc::IN_Q_OVERFLOW, None);
    }
    #[cfg(test)]
    pub fn wd_count(&self) -> usize {
        self.state.lock().unwrap().wds.len()
    }
}

impl Drop for LinuxInotifyBackend {
    fn drop(&mut self) {
        let b = 1u8;
        unsafe { libc::write(self.stop_w, (&b as *const u8).cast(), 1) };
        if let Some(w) = self.worker.take() {
            let _ = w.join();
        }
        unsafe { libc::close(self.stop_w) };
    }
}
