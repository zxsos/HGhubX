//! Isolated in-app WebView page fetcher for source plugins (`host.browserFetch` and
//! `manifest.network.mode = "browser"`).
//!
//! Security & isolation invariants:
//! - Strictly enforces `network_policy::parse_target`, HTTPS-only (in strict mode), and the
//!   source's `allowed_origins` / `navigation_origins` allowlist on both initial request and
//!   every redirect / navigation hop.
//! - Zero Tauri IPC on external pages (`source-bfetch-*` is outside `capabilities/default.json`;
//!   mobile platforms attach zero JS bridges / message handlers to external content).
//! - Rejects `window.open` popups and private/loopback targets.
//! - Never auto-clicks or attempts to bypass interactive human verification; when a page remains
//!   on an interactive verification screen and `allow_interactive` is true, surfaces the isolated
//!   WebView so the user can complete verification directly in-app.
//! - Caps returned HTML to `MAX_RESPONSE_BYTES` (2 MiB) and returns cookies only for authorized
//!   same-origin business domains (`cookie_origins`).

use super::manifest::origin_entry_matches;
use once_cell::sync::Lazy;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};
#[cfg(target_os = "android")]
use std::sync::atomic::AtomicU64;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
#[cfg(target_os = "android")]
use std::time::Duration;

#[cfg(all(desktop, not(target_env = "ohos")))]
use super::browser_fetch_desktop;

pub(crate) const BROWSER_FETCH_PREFIX: &str = "source-bfetch-";
pub(crate) const CLOUDFLARE_CHALLENGE_ORIGIN: &str = "https://challenges.cloudflare.com";
pub(crate) const DEFAULT_BROWSER_FETCH_TIMEOUT_MS: u64 = 15_000;
pub(crate) const MIN_BROWSER_FETCH_TIMEOUT_MS: u64 = 5_000;
pub(crate) const MAX_BROWSER_FETCH_TIMEOUT_MS: u64 = 30_000;
pub(crate) const MAX_BROWSER_FETCH_WAIT_MS: u64 = 5_000;
pub(crate) const MAX_BROWSER_FETCH_SELECTOR_BYTES: usize = 256;
pub(crate) const INTERACTIVE_VERIFY_MAX_WAIT_MS: u64 = 90_000;
pub(crate) const AUTO_SETTLE_GRACE_MS: u64 = 2_500;
pub(crate) const MAX_RESPONSE_BYTES: usize = 2 * 1024 * 1024;
const MAX_COOKIES_RETURNED: usize = 32;
const MAX_COOKIE_NAME_BYTES: usize = 128;
const MAX_COOKIE_VALUE_BYTES: usize = 4096;
const MAX_COOKIE_HEADER_BYTES: usize = 8192;

static APP_HANDLE: OnceLock<tauri::AppHandle> = OnceLock::new();
static SOURCE_LOCKS: Lazy<Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

#[cfg(any(target_os = "android", test))]
struct AndroidPendingFetch {
    token: String,
    tx: tokio::sync::oneshot::Sender<PlatformFetchRaw>,
}

#[cfg(any(target_os = "android", test))]
static PENDING_ANDROID: Lazy<Mutex<HashMap<String, AndroidPendingFetch>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

#[cfg(target_os = "android")]
static NEXT_ANDROID_REQ_ID: AtomicU64 = AtomicU64::new(1);

pub(crate) fn bind_app(app: tauri::AppHandle) {
    let _ = APP_HANDLE.set(app);
}

pub(crate) fn app_handle() -> Option<tauri::AppHandle> {
    APP_HANDLE.get().cloned()
}

pub(crate) fn is_browser_fetch_label(label: &str) -> bool {
    label.starts_with(BROWSER_FETCH_PREFIX)
}

#[derive(Debug, Clone)]
pub(crate) struct BrowserFetchRequest {
    pub source_id: String,
    pub source_name: String,
    pub url: String,
    pub headers: HashMap<String, String>,
    pub request_cookies: BTreeMap<String, String>,
    pub allowed_origins: Vec<String>,
    pub navigation_origins: Vec<String>,
    pub cookie_origins: Vec<String>,
    pub timeout_ms: u64,
    pub wait_for_selector: Option<String>,
    pub wait_ms: u64,
    pub allow_interactive: bool,
    pub cancel_flag: Arc<AtomicBool>,
    pub cancel_notify: Arc<tokio::sync::Notify>,
}

