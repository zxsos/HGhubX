//! Desktop (Windows WebView2 / macOS WKWebView / Linux WebKitGTK) zero-IPC WebView driver
//! for `source::browser_fetch`.

use super::browser_fetch::{
    app_handle, build_dom_snapshot_script, is_browser_fetch_label, looks_like_challenge_page,
    url_allowed_for_navigation, BrowserFetchRequest, DomSnapshot, PlatformFetchRaw,
    ValidatedFetchPlan, AUTO_SETTLE_GRACE_MS, BROWSER_FETCH_PREFIX, INTERACTIVE_VERIFY_MAX_WAIT_MS,
};
use once_cell::sync::Lazy;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::Manager;

static NEXT_WINDOW_SEQ: AtomicU64 = AtomicU64::new(0);

#[derive(Clone)]
struct DesktopSession {
    label: String,
    source_id: String,
    navigation_origins: Arc<Mutex<Vec<String>>>,
    load_seq: Arc<AtomicU64>,
    load_notify: Arc<tokio::sync::Notify>,
    interactive_active: Arc<AtomicBool>,
    user_cancelled: Arc<AtomicBool>,
    cancel_notify: Arc<tokio::sync::Notify>,
}

struct DesktopRegistry {
    by_label: HashMap<String, DesktopSession>,
    by_source: HashMap<String, String>,
}

static REGISTRY: Lazy<Mutex<DesktopRegistry>> = Lazy::new(|| {
    Mutex::new(DesktopRegistry {
        by_label: HashMap::new(),
        by_source: HashMap::new(),
    })
});

pub(crate) fn allow_webview_navigation(label: &str, url: &url::Url) -> bool {
    if !is_browser_fetch_label(label) {
        return false;
    }
    let origins = {
        let guard = REGISTRY.lock().unwrap_or_else(|e| e.into_inner());
        guard
            .by_label
            .get(label)
            .and_then(|s| s.navigation_origins.lock().ok().map(|o| o.clone()))
    };
    let Some(allowed) = origins else {
        return false;
    };
    url_allowed_for_navigation(url, &allowed)
}

pub(crate) fn on_page_load_finished(label: &str, _url: &url::Url) {
    if !is_browser_fetch_label(label) {
        return;
    }
    let session = {
        let guard = REGISTRY.lock().unwrap_or_else(|e| e.into_inner());
        guard.by_label.get(label).cloned()
    };
    if let Some(s) = session {
        s.load_seq.fetch_add(1, Ordering::AcqRel);
        s.load_notify.notify_waiters();
    }
}

/// Returns `true` when the close event was intercepted (window hidden and pending interactive
/// wait cancelled instead of tearing down mid-callback).
pub(crate) fn on_window_close_requested(label: &str) -> bool {
    if !is_browser_fetch_label(label) {
        return false;
    }
    let session = {
        let guard = REGISTRY.lock().unwrap_or_else(|e| e.into_inner());
        guard.by_label.get(label).cloned()
    };
    let Some(s) = session else {
        return false;
    };
    if s.interactive_active.swap(false, Ordering::AcqRel) {
        s.user_cancelled.store(true, Ordering::Release);
        s.cancel_notify.notify_waiters();
        if let Some(app) = app_handle() {
            if let Some(win) = app.get_webview_window(label) {
                let _ = win.hide();
                let _ = win.set_skip_taskbar(true);
            }
        }
        return true;
    }
    false
}

pub(crate) fn on_window_destroyed(label: &str) {
    if !is_browser_fetch_label(label) {
        return;
    }
    let removed = {
        let mut guard = REGISTRY.lock().unwrap_or_else(|e| e.into_inner());
        let session = guard.by_label.remove(label);
        if let Some(ref s) = session {
            if guard.by_source.get(&s.source_id).map(String::as_str) == Some(label) {
                guard.by_source.remove(&s.source_id);
            }
        }
        session
    };
    if let Some(s) = removed {
        s.user_cancelled.store(true, Ordering::Release);
        s.cancel_notify.notify_waiters();
    }
}

pub(crate) fn clear_for_source(app: &tauri::AppHandle, source_id: &str) {
    let removed = {
        let mut guard = REGISTRY.lock().unwrap_or_else(|e| e.into_inner());
        let label = guard.by_source.remove(source_id);
        label.and_then(|lbl| guard.by_label.remove(&lbl))
    };
    if let Some(s) = removed {
        s.interactive_active.store(false, Ordering::Release);
        s.user_cancelled.store(true, Ordering::Release);
        s.cancel_notify.notify_waiters();
        if let Some(win) = app.get_webview_window(&s.label) {
            let _ = win.destroy();
        }
    }
}

