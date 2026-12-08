//! Direct-media byte-range passthrough for `/seg` requests.
//!
//! HLS segments and small assets stay in `KEY_CACHE` / `SEG_CACHE`. When an
//! uncached non-playlist resource is requested with a single HTTP `Range`
//! header (such as direct MP4 playback), this module forwards a bounded byte
//! window upstream using the same strict target checks, DNS pinning, manual
//! redirects and DoH fallback as `net::edge`, returning `206 Partial Content`
//! without buffering the entire media file into memory.

use crate::media::{
    apply_byte_range, get_cached_segment, load_segment, load_segment_raw_with_unwrap,
    proxy_err_status, rewrite_playlist, segment_response, PROXIED_MEDIA_CACHE_CONTROL,
};
use crate::net::{
    base, client_for_dns, err_text, heal_client, mark_public_dns, prefers_public_dns,
};
use crate::network_policy;
use once_cell::sync::Lazy;
use percent_encoding::{utf8_percent_encode, NON_ALPHANUMERIC};
use serde_json::json;
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant};
use tauri::http::{header, HeaderValue, Response, StatusCode};

/* ───────────── Unified rewritten-playlist cache & single-pass HLS rewrite ───────────── */

const PL_CACHE_MAX: usize = 60;
const PL_CACHE_MAX_BYTES: usize = 4 * 1024 * 1024;

struct PlaylistCacheState {
    cache: crate::cache::LruCache<Arc<String>>,
    max_items: Option<usize>,
    max_bytes: Option<usize>,
}

static PL_CACHE: Lazy<Mutex<PlaylistCacheState>> = Lazy::new(|| {
    Mutex::new(PlaylistCacheState {
        cache: crate::cache::LruCache::new(PL_CACHE_MAX, PL_CACHE_MAX_BYTES),
        max_items: Some(PL_CACHE_MAX),
        max_bytes: Some(PL_CACHE_MAX_BYTES),
    })
});
static PL_CACHE_GENERATION: AtomicU64 = AtomicU64::new(0);
static PL_CACHE_NON_EXT_COUNT: AtomicUsize = AtomicUsize::new(0);

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct PlaylistCacheScope {
    pub(crate) req_scope: crate::net::RequestScope,
    pub(crate) generation: u64,
    pub(crate) hls_unwrap: Option<crate::source::manifest::HlsUnwrapSpec>,
}

pub(crate) fn playlist_cache_scope_with(
    hls_unwrap: Option<crate::source::manifest::HlsUnwrapSpec>,
) -> PlaylistCacheScope {
    PlaylistCacheScope {
        req_scope: crate::net::request_scope(),
        generation: PL_CACHE_GENERATION.load(Ordering::Acquire),
        hls_unwrap,
    }
}

pub(crate) fn playlist_cache_scope() -> PlaylistCacheScope {
    playlist_cache_scope_with(crate::source::active_hls_unwrap())
}

pub(crate) fn playlist_cache_key(scope: PlaylistCacheScope, prefix: &str, url: &str) -> String {
    let unwrap_tag = crate::media_unwrap::scope_tag(scope.hls_unwrap);
    let key_id = crate::media_referer::scoped_inline_key_id(url);
    let dec_id = crate::media_referer::scoped_decrypt_plan_id(url);
    format!(
        "{}:{}:{}:{unwrap_tag}:{key_id}:{dec_id}:{prefix}|{url}",
        u8::from(scope.req_scope.strict),
        scope.req_scope.generation,
        scope.generation
    )
}

pub(crate) fn get_cached_playlist(key: &str) -> Option<Arc<String>> {
    PL_CACHE
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .cache
        .get(key)
}

pub(crate) fn is_cached_playlist(prefix: &str, url: &str) -> bool {
    let scope = playlist_cache_scope();
    let key = playlist_cache_key(scope, prefix, url);
    get_cached_playlist(&key).is_some()
}

pub(crate) fn store_cached_playlist(
    scope: PlaylistCacheScope,
    key: String,
    url: &str,
    arc: Arc<String>,
) {
    let mut state = PL_CACHE.lock().unwrap_or_else(|e| e.into_inner());
    if PL_CACHE_GENERATION.load(Ordering::Acquire) == scope.generation
        && crate::net::request_scope() == scope.req_scope
        && crate::source::active_hls_unwrap() == scope.hls_unwrap
    {
        let len = arc.len();
        state.cache.insert(key, arc, len);
        if !looks_like_playlist_url(url) {
            PL_CACHE_NON_EXT_COUNT.fetch_add(1, Ordering::Relaxed);
        }
    }
}

pub(crate) fn clear_playlist_cache() {
    PL_CACHE_GENERATION.fetch_add(1, Ordering::AcqRel);
    PL_CACHE_NON_EXT_COUNT.store(0, Ordering::Relaxed);
    let old = {
        let mut state = PL_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        let mut fresh = crate::cache::LruCache::new(PL_CACHE_MAX, PL_CACHE_MAX_BYTES);
        fresh.set_limits(state.max_items, state.max_bytes);
        std::mem::replace(&mut state.cache, fresh)
    };
    drop(old);
}

pub(crate) fn playlist_cache_stats() -> (usize, usize, usize) {
    PL_CACHE
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .cache
        .stats()
}

pub(crate) fn set_playlist_cache_limits(items: Option<usize>, bytes: Option<usize>) {
    let mut state = PL_CACHE.lock().unwrap_or_else(|e| e.into_inner());
    state.max_items = items;
    state.max_bytes = bytes;
    state.cache.set_limits(items, bytes);
}

fn ends_with_ascii_icase(s: &str, suffix_upper: &[u8]) -> bool {
    let b = s.as_bytes();
    b.len() >= suffix_upper.len() && b[b.len() - suffix_upper.len()..].eq_ignore_ascii_case(suffix_upper)
}

fn absolutize_parsed(base: Option<&url::Url>, target: &str) -> String {
    if target.starts_with("http://") || target.starts_with("https://") {
        return target.to_string();
    }
    if let Some(b) = base {
        if let Ok(j) = b.join(target) {
            return j.into();
        }
    }
    target.to_string()
}

fn is_http_url(s: &str) -> bool {
    s.starts_with("http://") || s.starts_with("https://")
}

/// 属性列表中的引号内可含逗号，不能直接 split(',')。
pub(crate) fn hls_attributes(line: &str) -> Option<(&str, Vec<&str>)> {
    let (tag, rest) = line.split_once(':')?;
    let mut attributes = Vec::new();
    let mut quoted = false;
    let mut start = 0;
    for (i, ch) in rest.char_indices() {
        if ch == '"' {
            quoted = !quoted;
        }
        if ch == ',' && !quoted {
            attributes.push(&rest[start..i]);
            start = i + 1;
        }
    }
    attributes.push(&rest[start..]);
    Some((tag, attributes))
}

/// Rewrite an HLS playlist to local `/seg?u=` URLs in a single pass; when
/// `index_prefetch` is true, simultaneously propagates stream headers and
/// indexes prefetch/byterange metadata without re-scanning or re-parsing URLs.
pub(crate) fn rewrite_playlist_core(
    request_url: &str,
    base_url: &str,
    text: &str,
    prefix: &str,
    index_prefetch: bool,
    preheat: bool,
) -> String {
    rewrite_playlist_core_inner(
        request_url,
        base_url,
        text,
        prefix,
        index_prefetch,
        preheat,
        true,
        None,
        None,
    )
}

pub(crate) fn rewrite_playlist_core_opts(
    request_url: &str,
    base_url: &str,
    text: &str,
    prefix: &str,
    index_prefetch: bool,
    preheat: bool,
    skip_init: bool,
) -> String {
    rewrite_playlist_core_inner(
        request_url,
        base_url,
        text,
        prefix,
        index_prefetch,
        preheat,
        true,
        None,
        Some(skip_init),
    )
}