#[derive(Debug, Clone)]
pub(crate) struct BrowserFetchResponse {
    pub ok: bool,
    pub status: u16,
    pub url: String,
    pub headers: HashMap<String, String>,
    pub cookies: BTreeMap<String, String>,
    pub cookie_header: String,
    pub text: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PlatformFetchRaw {
    pub ok: bool,
    #[serde(default)]
    pub status: u16,
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub html: String,
    #[serde(default)]
    pub cookies: HashMap<String, String>,
    #[serde(default)]
    pub oversized: bool,
    #[serde(default)]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DomSnapshot {
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub ready_state: String,
    #[serde(default)]
    pub html: String,
    #[serde(default)]
    pub selector_found: bool,
    #[serde(default)]
    pub oversized: bool,
}

#[derive(Debug, Clone)]
pub(crate) struct ValidatedFetchPlan {
    pub target_url: url::Url,
    pub initial_origin: String,
    pub initial_cookies: BTreeMap<String, String>,
    pub navigation_origins: Vec<String>,
    pub timeout_ms: u64,
    pub wait_for_selector: Option<String>,
    pub wait_ms: u64,
    pub clean_title: String,
}

pub(crate) fn origin_allowed(target: &url::Url, allowed: &[String]) -> bool {
    allowed
        .iter()
        .any(|entry| origin_entry_matches(target, entry))
}

pub(crate) fn url_allowed_for_navigation(url: &url::Url, allowed_origins: &[String]) -> bool {
    if url.as_str() == "about:blank" {
        return true;
    }
    if url.scheme() != "https" && crate::network_policy::strict_security() {
        return false;
    }
    if !matches!(url.scheme(), "https" | "http") {
        return false;
    }
    let Ok(checked) = crate::network_policy::parse_target(url.as_str()) else {
        return false;
    };
    if checked
        .origin()
        .ascii_serialization()
        .eq_ignore_ascii_case(CLOUDFLARE_CHALLENGE_ORIGIN)
    {
        return true;
    }
    origin_allowed(&checked, allowed_origins)
}

fn sanitize_single_line(raw: &str, fallback: &str, max_chars: usize) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    if cleaned.is_empty() {
        return fallback.to_string();
    }
    cleaned.chars().take(max_chars).collect()
}

