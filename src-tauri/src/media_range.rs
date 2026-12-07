//! Direct-media byte-range passthrough for `/seg` requests.
//!
//! HLS segments and small assets stay in `KEY_CACHE` / `SEG_CACHE`. When an
//! uncached non-playlist resource is requested with a single HTTP `Range`
//! header (such as direct MP4 playback), this module forwards a bounded byte
//! window upstream using the same strict target checks, DNS pinning, manual
//! redirects and DoH fallback as `net::edge`, returning `206 Partial Content`
//! without buffering the entire media file into memory.

use crate::media::{
    apply_byte_range, get_cached_segment, load_segment, load_segment_raw, proxy_err_status,
    respond, rewrite_playlist, segment_response, PROXIED_MEDIA_CACHE_CONTROL,
};
use crate::net::{
    base, client_for_dns, err_text, heal_client, mark_public_dns, prefers_public_dns,
};
use crate::network_policy;
use serde_json::json;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::http::{HeaderValue, Response, StatusCode};

/// Zero-copy response body wrapper so loopback HTTP servers (`linux_http`,
/// `ios_media_http`) can stream directly from cached `Arc<Vec<u8>>` / `Arc<String>`
/// without cloning 1–4 MiB buffers, while custom URI protocols slice only the
/// requested byte range when converting to `Vec<u8>`.
pub(crate) enum MediaBody {
    Owned(Vec<u8>),
    Shared {
        data: Arc<Vec<u8>>,
        start: usize,
        end: usize,
    },
    SharedStr(Arc<String>),
}

impl MediaBody {
    pub(crate) fn shared(data: Arc<Vec<u8>>) -> Self {
        let end = data.len();
        Self::Shared { data, start: 0, end }
    }

    pub(crate) fn shared_slice(data: Arc<Vec<u8>>, start: usize, end: usize) -> Self {
        let end = end.min(data.len());
        let start = start.min(end);
        Self::Shared { data, start, end }
    }

    pub(crate) fn as_slice(&self) -> &[u8] {
        match self {
            Self::Owned(v) => v.as_slice(),
            Self::Shared { data, start, end } => &data[*start..*end],
            Self::SharedStr(s) => s.as_bytes(),
        }
    }

    pub(crate) fn len(&self) -> usize {
        self.as_slice().len()
    }

    pub(crate) fn into_vec(self) -> Vec<u8> {
        match self {
            Self::Owned(v) => v,
            Self::Shared { data, start, end } => {
                if start == 0 && end == data.len() {
                    Arc::try_unwrap(data).unwrap_or_else(|arc| arc.as_ref().clone())
                } else {
                    data[start..end].to_vec()
                }
            }
            Self::SharedStr(s) => s.as_bytes().to_vec(),
        }
    }
}

pub(crate) fn respond_body(
    status: u16,
    ctype: &str,
    body: MediaBody,
    cache: &str,
) -> Response<MediaBody> {
    let len = body.len().to_string();
    let mut builder = Response::builder()
        .status(StatusCode::from_u16(status).unwrap_or(StatusCode::OK))
        .header("Content-Type", ctype)
        .header(
            "Access-Control-Expose-Headers",
            "Content-Length, Content-Type, Accept-Ranges, Content-Range",
        )
        .header("X-Content-Type-Options", "nosniff")
        .header("Cache-Control", cache);
    if status != 204 {
        builder = builder.header("Content-Length", len);
    }
    builder
        .body(body)
        .unwrap_or_else(|_| Response::new(MediaBody::Owned(Vec::new())))
}

enum CachedRange {
    Full,
    Partial(usize, usize),
    Unsatisfiable,
}

fn parse_cached_byte_range(range: Option<&str>, len: usize) -> CachedRange {
    let Some((first, last)) = range
        .and_then(|v| v.trim().strip_prefix("bytes="))
        .and_then(|v| v.split_once('-'))
    else {
        return CachedRange::Full;
    };
    let number = |s: &str| -> Option<usize> {
        if s.is_empty() || !s.bytes().all(|b| b.is_ascii_digit()) {
            None
        } else {
            s.parse().ok()
        }
    };
    let bounds = if first.is_empty() {
        let Some(suffix) = number(last) else {
            return CachedRange::Full;
        };
        (suffix > 0 && len > 0).then(|| (len.saturating_sub(suffix), len - 1))
    } else {
        let Some(start) = number(first) else {
            return CachedRange::Full;
        };
        let end = if last.is_empty() {
            len.saturating_sub(1)
        } else {
            let Some(end) = number(last) else {
                return CachedRange::Full;
            };
            if end < start {
                return CachedRange::Full;
            }
            end
        };
        (start < len).then(|| (start, end.min(len - 1)))
    };
    match bounds {
        Some((start, end)) => CachedRange::Partial(start, end),
        None => CachedRange::Unsatisfiable,
    }
}

/// Serve a cached `Arc<Vec<u8>>` with zero-copy Range slicing.
pub(crate) fn serve_cached_body(
    ctype: &str,
    bytes: Arc<Vec<u8>>,
    range: Option<&str>,
    cache: &str,
) -> Response<MediaBody> {
    let len = bytes.len();
    match parse_cached_byte_range(range, len) {
        CachedRange::Full => {
            let mut resp = respond_body(200, ctype, MediaBody::shared(bytes), cache);
            resp.headers_mut()
                .insert("Accept-Ranges", HeaderValue::from_static("bytes"));
            resp
        }
        CachedRange::Partial(start, end) => {
            let mut resp = respond_body(
                206,
                ctype,
                MediaBody::shared_slice(bytes, start, end + 1),
                cache,
            );
            resp.headers_mut()
                .insert("Accept-Ranges", HeaderValue::from_static("bytes"));
            if let Ok(value) = HeaderValue::from_str(&format!("bytes {start}-{end}/{len}")) {
                resp.headers_mut().insert("Content-Range", value);
            }
            resp
        }
        CachedRange::Unsatisfiable => {
            let mut resp = respond_body(416, ctype, MediaBody::Owned(Vec::new()), "no-store");
            resp.headers_mut()
                .insert("Accept-Ranges", HeaderValue::from_static("bytes"));
            if let Ok(value) = HeaderValue::from_str(&format!("bytes */{len}")) {
                resp.headers_mut().insert("Content-Range", value);
            }
            resp
        }
    }
}

