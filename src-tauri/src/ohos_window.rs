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
#[allow(dead_code)]
pub struct WindowAckResponse {
    pub ok: bool,
}

impl_bridge_napi_type!(WindowAckResponse, "hghubx.window.AckResponse");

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
