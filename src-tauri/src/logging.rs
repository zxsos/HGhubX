//! Shared UTC timestamps and the bounded always-on debug journal.
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use time::{format_description::well_known::Rfc3339, OffsetDateTime, UtcOffset};

pub(crate) const DEFAULT_LOG_LIMIT_MB: u64 = 4;
pub(crate) const MIN_FINITE_LOG_LIMIT_MB: u64 = 1;
pub(crate) const MAX_FINITE_LOG_LIMIT_MB: u64 = 1024;
const DEFAULT_DEBUG_FILE_LIMIT: u64 = (DEFAULT_LOG_LIMIT_MB * 1024 * 1024) / 8;

static DEBUG_WRITER: Mutex<()> = Mutex::new(());
// 0 = unlimited; > 0 = per-file byte limit for debug.log & debug.previous.log.
static DEBUG_FILE_LIMIT: AtomicU64 = AtomicU64::new(DEFAULT_DEBUG_FILE_LIMIT);

pub(crate) fn normalize_log_limit_mb(limit_mb: u64) -> Option<u64> {
    if limit_mb == 0 || (MIN_FINITE_LOG_LIMIT_MB..=MAX_FINITE_LOG_LIMIT_MB).contains(&limit_mb) {
        Some(limit_mb)
    } else {
        None
    }
}

/// Split total log budget (`limit_mb` MiB) into per-file caps for
/// `(playback.log / playback.previous.log, debug.log / debug.previous.log)`.
/// Total across all 4 files stays strictly `<= limit_mb` MiB: 3/4 playback + 1/4 debug.
pub(crate) fn log_file_limits(limit_mb: u64) -> (Option<u64>, Option<u64>) {
    if limit_mb == 0 {
        return (None, None);
    }
    let total = limit_mb.saturating_mul(1024 * 1024);
    let playback_per_file = (total * 3) / 8;
    let debug_per_file = total / 8;
    (Some(playback_per_file), Some(debug_per_file))
}

pub(crate) fn set_debug_file_limit(bytes_per_file: Option<u64>) {
    DEBUG_FILE_LIMIT.store(bytes_per_file.unwrap_or(0), Ordering::Release);
}

fn current_debug_file_limit() -> Option<u64> {
    match DEBUG_FILE_LIMIT.load(Ordering::Acquire) {
        0 => None,
        n => Some(n),
    }
}

fn format_utc(at: OffsetDateTime) -> Result<String, String> {
    at.to_offset(UtcOffset::UTC)
        .format(&Rfc3339)
        .map_err(|_| "日志时间格式错误".to_string())
}

pub(crate) fn utc_timestamp() -> Result<String, String> {
    format_utc(OffsetDateTime::now_utc())
}

/// Find the earliest start offset in `buf` so `&buf[start..]` is `<= max_bytes`
/// and starts on a clean newline boundary (or `buf.len()` if a single tail line exceeds `max_bytes`).
pub(crate) fn newline_aligned_tail_start(buf: &[u8], max_bytes: usize) -> usize {
    if buf.len() <= max_bytes {
        return 0;
    }
    let raw_start = buf.len() - max_bytes;
    if raw_start > 0 && buf[raw_start - 1] == b'\n' {
        return raw_start;
    }
    match buf[raw_start..].iter().position(|&b| b == b'\n') {
        Some(rel) => raw_start + rel + 1,
        None => buf.len(),
    }
}

/// Read at most the trailing `max_bytes` of `path` without loading multi-gigabyte files into RAM.
/// Returns `(bytes, total_file_len, truncated)`.
pub(crate) fn read_tail_window(path: &Path, max_bytes: usize) -> Result<(Vec<u8>, u64, bool), String> {
    let mut file = File::open(path).map_err(|_| "无法读取日志")?;
    let total = file.metadata().map_err(|_| "无法读取日志")?.len();
    if max_bytes == 0 || total == 0 {
        return Ok((Vec::new(), total, total > 0));
    }
    let take = (total.min(max_bytes as u64)) as usize;
    let truncated = total > take as u64;
    if truncated {
        file.seek(SeekFrom::End(-(take as i64)))
            .map_err(|_| "无法读取日志")?;
    }
    let mut buf = Vec::with_capacity(take);
    file.take(take as u64)
        .read_to_end(&mut buf)
        .map_err(|_| "无法读取日志")?;
    if truncated {
        // Drop any partial leading line cut in half by the seek offset.
        if let Some(nl) = buf.iter().position(|&b| b == b'\n') {
            buf.drain(..=nl);
        } else {
            buf.clear();
        }
    }
    Ok((buf, total, truncated))
}

fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let tmp = path.with_extension("log.trim.tmp");
    fs::write(&tmp, bytes).map_err(|_| "无法裁剪日志文件")?;
    fs::rename(&tmp, path).map_err(|_| {
        let _ = fs::remove_file(&tmp);
        "无法保存裁剪后的日志文件".to_string()
    })
}

