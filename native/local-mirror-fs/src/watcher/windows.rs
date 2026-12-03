use crate::watcher::{RawWatchEvent, RootDispatch, RootStream};
use std::io;
use std::os::windows::ffi::OsStrExt;
use std::path::PathBuf;
use std::sync::mpsc::Sender;
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use windows_sys::Win32::Foundation::*;
use windows_sys::Win32::Storage::FileSystem::*;
use windows_sys::Win32::System::IO::{CancelIoEx, GetOverlappedResult, OVERLAPPED};
use windows_sys::Win32::System::Threading::*;

const FILTER: u32 = FILE_NOTIFY_CHANGE_FILE_NAME
    | FILE_NOTIFY_CHANGE_DIR_NAME
    | FILE_NOTIFY_CHANGE_ATTRIBUTES
    | FILE_NOTIFY_CHANGE_SIZE
    | FILE_NOTIFY_CHANGE_LAST_WRITE
    | FILE_NOTIFY_CHANGE_CREATION;

struct SendH(HANDLE);
unsafe impl Send for SendH {}

pub struct WindowsRdcwStream {
    dir_h: SendH,
    stop_ev: SendH,
    worker: Option<JoinHandle<()>>,
}

impl RootStream for WindowsRdcwStream {
    fn start(
        root: PathBuf,
        dispatch: Arc<Mutex<RootDispatch>>,
        tx: Sender<RawWatchEvent>,
    ) -> io::Result<Self> {
        let wide: Vec<u16> = root.as_os_str().encode_wide().chain(Some(0)).collect();
        let share = FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE;
        let flags = FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OVERLAPPED;
        let dir_h = unsafe {
            CreateFileW(
                wide.as_ptr(),
                FILE_LIST_DIRECTORY,
                share,
                std::ptr::null(),
                OPEN_EXISTING,
                flags,
                std::ptr::null_mut(),
            )
        };
        if dir_h == INVALID_HANDLE_VALUE || dir_h.is_null() {
            return Err(io::Error::last_os_error());
        }
        let stop_ev = unsafe { CreateEventW(std::ptr::null(), 1, 0, std::ptr::null()) };
        let io_ev = unsafe { CreateEventW(std::ptr::null(), 1, 0, std::ptr::null()) };
        if stop_ev.is_null() || io_ev.is_null() {
            unsafe {
                if !io_ev.is_null() {
                    CloseHandle(io_ev);
                }
                if !stop_ev.is_null() {
                    CloseHandle(stop_ev);
                }
                CloseHandle(dir_h);
            }
            return Err(io::Error::last_os_error());
        }
        let (dh, sh, ih) = (SendH(dir_h), SendH(stop_ev), SendH(io_ev));
        let worker = thread::spawn(move || run_rdcw(dh, sh, ih, dispatch, tx));
        Ok(Self {
            dir_h: SendH(dir_h),
            stop_ev: SendH(stop_ev),
            worker: Some(worker),
        })
    }

    fn stop(mut self) {
        // Worker cancels pending overlapped I/O and waits for GetOverlappedResult(..., TRUE) before dropping buffers (C1).
        unsafe { SetEvent(self.stop_ev.0) };
        if let Some(w) = self.worker.take() {
            let _ = w.join();
        }
        unsafe {
            CloseHandle(self.stop_ev.0);
            CloseHandle(self.dir_h.0);
        }
    }
}

fn run_rdcw(
    dir_h: SendH,
    stop_ev: SendH,
    io_ev: SendH,
    dispatch: Arc<Mutex<RootDispatch>>,
    tx: Sender<RawWatchEvent>,
) {
    let (dir_h, stop_ev, io_ev) = (dir_h.0, stop_ev.0, io_ev.0);
    let mut buf: Box<[u32]> = vec![0u32; 16_384].into_boxed_slice();
    let buf_bytes = (buf.len() * std::mem::size_of::<u32>()) as u32;
    let mut ov: Box<OVERLAPPED> = Box::new(unsafe { std::mem::zeroed() });
    let ov_err = |r: &str, m: String| dispatch.lock().unwrap().emit_overflow(&tx, r, Some(m));

    loop {
        unsafe { ResetEvent(io_ev) };
        *ov = unsafe { std::mem::zeroed() };
        ov.hEvent = io_ev;
        let mut ret = 0u32;
        if unsafe {
            ReadDirectoryChangesW(
                dir_h,
                buf.as_mut_ptr().cast(),
                buf_bytes,
                1,
                FILTER,
                &mut ret,
                ov.as_mut(),
                None,
            )
        } == 0
        {
            let e = unsafe { GetLastError() };
            if e == ERROR_NOTIFY_ENUM_DIR {
                ov_err("watcher_overflow", "ERROR_NOTIFY_ENUM_DIR".into());
                continue;
            }
            if e != ERROR_IO_PENDING {
                if e != ERROR_OPERATION_ABORTED {
                    ov_err("watcher_error", format!("RDCW: {e}"));
                }
                break;
            }
        }
        if unsafe { WaitForMultipleObjects(2, [stop_ev, io_ev].as_ptr(), 0, INFINITE) }
            != WAIT_OBJECT_0 + 1
        {
            // Cancel pending IRP and wait until kernel finishes referencing buf/ov/io_ev (C1).
            unsafe {
                CancelIoEx(dir_h, ov.as_mut());
                let mut c = 0u32;
                GetOverlappedResult(dir_h, ov.as_ref(), &mut c, 1);
            }
            break;
        }
        let mut n = 0u32;
        if unsafe { GetOverlappedResult(dir_h, ov.as_ref(), &mut n, 0) } == 0 {
            let e = unsafe { GetLastError() };
            if e == ERROR_NOTIFY_ENUM_DIR {
                ov_err("watcher_overflow", "ERROR_NOTIFY_ENUM_DIR".into());
                continue;
            }
            if e != ERROR_OPERATION_ABORTED {
                ov_err("watcher_error", format!("GetOverlappedResult: {e}"));
            }
            break;
        }
        if n == 0 {
            ov_err("watcher_overflow", "ERROR_NOTIFY_ENUM_DIR".into());
            continue;
        }
        let bytes = unsafe { std::slice::from_raw_parts(buf.as_ptr().cast::<u8>(), n as usize) };
        let (mut off, table) = (0usize, dispatch.lock().unwrap());
        while off + std::mem::size_of::<FILE_NOTIFY_INFORMATION>() <= bytes.len() {
            let info = unsafe {
                std::ptr::read_unaligned(bytes.as_ptr().add(off).cast::<FILE_NOTIFY_INFORMATION>())
            };
            let (nb, no) = (
                info.FileNameLength as usize,
                off + std::mem::offset_of!(FILE_NOTIFY_INFORMATION, FileName),
            );
            if no + nb <= bytes.len() && nb.is_multiple_of(2) {
                let u16s: Vec<_> = bytes[no..no + nb]
                    .chunks_exact(2)
                    .map(|c| u16::from_le_bytes([c[0], c[1]]))
                    .collect();
                let rel = String::from_utf16_lossy(&u16s).replace('\\', "/");
                if !rel.is_empty() {
                    table.dispatch_change(&tx, &rel);
                }
            }
            if info.NextEntryOffset == 0 {
                break;
            }
            off = off.saturating_add(info.NextEntryOffset as usize);
        }
    }
    unsafe { CloseHandle(io_ev) };
}
