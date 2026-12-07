//! Declarative PNG-chunk HLS unwrapping and sanitized playlist diagnostics.
//!
//! When the active video source declares `manifest.media.hlsUnwrap`, `/hls` and `/seg`
//! extract playlist/segment payloads embedded inside the configured PNG ancillary chunk
//! while transparently passing through non-PNG standard HLS streams.

use crate::source::manifest::{HlsUnwrapEncoding, HlsUnwrapSpec};
use flate2::read::ZlibDecoder;
use std::io::Read;

pub(crate) const PNG_SIG: &[u8; 8] = b"\x89PNG\r\n\x1a\n";
pub(crate) const MAX_PLAYLIST_UNWRAP_BYTES: usize = 8 * 1024 * 1024;
pub(crate) const MAX_SEGMENT_UNWRAP_BYTES: usize = 64 * 1024 * 1024;

pub(crate) fn is_png(bytes: &[u8]) -> bool {
    bytes.starts_with(PNG_SIG)
}

/// True when `bytes` starts with a PNG signature or is a non-empty prefix of it
/// (e.g. a native player's `Range: bytes=0-1` probe returning `89 50`).
pub(crate) fn looks_like_png_prefix(bytes: &[u8]) -> bool {
    if bytes.is_empty() {
        return false;
    }
    bytes.starts_with(PNG_SIG) || (bytes.len() < PNG_SIG.len() && PNG_SIG.starts_with(bytes))
}

pub(crate) fn scope_tag(spec: Option<HlsUnwrapSpec>) -> String {
    match spec {
        Some(s) => format!("png-chunk:{}:{}", s.chunk_str(), s.encoding.as_str()),
        None => "-".to_string(),
    }
}

