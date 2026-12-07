//! QuickJS sandbox runtime with capability-scoped Rust host primitives
//! (`host.fetch`, `host.htmlQuery`, `host.crypto`, `host.storage`, `host.info`).

use super::manifest::SourcePackage;
use super::store::SourceStore;
use base64::engine::general_purpose::{STANDARD as B64_STD, URL_SAFE_NO_PAD as B64_URL};
use base64::Engine;
use dom_query::{Document, NodeId, NodeRef};
use once_cell::sync::Lazy;
use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM};
use ring::agreement::{self, EphemeralPrivateKey, UnparsedPublicKey, ECDH_P256};
use ring::hkdf::{self, HKDF_SHA256};
use ring::hmac;
use ring::rand::{SecureRandom, SystemRandom};
use rquickjs::{Array, CatchResultExt, CaughtError, Context, Ctx, Function, Module, Object, Runtime, WriteOptions};
use serde_json::{json, Value};
use std::cell::RefCell;
use std::collections::{BTreeMap, HashMap};
use std::rc::Rc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

struct CancelOnDrop {
    flag: Arc<AtomicBool>,
    notify: Arc<tokio::sync::Notify>,
}

impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        self.flag.store(true, Ordering::Release);
        self.notify.notify_waiters();
    }
}

const MAX_MEMORY_BYTES: usize = 32 * 1024 * 1024;
const MAX_STACK_BYTES: usize = 512 * 1024;
const DEFAULT_TIMEOUT_SECS: u64 = 12;
const MAX_REQUEST_BODY_BYTES: usize = 256 * 1024;
const MAX_RESPONSE_BYTES: usize = 2 * 1024 * 1024;
const MAX_HTML_BYTES: usize = 2 * 1024 * 1024;
const MAX_HTML_RESULTS: usize = 200;
const MAX_CACHED_HTML_DOCS: usize = 4;
const MAX_CACHED_HTML_TOTAL_BYTES: usize = MAX_HTML_BYTES * 2;
const MAX_REDIRECTS: usize = 5;
const MAX_COOKIES_PER_REQUEST: usize = 32;
const MAX_COOKIE_NAME_BYTES: usize = 128;
const MAX_COOKIE_VALUE_BYTES: usize = 4096;
const MAX_COOKIE_HEADER_BYTES: usize = 8192;
const MAX_EPHEMERAL_KEYS: usize = 16;
const BYTECODE_CACHE_MAX_ITEMS: usize = 16;
const BYTECODE_CACHE_MAX_BYTES: usize = 8 * 1024 * 1024;
const QUICKJS_MAX_CONCURRENT: usize = 10;

static QUICKJS_SEM: Lazy<tokio::sync::Semaphore> =
    Lazy::new(|| tokio::sync::Semaphore::new(QUICKJS_MAX_CONCURRENT));
static HOST_SHIM_BC: OnceLock<Vec<u8>> = OnceLock::new();
static INVOKE_SCRIPT_BC: OnceLock<Vec<u8>> = OnceLock::new();

static BYTECODE_CACHE: Lazy<Mutex<crate::cache::LruCache<Arc<Vec<u8>>>>> = Lazy::new(|| {
    Mutex::new(crate::cache::LruCache::new(
        BYTECODE_CACHE_MAX_ITEMS,
        BYTECODE_CACHE_MAX_BYTES,
    ))
});

fn bytecode_cache_key(pkg: &SourcePackage) -> String {
    let sha = pkg.code_sha256();
    let mut key = String::with_capacity(pkg.manifest.id.len() + pkg.manifest.version.len() + sha.len() + 2);
    key.push_str(&pkg.manifest.id);
    key.push('\0');
    key.push_str(&pkg.manifest.version);
    key.push('\0');
    key.push_str(sha);
    key
}

fn eval_cached_module<'js>(
    ctx: &Ctx<'js>,
    name: &str,
    source: &str,
    cache: &OnceLock<Vec<u8>>,
) -> rquickjs::Result<()> {
    let module = if let Some(bc) = cache.get() {
        // SAFETY: `bc` was serialized in-process by `Module::write` on the same QuickJS build.
        match unsafe { Module::load(ctx.clone(), bc) }.catch(ctx) {
            Ok(loaded) => loaded,
            Err(_) => Module::declare(ctx.clone(), name, source)?,
        }
    } else {
        let declared = Module::declare(ctx.clone(), name, source)?;
        if let Ok(bytes) = declared.write(WriteOptions::default()) {
            let _ = cache.set(bytes);
        }
        declared
    };
    let (_, promise) = module.eval()?;
    promise.finish::<()>()
}

fn wrap_source_script(code: &str) -> String {
    format!(
        "const __mod = {{ exports: {{}} }};\n(function(module, exports, host) {{\n{code}\n}})(__mod, __mod.exports, globalThis.host);\nglobalThis.__SOURCE__ = (__mod.exports && Object.keys(__mod.exports).length) ? __mod.exports : (globalThis.source || __mod.exports);\n"
    )
}

struct KeyLen(usize);
impl hkdf::KeyType for KeyLen {
    fn len(&self) -> usize {
        self.0
    }
}

fn origin_string(u: &url::Url) -> String {
    u.origin().ascii_serialization()
}

fn origin_allowed(target: &url::Url, allowed: &[String]) -> bool {
    allowed
        .iter()
        .any(|entry| super::manifest::origin_entry_matches(target, entry))
}

fn is_forbidden_header(name: &str) -> bool {
    let lower = name.trim().to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "host" | "connection" | "keep-alive" | "transfer-encoding" | "upgrade" | "proxy-authorization" | "cookie"
    )
}

fn is_valid_cookie_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= MAX_COOKIE_NAME_BYTES
        && name.bytes().all(|b| {
            b.is_ascii_alphanumeric()
                || matches!(
                    b,
                    b'!' | b'#' | b'$' | b'%' | b'&' | b'\'' | b'*' | b'+' | b'-' | b'.' | b'^' | b'_' | b'`' | b'|' | b'~'
                )
        })
}

fn is_valid_cookie_value(val: &str) -> bool {
    val.len() <= MAX_COOKIE_VALUE_BYTES
        && val.bytes().all(|b| b >= 0x20 && b != 0x7f && b != b';')
}

fn parse_cookie_string(raw: &str, out: &mut BTreeMap<String, String>) -> Result<(), String> {
    if raw.len() > MAX_COOKIE_HEADER_BYTES {
        return Err("SRC_RUNTIME: cookie header exceeds 8 KB limit".into());
    }
    for part in raw.split(';') {
        let trimmed = part.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Some((raw_name, raw_val)) = trimmed.split_once('=') else {
            return Err("SRC_RUNTIME: invalid cookie entry".into());
        };
        let name = raw_name.trim();
        let val = raw_val.trim();
        if !is_valid_cookie_name(name) || !is_valid_cookie_value(val) {
            return Err("SRC_RUNTIME: invalid cookie name or value".into());
        }
        if val.is_empty() {
            out.remove(name);
            continue;
        }
        if !out.contains_key(name) && out.len() >= MAX_COOKIES_PER_REQUEST {
            return Err("SRC_RUNTIME: cookie count limit exceeded".into());
        }
        out.insert(name.to_string(), val.to_string());
    }
    Ok(())
}

fn format_cookie_header(cookies: &BTreeMap<String, String>) -> Option<String> {
    let mut out = String::new();
    for (name, val) in cookies {
        if val.is_empty() {
            continue;
        }
        if !out.is_empty() {
            out.push_str("; ");
        }
        out.push_str(name);
        out.push('=');
        out.push_str(val);
    }
    (!out.is_empty()).then_some(out)
}

fn parse_request_cookies(
    headers: &HashMap<String, String>,
    cookies_opt: Option<&Value>,
) -> Result<BTreeMap<String, String>, String> {
    let mut out = BTreeMap::new();
    for (k, v) in headers {
        if k.trim().eq_ignore_ascii_case("cookie") {
            parse_cookie_string(v, &mut out)?;
        }
    }
    match cookies_opt {
        None | Some(Value::Null) => {}
        Some(Value::String(s)) => parse_cookie_string(s, &mut out)?,
        Some(Value::Object(map)) => {
            for (raw_name, raw_val) in map {
                let name = raw_name.trim();
                if !is_valid_cookie_name(name) {
                    return Err("SRC_RUNTIME: invalid cookie name".into());
                }
                match raw_val {
                    Value::Null => {
                        out.remove(name);
                    }
                    Value::String(val) => {
                        let val = val.trim();
                        if !is_valid_cookie_value(val) {
                            return Err("SRC_RUNTIME: invalid cookie value".into());
                        }
                        if val.is_empty() {
                            out.remove(name);
                        } else {
                            if !out.contains_key(name) && out.len() >= MAX_COOKIES_PER_REQUEST {
                                return Err("SRC_RUNTIME: cookie count limit exceeded".into());
                            }
                            out.insert(name.to_string(), val.to_string());
                        }
                    }
                    _ => return Err("SRC_RUNTIME: cookie value must be a string or null".into()),
                }
            }
        }
        Some(_) => return Err("SRC_RUNTIME: fetch cookies must be an object or string".into()),
    }
    if format_cookie_header(&out).is_some_and(|formatted| formatted.len() > MAX_COOKIE_HEADER_BYTES) {
        return Err("SRC_RUNTIME: cookie header exceeds 8 KB limit".into());
    }
    Ok(out)
}

fn is_expired_set_cookie_attr(attrs: &str) -> bool {
    for raw_attr in attrs.split(';') {
        let attr = raw_attr.trim();
        if let Some((k, v)) = attr.split_once('=') {
            let key = k.trim();
            let val = v.trim();
            if key.eq_ignore_ascii_case("max-age") {
                if val.parse::<i64>().is_ok_and(|secs| secs <= 0) {
                    return true;
                }
            } else if key.eq_ignore_ascii_case("expires")
                && (val.contains("1970") || val.contains("1969"))
            {
                return true;
            }
        }
    }
    false
}

