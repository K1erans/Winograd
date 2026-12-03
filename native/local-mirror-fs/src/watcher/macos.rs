use crate::filter::is_ignored_relative_path;
use crate::watcher::{RawWatchEvent, RootDispatch, RootStream, rel_under_root};
use std::ffi::{CStr, CString, c_char, c_void};
use std::fs;
use std::io;
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::Sender;
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};

type CFRef = *const c_void;
type StreamRef = *mut c_void;
type Cb = extern "C" fn(CFRef, *mut c_void, usize, *mut c_void, *const u32, *const u64);

#[repr(C)]
struct CFArrayCallBacks([u8; 0]);
#[repr(C)]
struct FSEventStreamContext {
    version: isize,
    info: *mut c_void,
    retain: Option<extern "C" fn(CFRef) -> CFRef>,
    release: Option<extern "C" fn(CFRef)>,
    copy_description: Option<extern "C" fn(CFRef) -> CFRef>,
}

unsafe extern "C" {
    static kCFRunLoopDefaultMode: CFRef;
    static kCFTypeArrayCallBacks: CFArrayCallBacks;
    fn CFStringCreateWithBytes(a: CFRef, b: *const u8, n: isize, enc: u32, ext: bool) -> CFRef;
    fn CFArrayCreate(a: CFRef, vals: *const CFRef, n: isize, cb: CFRef) -> CFRef;
    fn CFRelease(cf: CFRef);
    fn CFRetain(cf: CFRef) -> CFRef;
    fn CFRunLoopGetCurrent() -> CFRef;
    fn CFRunLoopRunInMode(mode: CFRef, seconds: f64, return_after_source_handled: u8) -> i32;
    fn CFRunLoopStop(rl: CFRef);
    fn FSEventStreamCreate(
        a: CFRef,
        cb: Cb,
        ctx: *mut FSEventStreamContext,
        p: CFRef,
        s: u64,
        l: f64,
        f: u32,
    ) -> StreamRef;
    fn FSEventStreamScheduleWithRunLoop(s: StreamRef, rl: CFRef, mode: CFRef);
    fn FSEventStreamStart(s: StreamRef) -> bool;
    fn FSEventStreamStop(s: StreamRef);
    fn FSEventStreamInvalidate(s: StreamRef);
    fn FSEventStreamRelease(s: StreamRef);
}

/// Verifies exact on-disk casing via `fcntl(F_GETPATH)` using `O_EVTONLY | O_NONBLOCK` (never blocks on FIFOs).
pub fn verify_on_disk_casing(path: &Path) -> Option<PathBuf> {
    let c = CString::new(path.as_os_str().as_bytes()).ok()?;
    let fd = unsafe { libc::open(c.as_ptr(), 0x8000 | libc::O_SYMLINK | libc::O_NONBLOCK) };
    if fd < 0 {
        return None;
    }
    let mut buf = [0u8; libc::PATH_MAX as usize];
    let rc = unsafe { libc::fcntl(fd, libc::F_GETPATH, buf.as_mut_ptr()) };
    unsafe { libc::close(fd) };
    (rc >= 0)
        .then(|| {
            CStr::from_bytes_until_nul(&buf)
                .ok()?
                .to_str()
                .ok()
                .map(PathBuf::from)
        })
        .flatten()
}

struct Ctx(PathBuf, Arc<Mutex<RootDispatch>>, Sender<RawWatchEvent>);

extern "C" fn cb(
    _: CFRef,
    info: *mut c_void,
    n: usize,
    paths: *mut c_void,
    flags: *const u32,
    _: *const u64,
) {
    if info.is_null() || paths.is_null() || flags.is_null() {
        return;
    }
    let (ctx, ptrs) = (
        unsafe { &*(info as *const Ctx) },
        paths as *const *const c_char,
    );
    for i in 0..n {
        let fl = unsafe { *flags.add(i) };
        if (fl & (0x01 | 0x02 | 0x04 | 0x20)) != 0 {
            let msg = Some(format!("FSEvents 0x{fl:x}"));
            ctx.1
                .lock()
                .unwrap()
                .emit_overflow(&ctx.2, "watcher_overflow", msg);
            continue;
        }
        let p = unsafe { *ptrs.add(i) };
        let s = (!p.is_null())
            .then(|| unsafe { CStr::from_ptr(p) }.to_str().ok())
            .flatten();
        let Some(raw) = s.map(Path::new) else {
            continue;
        };
        // Filter ignored paths BEFORE open(O_EVTONLY) to avoid syscall storms on node_modules/.git (L1).
        if rel_under_root(&ctx.0, raw)
            .is_some_and(|r| r.is_empty() || is_ignored_relative_path(&r, &[]))
        {
            continue;
        }
        let eff = verify_on_disk_casing(raw).unwrap_or_else(|| raw.to_path_buf());
        if let Some(rel) = rel_under_root(&ctx.0, &eff)
            && !rel.is_empty()
        {
            ctx.1.lock().unwrap().dispatch_change(&ctx.2, &rel);
        }
    }
}

