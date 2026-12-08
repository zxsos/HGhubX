//! Per-source, per-origin isolated site clearance, learned WebView User-Agent, and
//! user-imported manual cookie jar.
//!
//! Security & isolation invariants:
//! - Strictly keyed by `(source_id, normalized_origin)` and scoped to each source's
//!   authorized `origins` / `cookie_origins`.
//! - Persisted manual cookies live in `<app_data_dir>/sources/<source_id>/cookies.json`
//!   (Unix mode `0600`, atomic rename), completely separate from plugin KV (`state.json`)
//!   and `SessionStore`, and are never exported in share links or LAN transfers.
//! - Transient clearance cookies, learned `User-Agent`, browser-fallback leases, and
//!   failure cooldowns stay in memory only and are wiped on proxy changes, cache clear,
//!   logout, source removal, or explicit user cookie reset.
//! - Raw cookie values and raw pasted inputs are never logged or returned to the frontend.

use super::manifest::{is_safe_id, is_wildcard_origin, origin_entry_matches};
use once_cell::sync::Lazy;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, RwLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

pub(crate) const MAX_IMPORT_INPUT_BYTES: usize = 32 * 1024;
pub(crate) const MAX_COOKIES_PER_ORIGIN: usize = 64;
const MAX_ORIGINS_PER_SOURCE: usize = 16;
const MAX_COOKIE_NAME_BYTES: usize = 128;
const MAX_COOKIE_VALUE_BYTES: usize = 4096;
const MAX_LEARNED_UA_BYTES: usize = 512;
const MAX_TRACKED_TRANSIENT_SOURCES: usize = 64;
const TRANSIENT_CLEARANCE_TTL: Duration = Duration::from_secs(6 * 60 * 60);
const PREFER_BROWSER_TTL: Duration = Duration::from_secs(15 * 60);
const SOLVE_FAILURE_COOLDOWN: Duration = Duration::from_secs(30);
const PERSISTED_SCHEMA_VERSION: u32 = 1;

static WRITE_SEQ: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedSourceCookies {
    #[serde(default = "default_schema_version")]
    version: u32,
    #[serde(default)]
    origins: BTreeMap<String, BTreeMap<String, String>>,
}

fn default_schema_version() -> u32 {
    PERSISTED_SCHEMA_VERSION
}

#[derive(Debug, Clone)]
struct OriginClearance {
    cookies: BTreeMap<String, String>,
    learned_ua: Option<String>,
    updated_at: Instant,
    prefer_browser_until: Option<Instant>,
    failed_until: Option<Instant>,
    rejected_clearance: Option<String>,
}

impl OriginClearance {
    fn new(now: Instant) -> Self {
        Self {
            cookies: BTreeMap::new(),
            learned_ua: None,
            updated_at: now,
            prefer_browser_until: None,
            failed_until: None,
            rejected_clearance: None,
        }
    }

    fn is_clearance_fresh(&self, now: Instant) -> bool {
        now.saturating_duration_since(self.updated_at) < TRANSIENT_CLEARANCE_TTL
    }

    fn prefers_browser(&self, now: Instant) -> bool {
        self.prefer_browser_until.is_some_and(|until| now < until)
    }

    fn is_in_cooldown(&self, now: Instant) -> bool {
        self.failed_until.is_some_and(|until| now < until)
    }

    fn is_live(&self, now: Instant) -> bool {
        (self.is_clearance_fresh(now) && (!self.cookies.is_empty() || self.learned_ua.is_some()))
            || self.prefers_browser(now)
            || self.is_in_cooldown(now)
    }
}

struct ClearanceStore {
    root: Option<PathBuf>,
    /// In-memory ephemeral state keyed by `source_id -> normalized_origin`.
    transient: HashMap<String, HashMap<String, OriginClearance>>,
    /// Lazy-loaded persisted manual cookies keyed by `source_id -> normalized_origin -> cookies`.
    manual: HashMap<String, BTreeMap<String, BTreeMap<String, String>>>,
    manual_loaded: HashSet<String>,
}

impl ClearanceStore {
    fn new() -> Self {
        Self {
            root: None,
            transient: HashMap::new(),
            manual: HashMap::new(),
            manual_loaded: HashSet::new(),
        }
    }
}

