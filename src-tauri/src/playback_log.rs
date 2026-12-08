//! Optional, bounded playback diagnostics. Never write media URLs, credentials or response bodies.
use once_cell::sync::Lazy;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs::{self, File, OpenOptions};
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use crate::logging::{
    clear_debug_files, debug_used_bytes, log_file_limits, normalize_log_limit_mb,
    read_tail_window, set_debug_file_limit, trim_debug_files, trim_rotated_pair,
    DEFAULT_LOG_LIMIT_MB,
};
use tauri::Manager;

// 文件分享/导出通道按文件保留最新尾部保护上限（兼容大上限与无上限模式，防止异常大文件撑爆内存）。
const MAX_FULL_PLAYBACK_FILE: usize = 32 * 1024 * 1024;
const MAX_FULL_DEBUG: usize = 8 * 1024 * 1024;
const FLUSH_BUFFER_BYTES: usize = 8 * 1024;
const FLUSH_INTERVAL: Duration = Duration::from_secs(2);
const ASYNC_LOG_CHANNEL_CAP: usize = 512;
static ENABLED: AtomicBool = AtomicBool::new(false);
static SEQ: AtomicU64 = AtomicU64::new(0);
static LOG: Lazy<Mutex<Journal>> = Lazy::new(|| Mutex::new(Journal::default()));

enum AsyncLogMsg {
    Record {
        event: String,
        data: Value,
        ts: String,
        seq: u64,
        strict: bool,
    },
    Flush(std::sync::mpsc::SyncSender<()>),
}

static ASYNC_LOG_TX: std::sync::OnceLock<Option<std::sync::mpsc::SyncSender<AsyncLogMsg>>> =
    std::sync::OnceLock::new();

fn run_async_log_writer(rx: std::sync::mpsc::Receiver<AsyncLogMsg>) {
    while let Ok(first) = rx.recv() {
        match first {
            AsyncLogMsg::Flush(ack) => {
                if let Ok(mut log) = LOG.lock() {
                    log.flush_writer();
                }
                let _ = ack.send(());
            }
            AsyncLogMsg::Record {
                event,
                data,
                ts,
                seq,
                strict,
            } => {
                let mut pending_flush: Option<std::sync::mpsc::SyncSender<()>> = None;
                if let Ok(mut log) = LOG.lock() {
                    if log.enabled {
                        let limit = log.playback_file_limit();
                        if let Err(e) =
                            log.append_prepared(&event, data, &ts, seq, strict, limit, false)
                        {
                            log.error = Some(e);
                        }
                    }
                    // Coalesce immediately queued records under one lock acquisition.
                    while let Ok(next) = rx.try_recv() {
                        match next {
                            AsyncLogMsg::Record {
                                event,
                                data,
                                ts,
                                seq,
                                strict,
                            } => {
                                if log.enabled {
                                    let limit = log.playback_file_limit();
                                    if let Err(e) = log.append_prepared(
                                        &event, data, &ts, seq, strict, limit, false,
                                    ) {
                                        log.error = Some(e);
                                    }
                                }
                            }
                            AsyncLogMsg::Flush(ack) => {
                                log.flush_writer();
                                pending_flush = Some(ack);
                                break;
                            }
                        }
                    }
                }
                if let Some(ack) = pending_flush {
                    let _ = ack.send(());
                }
            }
        }
    }
}

fn async_log_sender() -> Option<&'static std::sync::mpsc::SyncSender<AsyncLogMsg>> {
    ASYNC_LOG_TX
        .get_or_init(|| {
            let (tx, rx) = std::sync::mpsc::sync_channel::<AsyncLogMsg>(ASYNC_LOG_CHANNEL_CAP);
            std::thread::Builder::new()
                .name("hghubx-pblog".into())
                .spawn(move || run_async_log_writer(rx))
                .ok()
                .map(|_| tx)
        })
        .as_ref()
}

/// Drain all queued `record()` events and flush the writer before inspecting, rotating,
/// clearing, exporting, or exiting. Must NEVER be called while holding `LOG`.
fn drain_async_writer() {
    let Some(Some(tx)) = ASYNC_LOG_TX.get() else {
        return;
    };
    let (ack_tx, ack_rx) = std::sync::mpsc::sync_channel::<()>(0);
    if tx.send(AsyncLogMsg::Flush(ack_tx)).is_ok() {
        let _ = ack_rx.recv_timeout(Duration::from_secs(2));
    }
}

struct Journal {
    dir: Option<PathBuf>,
    export_cache_dir: Option<PathBuf>,
    enabled: bool,
    limit_mb: u64,
    error: Option<String>,
    last_export: Option<PathBuf>,
    writer: Option<BufWriter<File>>,
    writer_path: Option<PathBuf>,
    writer_bytes: u64,
    buffered_bytes: usize,
    last_flush: Option<Instant>,
}

impl Default for Journal {
    fn default() -> Self {
        Self {
            dir: None,
            export_cache_dir: None,
            enabled: false,
            limit_mb: DEFAULT_LOG_LIMIT_MB,
            error: None,
            last_export: None,
            writer: None,
            writer_path: None,
            writer_bytes: 0,
            buffered_bytes: 0,
            last_flush: None,
        }
    }
}

fn is_urgent_event(event: &str) -> bool {
    matches!(
        event,
        "diagnostics.toggle" | "process.start" | "security.origin_denied"
    ) || event.contains("error")
        || event.contains("fail")
        || event.contains("timeout")
        || event.contains("panic")
        || event.contains("abort")
        || event.contains("denied")
}

struct SizeLimitWriter {
    len: usize,
    max: usize,
}