fn extract_set_cookies(
    headers: &reqwest::header::HeaderMap,
    collected: &mut BTreeMap<String, String>,
    active: &mut BTreeMap<String, String>,
) {
    for val in headers.get_all(reqwest::header::SET_COOKIE) {
        let Ok(raw) = val.to_str() else {
            continue;
        };
        let (pair, attrs) = match raw.split_once(';') {
            Some((p, rest)) => (p, rest),
            None => (raw, ""),
        };
        let Some((raw_name, raw_value)) = pair.split_once('=') else {
            continue;
        };
        let name = raw_name.trim();
        let value = raw_value.trim();
        if !is_valid_cookie_name(name) || !is_valid_cookie_value(value) {
            continue;
        }
        let cleared = value.is_empty() || is_expired_set_cookie_attr(attrs);
        if !collected.contains_key(name) && collected.len() >= MAX_COOKIES_PER_REQUEST {
            continue;
        }
        if cleared {
            collected.insert(name.to_string(), String::new());
            active.remove(name);
        } else {
            collected.insert(name.to_string(), value.to_string());
            if active.contains_key(name) || active.len() < MAX_COOKIES_PER_REQUEST {
                active.insert(name.to_string(), value.to_string());
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn apply_redirect_hop(
    status: u16,
    initial_origin: &str,
    next: &url::Url,
    hop_cookies_allowed: &mut bool,
    active_cookies: &mut BTreeMap<String, String>,
    active_method: &mut String,
    active_body: &mut Option<String>,
    active_headers: &mut HashMap<String, String>,
) {
    if origin_string(next) != initial_origin {
        *hop_cookies_allowed = false;
        active_cookies.clear();
        active_headers.retain(|k, _| !k.eq_ignore_ascii_case("authorization"));
    }
    if status == 303 || ((status == 301 || status == 302) && active_method == "POST") {
        *active_method = "GET".to_string();
        *active_body = None;
        active_headers.retain(|k, _| {
            !k.eq_ignore_ascii_case("content-type") && !k.eq_ignore_ascii_case("content-length")
        });
    }
}

fn parse_fetch_redirect_mode(value: Option<&Value>) -> Result<bool, String> {
    match value {
        None | Some(Value::Null) => Ok(true),
        Some(Value::String(s)) if s == "follow" => Ok(true),
        Some(Value::String(s)) if s == "manual" => Ok(false),
        _ => Err("SRC_RUNTIME: fetch redirect only supports follow or manual".into()),
    }
}

#[allow(clippy::too_many_arguments)]
async fn send_host_attempt(
    method_upper: &str,
    target: &url::Url,
    headers: &HashMap<String, String>,
    body: Option<&str>,
    cookie_header: Option<&str>,
    timeout: Duration,
    public_dns: bool,
) -> Result<reqwest::Response, (String, bool)> {
    let (pinned_url, client) = crate::net::client_for_dns(target.as_str(), public_dns)
        .await
        .map_err(|e| (e, true))?;
    let req_method = reqwest::Method::from_bytes(method_upper.as_bytes())
        .map_err(|_| ("SRC_RUNTIME: invalid HTTP method".to_string(), true))?;
    let mut req = client.request(req_method, pinned_url).timeout(timeout);
    for (k, v) in headers {
        if !is_forbidden_header(k) {
            req = req.header(k.as_str(), v.as_str());
        }
    }
    if let Some(cookie) = cookie_header {
        req = req.header(reqwest::header::COOKIE, cookie);
    }
    if let Some(b) = body {
        if matches!(method_upper, "POST" | "PUT" | "DELETE") {
            req = req.body(b.to_string());
        }
    }
    req.send().await.map_err(|e| {
        let pre_connect = e.is_connect();
        let msg = crate::net::err_text(&e);
        let safe_before_request = pre_connect
            || msg.contains("InvalidContentType")
            || msg.contains("corrupt message")
            || msg.contains("handshake")
            || msg.contains("DNS")
            || msg.contains("dns");
        (msg, safe_before_request)
    })
}

struct HostHttpResponse {
    ok: bool,
    status: u16,
    url: String,
    headers: HashMap<String, String>,
    cookies: BTreeMap<String, String>,
    cookie_header: String,
    text: String,
    body_base64: Option<String>,
}

fn parse_fetch_response_type(value: Option<&Value>) -> Result<bool, String> {
    match value {
        None | Some(Value::Null) => Ok(false),
        Some(Value::String(s)) if s == "text" => Ok(false),
        Some(Value::String(s)) if s == "base64" => Ok(true),
        _ => Err("SRC_RUNTIME: fetch responseType only supports text or base64".into()),
    }
}

async fn decode_host_http_response(
    mut resp: reqwest::Response,
    final_url: String,
    max_response_bytes: usize,
    as_base64: bool,
    cookies: BTreeMap<String, String>,
) -> Result<HostHttpResponse, String> {
    let status = resp.status().as_u16();
    let mut resp_headers = HashMap::with_capacity(resp.headers().len());
    for (k, v) in resp.headers() {
        let name = k.as_str().to_ascii_lowercase();
        if name == "set-cookie" {
            continue;
        }
        if let Ok(val) = v.to_str() {
            resp_headers.insert(name, val.to_string());
        }
    }

    let initial_cap = resp
        .content_length()
        .and_then(|n| usize::try_from(n).ok())
        .map(|n| n.min(max_response_bytes))
        .unwrap_or(0);
    let mut bytes = Vec::with_capacity(initial_cap);
    while let Some(chunk) = resp.chunk().await.map_err(|e| crate::net::err_text(&e))? {
        if bytes.len() + chunk.len() > max_response_bytes {
            return Err(format!("SRC_PARSE_BODY_LIMIT:{}", max_response_bytes / 1024));
        }
        bytes.extend_from_slice(&chunk);
    }

    let (text, body_base64) = if as_base64 {
        (String::new(), Some(B64_STD.encode(&bytes)))
    } else {
        let text = match String::from_utf8(bytes) {
            Ok(s) => s,
            Err(e) => String::from_utf8_lossy(e.as_bytes()).into_owned(),
        };
        (text, None)
    };
    let cookie_header = format_cookie_header(&cookies).unwrap_or_default();
    Ok(HostHttpResponse {
        ok: (200..300).contains(&status),
        status,
        url: final_url,
        headers: resp_headers,
        cookies,
        cookie_header,
        text,
        body_base64,
    })
}

#[allow(clippy::too_many_arguments)]
async fn host_http_request_raw(
    method: &str,
    raw_url: &str,
    headers: &HashMap<String, String>,
    body: Option<&str>,
    allowed_origins: Option<&[String]>,
    cookie_origins: &[String],
    initial_cookies: BTreeMap<String, String>,
    follow_redirects: bool,
    max_request_body_bytes: usize,
    max_response_bytes: usize,
    timeout_secs: u64,
    as_base64: bool,
) -> Result<HostHttpResponse, String> {
    let method_upper = method.trim().to_ascii_uppercase();
    if !matches!(method_upper.as_str(), "GET" | "POST" | "HEAD" | "PUT" | "DELETE") {
        return Err(format!("SRC_RUNTIME: unsupported HTTP method: {method_upper}"));
    }
    if let Some(b) = body {
        if b.len() > max_request_body_bytes {
            return Err(format!(
                "SRC_RUNTIME: request body exceeds {} KB limit",
                max_request_body_bytes / 1024
            ));
        }
    }

    let mut current = crate::network_policy::parse_target(raw_url)?;
    if current.scheme() != "https" && crate::network_policy::strict_security() {
        return Err("SEC_POLICY_HTTPS_ONLY".into());
    }
    if let Some(origins) = allowed_origins {
        if !origin_allowed(&current, origins) {
            return Err(format!(
                "SEC_POLICY_ALLOWLIST:{}",
                current.host_str().unwrap_or("")
            ));
        }
    }

    let strict = crate::network_policy::strict_security();
    let initial_origin = origin_string(&current);
    let mut hop_cookies_allowed =
        !cookie_origins.is_empty() && origin_allowed(&current, cookie_origins);
    let mut active_cookies = if hop_cookies_allowed {
        initial_cookies
    } else {
        BTreeMap::new()
    };
    let mut collected_cookies = BTreeMap::new();
    let mut active_method = method_upper;
    let mut active_body = body.map(str::to_owned);
    let mut active_headers = headers.clone();
    let timeout = Duration::from_secs(timeout_secs.clamp(2, 60));
    for hop in 0..=MAX_REDIRECTS {
        let host = current
            .host_str()
            .ok_or_else(|| "SRC_RUNTIME: URL missing host".to_string())?
            .to_string();
        if current.scheme() != "https" && strict {
            return Err("SEC_POLICY_HTTPS_ONLY".into());
        }
        let is_idempotent = matches!(active_method.as_str(), "GET" | "HEAD");
        let cookie_hdr = if hop_cookies_allowed {
            format_cookie_header(&active_cookies)
        } else {
            None
        };
        let proxy_active = crate::net::proxy_active(&current);
        let use_public_dns = !proxy_active && crate::net::prefers_public_dns(&host);
        let resp = match send_host_attempt(
            &active_method,
            &current,
            &active_headers,
            active_body.as_deref(),
            cookie_hdr.as_deref(),
            timeout,
            use_public_dns,
        )
        .await
        {
            Ok(r) => {
                if use_public_dns {
                    crate::net::mark_public_dns(&host, true);
                }
                r
            }
            Err((first_err, safe_pre_connect)) => {
                if use_public_dns {
                    crate::net::mark_public_dns(&host, false);
                }
                crate::net::heal_client(&first_err);
                let can_fallback = !proxy_active
                    && crate::media_dns::eligible(&current, &first_err)
                    && (is_idempotent || safe_pre_connect);
                if can_fallback {
                    let retry_public = !use_public_dns;
                    match send_host_attempt(
                        &active_method,
                        &current,
                        &active_headers,
                        active_body.as_deref(),
                        cookie_hdr.as_deref(),
                        timeout,
                        retry_public,
                    )
                    .await
                    {
                        Ok(r) => {
                            if retry_public {
                                crate::net::mark_public_dns(&host, true);
                            }
                            r
                        }
                        Err((retry_err, _)) => {
                            if retry_public {
                                crate::net::mark_public_dns(&host, false);
                            }
                            if retry_public
                                && (retry_err.contains("NET_DNS_DOH")
                                    || retry_err.contains("备用 DNS"))
                            {
                                return Err(first_err);
                            }
                            return Err(retry_err);
                        }
                    }
                } else {
                    return Err(first_err);
                }
            }
        };
        if hop_cookies_allowed {
            extract_set_cookies(resp.headers(), &mut collected_cookies, &mut active_cookies);
        }
        let status = resp.status().as_u16();
        if matches!(status, 301 | 302 | 303 | 307 | 308) {
            if !follow_redirects {
                return decode_host_http_response(
                    resp,
                    current.into(),
                    max_response_bytes,
                    as_base64,
                    collected_cookies,
                )
                .await;
            }
            if hop == MAX_REDIRECTS {
                return Err("NET_REDIRECT_LIMIT".into());
            }
            let loc = resp
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|v| v.to_str().ok())
                .ok_or_else(|| "NET_REDIRECT_MISSING_LOCATION".to_string())?;
            let next = crate::network_policy::redirect_target(&current, loc)?;
            if let Some(origins) = allowed_origins {
                if !origin_allowed(&next, origins) {
                    return Err(format!(
                        "NET_REDIRECT_CROSS_ORIGIN:{}",
                        next.host_str().unwrap_or("")
                    ));
                }
            }
            apply_redirect_hop(
                status,
                &initial_origin,
                &next,
                &mut hop_cookies_allowed,
                &mut active_cookies,
                &mut active_method,
                &mut active_body,
                &mut active_headers,
            );
            current = next;
            continue;
        }

        return decode_host_http_response(
            resp,
            current.into(),
            max_response_bytes,
            as_base64,
            collected_cookies,
        )
        .await;
    }
    Err("NET_REDIRECT_ABORTED".into())
}

/// Strictly validated HTTP fetch shared by `host.fetch` and `source_import` / `source_check_update`.
pub(crate) async fn host_http_request(
    method: &str,
    raw_url: &str,
    headers: &HashMap<String, String>,
    body: Option<&str>,
    allowed_origins: Option<&[String]>,
    max_response_bytes: usize,
    timeout_secs: u64,
) -> Result<Value, String> {
    host_http_request_with_body_limit(
        method,
        raw_url,
        headers,
        body,
        allowed_origins,
        MAX_REQUEST_BODY_BYTES + 4096,
        max_response_bytes,
        timeout_secs,
    )
    .await
}

/// Host-internal HTTP fetch with an explicit request body limit (used by short-link upload
/// without loosening plugin `host.fetch`'s `MAX_REQUEST_BODY_BYTES`).
#[allow(clippy::too_many_arguments)]
pub(crate) async fn host_http_request_with_body_limit(
    method: &str,
    raw_url: &str,
    headers: &HashMap<String, String>,
    body: Option<&str>,
    allowed_origins: Option<&[String]>,
    max_request_body_bytes: usize,
    max_response_bytes: usize,
    timeout_secs: u64,
) -> Result<Value, String> {
    let resp = host_http_request_raw(
        method,
        raw_url,
        headers,
        body,
        allowed_origins,
        &[],
        BTreeMap::new(),
        true,
        max_request_body_bytes,
        max_response_bytes,
        timeout_secs,
        false,
    )
    .await?;
    let mut resp_headers = serde_json::Map::with_capacity(resp.headers.len());
    for (k, v) in resp.headers {
        resp_headers.insert(k, Value::String(v));
    }
    Ok(json!({
        "ok": resp.ok,
        "status": resp.status,
        "url": resp.url,
        "headers": resp_headers,
        "text": resp.text,
    }))
}

fn fast_html_hash(bytes: &[u8]) -> (u64, u64) {
    const K1: u64 = 0x517c_c1b7_2722_0a95;
    const K2: u64 = 0x9e37_79b9_7f4a_7c15;
    let mut h1 = (bytes.len() as u64).wrapping_mul(K1) ^ 0xcbf2_9ce4_8422_2325;
    let mut h2 = (bytes.len() as u64).wrapping_mul(K2) ^ 0x8422_2325_cbf2_9ce4;
    let mut chunks = bytes.chunks_exact(8);
    for chunk in &mut chunks {
        let w = u64::from_le_bytes([
            chunk[0], chunk[1], chunk[2], chunk[3], chunk[4], chunk[5], chunk[6], chunk[7],
        ]);
        h1 = (h1.rotate_left(5) ^ w).wrapping_mul(K1);
        h2 = (h2.rotate_left(13) ^ w.wrapping_add(K2)).wrapping_mul(K2);
    }
    let rem = chunks.remainder();
    if !rem.is_empty() {
        let mut tail = [0u8; 8];
        tail[..rem.len()].copy_from_slice(rem);
        let w = u64::from_le_bytes(tail);
        h1 = (h1.rotate_left(5) ^ w).wrapping_mul(K1);
        h2 = (h2.rotate_left(13) ^ w.wrapping_add(K2)).wrapping_mul(K2);
    }
    h1 ^= h1 >> 33;
    h2 ^= h2 >> 29;
    (h1, h2)
}

struct HtmlDocCache {
    entries: Vec<((u64, u64), usize, Rc<Document>)>,
    total_bytes: usize,
}

impl HtmlDocCache {
    fn new() -> Self {
        Self {
            entries: Vec::new(),
            total_bytes: 0,
        }
    }

    fn get_or_parse(&mut self, html: &str) -> Rc<Document> {
        let hash = fast_html_hash(html.as_bytes());
        let bytes = html.len();
        if let Some(idx) = self
            .entries
            .iter()
            .position(|(h, len, _)| *h == hash && *len == bytes)
        {
            let entry = self.entries.remove(idx);
            self.entries.push(entry);
            return Rc::clone(&self.entries[self.entries.len() - 1].2);
        }
        while !self.entries.is_empty()
            && (self.entries.len() >= MAX_CACHED_HTML_DOCS
                || self.total_bytes.saturating_add(bytes) > MAX_CACHED_HTML_TOTAL_BYTES)
        {
            let (_, evicted_bytes, _) = self.entries.remove(0);
            self.total_bytes = self.total_bytes.saturating_sub(evicted_bytes);
        }
        let doc = Rc::new(Document::from(html));
        self.total_bytes = self.total_bytes.saturating_add(bytes);
        self.entries.push((hash, bytes, Rc::clone(&doc)));
        doc
    }
}

fn host_error_obj<'js>(ctx: &Ctx<'js>, err: String) -> rquickjs::Result<rquickjs::Value<'js>> {
    let obj = Object::new(ctx.clone())?;
    obj.set("__hostError", err)?;
    Ok(obj.into_value())
}

fn run_html_query_js<'js>(
    ctx: &Ctx<'js>,
    cache: &RefCell<HtmlDocCache>,
    html: &str,
    selector: &str,
) -> rquickjs::Result<rquickjs::Value<'js>> {
    if html.len() > MAX_HTML_BYTES {
        return host_error_obj(ctx, "SRC_PARSE_HTML_LIMIT".into());
    }
    if selector.trim().is_empty() || selector.len() > 256 {
        return host_error_obj(ctx, "SRC_RUNTIME: invalid CSS selector".into());
    }
    let doc = cache.borrow_mut().get_or_parse(html);
    let arr = Array::new(ctx.clone())?;
    let mut lazy_indices: Vec<usize> = Vec::new();
    let mut lazy_node_ids: Vec<NodeId> = Vec::new();
    for (idx, node) in doc.select(selector).iter().take(MAX_HTML_RESULTS).enumerate() {
        let item = Object::new(ctx.clone())?;
        let attrs = Object::new(ctx.clone())?;
        let mut lazy_id = None;
        if let Some(el) = node.nodes().first() {
            for attr in el.attrs() {
                attrs.set(&*attr.name.local, &*attr.value)?;
            }
            if el.children_it(false).next().is_some() {
                lazy_id = Some(el.id);
            }
        }
        item.set("text", &*node.text())?;
        item.set("html", "")?;
        item.set("attrs", attrs)?;
        if let Some(node_id) = lazy_id {
            lazy_indices.push(idx);
            lazy_node_ids.push(node_id);
        }
        arr.set(idx, item)?;
    }
    if lazy_node_ids.is_empty() {
        return Ok(arr.into_value());
    }
    let indices_arr = Array::new(ctx.clone())?;
    for (slot, item_idx) in lazy_indices.into_iter().enumerate() {
        indices_arr.set(slot, item_idx as u32)?;
    }
    let doc_for_reader = Rc::clone(&doc);
    let read_html = Function::new(ctx.clone(), move |slot: usize| -> String {
        lazy_node_ids
            .get(slot)
            .map(|&id| NodeRef::new(id, &doc_for_reader.tree).inner_html().to_string())
            .unwrap_or_default()
    })?;
    let wrapper = Object::new(ctx.clone())?;
    wrapper.set("__lazyHtmlItems", arr)?;
    wrapper.set("__lazyHtmlIndices", indices_arr)?;
    wrapper.set("__lazyHtmlRead", read_html)?;
    Ok(wrapper.into_value())
}