/// Maximum byte window requested per upstream `Range` call (2 MiB).
const MAX_RANGE_CHUNK_BYTES: usize = 2 * 1024 * 1024;
/// Extra safety margin above `MAX_RANGE_CHUNK_BYTES` when reading a 206 body.
const MAX_RANGE_RESPONSE_BYTES: usize = MAX_RANGE_CHUNK_BYTES + 64 * 1024;
/// Ceiling when an upstream ignores `Range` and replies with a full `200 OK`.
const MAX_FULL_FALLBACK_BYTES: usize = 64 * 1024 * 1024;
/// Keep total fetch+retry wall-clock strictly below Android wry's 30s channel timeout.
const WALL_DEADLINE_SECS: u64 = 22;

#[derive(Clone, Debug, Eq, PartialEq)]
struct UpstreamRange {
    header: String,
    starts_at_zero: bool,
}

enum RangeOutcome {
    Partial {
        ctype: Option<String>,
        content_range: String,
        bytes: Vec<u8>,
    },
    Unsatisfiable {
        content_range: String,
    },
    FullBody {
        ctype: Option<String>,
        bytes: Vec<u8>,
    },
    FallbackToSegment,
}

enum RangeError {
    Retryable(String),
    Fatal(String),
}

impl RangeError {
    fn text(&self) -> &str {
        match self {
            Self::Retryable(msg) | Self::Fatal(msg) => msg,
        }
    }
}

fn looks_like_playlist_url(url: &str) -> bool {
    let path = url::Url::parse(url)
        .map(|u| u.path().to_ascii_lowercase())
        .unwrap_or_else(|_| url.split('?').next().unwrap_or(url).to_ascii_lowercase());
    path.ends_with(".m3u8") || path.ends_with(".m3u")
}

fn looks_like_playlist_prefix(bytes: &[u8]) -> bool {
    const PLAIN: &[u8] = b"#EXTM3U";
    const BOM: &[u8] = b"\xef\xbb\xbf#EXTM3U";
    if bytes.is_empty() {
        return false;
    }
    if bytes.starts_with(PLAIN) || bytes.starts_with(BOM) {
        return true;
    }
    bytes.len() < BOM.len() && (PLAIN.starts_with(bytes) || BOM.starts_with(bytes))
}

fn is_playlist_mime(ctype: Option<&str>) -> bool {
    ctype.is_some_and(|v| v.to_ascii_lowercase().contains("mpegurl"))
}

fn looks_like_png_url(url: &str) -> bool {
    let path = url::Url::parse(url)
        .map(|u| u.path().to_ascii_lowercase())
        .unwrap_or_else(|_| url.split('?').next().unwrap_or(url).to_ascii_lowercase());
    path.ends_with(".png")
}

fn is_png_mime(ctype: Option<&str>) -> bool {
    ctype.is_some_and(|v| v.to_ascii_lowercase().contains("image/png"))
}

#[cfg(any(
    all(target_os = "linux", not(target_env = "ohos")),
    target_os = "ios",
    test
))]
fn is_direct_video_mime(ctype: Option<&str>) -> bool {
    ctype.is_some_and(|v| {
        let lower = v.trim().to_ascii_lowercase();
        lower.starts_with("video/") || lower.starts_with("audio/")
    })
}

fn infer_mime(url: &str, ctype: Option<&str>) -> String {
    if let Some(value) = ctype
        .map(str::trim)
        .filter(|s| !s.is_empty() && HeaderValue::from_str(s).is_ok())
    {
        return value.to_string();
    }
    let path = url.split('?').next().unwrap_or(url).to_ascii_lowercase();
    if path.ends_with(".ts") {
        "video/mp2t".into()
    } else if path.ends_with(".m4s") || path.ends_with(".mp4") || path.ends_with(".m4v") {
        "video/mp4".into()
    } else if path.ends_with(".webm") {
        "video/webm".into()
    } else if path.ends_with(".mov") {
        "video/quicktime".into()
    } else if path.ends_with(".ogv") {
        "video/ogg".into()
    } else {
        "application/octet-stream".into()
    }
}

fn parse_u64_digits(s: &str) -> Option<u64> {
    if s.is_empty() || !s.bytes().all(|b| b.is_ascii_digit()) {
        None
    } else {
        s.parse().ok()
    }
}

fn parse_and_clamp_range(raw: &str) -> Option<UpstreamRange> {
    let spec = raw.trim().strip_prefix("bytes=")?;
    if spec.contains(',') {
        return None;
    }
    let (first, last) = spec.split_once('-')?;
    let max_window = MAX_RANGE_CHUNK_BYTES as u64;
    if first.is_empty() {
        let suffix = parse_u64_digits(last)?;
        if suffix == 0 || suffix > max_window {
            return None;
        }
        return Some(UpstreamRange {
            header: format!("bytes=-{suffix}"),
            starts_at_zero: false,
        });
    }
    let start = parse_u64_digits(first)?;
    let max_end = start.saturating_add(max_window - 1);
    let end = if last.is_empty() {
        max_end
    } else {
        let requested = parse_u64_digits(last)?;
        if requested < start {
            return None;
        }
        requested.min(max_end)
    };
    Some(UpstreamRange {
        header: format!("bytes={start}-{end}"),
        starts_at_zero: start == 0,
    })
}

fn parse_content_range_len(header: &str) -> Option<u64> {
    let trimmed = header.trim();
    if !trimmed.is_ascii() || trimmed.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return None;
    }
    trimmed.get(..6).filter(|p| p.eq_ignore_ascii_case("bytes "))?;
    let body = trimmed[6..].trim();
    let (span, total) = body.split_once('/')?;
    let (first_s, last_s) = span.split_once('-')?;
    let first = parse_u64_digits(first_s)?;
    let last = parse_u64_digits(last_s)?;
    if last < first {
        return None;
    }
    if total != "*" {
        let complete = parse_u64_digits(total)?;
        if last >= complete {
            return None;
        }
    }
    last.checked_sub(first)?.checked_add(1)
}

fn sanitize_unsatisfiable_range(header: Option<&str>) -> String {
    if let Some(raw) = header {
        let trimmed = raw.trim();
        if trimmed.get(..6).is_some_and(|p| p.eq_ignore_ascii_case("bytes ")) {
            let rest = trimmed[6..].trim();
            if let Some(total) = rest.strip_prefix("*/").and_then(parse_u64_digits) {
                return format!("bytes */{total}");
            }
        }
    }
    "bytes */0".into()
}