impl Write for SizeLimitWriter {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.len = self.len.saturating_add(buf.len());
        if self.len > self.max {
            return Err(std::io::Error::other("limit"));
        }
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

fn json_exceeds_limit(value: &Value, max: usize) -> bool {
    let mut counter = SizeLimitWriter { len: 0, max };
    serde_json::to_writer(&mut counter, value).is_err()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    enabled: bool,
    path: Option<String>,
    error: Option<String>,
    limit_mb: u64,
    unlimited: bool,
    used_bytes: u64,
    limit_bytes: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClearReport {
    freed_bytes: u64,
    remaining_bytes: u64,
    status: Status,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FullExport {
    filename: String,
    path: Option<String>,
    content: String,
    bytes: usize,
    line_count: usize,
    truncated: bool,
    native_opened: bool,
    native_outcome: Option<String>,
    native_error: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeExportResult {
    opened: bool,
    outcome: String,
    detail: Option<String>,
}

#[derive(Deserialize)]
pub struct Entry {
    event: String,
    data: Value,
}

pub fn enabled() -> bool {
    ENABLED.load(Ordering::Relaxed)
}

pub fn resource_id(raw: &str) -> String {
    let hash = raw
        .as_bytes()
        .iter()
        .fold(2166136261u32, |h, b| (h ^ *b as u32).wrapping_mul(16777619));
    format!("r{hash:08x}")
}

pub fn error_kind(error: &str) -> &'static str {
    if error.starts_with("SEC_POLICY_")
        || error.contains("禁止")
        || error.contains("只允许")
        || error.contains("控制字符")
    {
        if error == "SEC_POLICY_HTTPS_DOWNGRADE" || error.contains("降级") {
            "https_downgrade_denied"
        } else if matches!(error, "SEC_POLICY_PRIVATE_ADDR" | "SEC_POLICY_LOCAL_HOST")
            || error.contains("内网")
            || error.contains("保留地址")
        {
            "private_address_denied"
        } else {
            "target_policy_denied"
        }
    } else if error.starts_with("NET_DNS")
        || error.starts_with("error.netDiagDns")
        || error.starts_with("diag.dns")
        || error.contains("DNS")
    {
        "dns_error"
    } else if error == "NET_TIMEOUT"
        || error == "error.netDiagTimeout"
        || error == "diag.tcpSynTimeout"
        || error.contains("超时")
        || error.to_ascii_lowercase().contains("timeout")
        || error.to_ascii_lowercase().contains("timed out")
    {
        "timeout"
    } else if error.starts_with("HTTP ") {
        "http_error"
    } else if error.starts_with("NET_REDIRECT")
        || error.starts_with("error.netDiagRedirect")
        || error.contains("重定向")
    {
        "redirect_error"
    } else {
        "transport_error"
    }
}

// Defense in depth for frontend entries: no arbitrary URL/message/header fields reach disk.
fn scrub(value: &Value, depth: usize) -> Value {
    if depth > 5 {
        return Value::Null;
    }
    match value {
        Value::String(s) => {
            if s.contains("://") || s.to_ascii_lowercase().contains("%3a") {
                json!("[redacted]")
            } else {
                json!(s.chars().take(160).collect::<String>())
            }
        }
        Value::Array(items) => {
            Value::Array(items.iter().take(24).map(|v| scrub(v, depth + 1)).collect())
        }
        Value::Object(map) => Value::Object(
            map.iter()
                .take(64)
                .filter_map(|(key, v)| {
                    let k = key.to_ascii_lowercase();
                    if [
                        "url",
                        "src",
                        "token",
                        "password",
                        "cookie",
                        "authorization",
                        "body",
                        "message",
                        "reason",
                    ]
                    .iter()
                    .any(|s| k.contains(s))
                    {
                        None
                    } else {
                        Some((key.chars().take(64).collect(), scrub(v, depth + 1)))
                    }
                })
                .collect(),
        ),
        _ => value.clone(),
    }
}

fn is_private_export_file(path: &Path) -> bool {
    if !path.is_file() {
        return false;
    }
    let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
        return false;
    };
    name.starts_with("hghubx-logs-") && name.ends_with(".jsonl.txt")
}

fn exports_used_bytes(dir: &Path) -> u64 {
    let Ok(entries) = fs::read_dir(dir) else {
        return 0;
    };
    entries
        .flatten()
        .filter_map(|entry| {
            let path = entry.path();
            if is_private_export_file(&path) {
                Some(fs::metadata(&path).map(|m| m.len()).unwrap_or(0))
            } else {
                None
            }
        })
        .fold(0u64, u64::saturating_add)
}

fn clear_private_exports(dir: &Path) -> Result<u64, String> {
    let Ok(entries) = fs::read_dir(dir) else {
        return Ok(0);
    };
    let mut freed = 0u64;
    for entry in entries.flatten() {
        let path = entry.path();
        if is_private_export_file(&path) {
            let len = fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
            fs::remove_file(&path).map_err(|_| "error.logClearTempExportFailed")?;
            freed = freed.saturating_add(len);
        }
    }
    Ok(freed)
}

impl Journal {
    fn playback_file_limit(&self) -> Option<u64> {
        log_file_limits(self.limit_mb).0
    }

    fn used_bytes(&self) -> u64 {
        let Some(dir) = self.dir.as_ref() else {
            return 0;
        };
        let playback_bytes = ["playback.log", "playback.previous.log"]
            .iter()
            .map(|name| fs::metadata(dir.join(name)).map(|m| m.len()).unwrap_or(0))
            .fold(0u64, u64::saturating_add);
        let debug_bytes = debug_used_bytes(dir);
        let local_exports = dir.join("exports");
        let mut export_bytes = exports_used_bytes(&local_exports);
        if let Some(cache_exports) = self.export_cache_dir.as_ref() {
            if cache_exports != &local_exports {
                export_bytes = export_bytes.saturating_add(exports_used_bytes(cache_exports));
            }
        }
        playback_bytes
            .saturating_add(debug_bytes)
            .saturating_add(export_bytes)
    }

    fn flush_writer(&mut self) {
        if let Some(writer) = self.writer.as_mut() {
            let _ = writer.flush();
        }
        self.buffered_bytes = 0;
        self.last_flush = Some(Instant::now());
    }

    fn close_writer(&mut self) {
        self.flush_writer();
        self.writer = None;
        self.writer_path = None;
        self.writer_bytes = 0;
        self.buffered_bytes = 0;
        self.last_flush = None;
    }

    fn ensure_writer(&mut self, path: &Path) -> Result<&mut BufWriter<File>, String> {
        if self.writer.is_none() || self.writer_path.as_deref() != Some(path) {
            self.close_writer();
            let file = OpenOptions::new()
                .create(true)
                .append(true)
                .open(path)
                .map_err(|_| "error.logWriteFailed".to_string())?;
            let len = file.metadata().map(|m| m.len()).unwrap_or(0);
            self.writer = Some(BufWriter::with_capacity(16 * 1024, file));
            self.writer_path = Some(path.to_path_buf());
            self.writer_bytes = len;
            self.buffered_bytes = 0;
            self.last_flush = Some(Instant::now());
        }
        self.writer
            .as_mut()
            .ok_or_else(|| "error.logWriteFailed".to_string())
    }

    fn status(&mut self) -> Status {
        self.flush_writer();
        let unlimited = self.limit_mb == 0;
        Status {
            enabled: self.enabled,
            path: self
                .dir
                .as_ref()
                .map(|d| d.join("playback.log").display().to_string()),
            error: self.error.clone(),
            limit_mb: self.limit_mb,
            unlimited,
            used_bytes: self.used_bytes(),
            limit_bytes: self.limit_mb.saturating_mul(1024 * 1024),
        }
    }

    fn persist_config(&self, enabled: bool, limit_mb: u64) -> Result<(), String> {
        let dir = self.dir.as_ref().ok_or("error.logDirUninitialized")?;
        let temp = dir.join("playback-diagnostics.json.tmp");
        fs::write(&temp, json!({"enabled": enabled, "limitMb": limit_mb}).to_string())
            .and_then(|_| fs::rename(&temp, dir.join("playback-diagnostics.json")))
            .map_err(|_| {
                let _ = fs::remove_file(&temp);
                "error.logSaveSettingsFailed".to_string()
            })
    }

    fn append(&mut self, event: &str, data: Value, limit: Option<u64>) -> Result<(), String> {
        self.append_inner(event, data, limit, false)
    }

    fn append_inner(
        &mut self,
        event: &str,
        data: Value,
        limit: Option<u64>,
        flush_now: bool,
    ) -> Result<(), String> {
        let ts = crate::logging::utc_timestamp()?;
        let seq = SEQ.fetch_add(1, Ordering::Relaxed);
        let strict = crate::network_policy::strict_security();
        self.append_prepared(event, data, &ts, seq, strict, limit, flush_now)
    }

    #[allow(clippy::too_many_arguments)]
    fn append_prepared(
        &mut self,
        event: &str,
        data: Value,
        ts: &str,
        seq: u64,
        strict: bool,
        limit: Option<u64>,
        flush_now: bool,
    ) -> Result<(), String> {
        let dir = self.dir.clone().ok_or("error.logDirUninitialized")?;
        let path = dir.join("playback.log");
        let line = json!({ "ts": ts, "pid": std::process::id(), "seq": seq, "event": event, "strict": strict, "data": scrub(&data, 0) }).to_string() + "\n";
        let line_len = line.len() as u64;
        if let Some(max_bytes) = limit {
            let current_len = if self.writer.is_some() && self.writer_path.as_deref() == Some(path.as_path()) {
                self.writer_bytes
            } else {
                fs::metadata(&path).map(|m| m.len()).unwrap_or(0)
            };
            if current_len > 0 && current_len.saturating_add(line_len) > max_bytes {
                self.close_writer();
                let previous = dir.join("playback.previous.log");
                if previous.exists() {
                    fs::remove_file(&previous).map_err(|_| "error.logRotateFailed")?;
                }
                if path.exists() {
                    fs::rename(&path, previous).map_err(|_| "error.logRotateFailed")?;
                }
            }
        }
        let next_buffered = self.buffered_bytes.saturating_add(line.len());
        let need_flush = flush_now
            || next_buffered >= FLUSH_BUFFER_BYTES
            || is_urgent_event(event)
            || self
                .last_flush
                .is_some_and(|last| last.elapsed() >= FLUSH_INTERVAL);
        {
            let writer = self.ensure_writer(&path)?;
            writer
                .write_all(line.as_bytes())
                .map_err(|_| "error.logWriteFailed".to_string())?;
            if need_flush {
                writer
                    .flush()
                    .map_err(|_| "error.logWriteFailed".to_string())?;
            }
        }
        self.writer_bytes = self.writer_bytes.saturating_add(line_len);
        if need_flush {
            self.buffered_bytes = 0;
            self.last_flush = Some(Instant::now());
        } else {
            self.buffered_bytes = next_buffered;
        }
        Ok(())
    }

    fn set(&mut self, on: bool) -> Result<(), String> {
        let dir = self.dir.clone().ok_or("error.logDirUninitialized")?;
        if on {
            OpenOptions::new()
                .create(true)
                .append(true)
                .open(dir.join("playback.log"))
                .map_err(|_| "error.logCreateFailed")?;
        }
        self.persist_config(on, self.limit_mb)?;
        self.enabled = on;
        self.error = None;
        let limit = self.playback_file_limit();
        if let Err(e) = self.append(
            "diagnostics.toggle",
            json!({"enabled": on, "version": app_version(), "os": std::env::consts::OS}),
            limit,
        ) {
            self.error = Some(e);
        }
        if !on {
            self.close_writer();
        }
        Ok(())
    }

    fn set_limit_mb(&mut self, limit_mb: u64) -> Result<(), String> {
        let valid = normalize_log_limit_mb(limit_mb)
            .ok_or_else(|| "error.logLimitRangeInvalid".to_string())?;
        let dir = self.dir.clone().ok_or("error.logDirUninitialized")?;
        self.persist_config(self.enabled, valid)?;
        self.limit_mb = valid;
        self.close_writer();
        let (playback_limit, debug_limit) = log_file_limits(valid);
        set_debug_file_limit(debug_limit);
        if let Some(pb_limit) = playback_limit {
            trim_rotated_pair(&dir, "playback.log", "playback.previous.log", pb_limit)?;
        }
        if let Some(dbg_limit) = debug_limit {
            trim_debug_files(&dir, dbg_limit)?;
        }
        self.error = None;
        Ok(())
    }

    fn clear_logs(&mut self) -> Result<ClearReport, String> {
        let dir = self.dir.clone().ok_or("error.logDirUninitialized")?;
        self.close_writer();
        let mut freed = 0u64;
        for name in ["playback.log", "playback.previous.log"] {
            let path = dir.join(name);
            if path.exists() {
                let len = fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
                fs::remove_file(&path).map_err(|_| "error.logClearFailed")?;
                freed = freed.saturating_add(len);
            }
        }
        freed = freed.saturating_add(clear_debug_files(&dir)?);
        let local_exports = dir.join("exports");
        freed = freed.saturating_add(clear_private_exports(&local_exports)?);
        if let Some(cache_exports) = self.export_cache_dir.as_ref() {
            if cache_exports != &local_exports {
                freed = freed.saturating_add(clear_private_exports(cache_exports)?);
            }
        }
        self.last_export = None;
        self.error = None;
        let status = self.status();
        let remaining_bytes = status.used_bytes;
        Ok(ClearReport {
            freed_bytes: freed,
            remaining_bytes,
            status,
        })
    }
}

fn app_version() -> &'static str {
    option_env!("HGHUBX_APP_VERSION")
        .filter(|v| !v.is_empty())
        .unwrap_or(env!("CARGO_PKG_VERSION"))
}

pub fn bind(dir: &Path) {
    drain_async_writer();
    if let Ok(mut log) = LOG.lock() {
        log.close_writer();
        log.dir = Some(dir.to_path_buf());
        let saved = fs::read_to_string(dir.join("playback-diagnostics.json"))
            .ok()
            .and_then(|s| serde_json::from_str::<Value>(&s).ok());
        log.enabled = saved
            .as_ref()
            .and_then(|v| v["enabled"].as_bool())
            .unwrap_or(false);
        log.limit_mb = saved
            .as_ref()
            .and_then(|v| v["limitMb"].as_u64())
            .and_then(normalize_log_limit_mb)
            .unwrap_or(DEFAULT_LOG_LIMIT_MB);
        let (playback_limit, debug_limit) = log_file_limits(log.limit_mb);
        set_debug_file_limit(debug_limit);
        ENABLED.store(log.enabled, Ordering::Relaxed);
        if log.enabled {
            if let Err(e) = log.append(
                "process.start",
                json!({"version": app_version(), "os": std::env::consts::OS}),
                playback_limit,
            ) {
                log.error = Some(e);
            }
        }
    }
}

pub fn bind_export_dir(dir: &Path) {
    if let Ok(mut log) = LOG.lock() {
        log.export_cache_dir = Some(dir.to_path_buf());
    }
}

pub fn record(event: &str, data: Value) {
    if !enabled() {
        return;
    }
    let Ok(ts) = crate::logging::utc_timestamp() else {
        return;
    };
    let seq = SEQ.fetch_add(1, Ordering::Relaxed);
    let strict = crate::network_policy::strict_security();
    if let Some(tx) = async_log_sender() {
        let _ = tx.try_send(AsyncLogMsg::Record {
            event: event.to_string(),
            data,
            ts,
            seq,
            strict,
        });
        return;
    }
    if let Ok(mut log) = LOG.lock() {
        if log.enabled {
            let limit = log.playback_file_limit();
            if let Err(e) = log.append_prepared(event, data, &ts, seq, strict, limit, false) {
                log.error = Some(e);
            }
        }
    }
}

#[tauri::command]
pub async fn playback_log_status() -> Result<Status, String> {
    tauri::async_runtime::spawn_blocking(|| {
        drain_async_writer();
        Ok(LOG.lock().map_err(|_| "error.logLockFailed")?.status())
    })
    .await
    .map_err(|_| "error.logLockFailed".to_string())?
}

#[tauri::command]
pub async fn playback_log_set(enabled: bool) -> Result<Status, String> {
    tauri::async_runtime::spawn_blocking(move || {
        drain_async_writer();
        let mut log = LOG.lock().map_err(|_| "error.logLockFailed")?;
        let result = log.set(enabled);
        ENABLED.store(log.enabled, Ordering::Relaxed);
        result?;
        Ok(log.status())
    })
    .await
    .map_err(|_| "error.logLockFailed".to_string())?
}

#[tauri::command]
pub async fn playback_log_set_limit(limit_mb: u64) -> Result<Status, String> {
    tauri::async_runtime::spawn_blocking(move || {
        drain_async_writer();
        let mut log = LOG.lock().map_err(|_| "error.logLockFailed")?;
        log.set_limit_mb(limit_mb)?;
        Ok(log.status())
    })
    .await
    .map_err(|_| "error.logLockFailed".to_string())?
}

#[tauri::command]
pub async fn playback_log_clear() -> Result<ClearReport, String> {
    tauri::async_runtime::spawn_blocking(|| {
        drain_async_writer();
        let mut log = LOG.lock().map_err(|_| "error.logLockFailed")?;
        log.clear_logs()
    })
    .await
    .map_err(|_| "error.logLockFailed".to_string())?
}

pub fn flush() {
    drain_async_writer();
    if let Ok(mut log) = LOG.lock() {
        log.flush_writer();
    }
}

#[tauri::command]
pub async fn playback_log_write(entries: Vec<Entry>) -> Result<(), String> {
    if !enabled() {
        return Ok(());
    }
    if entries.len() > 128 {
        return Err("error.logBatchTooLarge".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        drain_async_writer();
        let mut log = LOG.lock().map_err(|_| "error.logLockFailed")?;
        if !log.enabled {
            return Ok(());
        }
        let limit = log.playback_file_limit();
        for entry in entries {
            if entry.event.len() > 80
                || !entry
                    .event
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
                || json_exceeds_limit(&entry.data, 8192)
            {
                log.flush_writer();
                return Err("error.logEntryInvalid".into());
            }
            log.append_inner(&format!("web.{}", entry.event), entry.data, limit, false)?;
        }
        if log.buffered_bytes > 0 {
            log.flush_writer();
        }
        Ok(())
    })
    .await
    .map_err(|_| "error.logLockFailed".to_string())?
}

#[tauri::command]
pub async fn playback_log_export_full(
    app: tauri::AppHandle,
    reveal: Option<bool>,
    title: Option<String>,
) -> Result<FullExport, String> {
    let filename = export_filename();
    let app_io = app.clone();
    let filename_io = filename.clone();
    let (content, line_count, truncated, saved) = tauri::async_runtime::spawn_blocking(move || {
        drain_async_writer();
        let dir = {
            let mut log = LOG.lock().map_err(|_| "error.logLockFailed")?;
            log.flush_writer();
            log.dir.clone().ok_or("error.logDirUninitialized")?
        };
        crate::logging::flush();
        let (content, line_count, truncated) = export_full(&dir)?;
        let saved = write_export_file(&app_io, &dir, &filename_io, &content);
        Ok::<_, String>((content, line_count, truncated, saved))
    })
    .await
    .map_err(|_| "error.logExportTaskFailed".to_string())??;
    let bytes = content.len();
    if let Some(ref saved_path) = saved {
        if let Ok(mut log) = LOG.lock() {
            log.last_export = Some(saved_path.clone());
        }
    }
    let (native_opened, native_outcome, native_error) = if reveal.unwrap_or(false) {
        match saved.as_deref() {
            Some(p) => {
                let res = reveal_or_open_export(
                    &app,
                    p,
                    &filename,
                    title.as_deref().unwrap_or("HGhubX Full Diagnostic Log"),
                )
                .await;
                let err = if !res.opened && res.outcome == "failed" {
                    res.detail.clone()
                } else {
                    None
                };
                (res.opened, Some(res.outcome), err)
            }
            None => (false, Some("failed".into()), Some("error.logWriteTempExportFailed".into())),
        }
    } else {
        (false, None, None)
    };
    let ipc_content = if reveal.unwrap_or(false)
        && (native_opened || native_outcome.as_deref() == Some("cancelled"))
        && !content.is_empty()
    {
        // Native reveal/share already handled the exported file on disk; return only the compact
        // env header line so the frontend's non-empty check succeeds without echoing up to ~80 MiB.
        match content.find('\n') {
            Some(pos) => content[..=pos].to_string(),
            None => content.chars().take(256).collect(),
        }
    } else {
        content
    };
    Ok(FullExport {
        filename,
        path: saved.map(|p| p.to_string_lossy().into_owned()),
        content: ipc_content,
        bytes,
        line_count,
        truncated,
        native_opened,
        native_outcome,
        native_error,
    })
}

#[tauri::command]
pub async fn playback_log_reveal_export(
    app: tauri::AppHandle,
    title: Option<String>,
) -> Result<NativeExportResult, String> {
    let path = {
        let log = LOG.lock().map_err(|_| "error.logLockFailed")?;
        log.last_export.clone()
    };
    let Some(path) = path else {
        return Ok(NativeExportResult {
            opened: false,
            outcome: "failed".into(),
            detail: Some("error.logNoExportToShare".into()),
        });
    };
    if !path.is_file() {
        return Ok(NativeExportResult {
            opened: false,
            outcome: "failed".into(),
            detail: Some("error.logExportFileMissing".into()),
        });
    }
    let filename = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("hghubx-logs.jsonl.txt")
        .to_string();
    Ok(reveal_or_open_export(
        &app,
        &path,
        &filename,
        title.as_deref().unwrap_or("HGhubX Full Diagnostic Log"),
    )
    .await)
}

#[cfg(target_env = "ohos")]
pub(crate) fn register_ohos_share(ohos_app: &openharmony_ability::OpenHarmonyApp) {
    ohos_share::register(ohos_app);
}

#[cfg(target_env = "ohos")]
mod ohos_share {
    use napi_derive_ohos::napi;
    use openharmony_ability::{
        impl_bridge_napi_type, AsyncBridge, BridgeCallOptions, BridgeContextRequirement,
        BridgePlugin, OpenHarmonyApp,
    };