fn make_fetch_fn<'js>(
    ctx: Ctx<'js>,
    fetch_origins: Rc<Vec<String>>,
    cookie_origins: Rc<Vec<String>>,
    fetch_handle: tokio::runtime::Handle,
    deadline: Instant,
    cancel_flag: Arc<AtomicBool>,
    cancel_notify: Arc<tokio::sync::Notify>,
) -> rquickjs::Result<Function<'js>> {
    Function::new(
        ctx,
        move |ctx: Ctx<'js>, req_json: String| -> rquickjs::Result<rquickjs::Value<'js>> {
            if cancel_flag.load(Ordering::Acquire) {
                return host_error_obj(&ctx, "NET_TIMEOUT".to_string());
            }
            let parsed: Value = match serde_json::from_str(&req_json) {
                Ok(v) => v,
                Err(e) => return host_error_obj(&ctx, format!("SRC_RUNTIME: invalid fetch options: {e}")),
            };
            let url = parsed.get("url").and_then(Value::as_str).unwrap_or("");
            let method = parsed.get("method").and_then(Value::as_str).unwrap_or("GET");
            let body = parsed.get("body").and_then(Value::as_str);
            let timeout_ms = parsed.get("timeoutMs").and_then(Value::as_u64).unwrap_or(10_000);
            let as_base64 = match parse_fetch_response_type(parsed.get("responseType")) {
                Ok(flag) => flag,
                Err(e) => return host_error_obj(&ctx, e),
            };
            let follow_redirects = match parse_fetch_redirect_mode(parsed.get("redirect")) {
                Ok(flag) => flag,
                Err(e) => return host_error_obj(&ctx, e),
            };
            let mut headers = HashMap::new();
            if let Some(obj) = parsed.get("headers").and_then(Value::as_object) {
                for (k, v) in obj {
                    if let Some(s) = v.as_str() {
                        headers.insert(k.clone(), s.to_string());
                    }
                }
            }
            let request_cookies = match parse_request_cookies(&headers, parsed.get("cookies")) {
                Ok(map) => map,
                Err(e) => return host_error_obj(&ctx, e),
            };
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() || cancel_flag.load(Ordering::Acquire) {
                return host_error_obj(&ctx, "NET_TIMEOUT".to_string());
            }
            let req_timeout_secs = (timeout_ms / 1000).clamp(2, 20).min(remaining.as_secs().max(1));
            let origins = fetch_origins.as_slice();
            let request = host_http_request_raw(
                method,
                url,
                &headers,
                body,
                Some(origins),
                cookie_origins.as_slice(),
                request_cookies,
                follow_redirects,
                MAX_REQUEST_BODY_BYTES,
                MAX_RESPONSE_BYTES,
                req_timeout_secs,
                as_base64,
            );
            let result = fetch_handle.block_on(async {
                let notified = cancel_notify.notified();
                tokio::pin!(notified);
                notified.as_mut().enable();
                if cancel_flag.load(Ordering::Acquire) {
                    return Err("NET_TIMEOUT".to_string());
                }
                tokio::select! {
                    biased;
                    _ = &mut notified => Err("NET_TIMEOUT".to_string()),
                    res = tokio::time::timeout(remaining, request) => match res {
                        Ok(r) => r,
                        Err(_) => Err("NET_TIMEOUT".to_string()),
                    }
                }
            });
            match result {
                Ok(resp) => {
                    let obj = Object::new(ctx.clone())?;
                    obj.set("ok", resp.ok)?;
                    obj.set("status", resp.status)?;
                    obj.set("url", resp.url)?;
                    let hdrs = Object::new(ctx.clone())?;
                    for (k, v) in resp.headers {
                        hdrs.set(k, v)?;
                    }
                    obj.set("headers", hdrs)?;
                    let cookies = Object::new(ctx.clone())?;
                    for (k, v) in resp.cookies {
                        cookies.set(k, v)?;
                    }
                    obj.set("cookies", cookies)?;
                    obj.set("cookieHeader", resp.cookie_header)?;
                    obj.set("text", resp.text)?;
                    if let Some(b64) = resp.body_base64 {
                        obj.set("bodyBase64", b64)?;
                    }
                    Ok(obj.into_value())
                }
                Err(e) => host_error_obj(&ctx, e),
            }
        },
    )
}