static STORE: Lazy<RwLock<ClearanceStore>> = Lazy::new(|| RwLock::new(ClearanceStore::new()));
static IO_LOCK: Lazy<Mutex<()>> = Lazy::new(|| Mutex::new(()));

#[derive(Debug, Clone, Default)]
pub(crate) struct PreparedHttpClearance {
    pub cookies: BTreeMap<String, String>,
    pub learned_ua: Option<String>,
    pub sent_cf_clearance: Option<String>,
}

/// Safe metadata exposed to the frontend; never contains raw cookie names or values.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceCookieStatus {
    pub cookie_count: usize,
    pub manual_count: usize,
    pub clearance_count: usize,
    pub has_clearance: bool,
    pub has_learned_ua: bool,
    pub prefer_browser: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ImportedCookieEntry {
    #[serde(default)]
    name: String,
    #[serde(default)]
    value: String,
    #[serde(default)]
    domain: Option<String>,
    #[serde(default)]
    expiration_date: Option<f64>,
    #[serde(default)]
    expires: Option<f64>,
}

fn unix_secs_f64() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0)
}

pub(crate) fn is_valid_cookie_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= MAX_COOKIE_NAME_BYTES
        && name.bytes().all(|b| {
            b.is_ascii_alphanumeric()
                || matches!(
                    b,
                    b'!' | b'#'
                        | b'$'
                        | b'%'
                        | b'&'
                        | b'\''
                        | b'*'
                        | b'+'
                        | b'-'
                        | b'.'
                        | b'^'
                        | b'_'
                        | b'`'
                        | b'|'
                        | b'~'
                )
        })
}

pub(crate) fn is_valid_cookie_value(val: &str) -> bool {
    val.len() <= MAX_COOKIE_VALUE_BYTES
        && val
            .bytes()
            .all(|b| b >= 0x20 && b != 0x7f && b != b';' && b != b'\r' && b != b'\n')
}

fn is_cookie_attribute_name(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().as_str(),
        "path"
            | "domain"
            | "expires"
            | "max-age"
            | "samesite"
            | "secure"
            | "httponly"
            | "partitioned"
            | "priority"
            | "version"
            | "comment"
    )
}

pub(crate) fn sanitize_user_agent(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_LEARNED_UA_BYTES {
        return None;
    }
    if trimmed
        .bytes()
        .any(|b| b < 0x20 || b == 0x7f || b == b'\r' || b == b'\n')
    {
        return None;
    }
    Some(trimmed.to_string())
}

fn normalize_origin_key(raw: &str) -> String {
    raw.trim().trim_end_matches('/').to_ascii_lowercase()
}

fn origin_string(u: &url::Url) -> String {
    u.origin().ascii_serialization().to_ascii_lowercase()
}

fn origin_allowed(target: &url::Url, allowed: &[String]) -> bool {
    allowed
        .iter()
        .any(|entry| origin_entry_matches(target, entry))
}

fn cookie_file_path(root: &Path, source_id: &str) -> Option<PathBuf> {
    if !is_safe_id(source_id) {
        return None;
    }
    Some(root.join(source_id).join("cookies.json"))
}

fn read_manual_from_disk(
    root: &Path,
    source_id: &str,
) -> Option<BTreeMap<String, BTreeMap<String, String>>> {
    let path = cookie_file_path(root, source_id)?;
    let bytes = fs::read(path).ok()?;
    let parsed: PersistedSourceCookies = serde_json::from_slice(&bytes).ok()?;
    if parsed.version == 0 || parsed.origins.is_empty() {
        return None;
    }
    let mut sanitized = BTreeMap::new();
    for (raw_origin, raw_map) in parsed.origins {
        if sanitized.len() >= MAX_ORIGINS_PER_SOURCE {
            break;
        }
        let origin_key = normalize_origin_key(&raw_origin);
        if !origin_key.starts_with("https://") {
            continue;
        }
        let mut clean_map = BTreeMap::new();
        for (k, v) in raw_map {
            let name = k.trim();
            let val = v.trim();
            if name.is_empty() || val.is_empty() {
                continue;
            }
            if !is_valid_cookie_name(name) || !is_valid_cookie_value(val) {
                continue;
            }
            if clean_map.len() >= MAX_COOKIES_PER_ORIGIN && !clean_map.contains_key(name) {
                break;
            }
            clean_map.insert(name.to_string(), val.to_string());
        }
        if !clean_map.is_empty() {
            sanitized.insert(origin_key, clean_map);
        }
    }
    (!sanitized.is_empty()).then_some(sanitized)
}