pub(crate) fn clear_all(app: &tauri::AppHandle) {
    let all: Vec<DesktopSession> = {
        let mut guard = REGISTRY.lock().unwrap_or_else(|e| e.into_inner());
        guard.by_source.clear();
        guard.by_label.drain().map(|(_, s)| s).collect()
    };
    for s in all {
        s.interactive_active.store(false, Ordering::Release);
        s.user_cancelled.store(true, Ordering::Release);
        s.cancel_notify.notify_waiters();
        if let Some(win) = app.get_webview_window(&s.label) {
            let _ = win.destroy();
        }
    }
}

fn ensure_session_window(
    app: &tauri::AppHandle,
    source_id: &str,
    navigation_origins: &[String],
    title: &str,
) -> Result<(DesktopSession, tauri::WebviewWindow), String> {
    let existing = {
        let guard = REGISTRY.lock().unwrap_or_else(|e| e.into_inner());
        guard
            .by_source
            .get(source_id)
            .and_then(|lbl| guard.by_label.get(lbl).cloned())
    };
    if let Some(session) = existing {
        if let Some(win) = app.get_webview_window(&session.label) {
            if let Ok(mut nav) = session.navigation_origins.lock() {
                *nav = navigation_origins.to_vec();
            }
            return Ok((session, win));
        }
        on_window_destroyed(&session.label);
    }

    let seq = NEXT_WINDOW_SEQ.fetch_add(1, Ordering::Relaxed) + 1;
    let label = format!("{BROWSER_FETCH_PREFIX}{seq}");
    let session = DesktopSession {
        label: label.clone(),
        source_id: source_id.to_string(),
        navigation_origins: Arc::new(Mutex::new(navigation_origins.to_vec())),
        load_seq: Arc::new(AtomicU64::new(0)),
        load_notify: Arc::new(tokio::sync::Notify::new()),
        interactive_active: Arc::new(AtomicBool::new(false)),
        user_cancelled: Arc::new(AtomicBool::new(false)),
        cancel_notify: Arc::new(tokio::sync::Notify::new()),
    };
    {
        let mut guard = REGISTRY.lock().unwrap_or_else(|e| e.into_inner());
        guard.by_source.insert(source_id.to_string(), label.clone());
        guard.by_label.insert(label.clone(), session.clone());
    }

    let blank = url::Url::parse("about:blank").expect("valid about:blank");
    let win_title = format!("{title} — HGhubX");
    let build_res =
        tauri::WebviewWindowBuilder::new(app, &label, tauri::WebviewUrl::External(blank))
            .title(win_title)
            .inner_size(1024.0, 740.0)
            .min_inner_size(360.0, 480.0)
            .decorations(true)
            .resizable(true)
            .center()
            .visible(false)
            .skip_taskbar(true)
            .incognito(true)
            .on_new_window(|_url, _features| tauri::webview::NewWindowResponse::Deny)
            .build();

    match build_res {
        Ok(win) => Ok((session, win)),
        Err(_) => {
            on_window_destroyed(&label);
            Err(crate::i18n_err::key("error.sourceBrowserFetchFailed"))
        }
    }
}

#[cfg(target_os = "macos")]
extern "C" {
    fn hghubx_macos_eval_js(
        wk_webview: *mut std::ffi::c_void,
        script_utf8: *const std::ffi::c_char,
        ctx: *mut std::ffi::c_void,
        cb: extern "C" fn(*mut std::ffi::c_void, *const std::ffi::c_char),
    );
}

#[cfg(target_os = "macos")]
extern "C" fn macos_eval_trampoline(
    ctx: *mut std::ffi::c_void,
    result_utf8: *const std::ffi::c_char,
) {
    if ctx.is_null() {
        return;
    }
    let tx =
        unsafe { Box::from_raw(ctx as *mut tokio::sync::oneshot::Sender<(u16, Option<String>)>) };
    let value = if result_utf8.is_null() {
        None
    } else {
        unsafe { std::ffi::CStr::from_ptr(result_utf8) }
            .to_str()
            .ok()
            .map(str::to_owned)
    };
    let _ = tx.send((0, value));
}