pub(crate) enum UnwrapResult {
    Unwrapped(Vec<u8>),
    /// Input was not PNG or did not contain the declared chunk; returns original buffer untouched.
    NoMatchingChunk(Vec<u8>),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum UnwrapError {
    MalformedPng(&'static str),
    InvalidPayload(&'static str),
    LimitExceeded,
}

impl UnwrapError {
    pub(crate) fn message(self) -> &'static str {
        match self {
            Self::MalformedPng(msg) | Self::InvalidPayload(msg) => msg,
            Self::LimitExceeded => "unwrapped payload exceeded safety size limit",
        }
    }

    pub(crate) fn issue_code(self) -> &'static str {
        match self {
            Self::MalformedPng(_) => "malformed_png",
            Self::InvalidPayload(_) => "invalid_payload",
            Self::LimitExceeded => "limit_exceeded",
        }
    }
}

const INLINE_UNWRAP_RAW_MAX_BYTES: usize = 4 * 1024 * 1024;
const INLINE_UNWRAP_ZLIB_MAX_BYTES: usize = 32 * 1024;

fn inflate_zlib_bounded(data: &[u8], max_bytes: usize) -> Result<Vec<u8>, UnwrapError> {
    let decoder = ZlibDecoder::new(data);
    let initial = data.len().saturating_mul(2).min(max_bytes).min(8 * 1024 * 1024);
    let mut out = Vec::with_capacity(initial);
    let limit = (max_bytes as u64).saturating_add(1);
    decoder
        .take(limit)
        .read_to_end(&mut out)
        .map_err(|_| UnwrapError::InvalidPayload("invalid zlib payload"))?;
    if out.len() > max_bytes {
        return Err(UnwrapError::LimitExceeded);
    }
    Ok(out)
}

fn extract_in_place(
    mut bytes: Vec<u8>,
    start: usize,
    end: usize,
    max_output_bytes: usize,
) -> Result<Vec<u8>, UnwrapError> {
    let len = end - start;
    if len > max_output_bytes {
        return Err(UnwrapError::LimitExceeded);
    }
    if start > 0 {
        bytes.copy_within(start..end, 0);
    }
    bytes.truncate(len);
    Ok(bytes)
}

fn scan_png_chunks(bytes: &[u8], target: [u8; 4]) -> Result<Vec<(usize, usize)>, UnwrapError> {
    let mut offset = PNG_SIG.len();
    let mut matched: Vec<(usize, usize)> = Vec::new();
    while offset < bytes.len() {
        if bytes.len() - offset < 12 {
            return Err(UnwrapError::MalformedPng("truncated PNG chunk header"));
        }
        let chunk_len = u32::from_be_bytes([
            bytes[offset],
            bytes[offset + 1],
            bytes[offset + 2],
            bytes[offset + 3],
        ]) as usize;
        if chunk_len > 0x7fff_ffff {
            return Err(UnwrapError::MalformedPng("invalid PNG chunk length"));
        }
        let chunk_type = [
            bytes[offset + 4],
            bytes[offset + 5],
            bytes[offset + 6],
            bytes[offset + 7],
        ];
        let data_start = offset + 8;
        let Some(data_end) = data_start.checked_add(chunk_len) else {
            return Err(UnwrapError::MalformedPng("PNG chunk length overflow"));
        };
        let Some(next_offset) = data_end.checked_add(4) else {
            return Err(UnwrapError::MalformedPng("PNG chunk length overflow"));
        };
        if next_offset > bytes.len() {
            return Err(UnwrapError::MalformedPng("truncated PNG chunk payload"));
        }
        if chunk_type == target {
            matched.push((data_start, data_end));
        }
        offset = next_offset;
        if chunk_type == *b"IEND" {
            break;
        }
    }
    Ok(matched)
}

fn unwrap_scanned(
    mut bytes: Vec<u8>,
    matched: &[(usize, usize)],
    encoding: HlsUnwrapEncoding,
    max_output_bytes: usize,
) -> Result<UnwrapResult, UnwrapError> {
    let (start, end) = if matched.len() == 1 {
        matched[0]
    } else {
        let mut write_pos = 0usize;
        for &(s, e) in matched {
            let len = e - s;
            let next_pos = write_pos.checked_add(len).ok_or(UnwrapError::LimitExceeded)?;
            bytes.copy_within(s..e, write_pos);
            write_pos = next_pos;
        }
        (0, write_pos)
    };
    let decoded = match encoding {
        HlsUnwrapEncoding::Raw => extract_in_place(bytes, start, end, max_output_bytes)?,
        HlsUnwrapEncoding::Zlib => inflate_zlib_bounded(&bytes[start..end], max_output_bytes)?,
        HlsUnwrapEncoding::FlagZlib => {
            if start == end {
                return Err(UnwrapError::InvalidPayload("empty chunk payload"));
            }
            match bytes[start] {
                0x00 => extract_in_place(bytes, start + 1, end, max_output_bytes)?,
                0x01 => inflate_zlib_bounded(&bytes[start + 1..end], max_output_bytes)?,
                _ => return Err(UnwrapError::InvalidPayload("unsupported compression flag")),
            }
        }
    };
    Ok(UnwrapResult::Unwrapped(decoded))
}

fn needs_zlib_inflate(bytes: &[u8], matched: &[(usize, usize)], encoding: HlsUnwrapEncoding) -> bool {
    match encoding {
        HlsUnwrapEncoding::Raw => false,
        HlsUnwrapEncoding::Zlib => true,
        HlsUnwrapEncoding::FlagZlib => matched
            .iter()
            .find(|&&(s, e)| s < e)
            .is_some_and(|&(s, _)| bytes[s] == 0x01),
    }
}

async fn unwrap_png_chunk_async(
    bytes: Vec<u8>,
    spec: HlsUnwrapSpec,
    max_output_bytes: usize,
) -> Result<Result<UnwrapResult, UnwrapError>, tokio::task::JoinError> {
    if !is_png(&bytes) {
        return Ok(Ok(UnwrapResult::NoMatchingChunk(bytes)));
    }
    let matched = match scan_png_chunks(&bytes, spec.chunk) {
        Ok(m) => m,
        Err(err) => return Ok(Err(err)),
    };
    if matched.is_empty() {
        return Ok(Ok(UnwrapResult::NoMatchingChunk(bytes)));
    }
    let uses_zlib = needs_zlib_inflate(&bytes, &matched, spec.encoding);
    let inline_limit = if uses_zlib {
        INLINE_UNWRAP_ZLIB_MAX_BYTES
    } else {
        INLINE_UNWRAP_RAW_MAX_BYTES
    };
    if bytes.len() <= inline_limit {
        return Ok(unwrap_scanned(bytes, &matched, spec.encoding, max_output_bytes));
    }
    tokio::task::spawn_blocking(move || {
        unwrap_scanned(bytes, &matched, spec.encoding, max_output_bytes)
    })
    .await
}

/// Extract and decode `spec.chunk` from a PNG payload with checked chunk bounds and a
/// bounded decompression cap. Non-PNG inputs or PNGs without `spec.chunk` return the
/// original buffer inside `UnwrapResult::NoMatchingChunk` without copying.
#[allow(dead_code)]
pub(crate) fn unwrap_png_chunk(
    bytes: Vec<u8>,
    spec: HlsUnwrapSpec,
    max_output_bytes: usize,
) -> Result<UnwrapResult, UnwrapError> {
    if !is_png(&bytes) {
        return Ok(UnwrapResult::NoMatchingChunk(bytes));
    }
    let matched = scan_png_chunks(&bytes, spec.chunk)?;
    if matched.is_empty() {
        return Ok(UnwrapResult::NoMatchingChunk(bytes));
    }
    unwrap_scanned(bytes, &matched, spec.encoding, max_output_bytes)
}

fn looks_like_mpeg_ts(bytes: &[u8]) -> bool {
    if bytes.len() < 188 || bytes[0] != 0x47 {
        return false;
    }
    if bytes.len() >= 377 {
        bytes[188] == 0x47 && bytes[376] == 0x47
    } else if bytes.len() >= 189 {
        bytes[188] == 0x47
    } else {
        bytes.len() == 188
    }
}

pub(crate) fn sniff_unwrapped_mime(bytes: &[u8]) -> &'static str {
    if bytes.starts_with(b"#EXTM3U") || bytes.starts_with(b"\xef\xbb\xbf#EXTM3U") {
        "application/vnd.apple.mpegurl"
    } else if looks_like_mpeg_ts(bytes) {
        "video/mp2t"
    } else if bytes.len() >= 8 && matches!(&bytes[4..8], b"ftyp" | b"styp" | b"moof" | b"sidx") {
        "video/mp4"
    } else if bytes.starts_with(&[0x1a, 0x45, 0xdf, 0xa3]) {
        "video/webm"
    } else {
        "application/octet-stream"
    }
}