    pub struct ShareBridgePlugin;

    impl BridgePlugin for ShareBridgePlugin {
        type Mode = AsyncBridge;

        const ID: &'static str = "hghubx.share";
        const REQUIRED_CONTEXTS: &'static [BridgeContextRequirement] =
            &[BridgeContextRequirement::Ability];
    }

    pub fn register(ohos_app: &OpenHarmonyApp) {
        if matches!(ohos_app.registered_plugin::<ShareBridgePlugin>(), Ok(None)) {
            if let Err(e) = ohos_app.register_plugin(ShareBridgePlugin) {
                eprintln!("[ohos] failed to register hghubx.share: {e}");
            }
        }
    }

    #[napi(object)]
    #[derive(Clone, Debug)]
    pub struct ShareFileRequest {
        pub path: String,
        pub filename: String,
        pub title: String,
    }

    impl_bridge_napi_type!(ShareFileRequest, "hghubx.share.FileRequest");

    #[napi(object)]
    #[derive(Clone, Debug)]
    pub struct ShareFileResponse {
        pub outcome: String,
        pub detail: String,
    }

    impl_bridge_napi_type!(ShareFileResponse, "hghubx.share.FileResponse");

    pub async fn share_file(
        path: String,
        filename: String,
        title: String,
    ) -> Result<ShareFileResponse, String> {
        let ohos_app = tauri::ohos::APP
            .lock()
            .map_err(|_| "ohos app lock failed".to_string())?
            .clone()
            .ok_or_else(|| "ohos app not initialized".to_string())?;
        let bridge = ohos_app.bridge().map_err(|e| e.to_string())?;
        bridge
            .call_async::<ShareBridgePlugin, ShareFileRequest, ShareFileResponse>(
                "share-file",
                ShareFileRequest {
                    path,
                    filename,
                    title,
                },
                BridgeCallOptions::for_user_interaction(),
            )
            .await
            .map_err(|e| e.to_string())
    }
}

fn export_filename() -> String {
    let stamp = crate::logging::utc_timestamp().unwrap_or_default();
    let digits: String = stamp.bytes().filter(u8::is_ascii_digit).map(char::from).collect();
    if digits.len() >= 14 {
        format!("hghubx-logs-{}-{}.jsonl.txt", &digits[..8], &digits[8..14])
    } else {
        "hghubx-logs.jsonl.txt".into()
    }
}

fn write_export_file(
    app: &tauri::AppHandle,
    dir: &Path,
    filename: &str,
    content: &str,
) -> Option<PathBuf> {
    #[cfg(all(desktop, not(target_env = "ohos")))]
    let (export_dir, prune_old) = match app.path().download_dir() {
        Ok(d) => (d, false),
        Err(_) => (dir.join("exports"), true),
    };
    #[cfg(not(all(desktop, not(target_env = "ohos"))))]
    let (export_dir, prune_old) = match app.path().app_cache_dir() {
        Ok(c) => (c.join("exports"), true),
        Err(_) => (dir.join("exports"), true),
    };
    if fs::create_dir_all(&export_dir).is_err() {
        return None;
    }
    let dest = export_dir.join(filename);
    if fs::write(&dest, content.as_bytes()).is_err() {
        return None;
    }
    if prune_old {
        prune_old_exports(&export_dir, &dest, 3);
    }
    Some(dest)
}

fn prune_old_exports(dir: &Path, keep: &Path, max_files: usize) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut files: Vec<(String, PathBuf)> = entries
        .flatten()
        .filter_map(|entry| {
            let path = entry.path();
            let name = entry.file_name().to_string_lossy().into_owned();
            if path.is_file()
                && name.starts_with("hghubx-logs-")
                && name.ends_with(".jsonl.txt")
            {
                Some((name, path))
            } else {
                None
            }
        })
        .collect();
    if files.len() <= max_files {
        return;
    }
    files.sort_by(|a, b| b.0.cmp(&a.0));
    for (_, path) in files.into_iter().skip(max_files) {
        if path != keep {
            let _ = fs::remove_file(path);
        }
    }
}

