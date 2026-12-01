use crate::filter::{is_ignored_dir_segment, is_ignored_file_name, is_ignored_relative_path};
use crate::watcher::{RawWatchEvent, WatchAddResult, WatchMode, WatchSpec};
use std::collections::HashMap;
use std::ffi::{CStr, CString, c_char, c_void};
use std::fs;
use std::io;
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use std::sync::mpsc::Sender;
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};

type CFAllocatorRef = *const c_void;
type CFArrayRef = *const c_void;
type CFRunLoopRef = *const c_void;
type CFStringRef = *const c_void;
type FSEventStreamRef = *mut c_void;
type ConstFSEventStreamRef = *const c_void;
type FSEventStreamEventFlags = u32;
type FSEventStreamEventId = u64;
type FSEventStreamCreateFlags = u32;
type CFTimeInterval = f64;
type CFIndex = isize;

const K_CF_STRING_ENCODING_UTF8: u32 = 0x0800_0100;
const K_FS_EVENT_STREAM_EVENT_ID_SINCE_NOW: u64 = 0xFFFF_FFFF_FFFF_FFFF;
const K_FS_EVENT_STREAM_CREATE_FLAG_NO_DEFER: u32 = 0x0000_0002;
const K_FS_EVENT_STREAM_CREATE_FLAG_WATCH_ROOT: u32 = 0x0000_0004;
const K_FS_EVENT_STREAM_CREATE_FLAG_FILE_EVENTS: u32 = 0x0000_0010;

const K_FS_EVENT_STREAM_EVENT_FLAG_MUST_SCAN_SUB_DIRS: u32 = 0x0000_0001;
const K_FS_EVENT_STREAM_EVENT_FLAG_USER_DROPPED: u32 = 0x0000_0002;
const K_FS_EVENT_STREAM_EVENT_FLAG_KERNEL_DROPPED: u32 = 0x0000_0004;
const K_FS_EVENT_STREAM_EVENT_FLAG_ROOT_CHANGED: u32 = 0x0000_0020;

#[repr(C)]
struct FSEventStreamContext {
    version: CFIndex,
    info: *mut c_void,
    retain: Option<extern "C" fn(*const c_void) -> *const c_void>,
    release: Option<extern "C" fn(*const c_void)>,
    copy_description: Option<extern "C" fn(*const c_void) -> CFStringRef>,
}

type FSEventStreamCallback = extern "C" fn(
    stream_ref: ConstFSEventStreamRef,
    client_callback_info: *mut c_void,
    num_events: usize,
    event_paths: *mut c_void,
    event_flags: *const FSEventStreamEventFlags,
    event_ids: *const FSEventStreamEventId,
);

unsafe extern "C" {
    static kCFRunLoopDefaultMode: CFStringRef;

    fn CFStringCreateWithBytes(
        alloc: CFAllocatorRef,
        bytes: *const u8,
        num_bytes: CFIndex,
        encoding: u32,
        is_external_representation: bool,
    ) -> CFStringRef;
    fn CFArrayCreate(
        allocator: CFAllocatorRef,
        values: *const *const c_void,
        num_values: CFIndex,
        callbacks: *const c_void,
    ) -> CFArrayRef;
    fn CFRelease(cf: *const c_void);
    fn CFRetain(cf: *const c_void) -> *const c_void;
    fn CFRunLoopGetCurrent() -> CFRunLoopRef;
    fn CFRunLoopRun();
    fn CFRunLoopStop(rl: CFRunLoopRef);

    fn FSEventStreamCreate(
        allocator: CFAllocatorRef,
        callback: FSEventStreamCallback,
        context: *mut FSEventStreamContext,
        paths_to_watch: CFArrayRef,
        since_when: FSEventStreamEventId,
        latency: CFTimeInterval,
        flags: FSEventStreamCreateFlags,
    ) -> FSEventStreamRef;
    fn FSEventStreamScheduleWithRunLoop(
        stream_ref: FSEventStreamRef,
        run_loop: CFRunLoopRef,
        run_loop_mode: CFStringRef,
    );
    fn FSEventStreamStart(stream_ref: FSEventStreamRef) -> bool;
    fn FSEventStreamStop(stream_ref: FSEventStreamRef);
    fn FSEventStreamInvalidate(stream_ref: FSEventStreamRef);
    fn FSEventStreamRelease(stream_ref: FSEventStreamRef);
}

