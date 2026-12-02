use crate::scanner::{ScanEntry, SkippedEntry, StatCacheEntry};
use crate::watcher::WatchMode;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

pub const PROTOCOL_VERSION: u32 = 1;
pub const DEFAULT_SETTLE_MS: u64 = 50;

#[derive(Debug, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Command {
    Watch {
        version: u32,
        #[serde(default)]
        request_id: Option<String>,
        watch_id: String,
        root: String,
        #[serde(default = "default_true")]
        recursive: bool,
        #[serde(default)]
        settle_ms: Option<u64>,
        #[serde(default)]
        ignore_dirs: Vec<String>,
        #[serde(default)]
        poll_interval_ms: Option<u64>,
    },
    Unwatch {
        version: u32,
        #[serde(default)]
        request_id: Option<String>,
        watch_id: String,
    },
    Scan {
        version: u32,
        request_id: String,
        root: String,
        #[serde(default)]
        stat_cache: HashMap<String, StatCacheEntry>,
        #[serde(default)]
        max_file_bytes: Option<u64>,
        #[serde(default)]
        ignore_dirs: Vec<String>,
        #[serde(default = "default_true")]
        compute_sha256: bool,
    },
    CloneCow {
        version: u32,
        request_id: String,
        src: String,
        dst: String,
    },
    WriteAtomic {
        version: u32,
        request_id: String,
        path: String,
        content_base64: String,
        #[serde(default)]
        executable: Option<bool>,
    },
    RenameCaseSafe {
        version: u32,
        request_id: String,
        from: String,
        to: String,
    },
    Shutdown {
        version: u32,
    },
}

fn default_true() -> bool {
    true
}

impl Command {
    pub fn version(&self) -> u32 {
        match self {
            Self::Watch { version, .. }
            | Self::Unwatch { version, .. }
            | Self::Scan { version, .. }
            | Self::CloneCow { version, .. }
            | Self::WriteAtomic { version, .. }
            | Self::RenameCaseSafe { version, .. }
            | Self::Shutdown { version } => *version,
        }
    }

    pub fn request_id(&self) -> Option<&str> {
        match self {
            Self::Watch { request_id, .. } | Self::Unwatch { request_id, .. } => {
                request_id.as_deref()
            }
            Self::Scan { request_id, .. }
            | Self::CloneCow { request_id, .. }
            | Self::WriteAtomic { request_id, .. }
            | Self::RenameCaseSafe { request_id, .. } => Some(request_id.as_str()),
            Self::Shutdown { .. } => None,
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Capabilities {
    pub single_fd_multiplex: bool,
    pub overflow_detection: bool,
    pub cow_clone: bool,
    pub atomic_write: bool,
    pub parallel_scan: bool,
    pub hardware_sha256: bool,
}

#[derive(Debug, Serialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Event {
    Hello {
        version: u32,
        helper_version: &'static str,
        pid: u32,
        platform: &'static str,
        arch: &'static str,
        backend: &'static str,
        capabilities: Capabilities,
    },
    WatchAck {
        version: u32,
        #[serde(skip_serializing_if = "Option::is_none")]
        request_id: Option<String>,
        watch_id: String,
        mode: WatchMode,
        #[serde(skip_serializing_if = "Option::is_none")]
        warning: Option<String>,
    },
    UnwatchAck {
        version: u32,
        #[serde(skip_serializing_if = "Option::is_none")]
        request_id: Option<String>,
        watch_id: String,
    },
    Changes {
        version: u32,
        watch_id: String,
        paths: Vec<String>,
    },
    Overflow {
        version: u32,
        watch_id: String,
        reason: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        message: Option<String>,
    },
    ScanResult {
        version: u32,
        request_id: String,
        entries: Vec<ScanEntry>,
        skipped_large: Vec<SkippedEntry>,
        cache_hits: usize,
        hashed_files: usize,
        duration_ms: u64,
    },
    OpResult {
        version: u32,
        request_id: String,
        ok: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        cow_used: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        bytes_written: Option<u64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        error: Option<String>,
    },
    Error {
        version: u32,
        #[serde(skip_serializing_if = "Option::is_none")]
        request_id: Option<String>,
        code: String,
        message: String,
    },
}