async fn reveal_or_open_export(
    app: &tauri::AppHandle,
    path: &Path,
    filename: &str,
    title: &str,
) -> NativeExportResult {
    #[cfg(all(desktop, not(target_env = "ohos")))]
    {
        let _ = (filename, title);
        use tauri_plugin_opener::OpenerExt;
        match app.opener().reveal_item_in_dir(path) {
            Ok(()) => NativeExportResult {
                opened: true,
                outcome: "reveal".into(),
                detail: None,
            },
            Err(e) => NativeExportResult {
                opened: false,
                outcome: "failed".into(),
                detail: Some(crate::net::redact_error_proxy_auth(&e.to_string())),
            },
        }
    }
    #[cfg(target_env = "ohos")]
    {
        let _ = app;
        let path_str = path.to_string_lossy().into_owned();
        match ohos_share::share_file(path_str, filename.to_string(), title.to_string()).await {
            Ok(resp) => {
                let opened = resp.outcome == "shared" || resp.outcome == "saved";
                let detail = if resp.detail.is_empty() {
                    None
                } else {
                    Some(resp.detail)
                };
                NativeExportResult {
                    opened,
                    outcome: resp.outcome,
                    detail,
                }
            }
            Err(e) => NativeExportResult {
                opened: false,
                outcome: "failed".into(),
                detail: Some(crate::net::redact_error_proxy_auth(&e)),
            },
        }
    }
    #[cfg(target_os = "ios")]
    {
        let _ = (filename, title);
        match crate::ios_layout::present_share_sheet(app, path) {
            Ok(()) => NativeExportResult {
                opened: true,
                outcome: "shared".into(),
                detail: None,
            },
            Err(e) => NativeExportResult {
                opened: false,
                outcome: "failed".into(),
                detail: Some(crate::net::redact_error_proxy_auth(&e)),
            },
        }
    }
    #[cfg(target_os = "android")]
    {
        let _ = (app, path, filename, title);
        NativeExportResult {
            opened: false,
            outcome: "unsupported".into(),
            detail: None,
        }
    }
}