pub(crate) fn magic_hex(bytes: &[u8]) -> String {
    if bytes.is_empty() {
        return "empty".to_string();
    }
    let head = &bytes[..bytes.len().min(8)];
    let mut out = String::with_capacity(head.len() * 2);
    for b in head {
        use std::fmt::Write as _;
        let _ = write!(out, "{b:02x}");
    }
    out
}

pub(crate) fn sanitize_content_type(ctype: Option<&str>) -> Option<String> {
    let raw = ctype?.trim();
    if raw.is_empty() || raw.contains("://") {
        return None;
    }
    let cleaned: String = raw
        .chars()
        .filter(|&c| c.is_ascii() && (0x20..=0x7e).contains(&(c as u32)))
        .take(64)
        .collect();
    let trimmed = cleaned.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_string())
}

pub(crate) fn playlist_error(
    route: &str,
    url: &str,
    issue: &str,
    reason: &str,
    ctype: Option<&str>,
    bytes: &[u8],
) -> String {
    let magic = magic_hex(bytes);
    playlist_error_with_meta(route, url, issue, reason, ctype, &magic, bytes.len())
}

pub(crate) fn playlist_error_with_meta(
    route: &str,
    url: &str,
    issue: &str,
    reason: &str,
    ctype: Option<&str>,
    magic: &str,
    bytes_len: usize,
) -> String {
    let clean_ctype = sanitize_content_type(ctype);
    if crate::playback_log::enabled() {
        crate::playback_log::record(
            "proxy.playlist_invalid",
            serde_json::json!({
                "route": route,
                "resource": crate::playback_log::resource_id(url),
                "issue": issue,
                "content_type": clean_ctype,
                "magic_hex": magic,
                "bytes": bytes_len,
            }),
        );
    }
    format!(
        "{reason} (Content-Type: {}, magic: {magic}, bytes: {bytes_len})",
        clean_ctype.as_deref().unwrap_or("none")
    )
}

pub(crate) fn segment_unwrap_error(
    url: &str,
    issue: &str,
    reason: &str,
    ctype: Option<&str>,
    magic: &str,
    bytes_len: usize,
) -> String {
    let clean_ctype = sanitize_content_type(ctype);
    if crate::playback_log::enabled() {
        crate::playback_log::record(
            "proxy.segment_unwrap_failed",
            serde_json::json!({
                "route": "segment_or_key",
                "resource": crate::playback_log::resource_id(url),
                "issue": issue,
                "content_type": clean_ctype,
                "magic_hex": magic,
                "bytes": bytes_len,
            }),
        );
    }
    format!(
        "{reason} (Content-Type: {}, magic: {magic}, bytes: {bytes_len})",
        clean_ctype.as_deref().unwrap_or("none")
    )
}