fn write_atomic_private(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| crate::i18n_err::fmt1("error.sourceStoreIoFailed", e))?;
    }
    let seq = WRITE_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = path.with_extension(format!("tmp.{seq}"));
    fs::write(&tmp, bytes).map_err(|e| crate::i18n_err::fmt1("error.sourceStoreIoFailed", e))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
    }
    fs::rename(&tmp, path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        crate::i18n_err::fmt1("error.sourceStoreIoFailed", e)
    })
}

fn ensure_manual_loaded(source_id: &str) {
    if !is_safe_id(source_id) {
        return;
    }
    let root = {
        let g = STORE.read().unwrap_or_else(|e| e.into_inner());
        if g.root.is_none() || g.manual_loaded.contains(source_id) {
            return;
        }
        g.root.clone()
    };
    let Some(root) = root else {
        return;
    };
    let loaded = read_manual_from_disk(&root, source_id);
    let mut g = STORE.write().unwrap_or_else(|e| e.into_inner());
    if g.root.as_deref() == Some(root.as_path()) && !g.manual_loaded.contains(source_id) {
        if let Some(map) = loaded {
            g.manual.insert(source_id.to_string(), map);
        }
        g.manual_loaded.insert(source_id.to_string());
    }
}

pub(crate) fn bind(app_data_dir: &Path) {
    let _io = IO_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut g = STORE.write().unwrap_or_else(|e| e.into_inner());
    g.root = Some(app_data_dir.join("sources"));
    g.transient.clear();
    g.manual.clear();
    g.manual_loaded.clear();
}

fn cookie_host_matches(cookie_host: &str, target_host: &str) -> bool {
    let dom = cookie_host
        .trim()
        .trim_start_matches('.')
        .trim_end_matches('.')
        .to_ascii_lowercase();
    let host = target_host
        .trim()
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if dom.is_empty() || host.is_empty() {
        return false;
    }
    if host == dom {
        return true;
    }
    if host.parse::<std::net::IpAddr>().is_ok() {
        return false;
    }
    host.len() > dom.len()
        && host.ends_with(&dom)
        && host.as_bytes()[host.len() - dom.len() - 1] == b'.'
}

fn collect_manual_cookies_locked(
    store: &ClearanceStore,
    source_id: &str,
    target_url: &url::Url,
) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    let Some(by_origin) = store.manual.get(source_id) else {
        return out;
    };
    let exact_origin = origin_string(target_url);
    if let Some(map) = by_origin.get(&exact_origin) {
        for (k, v) in map {
            if out.len() >= MAX_COOKIES_PER_ORIGIN && !out.contains_key(k) {
                break;
            }
            out.insert(k.clone(), v.clone());
        }
    }
    // Also include parent-domain manual cookies imported under a sibling authorized origin
    // (e.g. imported for `https://example.com` while hitting `https://api.example.com`).
    if let Some(target_host) = target_url.host_str() {
        for (stored_origin, map) in by_origin {
            if stored_origin == &exact_origin {
                continue;
            }
            let Ok(parsed) = url::Url::parse(stored_origin) else {
                continue;
            };
            let Some(stored_host) = parsed.host_str() else {
                continue;
            };
            if cookie_host_matches(stored_host, target_host) {
                for (k, v) in map {
                    if !out.contains_key(k) && out.len() < MAX_COOKIES_PER_ORIGIN {
                        out.insert(k.clone(), v.clone());
                    }
                }
            }
        }
    }
    out
}

pub(crate) fn manual_cookies_for_origin(
    source_id: &str,
    target_url: &url::Url,
    cookie_origins: &[String],
) -> BTreeMap<String, String> {
    if cookie_origins.is_empty() || !origin_allowed(target_url, cookie_origins) {
        return BTreeMap::new();
    }
    ensure_manual_loaded(source_id);
    let g = STORE.read().unwrap_or_else(|e| e.into_inner());
    collect_manual_cookies_locked(&g, source_id, target_url)
}

