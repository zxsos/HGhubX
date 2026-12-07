//! HarmonyOS 原生窗口桥接：经 `@ohos-rs/ability` 的 `WindowBridgePlugin`
//! （`hghubx.window`）同步移动端屏幕方向、全屏沉浸式系统栏与系统栏/窗口深浅色主题，
//! 并读取原生 `OpenHarmonyApp::config().color_mode`。

use napi_derive_ohos::napi;
use openharmony_ability::{
    impl_bridge_napi_type, AsyncBridge, BridgeCallOptions, BridgeContextRequirement, BridgePlugin,
    ColorMode,
};

pub struct WindowBridgePlugin;

impl BridgePlugin for WindowBridgePlugin {
    type Mode = AsyncBridge;

    const ID: &'static str = "hghubx.window";
    const REQUIRED_CONTEXTS: &'static [BridgeContextRequirement] =
        &[BridgeContextRequirement::Ability];
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct OrientationRequest {
    pub landscape: bool,
}

impl_bridge_napi_type!(OrientationRequest, "hghubx.window.OrientationRequest");

#[napi(object)]
#[derive(Clone, Debug)]
pub struct ImmersiveRequest {
    pub enabled: bool,
}

impl_bridge_napi_type!(ImmersiveRequest, "hghubx.window.ImmersiveRequest");

#[napi(object)]
#[derive(Clone, Debug)]
pub struct SystemBarThemeRequest {
    pub dark: bool,
}

impl_bridge_napi_type!(SystemBarThemeRequest, "hghubx.window.SystemBarThemeRequest");

#[napi(object)]
#[derive(Clone, Debug)]
pub struct SourceBrowserOpenRequest {
    pub title: String,
    pub url: String,
    pub allowed_origins: Vec<String>,
    pub back_label: String,
    pub reload_label: String,
    pub close_label: String,
}

impl_bridge_napi_type!(
    SourceBrowserOpenRequest,
    "hghubx.window.SourceBrowserOpenRequest"
);

#[napi(object)]
#[derive(Clone, Debug)]
pub struct SourceBrowserCloseRequest {
    pub close: bool,
}

impl_bridge_napi_type!(
    SourceBrowserCloseRequest,
    "hghubx.window.SourceBrowserCloseRequest"
);

#[napi(object)]
#[derive(Clone, Debug)]
#[allow(dead_code)]
pub struct WindowAckResponse {
    pub ok: bool,
}

impl_bridge_napi_type!(WindowAckResponse, "hghubx.window.AckResponse");

#[napi(object)]
#[derive(Clone, Debug)]
pub struct BrowserFetchBridgeRequest {
    pub source_id: String,
    pub title: String,
    pub url: String,
    pub allowed_origins: Vec<String>,
    pub cookies_json: String,
    pub snapshot_script: String,
    pub timeout_ms: u32,
    pub wait_ms: u32,
    pub auto_settle_grace_ms: u32,
    pub interactive_max_wait_ms: u32,
    pub interactive: bool,
}

impl_bridge_napi_type!(
    BrowserFetchBridgeRequest,
    "hghubx.window.BrowserFetchRequest"
);

#[napi(object)]
#[derive(Clone, Debug)]
pub struct BrowserFetchBridgeResponse {
    pub result_json: String,
}

impl_bridge_napi_type!(
    BrowserFetchBridgeResponse,
    "hghubx.window.BrowserFetchResponse"
);

#[napi(object)]
#[derive(Clone, Debug)]
pub struct BrowserFetchClearRequest {
    pub source_id: String,
}

impl_bridge_napi_type!(
    BrowserFetchClearRequest,
    "hghubx.window.BrowserFetchClearRequest"
);

pub(crate) fn system_theme() -> Option<&'static str> {
    let ohos_app = tauri::ohos::APP
        .lock()
        .ok()
        .and_then(|guard| guard.clone())?;
    match ohos_app.config().color_mode {
        ColorMode::Dark => Some("dark"),
        ColorMode::Light => Some("light"),
        ColorMode::NoSet => None,
    }
}

pub(crate) async fn set_orientation(landscape: bool) {
    let ohos_app = {
        let Ok(guard) = tauri::ohos::APP.lock() else {
            return;
        };
        guard.clone()
    };
    let Some(ohos_app) = ohos_app else {
        return;
    };
    let Ok(bridge) = ohos_app.bridge() else {
        return;
    };
    let _ = bridge
        .call_async::<WindowBridgePlugin, OrientationRequest, WindowAckResponse>(
            "set-orientation",
            OrientationRequest { landscape },
            BridgeCallOptions::default(),
        )
        .await;
}

pub(crate) async fn set_immersive(enabled: bool) {
    let ohos_app = {
        let Ok(guard) = tauri::ohos::APP.lock() else {
            return;
        };
        guard.clone()
    };
    let Some(ohos_app) = ohos_app else {
        return;
    };
    let Ok(bridge) = ohos_app.bridge() else {
        return;
    };
    let _ = bridge
        .call_async::<WindowBridgePlugin, ImmersiveRequest, WindowAckResponse>(
            "set-immersive",
            ImmersiveRequest { enabled },
            BridgeCallOptions::default(),
        )
        .await;
}

pub(crate) async fn set_system_bar_theme(dark: bool) {
    let ohos_app = {
        let Ok(guard) = tauri::ohos::APP.lock() else {
            return;
        };
        guard.clone()
    };
    let Some(ohos_app) = ohos_app else {
        return;
    };
    let Ok(bridge) = ohos_app.bridge() else {
        return;
    };
    let _ = bridge
        .call_async::<WindowBridgePlugin, SystemBarThemeRequest, WindowAckResponse>(
            "set-system-bar-theme",
            SystemBarThemeRequest { dark },
            BridgeCallOptions::default(),
        )
        .await;
}