fn is_valid_cookie_name(name: &str) -> bool {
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

fn is_valid_cookie_value(val: &str) -> bool {
    val.len() <= MAX_COOKIE_VALUE_BYTES && val.bytes().all(|b| b >= 0x20 && b != 0x7f && b != b';')
}

fn format_cookie_header(cookies: &BTreeMap<String, String>) -> String {
    let mut out = String::new();
    for (name, val) in cookies {
        if val.is_empty() {
            continue;
        }
        let needed = if out.is_empty() {
            name.len() + 1 + val.len()
        } else {
            2 + name.len() + 1 + val.len()
        };
        if out.len() + needed > MAX_COOKIE_HEADER_BYTES {
            break;
        }
        if !out.is_empty() {
            out.push_str("; ");
        }
        out.push_str(name);
        out.push('=');
        out.push_str(val);
    }
    out
}

pub(crate) fn validate_request(req: &BrowserFetchRequest) -> Result<ValidatedFetchPlan, String> {
    let target_url = crate::network_policy::parse_target(&req.url)?;
    if target_url.scheme() != "https" && crate::network_policy::strict_security() {
        return Err("SEC_POLICY_HTTPS_ONLY".into());
    }
    if !origin_allowed(&target_url, &req.allowed_origins) {
        return Err(format!(
            "SEC_POLICY_ALLOWLIST:{}",
            target_url.host_str().unwrap_or("")
        ));
    }

    let wait_for_selector = match req.wait_for_selector.as_deref() {
        None => None,
        Some(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                None
            } else if trimmed.len() > MAX_BROWSER_FETCH_SELECTOR_BYTES
                || trimmed.chars().any(char::is_control)
            {
                return Err("SRC_RUNTIME: invalid waitForSelector".into());
            } else {
                Some(trimmed.to_string())
            }
        }
    };

    let initial_origin = target_url.origin().ascii_serialization();
    let initial_cookies =
        if !req.cookie_origins.is_empty() && origin_allowed(&target_url, &req.cookie_origins) {
            req.request_cookies.clone()
        } else {
            BTreeMap::new()
        };

    let mut seen = HashSet::new();
    let mut nav_origins = Vec::new();
    for raw in req
        .navigation_origins
        .iter()
        .chain(req.allowed_origins.iter())
    {
        let trimmed = raw.trim().trim_end_matches('/');
        if trimmed.is_empty() {
            continue;
        }
        if seen.insert(trimmed.to_ascii_lowercase()) {
            nav_origins.push(trimmed.to_string());
        }
    }

    let timeout_ms = if req.timeout_ms == 0 {
        DEFAULT_BROWSER_FETCH_TIMEOUT_MS
    } else {
        req.timeout_ms
            .clamp(MIN_BROWSER_FETCH_TIMEOUT_MS, MAX_BROWSER_FETCH_TIMEOUT_MS)
    };
    let wait_ms = req.wait_ms.min(MAX_BROWSER_FETCH_WAIT_MS);
    let clean_title = sanitize_single_line(&req.source_name, &req.source_id, 64);

    Ok(ValidatedFetchPlan {
        target_url,
        initial_origin,
        initial_cookies,
        navigation_origins: nav_origins,
        timeout_ms,
        wait_for_selector,
        wait_ms,
        clean_title,
    })
}

/// Detects whether a loaded WebView document is still on an interactive bot/human verification
/// interstitial (e.g., Cloudflare Managed Challenge / Turnstile / generic verification gate).
/// Used purely to decide whether to pause and show the visible WebView to the user so they can
/// complete verification manually.
pub(crate) fn looks_like_challenge_page(status: u16, title: &str, html: &str) -> bool {
    let title_lower = title.trim().to_ascii_lowercase();
    let probe_len = html.len().min(32 * 1024);
    let mut boundary = probe_len;
    while boundary > 0 && !html.is_char_boundary(boundary) {
        boundary -= 1;
    }
    let html_lower = html[..boundary].to_ascii_lowercase();

    if title_lower.contains("just a moment")
        || title_lower.contains("attention required")
        || title_lower.contains("checking your browser")
        || title_lower.contains("请稍候")
        || title_lower.contains("安全检查")
        || title_lower.contains("ddos-guard")
    {
        return true;
    }

    let has_cf_marker = html_lower.contains("__cf_chl_opt")
        || html_lower.contains("cf-browser-verification")
        || html_lower.contains("cf_chl_prog")
        || html_lower.contains("cdn-cgi/challenge-platform")
        || html_lower.contains("challenges.cloudflare.com/turnstile")
        || html_lower.contains("id=\"challenge-running\"")
        || html_lower.contains("id=\"challenge-stage\"")
        || html_lower.contains("id=\"cf-challenge-running\"");
    if has_cf_marker {
        return true;
    }

    if matches!(status, 403 | 429 | 503)
        && (html_lower.contains("verify you are human")
            || html_lower.contains("enable javascript and cookies to continue")
            || html_lower.contains("cf-turnstile")
            || html_lower.contains("h-captcha")
            || html_lower.contains("g-recaptcha"))
    {
        return true;
    }

    false
}

/// Builds the read-only JavaScript snippet that captures the rendered DOM state without mutating
/// the page or simulating any user interaction.
pub(crate) fn build_dom_snapshot_script(wait_for_selector: Option<&str>) -> String {
    let sel_json = serde_json::to_string(&wait_for_selector).unwrap_or_else(|_| "null".into());
    format!(
        r#"(function(sel){{try{{var d=document.documentElement;var h=d?d.outerHTML:'';var oversized=h.length>{max};var found=!sel;if(sel){{try{{found=Boolean(document.querySelector(sel));}}catch(_){{found=false;}}}}return JSON.stringify({{url:String(location.href||''),title:String(document.title||''),readyState:String(document.readyState||''),html:oversized?'':h,selectorFound:found,oversized:oversized}});}}catch(e){{return JSON.stringify({{url:'',title:'',readyState:'',html:'',selectorFound:false,oversized:false}});}}}})({sel_json})"#,
        max = MAX_RESPONSE_BYTES + 65_536,
    )
}