#[allow(clippy::too_many_arguments)]
fn rewrite_playlist_core_inner(
    request_url: &str,
    base_url: &str,
    text: &str,
    prefix: &str,
    index_prefetch: bool,
    preheat: bool,
    allow_master_child_prefetch: bool,
    expected_active: Option<(u64, u64)>,
    explicit_skip_init: Option<bool>,
) -> String {
    use crate::media_prefetch::{contains_ascii_icase, ParsedPlaylist, MAX_SEGMENTS_PER_PLAYLIST};
    use std::fmt::Write as _;

    let parsed_base = url::Url::parse(base_url).ok();
    let mut propagator = if index_prefetch {
        crate::media_referer::HlsHeaderPropagator::for_playlist(request_url, parsed_base.as_ref())
            .or_else(|| {
                crate::media_referer::HlsHeaderPropagator::for_playlist(
                    base_url,
                    parsed_base.as_ref(),
                )
            })
    } else {
        None
    };
    let scoped_keys = {
        let primary = crate::media_referer::lookup_stream_inline_keys(request_url);
        if !primary.is_empty() || base_url == request_url {
            primary
        } else {
            crate::media_referer::lookup_stream_inline_keys(base_url)
        }
    };
    let has_decrypt_plan = crate::media_referer::scoped_decrypt_plan_id(request_url) != 0
        || (base_url != request_url && crate::media_referer::scoped_decrypt_plan_id(base_url) != 0);
    let mut is_master = false;
    let mut after_stream_inf = false;
    let mut master_children = Vec::new();
    let mut init_urls = Vec::new();
    let mut segments: Vec<Arc<str>> = Vec::new();
    let mut byterange_urls: Vec<Arc<str>> = Vec::new();
    let mut byterange_seen: HashSet<Arc<str>> = HashSet::new();
    let mut got_key = false;
    let mut got_map = false;
    let mut next_is_byterange = false;
    let trimmed_text = text.trim_start_matches('\u{feff}');
    let has_any_key_tag = !scoped_keys.is_empty()
        && trimmed_text
            .lines()
            .any(|l| l.trim_start().starts_with("#EXT-X-KEY:"));
    let mut injected_key = false;

    let mut out = String::with_capacity(text.len().saturating_mul(3).max(512));
    for raw in trimmed_text.lines() {
        let line = raw.trim_end();
        if line.is_empty() {
            out.push('\n');
            continue;
        }
        if line.starts_with('#') {
            // 禁用可派生 URL 的内容引导；DATERANGE 保留时间线/SCTE-35 元数据。
            if line.starts_with("#EXT-X-CONTENT-STEERING:") {
                continue;
            }
            if line.starts_with("#EXT-X-DATERANGE:") {
                if let Some((tag, attributes)) = hls_attributes(line) {
                    out.push_str(tag);
                    out.push(':');
                    let mut first = true;
                    for attribute in attributes {
                        let key = attribute.split('=').next().unwrap_or("").trim();
                        if !contains_ascii_icase(key, b"URI")
                            && !key.eq_ignore_ascii_case("X-ASSET-LIST")
                        {
                            if !first {
                                out.push(',');
                            }
                            first = false;
                            out.push_str(attribute);
                        }
                    }
                    out.push('\n');
                }
                continue;
            }
            if line.starts_with("#EXTINF:") && !is_master && !has_any_key_tag && !injected_key {
                if let Some(sk) = scoped_keys.iter().find(|k| k.match_uri.is_none()) {
                    out.push_str("#EXT-X-KEY:METHOD=AES-128,URI=\"");
                    out.push_str(prefix);
                    out.push_str("/seg?u=");
                    let _ = write!(out, "{}", utf8_percent_encode(&sk.uri, NON_ALPHANUMERIC));
                    out.push('"');
                    if let Some(ref iv) = sk.iv {
                        out.push_str(",IV=");
                        out.push_str(iv);
                    }
                    out.push('\n');
                    injected_key = true;
                }
            }
            if line.starts_with("#EXT-X-STREAM-INF:") || line.starts_with("#EXT-X-MEDIA:") {
                is_master = true;
            }
            if index_prefetch {
                if line.starts_with("#EXT-X-STREAM-INF:") {
                    after_stream_inf = true;
                } else if line.starts_with("#EXT-X-BYTERANGE:") {
                    next_is_byterange = true;
                }
            }
            if line.contains('"') && contains_ascii_icase(line, b"URI") {
                // KEY/MAP/MEDIA/SESSION-KEY/PART/PRELOAD-HINT 等 URI 都必须经过目标检查。
                if let Some((tag, attributes)) = hls_attributes(line) {
                    let is_non_none_key_line = line.starts_with("#EXT-X-KEY:")
                        && !attributes.iter().any(|attr| {
                            attr.split_once('=').is_some_and(|(k, v)| {
                                k.trim().eq_ignore_ascii_case("METHOD")
                                    && v.trim().eq_ignore_ascii_case("NONE")
                            })
                        });
                    let has_iv_attr = is_non_none_key_line
                        && attributes.iter().any(|attr| {
                            attr.split_once('=')
                                .is_some_and(|(k, _)| k.trim().eq_ignore_ascii_case("IV"))
                        });
                    let is_media_tag = index_prefetch && line.starts_with("#EXT-X-MEDIA:");
                    let is_key_tag = index_prefetch
                        && !is_master
                        && !got_key
                        && is_non_none_key_line;
                    let is_any_map_line = line.starts_with("#EXT-X-MAP:");
                    let is_map_tag = index_prefetch && !is_master && !got_map && is_any_map_line;
                    let map_has_byterange =
                        is_map_tag && contains_ascii_icase(line, b"BYTERANGE=");
                    let mut append_scoped_iv: Option<&str> = None;

                    out.push_str(tag);
                    out.push(':');
                    for (i, attribute) in attributes.into_iter().enumerate() {
                        if i > 0 {
                            out.push(',');
                        }
                        if let Some((key, value)) = attribute.split_once('=') {
                            let k = key.trim();
                            if ends_with_ascii_icase(k, b"URI") {
                                if let Some(uri) =
                                    value.trim().strip_prefix('"').and_then(|v| v.strip_suffix('"'))
                                {
                                    let raw_uri = uri.trim();
                                    let mut abs = absolutize_parsed(parsed_base.as_ref(), uri);
                                    let mut replaced_by_scoped_key = false;
                                    if is_non_none_key_line
                                        && k.eq_ignore_ascii_case("URI")
                                        && !scoped_keys.is_empty()
                                    {
                                        let matched = scoped_keys
                                            .iter()
                                            .find(|sk| {
                                                sk.match_uri.as_deref() == Some(raw_uri)
                                                    || sk.match_uri.as_deref() == Some(abs.as_str())
                                            })
                                            .or_else(|| {
                                                scoped_keys.iter().find(|sk| {
                                                    raw_uri
                                                        == crate::media_referer::INLINE_KEY_PLACEHOLDER
                                                        || sk.match_uri.is_none()
                                                })
                                            });
                                        if let Some(sk) = matched {
                                            abs = sk.uri.clone();
                                            replaced_by_scoped_key = true;
                                            if !has_iv_attr {
                                                append_scoped_iv = sk.iv.as_deref();
                                            }
                                        }
                                    }
                                    // Never let untrusted playlists reference arbitrary `hg-inline://` tokens.
                                    if !replaced_by_scoped_key
                                        && crate::media_referer::is_inline_media_url(&abs)
                                    {
                                        abs.clear();
                                    }
                                    if index_prefetch && !raw_uri.is_empty() && is_http_url(&abs) {
                                        if let Some(prop) = propagator.as_mut() {
                                            prop.note_playlist_url(
                                                raw_uri,
                                                &abs,
                                                parsed_base.is_some(),
                                            );
                                        }
                                        if is_media_tag && k.eq_ignore_ascii_case("URI") {
                                            if !master_children.contains(&abs) {
                                                master_children.push(abs.clone());
                                            }
                                            if !scoped_keys.is_empty() {
                                                crate::media_referer::propagate_stream_inline_keys(
                                                    request_url,
                                                    &abs,
                                                );
                                                if base_url != request_url {
                                                    crate::media_referer::propagate_stream_inline_keys(
                                                        base_url,
                                                        &abs,
                                                    );
                                                }
                                            }
                                            if has_decrypt_plan {
                                                crate::media_referer::propagate_stream_decrypt_child(
                                                    request_url,
                                                    &abs,
                                                    crate::media_referer::DecryptUrlRole::ChildPlaylist,
                                                );
                                                if base_url != request_url {
                                                    crate::media_referer::propagate_stream_decrypt_child(
                                                        base_url,
                                                        &abs,
                                                        crate::media_referer::DecryptUrlRole::ChildPlaylist,
                                                    );
                                                }
                                            }
                                        } else if is_key_tag && !got_key && k.eq_ignore_ascii_case("URI") {
                                            if !init_urls.contains(&abs) {
                                                init_urls.push(abs.clone());
                                            }
                                            got_key = true;
                                        } else if is_any_map_line && k.eq_ignore_ascii_case("URI") {
                                            if has_decrypt_plan {
                                                crate::media_referer::propagate_stream_decrypt_child(
                                                    request_url,
                                                    &abs,
                                                    crate::media_referer::DecryptUrlRole::Segment,
                                                );
                                                if base_url != request_url {
                                                    crate::media_referer::propagate_stream_decrypt_child(
                                                        base_url,
                                                        &abs,
                                                        crate::media_referer::DecryptUrlRole::Segment,
                                                    );
                                                }
                                            }
                                            if is_map_tag && !got_map {
                                                if map_has_byterange {
                                                    if !byterange_seen.contains(abs.as_str()) {
                                                        let arc: Arc<str> = Arc::from(abs.as_str());
                                                        byterange_seen.insert(Arc::clone(&arc));
                                                        byterange_urls.push(arc);
                                                    }
                                                } else if !init_urls.contains(&abs) {
                                                    init_urls.push(abs.clone());
                                                }
                                                got_map = true;
                                            }
                                        }
                                    }
                                    out.push_str(k);
                                    out.push_str("=\"");
                                    out.push_str(prefix);
                                    out.push_str("/seg?u=");
                                    let _ = write!(out, "{}", utf8_percent_encode(&abs, NON_ALPHANUMERIC));
                                    out.push('"');
                                    continue;
                                }
                            }
                        }
                        out.push_str(attribute);
                    }
                    if let Some(iv) = append_scoped_iv {
                        out.push_str(",IV=");
                        out.push_str(iv);
                    }
                } else {
                    out.push_str(line);
                }
            } else {
                out.push_str(line);
            }
        } else {
            let mut absolute = absolutize_parsed(parsed_base.as_ref(), line);
            if crate::media_referer::is_inline_media_url(&absolute) {
                absolute.clear();
            }
            if index_prefetch && is_http_url(&absolute) {
                if let Some(prop) = propagator.as_mut() {
                    prop.note_playlist_url(line, &absolute, parsed_base.is_some());
                }
                if is_master || after_stream_inf {
                    after_stream_inf = false;
                    if !master_children.contains(&absolute) {
                        master_children.push(absolute.clone());
                    }
                    if !scoped_keys.is_empty() {
                        crate::media_referer::propagate_stream_inline_keys(request_url, &absolute);
                        if base_url != request_url {
                            crate::media_referer::propagate_stream_inline_keys(base_url, &absolute);
                        }
                    }
                    if has_decrypt_plan {
                        crate::media_referer::propagate_stream_decrypt_child(
                            request_url,
                            &absolute,
                            crate::media_referer::DecryptUrlRole::ChildPlaylist,
                        );
                        if base_url != request_url {
                            crate::media_referer::propagate_stream_decrypt_child(
                                base_url,
                                &absolute,
                                crate::media_referer::DecryptUrlRole::ChildPlaylist,
                            );
                        }
                    }
                } else {
                    if has_decrypt_plan {
                        crate::media_referer::propagate_stream_decrypt_child(
                            request_url,
                            &absolute,
                            crate::media_referer::DecryptUrlRole::Segment,
                        );
                        if base_url != request_url {
                            crate::media_referer::propagate_stream_decrypt_child(
                                base_url,
                                &absolute,
                                crate::media_referer::DecryptUrlRole::Segment,
                            );
                        }
                    }
                    if next_is_byterange {
                        next_is_byterange = false;
                        if !byterange_seen.contains(absolute.as_str()) {
                            let arc: Arc<str> = Arc::from(absolute.as_str());
                            byterange_seen.insert(Arc::clone(&arc));
                            byterange_urls.push(arc);
                        }
                    } else if segments.len() < MAX_SEGMENTS_PER_PLAYLIST {
                        segments.push(Arc::from(absolute.as_str()));
                    }
                }
            } else if next_is_byterange {
                next_is_byterange = false;
            }
            out.push_str(prefix);
            out.push_str("/seg?u=");
            let _ = write!(out, "{}", utf8_percent_encode(&absolute, NON_ALPHANUMERIC));
        }
        out.push('\n');
    }

    if index_prefetch {
        crate::media_prefetch::on_parsed_playlist_with_context(
            request_url,
            base_url,
            allow_master_child_prefetch.then_some(prefix),
            ParsedPlaylist {
                is_master,
                master_children,
                init_urls,
                segments,
                byterange_urls,
            },
            preheat,
            expected_active,
            explicit_skip_init,
        );
    }

    out
}