fn is_retryable_status(status: u16) -> bool {
    matches!(status, 408 | 425 | 429 | 500..=599)
}

fn is_retryable_error(error: &str) -> bool {
    !matches!(
        crate::playback_log::error_kind(error),
        "https_downgrade_denied"
            | "private_address_denied"
            | "target_policy_denied"
            | "redirect_error"
    )
}

async fn send_upstream_attempt(
    method: reqwest::Method,
    raw: &str,
    range_header: Option<&str>,
    referer: Option<&str>,
    user_agent: Option<&str>,
    public_dns: bool,
    timeouts: (Duration, Duration),
) -> Result<reqwest::Response, RangeError> {
    let (connect_timeout, body_timeout) = timeouts;
    let inner = tokio::time::timeout(connect_timeout, async {
        let mut next = network_policy::parse_target(raw).map_err(RangeError::Fatal)?;
        for hop in 0..=5 {
            let (target, http) = client_for_dns(next.as_str(), public_dns)
                .await
                .map_err(|e| {
                    if is_retryable_error(&e) {
                        RangeError::Retryable(e)
                    } else {
                        RangeError::Fatal(e)
                    }
                })?;
            let mut request = http
                .request(method.clone(), target.clone())
                .timeout(body_timeout)
                .header(reqwest::header::ACCEPT_ENCODING, "identity");
            if let Some(range) = range_header {
                request = request.header(reqwest::header::RANGE, range);
            }
            if let Some(value) = referer {
                request = request.header(reqwest::header::REFERER, value);
            }
            if let Some(value) = user_agent {
                request = request.header(reqwest::header::USER_AGENT, value);
            }
            let response = request.send().await.map_err(|e| {
                let text = err_text(&e);
                if is_retryable_error(&text) {
                    RangeError::Retryable(text)
                } else {
                    RangeError::Fatal(text)
                }
            })?;
            if !matches!(response.status().as_u16(), 301 | 302 | 303 | 307 | 308) {
                return Ok(response);
            }
            if hop == 5 {
                return Err(RangeError::Fatal("NET_REDIRECT_LIMIT".into()));
            }
            let location = response
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|h| h.to_str().ok())
                .ok_or_else(|| RangeError::Fatal("NET_REDIRECT_MISSING_LOCATION".into()))?;
            next = network_policy::redirect_target(&target, location).map_err(RangeError::Fatal)?;
        }
        Err(RangeError::Fatal("NET_REDIRECT_LIMIT".into()))
    })
    .await;
    match inner {
        Ok(result) => result,
        Err(_) => Err(RangeError::Retryable("NET_TIMEOUT".into())),
    }
}

async fn send_range_attempt(
    raw: &str,
    range_header: &str,
    referer: Option<&str>,
    user_agent: Option<&str>,
    public_dns: bool,
    timeout: Duration,
) -> Result<reqwest::Response, RangeError> {
    send_upstream_attempt(
        reqwest::Method::GET,
        raw,
        Some(range_header),
        referer,
        user_agent,
        public_dns,
        (timeout, timeout),
    )
    .await
}

async fn fetch_range_once(
    url: &str,
    req_range: &UpstreamRange,
    attempt: u32,
    public_dns: bool,
    unwrap_active: bool,
    deadline: Instant,
) -> Result<RangeOutcome, RangeError> {
    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining < Duration::from_secs(2) {
        return Err(RangeError::Retryable("NET_TIMEOUT".into()));
    }
    let attempt_timeout = remaining.min(Duration::from_secs(11));
    let base_origin = base();
    let initial_target = url::Url::parse(url).ok();
    let resolved =
        crate::media_referer::resolve_media_headers(&base_origin, url, initial_target.as_ref());
    let mut resp = send_range_attempt(
        url,
        &req_range.header,
        resolved.referer.as_deref(),
        resolved.user_agent.as_deref(),
        public_dns,
        attempt_timeout,
    )
    .await?;
    if !resolved.custom_referer
        && crate::media_referer::can_retry_without_referer(
            &base_origin,
            Some(resp.url()),
            resolved.referer.is_some(),
            resp.status().as_u16(),
        )
    {
        if crate::playback_log::enabled() {
            crate::playback_log::record(
                "network.referer_fallback",
                json!({"resource": crate::playback_log::resource_id(url), "attempt": attempt}),
            );
        }
        let retry_remaining = deadline.saturating_duration_since(Instant::now());
        if retry_remaining >= Duration::from_secs(2) {
            let retry_timeout = retry_remaining.min(Duration::from_secs(11));
            let retry_resp = send_range_attempt(
                url,
                &req_range.header,
                None,
                resolved.user_agent.as_deref(),
                public_dns,
                retry_timeout,
            )
            .await?;
            if retry_resp.status().is_success() {
                crate::media_referer::remember_no_referer(&base_origin, initial_target.as_ref());
                crate::media_referer::remember_no_referer(&base_origin, Some(retry_resp.url()));
            }
            resp = retry_resp;
        }
    } else if !resolved.custom_referer
        && resolved.referer.is_none()
        && resp.status().as_u16() == 403
    {
        crate::media_referer::forget_no_referer(&base_origin, initial_target.as_ref());
        crate::media_referer::forget_no_referer(&base_origin, Some(resp.url()));
    }
    crate::media_referer::propagate_redirect_headers(url, initial_target.as_ref(), resp.url());
    let status = resp.status().as_u16();
    let ctype = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);

    if status == 416 {
        let cr = sanitize_unsatisfiable_range(
            resp.headers()
                .get(reqwest::header::CONTENT_RANGE)
                .and_then(|v| v.to_str().ok()),
        );
        return Ok(RangeOutcome::Unsatisfiable { content_range: cr });
    }

    if status == 206 {
        if is_playlist_mime(ctype.as_deref()) || (unwrap_active && is_png_mime(ctype.as_deref())) {
            return Ok(RangeOutcome::FallbackToSegment);
        }
        let Some(content_range) = resp
            .headers()
            .get(reqwest::header::CONTENT_RANGE)
            .and_then(|v| v.to_str().ok())
            .map(|s| s.trim().to_string())
        else {
            return Ok(RangeOutcome::FallbackToSegment);
        };
        let Some(expected_len) = parse_content_range_len(&content_range) else {
            return Ok(RangeOutcome::FallbackToSegment);
        };
        if expected_len > MAX_RANGE_RESPONSE_BYTES as u64 {
            return Err(RangeError::Fatal("upstream range response exceeded safety limit".into()));
        }
        let mut bytes = Vec::with_capacity((expected_len as usize).min(MAX_RANGE_CHUNK_BYTES));
        let body_budget = deadline
            .saturating_duration_since(Instant::now())
            .max(Duration::from_secs(2));
        tokio::time::timeout(body_budget, async {
            while let Some(chunk) = resp.chunk().await.map_err(|e| RangeError::Retryable(err_text(&e)))? {
                if bytes.len() + chunk.len() > MAX_RANGE_RESPONSE_BYTES {
                    return Err(RangeError::Fatal("upstream range response exceeded safety limit".into()));
                }
                crate::media_stats::record_rx(chunk.len() as u64);
                bytes.extend_from_slice(&chunk);
            }
            Ok::<(), RangeError>(())
        })
        .await
        .map_err(|_| RangeError::Retryable("NET_TIMEOUT".into()))??;

        if bytes.len() as u64 != expected_len {
            return Err(RangeError::Retryable("incomplete range response".into()));
        }
        if req_range.starts_at_zero
            && (looks_like_playlist_prefix(&bytes)
                || (unwrap_active && crate::media_unwrap::looks_like_png_prefix(&bytes)))
        {
            return Ok(RangeOutcome::FallbackToSegment);
        }
        return Ok(RangeOutcome::Partial {
            ctype,
            content_range,
            bytes,
        });
    }

    if status == 200 {
        if is_playlist_mime(ctype.as_deref()) || (unwrap_active && is_png_mime(ctype.as_deref())) {
            return Ok(RangeOutcome::FallbackToSegment);
        }
        if resp
            .content_length()
            .is_some_and(|n| n > MAX_FULL_FALLBACK_BYTES as u64)
        {
            return Err(RangeError::Fatal("media file too large and upstream does not support Range requests".into()));
        }
        let cap = resp
            .content_length()
            .and_then(|n| usize::try_from(n).ok())
            .map_or(0, |n| n.min(4 * 1024 * 1024));
        let mut bytes = Vec::with_capacity(cap);
        let body_budget = deadline
            .saturating_duration_since(Instant::now())
            .max(Duration::from_secs(2));
        tokio::time::timeout(body_budget, async {
            while let Some(chunk) = resp.chunk().await.map_err(|e| RangeError::Retryable(err_text(&e)))? {
                if bytes.len() + chunk.len() > MAX_FULL_FALLBACK_BYTES {
                    return Err(RangeError::Fatal("media file too large and upstream does not support Range requests".into()));
                }
                crate::media_stats::record_rx(chunk.len() as u64);
                bytes.extend_from_slice(&chunk);
            }
            Ok::<(), RangeError>(())
        })
        .await
        .map_err(|_| RangeError::Retryable("NET_TIMEOUT".into()))??;
        if unwrap_active && crate::media_unwrap::is_png(&bytes) {
            return Ok(RangeOutcome::FallbackToSegment);
        }
        return Ok(RangeOutcome::FullBody { ctype, bytes });
    }

    let msg = format!("HTTP {}", resp.status());
    if is_retryable_status(status) {
        Err(RangeError::Retryable(msg))
    } else {
        Err(RangeError::Fatal(msg))
    }
}