pub(crate) fn finalize_response(
    req: &BrowserFetchRequest,
    plan: &ValidatedFetchPlan,
    raw: PlatformFetchRaw,
) -> Result<BrowserFetchResponse, String> {
    if let Some(err) = raw.error.filter(|s| !s.trim().is_empty()) {
        let trimmed = err.trim();
        if trimmed.starts_with("error.") {
            return Err(crate::i18n_err::key(trimmed));
        }
        return Err(trimmed.to_string());
    }
    if raw.oversized || raw.html.len() > MAX_RESPONSE_BYTES {
        return Err(format!(
            "SRC_PARSE_BODY_LIMIT:{}",
            MAX_RESPONSE_BYTES / 1024
        ));
    }

    let final_url_str = if raw.url.trim().is_empty() {
        plan.target_url.as_str()
    } else {
        raw.url.trim()
    };
    let final_url = crate::network_policy::parse_target(final_url_str)?;
    if final_url.scheme() != "https" && crate::network_policy::strict_security() {
        return Err("SEC_POLICY_HTTPS_ONLY".into());
    }
    if !origin_allowed(&final_url, &plan.navigation_origins) {
        return Err(format!(
            "SEC_POLICY_ALLOWLIST:{}",
            final_url.host_str().unwrap_or("")
        ));
    }

    let same_origin = final_url
        .origin()
        .ascii_serialization()
        .eq_ignore_ascii_case(&plan.initial_origin);
    let cookies_allowed = same_origin
        && !req.cookie_origins.is_empty()
        && origin_allowed(&final_url, &req.cookie_origins);

    let mut filtered_cookies = BTreeMap::new();
    if cookies_allowed {
        for (raw_name, raw_val) in raw.cookies {
            let name = raw_name.trim();
            let val = raw_val.trim();
            if name.is_empty() || val.is_empty() {
                continue;
            }
            if !is_valid_cookie_name(name) || !is_valid_cookie_value(val) {
                continue;
            }
            if !filtered_cookies.contains_key(name)
                && filtered_cookies.len() >= MAX_COOKIES_RETURNED
            {
                break;
            }
            filtered_cookies.insert(name.to_string(), val.to_string());
        }
    }

    let status = if raw.status > 0 {
        raw.status
    } else if raw.ok {
        200
    } else {
        500
    };
    let cookie_header = format_cookie_header(&filtered_cookies);
    let mut headers = HashMap::new();
    headers.insert(
        "content-type".to_string(),
        "text/html; charset=utf-8".to_string(),
    );

    Ok(BrowserFetchResponse {
        ok: (200..300).contains(&status),
        status,
        url: final_url.into(),
        headers,
        cookies: filtered_cookies,
        cookie_header,
        text: raw.html,
    })
}

fn lock_for_source(source_id: &str) -> Arc<tokio::sync::Mutex<()>> {
    let mut guard = SOURCE_LOCKS.lock().unwrap_or_else(|e| e.into_inner());
    Arc::clone(
        guard
            .entry(source_id.to_string())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(()))),
    )
}

pub(crate) fn allow_webview_navigation(label: &str, url: &url::Url) -> bool {
    #[cfg(all(desktop, not(target_env = "ohos")))]
    {
        browser_fetch_desktop::allow_webview_navigation(label, url)
    }
    #[cfg(not(all(desktop, not(target_env = "ohos"))))]
    {
        let _ = (label, url);
        false
    }
}

pub(crate) fn on_page_load_finished(label: &str, url: &url::Url) {
    #[cfg(all(desktop, not(target_env = "ohos")))]
    {
        browser_fetch_desktop::on_page_load_finished(label, url);
    }
    #[cfg(not(all(desktop, not(target_env = "ohos"))))]
    {
        let _ = (label, url);
    }
}