pub(crate) fn prepare_http_request(
    source_id: &str,
    target_url: &url::Url,
    cookie_origins: &[String],
    explicit_cookies: &BTreeMap<String, String>,
) -> PreparedHttpClearance {
    if cookie_origins.is_empty() || !origin_allowed(target_url, cookie_origins) {
        return PreparedHttpClearance {
            cookies: explicit_cookies.clone(),
            learned_ua: None,
            sent_cf_clearance: None,
        };
    }

    ensure_manual_loaded(source_id);
    let origin_key = origin_string(target_url);
    let now = Instant::now();
    let g = STORE.read().unwrap_or_else(|e| e.into_inner());

    let mut merged = collect_manual_cookies_locked(&g, source_id, target_url);
    let mut learned_ua = None;

    if let Some(entry) = g
        .transient
        .get(source_id)
        .and_then(|origins| origins.get(&origin_key))
    {
        if entry.is_clearance_fresh(now) {
            for (k, v) in &entry.cookies {
                if merged.len() < MAX_COOKIES_PER_ORIGIN || merged.contains_key(k) {
                    merged.insert(k.clone(), v.clone());
                }
            }
            learned_ua = entry.learned_ua.clone();
        }
    }

    for (k, v) in explicit_cookies {
        if merged.len() < MAX_COOKIES_PER_ORIGIN || merged.contains_key(k) {
            merged.insert(k.clone(), v.clone());
        }
    }

    let sent_cf_clearance = merged.get("cf_clearance").cloned();
    PreparedHttpClearance {
        cookies: merged,
        learned_ua,
        sent_cf_clearance,
    }
}

pub(crate) fn should_prefer_browser(source_id: &str, origin: &str) -> bool {
    let origin_key = normalize_origin_key(origin);
    let now = Instant::now();
    let g = STORE.read().unwrap_or_else(|e| e.into_inner());
    g.transient
        .get(source_id)
        .and_then(|origins| origins.get(&origin_key))
        .is_some_and(|entry| entry.prefers_browser(now))
}

pub(crate) fn is_in_failure_cooldown(source_id: &str, origin: &str) -> bool {
    let origin_key = normalize_origin_key(origin);
    let now = Instant::now();
    let g = STORE.read().unwrap_or_else(|e| e.into_inner());
    g.transient
        .get(source_id)
        .and_then(|origins| origins.get(&origin_key))
        .is_some_and(|entry| entry.is_in_cooldown(now))
}

pub(crate) fn record_clearance(
    source_id: &str,
    origin: &str,
    cookies: &BTreeMap<String, String>,
    user_agent: Option<&str>,
) {
    let origin_key = normalize_origin_key(origin);
    if !origin_key.starts_with("https://") {
        return;
    }
    let clean_ua = user_agent.and_then(sanitize_user_agent);
    let mut clean_cookies = BTreeMap::new();
    for (k, v) in cookies {
        let name = k.trim();
        let val = v.trim();
        if name.is_empty() || val.is_empty() {
            continue;
        }
        if !is_valid_cookie_name(name) || !is_valid_cookie_value(val) {
            continue;
        }
        if clean_cookies.len() >= MAX_COOKIES_PER_ORIGIN && !clean_cookies.contains_key(name) {
            break;
        }
        clean_cookies.insert(name.to_string(), val.to_string());
    }
    if clean_cookies.is_empty() && clean_ua.is_none() {
        return;
    }

    let now = Instant::now();
    let mut g = STORE.write().unwrap_or_else(|e| e.into_inner());
    prune_transient_locked(&mut g.transient, now);
    if !g.transient.contains_key(source_id) && g.transient.len() >= MAX_TRACKED_TRANSIENT_SOURCES {
        if let Some(evict_id) = g.transient.keys().next().cloned() {
            g.transient.remove(&evict_id);
        }
    }
    let origins = g.transient.entry(source_id.to_string()).or_default();
    if !origins.contains_key(&origin_key) && origins.len() >= MAX_ORIGINS_PER_SOURCE {
        if let Some(oldest_key) = origins
            .iter()
            .min_by_key(|(_, e)| e.updated_at)
            .map(|(k, _)| k.clone())
        {
            origins.remove(&oldest_key);
        }
    }
    let entry = origins
        .entry(origin_key)
        .or_insert_with(|| OriginClearance::new(now));

    let incoming_cf = clean_cookies.get("cf_clearance").cloned();
    if incoming_cf.is_some() && entry.rejected_clearance != incoming_cf {
        entry.rejected_clearance = None;
        entry.prefer_browser_until = None;
    }
    for (k, v) in clean_cookies {
        if entry.cookies.len() < MAX_COOKIES_PER_ORIGIN || entry.cookies.contains_key(&k) {
            entry.cookies.insert(k, v);
        }
    }
    if let Some(ua) = clean_ua {
        entry.learned_ua = Some(ua);
    }
    entry.updated_at = now;
    entry.failed_until = None;
}

