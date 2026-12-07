//! Zero-IPC, incognito-isolated source website browser launcher and navigation allowlist.

use super::manifest::{is_wildcard_origin, origin_entry_matches, SourcePackage};
use super::store_arc;
use once_cell::sync::Lazy;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

pub(crate) const SOURCE_BROWSER_PREFIX: &str = "source-browser-";

static WINDOW_SEQ: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Clone)]
#[cfg_attr(not(all(desktop, not(target_env = "ohos"))), allow(dead_code))]
struct BrowserSession {
    source_id: String,
    allowed_origins: Vec<String>,
}

static ACTIVE_SESSIONS: Lazy<Mutex<HashMap<String, BrowserSession>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));
#[cfg(any(target_os = "ios", target_env = "ohos"))]
static ACTIVE_MODAL_SOURCE: Lazy<Mutex<Option<String>>> = Lazy::new(|| Mutex::new(None));

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceBrowserLabels {
    pub back: String,
    pub reload: String,
    pub close: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceBrowserLaunch {
    pub mode: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub allowed_origins: Option<Vec<String>>,
}

pub(crate) fn is_source_browser_label(label: &str) -> bool {
    label.starts_with(SOURCE_BROWSER_PREFIX)
}

pub(crate) fn unregister_window(label: &str) {
    if !is_source_browser_label(label) {
        return;
    }
    if let Ok(mut guard) = ACTIVE_SESSIONS.lock() {
        guard.remove(label);
    }
}

pub(crate) fn allow_webview_navigation(label: &str, url: &url::Url) -> bool {
    let allowed = ACTIVE_SESSIONS
        .lock()
        .ok()
        .and_then(|guard| guard.get(label).map(|s| s.allowed_origins.clone()));
    let Some(allowed_origins) = allowed else {
        return false;
    };
    super::browser_fetch::url_allowed_for_source_browser(url, &allowed_origins)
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

fn collect_allowed_origins(pkg: &SourcePackage) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for raw in pkg
        .manifest
        .network
        .origins
        .iter()
        .chain(pkg.manifest.network.media_origins.iter())
    {
        let trimmed = raw.trim().trim_end_matches('/');
        if trimmed.is_empty() {
            continue;
        }
        if !trimmed
            .get(..8)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case("https://"))
        {
            continue;
        }
        let key = trimmed.to_ascii_lowercase();
        if seen.insert(key) {
            out.push(trimmed.to_string());
        }
    }
    out
}

fn resolve_entry_url(source_id: &str, pkg: &SourcePackage) -> Result<url::Url, String> {
    if super::commands::active_source_id_opt().as_deref() == Some(source_id) {
        let current = crate::net::base();
        if !current.is_empty() {
            if let Ok(parsed) = crate::network_policy::parse_target(&current) {
                if parsed.scheme() == "https"
                    && pkg
                        .manifest
                        .network
                        .origins
                        .iter()
                        .filter(|o| !is_wildcard_origin(o))
                        .any(|entry| origin_entry_matches(&parsed, entry))
                {
                    return Ok(parsed);
                }
            }
        }
    }

    for raw in &pkg.manifest.network.origins {
        if is_wildcard_origin(raw) {
            continue;
        }
        if let Ok(parsed) = crate::network_policy::parse_target(raw) {
            if parsed.scheme() == "https" {
                return Ok(parsed);
            }
        }
    }

    Err(crate::i18n_err::key("error.sourceBrowserNoOrigin"))
}

pub(crate) fn close_for_removed_or_switched(app: &tauri::AppHandle, keep_source_id: Option<&str>) {
    let stale_labels: Vec<String> = ACTIVE_SESSIONS
        .lock()
        .map(|mut guard| {
            let labels: Vec<String> = guard
                .iter()
                .filter(|(_, session)| Some(session.source_id.as_str()) != keep_source_id)
                .map(|(label, _)| label.clone())
                .collect();
            for label in &labels {
                guard.remove(label);
            }
            labels
        })
        .unwrap_or_default();

    #[cfg(all(desktop, not(target_env = "ohos")))]
    {
        use tauri::Manager;
        for label in stale_labels {
            if let Some(win) = app.get_webview_window(&label) {
                let _ = win.close();
            }
        }
    }
    #[cfg(not(all(desktop, not(target_env = "ohos"))))]
    let _ = (&app, stale_labels);

    #[cfg(any(target_os = "ios", target_env = "ohos"))]
    let should_close_modal = ACTIVE_MODAL_SOURCE.lock().ok().is_some_and(|mut guard| {
        let close = guard
            .as_deref()
            .is_some_and(|open_id| Some(open_id) != keep_source_id);
        if close {
            *guard = None;
        }
        close
    });

    #[cfg(target_os = "ios")]
    if should_close_modal {
        crate::ios_source_browser::close();
    }

    #[cfg(target_env = "ohos")]
    if should_close_modal {
        tauri::async_runtime::spawn(async {
            crate::ohos_window::close_source_browser().await;
        });
    }
}

