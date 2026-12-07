//! Cross-origin media `Referer` fallback, short-lived per-host memory, and
//! whitelisted per-stream playback headers (`Referer` / `User-Agent` only).
//!
//! Some upstream media CDNs require the active site's `Referer` for hotlink
//! protection, while third-party CDNs hosted outside the active site origin
//! reject foreign `Referer` headers with HTTP 403 (browsers normally suppress
//! `Referer` via `no-referrer`). Keep sending `Referer: <base>/` by default,
//! and when a cross-origin media request receives HTTP 403 with `Referer`,
//! retry once without `Referer` and remember `(base_origin, media_host)` for
//! the current transport scope.
//!
//! When a source plugin returns optional `PlayInfo.headers`, only validated
//! `Referer` (strict HTTPS URL, no control chars/userinfo/local hosts) and
//! `User-Agent` (single-line printable ASCII <= 256 bytes) are stored in a
//! short-lived bounded cache cleared on line/proxy/source change.

use once_cell::sync::Lazy;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};

const NO_REFERER_TTL: Duration = Duration::from_secs(600);
const MAX_NO_REFERER_ENTRIES: usize = 64;
const STREAM_HEADERS_TTL: Duration = Duration::from_secs(600);
const MAX_STREAM_HEADER_ENTRIES: usize = 64;
const MAX_REFERER_BYTES: usize = 2048;
const MAX_USER_AGENT_BYTES: usize = 256;
const MAX_PROPAGATED_HLS_HOSTS: usize = 16;

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct StreamHeaders {
    pub referer: Option<String>,
    pub user_agent: Option<String>,
}

impl StreamHeaders {
    pub(crate) fn is_empty(&self) -> bool {
        self.referer.is_none() && self.user_agent.is_none()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ResolvedMediaHeaders {
    pub referer: Option<String>,
    pub user_agent: Option<String>,
    pub custom_referer: bool,
}

static NO_REFERER_HOSTS: Lazy<Mutex<HashMap<String, Instant>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));
static STREAM_HEADERS_BY_URL: Lazy<Mutex<HashMap<String, (StreamHeaders, Instant)>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));
static STREAM_HEADERS_BY_HOST: Lazy<Mutex<HashMap<String, (StreamHeaders, Instant)>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

fn lock_hosts() -> MutexGuard<'static, HashMap<String, Instant>> {
    NO_REFERER_HOSTS
        .lock()
        .unwrap_or_else(|err| err.into_inner())
}

fn lock_stream_urls() -> MutexGuard<'static, HashMap<String, (StreamHeaders, Instant)>> {
    STREAM_HEADERS_BY_URL
        .lock()
        .unwrap_or_else(|err| err.into_inner())
}

fn lock_stream_hosts() -> MutexGuard<'static, HashMap<String, (StreamHeaders, Instant)>> {
    STREAM_HEADERS_BY_HOST
        .lock()
        .unwrap_or_else(|err| err.into_inner())
}

fn cache_key(base_origin: &str, host: &str) -> String {
    format!(
        "{}\0{}",
        base_origin.trim_end_matches('/').to_ascii_lowercase(),
        host.to_ascii_lowercase()
    )
}

fn url_cache_key(url: &str) -> String {
    url.trim().split('#').next().unwrap_or("").to_string()
}

fn host_cache_key(target: &url::Url) -> Option<String> {
    let host = target.host_str()?.trim_end_matches('.').to_ascii_lowercase();
    if host.is_empty() {
        return None;
    }
    Some(match target.port() {
        Some(port) => format!("{host}:{port}"),
        None => host,
    })
}

fn insert_bounded_headers(
    map: &mut HashMap<String, (StreamHeaders, Instant)>,
    key: String,
    headers: StreamHeaders,
    now: Instant,
) {
    map.retain(|_, (_, expires)| now < *expires);
    if !map.contains_key(&key) && map.len() >= MAX_STREAM_HEADER_ENTRIES {
        let oldest = map
            .iter()
            .min_by_key(|(_, (_, expires))| *expires)
            .map(|(k, _)| k.clone());
        if let Some(oldest) = oldest {
            map.remove(&oldest);
        }
    }
    map.insert(key, (headers, now + STREAM_HEADERS_TTL));
}