/// Zero-copy response body wrapper so loopback HTTP servers (`linux_http`,
/// `ios_media_http`) can stream directly from cached `Arc<Vec<u8>>` / `Arc<String>`
/// without cloning 1–4 MiB buffers, while custom URI protocols slice only the
/// requested byte range when converting to `Vec<u8>`.
pub(crate) enum MediaBody {
    Owned(Vec<u8>),
    Static(&'static [u8]),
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
            Self::Static(s) => s,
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
            Self::Static(s) => {
                if s.is_empty() {
                    Vec::new()
                } else {
                    s.to_vec()
                }
            }
            Self::Shared { data, start, end } => {
                if start == 0 && end == data.len() {
                    Arc::try_unwrap(data).unwrap_or_else(|arc| arc.as_ref().clone())
                } else {
                    match Arc::try_unwrap(data) {
                        Ok(mut v) if (end - start).saturating_mul(2) >= v.capacity() => {
                            v.truncate(end);
                            if start > 0 {
                                v.drain(..start);
                            }
                            v
                        }
                        Ok(v) => v[start..end].to_vec(),
                        Err(arc) => arc[start..end].to_vec(),
                    }
                }
            }
            Self::SharedStr(s) => Arc::try_unwrap(s)
                .map(String::into_bytes)
                .unwrap_or_else(|arc| arc.as_bytes().to_vec()),
        }
    }

    /// Convert to `Cow<'static, [u8]>` without copying `MediaBody::Static` slices.
    pub(crate) fn into_cow(self) -> std::borrow::Cow<'static, [u8]> {
        match self {
            Self::Static(s) => std::borrow::Cow::Borrowed(s),
            other => std::borrow::Cow::Owned(other.into_vec()),
        }
    }

    /// Async `Cow` conversion for `hg://` custom-protocol responses: borrows
    /// `Static` zero-copy, moves owned/unique buffers inline, and offloads
    /// `>256 KiB` shared-cache clones onto Tokio's blocking pool so multi-MiB
    /// copies do not stall async network workers.
    pub(crate) async fn into_cow_async(self) -> std::borrow::Cow<'static, [u8]> {
        const OFFLOAD_COPY_THRESHOLD: usize = 256 * 1024;
        match self {
            Self::Static(s) => std::borrow::Cow::Borrowed(s),
            Self::Owned(v) => std::borrow::Cow::Owned(v),
            Self::Shared { data, start, end }
                if end.saturating_sub(start) > OFFLOAD_COPY_THRESHOLD
                    && (Arc::strong_count(&data) > 1 || !(start == 0 && end == data.len())) =>
            {
                let body = Self::Shared { data, start, end };
                tokio::task::spawn_blocking(move || body.into_cow())
                    .await
                    .unwrap_or(std::borrow::Cow::Borrowed(&[]))
            }
            Self::SharedStr(s)
                if s.len() > OFFLOAD_COPY_THRESHOLD && Arc::strong_count(&s) > 1 =>
            {
                let body = Self::SharedStr(s);
                tokio::task::spawn_blocking(move || body.into_cow())
                    .await
                    .unwrap_or(std::borrow::Cow::Borrowed(&[]))
            }
            other => other.into_cow(),
        }
    }
}

pub(crate) fn respond_body(
    status: u16,
    ctype: &str,
    body: MediaBody,
    cache: &str,
) -> Response<MediaBody> {
    let mut builder = Response::builder()
        .status(StatusCode::from_u16(status).unwrap_or(StatusCode::OK))
        .header(header::CONTENT_TYPE, ctype)
        .header(
            header::ACCESS_CONTROL_EXPOSE_HEADERS,
            HeaderValue::from_static(
                "Content-Length, Content-Type, Accept-Ranges, Content-Range, X-HG-Error-Code",
            ),
        )
        .header(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"))
        .header(header::CACHE_CONTROL, cache);
    if status != 204 {
        builder = builder.header(header::CONTENT_LENGTH, HeaderValue::from(body.len()));
    }
    builder
        .body(body)
        .unwrap_or_else(|_| Response::new(MediaBody::Static(b"")))
}

/// 将媒体代理上游错误映射为脱敏结构化错误码，通过 `X-HG-Error-Code` 透传给前端播放器。
pub(crate) fn media_error_code(err: &str) -> &'static str {
    if err.contains("SEC_POLICY_HTTPS_DOWNGRADE") {
        return "SEC_POLICY_HTTPS_DOWNGRADE";
    }
    if err.contains("SEC_POLICY_HTTPS_ONLY") {
        return "SEC_POLICY_HTTPS_ONLY";
    }
    if err.contains("SEC_POLICY_PRIVATE_ADDR") || err.contains("SEC_POLICY_LOCAL_HOST") {
        return "SEC_POLICY_PRIVATE_ADDR";
    }
    if err.contains("SEC_POLICY_ALLOWLIST") {
        return "SEC_POLICY_ALLOWLIST";
    }
    if err.contains("SEC_POLICY_") {
        return "SEC_POLICY";
    }
    if let Some(code) = err
        .strip_prefix("HTTP ")
        .and_then(|s| s.split_whitespace().next())
    {
        match code {
            "401" => return "HTTP_401",
            "403" => return "HTTP_403",
            "404" => return "HTTP_404",
            "410" => return "HTTP_410",
            "429" => return "HTTP_429",
            "451" => return "HTTP_451",
            "500" => return "HTTP_500",
            "502" => return "HTTP_502",
            "503" => return "HTTP_503",
            "504" => return "HTTP_504",
            _ => {}
        }
    }
    if err.contains("MP4 CENC")
        || err.contains("MP4 encryption")
        || err.contains("MP4 senc")
        || err.contains("MP4 saio")
        || err.contains("MP4 saiz")
        || err.contains("MP4 moov")
        || err.contains("CENC MP4")
        || err.contains("stream decrypt")
    {
        return "MEDIA_DECRYPT";
    }
    if err.contains("PNG playlist")
        || err.contains("PNG segment unwrap")
        || err.contains("segment unwrap")
        || err.contains("unwrap worker")
    {
        return "MEDIA_UNWRAP_FAILED";
    }
    if err.contains("not an HLS playlist")
        && (crate::media_prefetch::contains_ascii_icase(err, b"text/html")
            || crate::media_prefetch::contains_ascii_icase(err, b"3c21444f")
            || crate::media_prefetch::contains_ascii_icase(err, b"3c68746d")
            || crate::media_prefetch::contains_ascii_icase(err, b"3c48544d"))
    {
        return "MEDIA_PLAYLIST_HTML";
    }
    if err.contains("not an HLS playlist")
        || err.contains("not valid UTF-8")
        || err.contains("invalid playlist encoding")
    {
        return "MEDIA_PLAYLIST_INVALID";
    }
    if err.contains("NET_REDIRECT_CROSS_ORIGIN") {
        return "NET_REDIRECT_CROSS_ORIGIN";
    }
    if err.contains("NET_REDIRECT_") {
        return "NET_REDIRECT";
    }
    if crate::net::is_proxy_error(err) {
        return "NET_PROXY";
    }
    if err.contains("NET_TIMEOUT")
        || err.contains("超时")
        || crate::media_prefetch::contains_ascii_icase(err, b"timeout")
        || crate::media_prefetch::contains_ascii_icase(err, b"timed out")
    {
        return "NET_TIMEOUT";
    }
    if err.contains("NET_DNS")
        || crate::media_prefetch::contains_ascii_icase(err, b"dns error")
        || crate::media_prefetch::contains_ascii_icase(err, b"failed to lookup")
        || crate::media_prefetch::contains_ascii_icase(err, b"name or service not known")
        || crate::media_prefetch::contains_ascii_icase(err, b"no such host")
    {
        return "NET_DNS";
    }
    if crate::media_prefetch::contains_ascii_icase(err, b"tls")
        || crate::media_prefetch::contains_ascii_icase(err, b"ssl")
        || crate::media_prefetch::contains_ascii_icase(err, b"handshake")
        || crate::media_prefetch::contains_ascii_icase(err, b"certificate")
        || crate::media_prefetch::contains_ascii_icase(err, b"webpki")
        || crate::media_prefetch::contains_ascii_icase(err, b"invalidcontenttype")
    {
        return "NET_TLS";
    }
    "MEDIA_NET"
}

pub(crate) fn respond_error(status: u16, err: String) -> Response<MediaBody> {
    let code = media_error_code(&err);
    let mut response = respond_body(
        status,
        "text/plain",
        MediaBody::Owned(err.into_bytes()),
        "no-store",
    );
    response.headers_mut().insert(
        header::HeaderName::from_static("x-hg-error-code"),
        HeaderValue::from_static(code),
    );
    response
}

fn content_range_header(start: u64, end: u64, total: Option<u64>) -> Option<HeaderValue> {
    use std::io::Write as _;
    let mut buf = [0u8; 72];
    let mut cur = std::io::Cursor::new(&mut buf[..]);
    match total {
        Some(t) => write!(cur, "bytes {start}-{end}/{t}").ok()?,
        None => write!(cur, "bytes {start}-{end}/*").ok()?,
    }
    let n = cur.position() as usize;
    HeaderValue::from_bytes(&buf[..n]).ok()
}

fn unsatisfiable_range_header(total: u64) -> Option<HeaderValue> {
    use std::io::Write as _;
    let mut buf = [0u8; 40];
    let mut cur = std::io::Cursor::new(&mut buf[..]);
    write!(cur, "bytes */{total}").ok()?;
    let n = cur.position() as usize;
    HeaderValue::from_bytes(&buf[..n]).ok()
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
                .insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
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
                .insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
            if let Some(value) = content_range_header(start as u64, end as u64, Some(len as u64)) {
                resp.headers_mut().insert(header::CONTENT_RANGE, value);
            }
            resp
        }
        CachedRange::Unsatisfiable => {
            let mut resp = respond_body(416, ctype, MediaBody::Static(b""), "no-store");
            resp.headers_mut()
                .insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
            if let Some(value) = unsatisfiable_range_header(len as u64) {
                resp.headers_mut().insert(header::CONTENT_RANGE, value);
            }
            resp
        }
    }
}

/// Initial open-ended `bytes=0-` window (512 KiB): holds fast-start MP4 `moov`
/// plus opening frames while cutting wasted bytes and TTFF 4× on EOF-`moov` MP4s.
const INITIAL_OPEN_RANGE_CHUNK_BYTES: usize = 512 * 1024;
/// Maximum byte window requested per upstream `Range` call (2 MiB).
const MAX_RANGE_CHUNK_BYTES: usize = 2 * 1024 * 1024;
/// Extra safety margin above `MAX_RANGE_CHUNK_BYTES` when reading a 206 body.
const MAX_RANGE_RESPONSE_BYTES: usize = MAX_RANGE_CHUNK_BYTES + 64 * 1024;
/// Ceiling when an upstream ignores `Range` and replies with a full `200 OK`.
const MAX_FULL_FALLBACK_BYTES: usize = 64 * 1024 * 1024;
/// Minimum cached slice length required to serve an open-ended `bytes=start-`
/// request from a cached head chunk without reaching EOF (avoids returning tiny
/// `0-1` probe chunks to a subsequent `bytes=0-` playback request).
const MIN_OPEN_ENDED_SLICE_HIT_BYTES: usize = 64 * 1024;
/// Default bounded LRU budget for direct-media head/tail/small range chunks.
const RANGE_CACHE_DEFAULT_ITEMS: usize = 32;
const RANGE_CACHE_DEFAULT_BYTES: usize = 8 * 1024 * 1024;
/// Keep total fetch+retry wall-clock strictly below Android wry's 30s channel timeout.
const WALL_DEADLINE_SECS: u64 = 22;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct RangeCacheScope {
    req_scope: crate::net::RequestScope,
    generation: u64,
    hls_unwrap: Option<crate::source::manifest::HlsUnwrapSpec>,
}

#[derive(Clone)]
struct CachedRangeChunk {
    mime: String,
    start: u64,
    end: u64,
    total: Option<u64>,
    bytes: Arc<Vec<u8>>,
}

struct RangeCacheHit {
    mime: String,
    start: u64,
    end: u64,
    total: Option<u64>,
    bytes: Arc<Vec<u8>>,
    slice_start: usize,
    slice_end: usize,
}

struct RangeLruNode {
    key: Arc<str>,
    value: CachedRangeChunk,
    bytes: usize,
    prev: Option<usize>,
    next: Option<usize>,
}