fn build_partial_response(mime: &str, content_range: &str, bytes: Vec<u8>) -> Response<Vec<u8>> {
    let mut resp = respond(206, mime, bytes, PROXIED_MEDIA_CACHE_CONTROL);
    resp.headers_mut()
        .insert("Accept-Ranges", HeaderValue::from_static("bytes"));
    if let Ok(value) = HeaderValue::from_str(content_range) {
        resp.headers_mut().insert("Content-Range", value);
    }
    resp
}

fn build_unsatisfiable_response(content_range: &str) -> Response<Vec<u8>> {
    let mut resp = respond(416, "text/plain", Vec::new(), "no-store");
    resp.headers_mut()
        .insert("Accept-Ranges", HeaderValue::from_static("bytes"));
    if let Ok(value) = HeaderValue::from_str(content_range) {
        resp.headers_mut().insert("Content-Range", value);
    }
    resp
}

async fn try_range(url: &str, range: Option<&str>, origin: &str) -> Option<Response<Vec<u8>>> {
    let raw_range = range?;
    let unwrap_active = crate::source::active_hls_unwrap().is_some();
    if looks_like_playlist_url(url)
        || (unwrap_active
            && (looks_like_png_url(url) || crate::media_prefetch::is_tracked_segment(url)))
    {
        return None;
    }
    let req_range = parse_and_clamp_range(raw_range)?;
    crate::media_prefetch::on_segment_access(url);

    let parsed = url::Url::parse(url).ok();
    let host = parsed
        .as_ref()
        .and_then(|u| u.host_str())
        .unwrap_or("")
        .to_string();
    let public_dns = AtomicBool::new(prefers_public_dns(&host));
    let deadline = Instant::now() + Duration::from_secs(WALL_DEADLINE_SECS);

    let mut last_err = String::from("network error");
    for attempt in 0u32..3 {
        let using_public_dns = public_dns.load(Ordering::Relaxed);
        match fetch_range_once(
            url,
            &req_range,
            attempt + 1,
            using_public_dns,
            unwrap_active,
            deadline,
        )
        .await
        {
            Ok(outcome) => {
                if using_public_dns {
                    mark_public_dns(&host, true);
                }
                return match outcome {
                    RangeOutcome::Partial {
                        ctype,
                        content_range,
                        bytes,
                    } => {
                        let mime = infer_mime(url, ctype.as_deref());
                        Some(build_partial_response(&mime, &content_range, bytes))
                    }
                    RangeOutcome::Unsatisfiable { content_range } => {
                        Some(build_unsatisfiable_response(&content_range))
                    }
                    RangeOutcome::FullBody { ctype, bytes } => {
                        let mime = infer_mime(url, ctype.as_deref());
                        Some(apply_byte_range(
                            segment_response(url, Some(&mime), bytes, origin),
                            range,
                        ))
                    }
                    RangeOutcome::FallbackToSegment => None,
                };
            }
            Err(err) => {
                let text = err.text().to_string();
                if using_public_dns {
                    mark_public_dns(&host, false);
                } else if parsed
                    .as_ref()
                    .is_some_and(|t| crate::media_dns::eligible(t, &text))
                {
                    public_dns.store(true, Ordering::Relaxed);
                }
                if crate::playback_log::enabled() {
                    crate::playback_log::record(
                        "media_range.attempt_failed",
                        json!({
                            "resource": crate::playback_log::resource_id(url),
                            "attempt": attempt + 1,
                            "error_kind": crate::playback_log::error_kind(&text),
                        }),
                    );
                }
                last_err = text;
                if matches!(err, RangeError::Fatal(_)) {
                    break;
                }
                heal_client(&last_err);
                if attempt + 1 < 3 {
                    tokio::time::sleep(Duration::from_millis(350 * (attempt as u64 + 1))).await;
                }
            }
        }
    }

    Some(respond(
        proxy_err_status(&last_err),
        "text/plain",
        last_err.into_bytes(),
        "no-store",
    ))
}