pub(crate) fn on_window_close_requested(label: &str) -> bool {
    #[cfg(all(desktop, not(target_env = "ohos")))]
    {
        browser_fetch_desktop::on_window_close_requested(label)
    }
    #[cfg(not(all(desktop, not(target_env = "ohos"))))]
    {
        let _ = label;
        false
    }
}

pub(crate) fn on_window_destroyed(label: &str) {
    #[cfg(all(desktop, not(target_env = "ohos")))]
    {
        browser_fetch_desktop::on_window_destroyed(label);
    }
    #[cfg(not(all(desktop, not(target_env = "ohos"))))]
    {
        let _ = label;
    }
}

pub(crate) fn clear_for_source(app: Option<&tauri::AppHandle>, source_id: &str) {
    let handle = app.cloned().or_else(app_handle);
    #[cfg(all(desktop, not(target_env = "ohos")))]
    {
        if let Some(h) = handle.as_ref() {
            browser_fetch_desktop::clear_for_source(h, source_id);
        }
    }
    #[cfg(target_os = "ios")]
    {
        let _ = handle;
        crate::ios_browser_fetch::clear_for_source(source_id);
    }
    #[cfg(target_env = "ohos")]
    {
        let _ = handle;
        let sid = source_id.to_string();
        tauri::async_runtime::spawn(async move {
            crate::ohos_window::clear_browser_fetch(Some(sid)).await;
        });
    }
    #[cfg(target_os = "android")]
    {
        if let Some(h) = handle.as_ref() {
            use tauri::Emitter;
            let _ = h.emit(
                "hg:android-browser-fetch-clear",
                serde_json::json!({ "sourceId": source_id }),
            );
        }
    }
    let _ = source_id;
}

pub(crate) fn clear_all(app: Option<&tauri::AppHandle>) {
    let handle = app.cloned().or_else(app_handle);
    #[cfg(all(desktop, not(target_env = "ohos")))]
    {
        if let Some(h) = handle.as_ref() {
            browser_fetch_desktop::clear_all(h);
        }
    }
    #[cfg(target_os = "ios")]
    {
        let _ = handle;
        crate::ios_browser_fetch::clear_all();
    }
    #[cfg(target_env = "ohos")]
    {
        let _ = handle;
        tauri::async_runtime::spawn(async move {
            crate::ohos_window::clear_browser_fetch(None).await;
        });
    }
    #[cfg(target_os = "android")]
    {
        if let Some(h) = handle.as_ref() {
            use tauri::Emitter;
            let _ = h.emit(
                "hg:android-browser-fetch-clear",
                serde_json::json!({ "sourceId": serde_json::Value::Null }),
            );
        }
    }
}

#[cfg(any(target_os = "android", test))]
fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

#[cfg(any(target_os = "android", test))]
pub(crate) fn complete_android_fetch_internal(
    request_id: &str,
    token: &str,
    result: PlatformFetchRaw,
) -> bool {
    let entry = {
        let mut guard = PENDING_ANDROID.lock().unwrap_or_else(|e| e.into_inner());
        let matches = guard
            .get(request_id)
            .is_some_and(|pending| constant_time_eq(pending.token.as_bytes(), token.as_bytes()));
        if !matches {
            return false;
        }
        guard.remove(request_id)
    };
    if let Some(pending) = entry {
        let _ = pending.tx.send(result);
        return true;
    }
    false
}

#[tauri::command]
pub fn source_browser_fetch_complete(
    request_id: String,
    token: String,
    result: PlatformFetchRaw,
) -> Result<(), String> {
    #[cfg(any(target_os = "android", test))]
    {
        let _ = complete_android_fetch_internal(&request_id, &token, result);
        Ok(())
    }
    #[cfg(not(any(target_os = "android", test)))]
    {
        let _ = (request_id, token, result);
        Ok(())
    }
}