fn make_html_fn<'js>(
    ctx: Ctx<'js>,
    html_ref: Rc<RefCell<HtmlDocCache>>,
) -> rquickjs::Result<Function<'js>> {
    Function::new(
        ctx,
        move |ctx: Ctx<'js>,
              html: rquickjs::CString<'js>,
              selector: rquickjs::CString<'js>|
              -> rquickjs::Result<rquickjs::Value<'js>> {
            run_html_query_js(&ctx, &html_ref, html.as_str(), selector.as_str())
        },
    )
}

struct CryptoVault {
    next_id: u64,
    keys: HashMap<u64, EphemeralPrivateKey>,
}

impl CryptoVault {
    fn new() -> Self {
        Self {
            next_id: 1,
            keys: HashMap::new(),
        }
    }
}

fn run_crypto_op(vault: &RefCell<CryptoVault>, req: &Value) -> Result<Value, String> {
    let op = req
        .get("op")
        .and_then(Value::as_str)
        .ok_or_else(|| "SRC_RUNTIME: crypto missing op".to_string())?;
    let rng = SystemRandom::new();
    match op {
        "sha256Hex" => {
            let text = req.get("text").and_then(Value::as_str).unwrap_or("");
            let digest = ring::digest::digest(&ring::digest::SHA256, text.as_bytes());
            let mut hex = String::with_capacity(64);
            for b in digest.as_ref() {
                use std::fmt::Write;
                let _ = write!(&mut hex, "{b:02x}");
            }
            Ok(json!({ "hex": hex }))
        }
        "randomBytes" => {
            let len = req
                .get("len")
                .and_then(Value::as_u64)
                .unwrap_or(16)
                .clamp(1, 256) as usize;
            let mut buf = vec![0u8; len];
            rng.fill(&mut buf)
                .map_err(|_| "SRC_RUNTIME: failed to generate random bytes")?;
            Ok(json!({
                "b64": B64_STD.encode(&buf),
                "b64url": B64_URL.encode(&buf),
            }))
        }
        "base64Encode" => {
            let text = req.get("text").and_then(Value::as_str).unwrap_or("");
            Ok(json!({
                "b64": B64_STD.encode(text.as_bytes()),
                "b64url": B64_URL.encode(text.as_bytes()),
            }))
        }
        "base64Decode" => {
            let raw = req.get("b64").and_then(Value::as_str).unwrap_or("");
            let bytes = B64_STD
                .decode(raw.as_bytes())
                .or_else(|_| B64_URL.decode(raw.as_bytes()))
                .map_err(|_| "SRC_RUNTIME: base64 decode failed")?;
            Ok(json!({ "text": String::from_utf8_lossy(&bytes) }))
        }
        "ecdhP256Create" => {
            let mut v = vault.borrow_mut();
            if v.keys.len() >= MAX_EPHEMERAL_KEYS {
                return Err("SRC_RUNTIME: ephemeral key limit exceeded".into());
            }
            let priv_key = EphemeralPrivateKey::generate(&ECDH_P256, &rng)
                .map_err(|_| "SRC_RUNTIME: failed to generate ECDH P-256 key")?;
            let pub_key = priv_key
                .compute_public_key()
                .map_err(|_| "SRC_RUNTIME: failed to export ECDH public key")?;
            let handle = v.next_id;
            v.next_id += 1;
            v.keys.insert(handle, priv_key);
            Ok(json!({
                "handle": handle,
                "publicKeyB64Url": B64_URL.encode(pub_key.as_ref()),
                "publicKeyB64": B64_STD.encode(pub_key.as_ref()),
            }))
        }
        "ecdhP256Derive" => {
            let handle = req
                .get("handle")
                .and_then(Value::as_u64)
                .ok_or_else(|| "SRC_RUNTIME: missing handle".to_string())?;
            let peer_raw = req
                .get("peerPubB64Url")
                .and_then(Value::as_str)
                .ok_or_else(|| "SRC_RUNTIME: missing peerPubB64Url".to_string())?;
            let salt_raw = req
                .get("saltB64Url")
                .and_then(Value::as_str)
                .ok_or_else(|| "SRC_RUNTIME: missing saltB64Url".to_string())?;
            let infos: Vec<String> = req
                .get("infos")
                .and_then(Value::as_array)
                .ok_or_else(|| "SRC_RUNTIME: missing infos array".to_string())?
                .iter()
                .filter_map(|v| v.as_str().map(str::to_string))
                .collect();
            if infos.is_empty() || infos.len() > 8 {
                return Err("SRC_RUNTIME: invalid infos length (expected 1..=8)".into());
            }
            let priv_key = vault
                .borrow_mut()
                .keys
                .remove(&handle)
                .ok_or_else(|| "SRC_RUNTIME: invalid or consumed ECDH handle".to_string())?;
            let peer_bytes = B64_URL
                .decode(peer_raw.as_bytes())
                .or_else(|_| B64_STD.decode(peer_raw.as_bytes()))
                .map_err(|_| "SRC_RUNTIME: invalid peer public key encoding")?;
            let salt_bytes = B64_URL
                .decode(salt_raw.as_bytes())
                .or_else(|_| B64_STD.decode(salt_raw.as_bytes()))
                .map_err(|_| "SRC_RUNTIME: invalid salt encoding")?;
            let peer = UnparsedPublicKey::new(&ECDH_P256, &peer_bytes);
            let derived = agreement::agree_ephemeral(priv_key, &peer, |shared| {
                let prk = hkdf::Salt::new(HKDF_SHA256, &salt_bytes).extract(shared);
                let mut out = Vec::with_capacity(infos.len());
                for info in &infos {
                    let slices = [info.as_bytes()];
                    let okm = prk
                        .expand(&slices, KeyLen(32))
                        .map_err(|_| "SRC_RUNTIME: HKDF expand failed")?;
                    let mut raw = [0u8; 32];
                    okm.fill(&mut raw)
                        .map_err(|_| "SRC_RUNTIME: HKDF key read failed")?;
                    out.push(B64_STD.encode(raw));
                }
                Ok::<Vec<String>, String>(out)
            })
            .map_err(|_| "SRC_RUNTIME: ECDH agreement failed")??;
            Ok(json!({ "keysB64": derived }))
        }
        "aes256GcmEncrypt" => {
            let key_bytes = B64_STD
                .decode(req.get("keyB64").and_then(Value::as_str).unwrap_or(""))
                .map_err(|_| "SRC_RUNTIME: invalid AES key encoding")?;
            let nonce_bytes = B64_STD
                .decode(req.get("nonceB64").and_then(Value::as_str).unwrap_or(""))
                .map_err(|_| "SRC_RUNTIME: invalid nonce encoding")?;
            let nonce_arr: [u8; 12] = nonce_bytes
                .try_into()
                .map_err(|_| "SRC_RUNTIME: AES-GCM nonce must be 12 bytes")?;
            let mut buf = if let Some(b64) = req.get("plaintextB64").and_then(Value::as_str) {
                B64_STD
                    .decode(b64.as_bytes())
                    .map_err(|_| "SRC_RUNTIME: invalid plaintext base64")?
            } else {
                req.get("plaintextUtf8")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .as_bytes()
                    .to_vec()
            };
            let aad = req.get("aadUtf8").and_then(Value::as_str).unwrap_or("");
            let unbound = UnboundKey::new(&AES_256_GCM, &key_bytes)
                .map_err(|_| "SRC_RUNTIME: invalid AES-256 key length")?;
            let key = LessSafeKey::new(unbound);
            key.seal_in_place_append_tag(
                Nonce::assume_unique_for_key(nonce_arr),
                Aad::from(aad.as_bytes()),
                &mut buf,
            )
            .map_err(|_| "SRC_RUNTIME: AES-256-GCM encryption failed")?;
            Ok(json!({
                "ciphertextB64": B64_STD.encode(&buf),
                "ciphertextB64Url": B64_URL.encode(&buf),
            }))
        }
        "aes256GcmDecrypt" => {
            let key_bytes = B64_STD
                .decode(req.get("keyB64").and_then(Value::as_str).unwrap_or(""))
                .map_err(|_| "SRC_RUNTIME: invalid AES key encoding")?;
            let nonce_bytes = B64_STD
                .decode(req.get("nonceB64").and_then(Value::as_str).unwrap_or(""))
                .map_err(|_| "SRC_RUNTIME: invalid nonce encoding")?;
            let nonce_arr: [u8; 12] = nonce_bytes
                .try_into()
                .map_err(|_| "SRC_RUNTIME: AES-GCM nonce must be 12 bytes")?;
            let mut buf = if let Some(b64u) = req.get("ciphertextB64Url").and_then(Value::as_str) {
                B64_URL
                    .decode(b64u.as_bytes())
                    .map_err(|_| "SRC_RUNTIME: invalid ciphertext base64url")?
            } else {
                B64_STD
                    .decode(req.get("ciphertextB64").and_then(Value::as_str).unwrap_or(""))
                    .map_err(|_| "SRC_RUNTIME: invalid ciphertext base64")?
            };
            let aad = req.get("aadUtf8").and_then(Value::as_str).unwrap_or("");
            let unbound = UnboundKey::new(&AES_256_GCM, &key_bytes)
                .map_err(|_| "SRC_RUNTIME: invalid AES-256 key length")?;
            let key = LessSafeKey::new(unbound);
            let plain = key
                .open_in_place(
                    Nonce::assume_unique_for_key(nonce_arr),
                    Aad::from(aad.as_bytes()),
                    &mut buf,
                )
                .map_err(|_| "SRC_RUNTIME: AES-256-GCM decryption failed")?;
            Ok(json!({
                "plaintextB64": B64_STD.encode(&*plain),
                "plaintextUtf8": String::from_utf8_lossy(plain),
            }))
        }
        "hmacSha256" => {
            let key_bytes = B64_STD
                .decode(req.get("keyB64").and_then(Value::as_str).unwrap_or(""))
                .map_err(|_| "SRC_RUNTIME: invalid HMAC key encoding")?;
            let data = if let Some(b64) = req.get("dataB64").and_then(Value::as_str) {
                B64_STD
                    .decode(b64.as_bytes())
                    .map_err(|_| "SRC_RUNTIME: invalid HMAC data encoding")?
            } else {
                req.get("dataUtf8")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .as_bytes()
                    .to_vec()
            };
            let key = hmac::Key::new(hmac::HMAC_SHA256, &key_bytes);
            let tag = hmac::sign(&key, &data);
            let mut hex = String::with_capacity(64);
            for b in tag.as_ref() {
                use std::fmt::Write;
                let _ = write!(&mut hex, "{b:02x}");
            }
            Ok(json!({ "b64": B64_STD.encode(tag.as_ref()), "hex": hex }))
        }
        other => Err(format!("SRC_RUNTIME: unsupported crypto op: {other}")),
    }
}