/// Compact O(1) bounded LRU cache for direct-media range chunks whose mutation
/// methods return evicted entries so large `Arc<Vec<u8>>` buffers are always
/// dropped outside the mutex.
struct RangeLruCache {
    index: HashMap<Arc<str>, usize>,
    nodes: Vec<Option<RangeLruNode>>,
    free: Vec<usize>,
    head: Option<usize>,
    tail: Option<usize>,
    total_bytes: usize,
    max_items: usize,
    max_bytes: usize,
}

impl RangeLruCache {
    fn new(max_items: usize, max_bytes: usize) -> Self {
        Self {
            index: HashMap::new(),
            nodes: Vec::new(),
            free: Vec::new(),
            head: None,
            tail: None,
            total_bytes: 0,
            max_items,
            max_bytes,
        }
    }

    fn detach(&mut self, idx: usize) {
        let (prev, next) = {
            let Some(node) = self.nodes[idx].as_mut() else {
                return;
            };
            (node.prev.take(), node.next.take())
        };
        match prev {
            Some(p) => {
                if let Some(prev_node) = self.nodes[p].as_mut() {
                    prev_node.next = next;
                }
            }
            None => self.head = next,
        }
        match next {
            Some(n) => {
                if let Some(next_node) = self.nodes[n].as_mut() {
                    next_node.prev = prev;
                }
            }
            None => self.tail = prev,
        }
    }

    fn push_front(&mut self, idx: usize) {
        let old_head = self.head;
        if let Some(node) = self.nodes[idx].as_mut() {
            node.prev = None;
            node.next = old_head;
        }
        match old_head {
            Some(h) => {
                if let Some(head_node) = self.nodes[h].as_mut() {
                    head_node.prev = Some(idx);
                }
            }
            None => self.tail = Some(idx),
        }
        self.head = Some(idx);
    }

    fn move_to_front(&mut self, idx: usize) {
        if self.head == Some(idx) {
            return;
        }
        self.detach(idx);
        self.push_front(idx);
    }

    fn pop_lru(&mut self) -> Option<CachedRangeChunk> {
        let idx = self.tail?;
        self.detach(idx);
        let evicted = self.nodes[idx].take().map(|node| {
            self.index.remove(&node.key);
            self.total_bytes = self.total_bytes.saturating_sub(node.bytes);
            node.value
        });
        self.free.push(idx);
        evicted
    }

    fn evict_excess(
        &mut self,
        reserve_slot: bool,
        incoming_bytes: usize,
        evicted: &mut Vec<CachedRangeChunk>,
    ) {
        let slot = usize::from(reserve_slot);
        while !self.index.is_empty()
            && (self.index.len().saturating_add(slot) > self.max_items
                || self.total_bytes.saturating_add(incoming_bytes) > self.max_bytes)
        {
            match self.pop_lru() {
                Some(val) => evicted.push(val),
                None => break,
            }
        }
    }

    fn peek(&self, key: &str) -> Option<&CachedRangeChunk> {
        let &idx = self.index.get(key)?;
        self.nodes[idx].as_ref().map(|n| &n.value)
    }

    fn touch_and_match(
        &mut self,
        key: &str,
        req_range: &UpstreamRange,
    ) -> Option<RangeCacheHit> {
        let idx = *self.index.get(key)?;
        let hit = self
            .nodes[idx]
            .as_ref()
            .and_then(|node| slice_cached_chunk(&node.value, req_range))?;
        self.move_to_front(idx);
        Some(hit)
    }

    fn insert(&mut self, key: String, value: CachedRangeChunk) -> Vec<CachedRangeChunk> {
        let bytes = value.bytes.len();
        let mut evicted = Vec::new();
        if self.max_items == 0 || bytes == 0 || bytes > self.max_bytes {
            return evicted;
        }
        if let Some(old_idx) = self.index.remove(key.as_str()) {
            self.detach(old_idx);
            if let Some(old) = self.nodes[old_idx].take() {
                self.total_bytes = self.total_bytes.saturating_sub(old.bytes);
                evicted.push(old.value);
            }
            self.free.push(old_idx);
        }
        self.evict_excess(true, bytes, &mut evicted);
        let key_arc: Arc<str> = Arc::from(key);
        let node = RangeLruNode {
            key: Arc::clone(&key_arc),
            value,
            bytes,
            prev: None,
            next: None,
        };
        let idx = if let Some(slot) = self.free.pop() {
            self.nodes[slot] = Some(node);
            slot
        } else {
            let slot = self.nodes.len();
            self.nodes.push(Some(node));
            slot
        };
        self.push_front(idx);
        self.index.insert(key_arc, idx);
        self.total_bytes = self.total_bytes.saturating_add(bytes);
        evicted
    }

    fn set_limits(&mut self, max_items: usize, max_bytes: usize) -> Vec<CachedRangeChunk> {
        self.max_items = max_items;
        self.max_bytes = max_bytes;
        let mut evicted = Vec::new();
        self.evict_excess(false, 0, &mut evicted);
        if self.index.is_empty() {
            self.nodes.clear();
            self.free.clear();
        }
        evicted
    }

    fn clear(&mut self) -> Vec<CachedRangeChunk> {
        self.index.clear();
        self.free.clear();
        self.head = None;
        self.tail = None;
        self.total_bytes = 0;
        self.nodes
            .drain(..)
            .flatten()
            .map(|node| node.value)
            .collect()
    }

    fn stats(&self) -> (usize, usize, usize) {
        (self.index.len(), self.total_bytes, self.max_bytes)
    }
}

static RANGE_CACHE: Lazy<Mutex<RangeLruCache>> = Lazy::new(|| {
    Mutex::new(RangeLruCache::new(
        RANGE_CACHE_DEFAULT_ITEMS,
        RANGE_CACHE_DEFAULT_BYTES,
    ))
});
static RANGE_CACHE_GENERATION: AtomicU64 = AtomicU64::new(0);
static RANGE_CACHE_LEN: AtomicUsize = AtomicUsize::new(0);

#[derive(Clone)]
enum RangeFlightOutcome {
    Partial {
        mime: String,
        parsed: ParsedContentRange,
        bytes: Arc<Vec<u8>>,
        slice_start: usize,
        slice_end: usize,
    },
    Unsatisfiable {
        content_range: String,
    },
    FullBody {
        mime: String,
        bytes: Arc<Vec<u8>>,
    },
    FallbackToSegment,
    Error {
        status: u16,
        message: String,
    },
}

type RangeFlightCell = tokio::sync::OnceCell<RangeFlightOutcome>;
static RANGE_LOADING: Lazy<Mutex<HashMap<String, Weak<RangeFlightCell>>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

fn range_cache_scope_with(
    hls_unwrap: Option<crate::source::manifest::HlsUnwrapSpec>,
) -> RangeCacheScope {
    RangeCacheScope {
        req_scope: crate::net::request_scope(),
        generation: RANGE_CACHE_GENERATION.load(Ordering::Acquire),
        hls_unwrap,
    }
}

fn range_cache_scope() -> RangeCacheScope {
    range_cache_scope_with(crate::source::active_hls_unwrap())
}

fn range_key_prefix(scope: RangeCacheScope, url: &str) -> String {
    let unwrap_tag = crate::media_unwrap::scope_tag(scope.hls_unwrap);
    let dec_id = crate::media_referer::scoped_decrypt_plan_id(url);
    format!(
        "{}:{}:{}:{unwrap_tag}:{dec_id}:{url}|",
        u8::from(scope.req_scope.strict),
        scope.req_scope.generation,
        scope.generation
    )
}

pub(crate) fn clear_range_cache() {
    RANGE_CACHE_GENERATION.fetch_add(1, Ordering::AcqRel);
    let evicted = {
        let mut cache = RANGE_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        let evicted = cache.clear();
        RANGE_CACHE_LEN.store(0, Ordering::Release);
        evicted
    };
    let stale_flights = {
        let mut loading = RANGE_LOADING.lock().unwrap_or_else(|e| e.into_inner());
        std::mem::take(&mut *loading)
    };
    drop(evicted);
    drop(stale_flights);
}

pub(crate) fn range_cache_stats() -> (usize, usize, usize) {
    RANGE_CACHE
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .stats()
}