type BoundedLogLines = (Vec<String>, Option<(u64, usize)>);

fn read_playback_lines(dir: &Path) -> Result<BoundedLogLines, String> {
    let mut body: Vec<String> = Vec::new();
    let mut total_bytes = 0u64;
    let mut kept_bytes = 0usize;
    let mut any_truncated = false;
    for name in ["playback.previous.log", "playback.log"] {
        let path = dir.join(name);
        if path.exists() {
            let (bytes, file_len, truncated) = read_tail_window(&path, MAX_FULL_PLAYBACK_FILE)?;
            total_bytes = total_bytes.saturating_add(file_len);
            kept_bytes = kept_bytes.saturating_add(bytes.len());
            any_truncated |= truncated;
            let raw = String::from_utf8_lossy(&bytes);
            for line in raw.lines() {
                if !line.is_empty() {
                    body.push(line.to_string());
                }
            }
        }
    }
    let trunc = if any_truncated {
        Some((total_bytes, kept_bytes))
    } else {
        None
    };
    Ok((body, trunc))
}

fn current_line_host() -> String {
    let base = crate::net::base();
    let host = base.split("://").nth(1).unwrap_or(&base);
    host.split('/').next().unwrap_or(host).to_string()
}

/// 纯函数：组装全量脱敏 JSONL，供文件导出与系统分享使用。
fn export_full(dir: &Path) -> Result<(String, usize, bool), String> {
    crate::logging::flush();
    let host = current_line_host();
    let header = env_line(&host)?;
    let (mut body, playback_trunc) = read_playback_lines(dir)?;
    let mut truncated = playback_trunc.is_some();
    if let Some((total_bytes, kept_bytes)) = playback_trunc {
        body.insert(
            0,
            json!({
                "event": "log.truncated",
                "data": { "source": "playback.log", "total_bytes": total_bytes, "kept_bytes": kept_bytes }
            })
            .to_string(),
        );
    }
    let (debug, debug_trunc) = debug_lines_bounded(dir, MAX_FULL_DEBUG, 4000)?;
    truncated |= debug_trunc.is_some();
    if let Some((total_bytes, kept_bytes)) = debug_trunc {
        body.push(
            json!({
                "event": "log.truncated",
                "data": { "source": "debug.log", "total_bytes": total_bytes, "kept_bytes": kept_bytes }
            })
            .to_string(),
        );
    }
    body.extend(debug);

    let line_count = 1 + body.len();
    let cap = header.len() + body.iter().map(|l| l.len() + 1).sum::<usize>();
    let mut text = String::with_capacity(cap);
    text.push_str(&header);
    for line in &body {
        text.push_str(line);
        text.push('\n');
    }
    Ok((text, line_count, truncated))
}