pub(crate) fn mark_prefer_browser(
    source_id: &str,
    origin: &str,
    rejected_cf: Option<String>,
) {
    let origin_key = normalize_origin_key(origin);
    if !origin_key.starts_with("https://") {
        return;
    }
    let now = Instant::now();
    let mut g = STORE.write().unwrap_or_else(|e| e.into_inner());
    prune_transient_locked(&mut g.transient, now);
    let origins = g.transient.entry(source_id.to_string()).or_default();
    let entry = origins
        .entry(origin_key)
        .or_insert_with(|| OriginClearance::new(now));
    entry.prefer_browser_until = Some(now + PREFER_BROWSER_TTL);
    if rejected_cf.is_some() {
        entry.rejected_clearance = rejected_cf;
    }
}

pub(crate) fn record_solve_failure(source_id: &str, origin: &str) {
    let origin_key = normalize_origin_key(origin);
    if !origin_key.starts_with("https://") {
        return;
    }
    let now = Instant::now();
    let mut g = STORE.write().unwrap_or_else(|e| e.into_inner());
    prune_transient_locked(&mut g.transient, now);
    let origins = g.transient.entry(source_id.to_string()).or_default();
    let entry = origins
        .entry(origin_key)
        .or_insert_with(|| OriginClearance::new(now));
    entry.failed_until = Some(now + SOLVE_FAILURE_COOLDOWN);
}

fn prune_transient_locked(
    transient: &mut HashMap<String, HashMap<String, OriginClearance>>,
    now: Instant,
) {
    transient.retain(|_, origins| {
        origins.retain(|_, e| e.is_live(now));
        !origins.is_empty()
    });
}

pub(crate) fn clear_transient_for_source(source_id: &str) {
    let mut g = STORE.write().unwrap_or_else(|e| e.into_inner());
    g.transient.remove(source_id);
}

pub(crate) fn clear_transient_except(keep_source_id: Option<&str>) {
    let mut g = STORE.write().unwrap_or_else(|e| e.into_inner());
    match keep_source_id {
        Some(keep) => g.transient.retain(|sid, _| sid == keep),
        None => g.transient.clear(),
    }
}

pub(crate) fn clear_transient_all() {
    let mut g = STORE.write().unwrap_or_else(|e| e.into_inner());
    g.transient.clear();
}

pub(crate) fn clear_all_for_source(source_id: &str) -> Result<(), String> {
    let _io = IO_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let path = {
        let mut g = STORE.write().unwrap_or_else(|e| e.into_inner());
        g.transient.remove(source_id);
        g.manual.remove(source_id);
        g.manual_loaded.insert(source_id.to_string());
        g.root
            .as_deref()
            .and_then(|root| cookie_file_path(root, source_id))
    };
    if let Some(file) = path {
        if let Err(err) = fs::remove_file(&file) {
            if err.kind() != std::io::ErrorKind::NotFound {
                return Err(crate::i18n_err::fmt1("error.sourceStoreIoFailed", err));
            }
        }
    }
    Ok(())
}