/// Unified `/seg` dispatcher: serves bounded upstream byte ranges for uncached
/// direct media, or falls back to the cached HLS segment/sub-playlist pipeline.
/// When `preheat` is true, warms the Rust cache without bumping `media_prefetch::EPOCH`,
/// returning `204 No Content` for binary segments to avoid copying 1–4 MiB over IPC,
/// while still returning rewritten `200 OK` text for nested variant playlists.
pub(crate) async fn serve_segment(
    url: &str,
    range: Option<&str>,
    origin: &str,
    preheat: bool,
) -> Response<MediaBody> {
    let loaded = if let Some((ctype, bytes)) = get_cached_segment(url) {
        if !preheat {
            crate::media_prefetch::on_segment_access(url);
        }
        Ok((Some(ctype), bytes))
    } else {
        if !preheat {
            if let Some(resp) = try_range(url, range, origin).await {
                return resp.map(MediaBody::Owned);
            }
        }
        if preheat {
            load_segment_raw(url).await
        } else {
            load_segment(url).await
        }
    };
    match loaded {
        Ok((ctype, bytes)) => {
            let is_playlist = is_playlist_mime(ctype.as_deref())
                || bytes.starts_with(b"#EXTM3U")
                || bytes.starts_with(b"\xef\xbb\xbf#EXTM3U");
            if is_playlist {
                return match std::str::from_utf8(&bytes) {
                    Ok(text) => {
                        crate::media_prefetch::on_playlist(url, text, preheat);
                        respond_body(
                            200,
                            "application/vnd.apple.mpegurl",
                            MediaBody::Owned(rewrite_playlist(url, text, origin).into_bytes()),
                            PROXIED_MEDIA_CACHE_CONTROL,
                        )
                    }
                    Err(_) => {
                        let msg = crate::media_unwrap::playlist_error(
                            "segment_or_key",
                            url,
                            "invalid_utf8",
                            "invalid playlist encoding",
                            ctype.as_deref(),
                            &bytes,
                        );
                        respond_body(
                            502,
                            "text/plain",
                            MediaBody::Owned(msg.into_bytes()),
                            "no-store",
                        )
                    }
                };
            }
            if preheat {
                return respond_body(
                    204,
                    "application/octet-stream",
                    MediaBody::Owned(Vec::new()),
                    "no-store",
                );
            }
            serve_cached_body(
                ctype.as_deref().unwrap_or("application/octet-stream"),
                bytes,
                range,
                PROXIED_MEDIA_CACHE_CONTROL,
            )
        }
        Err(e) => respond_body(
            proxy_err_status(&e),
            "text/plain",
            MediaBody::Owned(e.into_bytes()),
            "no-store",
        ),
    }
}

/* ───────────── Loopback direct-media streaming passthrough (Linux / iOS) ───────────── */

#[cfg(any(
    all(target_os = "linux", not(target_env = "ohos")),
    target_os = "ios",
    test
))]
const STREAM_BODY_TIMEOUT: Duration = Duration::from_secs(6 * 3600);
#[cfg(any(
    all(target_os = "linux", not(target_env = "ohos")),
    target_os = "ios",
    test
))]
const STREAM_CHUNK_TIMEOUT: Duration = Duration::from_secs(20);
#[cfg(any(
    all(target_os = "linux", not(target_env = "ohos")),
    target_os = "ios",
    test
))]
const STREAM_WRITE_TIMEOUT: Duration = Duration::from_secs(30);
#[cfg(any(
    all(target_os = "linux", not(target_env = "ohos")),
    target_os = "ios",
    test
))]
const MAX_UNBOUNDED_STREAM_BYTES: u64 = 512 * 1024 * 1024;

#[cfg(any(
    all(target_os = "linux", not(target_env = "ohos")),
    target_os = "ios",
    test
))]
pub(crate) struct StreamedSegment {
    pub(crate) status: StatusCode,
    pub(crate) mime: String,
    pub(crate) content_length: Option<u64>,
    pub(crate) content_range: Option<String>,
    pub(crate) accept_ranges: bool,
    first_chunk: Vec<u8>,
    upstream: Option<reqwest::Response>,
    resource: Option<String>,
    started: Option<Instant>,
}

#[cfg(any(
    all(target_os = "linux", not(target_env = "ohos")),
    target_os = "ios",
    test
))]
pub(crate) enum StreamDecision {
    FallbackToBuffered,
    Buffered(Response<MediaBody>),
    Stream(StreamedSegment),
}

#[cfg(any(
    all(target_os = "linux", not(target_env = "ohos")),
    target_os = "ios",
    test
))]
enum StreamOpenOutcome {
    Stream(StreamedSegment),
    FallbackToBuffered,
}

#[cfg(any(
    all(target_os = "linux", not(target_env = "ohos")),
    target_os = "ios",
    test
))]
fn parse_stream_range(raw: &str) -> Option<UpstreamRange> {
    let spec = raw.trim().strip_prefix("bytes=")?;
    if spec.contains(',') {
        return None;
    }
    let (first, last) = spec.split_once('-')?;
    if first.is_empty() {
        let suffix = parse_u64_digits(last)?;
        if suffix == 0 {
            return None;
        }
        return Some(UpstreamRange {
            header: format!("bytes=-{suffix}"),
            starts_at_zero: false,
        });
    }
    let start = parse_u64_digits(first)?;
    if last.is_empty() {
        return Some(UpstreamRange {
            header: format!("bytes={start}-"),
            starts_at_zero: start == 0,
        });
    }
    let end = parse_u64_digits(last)?;
    if end < start {
        return None;
    }
    Some(UpstreamRange {
        header: format!("bytes={start}-{end}"),
        starts_at_zero: start == 0,
    })
}