const HOST_SHIM_JS: &str = r#"
(function() {
  const raw = globalThis.__HOST_BRIDGE__;
  const defineProp = Object.defineProperty;
  const htmlRefs = new WeakMap();
  const wmGet = WeakMap.prototype.get;
  const wmSet = WeakMap.prototype.set;
  const wmDelete = WeakMap.prototype.delete;
  function readLazyHtml() {
    const ref = wmGet.call(htmlRefs, this);
    const val = ref ? ref[0](ref[1]) : "";
    try {
      defineProp(this, "html", {
        value: val,
        writable: true,
        enumerable: true,
        configurable: true,
      });
      wmDelete.call(htmlRefs, this);
    } catch (_) {}
    return val;
  }
  function writeLazyHtml(v) {
    wmDelete.call(htmlRefs, this);
    defineProp(this, "html", {
      value: v,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  const LAZY_HTML_DESC = {
    get: readLazyHtml,
    set: writeLazyHtml,
    enumerable: true,
    configurable: true,
  };
  function unwrapObj(res) {
    if (res && !Array.isArray(res) && res.__hostError) {
      const err = new Error(String(res.__hostError));
      err.__isHostError = true;
      throw err;
    }
    return res;
  }
  function unwrap(jsonStr) {
    return unwrapObj(JSON.parse(jsonStr));
  }
  globalThis.host = Object.freeze({
    info: Object.freeze(JSON.parse(raw.infoJson)),
    auth: Object.freeze({ token: raw.authToken || null }),
    fetch(req) {
      return unwrapObj(raw.fetch(JSON.stringify(req || {})));
    },
    htmlQuery(html, selector) {
      const res = unwrapObj(raw.htmlQuery(String(html ?? ""), String(selector ?? "")));
      if (res && !Array.isArray(res) && res.__lazyHtmlItems) {
        const items = res.__lazyHtmlItems;
        const indices = res.__lazyHtmlIndices;
        const reader = res.__lazyHtmlRead;
        for (let i = 0; i < indices.length; i++) {
          const item = items[indices[i]];
          wmSet.call(htmlRefs, item, [reader, i]);
          defineProp(item, "html", LAZY_HTML_DESC);
        }
        return items;
      }
      return res;
    },
    crypto: Object.freeze({
      sha256Hex(text) { return unwrap(raw.crypto(JSON.stringify({ op: "sha256Hex", text: String(text ?? "") }))).hex; },
      randomBytes(len) { return unwrap(raw.crypto(JSON.stringify({ op: "randomBytes", len: len || 16 }))); },
      base64Encode(text) { return unwrap(raw.crypto(JSON.stringify({ op: "base64Encode", text: String(text ?? "") }))); },
      base64Decode(b64) { return unwrap(raw.crypto(JSON.stringify({ op: "base64Decode", b64: String(b64 ?? "") }))).text; },
      ecdhP256Create() { return unwrap(raw.crypto(JSON.stringify({ op: "ecdhP256Create" }))); },
      ecdhP256Derive(handle, peerPubB64Url, saltB64Url, infos) {
        return unwrap(raw.crypto(JSON.stringify({ op: "ecdhP256Derive", handle, peerPubB64Url, saltB64Url, infos }))).keysB64;
      },
      aes256GcmEncrypt(opts) { return unwrap(raw.crypto(JSON.stringify(Object.assign({ op: "aes256GcmEncrypt" }, opts)))); },
      aes256GcmDecrypt(opts) { return unwrap(raw.crypto(JSON.stringify(Object.assign({ op: "aes256GcmDecrypt" }, opts)))); },
      hmacSha256(opts) { return unwrap(raw.crypto(JSON.stringify(Object.assign({ op: "hmacSha256" }, opts)))); },
    }),
    storage: Object.freeze({
      get(key) {
        const res = unwrap(raw.storageGet(String(key ?? "")));
        return res.value ?? null;
      },
      set(key, val) {
        unwrap(raw.storageSet(String(key ?? ""), val === null || val === undefined ? "" : String(val), val === null || val === undefined));
      },
    }),
  });
  delete globalThis.__HOST_BRIDGE__;
})();
"#;

const INVOKE_SCRIPT_JS: &str = r#"
(function() {
  function encodeError(err) {
    const msg = err && typeof err === "object" && "message" in err
      ? String(err.message ?? "")
      : String(err ?? "");
    const trimmed = msg.trim();
    const status = err && typeof err === "object" && "status" in err
      ? Number(err.status)
      : NaN;
    if (trimmed === "401" || status === 401 || /^HTTP 401\b/.test(trimmed)) {
      return JSON.stringify({ __authError: 401 });
    }
    if (/^HTTP \d{3}\b/.test(trimmed)) {
      return JSON.stringify({ __httpError: trimmed });
    }
    if (err && typeof err === "object" && err.__isHostError) {
      return JSON.stringify({ __hostError: trimmed });
    }
    if (err && typeof err === "object" && (err.code === "APP_ERROR" || err.userFacing === true) && trimmed) {
      return JSON.stringify({ __appError: trimmed });
    }
    const name = err && typeof err === "object" && "name" in err && err.name && err.name !== "Error"
      ? String(err.name) + ": "
      : "";
    return JSON.stringify({ __sourceError: (name + trimmed).trim() || "unknown script error" });
  }
  function encodeValue(val) {
    try {
      const json = JSON.stringify(val === undefined ? null : val);
      return json === undefined ? "null" : json;
    } catch (err) {
      return encodeError(err);
    }
  }
  const src = globalThis.__SOURCE__;
  if (!src || typeof src !== "object") {
    throw new Error("SRC_RUNTIME: source did not export module.exports");
  }
  const method = globalThis.__CALL_METHOD__;
  let fn = src[method];
  let inputJson = globalThis.__CALL_INPUT__;
  if (typeof fn !== "function") {
    const fb = globalThis.__CALL_FALLBACK_METHOD__;
    if (fb && typeof src[fb] === "function") {
      fn = src[fb];
      inputJson = globalThis.__CALL_FALLBACK_INPUT__;
    }
  }
  if (typeof fn !== "function") {
    if (method === "init") {
      globalThis.__CALL_RESULT__ = JSON.stringify({ ok: true });
      return;
    }
    globalThis.__CALL_RESULT__ = JSON.stringify({ __unsupported: true, method });
    return;
  }
  const input = JSON.parse(inputJson);
  try {
    const out = fn.call(src, input, globalThis.host);
    if (out && (typeof out === "object" || typeof out === "function") && typeof out.then === "function") {
      globalThis.__CALL_PENDING__ = true;
      globalThis.__CALL_PROMISE__ = Promise.resolve(out).then(
        function(resolved) {
          globalThis.__CALL_RESULT__ = encodeValue(resolved);
          globalThis.__CALL_PENDING__ = false;
        },
        function(err) {
          globalThis.__CALL_RESULT__ = encodeError(err);
          globalThis.__CALL_PENDING__ = false;
        }
      );
      return;
    }
    globalThis.__CALL_RESULT__ = encodeValue(out);
  } catch (err) {
    globalThis.__CALL_RESULT__ = encodeError(err);
  }
})();
"#;

fn map_runtime_err(msg: String) -> String {
    if msg.contains("interrupted") {
        "SRC_TIMEOUT".to_string()
    } else {
        let first_line = msg.lines().next().unwrap_or(&msg).trim();
        if first_line.starts_with("SRC_RUNTIME:") {
            first_line.to_string()
        } else {
            format!("SRC_RUNTIME: {first_line}")
        }
    }
}

fn sanitize_app_error(raw: &str) -> Option<String> {
    let first_line = raw
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())?;
    let cleaned: String = first_line
        .chars()
        .filter(|c| !c.is_control())
        .take(160)
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty()
        || trimmed.starts_with("@@i18n:")
        || trimmed.starts_with("@@i18n_join:")
    {
        return None;
    }
    Some(trimmed.to_string())
}

/// Execute one method on a QuickJS source package in a bounded, isolated sandbox.
pub async fn invoke_source(
    store: Arc<SourceStore>,
    pkg: impl Into<Arc<SourcePackage>>,
    method: &str,
    input: Value,
    timeout_secs: Option<u64>,
) -> Result<Value, String> {
    invoke_source_with_ctx(store, pkg.into(), method, input, None, None, timeout_secs).await
}

pub async fn invoke_source_with_ctx(
    store: Arc<SourceStore>,
    pkg: Arc<SourcePackage>,
    method: &str,
    input: Value,
    auth_token: Option<String>,
    base_override: Option<String>,
    timeout_secs: Option<u64>,
) -> Result<Value, String> {
    invoke_source_in_scope(
        store, pkg, method, input, None, Some((auth_token, base_override)), timeout_secs, true,
    )
    .await
}

/// One-shot `init()` smoke-check used during bulk bundle imports: runs the exact same
/// QuickJS isolation sandbox without serializing bytecode or thrashing `BYTECODE_CACHE`.
pub(super) async fn invoke_source_init_ephemeral(
    store: Arc<SourceStore>,
    pkg: Arc<SourcePackage>,
    timeout_secs: Option<u64>,
) -> Result<Value, String> {
    invoke_source_in_scope(store, pkg, "init", json!({}), None, None, timeout_secs, false).await
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn invoke_source_with_fallback(
    store: Arc<SourceStore>,
    pkg: Arc<SourcePackage>,
    method: &str,
    input: Value,
    fallback_method: &str,
    fallback_input: Value,
    auth_token: Option<String>,
    base_override: Option<String>,
    timeout_secs: Option<u64>,
) -> Result<Value, String> {
    invoke_source_in_scope(
        store,
        pkg,
        method,
        input,
        Some((fallback_method, fallback_input)),
        Some((auth_token, base_override)),
        timeout_secs,
        true,
    )
    .await
}

/// A check belongs to the installed package, not the currently active line.
pub(super) async fn invoke_source_for_check(
    store: Arc<SourceStore>,
    pkg: Arc<SourcePackage>,
    method: &str,
    input: Value,
) -> Result<Value, String> {
    invoke_source_in_scope(store, pkg, method, input, None, None, Some(12), true).await
}

#[allow(clippy::too_many_arguments)]
async fn invoke_source_in_scope(
    store: Arc<SourceStore>,
    pkg: Arc<SourcePackage>,
    method: &str,
    input: Value,
    fallback: Option<(&str, Value)>,
    line_context: Option<(Option<String>, Option<String>)>,
    timeout_secs: Option<u64>,
    cache_bytecode: bool,
) -> Result<Value, String> {
    let method_owned = method.to_string();
    let input_json = serde_json::to_string(&input)
        .map_err(|e| format!("SRC_RUNTIME: failed to serialize input: {e}"))?;
    let fallback_owned = match fallback {
        Some((fb_method, fb_input)) => {
            let fb_json = serde_json::to_string(&fb_input)
                .map_err(|e| format!("SRC_RUNTIME: failed to serialize fallback input: {e}"))?;
            Some((fb_method.to_string(), fb_json))
        }
        None => None,
    };
    let handle = tokio::runtime::Handle::current();
    let timeout = timeout_secs.unwrap_or(DEFAULT_TIMEOUT_SECS).clamp(1, 20);
    let _permit = tokio::time::timeout(Duration::from_secs(timeout), QUICKJS_SEM.acquire())
        .await
        .map_err(|_| "SRC_TIMEOUT".to_string())?
        .map_err(|_| "SRC_RUNTIME: sandbox semaphore closed".to_string())?;

    let cancel_flag = Arc::new(AtomicBool::new(false));
    let cancel_notify = Arc::new(tokio::sync::Notify::new());
    let _cancel_guard = CancelOnDrop {
        flag: Arc::clone(&cancel_flag),
        notify: Arc::clone(&cancel_notify),
    };

    tokio::task::spawn_blocking(move || {
        if cancel_flag.load(Ordering::Acquire) {
            return Err("SRC_TIMEOUT".to_string());
        }
        let rt = Runtime::new()
            .map_err(|e| format!("SRC_RUNTIME: failed to initialize QuickJS runtime: {e}"))?;
        rt.set_memory_limit(MAX_MEMORY_BYTES);
        rt.set_max_stack_size(MAX_STACK_BYTES);
        let deadline = Instant::now() + Duration::from_secs(timeout);
        let cancel_int = Arc::clone(&cancel_flag);
        rt.set_interrupt_handler(Some(Box::new(move || {
            cancel_int.load(Ordering::Acquire) || Instant::now() >= deadline
        })));

        let ctx = Context::full(&rt)
            .map_err(|e| format!("SRC_RUNTIME: failed to initialize QuickJS context: {e}"))?;
        let mut allowed_origins = pkg.manifest.network.origins.clone();
        let mut cookie_origins = if line_context.is_some() {
            pkg.manifest.network.origins.clone()
        } else {
            Vec::new()
        };
        allowed_origins.extend(pkg.manifest.network.publish_origins.clone());
        let (auth_token, active_line) = match line_context {
            Some((auth_token, base_override)) => {
                let mirrors = crate::lines::trusted_mirrors_snapshot();
                allowed_origins.extend(mirrors.iter().cloned());
                cookie_origins.extend(mirrors);
                let active_line = base_override.unwrap_or_else(crate::net::base);
                if pkg.manifest.capabilities.lines && !active_line.is_empty() {
                    if !allowed_origins.iter().any(|o| o.eq_ignore_ascii_case(&active_line)) {
                        allowed_origins.push(active_line.clone());
                    }
                    if !cookie_origins.iter().any(|o| o.eq_ignore_ascii_case(&active_line)) {
                        cookie_origins.push(active_line.clone());
                    }
                }
                (auth_token, active_line)
            }
            None => (None, String::new()),
        };
        let base_url = if !active_line.is_empty()
            && url::Url::parse(&active_line)
                .ok()
                .is_some_and(|u| origin_allowed(&u, &allowed_origins))
        {
            active_line
        } else {
            pkg.manifest
                .network
                .origins
                .iter()
                .find(|o| !super::manifest::is_wildcard_origin(o))
                .cloned()
                .unwrap_or_default()
        };

        let info_json = json!({
            "sourceId": pkg.manifest.id,
            "name": pkg.manifest.name,
            "version": pkg.manifest.version,
            "baseUrl": base_url,
            "origins": pkg.manifest.network.origins,
            "mediaOrigins": pkg.manifest.network.media_origins,
            "publishOrigins": pkg.manifest.network.publish_origins,
            "limits": {
                "maxHtmlBytes": MAX_HTML_BYTES,
                "maxResponseBytes": MAX_RESPONSE_BYTES,
                "timeoutMs": timeout * 1000,
            }
        })
        .to_string();

        let source_id = pkg.manifest.id.clone();
        let allowed_rc = Rc::new(allowed_origins);
        let cookie_rc = Rc::new(cookie_origins);
        let crypto_vault = Rc::new(RefCell::new(CryptoVault::new()));
        let html_cache = Rc::new(RefCell::new(HtmlDocCache::new()));
        let bc_entry = if cache_bytecode {
            let key = bytecode_cache_key(&pkg);
            let cached = BYTECODE_CACHE
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .get(&key);
            Some((key, cached))
        } else {
            None
        };

        let initial_result: Option<String> = ctx.with(|ctx| -> Result<Option<String>, String> {
            let globals = ctx.globals();
            let bridge = Object::new(ctx.clone())
                .map_err(|e| format!("SRC_RUNTIME: failed to create host bridge: {e}"))?;
            bridge
                .set("infoJson", info_json)
                .map_err(|e| format!("SRC_RUNTIME: failed to set infoJson: {e}"))?;
            bridge
                .set("authToken", auth_token.unwrap_or_default())
                .map_err(|e| format!("SRC_RUNTIME: failed to set authToken: {e}"))?;

            let fetch_fn = make_fetch_fn(
                ctx.clone(),
                Rc::clone(&allowed_rc),
                Rc::clone(&cookie_rc),
                handle.clone(),
                deadline,
                Arc::clone(&cancel_flag),
                Arc::clone(&cancel_notify),
            )
            .map_err(|e| format!("SRC_RUNTIME: failed to create host.fetch: {e}"))?;
            bridge
                .set("fetch", fetch_fn)
                .map_err(|e| format!("SRC_RUNTIME: failed to bind host.fetch: {e}"))?;

            let html_fn = make_html_fn(ctx.clone(), Rc::clone(&html_cache))
                .map_err(|e| format!("SRC_RUNTIME: failed to create host.htmlQuery: {e}"))?;
            bridge
                .set("htmlQuery", html_fn)
                .map_err(|e| format!("SRC_RUNTIME: failed to bind host.htmlQuery: {e}"))?;

            let crypto_ref = Rc::clone(&crypto_vault);
            let crypto_fn = Function::new(ctx.clone(), move |op_json: String| -> String {
                let parsed: Value = match serde_json::from_str(&op_json) {
                    Ok(v) => v,
                    Err(e) => {
                        return json!({ "__hostError": format!("SRC_RUNTIME: invalid crypto arguments: {e}") })
                            .to_string()
                    }
                };
                match run_crypto_op(&crypto_ref, &parsed) {
                    Ok(v) => v.to_string(),
                    Err(e) => json!({ "__hostError": e }).to_string(),
                }
            })
            .map_err(|e| format!("SRC_RUNTIME: failed to create host.crypto: {e}"))?;
            bridge
                .set("crypto", crypto_fn)
                .map_err(|e| format!("SRC_RUNTIME: failed to bind host.crypto: {e}"))?;

            let st_get_store = Arc::clone(&store);
            let st_get_id = source_id.clone();
            let storage_get = Function::new(ctx.clone(), move |key: String| -> String {
                let val = st_get_store.kv_get(&st_get_id, &key);
                json!({ "value": val }).to_string()
            })
            .map_err(|e| format!("SRC_RUNTIME: failed to create host.storage.get: {e}"))?;
            bridge
                .set("storageGet", storage_get)
                .map_err(|e| format!("SRC_RUNTIME: failed to bind storageGet: {e}"))?;

            let st_set_store = Arc::clone(&store);
            let st_set_id = source_id.clone();
            let storage_set = Function::new(
                ctx.clone(),
                move |key: String, val: String, clear: bool| -> String {
                    match st_set_store.kv_set(&st_set_id, &key, (!clear).then_some(val)) {
                        Ok(()) => json!({ "ok": true }).to_string(),
                        Err(e) => json!({ "__hostError": e }).to_string(),
                    }
                },
            )
            .map_err(|e| format!("SRC_RUNTIME: failed to create host.storage.set: {e}"))?;
            bridge
                .set("storageSet", storage_set)
                .map_err(|e| format!("SRC_RUNTIME: failed to bind storageSet: {e}"))?;

            globals
                .set("__HOST_BRIDGE__", bridge)
                .map_err(|e| format!("SRC_RUNTIME: failed to inject host bridge: {e}"))?;

            eval_cached_module(&ctx, "host_shim.js", HOST_SHIM_JS, &HOST_SHIM_BC)
                .catch(&ctx)
                .map_err(|e| format!("SRC_RUNTIME: failed to initialize host shim: {e}"))?;

            // Load source.js inside a CommonJS-like module wrapper, reusing cached QuickJS bytecode
            // per `(source_id, version, code_sha256)` while always executing inside this fresh Context.
            let map_load_err = |e: CaughtError<'_>| -> String {
                let msg = e.to_string();
                if msg.contains("interrupted") {
                    "SRC_TIMEOUT".to_string()
                } else {
                    format!("SRC_RUNTIME: failed to load source script: {e}")
                }
            };
            let module = match bc_entry {
                Some((_, Some(ref bc))) => {
                    // SAFETY: `bc` was serialized in-process by `Module::write` on the same QuickJS build.
                    match unsafe { Module::load(ctx.clone(), bc) }.catch(&ctx) {
                        Ok(loaded) => loaded,
                        Err(_) => Module::declare(ctx.clone(), "source.js", wrap_source_script(&pkg.code))
                            .catch(&ctx)
                            .map_err(map_load_err)?,
                    }
                }
                Some((bc_key, None)) => {
                    let declared = Module::declare(ctx.clone(), "source.js", wrap_source_script(&pkg.code))
                        .catch(&ctx)
                        .map_err(map_load_err)?;
                    if let Ok(bytes) = declared.write(WriteOptions::default()) {
                        let len = bytes.len();
                        BYTECODE_CACHE
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .insert(bc_key, Arc::new(bytes), len);
                    }
                    declared
                }
                None => Module::declare(ctx.clone(), "source.js", wrap_source_script(&pkg.code))
                    .catch(&ctx)
                    .map_err(map_load_err)?,
            };
            let (_, promise) = module.eval().catch(&ctx).map_err(map_load_err)?;
            promise.finish::<()>().catch(&ctx).map_err(map_load_err)?;

            globals
                .set("__CALL_METHOD__", method_owned)
                .map_err(|e| format!("SRC_RUNTIME: failed to set call method: {e}"))?;
            globals
                .set("__CALL_INPUT__", input_json)
                .map_err(|e| format!("SRC_RUNTIME: failed to set call input: {e}"))?;
            if let Some((fb_method, fb_input_json)) = fallback_owned {
                globals
                    .set("__CALL_FALLBACK_METHOD__", fb_method)
                    .map_err(|e| format!("SRC_RUNTIME: failed to set fallback method: {e}"))?;
                globals
                    .set("__CALL_FALLBACK_INPUT__", fb_input_json)
                    .map_err(|e| format!("SRC_RUNTIME: failed to set fallback input: {e}"))?;
            }

            eval_cached_module(&ctx, "invoke.js", INVOKE_SCRIPT_JS, &INVOKE_SCRIPT_BC)
                .catch(&ctx)
                .map_err(|e| map_runtime_err(e.to_string()))?;

            if let Some(json_str) = globals
                .get::<_, Option<String>>("__CALL_RESULT__")
                .map_err(|e| format!("SRC_RUNTIME: failed to read source result: {e}"))?
            {
                return Ok(Some(json_str));
            }
            if globals
                .get::<_, Option<bool>>("__CALL_PENDING__")
                .ok()
                .flatten()
                == Some(true)
            {
                return Ok(None);
            }
            Err("SRC_RUNTIME: failed to read source result".to_string())
        })?;

        let result_json = match initial_result {
            Some(json_str) => json_str,
            None => {
                loop {
                    if cancel_flag.load(Ordering::Acquire) || Instant::now() >= deadline {
                        return Err("SRC_TIMEOUT".to_string());
                    }
                    match rt.execute_pending_job() {
                        Ok(true) => continue,
                        Ok(false) => break,
                        Err(job_err) => {
                            let msg = job_err.0.with(|ectx| {
                                CaughtError::from_error(&ectx, rquickjs::Error::Exception)
                                    .to_string()
                            });
                            return Err(map_runtime_err(msg));
                        }
                    }
                }
                ctx.with(|ctx| -> Result<String, String> {
                    match ctx.globals().get::<_, Option<String>>("__CALL_RESULT__") {
                        Ok(Some(json_str)) => Ok(json_str),
                        Ok(None) => {
                            if cancel_flag.load(Ordering::Acquire) || Instant::now() >= deadline {
                                Err("SRC_TIMEOUT".to_string())
                            } else {
                                Err("SRC_RUNTIME: async method returned an unresolved Promise"
                                    .to_string())
                            }
                        }
                        Err(e) => Err(format!("SRC_RUNTIME: failed to read source result: {e}")),
                    }
                })?
            }
        };

        let parsed: Value = serde_json::from_str(&result_json)
            .map_err(|e| format!("SRC_PARSE_JSON:{e}"))?;
        if parsed.get("__authError").and_then(Value::as_u64) == Some(401) {
            return Err("401".to_string());
        }
        if let Some(http_err) = parsed.get("__httpError").and_then(Value::as_str) {
            return Err(http_err.to_string());
        }
        if let Some(host_err) = parsed.get("__hostError").and_then(Value::as_str) {
            return Err(host_err.to_string());
        }
        if let Some(app_err) = parsed.get("__appError").and_then(Value::as_str) {
            if let Some(clean) = sanitize_app_error(app_err) {
                return Err(clean);
            }
            return Err(format!("SRC_RUNTIME: {app_err}"));
        }
        if let Some(source_err) = parsed.get("__sourceError").and_then(Value::as_str) {
            if source_err.contains("interrupted")
                && (cancel_flag.load(Ordering::Acquire) || Instant::now() >= deadline)
            {
                return Err("SRC_TIMEOUT".to_string());
            }
            if source_err.starts_with("SRC_PARSE")
                || source_err.starts_with("error.maccms")
                || source_err.starts_with("@@i18n:[\"error.maccms")
            {
                return Err(source_err.to_string());
            }
            return Err(format!("SRC_RUNTIME: {source_err}"));
        }
        if parsed.get("__unsupported").and_then(Value::as_bool) == Some(true) {
            return Err(format!(
                "SRC_UNSUPPORTED:{}",
                parsed.get("method").and_then(Value::as_str).unwrap_or("unknown")
            ));
        }
        Ok(parsed)
    })
    .await
    .map_err(|e| format!("SRC_RUNTIME: sandbox thread failed: {e}"))?
}

#[cfg(test)]
mod fetch_base64_tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    #[tokio::test]
    async fn host_fetch_base64_encodes_raw_binary_bytes() {
        let png_bytes: Vec<u8> = vec![0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0x00, 0xfe];
        let server_bytes = png_bytes.clone();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut req_buf = [0u8; 512];
            let _ = sock.read(&mut req_buf).await;
            let header = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: image/png\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                server_bytes.len()
            );
            sock.write_all(header.as_bytes()).await.unwrap();
            sock.write_all(&server_bytes).await.unwrap();
        });

        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let resp = client.get(format!("http://{addr}/captcha.png")).send().await.unwrap();
        let out = decode_host_http_response(
            resp,
            format!("http://{addr}/captcha.png"),
            MAX_RESPONSE_BYTES,
            true,
            BTreeMap::new(),
        )
        .await
        .unwrap();
        server.await.unwrap();

        assert!(out.ok);
        assert_eq!(out.status, 200);
        assert_eq!(out.text, "");
        assert!(out.cookies.is_empty());
        assert_eq!(out.cookie_header, "");
        let b64 = out.body_base64.expect("base64 mode should populate body_base64");
        assert_eq!(B64_STD.decode(b64.as_bytes()).unwrap(), png_bytes);
        assert_eq!(parse_fetch_response_type(None).unwrap(), false);
        assert_eq!(parse_fetch_response_type(Some(&json!("text"))).unwrap(), false);
        assert_eq!(parse_fetch_response_type(Some(&json!("base64"))).unwrap(), true);
        assert!(parse_fetch_response_type(Some(&json!("arraybuffer"))).is_err());
    }

    #[tokio::test]
    async fn host_fetch_cookies_redirects_and_app_error_contract() {
        // 1. Request cookie parsing: merge headers.Cookie + req.cookies, null/empty delete, injection guards.
        let mut hdrs = HashMap::new();
        hdrs.insert("Cookie".into(), "old=1; sid=aaa=bbb".into());
        let merged = parse_request_cookies(
            &hdrs,
            Some(&json!({ "old": null, "sid": "next", "lang": "zh-CN" })),
        )
        .unwrap();
        assert_eq!(merged.get("old"), None);
        assert_eq!(merged.get("sid").map(String::as_str), Some("next"));
        assert_eq!(merged.get("lang").map(String::as_str), Some("zh-CN"));
        assert_eq!(format_cookie_header(&merged).as_deref(), Some("lang=zh-CN; sid=next"));

        assert!(parse_request_cookies(&HashMap::new(), Some(&json!({ "bad;name": "1" }))).is_err());
        assert!(parse_request_cookies(&HashMap::new(), Some(&json!({ "sid": "a\r\nb" }))).is_err());
        assert!(parse_request_cookies(&HashMap::new(), Some(&json!({ "sid": "a;b" }))).is_err());
        assert!(parse_fetch_redirect_mode(None).unwrap());
        assert!(parse_fetch_redirect_mode(Some(&json!("follow"))).unwrap());
        assert!(!parse_fetch_redirect_mode(Some(&json!("manual"))).unwrap());
        assert!(parse_fetch_redirect_mode(Some(&json!("error"))).is_err());

        // 2. Response Set-Cookie extraction (multiple headers, '=' in value, Max-Age=0 clear, headers stripped).
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut req_buf = [0u8; 512];
            let _ = sock.read(&mut req_buf).await;
            let raw = concat!(
                "HTTP/1.1 200 OK\r\n",
                "Content-Type: application/json\r\n",
                "Set-Cookie: session_id=abc==123; Path=/; HttpOnly; Secure; SameSite=Lax\r\n",
                "Set-Cookie: stale=old; Path=/; Max-Age=0\r\n",
                "Set-Cookie: csrf=tok1; Path=/\r\n",
                "Content-Length: 11\r\n",
                "Connection: close\r\n\r\n",
                "{\"ok\":true}"
            );
            sock.write_all(raw.as_bytes()).await.unwrap();
        });
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let resp = client.get(format!("http://{addr}/login")).send().await.unwrap();
        let mut collected = BTreeMap::new();
        let mut active = BTreeMap::from([("stale".into(), "old".into())]);
        extract_set_cookies(resp.headers(), &mut collected, &mut active);
        let out = decode_host_http_response(
            resp,
            format!("http://{addr}/login"),
            MAX_RESPONSE_BYTES,
            false,
            collected,
        )
        .await
        .unwrap();
        server.await.unwrap();

        assert!(!out.headers.contains_key("set-cookie"));
        assert_eq!(out.cookies.get("session_id").map(String::as_str), Some("abc==123"));
        assert_eq!(out.cookies.get("csrf").map(String::as_str), Some("tok1"));
        assert_eq!(out.cookies.get("stale").map(String::as_str), Some(""));
        assert_eq!(active.get("stale"), None);
        assert_eq!(out.cookie_header, "csrf=tok1; session_id=abc==123");

        // 3. Redirect hop security: same-origin POST->302->GET keeps cookies; cross-origin strips Cookie + Authorization.
        let origin_a = "https://a.example";
        let same_next = url::Url::parse("https://a.example/me").unwrap();
        let cross_next = url::Url::parse("https://b.example/me").unwrap();
        let mut allow_ck = true;
        let mut active_ck = BTreeMap::from([("sid".into(), "s1".into())]);
        let mut method = "POST".to_string();
        let mut body = Some("{\"a\":1}".to_string());
        let mut req_hdrs = HashMap::from([
            ("Authorization".into(), "Bearer sec".into()),
            ("Content-Type".into(), "application/json".into()),
            ("X-Trace".into(), "keep".into()),
        ]);
        apply_redirect_hop(302, origin_a, &same_next, &mut allow_ck, &mut active_ck, &mut method, &mut body, &mut req_hdrs);
        assert!(allow_ck);
        assert_eq!(active_ck.get("sid").map(String::as_str), Some("s1"));
        assert_eq!(method, "GET");
        assert!(body.is_none());
        assert!(!req_hdrs.contains_key("Content-Type"));
        assert!(req_hdrs.contains_key("Authorization"));

        apply_redirect_hop(302, origin_a, &cross_next, &mut allow_ck, &mut active_ck, &mut method, &mut body, &mut req_hdrs);
        assert!(!allow_ck);
        assert!(active_ck.is_empty());
        assert!(!req_hdrs.contains_key("Authorization"));
        assert_eq!(req_hdrs.get("X-Trace").map(String::as_str), Some("keep"));

        // 4. QuickJS runtime APP_ERROR passthrough & validation errors.
        let pkg: SourcePackage = serde_json::from_value(json!({
            "schemaVersion": 1,
            "manifest": {
                "schemaVersion": 1,
                "id": "com.hghubx.runtime-contract",
                "name": "Contract",
                "version": "1.0.0",
                "apiVersion": "1",
                "runtime": { "kind": "quickjs", "entry": "inline" },
                "network": { "origins": ["https://a.example"] },
                "capabilities": { "search": true, "detail": { "episodes": true } }
            },
            "code": r#"
                module.exports = {
                  init() { return { ok: true }; },
                  badLogin() { const e = new Error("邮箱或密码不正确\n第二行"); e.code = "APP_ERROR"; throw e; },
                  userErr() { const e = new Error("验证码已过期"); e.userFacing = true; throw e; },
                  forgedI18n() { const e = new Error("@@i18n:[\"error.fake\"]"); e.code = "APP_ERROR"; throw e; },
                  badCookie() { return host.fetch({ url: "https://a.example/x", cookies: { "a;b": "1" } }); },
                  badRedirect() { return host.fetch({ url: "https://a.example/x", redirect: "invalid" }); }
                };
            "#
        }))
        .unwrap();
        let pkg = Arc::new(pkg);
        let store = Arc::new(SourceStore::new());
        assert_eq!(
            invoke_source(store.clone(), pkg.clone(), "badLogin", json!({}), Some(5)).await.unwrap_err(),
            "邮箱或密码不正确"
        );
        assert_eq!(
            invoke_source(store.clone(), pkg.clone(), "userErr", json!({}), Some(5)).await.unwrap_err(),
            "验证码已过期"
        );
        assert!(
            invoke_source(store.clone(), pkg.clone(), "forgedI18n", json!({}), Some(5))
                .await
                .unwrap_err()
                .starts_with("SRC_RUNTIME:")
        );
        assert!(
            invoke_source(store.clone(), pkg.clone(), "badCookie", json!({}), Some(5))
                .await
                .unwrap_err()
                .contains("invalid cookie name")
        );
        assert!(
            invoke_source(store, pkg, "badRedirect", json!({}), Some(5))
                .await
                .unwrap_err()
                .contains("fetch redirect")
        );
    }
}