fn validate_stream_referer(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > MAX_REFERER_BYTES
        || trimmed.chars().any(char::is_control)
    {
        return None;
    }
    let parsed = crate::network_policy::parse_target_with_mode(trimmed, true).ok()?;
    if parsed.scheme() != "https" {
        return None;
    }
    reqwest::header::HeaderValue::from_str(trimmed).ok()?;
    Some(trimmed.to_string())
}

fn validate_stream_user_agent(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > MAX_USER_AGENT_BYTES
        || !trimmed.bytes().all(|b| (0x20..=0x7e).contains(&b))
    {
        return None;
    }
    reqwest::header::HeaderValue::from_str(trimmed).ok()?;
    Some(trimmed.to_string())
}

/// Strictly whitelist ONLY `Referer` and `User-Agent`; ignore `Cookie`, `Authorization`, and all other headers.
pub(crate) fn sanitize_play_headers(raw: &Value) -> StreamHeaders {
    let mut out = StreamHeaders::default();
    let Some(obj) = raw.as_object() else {
        return out;
    };
    for (k, v) in obj {
        let Some(val) = v.as_str() else {
            continue;
        };
        let key = k.trim();
        if key.eq_ignore_ascii_case("referer") && out.referer.is_none() {
            out.referer = validate_stream_referer(val);
        } else if key.eq_ignore_ascii_case("user-agent") && out.user_agent.is_none() {
            out.user_agent = validate_stream_user_agent(val);
        }
    }
    out
}

pub(crate) fn sanitize_play_headers_json(raw: &Value) -> Option<Value> {
    let clean = sanitize_play_headers(raw);
    if clean.is_empty() {
        return None;
    }
    let mut map = Map::new();
    if let Some(referer) = clean.referer {
        map.insert("Referer".into(), Value::String(referer));
    }
    if let Some(user_agent) = clean.user_agent {
        map.insert("User-Agent".into(), Value::String(user_agent));
    }
    Some(Value::Object(map))
}

fn remember_stream_host(host_key: String, headers: &StreamHeaders) {
    if headers.is_empty() || host_key.is_empty() {
        return;
    }
    let now = Instant::now();
    insert_bounded_headers(&mut lock_stream_hosts(), host_key, headers.clone(), now);
}

pub(crate) fn remember_stream_headers(url: &str, headers: &StreamHeaders) {
    if headers.is_empty() {
        return;
    }
    let now = Instant::now();
    let url_key = url_cache_key(url);
    if !url_key.is_empty() {
        insert_bounded_headers(&mut lock_stream_urls(), url_key, headers.clone(), now);
    }
    if let Some(host_key) = url::Url::parse(url).ok().as_ref().and_then(host_cache_key) {
        insert_bounded_headers(&mut lock_stream_hosts(), host_key, headers.clone(), now);
    }
}

fn forget_stream_headers(url: &str) {
    let key = url_cache_key(url);
    if !key.is_empty() {
        lock_stream_urls().remove(&key);
    }
    if let Some(host_key) = url::Url::parse(url).ok().as_ref().and_then(host_cache_key) {
        lock_stream_hosts().remove(&host_key);
    }
}

pub(crate) fn register_play_info_headers(info: &Value) {
    let Some(obj) = info.as_object() else {
        return;
    };
    let headers = obj
        .get("headers")
        .map(sanitize_play_headers)
        .unwrap_or_default();
    let mut urls: Vec<&str> = Vec::new();
    for key in ["video_url", "video_url_hevc"] {
        if let Some(u) = obj
            .get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            urls.push(u);
        }
    }
    if let Some(streams) = obj.get("streams").and_then(Value::as_object) {
        for key in ["main", "hevc", "preview"] {
            if let Some(u) = streams
                .get(key)
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty() && !urls.contains(s))
            {
                urls.push(u);
            }
        }
    }
    if headers.is_empty() {
        for u in urls {
            forget_stream_headers(u);
        }
        return;
    }
    for u in urls {
        if url::Url::parse(u).is_ok_and(|parsed| matches!(parsed.scheme(), "http" | "https")) {
            remember_stream_headers(u, &headers);
        }
    }
}

fn lookup_stream_headers(url: &str, target: Option<&url::Url>) -> Option<StreamHeaders> {
    let now = Instant::now();
    let url_key = url_cache_key(url);
    if !url_key.is_empty() {
        let hit = lock_stream_urls()
            .get(&url_key)
            .filter(|(_, expires)| now < *expires)
            .map(|(h, _)| h.clone());
        if hit.is_some() {
            return hit;
        }
    }
    target.and_then(host_cache_key).and_then(|host_key| {
        lock_stream_hosts()
            .get(&host_key)
            .filter(|(_, expires)| now < *expires)
            .map(|(h, _)| h.clone())
    })
}