#[tauri::command]
pub async fn source_open_browser(
    app: tauri::AppHandle,
    source_id: String,
    labels: SourceBrowserLabels,
) -> Result<SourceBrowserLaunch, String> {
    let trimmed_id = source_id.trim();
    if trimmed_id.is_empty() {
        return Err(crate::i18n_err::key("error.sourceNotFound"));
    }
    let pkg = store_arc()
        .get_package(trimmed_id)
        .ok_or_else(|| crate::i18n_err::key("error.sourceNotFound"))?;

    let entry_url = resolve_entry_url(trimmed_id, &pkg)?;
    let allowed_origins = collect_allowed_origins(&pkg);
    if allowed_origins.is_empty() {
        return Err(crate::i18n_err::key("error.sourceBrowserNoOrigin"));
    }

    let clean_name = sanitize_single_line(&pkg.manifest.name, trimmed_id, 64);
    let back_label = sanitize_single_line(&labels.back, "Back", 24);
    let reload_label = sanitize_single_line(&labels.reload, "Reload", 24);
    let close_label = sanitize_single_line(&labels.close, "Close", 24);

    #[cfg(all(desktop, not(target_env = "ohos")))]
    {
        use tauri::Manager;
        let _ = (&back_label, &reload_label, &close_label);

        let previous_labels: Vec<String> = ACTIVE_SESSIONS
            .lock()
            .map(|mut guard| {
                let existing: Vec<String> = guard.keys().cloned().collect();
                guard.clear();
                existing
            })
            .unwrap_or_default();
        for old_label in previous_labels {
            if let Some(win) = app.get_webview_window(&old_label) {
                let _ = win.close();
            }
        }

        let seq = WINDOW_SEQ.fetch_add(1, Ordering::Relaxed) + 1;
        let label = format!("{SOURCE_BROWSER_PREFIX}{seq}");
        if let Ok(mut guard) = ACTIVE_SESSIONS.lock() {
            guard.insert(
                label.clone(),
                BrowserSession {
                    source_id: trimmed_id.to_string(),
                    allowed_origins,
                },
            );
        }

        let win_title = format!("{clean_name} — HGhubX");
        let dark = super::browser_fetch::app_theme_dark();
        let bg = if dark {
            tauri::window::Color(25, 25, 25, 255)
        } else {
            tauri::window::Color(238, 236, 231, 255)
        };
        let theme = if dark {
            tauri::Theme::Dark
        } else {
            tauri::Theme::Light
        };
        let build_res =
            tauri::WebviewWindowBuilder::new(&app, &label, tauri::WebviewUrl::External(entry_url))
                .title(win_title)
                .inner_size(1180.0, 780.0)
                .min_inner_size(360.0, 480.0)
                .decorations(true)
                .resizable(true)
                .theme(Some(theme))
                .background_color(bg)
                .center()
                .focused(true)
                .incognito(true)
                .on_new_window(|_url, _features| tauri::webview::NewWindowResponse::Deny)
                .build();

        match build_res {
            Ok(win) => {
                #[cfg(all(target_os = "linux", not(target_env = "ohos")))]
                super::browser_fetch_desktop::configure_linux_ephemeral_webview(&win);
                #[cfg(not(all(target_os = "linux", not(target_env = "ohos"))))]
                let _ = win;
            }
            Err(_) => {
                unregister_window(&label);
                return Err(crate::i18n_err::key("error.sourceBrowserOpenFailed"));
            }
        }

        return Ok(SourceBrowserLaunch {
            mode: "native".to_string(),
            url: None,
            title: None,
            allowed_origins: None,
        });
    }

    #[cfg(target_os = "ios")]
    {
        let _ = (&app, &WINDOW_SEQ);
        if let Ok(mut guard) = ACTIVE_MODAL_SOURCE.lock() {
            *guard = Some(trimmed_id.to_string());
        }
        crate::ios_source_browser::open(
            &clean_name,
            entry_url.as_str(),
            &allowed_origins,
            &back_label,
            &reload_label,
            &close_label,
        )?;
        return Ok(SourceBrowserLaunch {
            mode: "native".to_string(),
            url: None,
            title: None,
            allowed_origins: None,
        });
    }

    #[cfg(target_env = "ohos")]
    {
        use tauri_plugin_opener::OpenerExt;
        let _ = &WINDOW_SEQ;
        if let Ok(mut guard) = ACTIVE_MODAL_SOURCE.lock() {
            *guard = Some(trimmed_id.to_string());
        }
        let url_str = entry_url.to_string();
        let opened = crate::ohos_window::open_source_browser(
            clean_name,
            url_str.clone(),
            allowed_origins,
            back_label,
            reload_label,
            close_label,
        )
        .await;
        if !opened {
            app.opener()
                .open_url(url_str.as_str(), None::<&str>)
                .await
                .map_err(|_| crate::i18n_err::key("error.sourceBrowserOpenFailed"))?;
        }
        return Ok(SourceBrowserLaunch {
            mode: "native".to_string(),
            url: None,
            title: None,
            allowed_origins: None,
        });
    }

    #[cfg(target_os = "android")]
    {
        let _ = (&app, &WINDOW_SEQ, &back_label, &reload_label, &close_label);
        return Ok(SourceBrowserLaunch {
            mode: "android_bridge".to_string(),
            url: Some(entry_url.to_string()),
            title: Some(clean_name),
            allowed_origins: Some(allowed_origins),
        });
    }
}