struct SendRL(CFRef);
unsafe impl Send for SendRL {}
impl Drop for SendRL {
    fn drop(&mut self) {
        unsafe { CFRelease(self.0) };
    }
}

fn run_fsevents(
    root: PathBuf,
    dispatch: Arc<Mutex<RootDispatch>>,
    tx: Sender<RawWatchEvent>,
    stop: Arc<AtomicBool>,
    rl_slot: Arc<Mutex<Option<SendRL>>>,
    stx: Sender<io::Result<()>>,
) {
    let b = root.as_os_str().as_bytes();
    let cf_path = unsafe {
        CFStringCreateWithBytes(
            std::ptr::null(),
            b.as_ptr(),
            b.len() as isize,
            0x0800_0100,
            false,
        )
    };
    if cf_path.is_null() {
        let _ = stx.send(Err(io::Error::other("CFStringCreateWithBytes")));
        return;
    }
    // Retain cf_path via kCFTypeArrayCallBacks and release cf_path only after FSEventStreamCreate (C2).
    let arr = unsafe {
        CFArrayCreate(
            std::ptr::null(),
            [cf_path].as_ptr(),
            1,
            (&raw const kCFTypeArrayCallBacks).cast(),
        )
    };
    if arr.is_null() {
        unsafe { CFRelease(cf_path) };
        let _ = stx.send(Err(io::Error::other("CFArrayCreate")));
        return;
    }
    let ctx_ptr = Box::into_raw(Box::new(Ctx(root, dispatch, tx)));
    let mut ctx = FSEventStreamContext {
        version: 0,
        info: ctx_ptr.cast(),
        retain: None,
        release: None,
        copy_description: None,
    };
    let stream = unsafe {
        FSEventStreamCreate(
            std::ptr::null(),
            cb,
            &mut ctx,
            arr,
            u64::MAX,
            0.02,
            0x02 | 0x04 | 0x10,
        )
    };
    unsafe {
        CFRelease(arr);
        CFRelease(cf_path);
    }
    if stream.is_null() {
        unsafe { drop(Box::from_raw(ctx_ptr)) };
        let _ = stx.send(Err(io::Error::other("FSEventStreamCreate")));
        return;
    }
    let rl = unsafe { CFRunLoopGetCurrent() };
    unsafe {
        CFRetain(rl);
        FSEventStreamScheduleWithRunLoop(stream, rl, kCFRunLoopDefaultMode);
    }
    if !unsafe { FSEventStreamStart(stream) } {
        unsafe {
            FSEventStreamInvalidate(stream);
            FSEventStreamRelease(stream);
            CFRelease(rl);
            drop(Box::from_raw(ctx_ptr));
        }
        let _ = stx.send(Err(io::Error::other("FSEventStreamStart")));
        return;
    }
    *rl_slot.lock().unwrap() = Some(SendRL(rl));
    let _ = stx.send(Ok(()));
    // Bounded run-loop mode + AtomicBool prevents lost CFRunLoopStop races on fast unwatch (H1).
    while !stop.load(Ordering::SeqCst) {
        unsafe { CFRunLoopRunInMode(kCFRunLoopDefaultMode, 0.1, 0) };
    }
    unsafe {
        FSEventStreamStop(stream);
        FSEventStreamInvalidate(stream);
        FSEventStreamRelease(stream);
        drop(Box::from_raw(ctx_ptr));
    }
}

pub struct MacOsFsEventsStream {
    stop_flag: Arc<AtomicBool>,
    run_loop: Arc<Mutex<Option<SendRL>>>,
    worker: Option<JoinHandle<()>>,
}

impl RootStream for MacOsFsEventsStream {
    fn canonicalize_root(root: &Path) -> PathBuf {
        verify_on_disk_casing(root)
            .or_else(|| fs::canonicalize(root).ok())
            .unwrap_or_else(|| root.to_path_buf())
    }

    fn start(
        root: PathBuf,
        dispatch: Arc<Mutex<RootDispatch>>,
        tx: Sender<RawWatchEvent>,
    ) -> io::Result<Self> {
        let (stop_flag, run_loop) = (Arc::new(AtomicBool::new(false)), Arc::new(Mutex::new(None)));
        let (w_stop, w_rl, (stx, srx)) = (
            Arc::clone(&stop_flag),
            Arc::clone(&run_loop),
            std::sync::mpsc::channel(),
        );
        let worker = thread::spawn(move || run_fsevents(root, dispatch, tx, w_stop, w_rl, stx));
        srx.recv()
            .map_err(|_| io::Error::other("FSEvents thread exited"))??;
        Ok(Self {
            stop_flag,
            run_loop,
            worker: Some(worker),
        })
    }

    fn stop(mut self) {
        self.stop_flag.store(true, Ordering::SeqCst);
        if let Some(rl) = self.run_loop.lock().unwrap().take() {
            unsafe { CFRunLoopStop(rl.0) };
        }
        if let Some(w) = self.worker.take() {
            let _ = w.join();
        }
    }
}