/// 始终在写的 debug.previous.log + debug.log 尾部，也转成同构记录（`debug.line`）。
/// 整份导出保持每行一个 JSON 对象，便于 grep / jq 分析。
fn debug_lines_bounded(
    dir: &Path,
    max_bytes: usize,
    max_line_chars: usize,
) -> Result<BoundedLogLines, String> {
    let prev_path = dir.join("debug.previous.log");
    let curr_path = dir.join("debug.log");
    let has_prev = prev_path.exists();
    let has_curr = curr_path.exists();
    if !has_prev && !has_curr {
        return Ok((Vec::new(), None));
    }

    let (curr_bytes, curr_total, curr_trunc) = if has_curr {
        read_tail_window(&curr_path, max_bytes)?
    } else {
        (Vec::new(), 0, false)
    };
    let prev_budget = max_bytes.saturating_sub(curr_bytes.len());
    let (prev_bytes, prev_total, prev_trunc) = if has_prev {
        if prev_budget > 0 {
            read_tail_window(&prev_path, prev_budget)?
        } else {
            let len = fs::metadata(&prev_path).map(|m| m.len()).unwrap_or(0);
            (Vec::new(), len, len > 0)
        }
    } else {
        (Vec::new(), 0, false)
    };

    let total_bytes = prev_total.saturating_add(curr_total);
    let kept_bytes = prev_bytes.len().saturating_add(curr_bytes.len());
    let truncated = if curr_trunc || prev_trunc {
        Some((total_bytes, kept_bytes))
    } else {
        None
    };

    let pid = std::process::id();
    let stamp = crate::logging::utc_timestamp()?;
    let strict = crate::network_policy::strict_security();
    let mut out = Vec::new();
    for chunk in [&prev_bytes, &curr_bytes] {
        if chunk.is_empty() {
            continue;
        }
        let tail = String::from_utf8_lossy(chunk);
        for line in tail.lines() {
            let line = line.trim_end();
            if line.is_empty() {
                continue;
            }
            // 削掉 append_debug 加的前缀 "[ts] [pid=N] "，把时间单独放字段里
            let (source_ts, rest) = match line.strip_prefix('[').and_then(|r| r.split_once("] ")) {
                Some((ts, rest)) => (Some(ts), rest),
                None => (None, line),
            };
            let rest = rest.strip_prefix(&format!("[pid={pid}] ")).unwrap_or(rest);
            let safe_text = crate::net::redact_error_proxy_auth(rest);
            out.push(
                json!({
                    "ts": stamp,
                    "pid": pid,
                    "seq": SEQ.load(Ordering::Relaxed),
                    "event": "debug.line",
                    "strict": strict,
                    "data": { "source_ts": source_ts, "text": safe_text.chars().take(max_line_chars).collect::<String>() },
                })
                .to_string(),
            );
        }
    }
    Ok((out, truncated))
}