#[cfg(any(
    all(target_os = "linux", not(target_env = "ohos")),
    target_os = "ios",
    test
))]
fn header_content_length(resp: &reqwest::Response) -> Option<u64> {
    resp.headers()
        .get(reqwest::header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| parse_u64_digits(v.trim()))
}

#[cfg(any(
    all(target_os = "linux", not(target_env = "ohos")),
    target_os = "ios",
    test
))]
fn upstream_accepts_ranges(resp: &reqwest::Response) -> bool {
    !resp
        .headers()
        .get(reqwest::header::ACCEPT_RANGES)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.trim().eq_ignore_ascii_case("none"))
}

#[cfg(any(
    all(target_os = "linux", not(target_env = "ohos")),
    target_os = "ios",
    test
))]
async fn read_first_chunk(
    resp: &mut reqwest::Response,
    deadline: Instant,
) -> Result<Vec<u8>, RangeError> {
    loop {
        let budget = deadline
            .saturating_duration_since(Instant::now())
            .max(Duration::from_secs(2));
        let next = tokio::time::timeout(budget, resp.chunk())
            .await
            .map_err(|_| RangeError::Retryable("NET_TIMEOUT".into()))?
            .map_err(|e| {
                let text = err_text(&e);
                if is_retryable_error(&text) {
                    RangeError::Retryable(text)
                } else {
                    RangeError::Fatal(text)
                }
            })?;
        match next {
            Some(chunk) if chunk.is_empty() => continue,
            Some(chunk) => return Ok(chunk.to_vec()),
            None => return Ok(Vec::new()),
        }
    }
}

#[cfg(any(
    all(target_os = "linux", not(target_env = "ohos")),
    target_os = "ios",
    test
))]
async fn open_stream_once(
    url: &str,
    req_range: Option<&UpstreamRange>,
    head: bool,
    attempt: u32,
    public_dns: bool,
    unwrap_active: bool,
    deadline: Instant,
) -> Result<StreamOpenOutcome, RangeError> {
    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining < Duration::from_secs(2) {
        return Err(RangeError::Retryable("NET_TIMEOUT".into()));
    }
    let attempt_timeout = remaining.min(Duration::from_secs(11));
    let method = if head {
        reqwest::Method::HEAD
    } else {
        reqwest::Method::GET
    };
    let body_timeout = if head {
        attempt_timeout
    } else {
        STREAM_BODY_TIMEOUT
    };
    let range_header = req_range.map(|r| r.header.as_str());
    let base_origin = base();
    let initial_target = url::Url::parse(url).ok();
    let resolved =
        crate::media_referer::resolve_media_headers(&base_origin, url, initial_target.as_ref());
    let mut resp = send_upstream_attempt(
        method.clone(),
        url,
        range_header,
        resolved.referer.as_deref(),
        resolved.user_agent.as_deref(),
        public_dns,
        (attempt_timeout, body_timeout),
    )
    .await?;
    if !resolved.custom_referer
        && crate::media_referer::can_retry_without_referer(
            &base_origin,
            Some(resp.url()),
            resolved.referer.is_some(),
            resp.status().as_u16(),
        )
    {
        if crate::playback_log::enabled() {
            crate::playback_log::record(
                "network.referer_fallback",
                json!({"resource": crate::playback_log::resource_id(url), "attempt": attempt}),
            );
        }
        let retry_remaining = deadline.saturating_duration_since(Instant::now());
        if retry_remaining >= Duration::from_secs(2) {
            let retry_timeout = retry_remaining.min(Duration::from_secs(11));
            let retry_body = if head {
                retry_timeout
            } else {
                STREAM_BODY_TIMEOUT
            };
            let retry_resp = send_upstream_attempt(
                method,
                url,
                range_header,
                None,
                resolved.user_agent.as_deref(),
                public_dns,
                (retry_timeout, retry_body),
            )
            .await?;
            if retry_resp.status().is_success() {
                crate::media_referer::remember_no_referer(&base_origin, initial_target.as_ref());
                crate::media_referer::remember_no_referer(&base_origin, Some(retry_resp.url()));
            }
            resp = retry_resp;
        }
    } else if !resolved.custom_referer
        && resolved.referer.is_none()
        && resp.status().as_u16() == 403
    {
        crate::media_referer::forget_no_referer(&base_origin, initial_target.as_ref());
        crate::media_referer::forget_no_referer(&base_origin, Some(resp.url()));
    }
    crate::media_referer::propagate_redirect_headers(url, initial_target.as_ref(), resp.url());

    let status = resp.status().as_u16();
    let ctype = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);

    if head {
        if status == 200 {
            if is_playlist_mime(ctype.as_deref())
                || (unwrap_active && !is_direct_video_mime(ctype.as_deref()))
            {
                return Ok(StreamOpenOutcome::FallbackToBuffered);
            }
            return Ok(StreamOpenOutcome::Stream(StreamedSegment {
                status: StatusCode::OK,
                mime: infer_mime(url, ctype.as_deref()),
                content_length: header_content_length(&resp),
                content_range: None,
                accept_ranges: upstream_accepts_ranges(&resp),
                first_chunk: Vec::new(),
                upstream: None,
                resource: None,
                started: None,
            }));
        }
        if matches!(status, 400 | 403 | 405 | 501) {
            return Ok(StreamOpenOutcome::FallbackToBuffered);
        }
    }

    if status == 416 {
        let cr = sanitize_unsatisfiable_range(
            resp.headers()
                .get(reqwest::header::CONTENT_RANGE)
                .and_then(|v| v.to_str().ok()),
        );
        return Ok(StreamOpenOutcome::Stream(StreamedSegment {
            status: StatusCode::RANGE_NOT_SATISFIABLE,
            mime: "text/plain".into(),
            content_length: Some(0),
            content_range: Some(cr),
            accept_ranges: true,
            first_chunk: Vec::new(),
            upstream: None,
            resource: None,
            started: None,
        }));
    }

    if status == 206 {
        if is_playlist_mime(ctype.as_deref()) || (unwrap_active && is_png_mime(ctype.as_deref())) {
            return Ok(StreamOpenOutcome::FallbackToBuffered);
        }
        let Some(content_range) = resp
            .headers()
            .get(reqwest::header::CONTENT_RANGE)
            .and_then(|v| v.to_str().ok())
            .map(|s| s.trim().to_string())
        else {
            return Ok(StreamOpenOutcome::FallbackToBuffered);
        };
        let Some(expected_len) = parse_content_range_len(&content_range) else {
            return Ok(StreamOpenOutcome::FallbackToBuffered);
        };
        let first_chunk = read_first_chunk(&mut resp, deadline).await?;
        if req_range.is_some_and(|r| r.starts_at_zero)
            && (looks_like_playlist_prefix(&first_chunk)
                || (unwrap_active && crate::media_unwrap::looks_like_png_prefix(&first_chunk)))
        {
            return Ok(StreamOpenOutcome::FallbackToBuffered);
        }
        if first_chunk.len() as u64 > expected_len {
            return Err(RangeError::Retryable("upstream range response exceeded content-range".into()));
        }
        crate::media_stats::record_rx(first_chunk.len() as u64);
        return Ok(StreamOpenOutcome::Stream(StreamedSegment {
            status: StatusCode::PARTIAL_CONTENT,
            mime: infer_mime(url, ctype.as_deref()),
            content_length: Some(expected_len),
            content_range: Some(content_range),
            accept_ranges: true,
            first_chunk,
            upstream: Some(resp),
            resource: None,
            started: None,
        }));
    }

    if status == 200 {
        if is_playlist_mime(ctype.as_deref())
            || req_range.is_some()
            || (unwrap_active && is_png_mime(ctype.as_deref()))
        {
            return Ok(StreamOpenOutcome::FallbackToBuffered);
        }
        let content_length = header_content_length(&resp).or_else(|| resp.content_length());
        let accept_ranges = upstream_accepts_ranges(&resp);
        let first_chunk = read_first_chunk(&mut resp, deadline).await?;
        if looks_like_playlist_prefix(&first_chunk)
            || (unwrap_active && crate::media_unwrap::looks_like_png_prefix(&first_chunk))
        {
            return Ok(StreamOpenOutcome::FallbackToBuffered);
        }
        crate::media_stats::record_rx(first_chunk.len() as u64);
        return Ok(StreamOpenOutcome::Stream(StreamedSegment {
            status: StatusCode::OK,
            mime: infer_mime(url, ctype.as_deref()),
            content_length,
            content_range: None,
            accept_ranges,
            first_chunk,
            upstream: Some(resp),
            resource: None,
            started: None,
        }));
    }

    let msg = format!("HTTP {}", resp.status());
    if is_retryable_status(status) {
        Err(RangeError::Retryable(msg))
    } else {
        Err(RangeError::Fatal(msg))
    }
}