pub(crate) async fn open_source_browser(
    title: String,
    url: String,
    allowed_origins: Vec<String>,
    back_label: String,
    reload_label: String,
    close_label: String,
) -> bool {
    let ohos_app = {
        let Ok(guard) = tauri::ohos::APP.lock() else {
            return false;
        };
        guard.clone()
    };
    let Some(ohos_app) = ohos_app else {
        return false;
    };
    let Ok(bridge) = ohos_app.bridge() else {
        return false;
    };
    bridge
        .call_async::<WindowBridgePlugin, SourceBrowserOpenRequest, WindowAckResponse>(
            "open-source-browser",
            SourceBrowserOpenRequest {
                title,
                url,
                allowed_origins,
                back_label,
                reload_label,
                close_label,
            },
            BridgeCallOptions::default(),
        )
        .await
        .map(|ack| ack.ok)
        .unwrap_or(false)
}

pub(crate) async fn close_source_browser() {
    let ohos_app = {
        let Ok(guard) = tauri::ohos::APP.lock() else {
            return;
        };
        guard.clone()
    };
    let Some(ohos_app) = ohos_app else {
        return;
    };
    let Ok(bridge) = ohos_app.bridge() else {
        return;
    };
    let _ = bridge
        .call_async::<WindowBridgePlugin, SourceBrowserCloseRequest, WindowAckResponse>(
            "close-source-browser",
            SourceBrowserCloseRequest { close: true },
            BridgeCallOptions::default(),
        )
        .await;
}

pub(crate) async fn browser_fetch(
    req: &crate::source::browser_fetch::BrowserFetchRequest,
    plan: &crate::source::browser_fetch::ValidatedFetchPlan,
) -> Result<crate::source::browser_fetch::PlatformFetchRaw, String> {
    use crate::source::browser_fetch::{
        build_dom_snapshot_script, PlatformFetchRaw, AUTO_SETTLE_GRACE_MS,
        INTERACTIVE_VERIFY_MAX_WAIT_MS,
    };
    use std::sync::atomic::Ordering;
    use std::time::Duration;

    let ohos_app = {
        let Ok(guard) = tauri::ohos::APP.lock() else {
            return Err(crate::i18n_err::key("error.sourceBrowserFetchUnavailable"));
        };
        guard.clone()
    };
    let Some(ohos_app) = ohos_app else {
        return Err(crate::i18n_err::key("error.sourceBrowserFetchUnavailable"));
    };
    let Ok(bridge) = ohos_app.bridge() else {
        return Err(crate::i18n_err::key("error.sourceBrowserFetchUnavailable"));
    };

    let cookies_json = serde_json::to_string(&plan.initial_cookies).unwrap_or_else(|_| "{}".into());
    let bridge_req = BrowserFetchBridgeRequest {
        source_id: req.source_id.clone(),
        title: plan.clean_title.clone(),
        url: plan.target_url.to_string(),
        allowed_origins: plan.navigation_origins.clone(),
        cookies_json,
        snapshot_script: build_dom_snapshot_script(plan.wait_for_selector.as_deref()),
        timeout_ms: plan.timeout_ms.min(u32::MAX as u64) as u32,
        wait_ms: plan.wait_ms.min(u32::MAX as u64) as u32,
        auto_settle_grace_ms: AUTO_SETTLE_GRACE_MS as u32,
        interactive_max_wait_ms: INTERACTIVE_VERIFY_MAX_WAIT_MS as u32,
        interactive: req.allow_interactive,
    };

    let total_wait_ms = if req.allow_interactive {
        plan.timeout_ms
            .saturating_add(INTERACTIVE_VERIFY_MAX_WAIT_MS)
            .saturating_add(5_000)
    } else {
        plan.timeout_ms.saturating_add(5_000)
    };
    let call_opts = BridgeCallOptions {
        timeout: Some(Duration::from_millis(total_wait_ms)),
        ..BridgeCallOptions::default()
    };

    let notified = req.cancel_notify.notified();
    tokio::pin!(notified);
    notified.as_mut().enable();
    if req.cancel_flag.load(Ordering::Acquire) {
        return Err(crate::i18n_err::key("error.sourceBrowserFetchCancelled"));
    }

    let resp = tokio::select! {
        biased;
        _ = &mut notified => {
            return Err(crate::i18n_err::key("error.sourceBrowserFetchCancelled"));
        }
        res = bridge.call_async::<WindowBridgePlugin, BrowserFetchBridgeRequest, BrowserFetchBridgeResponse>(
            "browser-fetch",
            bridge_req,
            call_opts,
        ) => res.map_err(|_| crate::i18n_err::key("error.sourceBrowserFetchFailed"))?,
    };

    serde_json::from_str::<PlatformFetchRaw>(&resp.result_json)
        .map_err(|_| crate::i18n_err::key("error.sourceBrowserFetchFailed"))
}

pub(crate) async fn clear_browser_fetch(source_id: Option<String>) {
    let ohos_app = {
        let Ok(guard) = tauri::ohos::APP.lock() else {
            return;
        };
        guard.clone()
    };
    let Some(ohos_app) = ohos_app else {
        return;
    };
    let Ok(bridge) = ohos_app.bridge() else {
        return;
    };
    let _ = bridge
        .call_async::<WindowBridgePlugin, BrowserFetchClearRequest, WindowAckResponse>(
            "clear-browser-fetch",
            BrowserFetchClearRequest {
                source_id: source_id.unwrap_or_default(),
            },
            BridgeCallOptions::default(),
        )
        .await;
}
