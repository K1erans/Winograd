use crate::filter::is_ignored_relative_path;
use crate::watcher::{RawWatchEvent, WatchAddResult, WatchMode, WatchSpec};
use std::collections::HashMap;
use std::fs;
use std::io;
use std::os::windows::ffi::OsStrExt;
use std::sync::mpsc::Sender;
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use windows_sys::Win32::Foundation::{
    CloseHandle, ERROR_IO_PENDING, ERROR_NOTIFY_ENUM_DIR, ERROR_OPERATION_ABORTED, GetLastError,
    HANDLE, INVALID_HANDLE_VALUE, WAIT_OBJECT_0,
};
use windows_sys::Win32::Storage::FileSystem::{
    CreateFileW, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OVERLAPPED, FILE_LIST_DIRECTORY,
    FILE_NOTIFY_CHANGE_ATTRIBUTES, FILE_NOTIFY_CHANGE_CREATION, FILE_NOTIFY_CHANGE_DIR_NAME,
    FILE_NOTIFY_CHANGE_FILE_NAME, FILE_NOTIFY_CHANGE_LAST_WRITE, FILE_NOTIFY_CHANGE_SIZE,
    FILE_NOTIFY_INFORMATION, FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING,
    ReadDirectoryChangesW,
};
use windows_sys::Win32::System::IO::{CancelIoEx, GetOverlappedResult, OVERLAPPED};
use windows_sys::Win32::System::Threading::{
    CreateEventW, INFINITE, ResetEvent, SetEvent, WaitForMultipleObjects,
};

const NOTIFY_FILTER: u32 = FILE_NOTIFY_CHANGE_FILE_NAME
    | FILE_NOTIFY_CHANGE_DIR_NAME
    | FILE_NOTIFY_CHANGE_ATTRIBUTES
    | FILE_NOTIFY_CHANGE_SIZE
    | FILE_NOTIFY_CHANGE_LAST_WRITE
    | FILE_NOTIFY_CHANGE_CREATION;

struct SendHandle(HANDLE);
unsafe impl Send for SendHandle {}
unsafe impl Sync for SendHandle {}

struct ActiveWinWatch {
    dir_handle: SendHandle,
    stop_event: SendHandle,
    worker: Option<JoinHandle<()>>,
}

impl ActiveWinWatch {
    fn stop(mut self) {
        unsafe {
            SetEvent(self.stop_event.0);
            CancelIoEx(self.dir_handle.0, std::ptr::null());
        }
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
        unsafe {
            CloseHandle(self.stop_event.0);
            CloseHandle(self.dir_handle.0);
        }
    }
}

pub struct WindowsRdcwBackend {
    tx: Sender<RawWatchEvent>,
    watches: Mutex<HashMap<String, ActiveWinWatch>>,
}

impl WindowsRdcwBackend {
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

        self.remove_watch(&spec.watch_id);

        let wide_path: Vec<u16> = spec
            .root
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();

        let dir_handle = unsafe {
            CreateFileW(
                wide_path.as_ptr(),
                FILE_LIST_DIRECTORY,
                FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                std::ptr::null(),
                OPEN_EXISTING,
                FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OVERLAPPED,
                std::ptr::null_mut(),
            )
        };
        if dir_handle == INVALID_HANDLE_VALUE || dir_handle.is_null() {
            return Err(io::Error::last_os_error());
        }

        let stop_event = unsafe { CreateEventW(std::ptr::null(), 1, 0, std::ptr::null()) };
        if stop_event.is_null() {
            unsafe { CloseHandle(dir_handle) };
            return Err(io::Error::last_os_error());
        }

        let io_event = unsafe { CreateEventW(std::ptr::null(), 1, 0, std::ptr::null()) };
        if io_event.is_null() {
            unsafe {
                CloseHandle(stop_event);
                CloseHandle(dir_handle);
            }
            return Err(io::Error::last_os_error());
        }

        let dir_h = Arc::new(SendHandle(dir_handle));
        let stop_h = Arc::new(SendHandle(stop_event));
        let io_h = SendHandle(io_event);
        let worker_dir = Arc::clone(&dir_h);
        let worker_stop = Arc::clone(&stop_h);
        let tx = self.tx.clone();
        let watch_id = spec.watch_id.clone();

        let worker = thread::Builder::new()
            .name(format!("local-mirror-rdcw-{}", spec.watch_id))
            .spawn(move || {
                run_rdcw_loop(worker_dir.0, worker_stop.0, io_h.0, spec, tx);
                unsafe {
                    CloseHandle(io_h.0);
                }
            })
            .map_err(|err| {
                unsafe {
                    CloseHandle(io_event);
                    CloseHandle(stop_event);
                    CloseHandle(dir_handle);
                }
                io::Error::other(err)
            })?;