/// Verifies exact on-disk casing on APFS/HFS+ via `fcntl(fd, F_GETPATH)`.
pub fn verify_on_disk_casing(path: &Path) -> Option<PathBuf> {
    let c_path = CString::new(path.as_os_str().as_bytes()).ok()?;
    let fd = unsafe { libc::open(c_path.as_ptr(), libc::O_RDONLY | libc::O_SYMLINK) };
    if fd < 0 {
        return None;
    }

    let mut buf = [0u8; libc::PATH_MAX as usize];
    let rc = unsafe { libc::fcntl(fd, libc::F_GETPATH, buf.as_mut_ptr()) };
    unsafe {
        libc::close(fd);
    }

    if rc < 0 {
        return None;
    }

    let nul_pos = buf.iter().position(|&b| b == 0).unwrap_or(buf.len());
    let s = std::str::from_utf8(&buf[..nul_pos]).ok()?;
    Some(PathBuf::from(s))
}

struct CallbackContext {
    watch_id: String,
    canonical_root: PathBuf,
    recursive: bool,
    ignore_dirs: Vec<String>,
    tx: Sender<RawWatchEvent>,
}

extern "C" fn fs_events_callback(
    _stream_ref: ConstFSEventStreamRef,
    client_callback_info: *mut c_void,
    num_events: usize,
    event_paths: *mut c_void,
    event_flags: *const FSEventStreamEventFlags,
    _event_ids: *const FSEventStreamEventId,
) {
    if client_callback_info.is_null() || event_paths.is_null() || event_flags.is_null() {
        return;
    }

    let ctx = unsafe { &*(client_callback_info as *const CallbackContext) };
    let paths_ptr = event_paths as *const *const c_char;

    for i in 0..num_events {
        let flags = unsafe { *event_flags.add(i) };
        if (flags
            & (K_FS_EVENT_STREAM_EVENT_FLAG_MUST_SCAN_SUB_DIRS
                | K_FS_EVENT_STREAM_EVENT_FLAG_USER_DROPPED
                | K_FS_EVENT_STREAM_EVENT_FLAG_KERNEL_DROPPED
                | K_FS_EVENT_STREAM_EVENT_FLAG_ROOT_CHANGED))
            != 0
        {
            let _ = ctx.tx.send(RawWatchEvent::Overflow {
                watch_id: ctx.watch_id.clone(),
                reason: "watcher_overflow".to_string(),
                message: Some(format!("FSEvents overflow flags=0x{flags:x}")),
            });
            continue;
        }

        let raw_c_path = unsafe { *paths_ptr.add(i) };
        if raw_c_path.is_null() {
            continue;
        }
        let Ok(raw_str) = unsafe { CStr::from_ptr(raw_c_path) }.to_str() else {
            continue;
        };

        let raw_path = PathBuf::from(raw_str);
        // Verify exact on-disk casing with fcntl(F_GETPATH) when file still exists.
        let effective_path = verify_on_disk_casing(&raw_path).unwrap_or(raw_path);

        let Ok(rel) = effective_path.strip_prefix(&ctx.canonical_root) else {
            continue;
        };
        let rel_str = rel.to_string_lossy().replace('\\', "/");
        if rel_str.is_empty() {
            continue;
        }

        if !ctx.recursive && rel_str.contains('/') {
            continue;
        }

        if is_ignored_relative_path(&rel_str, &ctx.ignore_dirs) {
            continue;
        }

        if let Some(name) = effective_path.file_name().and_then(|n| n.to_str())
            && (is_ignored_file_name(name) || is_ignored_dir_segment(name, &ctx.ignore_dirs))
        {
            continue;
        }

        let _ = ctx.tx.send(RawWatchEvent::Change {
            watch_id: ctx.watch_id.clone(),
            rel_path: rel_str,
        });
    }
}

struct SendRunLoop(CFRunLoopRef);
unsafe impl Send for SendRunLoop {}

struct ActiveMacWatch {
    run_loop: Arc<Mutex<Option<SendRunLoop>>>,
    worker: Option<JoinHandle<()>>,
}

impl ActiveMacWatch {
    fn stop(mut self) {
        if let Some(rl) = self.run_loop.lock().unwrap().take() {
            unsafe {
                CFRunLoopStop(rl.0);
                CFRelease(rl.0);
            }
        }
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

pub struct MacOsFsEventsBackend {
    tx: Sender<RawWatchEvent>,
    watches: Mutex<HashMap<String, ActiveMacWatch>>,
}

impl MacOsFsEventsBackend {
    pub fn new(tx: Sender<RawWatchEvent>) -> Self {
        Self {
            tx,
            watches: Mutex::new(HashMap::new()),
        }
    }

    pub fn add_watch(&self, spec: WatchSpec) -> io::Result<WatchAddResult> {
        let meta = fs::metadata(&spec.root)?;
        if !meta.is_dir() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "watch root must be a directory",
            ));
        }

        let canonical_root = verify_on_disk_casing(&spec.root)
            .or_else(|| fs::canonicalize(&spec.root).ok())
            .unwrap_or_else(|| spec.root.clone());