pub(crate) fn resolve_media_headers(
    base_origin: &str,
    url: &str,
    target: Option<&url::Url>,
) -> ResolvedMediaHeaders {
    let custom = lookup_stream_headers(url, target);
    if let Some(custom_ref) = custom.as_ref().and_then(|h| h.referer.clone()) {
        return ResolvedMediaHeaders {
            referer: Some(custom_ref),
            user_agent: custom.and_then(|h| h.user_agent),
            custom_referer: true,
        };
    }
    ResolvedMediaHeaders {
        referer: initial_referer(base_origin, target),
        user_agent: custom.and_then(|h| h.user_agent),
        custom_referer: false,
    }
}

pub(crate) fn propagate_redirect_headers(
    initial_url: &str,
    initial_target: Option<&url::Url>,
    final_url: &url::Url,
) {
    if final_url.as_str() == initial_url {
        return;
    }
    if let Some(headers) = lookup_stream_headers(initial_url, initial_target) {
        remember_stream_headers(final_url.as_str(), &headers);
    }
}

/// Active single-pass HLS header propagator so playlist rewrite/indexing does not
/// re-scan and re-parse every segment URL a second time.
pub(crate) struct HlsHeaderPropagator {
    headers: StreamHeaders,
    seen_hosts: HashSet<String>,
    added: usize,
}

impl HlsHeaderPropagator {
    pub(crate) fn for_playlist(playlist_url: &str, parsed_base: Option<&url::Url>) -> Option<Self> {
        let headers = lookup_stream_headers(playlist_url, parsed_base)?;
        let mut seen_hosts = HashSet::new();
        if let Some(base_host) = parsed_base.and_then(host_cache_key) {
            seen_hosts.insert(base_host);
        }
        Some(Self {
            headers,
            seen_hosts,
            added: 0,
        })
    }

    pub(crate) fn note_url(&mut self, url_str: &str) {
        if self.added >= MAX_PROPAGATED_HLS_HOSTS {
            return;
        }
        let Ok(target) = url::Url::parse(url_str) else {
            return;
        };
        if !matches!(target.scheme(), "http" | "https") {
            return;
        }
        let Some(host_key) = host_cache_key(&target) else {
            return;
        };
        if self.seen_hosts.insert(host_key.clone()) {
            remember_stream_host(host_key, &self.headers);
            self.added += 1;
        }
    }
}

pub(crate) fn propagate_hls_headers(playlist_url: &str, text: &str) {
    let parsed_base = url::Url::parse(playlist_url).ok();
    let Some(mut prop) = HlsHeaderPropagator::for_playlist(playlist_url, parsed_base.as_ref()) else {
        return;
    };
    let mut candidates: Vec<&str> = Vec::new();
    for raw in text.trim_start_matches('\u{feff}').lines() {
        let line = raw.trim();
        if line.is_empty()
            || line.starts_with("#EXT-X-CONTENT-STEERING:")
            || line.starts_with("#EXT-X-DATERANGE:")
        {
            continue;
        }
        candidates.clear();
        if line.starts_with('#') {
            if !line.contains('"') {
                continue;
            }
            let upper = line.to_ascii_uppercase();
            let mut offset = 0usize;
            while let Some(pos) = upper[offset..].find("URI=\"") {
                let start = offset + pos + 5;
                if let Some(end) = line[start..].find('"') {
                    let uri = line[start..start + end].trim();
                    if !uri.is_empty() {
                        candidates.push(uri);
                    }
                    offset = start + end + 1;
                } else {
                    break;
                }
            }
        } else {
            candidates.push(line);
        }
        for uri in &candidates {
            if prop.added >= MAX_PROPAGATED_HLS_HOSTS {
                return;
            }
            let resolved = if uri.starts_with("http://") || uri.starts_with("https://") {
                url::Url::parse(uri).ok()
            } else {
                parsed_base.as_ref().and_then(|b| b.join(uri).ok())
            };
            if let Some(target) = resolved {
                prop.note_url(target.as_str());
            }
        }
    }
}

fn is_cross_origin(base_origin: &str, target: &url::Url) -> bool {
    if base_origin.is_empty() {
        return false;
    }
    url::Url::parse(base_origin)
        .ok()
        .is_some_and(|base_url| base_url.origin() != target.origin())
}