/// 与落盘行完全同构的环境记录：版本 / 平台 / 线路 host / 严格模式。
/// 线路只留 host，不带路径与查询串（签名参数一个都不落盘）。
fn env_line(host: &str) -> Result<String, String> {
    let entry = json!({
        "ts": crate::logging::utc_timestamp()?,
        "pid": std::process::id(),
        "seq": SEQ.load(Ordering::Relaxed),
        "event": "diagnostics.env",
        "strict": crate::network_policy::strict_security(),
        "data": {
            "version": app_version(),
            "os": std::env::consts::OS,
            "arch": std::env::consts::ARCH,
            "line": host,
        },
    });
    Ok(entry.to_string() + "\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn connection_timeout_and_policy_errors_keep_their_categories() {
        assert_eq!(error_kind("client error (Connect) ← operation timed out"), "timeout");
        assert_eq!(error_kind("request timeout"), "timeout");
        assert_eq!(error_kind("NET_TIMEOUT"), "timeout");
        assert_eq!(error_kind("error.netDiagTimeout"), "timeout");
        assert_eq!(error_kind("NET_DNS_TIMEOUT"), "dns_error");
        assert_eq!(error_kind("DNS 解析超时"), "dns_error");
        assert_eq!(error_kind("SEC_POLICY_PRIVATE_ADDR"), "private_address_denied");
        assert_eq!(error_kind("SEC_POLICY_HTTPS_DOWNGRADE"), "https_downgrade_denied");
        assert_eq!(error_kind("禁止访问普通内网"), "private_address_denied");
        assert_eq!(error_kind("NET_REDIRECT_LIMIT"), "redirect_error");
        assert_eq!(error_kind("error.netDiagRedirectLimit"), "redirect_error");
        assert_eq!(error_kind("HTTP 403 Forbidden"), "http_error");
    }

    #[tokio::test]
    async fn commands_stop_writes_when_disabled_and_read_retained_logs() {
        let dir = std::env::temp_dir().join(format!(
            "hghubx-playback-commands-{}-{}",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&dir).unwrap();
        bind(&dir);
        assert!(!playback_log_status().await.unwrap().enabled);
        record("test.off", json!({"n": 1}));
        assert!(!dir.join("playback.log").exists());
        playback_log_set(true).await.unwrap();
        playback_log_write(vec![Entry {
            event: "seek.request".into(),
            data: json!({"player": "p1", "seek": 1, "target": 30}),
        }])
        .await
        .unwrap();
        playback_log_set(false).await.unwrap();
        let size = fs::metadata(dir.join("playback.log")).unwrap().len();
        playback_log_write(vec![Entry {
            event: "seek.request".into(),
            data: json!({"seek": 2}),
        }])
        .await
        .unwrap();
        record("test.off", json!({"n": 2}));
        assert_eq!(fs::metadata(dir.join("playback.log")).unwrap().len(), size);
        let (text, _, _) = export_full(&dir).unwrap();
        assert!(text.contains("web.seek.request"));
        assert!(!text.contains("test.off"));
        // 导出的就是 JSONL 本体：环境记录 + 每行事件，一行一个对象，不掺纯文本。
        assert!(text.contains("\"diagnostics.env\""));
        for line in text.lines() {
            assert!(line.starts_with('{') && line.ends_with('}'), "不是 JSONL 行: {line}");
            serde_json::from_str::<Value>(line).expect("导出行必须可解析");
        }
        bind(&dir);
        assert!(!enabled());
        let mut log = LOG.lock().unwrap();
        *log = Journal::default();
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn log_redacts_urls_credentials_and_limits_depth() {
        let value = scrub(&json!({"resource": "r123", "url": "https://a/?token=secret", "token": "secret", "nested": {"message": "secret", "detail": "hg://localhost/seg?u=secret"}}), 0).to_string();
        assert!(!value.contains("secret"));
        assert!(value.contains("r123"));
        assert_eq!(resource_id("hello"), "r4f9f2cab");
    }

    #[test]
    fn logging_rotates_and_persists_without_changing_mode_on_save_failure() {
        let dir = std::env::temp_dir().join(format!(
            "hghubx-playback-log-{}",
            SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&dir).unwrap();
        let mut log = Journal {
            dir: Some(dir.clone()),
            ..Default::default()
        };
        log.set(true).unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(
                &fs::read_to_string(dir.join("playback-diagnostics.json")).unwrap()
            )
            .unwrap()["enabled"],
            true
        );
        for _ in 0..5 {
            log.append("test", json!({"count": 1}), Some(400)).unwrap();
        }
        log.flush_writer();
        assert!(dir.join("playback.previous.log").exists());
        for name in ["playback.log", "playback.previous.log"] {
            let text = fs::read_to_string(dir.join(name)).unwrap();
            assert!(text.len() <= 400);
            for line in text.lines() {
                assert!(serde_json::from_str::<Value>(line).unwrap()["ts"]
                    .as_str()
                    .unwrap()
                    .ends_with('Z'));
            }
        }
        log.dir = Some(dir.join("missing"));
        assert!(log.set(false).is_err());
        assert!(log.enabled);
        drop(log);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn limit_persists_trims_both_logs_and_supports_unlimited() {
        let dir = std::env::temp_dir().join(format!(
            "hghubx-playback-limit-{}-{}",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&dir).unwrap();
        let mut log = Journal {
            dir: Some(dir.clone()),
            ..Default::default()
        };
        assert_eq!(log.limit_mb, DEFAULT_LOG_LIMIT_MB);
        log.set(true).unwrap();

        // Set unlimited (0): writes do not rotate and persist cleanly.
        log.set_limit_mb(0).unwrap();
        assert!(log.status().unlimited);
        assert_eq!(log.status().limit_mb, 0);
        let saved: Value =
            serde_json::from_str(&fs::read_to_string(dir.join("playback-diagnostics.json")).unwrap())
                .unwrap();
        assert_eq!(saved["enabled"], true);
        assert_eq!(saved["limitMb"], 0);

        // Seed oversized playback.log (> 1.5 MiB) and debug.log (> 512 KiB).
        let pb_line = json!({
            "ts": "2026-12-04T00:00:00Z", "pid": 1, "seq": 1,
            "event": "web.seek.request", "data": { "pad": "a".repeat(1800) }
        })
        .to_string();
        let mut big_pb = String::new();
        for i in 0..1400 {
            big_pb.push_str(&pb_line.replace("\"seq\":1", &format!("\"seq\":{i}")));
            big_pb.push('\n');
        }
        fs::write(dir.join("playback.log"), &big_pb).unwrap();
        let mut big_dbg = String::new();
        for i in 0..700 {
            big_dbg.push_str(&format!(
                "[2026-12-04T00:00:00Z] [pid=1] [api] err-{i}-{}\n",
                "b".repeat(1000)
            ));
        }
        fs::write(dir.join("debug.log"), &big_dbg).unwrap();
        assert!(fs::metadata(dir.join("playback.log")).unwrap().len() > 2 * 1024 * 1024);
        assert!(fs::metadata(dir.join("debug.log")).unwrap().len() > 600 * 1024);

        // Full export succeeds even above legacy 2 MiB file size.
        let (full_unlimited, _, truncated_unlimited) = export_full(&dir).unwrap();
        assert!(!truncated_unlimited);
        assert!(full_unlimited.contains("err-699-"));

        // Lower limit to 4 MB: both playback & debug trim immediately with newest valid lines preserved.
        log.set_limit_mb(4).unwrap();
        let status = log.status();
        assert!(!status.unlimited);
        assert_eq!(status.limit_mb, 4);
        assert_eq!(status.limit_bytes, 4 * 1024 * 1024);
        assert!(status.used_bytes <= 4 * 1024 * 1024);
        let pb_curr = fs::read_to_string(dir.join("playback.log")).unwrap();
        assert!(pb_curr.contains("\"seq\":1399"));
        for line in pb_curr.lines() {
            serde_json::from_str::<Value>(line).expect("裁剪后 playback.log 必须保持有效 JSONL");
        }
        let dbg_curr = fs::read_to_string(dir.join("debug.log")).unwrap();
        assert!(dbg_curr.contains("err-699-"));
        assert!(dir.join("debug.previous.log").exists());

        // Export includes rotated debug.previous.log + debug.log.
        let (full_after, _, _) = export_full(&dir).unwrap();
        assert!(full_after.contains("err-699-"));

        // Invalid limit fails without changing current setting.
        assert!(log.set_limit_mb(2048).is_err());
        assert_eq!(log.limit_mb, 4);

        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn clear_removes_logs_and_private_exports_preserving_settings() {
        let dir = std::env::temp_dir().join(format!(
            "hghubx-playback-clear-{}-{}",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        let cache_exports = dir.join("cache-exports");
        let local_exports = dir.join("exports");
        fs::create_dir_all(&cache_exports).unwrap();
        fs::create_dir_all(&local_exports).unwrap();

        let mut log = Journal {
            dir: Some(dir.clone()),
            export_cache_dir: Some(cache_exports.clone()),
            ..Default::default()
        };
        log.set(true).unwrap();
        log.set_limit_mb(16).unwrap();
        fs::write(dir.join("playback.previous.log"), "{\"event\":\"old\"}\n").unwrap();
        fs::write(dir.join("debug.log"), "[2026-12-04T00:00:00Z] [pid=1] err\n").unwrap();
        fs::write(
            dir.join("debug.previous.log"),
            "[2026-12-04T00:00:00Z] [pid=1] older\n",
        )
        .unwrap();
        fs::write(local_exports.join("hghubx-logs-20261204-000000.jsonl.txt"), "x").unwrap();
        fs::write(cache_exports.join("hghubx-logs-20261204-000001.jsonl.txt"), "yy").unwrap();
        // Unrelated file in exports dir must not be deleted.
        fs::write(cache_exports.join("keep.txt"), "keep").unwrap();

        let before = log.status().used_bytes;
        assert!(before > 0);
        let report = log.clear_logs().unwrap();
        assert_eq!(report.freed_bytes, before);
        assert_eq!(report.remaining_bytes, 0);
        assert_eq!(report.status.used_bytes, 0);
        assert!(report.status.enabled);
        assert_eq!(report.status.limit_mb, 16);
        assert!(!dir.join("playback.log").exists());
        assert!(!dir.join("playback.previous.log").exists());
        assert!(!dir.join("debug.log").exists());
        assert!(!dir.join("debug.previous.log").exists());
        assert!(!local_exports
            .join("hghubx-logs-20261204-000000.jsonl.txt")
            .exists());
        assert!(!cache_exports
            .join("hghubx-logs-20261204-000001.jsonl.txt")
            .exists());
        assert!(cache_exports.join("keep.txt").exists());
        assert!(dir.join("playback-diagnostics.json").exists());

        // Verify camelCase JSON contract for Status and ClearReport.
        let report_json = serde_json::to_value(&report).unwrap();
        assert!(report_json.get("freedBytes").is_some());
        assert!(report_json.get("remainingBytes").is_some());
        assert!(report_json["status"].get("limitMb").is_some());
        assert!(report_json["status"].get("usedBytes").is_some());
        assert!(report_json["status"].get("limitBytes").is_some());
        assert!(report_json["status"].get("unlimited").is_some());

        fs::remove_dir_all(dir).unwrap();
    }
}