/// Immediately trim a `(current, previous)` rotated log pair to `per_file_limit` bytes each,
/// preserving the newest complete newline-terminated lines.
pub(crate) fn trim_rotated_pair(
    dir: &Path,
    current_name: &str,
    previous_name: &str,
    per_file_limit: u64,
) -> Result<(), String> {
    let limit = usize::try_from(per_file_limit).unwrap_or(usize::MAX);
    if limit == 0 {
        return Ok(());
    }
    let curr_path = dir.join(current_name);
    let prev_path = dir.join(previous_name);
    let curr_len = fs::metadata(&curr_path).map(|m| m.len()).unwrap_or(0);
    let prev_len = fs::metadata(&prev_path).map(|m| m.len()).unwrap_or(0);

    if curr_len > per_file_limit {
        let window = limit.saturating_mul(2).saturating_add(65536);
        let (buf, _, _) = read_tail_window(&curr_path, window)?;
        let curr_start = newline_aligned_tail_start(&buf, limit);
        let curr_slice = &buf[curr_start..];
        let older = &buf[..curr_start];
        let prev_start = newline_aligned_tail_start(older, limit);
        let prev_slice = &older[prev_start..];

        if prev_slice.is_empty() {
            if prev_path.exists() {
                fs::remove_file(&prev_path).map_err(|_| "无法清理旧日志")?;
            }
        } else {
            write_atomic(&prev_path, prev_slice)?;
        }
        if curr_slice.is_empty() {
            fs::remove_file(&curr_path).map_err(|_| "无法裁剪日志文件")?;
        } else {
            write_atomic(&curr_path, curr_slice)?;
        }
        return Ok(());
    }

    if prev_len > per_file_limit {
        let (buf, _, _) = read_tail_window(&prev_path, limit.saturating_add(65536))?;
        let start = newline_aligned_tail_start(&buf, limit);
        let slice = &buf[start..];
        if slice.is_empty() {
            fs::remove_file(&prev_path).map_err(|_| "无法清理旧日志")?;
        } else {
            write_atomic(&prev_path, slice)?;
        }
    }
    Ok(())
}

fn bound_record(record: &str, max_bytes: usize) -> String {
    if record.len() <= max_bytes {
        return record.to_string();
    }
    if max_bytes == 0 {
        return String::new();
    }
    let start = newline_aligned_tail_start(record.as_bytes(), max_bytes);
    if start < record.len() {
        return record[start..].to_string();
    }
    // Single line exceeded max_bytes: keep a valid UTF-8 suffix ending with '\n'.
    let content_budget = max_bytes.saturating_sub(1);
    let mut cut = record.len().saturating_sub(content_budget);
    while cut < record.len() && !record.is_char_boundary(cut) {
        cut += 1;
    }
    let mut out = record[cut..].trim_end_matches('\n').to_string();
    out.push('\n');
    out
}

fn append_debug_with_limit(dir: &Path, message: &str, limit: Option<u64>) -> Result<(), String> {
    let _writer = DEBUG_WRITER.lock().map_err(|_| "日志锁失败")?;
    fs::create_dir_all(dir).map_err(|_| "无法创建日志目录")?;
    let at = utc_timestamp()?;
    let prefix = format!("[{at}] [pid={}] ", std::process::id());
    let mut record = String::new();
    // Stamp continuation lines too, including stack traces, HTML errors and pretty JSON.
    for line in message.lines() {
        record.push_str(&prefix);
        record.push_str(line);
        record.push('\n');
    }
    if record.is_empty() {
        record.push_str(&prefix);
        record.push('\n');
    }

    let path = dir.join("debug.log");
    let to_write = if let Some(max_bytes) = limit {
        let current_len = fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
        if current_len > 0 && current_len.saturating_add(record.len() as u64) > max_bytes {
            let previous = dir.join("debug.previous.log");
            if previous.exists() {
                fs::remove_file(&previous).map_err(|_| "无法轮转调试日志")?;
            }
            if path.exists() {
                fs::rename(&path, previous).map_err(|_| "无法轮转调试日志")?;
            }
        }
        bound_record(&record, usize::try_from(max_bytes).unwrap_or(usize::MAX))
    } else {
        record
    };

    OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .and_then(|mut f| f.write_all(to_write.as_bytes()))
        .map_err(|_| "无法写入调试日志".to_string())
}

pub(crate) fn append_debug(dir: &Path, message: &str) -> Result<(), String> {
    append_debug_with_limit(dir, message, current_debug_file_limit())
}

pub(crate) fn trim_debug_files(dir: &Path, per_file_limit: u64) -> Result<(), String> {
    let _writer = DEBUG_WRITER.lock().map_err(|_| "日志锁失败")?;
    trim_rotated_pair(dir, "debug.log", "debug.previous.log", per_file_limit)
}