pub(crate) fn set_range_cache_limits(seg_bytes: Option<usize>) {
    let (max_items, max_bytes) = match seg_bytes {
        Some(sb) => {
            let bytes = (sb / 8).clamp(2 * 1024 * 1024, 16 * 1024 * 1024);
            let items = (bytes / (256 * 1024)).clamp(8, 64);
            (items, bytes)
        }
        None => (64, 32 * 1024 * 1024),
    };
    let evicted = {
        let mut cache = RANGE_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        let evicted = cache.set_limits(max_items, max_bytes);
        RANGE_CACHE_LEN.store(cache.index.len(), Ordering::Release);
        evicted
    };
    drop(evicted);
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum ClampedRangeKind {
    Bounded { start: u64, end: u64 },
    OpenEnded { start: u64, end: u64 },
    Suffix { suffix: u64 },
}

#[derive(Clone, Debug, Eq, PartialEq)]
struct UpstreamRange {
    header: String,
    starts_at_zero: bool,
    kind: ClampedRangeKind,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct ParsedContentRange {
    start: u64,
    end: u64,
    total: Option<u64>,
    len: u64,
}

fn slice_cached_chunk(chunk: &CachedRangeChunk, req_range: &UpstreamRange) -> Option<RangeCacheHit> {
    let chunk_len = chunk.bytes.len() as u64;
    if chunk_len == 0
        || chunk
            .end
            .checked_sub(chunk.start)
            .and_then(|d| d.checked_add(1))
            != Some(chunk_len)
    {
        return None;
    }
    match req_range.kind {
        ClampedRangeKind::Bounded { start, end } => {
            if chunk.total.is_some_and(|t| start >= t) {
                return None;
            }
            let target_end = chunk.total.map_or(end, |t| end.min(t.saturating_sub(1)));
            if start < chunk.start || target_end > chunk.end || start > target_end {
                return None;
            }
            let slice_start = usize::try_from(start - chunk.start).ok()?;
            let slice_end = usize::try_from(target_end - chunk.start + 1).ok()?;
            if slice_end > chunk.bytes.len() {
                return None;
            }
            Some(RangeCacheHit {
                mime: chunk.mime.clone(),
                start,
                end: target_end,
                total: chunk.total,
                bytes: Arc::clone(&chunk.bytes),
                slice_start,
                slice_end,
            })
        }
        ClampedRangeKind::OpenEnded { start, end } => {
            if chunk.total.is_some_and(|t| start >= t) {
                return None;
            }
            if start < chunk.start || start > chunk.end {
                return None;
            }
            let target_end = chunk.total.map_or(end, |t| end.min(t.saturating_sub(1)));
            let serve_end = chunk.end.min(target_end);
            if serve_end < start {
                return None;
            }
            let avail = serve_end - start + 1;
            let reaches_eof = chunk.total.is_some_and(|t| serve_end + 1 == t);
            let covers_window = serve_end >= target_end;
            let substantial_head =
                chunk.start == 0 && avail >= MIN_OPEN_ENDED_SLICE_HIT_BYTES as u64;
            if !(reaches_eof || covers_window || substantial_head) {
                return None;
            }
            let slice_start = usize::try_from(start - chunk.start).ok()?;
            let slice_end = usize::try_from(serve_end - chunk.start + 1).ok()?;
            if slice_end > chunk.bytes.len() {
                return None;
            }
            Some(RangeCacheHit {
                mime: chunk.mime.clone(),
                start,
                end: serve_end,
                total: chunk.total,
                bytes: Arc::clone(&chunk.bytes),
                slice_start,
                slice_end,
            })
        }
        ClampedRangeKind::Suffix { suffix } => {
            let total = chunk.total?;
            if total == 0 || chunk.end.checked_add(1) != Some(total) {
                return None;
            }
            let start = total.saturating_sub(suffix);
            let end = total - 1;
            if start < chunk.start || end > chunk.end {
                return None;
            }
            let slice_start = usize::try_from(start - chunk.start).ok()?;
            let slice_end = usize::try_from(end - chunk.start + 1).ok()?;
            if slice_end > chunk.bytes.len() {
                return None;
            }
            Some(RangeCacheHit {
                mime: chunk.mime.clone(),
                start,
                end,
                total: Some(total),
                bytes: Arc::clone(&chunk.bytes),
                slice_start,
                slice_end,
            })
        }
    }
}

fn lookup_cached_range(
    scope: RangeCacheScope,
    url: &str,
    req_range: &UpstreamRange,
) -> Option<RangeCacheHit> {
    if RANGE_CACHE_LEN.load(Ordering::Acquire) == 0 {
        return None;
    }
    let mut key_buf = range_key_prefix(scope, url);
    let prefix_len = key_buf.len();
    let mut cache = RANGE_CACHE.lock().unwrap_or_else(|e| e.into_inner());
    if cache.index.is_empty() {
        return None;
    }
    key_buf.push('H');
    if let Some(hit) = cache.touch_and_match(&key_buf, req_range) {
        return Some(hit);
    }
    key_buf.truncate(prefix_len);
    key_buf.push('T');
    if let Some(hit) = cache.touch_and_match(&key_buf, req_range) {
        return Some(hit);
    }
    key_buf.truncate(prefix_len);
    key_buf.push_str(&req_range.header);
    cache.touch_and_match(&key_buf, req_range)
}

fn store_cached_range(
    scope: RangeCacheScope,
    url: &str,
    req_header: &str,
    mime: &str,
    parsed: ParsedContentRange,
    bytes: Arc<Vec<u8>>,
) {
    let len = bytes.len();
    if len == 0 {
        return;
    }
    let max_item = crate::cache::max_segment_item_bytes();
    let is_head = parsed.start == 0;
    let is_tail = parsed.total.is_some_and(|t| parsed.end.checked_add(1) == Some(t));
    if len > max_item || len > MAX_RANGE_CHUNK_BYTES {
        return;
    }
    if !(len <= INITIAL_OPEN_RANGE_CHUNK_BYTES || is_head || is_tail) {
        return;
    }
    let mut key = range_key_prefix(scope, url);
    if is_head {
        key.push('H');
    } else if is_tail {
        key.push('T');
    } else {
        key.push_str(req_header);
    }
    let chunk = CachedRangeChunk {
        mime: mime.to_owned(),
        start: parsed.start,
        end: parsed.end,
        total: parsed.total,
        bytes,
    };
    let evicted = {
        let mut cache = RANGE_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        if range_cache_scope() != scope {
            return;
        }
        if is_head
            && cache
                .peek(&key)
                .is_some_and(|old| old.total == parsed.total && parsed.end < old.end)
        {
            return;
        }
        if !is_head
            && is_tail
            && cache
                .peek(&key)
                .is_some_and(|old| old.total == parsed.total && parsed.start > old.start)
        {
            return;
        }
        let evicted = cache.insert(key, chunk);
        RANGE_CACHE_LEN.store(cache.index.len(), Ordering::Release);
        evicted
    };
    drop(evicted);
}

enum RangeOutcome {
    Partial {
        ctype: Option<String>,
        parsed: ParsedContentRange,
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

fn url_path_slice(url: &str) -> &str {
    let before_qf = url.split(['?', '#']).next().unwrap_or(url);
    if let Some(after_scheme) = before_qf.find("://").map(|i| &before_qf[i + 3..]) {
        after_scheme.find('/').map(|i| &after_scheme[i..]).unwrap_or("")
    } else {
        before_qf
    }
}

pub(crate) fn looks_like_playlist_url(url: &str) -> bool {
    let path = url_path_slice(url);
    ends_with_ascii_icase(path, b".M3U8") || ends_with_ascii_icase(path, b".M3U")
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
    ctype.is_some_and(|v| crate::media_prefetch::contains_ascii_icase(v, b"mpegurl"))
}

#[cfg(any(
    all(target_os = "linux", not(target_env = "ohos")),
    target_os = "ios",
    test
))]
fn is_direct_video_mime(ctype: Option<&str>) -> bool {
    ctype.is_some_and(|v| {
        let trimmed = v.trim().as_bytes();
        trimmed
            .get(..6)
            .is_some_and(|p| p.eq_ignore_ascii_case(b"video/") || p.eq_ignore_ascii_case(b"audio/"))
    })
}

fn infer_mime(url: &str, ctype: Option<&str>) -> String {
    if let Some(value) = ctype
        .map(str::trim)
        .filter(|s| !s.is_empty() && HeaderValue::from_str(s).is_ok())
    {
        return value.to_string();
    }
    let path = url_path_slice(url);
    if ends_with_ascii_icase(path, b".TS") {
        "video/mp2t".into()
    } else if ends_with_ascii_icase(path, b".M4S")
        || ends_with_ascii_icase(path, b".MP4")
        || ends_with_ascii_icase(path, b".M4V")
    {
        "video/mp4".into()
    } else if ends_with_ascii_icase(path, b".WEBM") {
        "video/webm".into()
    } else if ends_with_ascii_icase(path, b".MOV") {
        "video/quicktime".into()
    } else if ends_with_ascii_icase(path, b".OGV") {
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
            kind: ClampedRangeKind::Suffix { suffix },
        });
    }
    let start = parse_u64_digits(first)?;
    if last.is_empty() {
        let open_window = if start == 0 {
            INITIAL_OPEN_RANGE_CHUNK_BYTES as u64
        } else {
            max_window
        };
        let end = start.saturating_add(open_window - 1);
        return Some(UpstreamRange {
            header: format!("bytes={start}-{end}"),
            starts_at_zero: start == 0,
            kind: ClampedRangeKind::OpenEnded { start, end },
        });
    }
    let requested = parse_u64_digits(last)?;
    if requested < start {
        return None;
    }
    let max_end = start.saturating_add(max_window - 1);
    let end = requested.min(max_end);
    Some(UpstreamRange {
        header: format!("bytes={start}-{end}"),
        starts_at_zero: start == 0,
        kind: ClampedRangeKind::Bounded { start, end },
    })
}