async fn eval_snapshot(
    win: &tauri::WebviewWindow,
    wait_for_selector: Option<&str>,
) -> Option<(u16, DomSnapshot)> {
    let script = build_dom_snapshot_script(wait_for_selector);
    let (tx, rx) = tokio::sync::oneshot::channel::<(u16, Option<String>)>();

    let dispatch_res = win.with_webview(move |platform| {
        #[cfg(target_os = "linux")]
        {
            use webkit2gtk::{URIResponseExt, WebResourceExt, WebViewExt};
            let inner = platform.inner();
            let status = inner
                .main_resource()
                .and_then(|res| res.response())
                .map(|resp| resp.status_code().min(u16::MAX as u32) as u16)
                .unwrap_or(0);
            inner.evaluate_javascript(
                &script,
                None,
                None,
                None::<&webkit2gtk::gio::Cancellable>,
                move |res| {
                    let out = res.ok().map(|v| v.to_string());
                    let _ = tx.send((status, out));
                },
            );
        }

        #[cfg(target_os = "windows")]
        {
            use webview2_com::ExecuteScriptCompletedHandler;
            use windows_core::HSTRING;
            let controller = platform.controller();
            let webview = unsafe { controller.CoreWebView2() };
            if let Ok(wv) = webview {
                let js = HSTRING::from(script.as_str());
                let handler = ExecuteScriptCompletedHandler::create(Box::new(move |err, res| {
                    let unwrapped = if err.is_ok() {
                        serde_json::from_str::<String>(&res).ok()
                    } else {
                        None
                    };
                    let _ = tx.send((0, unwrapped));
                    Ok(())
                }));
                if unsafe { wv.ExecuteScript(&js, &handler) }.is_err() {
                    // Handler wasn't invoked; channel drops cleanly if needed.
                }
            } else {
                let _ = tx.send((0, None));
            }
        }

        #[cfg(target_os = "macos")]
        {
            let wk = platform.inner();
            let cleaned: Vec<u8> = script.bytes().filter(|&b| b != 0).collect();
            if let Ok(c_script) = std::ffi::CString::new(cleaned) {
                let boxed = Box::new(tx);
                let ctx_ptr = Box::into_raw(boxed) as *mut std::ffi::c_void;
                unsafe {
                    hghubx_macos_eval_js(wk, c_script.as_ptr(), ctx_ptr, macos_eval_trampoline);
                }
            } else {
                let _ = tx.send((0, None));
            }
        }
    });

    if dispatch_res.is_err() {
        return None;
    }

    let (status, raw_json) = tokio::time::timeout(Duration::from_secs(4), rx)
        .await
        .ok()?
        .ok()?;
    let json_str = raw_json?;
    let snap: DomSnapshot = serde_json::from_str(&json_str).ok()?;
    Some((status, snap))
}

async fn read_cookies_for_url(
    win: tauri::WebviewWindow,
    target_url: url::Url,
) -> HashMap<String, String> {
    tokio::task::spawn_blocking(move || {
        let mut map = HashMap::new();
        if let Ok(list) = win.cookies_for_url(target_url) {
            for c in list {
                map.insert(c.name().to_string(), c.value().to_string());
            }
        }
        map
    })
    .await
    .unwrap_or_default()
}