pub(crate) fn clear_debug_files(dir: &Path) -> Result<u64, String> {
    let _writer = DEBUG_WRITER.lock().map_err(|_| "日志锁失败")?;
    let mut freed = 0u64;
    for name in ["debug.log", "debug.previous.log"] {
        let path = dir.join(name);
        if path.exists() {
            let len = fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
            fs::remove_file(&path).map_err(|_| "无法清理调试日志")?;
            freed = freed.saturating_add(len);
        }
    }
    Ok(freed)
}

pub(crate) fn debug_used_bytes(dir: &Path) -> u64 {
    ["debug.log", "debug.previous.log"]
        .iter()
        .map(|name| fs::metadata(dir.join(name)).map(|m| m.len()).unwrap_or(0))
        .fold(0u64, u64::saturating_add)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    fn test_dir() -> std::path::PathBuf {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let dir = std::env::temp_dir().join(format!(
            "hghubx-debug-log-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn timestamps_are_utc_even_when_input_has_another_offset() {
        let instant = OffsetDateTime::from_unix_timestamp(0)
            .unwrap()
            .replace_nanosecond(123_456_789)
            .unwrap();
        for offset in [
            UtcOffset::UTC,
            UtcOffset::from_hms(8, 0, 0).unwrap(),
            UtcOffset::from_hms(-7, 0, 0).unwrap(),
        ] {
            assert_eq!(
                format_utc(instant.to_offset(offset)).unwrap(),
                "1970-01-01T00:00:00.123456789Z"
            );
        }
    }

    #[test]
    fn debug_errors_and_continuation_lines_have_utc_and_preserve_history() {
        let dir = test_dir();
        let path = dir.join("debug.log");
        fs::write(&path, "legacy entry without timestamp\n").unwrap();
        append_debug(&dir, "[api] api_feed → HTTP 503\r\n<html>\r\nerror\n").unwrap();
        append_debug(&dir, "[reject] failure\n    at handler").unwrap();
        append_debug(&dir, "").unwrap();
        let text = fs::read_to_string(&path).unwrap();
        let lines: Vec<_> = text.lines().collect();
        assert_eq!(lines[0], "legacy entry without timestamp");
        assert_eq!(lines.len(), 7);
        for line in &lines[1..] {
            let (at, rest) = line.strip_prefix('[').unwrap().split_once("] ").unwrap();
            assert!(at.ends_with('Z'));
            assert!(at.contains('T'));
            assert!(rest.starts_with(&format!("[pid={}] ", std::process::id())));
            assert!(!line.contains('\r'));
        }
        assert!(lines[1].ends_with("[api] api_feed → HTTP 503"));
        assert!(lines[5].ends_with("    at handler"));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn concurrent_multiline_records_remain_together() {
        let dir = test_dir();
        let writers: Vec<_> = (0..4)
            .map(|worker| {
                let dir = dir.clone();
                std::thread::spawn(move || {
                    for entry in 0..8 {
                        append_debug(
                            &dir,
                            &format!("start {worker}/{entry}\nend {worker}/{entry}"),
                        )
                        .unwrap();
                    }
                })
            })
            .collect();
        for writer in writers {
            writer.join().unwrap();
        }
        let text = fs::read_to_string(dir.join("debug.log")).unwrap();
        let lines: Vec<_> = text.lines().collect();
        assert_eq!(lines.len(), 64);
        for pair in lines.chunks_exact(2) {
            assert_eq!(pair[1], pair[0].replace("start ", "end "));
            assert!(pair[0].contains("Z] [pid="));
        }
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn debug_log_rotates_trims_to_cap_and_clears() {
        let dir = test_dir();
        for i in 0..8 {
            append_debug_with_limit(&dir, &format!("entry-{i}-{}", "x".repeat(60)), Some(220))
                .unwrap();
        }
        let curr_path = dir.join("debug.log");
        let prev_path = dir.join("debug.previous.log");
        assert!(curr_path.exists());
        assert!(prev_path.exists());
        assert!(fs::metadata(&curr_path).unwrap().len() <= 220);
        assert!(fs::metadata(&prev_path).unwrap().len() <= 220);
        assert!(fs::read_to_string(&curr_path).unwrap().contains("entry-7-"));

        // Lower limit below current size and verify newest complete lines remain.
        trim_debug_files(&dir, 140).unwrap();
        assert!(fs::metadata(&curr_path).unwrap().len() <= 140);
        assert!(fs::metadata(&prev_path).unwrap().len() <= 140);
        assert!(fs::read_to_string(&curr_path).unwrap().contains("entry-7-"));
        assert!(debug_used_bytes(&dir) > 0 && debug_used_bytes(&dir) <= 280);

        let freed = clear_debug_files(&dir).unwrap();
        assert!(freed > 0);
        assert_eq!(debug_used_bytes(&dir), 0);
        assert!(!curr_path.exists());
        assert!(!prev_path.exists());
        fs::remove_dir_all(dir).unwrap();
    }
}