fn parse_content_range(header: &str) -> Option<ParsedContentRange> {
    let trimmed = header.trim();
    if !trimmed.is_ascii() || trimmed.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return None;
    }
    trimmed.get(..6).filter(|p| p.eq_ignore_ascii_case("bytes "))?;
    let body = trimmed[6..].trim();
    let (span, total_str) = body.split_once('/')?;
    let (first_s, last_s) = span.split_once('-')?;
    let start = parse_u64_digits(first_s)?;
    let end = parse_u64_digits(last_s)?;
    if end < start {
        return None;
    }
    let total = if total_str == "*" {
        None
    } else {
        let complete = parse_u64_digits(total_str)?;
        if end >= complete {
            return None;
        }
        Some(complete)
    };
    let len = end.checked_sub(start)?.checked_add(1)?;
    Some(ParsedContentRange {
        start,
        end,
        total,
        len,
    })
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
    headers: &crate::media_referer::ResolvedMediaHeaders,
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
            request = headers.apply(request, &target);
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
    headers: &crate::media_referer::ResolvedMediaHeaders,
    public_dns: bool,
    timeout: Duration,
) -> Result<reqwest::Response, RangeError> {
    send_upstream_attempt(
        reqwest::Method::GET,
        raw,
        Some(range_header),
        headers,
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
    hls_unwrap: Option<crate::source::manifest::HlsUnwrapSpec>,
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
        &resolved,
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
            let without_ref = resolved.without_referer();
            let retry_resp = send_range_attempt(
                url,
                &req_range.header,
                &without_ref,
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
        if is_playlist_mime(ctype.as_deref())
            || crate::media_unwrap::looks_like_wrapped_mime(hls_unwrap, ctype.as_deref())
        {
            return Ok(RangeOutcome::FallbackToSegment);
        }
        let Some(content_range) = resp
            .headers()
            .get(reqwest::header::CONTENT_RANGE)
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
        else {
            return Ok(RangeOutcome::FallbackToSegment);
        };
        let Some(parsed) = parse_content_range(content_range) else {
            return Ok(RangeOutcome::FallbackToSegment);
        };
        if parsed.len > MAX_RANGE_RESPONSE_BYTES as u64 {
            return Err(RangeError::Fatal("upstream range response exceeded safety limit".into()));
        }
        let mut bytes = Vec::with_capacity((parsed.len as usize).min(MAX_RANGE_RESPONSE_BYTES));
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

        if bytes.len() as u64 != parsed.len {
            return Err(RangeError::Retryable("incomplete range response".into()));
        }
        if req_range.starts_at_zero
            && (looks_like_playlist_prefix(&bytes)
                || crate::media_unwrap::looks_like_wrapped_prefix(hls_unwrap, &bytes))
        {
            return Ok(RangeOutcome::FallbackToSegment);
        }
        return Ok(RangeOutcome::Partial {
            ctype,
            parsed,
            bytes,
        });
    }

    if status == 200 {
        if is_playlist_mime(ctype.as_deref())
            || crate::media_unwrap::looks_like_wrapped_mime(hls_unwrap, ctype.as_deref())
        {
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
        if looks_like_playlist_prefix(&bytes)
            || crate::media_unwrap::looks_like_wrapped_prefix(hls_unwrap, &bytes)
        {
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

fn build_partial_body_response(
    mime: &str,
    start: u64,
    end: u64,
    total: Option<u64>,
    body: MediaBody,
) -> Response<MediaBody> {
    let mut resp = respond_body(206, mime, body, PROXIED_MEDIA_CACHE_CONTROL);
    resp.headers_mut()
        .insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    if let Some(value) = content_range_header(start, end, total) {
        resp.headers_mut().insert(header::CONTENT_RANGE, value);
    }
    resp
}

fn build_unsatisfiable_body_response(content_range: &str) -> Response<MediaBody> {
    let mut resp = respond_body(416, "text/plain", MediaBody::Static(b""), "no-store");
    resp.headers_mut()
        .insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    if let Ok(value) = HeaderValue::from_str(content_range) {
        resp.headers_mut().insert(header::CONTENT_RANGE, value);
    }
    resp
}

enum CencIndexResolution {
    Ready(Arc<crate::media_cenc::Mp4CencIndex>),
    SkipTinyHeadProbe,
    FallbackToSegment,
}

#[allow(clippy::too_many_arguments)]
async fn fetch_cenc_bytes_window(
    url: &str,
    start: u64,
    end_exclusive: u64,
    seg_pipe: Option<&Arc<crate::media_decrypt::ByteTransformPipeline>>,
    public_dns: bool,
    hls_unwrap: Option<crate::source::manifest::HlsUnwrapSpec>,
    deadline: Instant,
) -> Result<(Vec<u8>, Option<u64>), RangeError> {
    let want_len = end_exclusive.saturating_sub(start);
    if want_len == 0 || want_len > crate::media_cenc::MAX_CENC_MOOV_BYTES as u64 {
        return Err(RangeError::Fatal(
            "MP4 moov box exceeds safety size limit".into(),
        ));
    }
    let mut out = Vec::with_capacity((want_len as usize).min(2 * 1024 * 1024));
    let mut cur = start;
    let mut total: Option<u64> = None;
    while cur < end_exclusive && out.len() < crate::media_cenc::MAX_CENC_MOOV_BYTES {
        let chunk_end = end_exclusive
            .min(cur.saturating_add(MAX_RANGE_CHUNK_BYTES as u64))
            .saturating_sub(1);
        let req = UpstreamRange {
            header: format!("bytes={cur}-{chunk_end}"),
            starts_at_zero: cur == 0,
            kind: ClampedRangeKind::Bounded {
                start: cur,
                end: chunk_end,
            },
        };
        match fetch_range_once(url, &req, 1, public_dns, hls_unwrap, deadline).await? {
            RangeOutcome::Partial { parsed, bytes, .. } => {
                if parsed.start != cur {
                    return Err(RangeError::Fatal(
                        "MP4 CENC moov range start mismatch".into(),
                    ));
                }
                total = total.or(parsed.total);
                let got = bytes.len();
                if out.len().saturating_add(got) > crate::media_cenc::MAX_CENC_MOOV_BYTES {
                    return Err(RangeError::Fatal(
                        "MP4 moov box exceeds safety size limit".into(),
                    ));
                }
                out.extend_from_slice(&bytes);
                cur = parsed.end.saturating_add(1);
                if got == 0 || total.is_some_and(|t| cur >= t) {
                    break;
                }
            }
            RangeOutcome::FullBody { bytes, .. } => {
                let full_len = bytes.len() as u64;
                total = Some(full_len);
                let s = usize::try_from(start).unwrap_or(bytes.len()).min(bytes.len());
                let e = usize::try_from(end_exclusive)
                    .unwrap_or(bytes.len())
                    .min(bytes.len());
                let mut slice = bytes[s..e].to_vec();
                if let Some(pipe) = seg_pipe {
                    slice = crate::media_decrypt::transform_window_async(
                        Arc::clone(pipe),
                        start,
                        slice,
                    )
                    .await
                    .map_err(RangeError::Fatal)?;
                }
                return Ok((slice, total));
            }
            RangeOutcome::Unsatisfiable { .. } | RangeOutcome::FallbackToSegment => {
                return Err(RangeError::Fatal(
                    "MP4 CENC moov range unavailable".into(),
                ));
            }
        }
    }
    if let Some(pipe) = seg_pipe {
        out = crate::media_decrypt::transform_window_async(Arc::clone(pipe), start, out)
            .await
            .map_err(RangeError::Fatal)?;
    }
    Ok((out, total))
}

#[allow(clippy::too_many_arguments)]
async fn ensure_cenc_index(
    url: &str,
    scope: RangeCacheScope,
    plan_id: u64,
    keyset: Arc<crate::media_cenc::Mp4CencKeySet>,
    seg_pipe: Option<&Arc<crate::media_decrypt::ByteTransformPipeline>>,
    parsed: ParsedContentRange,
    current_bytes: &[u8],
    public_dns: bool,
    hls_unwrap: Option<crate::source::manifest::HlsUnwrapSpec>,
    deadline: Instant,
) -> Result<CencIndexResolution, RangeError> {
    if parsed.start == 0 && parsed.end < 8 {
        return Ok(CencIndexResolution::SkipTinyHeadProbe);
    }
    let cache_key = format!(
        "{}:{}:{}:{}:{url}",
        u8::from(scope.req_scope.strict),
        scope.req_scope.generation,
        scope.generation,
        plan_id
    );
    if let Some(hit) = crate::media_cenc::get_cached_index(&cache_key) {
        return Ok(CencIndexResolution::Ready(hit));
    }

    let mut fetched_head: Option<Vec<u8>> = None;
    let (head_slice, total_size): (&[u8], Option<u64>) =
        if parsed.start == 0 && current_bytes.len() >= 12 {
            (current_bytes, parsed.total)
        } else {
            let head_end = parsed
                .total
                .map_or(INITIAL_OPEN_RANGE_CHUNK_BYTES as u64, |t| {
                    t.min(INITIAL_OPEN_RANGE_CHUNK_BYTES as u64)
                });
            let (buf, head_total) = fetch_cenc_bytes_window(
                url,
                0,
                head_end,
                seg_pipe,
                public_dns,
                hls_unwrap,
                deadline,
            )
            .await?;
            let slot = fetched_head.insert(buf);
            (slot.as_slice(), head_total.or(parsed.total))
        };

    let layout = crate::media_cenc::inspect_top_level_boxes(head_slice, total_size);
    let parsed_moov = match layout {
        crate::media_cenc::TopLevelLayout::MoovComplete {
            moov_start,
            moov_end,
        } => {
            let s = moov_start as usize;
            let e = moov_end as usize;
            crate::media_cenc::parse_moov_in_region_async(
                head_slice[s..e].to_vec(),
                moov_start,
                keyset,
            )
            .await
            .map_err(RangeError::Fatal)?
        }
        crate::media_cenc::TopLevelLayout::NeedMoovRange { start, end } => {
            let target_end = match end {
                Some(e) => e,
                None => start.saturating_add(crate::media_cenc::MAX_CENC_MOOV_BYTES as u64),
            };
            if target_end <= start
                || target_end - start > crate::media_cenc::MAX_CENC_MOOV_BYTES as u64
            {
                return Err(RangeError::Fatal(
                    "MP4 moov box exceeds safety size limit".into(),
                ));
            }
            let region = if parsed.start <= start && parsed.end.saturating_add(1) >= target_end {
                let s = (start - parsed.start) as usize;
                let e = (target_end - parsed.start) as usize;
                current_bytes[s..e].to_vec()
            } else {
                let (buf, _) = fetch_cenc_bytes_window(
                    url,
                    start,
                    target_end,
                    seg_pipe,
                    public_dns,
                    hls_unwrap,
                    deadline,
                )
                .await?;
                buf
            };
            crate::media_cenc::parse_moov_in_region_async(region, start, keyset)
                .await
                .map_err(RangeError::Fatal)?
        }
        crate::media_cenc::TopLevelLayout::Fragmented => {
            return Ok(CencIndexResolution::FallbackToSegment);
        }
        crate::media_cenc::TopLevelLayout::NotMp4 => {
            let idx = Arc::new(crate::media_cenc::Mp4CencIndex::passthrough());
            let definite =
                head_slice.len() >= 64 || total_size.is_some_and(|t| head_slice.len() as u64 >= t);
            if definite
                && range_cache_scope() == scope
                && crate::media_referer::scoped_decrypt_plan_id(url) == plan_id
            {
                crate::media_cenc::store_cached_index(cache_key, Arc::clone(&idx));
            }
            return Ok(CencIndexResolution::Ready(idx));
        }
    };

    match parsed_moov {
        crate::media_cenc::ParsedMoov::Fragmented { .. } => {
            Ok(CencIndexResolution::FallbackToSegment)
        }
        crate::media_cenc::ParsedMoov::Indexed(index) => {
            let arc = Arc::new(index);
            if range_cache_scope() == scope
                && crate::media_referer::scoped_decrypt_plan_id(url) == plan_id
            {
                crate::media_cenc::store_cached_index(cache_key, Arc::clone(&arc));
            }
            Ok(CencIndexResolution::Ready(arc))
        }
    }
}

async fn fetch_range_with_retries(
    url: &str,
    req_range: &UpstreamRange,
    scope: RangeCacheScope,
    hls_unwrap: Option<crate::source::manifest::HlsUnwrapSpec>,
) -> RangeFlightOutcome {
    if let Some(hit) = lookup_cached_range(scope, url, req_range) {
        return RangeFlightOutcome::Partial {
            mime: hit.mime,
            parsed: ParsedContentRange {
                start: hit.start,
                end: hit.end,
                total: hit.total,
                len: (hit.end - hit.start) + 1,
            },
            bytes: hit.bytes,
            slice_start: hit.slice_start,
            slice_end: hit.slice_end,
        };
    }

    let plan = crate::media_referer::lookup_stream_decrypt_with_role(url).and_then(|(p, role)| {
        (role != crate::media_referer::DecryptUrlRole::ChildPlaylist).then_some(p)
    });
    let plan_id = plan.as_deref().map_or(0, |p| p.id);
    let parsed_url = url::Url::parse(url).ok();
    let host = parsed_url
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
            req_range,
            attempt + 1,
            using_public_dns,
            hls_unwrap,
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
                        parsed,
                        mut bytes,
                    } => {
                        let mut mime = infer_mime(url, ctype.as_deref());
                        if let Some(ref plan) = plan {
                            if let Some(ref pipe) = plan.segment_bytes {
                                bytes = match crate::media_decrypt::transform_window_async(
                                    Arc::clone(pipe),
                                    parsed.start,
                                    bytes,
                                )
                                .await
                                {
                                    Ok(dec) => dec,
                                    Err(message) => {
                                        return RangeFlightOutcome::Error {
                                            status: 502,
                                            message,
                                        };
                                    }
                                };
                                if parsed.start == 0 {
                                    if looks_like_playlist_prefix(&bytes) {
                                        return RangeFlightOutcome::FallbackToSegment;
                                    }
                                    if mime == "application/octet-stream" {
                                        let sniffed =
                                            crate::media_unwrap::sniff_unwrapped_mime(&bytes);
                                        if sniffed != "application/octet-stream" {
                                            mime = sniffed.to_string();
                                        }
                                    }
                                }
                            }
                            if let Some(ref keyset) = plan.mp4_cenc {
                                match ensure_cenc_index(
                                    url,
                                    scope,
                                    plan.id,
                                    Arc::clone(keyset),
                                    plan.segment_bytes.as_ref(),
                                    parsed,
                                    &bytes,
                                    using_public_dns,
                                    hls_unwrap,
                                    deadline,
                                )
                                .await
                                {
                                    Ok(CencIndexResolution::Ready(index)) => {
                                        let decrypted = !index.is_passthrough();
                                        let need_cbc_expand = if index.has_cbc() {
                                            let (a_start, raw_end) =
                                                index.expand_cbc_window(parsed.start, parsed.end);
                                            let a_end = parsed
                                                .total
                                                .map_or(raw_end, |t| raw_end.min(t.saturating_sub(1)));
                                            (a_start < parsed.start || a_end > parsed.end)
                                                .then_some((a_start, a_end))
                                        } else {
                                            None
                                        };
                                        if let Some((a_start, a_end)) = need_cbc_expand {
                                            let aligned_len = a_end
                                                .saturating_sub(a_start)
                                                .saturating_add(1);
                                            if aligned_len > MAX_RANGE_CHUNK_BYTES as u64 {
                                                return RangeFlightOutcome::FallbackToSegment;
                                            }
                                            let (aligned_raw, _) = match fetch_cenc_bytes_window(
                                                url,
                                                a_start,
                                                a_end.saturating_add(1),
                                                plan.segment_bytes.as_ref(),
                                                using_public_dns,
                                                hls_unwrap,
                                                deadline,
                                            )
                                            .await
                                            {
                                                Ok(v) => v,
                                                Err(err) => {
                                                    let message = err.text().to_string();
                                                    return RangeFlightOutcome::Error {
                                                        status: proxy_err_status(&message),
                                                        message,
                                                    };
                                                }
                                            };
                                            if aligned_raw.len() as u64 != aligned_len {
                                                return RangeFlightOutcome::FallbackToSegment;
                                            }
                                            let aligned_dec =
                                                match crate::media_cenc::decrypt_window_async(
                                                    index,
                                                    a_start,
                                                    aligned_raw,
                                                )
                                                .await
                                                {
                                                    Ok(dec) => dec,
                                                    Err(message) => {
                                                        return RangeFlightOutcome::Error {
                                                            status: 502,
                                                            message,
                                                        };
                                                    }
                                                };
                                            let cut_s = (parsed.start - a_start) as usize;
                                            let cut_e =
                                                cut_s + (parsed.end - parsed.start + 1) as usize;
                                            if cut_e > aligned_dec.len() {
                                                return RangeFlightOutcome::FallbackToSegment;
                                            }
                                            bytes = aligned_dec[cut_s..cut_e].to_vec();
                                        } else {
                                            match crate::media_cenc::decrypt_window_async(
                                                index,
                                                parsed.start,
                                                bytes,
                                            )
                                            .await
                                            {
                                                Ok(dec) => bytes = dec,
                                                Err(message) => {
                                                    return RangeFlightOutcome::Error {
                                                        status: 502,
                                                        message,
                                                    };
                                                }
                                            }
                                        }
                                        if decrypted && mime == "application/octet-stream" {
                                            mime = "video/mp4".into();
                                        }
                                    }
                                    Ok(CencIndexResolution::SkipTinyHeadProbe) => {}
                                    Ok(CencIndexResolution::FallbackToSegment) => {
                                        return RangeFlightOutcome::FallbackToSegment;
                                    }
                                    Err(err) => {
                                        let message = err.text().to_string();
                                        return RangeFlightOutcome::Error {
                                            status: proxy_err_status(&message),
                                            message,
                                        };
                                    }
                                }
                            }
                        }
                        let len = bytes.len();
                        let arc = Arc::new(bytes);
                        if plan_id == crate::media_referer::scoped_decrypt_plan_id(url) {
                            store_cached_range(
                                scope,
                                url,
                                &req_range.header,
                                &mime,
                                parsed,
                                Arc::clone(&arc),
                            );
                        }
                        RangeFlightOutcome::Partial {
                            mime,
                            parsed,
                            bytes: arc,
                            slice_start: 0,
                            slice_end: len,
                        }
                    }
                    RangeOutcome::Unsatisfiable { content_range } => {
                        RangeFlightOutcome::Unsatisfiable { content_range }
                    }
                    RangeOutcome::FullBody { ctype, mut bytes } => {
                        let mut mime = infer_mime(url, ctype.as_deref());
                        if let Some(ref plan) = plan {
                            if plan.has_segment_transform() {
                                match crate::media_decrypt::decrypt_segment_buffer_async(
                                    mime,
                                    bytes,
                                    Arc::clone(plan),
                                )
                                .await
                                {
                                    Ok((dec, new_mime)) => {
                                        bytes = dec;
                                        mime = new_mime;
                                    }
                                    Err(message) => {
                                        return RangeFlightOutcome::Error {
                                            status: 502,
                                            message,
                                        };
                                    }
                                }
                            }
                        }
                        let len = bytes.len() as u64;
                        let arc = Arc::new(bytes);
                        if len > 0 && plan_id == crate::media_referer::scoped_decrypt_plan_id(url) {
                            store_cached_range(
                                scope,
                                url,
                                &req_range.header,
                                &mime,
                                ParsedContentRange {
                                    start: 0,
                                    end: len - 1,
                                    total: Some(len),
                                    len,
                                },
                                Arc::clone(&arc),
                            );
                        }
                        RangeFlightOutcome::FullBody { mime, bytes: arc }
                    }
                    RangeOutcome::FallbackToSegment => RangeFlightOutcome::FallbackToSegment,
                };
            }
            Err(err) => {
                let text = err.text().to_string();
                if using_public_dns {
                    mark_public_dns(&host, false);
                } else if parsed_url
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
                if crate::net::is_proxy_error(&last_err) {
                    heal_client(&last_err);
                } else {
                    crate::net_pool::heal_host_for_error(&last_err, &host);
                }
                if attempt + 1 < 3 {
                    tokio::time::sleep(Duration::from_millis(350 * (attempt as u64 + 1))).await;
                }
            }
        }
    }

    RangeFlightOutcome::Error {
        status: proxy_err_status(&last_err),
        message: last_err,
    }
}