pub(crate) async fn execute(
    req: &BrowserFetchRequest,
    plan: &ValidatedFetchPlan,
) -> Result<PlatformFetchRaw, String> {
    let Some(app) = app_handle() else {
        return Err(crate::i18n_err::key("error.sourceBrowserFetchUnavailable"));
    };

    let (session, win) = ensure_session_window(
        &app,
        &req.source_id,
        &plan.navigation_origins,
        &plan.clean_title,
    )?;

    session.user_cancelled.store(false, Ordering::Release);
    session.interactive_active.store(false, Ordering::Release);

    // Inject caller-provided same-origin cookies before navigating.
    if !plan.initial_cookies.is_empty() {
        let host = plan.target_url.host_str().map(str::to_owned);
        let cookies = plan.initial_cookies.clone();
        let win_clone = win.clone();
        let _ = tokio::task::spawn_blocking(move || {
            use tauri::webview::cookie::Cookie;
            for (name, val) in cookies {
                let mut c = Cookie::new(name, val);
                if let Some(ref h) = host {
                    c.set_domain(h.clone());
                }
                c.set_path("/");
                c.set_secure(true);
                let _ = win_clone.set_cookie(c);
            }
        })
        .await;
    }

    let before_seq = session.load_seq.load(Ordering::Acquire);
    win.navigate(plan.target_url.clone())
        .map_err(|_| crate::i18n_err::key("error.sourceBrowserFetchFailed"))?;

    struct HideOnExit {
        win: tauri::WebviewWindow,
        session: DesktopSession,
        shown: bool,
    }
    impl Drop for HideOnExit {
        fn drop(&mut self) {
            self.session
                .interactive_active
                .store(false, Ordering::Release);
            if self.shown {
                let _ = self.win.hide();
                let _ = self.win.set_skip_taskbar(true);
            }
        }
    }

    let mut hide_guard = HideOnExit {
        win: win.clone(),
        session: session.clone(),
        shown: false,
    };

    let start = Instant::now();
    let mut deadline = start + Duration::from_millis(plan.timeout_ms);
    let mut challenge_first_seen: Option<Instant> = None;

    loop {
        if req.cancel_flag.load(Ordering::Acquire) || session.user_cancelled.load(Ordering::Acquire)
        {
            return Err(crate::i18n_err::key("error.sourceBrowserFetchCancelled"));
        }
        let now = Instant::now();
        if now >= deadline {
            return Err(crate::i18n_err::key("error.sourceBrowserFetchTimeout"));
        }

        let loaded = session.load_seq.load(Ordering::Acquire) > before_seq;
        let poll_ready = loaded || now.duration_since(start) >= Duration::from_millis(1_500);

        if poll_ready {
            if let Some((status, snap)) =
                eval_snapshot(&win, plan.wait_for_selector.as_deref()).await
            {
                if snap.oversized {
                    return Ok(PlatformFetchRaw {
                        ok: false,
                        status: 200,
                        url: snap.url,
                        html: String::new(),
                        cookies: HashMap::new(),
                        oversized: true,
                        error: None,
                    });
                }

                let settled_url = !snap.url.is_empty() && snap.url != "about:blank";
                let ready = snap.ready_state == "complete" || snap.ready_state == "interactive";

                if settled_url && ready {
                    if looks_like_challenge_page(status, &snap.title, &snap.html) {
                        let first = *challenge_first_seen.get_or_insert(now);
                        if !hide_guard.shown
                            && now.duration_since(first)
                                >= Duration::from_millis(AUTO_SETTLE_GRACE_MS)
                        {
                            if !req.allow_interactive {
                                return Err(crate::i18n_err::key(
                                    "error.sourceBrowserFetchTimeout",
                                ));
                            }
                            session.interactive_active.store(true, Ordering::Release);
                            hide_guard.shown = true;
                            let _ = win.set_skip_taskbar(false);
                            let _ = win.show();
                            let _ = win.set_focus();
                            deadline = Instant::now()
                                + Duration::from_millis(INTERACTIVE_VERIFY_MAX_WAIT_MS);
                        }
                    } else if snap.selector_found {
                        if plan.wait_ms > 0 {
                            let wait_dur = Duration::from_millis(plan.wait_ms);
                            let cancel_notified = req.cancel_notify.notified();
                            tokio::pin!(cancel_notified);
                            cancel_notified.as_mut().enable();
                            tokio::select! {
                                biased;
                                _ = &mut cancel_notified => {
                                    return Err(crate::i18n_err::key("error.sourceBrowserFetchCancelled"));
                                }
                                _ = tokio::time::sleep(wait_dur) => {}
                            }
                            if let Some((final_status, final_snap)) =
                                eval_snapshot(&win, plan.wait_for_selector.as_deref()).await
                            {
                                let final_url = url::Url::parse(&final_snap.url)
                                    .unwrap_or_else(|_| plan.target_url.clone());
                                let cookies = read_cookies_for_url(win.clone(), final_url).await;
                                return Ok(PlatformFetchRaw {
                                    ok: true,
                                    status: if final_status > 0 {
                                        final_status
                                    } else {
                                        status
                                    },
                                    url: final_snap.url,
                                    html: final_snap.html,
                                    cookies,
                                    oversized: final_snap.oversized,
                                    error: None,
                                });
                            }
                        }

                        let final_url =
                            url::Url::parse(&snap.url).unwrap_or_else(|_| plan.target_url.clone());
                        let cookies = read_cookies_for_url(win.clone(), final_url).await;
                        return Ok(PlatformFetchRaw {
                            ok: true,
                            status,
                            url: snap.url,
                            html: snap.html,
                            cookies,
                            oversized: snap.oversized,
                            error: None,
                        });
                    }
                }
            }
        }

        let remaining = deadline.saturating_duration_since(Instant::now());
        let step = remaining.min(Duration::from_millis(450));
        if step.is_zero() {
            return Err(crate::i18n_err::key("error.sourceBrowserFetchTimeout"));
        }

        let load_notified = session.load_notify.notified();
        let req_cancelled = req.cancel_notify.notified();
        let win_cancelled = session.cancel_notify.notified();
        tokio::pin!(load_notified, req_cancelled, win_cancelled);
        load_notified.as_mut().enable();
        req_cancelled.as_mut().enable();
        win_cancelled.as_mut().enable();

        tokio::select! {
            biased;
            _ = &mut req_cancelled => {
                return Err(crate::i18n_err::key("error.sourceBrowserFetchCancelled"));
            }
            _ = &mut win_cancelled => {
                return Err(crate::i18n_err::key("error.sourceBrowserFetchCancelled"));
            }
            _ = &mut load_notified => {}
            _ = tokio::time::sleep(step) => {}
        }
    }
}