        self.remove_watch(&spec.watch_id);

        let watch_id = spec.watch_id.clone();
        let tx = self.tx.clone();
        let run_loop_slot: Arc<Mutex<Option<SendRunLoop>>> = Arc::new(Mutex::new(None));
        let ready_slot = Arc::clone(&run_loop_slot);
        let (started_tx, started_rx) = std::sync::mpsc::channel::<io::Result<()>>();

        let worker = thread::Builder::new()
            .name(format!("local-mirror-fsevents-{}", spec.watch_id))
            .spawn(move || {
                let root_bytes = canonical_root.as_os_str().as_bytes();
                let cf_path = unsafe {
                    CFStringCreateWithBytes(
                        std::ptr::null(),
                        root_bytes.as_ptr(),
                        root_bytes.len() as CFIndex,
                        K_CF_STRING_ENCODING_UTF8,
                        false,
                    )
                };
                if cf_path.is_null() {
                    let _ =
                        started_tx.send(Err(io::Error::other("CFStringCreateWithBytes failed")));
                    return;
                }

                let path_values = [cf_path];
                let paths_array = unsafe {
                    CFArrayCreate(std::ptr::null(), path_values.as_ptr(), 1, std::ptr::null())
                };
                unsafe { CFRelease(cf_path) };

                if paths_array.is_null() {
                    let _ = started_tx.send(Err(io::Error::other("CFArrayCreate failed")));
                    return;
                }

                let boxed_ctx = Box::new(CallbackContext {
                    watch_id: spec.watch_id,
                    canonical_root,
                    recursive: spec.recursive,
                    ignore_dirs: spec.ignore_dirs,
                    tx,
                });
                let ctx_ptr = Box::into_raw(boxed_ctx);

                let mut context = FSEventStreamContext {
                    version: 0,
                    info: ctx_ptr.cast(),
                    retain: None,
                    release: None,
                    copy_description: None,
                };

                let flags = K_FS_EVENT_STREAM_CREATE_FLAG_NO_DEFER
                    | K_FS_EVENT_STREAM_CREATE_FLAG_WATCH_ROOT
                    | K_FS_EVENT_STREAM_CREATE_FLAG_FILE_EVENTS;

                let stream = unsafe {
                    FSEventStreamCreate(
                        std::ptr::null(),
                        fs_events_callback,
                        &mut context,
                        paths_array,
                        K_FS_EVENT_STREAM_EVENT_ID_SINCE_NOW,
                        0.02,
                        flags,
                    )
                };
                unsafe { CFRelease(paths_array) };

                if stream.is_null() {
                    unsafe {
                        drop(Box::from_raw(ctx_ptr));
                    }
                    let _ = started_tx.send(Err(io::Error::other("FSEventStreamCreate failed")));
                    return;
                }

                let rl = unsafe { CFRunLoopGetCurrent() };
                unsafe {
                    CFRetain(rl);
                    FSEventStreamScheduleWithRunLoop(stream, rl, kCFRunLoopDefaultMode);
                }

                let started = unsafe { FSEventStreamStart(stream) };
                if !started {
                    unsafe {
                        FSEventStreamInvalidate(stream);
                        FSEventStreamRelease(stream);
                        CFRelease(rl);
                        drop(Box::from_raw(ctx_ptr));
                    }
                    let _ = started_tx.send(Err(io::Error::other("FSEventStreamStart failed")));
                    return;
                }

                *ready_slot.lock().unwrap() = Some(SendRunLoop(rl));
                let _ = started_tx.send(Ok(()));

                unsafe {
                    CFRunLoopRun();
                    FSEventStreamStop(stream);
                    FSEventStreamInvalidate(stream);
                    FSEventStreamRelease(stream);
                    drop(Box::from_raw(ctx_ptr));
                }
            })
            .map_err(io::Error::other)?;

        started_rx
            .recv()
            .map_err(|_| io::Error::other("FSEvents thread exited before starting"))??;

        self.watches.lock().unwrap().insert(
            watch_id,
            ActiveMacWatch {
                run_loop: run_loop_slot,
                worker: Some(worker),
            },
        );

        Ok(WatchAddResult {
            mode: WatchMode::Native,
            warning: None,
        })
    }

    pub fn remove_watch(&self, watch_id: &str) -> bool {
        let removed = self.watches.lock().unwrap().remove(watch_id);
        if let Some(active) = removed {
            active.stop();
            true
        } else {
            false
        }
    }
}

impl Drop for MacOsFsEventsBackend {
    fn drop(&mut self) {
        let active: Vec<ActiveMacWatch> = {
            let mut guard = self.watches.lock().unwrap();
            guard.drain().map(|(_, v)| v).collect()
        };
        for watch in active {
            watch.stop();
        }
    }
}