/// Open an uncached direct-media `/seg` upstream stream for loopback HTTP servers
/// (`linux_http`, `ios_media_http`) without buffering entire MP4 files in memory.
/// Cached assets, HLS playlists, tracked HLS segments, and preheat requests fall back
/// to the standard buffered/cached `media::handle_body` pipeline untouched.
#[cfg(any(
    all(target_os = "linux", not(target_env = "ohos")),
    target_os = "ios",
    test
))]
pub(crate) async fn open_stream_segment(
    query: &str,
    range: Option<&str>,
    head: bool,
) -> StreamDecision {
    let target = query
        .split('&')
        .find_map(|kv| kv.strip_prefix("u="))
        .map(|raw| percent_encoding::percent_decode_str(raw).decode_utf8_lossy().into_owned())
        .unwrap_or_default();
    if target.is_empty() || query.split('&').any(|kv| kv == "preheat=1") {
        return StreamDecision::FallbackToBuffered;
    }
    let unwrap_active = crate::source::active_hls_unwrap().is_some();
    if get_cached_segment(&target).is_some()
        || looks_like_playlist_url(&target)
        || crate::media_prefetch::is_tracked_segment(&target)
        || (unwrap_active && looks_like_png_url(&target))
    {
        return StreamDecision::FallbackToBuffered;
    }

    let req_range = if head {
        None
    } else {
        range.and_then(parse_stream_range)
    };
    let started = crate::playback_log::enabled().then(Instant::now);
    let resource = started.map(|_| crate::playback_log::resource_id(&target));

    let parsed = url::Url::parse(&target).ok();
    let host = parsed
        .as_ref()
        .and_then(|u| u.host_str())
        .unwrap_or("")
        .to_string();
    let public_dns = AtomicBool::new(prefers_public_dns(&host));
    let deadline = Instant::now() + Duration::from_secs(WALL_DEADLINE_SECS);

    let mut last_err = String::from("network error");
    for attempt in 0u32..3 {
        let using_public_dns = public_dns.load(Ordering::Relaxed);
        match open_stream_once(
            &target,
            req_range.as_ref(),
            head,
            attempt + 1,
            using_public_dns,
            unwrap_active,
            deadline,
        )
        .await
        {
            Ok(StreamOpenOutcome::Stream(mut seg)) => {
                if using_public_dns {
                    mark_public_dns(&host, true);
                }
                if let Some(res_id) = resource.as_deref().filter(|_| crate::playback_log::enabled()) {
                    crate::playback_log::record(
                        "proxy.begin",
                        json!({"route": "segment_or_key", "resource": res_id, "streamed": true}),
                    );
                }
                seg.resource = resource;
                seg.started = started;
                return StreamDecision::Stream(seg);
            }
            Ok(StreamOpenOutcome::FallbackToBuffered) => {
                if using_public_dns {
                    mark_public_dns(&host, true);
                }
                return StreamDecision::FallbackToBuffered;
            }
            Err(err) => {
                let text = err.text().to_string();
                if using_public_dns {
                    mark_public_dns(&host, false);
                } else if parsed
                    .as_ref()
                    .is_some_and(|t| crate::media_dns::eligible(t, &text))
                {
                    public_dns.store(true, Ordering::Relaxed);
                }
                if crate::playback_log::enabled() {
                    crate::playback_log::record(
                        "media_range.attempt_failed",
                        json!({
                            "resource": crate::playback_log::resource_id(&target),
                            "attempt": attempt + 1,
                            "error_kind": crate::playback_log::error_kind(&text),
                        }),
                    );
                }
                last_err = text;
                if matches!(err, RangeError::Fatal(_)) {
                    break;
                }
                heal_client(&last_err);
                if attempt + 1 < 3 {
                    tokio::time::sleep(Duration::from_millis(350 * (attempt as u64 + 1))).await;
                }
            }
        }
    }

    let status = proxy_err_status(&last_err);
    if let Some((started, res_id)) = started
        .zip(resource)
        .filter(|_| crate::playback_log::enabled())
    {
        crate::playback_log::record(
            "proxy.begin",
            json!({"route": "segment_or_key", "resource": res_id, "streamed": true}),
        );
        crate::playback_log::record(
            "proxy.end",
            json!({
                "route": "segment_or_key",
                "resource": res_id,
                "status": status,
                "bytes": last_err.len(),
                "content_type": "text/plain",
                "content_range": null,
                "elapsed_ms": started.elapsed().as_millis() as u64,
                "streamed": true,
            }),
        );
    }
    StreamDecision::Buffered(respond_body(
        status,
        "text/plain",
        MediaBody::Owned(last_err.into_bytes()),
        "no-store",
    ))
}