pub(crate) fn status_for_source(source_id: &str) -> SourceCookieStatus {
    ensure_manual_loaded(source_id);
    let now = Instant::now();
    let g = STORE.read().unwrap_or_else(|e| e.into_inner());

    let mut manual_names: HashSet<String> = HashSet::new();
    let mut clearance_names: HashSet<String> = HashSet::new();
    let mut combined_names: HashSet<String> = HashSet::new();
    let mut has_clearance = false;
    let mut has_learned_ua = false;
    let mut prefer_browser = false;

    if let Some(origins) = g.manual.get(source_id) {
        for map in origins.values() {
            for name in map.keys() {
                let lower = name.to_ascii_lowercase();
                if lower == "cf_clearance" {
                    has_clearance = true;
                }
                manual_names.insert(lower.clone());
                combined_names.insert(lower);
            }
        }
    }

    if let Some(origins) = g.transient.get(source_id) {
        for entry in origins.values() {
            if entry.prefers_browser(now) {
                prefer_browser = true;
            }
            if entry.is_clearance_fresh(now) {
                if entry.learned_ua.is_some() {
                    has_learned_ua = true;
                }
                for name in entry.cookies.keys() {
                    let lower = name.to_ascii_lowercase();
                    if lower == "cf_clearance" {
                        has_clearance = true;
                    }
                    clearance_names.insert(lower.clone());
                    combined_names.insert(lower);
                }
            }
        }
    }

    SourceCookieStatus {
        cookie_count: combined_names.len(),
        manual_count: manual_names.len(),
        clearance_count: clearance_names.len(),
        has_clearance,
        has_learned_ua,
        prefer_browser,
    }
}

fn collect_authorized_fixed_origins(allowed_fixed_origins: &[String]) -> Vec<(String, String)> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for raw in allowed_fixed_origins {
        if is_wildcard_origin(raw) {
            continue;
        }
        let Ok(parsed) = crate::network_policy::parse_target(raw) else {
            continue;
        };
        if parsed.scheme() != "https" {
            continue;
        }
        let Some(host) = parsed.host_str() else {
            continue;
        };
        let key = origin_string(&parsed);
        if seen.insert(key.clone()) {
            out.push((key, host.to_ascii_lowercase()));
        }
        if out.len() >= MAX_ORIGINS_PER_SOURCE {
            break;
        }
    }
    out
}

fn parse_cookie_header_text(raw: &str) -> Result<BTreeMap<String, String>, String> {
    let mut body = raw.trim();
    if let Some(rest) = body
        .strip_prefix("Cookie:")
        .or_else(|| body.strip_prefix("cookie:"))
        .or_else(|| body.strip_prefix("COOKIE:"))
    {
        body = rest.trim();
    }
    let mut cookies = BTreeMap::new();
    for line in body.lines() {
        let mut line_trim = line.trim();
        if line_trim.is_empty() {
            continue;
        }
        if let Some(rest) = line_trim
            .strip_prefix("Cookie:")
            .or_else(|| line_trim.strip_prefix("cookie:"))
            .or_else(|| line_trim.strip_prefix("Set-Cookie:"))
            .or_else(|| line_trim.strip_prefix("set-cookie:"))
        {
            line_trim = rest.trim();
        }
        for part in line_trim.split(';') {
            let trimmed = part.trim();
            if trimmed.is_empty() {
                continue;
            }
            let Some((raw_name, raw_val)) = trimmed.split_once('=') else {
                // Skip bare RFC 6265 flags like `HttpOnly`, `Secure`, `Partitioned`.
                if is_cookie_attribute_name(trimmed) {
                    continue;
                }
                continue;
            };
            let name = raw_name.trim();
            let val = raw_val.trim();
            if name.is_empty() || val.is_empty() || is_cookie_attribute_name(name) {
                continue;
            }
            if !is_valid_cookie_name(name) || !is_valid_cookie_value(val) {
                continue;
            }
            if cookies.len() >= MAX_COOKIES_PER_ORIGIN && !cookies.contains_key(name) {
                break;
            }
            cookies.insert(name.to_string(), val.to_string());
        }
    }
    if cookies.is_empty() {
        return Err(crate::i18n_err::key("error.sourceCookieInvalidFormat"));
    }
    Ok(cookies)
}