#[cfg(target_os = "android")]
fn random_hex_128() -> String {
    use ring::rand::{SecureRandom, SystemRandom};
    let mut bytes = [0u8; 16];
    let _ = SystemRandom::new().fill(&mut bytes);
    let mut out = String::with_capacity(32);
    for b in bytes {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

#[cfg(target_os = "android")]
async fn execute_android(
    req: &BrowserFetchRequest,
    plan: &ValidatedFetchPlan,
) -> Result<PlatformFetchRaw, String> {
    use tauri::Emitter;
    let Some(app) = app_handle() else {
        return Err(crate::i18n_err::key("error.sourceBrowserFetchUnavailable"));
    };
    let seq = NEXT_ANDROID_REQ_ID.fetch_add(1, Ordering::Relaxed);
    let request_id = format!("abf-{seq}-{}", random_hex_128());
    let token = random_hex_128();
    let (tx, rx) = tokio::sync::oneshot::channel();
    {
        let mut guard = PENDING_ANDROID.lock().unwrap_or_else(|e| e.into_inner());
        guard.insert(
            request_id.clone(),
            AndroidPendingFetch {
                token: token.clone(),
                tx,
            },
        );
    }

    struct CleanupGuard(String);
    impl Drop for CleanupGuard {
        fn drop(&mut self) {
            if let Ok(mut guard) = PENDING_ANDROID.lock() {
                guard.remove(&self.0);
            }
        }
    }
    let _cleanup = CleanupGuard(request_id.clone());

    let cookies_map: HashMap<String, String> = plan
        .initial_cookies
        .iter()
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();
    let payload = serde_json::json!({
        "requestId": request_id,
        "token": token,
        "sourceId": req.source_id,
        "title": plan.clean_title,
        "url": plan.target_url.as_str(),
        "allowedOrigins": plan.navigation_origins,
        "cookies": cookies_map,
        "timeoutMs": plan.timeout_ms,
        "waitForSelector": plan.wait_for_selector,
        "waitMs": plan.wait_ms,
        "interactive": req.allow_interactive,
    });
    app.emit("hg:android-browser-fetch", payload)
        .map_err(|_| crate::i18n_err::key("error.sourceBrowserFetchUnavailable"))?;

    let max_wait = Duration::from_millis(if req.allow_interactive {
        plan.timeout_ms
            .saturating_add(INTERACTIVE_VERIFY_MAX_WAIT_MS)
    } else {
        plan.timeout_ms.saturating_add(5_000)
    });
    let notified = req.cancel_notify.notified();
    tokio::pin!(notified);
    notified.as_mut().enable();
    if req.cancel_flag.load(Ordering::Acquire) {
        return Err(crate::i18n_err::key("error.sourceBrowserFetchCancelled"));
    }
    tokio::select! {
        biased;
        _ = &mut notified => Err(crate::i18n_err::key("error.sourceBrowserFetchCancelled")),
        res = tokio::time::timeout(max_wait, rx) => match res {
            Ok(Ok(raw)) => Ok(raw),
            Ok(Err(_)) => Err(crate::i18n_err::key("error.sourceBrowserFetchFailed")),
            Err(_) => Err(crate::i18n_err::key("error.sourceBrowserFetchTimeout")),
        }
    }
}

/// Entry point called from the QuickJS host (`host.browserFetch` or `network.mode = "browser"`).
pub(crate) async fn execute(req: BrowserFetchRequest) -> Result<BrowserFetchResponse, String> {
    let plan = validate_request(&req)?;
    let lock = lock_for_source(&req.source_id);

    // Serialize fetches per source_id so concurrent UI calls never open overlapping
    // interactive verification prompts; wait is still interruptible by `cancel_flag`.
    let _source_guard = {
        let notified = req.cancel_notify.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        if req.cancel_flag.load(Ordering::Acquire) {
            return Err(crate::i18n_err::key("error.sourceBrowserFetchCancelled"));
        }
        tokio::select! {
            biased;
            _ = &mut notified => return Err(crate::i18n_err::key("error.sourceBrowserFetchCancelled")),
            guard = lock.lock() => guard,
        }
    };

    if req.cancel_flag.load(Ordering::Acquire) {
        return Err(crate::i18n_err::key("error.sourceBrowserFetchCancelled"));
    }

    let raw = {
        #[cfg(all(desktop, not(target_env = "ohos")))]
        {
            browser_fetch_desktop::execute(&req, &plan).await?
        }
        #[cfg(target_os = "ios")]
        {
            crate::ios_browser_fetch::execute(&req, &plan).await?
        }
        #[cfg(target_os = "android")]
        {
            execute_android(&req, &plan).await?
        }
        #[cfg(target_env = "ohos")]
        {
            crate::ohos_window::browser_fetch(&req, &plan).await?
        }
    };

    finalize_response(&req, &plan, raw)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_req(url: &str) -> BrowserFetchRequest {
        BrowserFetchRequest {
            source_id: "com.test.browser".into(),
            source_name: "Test Browser Source".into(),
            url: url.into(),
            headers: HashMap::new(),
            request_cookies: BTreeMap::new(),
            allowed_origins: vec!["https://example.com".into()],
            navigation_origins: vec![
                "https://example.com".into(),
                "https://*.cdn.example.com".into(),
            ],
            cookie_origins: vec!["https://example.com".into()],
            timeout_ms: 15_000,
            wait_for_selector: None,
            wait_ms: 0,
            allow_interactive: true,
            cancel_flag: Arc::new(AtomicBool::new(false)),
            cancel_notify: Arc::new(tokio::sync::Notify::new()),
        }
    }

    #[test]
    fn validate_request_rejects_disallowed_origin_and_private_ip() {
        let err = validate_request(&sample_req("https://evil.example.org/page")).unwrap_err();
        assert!(err.starts_with("SEC_POLICY_ALLOWLIST:"), "got {err}");

        let err_ip = validate_request(&sample_req("https://127.0.0.1/admin")).unwrap_err();
        assert!(!err_ip.is_empty());

        let err_http = validate_request(&sample_req("http://example.com/page")).unwrap_err();
        assert_eq!(err_http, "SEC_POLICY_HTTPS_ONLY");
    }

    #[test]
    fn validate_request_clamps_timeouts_and_checks_selector() {
        let mut req = sample_req("https://example.com/list");
        req.timeout_ms = 500;
        req.wait_ms = 99_999;
        req.wait_for_selector = Some("  .video-list  ".into());
        let plan = validate_request(&req).unwrap();
        assert_eq!(plan.timeout_ms, MIN_BROWSER_FETCH_TIMEOUT_MS);
        assert_eq!(plan.wait_ms, MAX_BROWSER_FETCH_WAIT_MS);
        assert_eq!(plan.wait_for_selector.as_deref(), Some(".video-list"));

        req.wait_for_selector = Some("a".repeat(MAX_BROWSER_FETCH_SELECTOR_BYTES + 1));
        assert!(validate_request(&req).is_err());
    }

    #[test]
    fn navigation_allowlist_permits_declared_origins_and_cloudflare_subframe_only() {
        let origins = vec![
            "https://example.com".to_string(),
            "https://*.cdn.example.com".to_string(),
        ];
        assert!(url_allowed_for_navigation(
            &url::Url::parse("about:blank").unwrap(),
            &origins
        ));
        assert!(url_allowed_for_navigation(
            &url::Url::parse("https://example.com/watch/1").unwrap(),
            &origins
        ));
        assert!(url_allowed_for_navigation(
            &url::Url::parse("https://s1.cdn.example.com/a.js").unwrap(),
            &origins
        ));
        assert!(url_allowed_for_navigation(
            &url::Url::parse("https://challenges.cloudflare.com/turnstile/v0/api.js").unwrap(),
            &origins
        ));
        assert!(!url_allowed_for_navigation(
            &url::Url::parse("https://other.invalid/").unwrap(),
            &origins
        ));
        assert!(!url_allowed_for_navigation(
            &url::Url::parse("http://example.com/").unwrap(),
            &origins
        ));
        assert!(!url_allowed_for_navigation(
            &url::Url::parse("https://192.168.1.1/").unwrap(),
            &origins
        ));
    }

    #[test]
    fn challenge_page_detection_distinguishes_interstitial_from_normal_html() {
        assert!(looks_like_challenge_page(
            403,
            "Just a moment...",
            "<html><body>Checking...</body></html>"
        ));
        assert!(looks_like_challenge_page(
            200,
            "Loading",
            "<html><script>window.__cf_chl_opt = {};</script></html>"
        ));
        assert!(looks_like_challenge_page(
            503,
            "Security",
            "<html><div>Verify you are human</div></html>"
        ));
        assert!(!looks_like_challenge_page(
            200,
            "Example Video Catalog",
            "<html><body><main><div class=\"card\">Episode 1</div></main></body></html>"
        ));
    }

    #[test]
    fn finalize_response_enforces_size_limit_and_cookie_origin_isolation() {
        let req = sample_req("https://example.com/page");
        let plan = validate_request(&req).unwrap();

        let oversized = PlatformFetchRaw {
            ok: true,
            status: 200,
            url: "https://example.com/page".into(),
            html: "x".repeat(MAX_RESPONSE_BYTES + 1),
            cookies: HashMap::new(),
            oversized: false,
            error: None,
        };
        assert_eq!(
            finalize_response(&req, &plan, oversized).unwrap_err(),
            format!("SRC_PARSE_BODY_LIMIT:{}", MAX_RESPONSE_BYTES / 1024)
        );

        // Cross-origin redirect within navigation_origins drops cookies.
        let mut cookies = HashMap::new();
        cookies.insert("cf_clearance".into(), "abc123".into());
        let cross = PlatformFetchRaw {
            ok: true,
            status: 200,
            url: "https://s1.cdn.example.com/landing".into(),
            html: "<html>ok</html>".into(),
            cookies: cookies.clone(),
            oversized: false,
            error: None,
        };
        let cross_res = finalize_response(&req, &plan, cross).unwrap();
        assert!(cross_res.cookies.is_empty());
        assert!(cross_res.cookie_header.is_empty());

        // Same-origin authorized business domain returns sanitized cookies.
        let same = PlatformFetchRaw {
            ok: true,
            status: 200,
            url: "https://example.com/page".into(),
            html: "<html>ok</html>".into(),
            cookies,
            oversized: false,
            error: None,
        };
        let same_res = finalize_response(&req, &plan, same).unwrap();
        assert_eq!(
            same_res.cookies.get("cf_clearance").map(String::as_str),
            Some("abc123")
        );
        assert_eq!(same_res.cookie_header, "cf_clearance=abc123");

        // Unauthorized cookie_origins (e.g. source_test) returns no cookies even on same origin.
        let mut test_req = sample_req("https://example.com/page");
        test_req.cookie_origins.clear();
        let test_plan = validate_request(&test_req).unwrap();
        let mut cookies2 = HashMap::new();
        cookies2.insert("sid".into(), "secret".into());
        let no_cookie_res = finalize_response(
            &test_req,
            &test_plan,
            PlatformFetchRaw {
                ok: true,
                status: 200,
                url: "https://example.com/page".into(),
                html: "<html>ok</html>".into(),
                cookies: cookies2,
                oversized: false,
                error: None,
            },
        )
        .unwrap();
        assert!(no_cookie_res.cookies.is_empty());
    }

    #[test]
    fn android_callback_requires_matching_token() {
        let (tx, mut rx) = tokio::sync::oneshot::channel();
        {
            let mut guard = PENDING_ANDROID.lock().unwrap();
            guard.insert(
                "req-test-1".into(),
                AndroidPendingFetch {
                    token: "secret-tok-1".into(),
                    tx,
                },
            );
        }
        let sample = PlatformFetchRaw {
            ok: true,
            status: 200,
            url: "https://example.com/".into(),
            html: "<html>ok</html>".into(),
            cookies: HashMap::new(),
            oversized: false,
            error: None,
        };
        assert!(!complete_android_fetch_internal(
            "req-test-1",
            "wrong-token",
            sample.clone()
        ));
        assert!(rx.try_recv().is_err());

        assert!(complete_android_fetch_internal(
            "req-test-1",
            "secret-tok-1",
            sample
        ));
        assert_eq!(rx.try_recv().unwrap().status, 200);
    }
}