async fn coalesce_range<F, Fut>(key: String, fetch: F) -> RangeFlightOutcome
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = RangeFlightOutcome>,
{
    let load = {
        let mut requests = RANGE_LOADING.lock().unwrap_or_else(|e| e.into_inner());
        requests.retain(|_, req| req.strong_count() > 0);
        if let Some(existing) = requests.get(&key).and_then(Weak::upgrade) {
            existing
        } else {
            let cell = Arc::new(RangeFlightCell::new());
            requests.insert(key.clone(), Arc::downgrade(&cell));
            cell
        }
    };
    let result = load.get_or_init(fetch).await.clone();
    {
        let mut requests = RANGE_LOADING.lock().unwrap_or_else(|e| e.into_inner());
        let should_remove =
            matches!(result, RangeFlightOutcome::Error { .. }) || Arc::strong_count(&load) == 1;
        if should_remove
            && requests
                .get(&key)
                .and_then(Weak::upgrade)
                .is_some_and(|req| Arc::ptr_eq(&req, &load))
        {
            requests.remove(&key);
        }
    }
    drop(load);
    result
}

async fn try_range(
    url: &str,
    range: Option<&str>,
    origin: &str,
    hls_unwrap: Option<crate::source::manifest::HlsUnwrapSpec>,
) -> Option<Response<MediaBody>> {
    let raw_range = range?;
    if looks_like_playlist_url(url)
        || crate::media_prefetch::is_tracked_segment(url)
        || crate::media_unwrap::should_bypass_range(hls_unwrap, url)
        || crate::media_referer::lookup_stream_decrypt_with_role(url).is_some_and(|(plan, role)| {
            role == crate::media_referer::DecryptUrlRole::ChildPlaylist || !plan.is_range_compatible()
        })
    {
        return None;
    }
    let req_range = parse_and_clamp_range(raw_range)?;
    crate::media_prefetch::on_segment_access(url);

    let scope = range_cache_scope_with(hls_unwrap);
    if let Some(hit) = lookup_cached_range(scope, url, &req_range) {
        return Some(build_partial_body_response(
            &hit.mime,
            hit.start,
            hit.end,
            hit.total,
            MediaBody::shared_slice(hit.bytes, hit.slice_start, hit.slice_end),
        ));
    }

    let mut flight_key = range_key_prefix(scope, url);
    flight_key.push_str(&req_range.header);
    match coalesce_range(flight_key, || {
        fetch_range_with_retries(url, &req_range, scope, hls_unwrap)
    })
    .await
    {
        RangeFlightOutcome::Partial {
            mime,
            parsed,
            bytes,
            slice_start,
            slice_end,
        } => Some(build_partial_body_response(
            &mime,
            parsed.start,
            parsed.end,
            parsed.total,
            MediaBody::shared_slice(bytes, slice_start, slice_end),
        )),
        RangeFlightOutcome::Unsatisfiable { content_range } => {
            Some(build_unsatisfiable_body_response(&content_range))
        }
        RangeFlightOutcome::FullBody { mime, bytes } => match Arc::try_unwrap(bytes) {
            Ok(owned) => Some(
                apply_byte_range(segment_response(url, Some(&mime), owned, origin), range)
                    .map(MediaBody::Owned),
            ),
            Err(shared) => Some(serve_cached_body(
                &mime,
                shared,
                range,
                PROXIED_MEDIA_CACHE_CONTROL,
            )),
        },
        RangeFlightOutcome::FallbackToSegment => None,
        RangeFlightOutcome::Error { status, message } => Some(respond_error(status, message)),
    }
}

/// Prefetch, rewrite, and index the sole child playlist of a single-variant master
/// playlist via `load_segment_raw` so an incoming `/seg?u=<child>` coalesces in
/// `SEG_LOADING` with zero duplicate upstream fetch and immediately warms key/init/seg0..1.
pub(crate) async fn prefetch_variant_playlist(
    url: &str,
    prefix: &str,
    clear_epoch: u64,
    group_id: u64,
    skip_init: bool,
) {
    let pl_scope = playlist_cache_scope();
    let pl_key = playlist_cache_key(pl_scope, prefix, url);
    if get_cached_playlist(&pl_key).is_some() {
        return;
    }
    let Ok((ctype, bytes)) = load_segment_raw_with_unwrap(url, pl_scope.hls_unwrap).await else {
        return;
    };
    if playlist_cache_scope() != pl_scope
        || !crate::media_prefetch::is_group_active(clear_epoch, group_id)
    {
        return;
    }
    let is_playlist = is_playlist_mime(ctype.as_deref())
        || bytes.starts_with(b"#EXTM3U")
        || bytes.starts_with(b"\xef\xbb\xbf#EXTM3U");
    if !is_playlist {
        return;
    }
    let Ok(text) = std::str::from_utf8(&bytes) else {
        return;
    };
    let rewritten = rewrite_playlist_core_inner(
        url,
        url,
        text,
        prefix,
        true,
        false,
        false,
        Some((clear_epoch, group_id)),
        Some(skip_init),
    );
    store_cached_playlist(pl_scope, pl_key, url, Arc::new(rewritten));
}