fn parse_manual_cookie_input(
    raw: &str,
    authorized_origins: &[(String, String)],
) -> Result<BTreeMap<String, BTreeMap<String, String>>, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(crate::i18n_err::key("error.sourceCookieInputEmpty"));
    }
    if trimmed.len() > MAX_IMPORT_INPUT_BYTES {
        return Err(crate::i18n_err::key("error.sourceCookieInputTooLarge"));
    }

    if trimmed.starts_with('[') {
        let entries: Vec<ImportedCookieEntry> = serde_json::from_str(trimmed)
            .map_err(|_| crate::i18n_err::key("error.sourceCookieInvalidFormat"))?;
        let now = unix_secs_f64();
        let mut by_origin: BTreeMap<String, BTreeMap<String, String>> = BTreeMap::new();
        let mut saw_valid_cookie = false;
        let mut saw_domain_mismatch = false;

        for item in entries {
            let name = item.name.trim();
            let val = item.value.trim();
            if name.is_empty() || val.is_empty() {
                continue;
            }
            if !is_valid_cookie_name(name) || !is_valid_cookie_value(val) {
                continue;
            }
            let exp = item.expiration_date.or(item.expires);
            if let Some(ts) = exp {
                if ts > 0.0 && ts <= now {
                    continue;
                }
            }
            saw_valid_cookie = true;

            let domain_trimmed = item
                .domain
                .as_deref()
                .map(str::trim)
                .filter(|d| !d.is_empty());
            let mut matched_any = false;
            for (origin_key, origin_host) in authorized_origins {
                let matches = match domain_trimmed {
                    Some(dom) => cookie_host_matches(dom, origin_host),
                    None => true,
                };
                if matches {
                    matched_any = true;
                    let bucket = by_origin.entry(origin_key.clone()).or_default();
                    if bucket.len() < MAX_COOKIES_PER_ORIGIN || bucket.contains_key(name) {
                        bucket.insert(name.to_string(), val.to_string());
                    }
                }
            }
            if !matched_any && domain_trimmed.is_some() {
                saw_domain_mismatch = true;
            }
        }

        if by_origin.is_empty() {
            if saw_valid_cookie && saw_domain_mismatch {
                return Err(crate::i18n_err::key("error.sourceCookieDomainMismatch"));
            }
            return Err(crate::i18n_err::key("error.sourceCookieInvalidFormat"));
        }
        return Ok(by_origin);
    }

    let parsed = parse_cookie_header_text(trimmed)?;
    let mut by_origin = BTreeMap::new();
    for (origin_key, _) in authorized_origins {
        by_origin.insert(origin_key.clone(), parsed.clone());
    }
    Ok(by_origin)
}

pub(crate) fn import_manual_cookies(
    source_id: &str,
    raw: &str,
    allowed_fixed_origins: &[String],
) -> Result<SourceCookieStatus, String> {
    if !is_safe_id(source_id) {
        return Err(crate::i18n_err::key("error.sourceInvalidId"));
    }
    let authorized = collect_authorized_fixed_origins(allowed_fixed_origins);
    if authorized.is_empty() {
        return Err(crate::i18n_err::key("error.sourceBrowserNoOrigin"));
    }
    let imported = parse_manual_cookie_input(raw, &authorized)?;

    ensure_manual_loaded(source_id);
    let _io = IO_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (file_path, payload_bytes) = {
        let mut g = STORE.write().unwrap_or_else(|e| e.into_inner());
        let origins_snapshot = {
            let entry = g.manual.entry(source_id.to_string()).or_default();
            for (origin_key, cookies) in imported {
                if !entry.contains_key(&origin_key) && entry.len() >= MAX_ORIGINS_PER_SOURCE {
                    continue;
                }
                let bucket = entry.entry(origin_key).or_default();
                for (k, v) in cookies {
                    if bucket.len() < MAX_COOKIES_PER_ORIGIN || bucket.contains_key(&k) {
                        bucket.insert(k, v);
                    }
                }
            }
            entry.clone()
        };
        g.manual_loaded.insert(source_id.to_string());
        // Clear stale transient clearance / cooldowns / prefer-browser state so newly imported
        // cookies take effect immediately without being shadowed by older transient entries.
        g.transient.remove(source_id);

        let persisted = PersistedSourceCookies {
            version: PERSISTED_SCHEMA_VERSION,
            origins: origins_snapshot,
        };
        let bytes = serde_json::to_vec(&persisted)
            .map_err(|e| crate::i18n_err::fmt1("error.sourceStoreIoFailed", e))?;
        let path = g
            .root
            .as_deref()
            .and_then(|root| cookie_file_path(root, source_id));
        (path, bytes)
    };

    if let Some(path) = file_path {
        write_atomic_private(&path, &payload_bytes)?;
    }

    Ok(status_for_source(source_id))
}