/// Unwrap (when declared and PNG) and validate an upstream HLS playlist response.
pub(crate) async fn decode_playlist_response(
    final_url: &str,
    ctype: Option<&str>,
    raw_bytes: Vec<u8>,
    spec: Option<HlsUnwrapSpec>,
) -> Result<String, String> {
    let (bytes, unwrapped) = if let Some(spec) = spec.filter(|_| is_png(&raw_bytes)) {
        let raw_len = raw_bytes.len();
        let raw_magic = magic_hex(&raw_bytes);
        let decoded = unwrap_png_chunk_async(raw_bytes, spec, MAX_PLAYLIST_UNWRAP_BYTES)
            .await
            .map_err(|_| "playlist unwrap worker failed".to_string())?;
        match decoded {
            Ok(UnwrapResult::Unwrapped(data)) => (data, true),
            Ok(UnwrapResult::NoMatchingChunk(orig)) => {
                let reason = format!(
                    "PNG playlist missing declared chunk \"{}\"",
                    spec.chunk_str()
                );
                return Err(playlist_error(
                    "playlist",
                    final_url,
                    "missing_chunk",
                    &reason,
                    ctype,
                    &orig,
                ));
            }
            Err(err) => {
                let reason = format!("PNG playlist unwrap failed: {}", err.message());
                return Err(playlist_error_with_meta(
                    "playlist",
                    final_url,
                    err.issue_code(),
                    &reason,
                    ctype,
                    &raw_magic,
                    raw_len,
                ));
            }
        }
    } else {
        (raw_bytes, false)
    };
    let text = match String::from_utf8(bytes) {
        Ok(text) => text,
        Err(err) => {
            let reason = if unwrapped {
                "playlist is not valid UTF-8 after PNG unwrap"
            } else {
                "playlist is not valid UTF-8"
            };
            return Err(playlist_error(
                "playlist",
                final_url,
                "invalid_utf8",
                reason,
                ctype,
                err.as_bytes(),
            ));
        }
    };
    if !text.trim_start_matches('\u{feff}').starts_with("#EXTM3U") {
        let reason = if unwrapped {
            "response is not an HLS playlist after PNG unwrap"
        } else {
            "response is not an HLS playlist"
        };
        return Err(playlist_error(
            "playlist",
            final_url,
            "not_extm3u",
            reason,
            ctype,
            text.as_bytes(),
        ));
    }
    Ok(text)
}

fn fallback_segment_mime(url: &str, ctype: Option<String>) -> String {
    ctype.unwrap_or_else(|| {
        let p = url.split('?').next().unwrap_or(url).to_ascii_lowercase();
        if p.ends_with(".ts") {
            "video/mp2t".to_string()
        } else if p.ends_with(".m4s") || p.ends_with(".mp4") {
            "video/mp4".to_string()
        } else {
            "application/octet-stream".to_string()
        }
    })
}

/// Unwrap (when declared and PNG containing `spec.chunk`) and infer MIME for a `/seg` response.
pub(crate) async fn decode_segment_response(
    url: &str,
    ctype: Option<String>,
    raw_bytes: Vec<u8>,
    spec: Option<HlsUnwrapSpec>,
) -> Result<(Vec<u8>, String), String> {
    let Some(spec) = spec.filter(|_| is_png(&raw_bytes)) else {
        return Ok((raw_bytes, fallback_segment_mime(url, ctype)));
    };
    let raw_len = raw_bytes.len();
    let raw_magic = magic_hex(&raw_bytes);
    let decoded = unwrap_png_chunk_async(raw_bytes, spec, MAX_SEGMENT_UNWRAP_BYTES)
        .await
        .map_err(|_| "segment unwrap worker failed".to_string())?;
    match decoded {
        Ok(UnwrapResult::Unwrapped(data)) => {
            let mime = sniff_unwrapped_mime(&data).to_string();
            Ok((data, mime))
        }
        Ok(UnwrapResult::NoMatchingChunk(orig)) => Ok((orig, fallback_segment_mime(url, ctype))),
        Err(err) => {
            let reason = format!("PNG segment unwrap failed: {}", err.message());
            Err(segment_unwrap_error(
                url,
                err.issue_code(),
                &reason,
                ctype.as_deref(),
                &raw_magic,
                raw_len,
            ))
        }
    }
}