/// Unified `/seg` dispatcher: serves bounded upstream byte ranges for uncached
/// direct media, or falls back to the cached HLS segment/sub-playlist pipeline.
/// Rewritten nested variant playlists are cached in `PL_CACHE` as zero-copy `SharedStr`.
/// When `preheat` is true, warms the Rust cache without cancelling active playback
/// lookahead, returning `204 No Content` for binary segments to avoid copying 1–4 MiB
/// over IPC, while still returning rewritten `200 OK` text for nested variant playlists.
pub(crate) async fn serve_segment(
    url: &str,
    range: Option<&str>,
    origin: &str,
    preheat: bool,
) -> Response<MediaBody> {
    if crate::media_referer::is_inline_media_url(url) {
        return match crate::media_referer::resolve_inline_key(url) {
            Some(_) if preheat => {
                respond_body(204, "application/octet-stream", MediaBody::Static(b""), "no-store")
            }
            Some(bytes) => serve_cached_body("application/octet-stream", bytes, range, "no-store"),
            None => respond_body(404, "text/plain", MediaBody::Static(b"not found"), "no-store"),
        };
    }
    let hls_unwrap = crate::source::active_hls_unwrap();
    let pl_scope = playlist_cache_scope_with(hls_unwrap);
    let may_be_cached_pl =
        looks_like_playlist_url(url) || PL_CACHE_NON_EXT_COUNT.load(Ordering::Relaxed) > 0;
    let pl_key = may_be_cached_pl.then(|| playlist_cache_key(pl_scope, origin, url));
    if let Some(ref key) = pl_key {
        if let Some(hit) = get_cached_playlist(key) {
            if !preheat {
                crate::media_prefetch::activate_playlist(url);
            }
            return respond_body(
                200,
                "application/vnd.apple.mpegurl",
                MediaBody::SharedStr(hit),
                PROXIED_MEDIA_CACHE_CONTROL,
            );
        }
    }
    let loaded = if let Some((ctype, bytes)) = get_cached_segment(url, hls_unwrap) {
        if !preheat {
            crate::media_prefetch::on_segment_access(url);
        }
        Ok((Some(ctype), bytes))
    } else {
        if !preheat {
            if let Some(resp) = try_range(url, range, origin, hls_unwrap).await {
                return resp;
            }
        }
        if preheat {
            load_segment_raw_with_unwrap(url, hls_unwrap).await
        } else {
            load_segment(url, hls_unwrap).await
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
                        let still_current = playlist_cache_scope() == pl_scope;
                        let pl_key = pl_key.unwrap_or_else(|| playlist_cache_key(pl_scope, origin, url));
                        let rewritten = if !still_current {
                            rewrite_playlist_core(url, url, text, origin, false, preheat)
                        } else if preheat {
                            rewrite_playlist_core(url, url, text, origin, true, true)
                        } else {
                            rewrite_playlist(url, text, origin)
                        };
                        let arc = Arc::new(rewritten);
                        store_cached_playlist(pl_scope, pl_key, url, arc.clone());
                        respond_body(
                            200,
                            "application/vnd.apple.mpegurl",
                            MediaBody::SharedStr(arc),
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
                        respond_error(502, msg)
                    }
                };
            }
            if preheat {
                return respond_body(
                    204,
                    "application/octet-stream",
                    MediaBody::Static(b""),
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
        Err(e) => respond_error(proxy_err_status(&e), e),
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
    Stream(Box<StreamedSegment>),
    FallbackToBuffered,
}

#[cfg(any(
    all(target_os = "linux", not(target_env = "ohos")),
    target_os = "ios",
    test
))]
struct StreamRange {
    header: String,
    starts_at_zero: bool,
}

#[cfg(any(
    all(target_os = "linux", not(target_env = "ohos")),
    target_os = "ios",
    test
))]
fn parse_stream_range(raw: &str) -> Option<StreamRange> {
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
        return Some(StreamRange {
            header: format!("bytes=-{suffix}"),
            starts_at_zero: false,
        });
    }
    let start = parse_u64_digits(first)?;
    if last.is_empty() {
        return Some(StreamRange {
            header: format!("bytes={start}-"),
            starts_at_zero: start == 0,
        });
    }
    let end = parse_u64_digits(last)?;
    if end < start {
        return None;
    }
    Some(StreamRange {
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
            Some(chunk) => return Ok(Vec::from(chunk)),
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
    req_range: Option<&StreamRange>,
    head: bool,
    attempt: u32,
    public_dns: bool,
    hls_unwrap: Option<crate::source::manifest::HlsUnwrapSpec>,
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
        &resolved,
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
            let without_ref = resolved.without_referer();
            let retry_resp = send_upstream_attempt(
                method,
                url,
                range_header,
                &without_ref,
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
                || (hls_unwrap.is_some() && !is_direct_video_mime(ctype.as_deref()))
            {
                return Ok(StreamOpenOutcome::FallbackToBuffered);
            }
            return Ok(StreamOpenOutcome::Stream(Box::new(StreamedSegment {
                status: StatusCode::OK,
                mime: infer_mime(url, ctype.as_deref()),
                content_length: header_content_length(&resp),
                content_range: None,
                accept_ranges: upstream_accepts_ranges(&resp),
                first_chunk: Vec::new(),
                upstream: None,
                resource: None,
                started: None,
            })));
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
        return Ok(StreamOpenOutcome::Stream(Box::new(StreamedSegment {
            status: StatusCode::RANGE_NOT_SATISFIABLE,
            mime: "text/plain".into(),
            content_length: Some(0),
            content_range: Some(cr),
            accept_ranges: true,
            first_chunk: Vec::new(),
            upstream: None,
            resource: None,
            started: None,
        })));
    }

    if status == 206 {
        if is_playlist_mime(ctype.as_deref())
            || crate::media_unwrap::looks_like_wrapped_mime(hls_unwrap, ctype.as_deref())
        {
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
        let Some(parsed) = parse_content_range(&content_range) else {
            return Ok(StreamOpenOutcome::FallbackToBuffered);
        };
        let expected_len = parsed.len;
        let first_chunk = read_first_chunk(&mut resp, deadline).await?;
        if req_range.is_some_and(|r| r.starts_at_zero)
            && (looks_like_playlist_prefix(&first_chunk)
                || crate::media_unwrap::looks_like_wrapped_prefix(hls_unwrap, &first_chunk))
        {
            return Ok(StreamOpenOutcome::FallbackToBuffered);
        }
        if first_chunk.len() as u64 > expected_len {
            return Err(RangeError::Retryable("upstream range response exceeded content-range".into()));
        }
        crate::media_stats::record_rx(first_chunk.len() as u64);
        return Ok(StreamOpenOutcome::Stream(Box::new(StreamedSegment {
            status: StatusCode::PARTIAL_CONTENT,
            mime: infer_mime(url, ctype.as_deref()),
            content_length: Some(expected_len),
            content_range: Some(content_range),
            accept_ranges: true,
            first_chunk,
            upstream: Some(resp),
            resource: None,
            started: None,
        })));
    }

    if status == 200 {
        if is_playlist_mime(ctype.as_deref())
            || req_range.is_some()
            || crate::media_unwrap::looks_like_wrapped_mime(hls_unwrap, ctype.as_deref())
        {
            return Ok(StreamOpenOutcome::FallbackToBuffered);
        }
        let content_length = header_content_length(&resp).or_else(|| resp.content_length());
        let accept_ranges = upstream_accepts_ranges(&resp);
        let first_chunk = read_first_chunk(&mut resp, deadline).await?;
        if looks_like_playlist_prefix(&first_chunk)
            || crate::media_unwrap::looks_like_wrapped_prefix(hls_unwrap, &first_chunk)
        {
            return Ok(StreamOpenOutcome::FallbackToBuffered);
        }
        crate::media_stats::record_rx(first_chunk.len() as u64);
        return Ok(StreamOpenOutcome::Stream(Box::new(StreamedSegment {
            status: StatusCode::OK,
            mime: infer_mime(url, ctype.as_deref()),
            content_length,
            content_range: None,
            accept_ranges,
            first_chunk,
            upstream: Some(resp),
            resource: None,
            started: None,
        })));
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
    let (mut raw_u, mut preheat) = (None, false);
    for kv in query.split('&') {
        if raw_u.is_none() {
            if let Some(u) = kv.strip_prefix("u=") {
                raw_u = Some(u);
                continue;
            }
        }
        if kv == "preheat=1" {
            preheat = true;
        }
    }
    let target = raw_u
        .map(|raw| percent_encoding::percent_decode_str(raw).decode_utf8_lossy().into_owned())
        .unwrap_or_default();
    if target.is_empty() || preheat || crate::media_referer::is_inline_media_url(&target) {
        return StreamDecision::FallbackToBuffered;
    }
    let hls_unwrap = crate::source::active_hls_unwrap();
    let unwrap_active = hls_unwrap.is_some();
    if let Some((ctype, bytes)) = get_cached_segment(&target, hls_unwrap) {
        let is_playlist = is_playlist_mime(Some(&ctype))
            || bytes.starts_with(b"#EXTM3U")
            || bytes.starts_with(b"\xef\xbb\xbf#EXTM3U");
        if is_playlist {
            return StreamDecision::FallbackToBuffered;
        }
        crate::media_prefetch::on_segment_access(&target);
        let resp = serve_cached_body(&ctype, bytes, range, PROXIED_MEDIA_CACHE_CONTROL);
        if crate::playback_log::enabled() {
            let res_id = crate::playback_log::resource_id(&target);
            crate::playback_log::record(
                "proxy.begin",
                json!({"route": "segment_or_key", "resource": res_id}),
            );
            crate::playback_log::record(
                "proxy.end",
                json!({
                    "route": "segment_or_key",
                    "resource": res_id,
                    "status": resp.status().as_u16(),
                    "bytes": resp.body().len(),
                    "content_type": resp.headers().get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()),
                    "content_range": resp.headers().get(header::CONTENT_RANGE).and_then(|v| v.to_str().ok()),
                    "elapsed_ms": 0u64,
                }),
            );
        }
        return StreamDecision::Buffered(resp);
    }
    if looks_like_playlist_url(&target)
        || crate::media_prefetch::is_tracked_segment(&target)
        || unwrap_active
        || crate::media_referer::should_bypass_stream_for_decrypt(&target, head)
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
            hls_unwrap,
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
                return StreamDecision::Stream(*seg);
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
                if crate::net::is_proxy_error(&last_err) {
                    heal_client(&last_err);
                } else {
                    crate::net_pool::heal_host_for_error(&last_err, &host);
                }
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
    StreamDecision::Buffered(respond_error(status, last_err))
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

/// Write HTTP headers and an initial body slice in a single scatter-gather
/// `writev` syscall without copying either buffer, avoiding split TCP segments
/// on `TCP_NODELAY` loopback sockets.
#[cfg(any(
    all(target_os = "linux", not(target_env = "ohos")),
    target_os = "ios",
    test
))]
pub(crate) async fn write_all_vectored(
    stream: &mut tokio::net::TcpStream,
    mut head: &[u8],
    mut body: &[u8],
) -> std::io::Result<()> {
    use std::io::IoSlice;
    use tokio::io::AsyncWriteExt as _;

    while !head.is_empty() {
        if body.is_empty() {
            return stream.write_all(head).await;
        }
        let slices = [IoSlice::new(head), IoSlice::new(body)];
        let n = stream.write_vectored(&slices).await?;
        if n == 0 {
            return Err(std::io::Error::new(
                std::io::ErrorKind::WriteZero,
                "failed to write whole buffer",
            ));
        }
        if n >= head.len() {
            body = &body[n - head.len()..];
            head = &[];
        } else {
            head = &head[n..];
        }
    }
    if !body.is_empty() {
        stream.write_all(body).await?;
    }
    Ok(())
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

    let no_body = head
        || segment.status == StatusCode::NO_CONTENT
        || segment.status == StatusCode::RANGE_NOT_SATISFIABLE;
    let expected = segment.content_length;
    let mut truncated = false;
    let mut errored = false;

    if no_body {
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
        record_stream_end(&segment, 0);
        if keep_alive {
            stream.flush().await?;
            return Ok(true);
        }
        let _ = stream.shutdown().await;
        return Ok(false);
    }

    let first_slice = if !segment.first_chunk.is_empty() {
        let mut slice = segment.first_chunk.as_slice();
        if let Some(limit) = expected.filter(|&limit| slice.len() as u64 > limit) {
            slice = &slice[..limit as usize];
            truncated = true;
        }
        slice
    } else {
        &[]
    };

    let mut written: u64 = match tokio::time::timeout(
        STREAM_WRITE_TIMEOUT,
        write_all_vectored(stream, head_bytes, first_slice),
    )
    .await
    {
        Ok(Ok(())) => first_slice.len() as u64,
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
    };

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