        self.watches.lock().unwrap().insert(
            watch_id,
            ActiveWinWatch {
                dir_handle: SendHandle(dir_handle),
                stop_event: SendHandle(stop_event),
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

impl Drop for WindowsRdcwBackend {
    fn drop(&mut self) {
        let active: Vec<ActiveWinWatch> = {
            let mut guard = self.watches.lock().unwrap();
            guard.drain().map(|(_, v)| v).collect()
        };
        for watch in active {
            watch.stop();
        }
    }
}

fn run_rdcw_loop(
    dir_handle: HANDLE,
    stop_event: HANDLE,
    io_event: HANDLE,
    spec: WatchSpec,
    tx: Sender<RawWatchEvent>,
) {
    // 64 KB aligned buffer (u32 alignment satisfies FILE_NOTIFY_INFORMATION).
    let mut buffer = vec![0u32; 16_384];
    let buffer_bytes = (buffer.len() * std::mem::size_of::<u32>()) as u32;
    let watch_subtree = if spec.recursive { 1 } else { 0 };

    loop {
        unsafe { ResetEvent(io_event) };
        let mut overlapped: OVERLAPPED = unsafe { std::mem::zeroed() };
        overlapped.hEvent = io_event;

        let mut bytes_returned: u32 = 0;
        let ok = unsafe {
            ReadDirectoryChangesW(
                dir_handle,
                buffer.as_mut_ptr().cast(),
                buffer_bytes,
                watch_subtree,
                NOTIFY_FILTER,
                &mut bytes_returned,
                &mut overlapped,
                None,
            )
        };

        if ok == 0 {
            let err = unsafe { GetLastError() };
            if err == ERROR_NOTIFY_ENUM_DIR {
                let _ = tx.send(RawWatchEvent::Overflow {
                    watch_id: spec.watch_id.clone(),
                    reason: "watcher_overflow".to_string(),
                    message: Some("ERROR_NOTIFY_ENUM_DIR".to_string()),
                });
                continue;
            }
            if err != ERROR_IO_PENDING {
                if err != ERROR_OPERATION_ABORTED {
                    let _ = tx.send(RawWatchEvent::Overflow {
                        watch_id: spec.watch_id.clone(),
                        reason: "watcher_error".to_string(),
                        message: Some(format!("ReadDirectoryChangesW failed: {err}")),
                    });
                }
                break;
            }
        }

        let wait_handles = [stop_event, io_event];
        let waited = unsafe { WaitForMultipleObjects(2, wait_handles.as_ptr(), 0, INFINITE) };
        if waited == WAIT_OBJECT_0 {
            break;
        }
        if waited != WAIT_OBJECT_0 + 1 {
            break;
        }

        let mut transferred: u32 = 0;
        let res = unsafe { GetOverlappedResult(dir_handle, &overlapped, &mut transferred, 0) };
        if res == 0 {
            let err = unsafe { GetLastError() };
            if err == ERROR_NOTIFY_ENUM_DIR {
                let _ = tx.send(RawWatchEvent::Overflow {
                    watch_id: spec.watch_id.clone(),
                    reason: "watcher_overflow".to_string(),
                    message: Some("ERROR_NOTIFY_ENUM_DIR".to_string()),
                });
                continue;
            }
            if err == ERROR_OPERATION_ABORTED {
                break;
            }
            let _ = tx.send(RawWatchEvent::Overflow {
                watch_id: spec.watch_id.clone(),
                reason: "watcher_error".to_string(),
                message: Some(format!("GetOverlappedResult failed: {err}")),
            });
            break;
        }

        if transferred == 0 {
            let _ = tx.send(RawWatchEvent::Overflow {
                watch_id: spec.watch_id.clone(),
                reason: "watcher_overflow".to_string(),
                message: Some("ERROR_NOTIFY_ENUM_DIR (zero-byte notification buffer)".to_string()),
            });
            continue;
        }

        let bytes = unsafe {
            std::slice::from_raw_parts(buffer.as_ptr().cast::<u8>(), transferred as usize)
        };
        let mut offset = 0usize;

        while offset + std::mem::size_of::<FILE_NOTIFY_INFORMATION>() <= bytes.len() {
            let info = unsafe {
                std::ptr::read_unaligned(
                    bytes.as_ptr().add(offset).cast::<FILE_NOTIFY_INFORMATION>(),
                )
            };
            let name_bytes = info.FileNameLength as usize;
            let name_offset = offset + std::mem::offset_of!(FILE_NOTIFY_INFORMATION, FileName);
            if name_offset + name_bytes <= bytes.len() && name_bytes % 2 == 0 {
                let utf16_len = name_bytes / 2;
                let mut utf16 = Vec::with_capacity(utf16_len);
                for chunk in bytes[name_offset..name_offset + name_bytes].chunks_exact(2) {
                    utf16.push(u16::from_le_bytes([chunk[0], chunk[1]]));
                }
                let rel_path = String::from_utf16_lossy(&utf16).replace('\\', "/");
                if !is_ignored_relative_path(&rel_path, &spec.ignore_dirs) {
                    let _ = tx.send(RawWatchEvent::Change {
                        watch_id: spec.watch_id.clone(),
                        rel_path,
                    });
                }
            }

            if info.NextEntryOffset == 0 {
                break;
            }
            offset = offset.saturating_add(info.NextEntryOffset as usize);
        }
    }
}