fn omits_referer(base_origin: &str, host: &str, now: Instant) -> bool {
    let key = cache_key(base_origin, host);
    lock_hosts().get(&key).is_some_and(|expires| now < *expires)
}

pub(crate) fn initial_referer(base_origin: &str, target: Option<&url::Url>) -> Option<String> {
    if base_origin.is_empty() {
        return None;
    }
    if let Some(target_url) = target {
        if is_cross_origin(base_origin, target_url)
            && target_url
                .host_str()
                .is_some_and(|host| omits_referer(base_origin, host, Instant::now()))
        {
            return None;
        }
    }
    Some(format!("{base_origin}/"))
}

pub(crate) fn can_retry_without_referer(
    base_origin: &str,
    target: Option<&url::Url>,
    sent_referer: bool,
    status: u16,
) -> bool {
    status == 403
        && sent_referer
        && target.is_some_and(|target_url| is_cross_origin(base_origin, target_url))
}

pub(crate) fn remember_no_referer(base_origin: &str, target: Option<&url::Url>) {
    if base_origin.is_empty() {
        return;
    }
    let Some(target_url) = target else {
        return;
    };
    if !is_cross_origin(base_origin, target_url) {
        return;
    }
    let Some(host) = target_url.host_str() else {
        return;
    };
    let now = Instant::now();
    let mut hosts = lock_hosts();
    let key = cache_key(base_origin, host);
    hosts.retain(|_, expires| now < *expires);
    if !hosts.contains_key(&key) && hosts.len() >= MAX_NO_REFERER_ENTRIES {
        if let Some(oldest) = hosts
            .iter()
            .min_by_key(|(_, expires)| *expires)
            .map(|(k, _)| k.clone())
        {
            hosts.remove(&oldest);
        }
    }
    hosts.insert(key, now + NO_REFERER_TTL);
}

pub(crate) fn forget_no_referer(base_origin: &str, target: Option<&url::Url>) {
    if base_origin.is_empty() {
        return;
    }
    let Some(host) = target.and_then(|target_url| target_url.host_str()) else {
        return;
    };
    lock_hosts().remove(&cache_key(base_origin, host));
}

pub(crate) fn clear() {
    lock_hosts().clear();
    lock_stream_urls().clear();
    lock_stream_hosts().clear();
}

pub(crate) async fn get_with_fallback(
    url: &str,
    resource: &str,
    attempt: u32,
    timeout: Duration,
    deadline: Instant,
    public_dns: bool,
) -> Result<reqwest::Response, String> {
    let base_origin = crate::net::base();
    let initial_target = url::Url::parse(url).ok();
    let resolved = resolve_media_headers(&base_origin, url, initial_target.as_ref());
    let mut resp = crate::net::get_with_dns_headers(
        url,
        timeout,
        None,
        resolved.referer.as_deref(),
        resolved.user_agent.as_deref(),
        public_dns,
    )
    .await?;
    if !resolved.custom_referer
        && can_retry_without_referer(
            &base_origin,
            Some(resp.url()),
            resolved.referer.is_some(),
            resp.status().as_u16(),
        )
    {
        if crate::playback_log::enabled() {
            let res_id = if resource.is_empty() {
                crate::playback_log::resource_id(url)
            } else {
                resource.to_string()
            };
            crate::playback_log::record(
                "network.referer_fallback",
                json!({"resource": res_id, "attempt": attempt}),
            );
        }
        let retry_remaining = deadline.saturating_duration_since(Instant::now());
        if retry_remaining >= Duration::from_secs(2) {
            let retry_timeout = retry_remaining.min(Duration::from_secs(11));
            let retry_resp = crate::net::get_with_dns_headers(
                url,
                retry_timeout,
                None,
                None,
                resolved.user_agent.as_deref(),
                public_dns,
            )
            .await?;
            if retry_resp.status().is_success() {
                remember_no_referer(&base_origin, initial_target.as_ref());
                remember_no_referer(&base_origin, Some(retry_resp.url()));
            }
            resp = retry_resp;
        }
    } else if !resolved.custom_referer
        && resolved.referer.is_none()
        && resp.status().as_u16() == 403
    {
        forget_no_referer(&base_origin, initial_target.as_ref());
        forget_no_referer(&base_origin, Some(resp.url()));
    }
    propagate_redirect_headers(url, initial_target.as_ref(), resp.url());
    Ok(resp)
}