#[cfg(any(
    all(target_os = "linux", not(target_env = "ohos")),
    target_os = "ios",
    test
))]
fn is_client_disconnect(err: &std::io::Error) -> bool {
    matches!(
        err.kind(),
        std::io::ErrorKind::BrokenPipe
            | std::io::ErrorKind::ConnectionReset
            | std::io::ErrorKind::ConnectionAborted
            | std::io::ErrorKind::UnexpectedEof
    )
}

#[cfg(any(
    all(target_os = "linux", not(target_env = "ohos")),
    target_os = "ios",
    test
))]
fn record_stream_end(segment: &StreamedSegment, bytes: u64) {
    if let Some((started, res_id)) = segment
        .started
        .zip(segment.resource.as_deref())
        .filter(|_| crate::playback_log::enabled())
    {
        crate::playback_log::record(
            "proxy.end",
            json!({
                "route": "segment_or_key",
                "resource": res_id,
                "status": segment.status.as_u16(),
                "bytes": bytes,
                "content_type": segment.mime,
                "content_range": segment.content_range,
                "elapsed_ms": started.elapsed().as_millis() as u64,
                "streamed": true,
            }),
        );
    }
}

/// Write an HTTP/1.1 response header block and stream body chunks directly to a loopback
/// `TcpStream`. Returns `Ok(true)` only when the stream completed with exact framing and
/// the connection may safely stay open for HTTP/1.1 keep-alive.
#[cfg(any(
    all(target_os = "linux", not(target_env = "ohos")),
    target_os = "ios",
    test
))]
pub(crate) async fn pump_stream_segment(
    stream: &mut tokio::net::TcpStream,
    head_bytes: &[u8],
    mut segment: StreamedSegment,
    head: bool,
    keep_alive: bool,
) -> std::io::Result<bool> {
    use tokio::io::AsyncWriteExt as _;

    match tokio::time::timeout(STREAM_WRITE_TIMEOUT, stream.write_all(head_bytes)).await {
        Ok(Ok(())) => {}
        Ok(Err(err)) if is_client_disconnect(&err) => {
            record_stream_end(&segment, 0);
            return Ok(false);
        }
        Ok(Err(err)) => {
            record_stream_end(&segment, 0);
            return Err(err);
        }
        Err(_) => {
            record_stream_end(&segment, 0);
            let _ = stream.shutdown().await;
            return Ok(false);
        }
    }

    let no_body = head
        || segment.status == StatusCode::NO_CONTENT
        || segment.status == StatusCode::RANGE_NOT_SATISFIABLE;
    if no_body {
        record_stream_end(&segment, 0);
        if keep_alive {
            stream.flush().await?;
            return Ok(true);
        }
        let _ = stream.shutdown().await;
        return Ok(false);
    }

    let expected = segment.content_length;
    let mut written: u64 = 0;
    let mut truncated = false;
    let mut errored = false;

    if !segment.first_chunk.is_empty() {
        let mut slice = segment.first_chunk.as_slice();
        if let Some(limit) = expected.filter(|&limit| slice.len() as u64 > limit) {
            slice = &slice[..limit as usize];
            truncated = true;
        }
        match tokio::time::timeout(STREAM_WRITE_TIMEOUT, stream.write_all(slice)).await {
            Ok(Ok(())) => written = written.saturating_add(slice.len() as u64),
            Ok(Err(err)) if is_client_disconnect(&err) => {
                record_stream_end(&segment, written);
                return Ok(false);
            }
            Ok(Err(err)) => {
                record_stream_end(&segment, written);
                return Err(err);
            }
            Err(_) => {
                record_stream_end(&segment, written);
                let _ = stream.shutdown().await;
                return Ok(false);
            }
        }
    }

    if let Some(mut upstream) = (!truncated && expected.is_none_or(|limit| written < limit))
        .then(|| segment.upstream.take())
        .flatten()
    {
        loop {
            let next = match tokio::time::timeout(STREAM_CHUNK_TIMEOUT, upstream.chunk()).await {
                Ok(Ok(chunk)) => chunk,
                Ok(Err(_)) | Err(_) => {
                    errored = true;
                    break;
                }
            };
            let Some(chunk) = next else {
                break;
            };
            if chunk.is_empty() {
                continue;
            }
            crate::media_stats::record_rx(chunk.len() as u64);
            let mut slice = chunk.as_ref();
            if let Some(limit) = expected {
                let rem = limit.saturating_sub(written);
                if rem == 0 {
                    truncated = true;
                    break;
                }
                if slice.len() as u64 > rem {
                    slice = &slice[..rem as usize];
                    truncated = true;
                }
            } else if written.saturating_add(slice.len() as u64) > MAX_UNBOUNDED_STREAM_BYTES {
                truncated = true;
                break;
            }
            match tokio::time::timeout(STREAM_WRITE_TIMEOUT, stream.write_all(slice)).await {
                Ok(Ok(())) => {
                    written = written.saturating_add(slice.len() as u64);
                    if truncated || expected.is_some_and(|limit| written >= limit) {
                        break;
                    }
                }
                Ok(Err(err)) if is_client_disconnect(&err) => {
                    record_stream_end(&segment, written);
                    return Ok(false);
                }
                Ok(Err(err)) => {
                    record_stream_end(&segment, written);
                    return Err(err);
                }
                Err(_) => {
                    record_stream_end(&segment, written);
                    let _ = stream.shutdown().await;
                    return Ok(false);
                }
            }
        }
    }

    record_stream_end(&segment, written);
    let complete = expected.is_none_or(|limit| written == limit);
    let can_keep_alive = keep_alive && expected.is_some() && complete && !errored && !truncated;
    if can_keep_alive {
        stream.flush().await?;
        Ok(true)
    } else {
        let _ = stream.shutdown().await;
        Ok(false)
    }
}
