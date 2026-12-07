//! iOS isolated in-app WKWebView page fetcher (`WKWebsiteDataStore.nonPersistentDataStore`, zero IPC).

use crate::source::browser_fetch::{
    build_dom_snapshot_script, BrowserFetchRequest, PlatformFetchRaw, ValidatedFetchPlan,
    AUTO_SETTLE_GRACE_MS, INTERACTIVE_VERIFY_MAX_WAIT_MS,
};
use std::ffi::{c_char, c_void, CStr, CString};
use std::sync::atomic::Ordering;
use std::time::Duration;

type IosFetchCallback = extern "C" fn(*mut c_void, *const c_char);

extern "C" {
    fn hghubx_ios_browser_fetch_start(
        request_json: *const c_char,
        ctx: *mut c_void,
        cb: IosFetchCallback,
    ) -> std::ffi::c_int;
    fn hghubx_ios_browser_fetch_cancel(source_id: *const c_char);
    fn hghubx_ios_browser_fetch_clear(source_id: *const c_char);
}

fn to_cstring_lossy(raw: &str) -> CString {
    let cleaned: Vec<u8> = raw.bytes().filter(|&b| b != 0).collect();
    CString::new(cleaned).unwrap_or_default()
}

extern "C" fn ios_fetch_trampoline(ctx: *mut c_void, result_json: *const c_char) {
    if ctx.is_null() {
        return;
    }
    let tx = unsafe { Box::from_raw(ctx as *mut tokio::sync::oneshot::Sender<Option<String>>) };
    let value = if result_json.is_null() {
        None
    } else {
        unsafe { CStr::from_ptr(result_json) }
            .to_str()
            .ok()
            .map(str::to_owned)
    };
    let _ = tx.send(value);
}

pub(crate) async fn execute(
    req: &BrowserFetchRequest,
    plan: &ValidatedFetchPlan,
) -> Result<PlatformFetchRaw, String> {
    let payload = serde_json::json!({
        "sourceId": req.source_id,
        "title": plan.clean_title,
        "url": plan.target_url.as_str(),
        "allowedOrigins": plan.navigation_origins,
        "cookies": plan.initial_cookies,
        "snapshotScript": build_dom_snapshot_script(plan.wait_for_selector.as_deref()),
        "timeoutMs": plan.timeout_ms,
        "waitMs": plan.wait_ms,
        "autoSettleGraceMs": AUTO_SETTLE_GRACE_MS,
        "interactiveMaxWaitMs": INTERACTIVE_VERIFY_MAX_WAIT_MS,
        "interactive": req.allow_interactive,
    });
    let payload_str = serde_json::to_string(&payload)
        .map_err(|_| crate::i18n_err::key("error.sourceBrowserFetchFailed"))?;
    let c_payload = to_cstring_lossy(&payload_str);

    let (tx, rx) = tokio::sync::oneshot::channel::<Option<String>>();
    let ctx_ptr = Box::into_raw(Box::new(tx)) as *mut c_void;
    let started = unsafe {
        hghubx_ios_browser_fetch_start(c_payload.as_ptr(), ctx_ptr, ios_fetch_trampoline)
    };
    if started == 0 {
        // Reclaim ctx_ptr only if ObjC did not take ownership.
        let _ =
            unsafe { Box::from_raw(ctx_ptr as *mut tokio::sync::oneshot::Sender<Option<String>>) };
        return Err(crate::i18n_err::key("error.sourceBrowserFetchFailed"));
    }

    let max_wait = Duration::from_millis(if req.allow_interactive {
        plan.timeout_ms
            .saturating_add(INTERACTIVE_VERIFY_MAX_WAIT_MS)
            .saturating_add(5_000)
    } else {
        plan.timeout_ms.saturating_add(5_000)
    });
    let notified = req.cancel_notify.notified();
    tokio::pin!(notified);
    notified.as_mut().enable();
    if req.cancel_flag.load(Ordering::Acquire) {
        let c_sid = to_cstring_lossy(&req.source_id);
        unsafe { hghubx_ios_browser_fetch_cancel(c_sid.as_ptr()) };
        return Err(crate::i18n_err::key("error.sourceBrowserFetchCancelled"));
    }

    let raw_json = tokio::select! {
        biased;
        _ = &mut notified => {
            let c_sid = to_cstring_lossy(&req.source_id);
            unsafe { hghubx_ios_browser_fetch_cancel(c_sid.as_ptr()) };
            return Err(crate::i18n_err::key("error.sourceBrowserFetchCancelled"));
        }
        res = tokio::time::timeout(max_wait, rx) => match res {
            Ok(Ok(Some(json_str))) => json_str,
            Ok(Ok(None)) | Ok(Err(_)) => return Err(crate::i18n_err::key("error.sourceBrowserFetchFailed")),
            Err(_) => {
                let c_sid = to_cstring_lossy(&req.source_id);
                unsafe { hghubx_ios_browser_fetch_cancel(c_sid.as_ptr()) };
                return Err(crate::i18n_err::key("error.sourceBrowserFetchTimeout"));
            }
        }
    };

    serde_json::from_str::<PlatformFetchRaw>(&raw_json)
        .map_err(|_| crate::i18n_err::key("error.sourceBrowserFetchFailed"))
}

pub(crate) fn clear_for_source(source_id: &str) {
    let c_sid = to_cstring_lossy(source_id);
    unsafe { hghubx_ios_browser_fetch_clear(c_sid.as_ptr()) };
}

pub(crate) fn clear_all() {
    unsafe { hghubx_ios_browser_fetch_clear(std::ptr::null()) };
}
