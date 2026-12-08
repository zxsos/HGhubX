//! Tauri commands and active-source dispatch helpers.

use super::manifest::{
    decode_package_input, decode_share_bundle_entry,
    encode_share_bundle_chunks_from_raw_with_progress, encode_share_code_from_raw_json,
    validate_package, DecodedShareBundle, ShareBundleIndex, SourcePackage,
    MAX_IMPORT_PAYLOAD_BYTES, MAX_SHARE_BUNDLE_SOURCES, SHARE_BUNDLE_PREFIX, SHARE_CODE_PREFIX,
};
use super::runtime::{
    host_http_request, invoke_source, invoke_source_for_check, invoke_source_init_ephemeral,
};
use super::share_link::emit_transfer_progress;
use super::store::{InstalledSourceSummary, SourceStateSnapshot};
use super::subscription::{
    build_maccms_package, parse_subscription, probe_maccms_channels, probe_maccms_site,
    SubscriptionPreview, SubscriptionProbeResult, SubscriptionSiteInput, MAX_SUBSCRIPTION_ITEMS,
};
use super::verify::verify_package;
use super::store_arc;
use once_cell::sync::Lazy;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::Instant;
use tokio::sync::Semaphore;
use tokio::task::JoinSet;

static PENDING_DEEP_LINK: Lazy<Mutex<Option<String>>> = Lazy::new(|| Mutex::new(None));

#[cfg(all(desktop, not(target_env = "ohos")))]
pub(crate) fn set_pending_deep_link(url: String) {
    if let Ok(mut guard) = PENDING_DEEP_LINK.lock() {
        *guard = Some(url);
    }
}

#[tauri::command]
pub fn source_take_deep_link() -> Option<String> {
    PENDING_DEEP_LINK
        .lock()
        .ok()
        .and_then(|mut guard| guard.take())
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceUpdateOutcome {
    pub updated: bool,
    pub from_version: String,
    pub to_version: String,
    pub summary: InstalledSourceSummary,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceTestOutcome {
    pub ok: bool,
    pub ms: u64,
    pub method: String,
    pub item_count: usize,
    pub sample_title: Option<String>,
    pub error: Option<String>,
}

fn parse_deep_link_target(raw: &str) -> Option<String> {
    let parsed = url::Url::parse(raw).ok()?;
    if !parsed.scheme().eq_ignore_ascii_case("hghubx") {
        return None;
    }
    let host = parsed.host_str().unwrap_or("");
    let path = parsed.path().trim_matches('/');
    if !host.eq_ignore_ascii_case("import") && !path.eq_ignore_ascii_case("import") {
        return None;
    }
    for (k, v) in parsed.query_pairs() {
        if matches!(k.as_ref(), "url" | "src" | "code") && !v.trim().is_empty() {
            return Some(v.trim().to_string());
        }
    }
    None
}

fn expand_import_urls(trimmed: &str) -> Option<Vec<String>> {
    if let Some(inner) = parse_deep_link_target(trimmed) {
        return expand_import_urls(&inner);
    }
    if trimmed.starts_with("https://") || trimmed.starts_with("http://") {
        return Some(vec![trimmed.to_string()]);
    }
    // Bare host/path shorthand (e.g. `example.com/source.json`)
    if !trimmed.starts_with('{')
        && !trimmed.starts_with(SHARE_CODE_PREFIX)
        && !trimmed.starts_with(SHARE_BUNDLE_PREFIX)
        && !trimmed.chars().any(char::is_whitespace)
    {
        if let Some((host, path)) = trimmed.split_once('/') {
            if host.contains('.') && !host.contains(':') && !path.is_empty() {
                return Some(vec![format!("https://{trimmed}")]);
            }
        }
    }
    None
}

async fn resolve_raw_input_with_progress(
    input: &str,
    app: Option<&tauri::AppHandle>,
) -> Result<String, String> {
    let trimmed = input.trim();
    if let Some(inner) = parse_deep_link_target(trimmed) {
        if !inner.starts_with("http://")
            && !inner.starts_with("https://")
            && expand_import_urls(&inner).is_none()
        {
            return Ok(inner);
        }
    }
    if let Some(urls) = expand_import_urls(trimmed) {
        if let Some(handle) = app {
            emit_transfer_progress(handle, "import", "fetching", 0, 1, None);
        }
        let mut last_err = crate::i18n_err::key("error.sourceFetchRemoteFailed");
        for url in urls {
            match host_http_request(
                "GET",
                &url,
                &HashMap::new(),
                None,
                None,
                MAX_IMPORT_PAYLOAD_BYTES,
                30,
            )
            .await
            {
                Ok(resp) => {
                    let status = resp.get("status").and_then(Value::as_u64).unwrap_or(0);
                    if (200..300).contains(&status) {
                        let text = resp
                            .get("text")
                            .and_then(Value::as_str)
                            .unwrap_or("");
                        let ct = resp
                            .get("headers")
                            .and_then(|h| h.get("content-type"))
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_ascii_lowercase();
                        let head = text.trim_start().as_bytes();
                        let looks_html = ct.starts_with("text/html")
                            || head.get(..14).is_some_and(|b| b.eq_ignore_ascii_case(b"<!doctype html"))
                            || head.get(..5).is_some_and(|b| b.eq_ignore_ascii_case(b"<html"));
                        if looks_html {
                            return Err("SOURCE_IMPORT_HTML_PAGE".into());
                        }
                        return Ok(text.to_string());
                    }
                    last_err = format!("SOURCE_IMPORT_HTTP:{status}");
                }
                Err(e) => last_err = e,
            }
        }
        return Err(last_err);
    }
    Ok(trimmed.to_string())
}

async fn resolve_raw_input(input: &str) -> Result<String, String> {
    resolve_raw_input_with_progress(input, None).await
}

pub(crate) async fn import_source_raw(
    input: &str,
    activate: bool,
) -> Result<InstalledSourceSummary, String> {
    let raw = resolve_raw_input(input).await?;
    let store = store_arc();
    let allow_untrusted = store.allow_untrusted();
    let (pkg, sig_info) = tokio::task::spawn_blocking(move || {
        if parse_subscription(&raw, &HashSet::new())?.is_some() {
            return Err(crate::i18n_err::key("error.sourceSubscriptionNotSupportedDirect"));
        }
        if decode_share_bundle_entry(&raw)?.is_some() {
            return Err(crate::i18n_err::key("error.sourceBundleNotSupportedDirect"));
        }
        let pkg = Arc::new(decode_package_input(&raw)?);
        validate_package(&pkg)?;
        let sig_info = verify_package(&pkg, allow_untrusted)?;
        Ok((pkg, sig_info))
    })
    .await
    .map_err(|e| crate::i18n_err::fmt1("error.sourceStoreIoFailed", e))??;
    // Smoke-test loading & optional init() inside QuickJS before installing!
    invoke_source(store.clone(), Arc::clone(&pkg), "init", json!({}), Some(6)).await?;
    let install_store = store.clone();
    let summary = tokio::task::spawn_blocking(move || -> Result<InstalledSourceSummary, String> {
        let mut summary = install_store.install(pkg, sig_info, activate)?;
        if activate && !summary.active {
            let _ = install_store.activate(Some(summary.id.clone()));
            summary.active = true;
        }
        Ok(summary)
    })
    .await
    .map_err(|e| crate::i18n_err::fmt1("error.sourceStoreIoFailed", e))??;
    sync_active_source_side_effects();
    Ok(summary)
}

#[tauri::command]
pub async fn source_state() -> Result<SourceStateSnapshot, String> {
    Ok(store_arc().snapshot())
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BundleImportFailure {
    pub id: String,
    pub name: String,
    pub error: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum SourceResolveResult {
    Imported {
        summary: Box<InstalledSourceSummary>,
    },
    #[serde(rename_all = "camelCase")]
    BundleImported {
        imported: Vec<InstalledSourceSummary>,
        failed: Vec<BundleImportFailure>,
        active_source_id: Option<String>,
    },
    Subscription {
        preview: SubscriptionPreview,
    },
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubscriptionImportFailure {
    pub name: String,
    pub api: String,
    pub error: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubscriptionImportOutcome {
    pub imported: Vec<InstalledSourceSummary>,
    pub failed: Vec<SubscriptionImportFailure>,
    pub active_source_id: Option<String>,
}

async fn import_bundle_packages(
    app: &tauri::AppHandle,
    pkgs: Vec<SourcePackage>,
    activate_first: bool,
    base_pct: u8,
) -> Result<SourceResolveResult, String> {
    let mut unique = Vec::with_capacity(pkgs.len());
    let mut seen = HashSet::with_capacity(pkgs.len());
    for pkg in pkgs {
        let id = pkg.manifest.id.trim();
        if id.is_empty() || seen.insert(id.to_string()) {
            unique.push(pkg);
        }
    }
    if unique.len() == 1 {
        emit_transfer_progress(app, "import", "installing", 1, 1, None);
        let pkg = Arc::new(unique.into_iter().next().expect("checked non-empty"));
        validate_package(&pkg)?;
        let store = store_arc();
        let sig_info = verify_package(&pkg, store.allow_untrusted())?;
        invoke_source(store.clone(), Arc::clone(&pkg), "init", json!({}), Some(6)).await?;
        let install_store = store.clone();
        let summary = tokio::task::spawn_blocking(move || -> Result<InstalledSourceSummary, String> {
            let mut summary = install_store.install(pkg, sig_info, activate_first)?;
            if activate_first && !summary.active {
                let _ = install_store.activate(Some(summary.id.clone()));
                summary.active = true;
            }
            Ok(summary)
        })
        .await
        .map_err(|e| crate::i18n_err::fmt1("error.sourceStoreIoFailed", e))??;
        emit_transfer_progress(app, "import", "installing", 1, 1, Some(100));
        sync_active_source_side_effects();
        return Ok(SourceResolveResult::Imported {
            summary: Box::new(summary),
        });
    }

    let total = unique.len();
    emit_transfer_progress(app, "import", "installing", 0, total, Some(base_pct));
    let store = store_arc();
    let allow_untrusted = store.allow_untrusted();
    let concurrency = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4)
        .clamp(4, 8);
    let sem = Arc::new(Semaphore::new(concurrency));
    let mut join_set = JoinSet::new();
    for (idx, pkg) in unique.into_iter().enumerate() {
        let permit_sem = Arc::clone(&sem);
        let store_ref = store.clone();
        join_set.spawn(async move {
            let _permit = permit_sem.acquire_owned().await.ok();
            let id = pkg.manifest.id.clone();
            let display = if !pkg.manifest.name.trim().is_empty() {
                pkg.manifest.name.trim().to_string()
            } else if !id.trim().is_empty() {
                id.trim().to_string()
            } else {
                format!("#{}", idx + 1)
            };
            let pkg = Arc::new(pkg);
            if let Err(error) = validate_package(&pkg) {
                return (idx, Err(BundleImportFailure { id, name: display, error }));
            }
            let sig_info = match verify_package(&pkg, allow_untrusted) {
                Ok(s) => s,
                Err(error) => return (idx, Err(BundleImportFailure { id, name: display, error })),
            };
            if let Err(error) =
                invoke_source_init_ephemeral(store_ref, Arc::clone(&pkg), Some(6)).await
            {
                return (idx, Err(BundleImportFailure { id, name: display, error }));
            }
            (idx, Ok((pkg, sig_info, display)))
        });
    }

    let mut outcomes = Vec::with_capacity(total);
    let mut done = 0usize;
    let mut last_emit = Instant::now();
    let span = 95u8.saturating_sub(base_pct) as usize;
    while let Some(res) = join_set.join_next().await {
        if let Ok(entry) = res {
            outcomes.push(entry);
        }
        done += 1;
        if done == total || total <= 25 || last_emit.elapsed() >= std::time::Duration::from_millis(50) {
            let pct = base_pct + ((done * span) / total.max(1)) as u8;
            emit_transfer_progress(app, "import", "installing", done, total, Some(pct));
            last_emit = Instant::now();
        }
    }
    outcomes.sort_by_key(|(idx, _)| *idx);

    let mut imported = Vec::new();
    let mut failed = Vec::new();
    let mut ready = Vec::new();
    let mut ready_displays = Vec::new();
    for (_, outcome) in outcomes {
        match outcome {
            Ok((pkg, sig_info, display)) => {
                ready.push((pkg, sig_info));
                ready_displays.push(display);
            }
            Err(failure) => failed.push(failure),
        }
    }
    if !ready.is_empty() {
        let install_store = store.clone();
        let batch_outcomes =
            tokio::task::spawn_blocking(move || install_store.install_many(ready, activate_first))
                .await
                .map_err(|e| crate::i18n_err::fmt1("error.sourceStoreIoFailed", e))??;
        for ((id, res), display) in batch_outcomes.into_iter().zip(ready_displays) {
            match res {
                Ok(summary) => imported.push(summary),
                Err(error) => failed.push(BundleImportFailure { id, name: display, error }),
            }
        }
    }

    if !imported.is_empty() {
        sync_active_source_side_effects();
    }
    emit_transfer_progress(app, "import", "installing", total, total, Some(100));
    let active_source_id = store.snapshot().active_source_id;
    Ok(SourceResolveResult::BundleImported {
        imported,
        failed,
        active_source_id,
    })
}

async fn resolve_share_bundle_index(
    app: &tauri::AppHandle,
    index: ShareBundleIndex,
    activate: bool,
) -> Result<SourceResolveResult, String> {
    let total_parts = index.parts.len();
    emit_transfer_progress(app, "import", "fetchingParts", 0, total_parts, Some(5));
    let sem = Arc::new(Semaphore::new(4));
    let mut join_set = JoinSet::new();
    for (idx, url) in index.parts.into_iter().enumerate() {
        let permit_sem = Arc::clone(&sem);
        join_set.spawn(async move {
            let _permit = permit_sem.acquire_owned().await.ok();
            let raw = super::share_link::fetch_share_part(&url, idx + 1, total_parts).await?;
            let pkgs = tokio::task::spawn_blocking(move || match decode_share_bundle_entry(&raw)? {
                Some(DecodedShareBundle::Sources(pkgs)) => Ok(pkgs),
                Some(DecodedShareBundle::Index(_)) => Err(crate::i18n_err::key(
                    "error.sourceShareBundleNestedNotAllowed",
                )),
                None => Ok(vec![decode_package_input(&raw)?]),
            })
            .await
            .map_err(|_| crate::i18n_err::key("error.sourceShareCodeDecompressFailed"))??;
            Ok::<(usize, Vec<SourcePackage>), String>((idx, pkgs))
        });
    }

    let mut fetched: Vec<(usize, Vec<SourcePackage>)> = Vec::with_capacity(total_parts);
    let mut done_parts = 0usize;
    while let Some(res) = join_set.join_next().await {
        match res {
            Ok(Ok(part)) => {
                fetched.push(part);
                done_parts += 1;
                let pct = 5 + ((done_parts * 30) / total_parts.max(1)) as u8;
                emit_transfer_progress(app, "import", "fetchingParts", done_parts, total_parts, Some(pct));
            }
            Ok(Err(err)) => {
                join_set.abort_all();
                return Err(err);
            }
            Err(_) => {
                join_set.abort_all();
                return Err(crate::i18n_err::key("error.sourceFetchRemoteFailed"));
            }
        }
    }

    fetched.sort_by_key(|(idx, _)| *idx);
    let mut all_pkgs = Vec::new();
    for (_, pkgs) in fetched {
        if all_pkgs.len().saturating_add(pkgs.len()) > MAX_SHARE_BUNDLE_SOURCES {
            return Err(crate::i18n_err::fmt1(
                "error.sourceShareBundleTooMany",
                MAX_SHARE_BUNDLE_SOURCES,
            ));
        }
        all_pkgs.extend(pkgs);
    }
    if all_pkgs.is_empty() {
        return Err(crate::i18n_err::key("error.sourceShareBundleEmpty"));
    }
    import_bundle_packages(app, all_pkgs, activate, 35).await
}

#[tauri::command]
pub async fn source_import(input: String, activate: Option<bool>) -> Result<InstalledSourceSummary, String> {
    import_source_raw(&input, activate.unwrap_or(false)).await
}

enum ParsedImportPayload {
    Subscription(Box<SubscriptionPreview>),
    Bundle(DecodedShareBundle),
    Single(Arc<SourcePackage>),
}

async fn resolve_import_raw(
    app: &tauri::AppHandle,
    raw: Arc<String>,
    activate: bool,
) -> Result<SourceResolveResult, String> {
    emit_transfer_progress(app, "import", "parsing", 0, 0, None);
    let installed_ids: HashSet<String> = store_arc()
        .snapshot()
        .sources
        .into_iter()
        .map(|s| s.id)
        .collect();
    let parsed = tokio::task::spawn_blocking(move || -> Result<ParsedImportPayload, String> {
        let text = raw.as_str();
        if let Some(preview) = parse_subscription(text, &installed_ids)? {
            return Ok(ParsedImportPayload::Subscription(Box::new(preview)));
        }
        if let Some(bundle) = decode_share_bundle_entry(text)? {
            return Ok(ParsedImportPayload::Bundle(bundle));
        }
        Ok(ParsedImportPayload::Single(Arc::new(decode_package_input(text)?)))
    })
    .await
    .map_err(|_| crate::i18n_err::key("error.sourceShareCodeDecompressFailed"))??;

    let pkg = match parsed {
        ParsedImportPayload::Subscription(preview) => {
            return Ok(SourceResolveResult::Subscription { preview: *preview });
        }
        ParsedImportPayload::Bundle(DecodedShareBundle::Sources(bundle_pkgs)) => {
            return import_bundle_packages(app, bundle_pkgs, activate, 5).await;
        }
        ParsedImportPayload::Bundle(DecodedShareBundle::Index(index)) => {
            return resolve_share_bundle_index(app, index, activate).await;
        }
        ParsedImportPayload::Single(pkg) => pkg,
    };
    emit_transfer_progress(app, "import", "installing", 1, 1, None);
    validate_package(&pkg)?;
    let store = store_arc();
    let sig_info = verify_package(&pkg, store.allow_untrusted())?;
    invoke_source(store.clone(), Arc::clone(&pkg), "init", json!({}), Some(6)).await?;
    let install_store = store.clone();
    let summary = tokio::task::spawn_blocking(move || -> Result<InstalledSourceSummary, String> {
        let mut summary = install_store.install(pkg, sig_info, activate)?;
        if activate && !summary.active {
            let _ = install_store.activate(Some(summary.id.clone()));
            summary.active = true;
        }
        Ok(summary)
    })
    .await
    .map_err(|e| crate::i18n_err::fmt1("error.sourceStoreIoFailed", e))??;
    emit_transfer_progress(app, "import", "installing", 1, 1, Some(100));
    sync_active_source_side_effects();
    Ok(SourceResolveResult::Imported { summary: Box::new(summary) })
}

#[tauri::command]
pub async fn source_resolve_import(
    app: tauri::AppHandle,
    input: String,
    activate: Option<bool>,
) -> Result<SourceResolveResult, String> {
    let raw = resolve_raw_input_with_progress(&input, Some(&app)).await?;
    resolve_import_raw(&app, Arc::new(raw), activate.unwrap_or(false)).await
}

#[tauri::command]
pub async fn source_resolve_file_import(
    app: tauri::AppHandle,
    id: String,
    activate: Option<bool>,
) -> Result<SourceResolveResult, String> {
    emit_transfer_progress(&app, "import", "parsing", 0, 0, None);
    let raw = super::file_import::read_payload_for_import(&app, &id).await?;
    resolve_import_raw(&app, raw, activate.unwrap_or(false)).await
}

#[tauri::command]
pub async fn source_probe_subscription(
    items: Vec<SubscriptionSiteInput>,
) -> Result<Vec<SubscriptionProbeResult>, String> {
    if items.is_empty() {
        return Ok(Vec::new());
    }
    if items.len() > MAX_SUBSCRIPTION_ITEMS {
        return Err(crate::i18n_err::fmt1(
            "error.sourceProbeLimitExceeded",
            MAX_SUBSCRIPTION_ITEMS,
        ));
    }
    let sem = Arc::new(Semaphore::new(6));
    let mut join_set = JoinSet::new();
    for (idx, site) in items.into_iter().enumerate() {
        let permit_sem = Arc::clone(&sem);
        let id = site.id.unwrap_or_else(|| site.api.clone());
        let api = site.api;
        join_set.spawn(async move {
            let _permit = permit_sem.acquire_owned().await.ok();
            (idx, probe_maccms_site(id, &api).await)
        });
    }
    let mut out = Vec::new();
    while let Some(res) = join_set.join_next().await {
        if let Ok(entry) = res {
            out.push(entry);
        }
    }
    out.sort_by_key(|(idx, _)| *idx);
    Ok(out.into_iter().map(|(_, r)| r).collect())
}

#[tauri::command]
pub async fn source_import_subscription(
    app: tauri::AppHandle,
    items: Vec<SubscriptionSiteInput>,
    activate_first: Option<bool>,
) -> Result<SubscriptionImportOutcome, String> {
    if items.is_empty() {
        return Err(crate::i18n_err::key("error.sourceSelectAtLeastOneSite"));
    }
    if items.len() > MAX_SUBSCRIPTION_ITEMS {
        return Err(crate::i18n_err::fmt1(
            "error.sourceImportLimitExceeded",
            MAX_SUBSCRIPTION_ITEMS,
        ));
    }

    let total = items.len();
    emit_transfer_progress(&app, "import", "parsing", 0, total, Some(2));
    // Probe each selected site's MacCMS categories concurrently (bounded) so category shelves
    // appear immediately; timeouts fall back cleanly to `catalog: None`.
    let sem = Arc::new(Semaphore::new(4));
    let mut join_set = JoinSet::new();
    for (idx, site) in items.into_iter().enumerate() {
        let permit_sem = Arc::clone(&sem);
        join_set.spawn(async move {
            let _permit = permit_sem.acquire_owned().await.ok();
            let catalog = match crate::network_policy::parse_target(site.api.trim()) {
                Ok(parsed) if parsed.scheme() == "https" => {
                    let origin = parsed.origin().ascii_serialization();
                    probe_maccms_channels(site.api.trim(), &origin).await
                }
                _ => None,
            };
            (idx, site, catalog)
        });
    }

    let mut probed = Vec::with_capacity(total);
    let mut probed_done = 0usize;
    while let Some(res) = join_set.join_next().await {
        if let Ok(entry) = res {
            probed.push(entry);
        }
        probed_done += 1;
        let pct = 2 + ((probed_done * 43) / total.max(1)) as u8;
        emit_transfer_progress(&app, "import", "parsing", probed_done, total, Some(pct));
    }
    probed.sort_by_key(|(idx, _, _)| *idx);

    let store = store_arc();
    let allow_untrusted = store.allow_untrusted();
    let should_activate_first = activate_first.unwrap_or(true);
    emit_transfer_progress(&app, "import", "installing", 0, total, Some(45));

    // Built-in MacCMS packages share the static pure adapter script whose `init()` is a constant
    // no-op (`return { ok: true, protocol: "maccms-v10" }`), so batch-build, verify, write
    // `package.json` in parallel off the async worker, and persist `registry.json` once atomically.
    let install_store = store.clone();
    let (imported, failed) = tokio::task::spawn_blocking(
        move || -> Result<(Vec<InstalledSourceSummary>, Vec<SubscriptionImportFailure>), String> {
            let mut imported = Vec::new();
            let mut failed = Vec::new();
            let mut ready = Vec::with_capacity(probed.len());
            let mut ready_sites: Vec<(String, String)> = Vec::with_capacity(probed.len());

            for (_, site, catalog) in probed {
                let pkg = match build_maccms_package(&site, catalog) {
                    Ok(p) => Arc::new(p),
                    Err(error) => {
                        failed.push(SubscriptionImportFailure {
                            name: site.name,
                            api: site.api,
                            error,
                        });
                        continue;
                    }
                };
                let sig_info = match verify_package(&pkg, allow_untrusted) {
                    Ok(s) => s,
                    Err(error) => {
                        failed.push(SubscriptionImportFailure {
                            name: site.name,
                            api: site.api,
                            error,
                        });
                        continue;
                    }
                };
                ready.push((pkg, sig_info));
                ready_sites.push((site.name, site.api));
            }

            if !ready.is_empty() {
                let batch_outcomes = install_store.install_many(ready, should_activate_first)?;
                for ((_, res), (name, api)) in batch_outcomes.into_iter().zip(ready_sites) {
                    match res {
                        Ok(summary) => imported.push(summary),
                        Err(error) => failed.push(SubscriptionImportFailure { name, api, error }),
                    }
                }
            }
            Ok((imported, failed))
        },
    )
    .await
    .map_err(|e| crate::i18n_err::fmt1("error.sourceStoreIoFailed", e))??;

    emit_transfer_progress(&app, "import", "installing", total, total, Some(100));
    if imported.is_empty() {
        let first_err = failed
            .first()
            .map(|f| f.error.clone())
            .unwrap_or_else(|| crate::i18n_err::key("error.sourceImportFailed"));
        return Err(first_err);
    }

    sync_active_source_side_effects();
    let active_source_id = store.snapshot().active_source_id;
    Ok(SubscriptionImportOutcome {
        imported,
        failed,
        active_source_id,
    })
}

fn sync_active_source_side_effects() {
    super::runtime::cancel_active_source_calls();
    crate::media::clear_caches();
    let origin = active_default_origin();
    crate::net::sync_base_for_source(&origin, false);
}

#[tauri::command]
pub async fn source_activate(
    app: tauri::AppHandle,
    id: Option<String>,
) -> Result<SourceStateSnapshot, String> {
    let store = store_arc();
    let snap = tokio::task::spawn_blocking(move || store.activate(id))
        .await
        .map_err(|e| crate::i18n_err::fmt1("error.sourceStoreIoFailed", e))??;
    super::browser::close_for_removed_or_switched(&app, snap.active_source_id.as_deref());
    super::browser_fetch::clear_all(Some(&app));
    sync_active_source_side_effects();
    Ok(snap)
}

#[tauri::command]
pub async fn source_rollback(id: String) -> Result<InstalledSourceSummary, String> {
    let store = store_arc();
    let res = tokio::task::spawn_blocking(move || store.rollback(&id))
        .await
        .map_err(|e| crate::i18n_err::fmt1("error.sourceStoreIoFailed", e))??;
    sync_active_source_side_effects();
    Ok(res)
}

#[tauri::command]
pub async fn source_remove(app: tauri::AppHandle, id: String) -> Result<SourceStateSnapshot, String> {
    use tauri::Manager;
    let store = store_arc();
    let session = app
        .try_state::<Arc<crate::session::SessionStore>>()
        .map(|s| Arc::clone(&*s));
    let removed_id = id.clone();
    let (snap, removed) = tokio::task::spawn_blocking(move || -> Result<(SourceStateSnapshot, bool), String> {
        let snap = store.remove(&id)?;
        let removed = !snap.sources.iter().any(|s| s.id == id);
        if removed {
            if let Some(session) = session {
                session.remove_source(&id);
            }
        }
        Ok((snap, removed))
    })
    .await
    .map_err(|e| crate::i18n_err::fmt1("error.sourceStoreIoFailed", e))??;
    if removed {
        super::browser::close_for_removed_or_switched(&app, snap.active_source_id.as_deref());
        super::browser_fetch::clear_for_source(Some(&app), &removed_id);
    }
    sync_active_source_side_effects();
    Ok(snap)
}

#[tauri::command]
pub async fn source_remove_many(
    app: tauri::AppHandle,
    ids: Vec<String>,
) -> Result<SourceStateSnapshot, String> {
    use tauri::Manager;
    let store = store_arc();
    let session = app
        .try_state::<Arc<crate::session::SessionStore>>()
        .map(|s| Arc::clone(&*s));
    let removed_ids = ids.clone();
    let snap = tokio::task::spawn_blocking(move || -> Result<SourceStateSnapshot, String> {
        let mut before_ids: HashSet<String> = store
            .snapshot()
            .sources
            .into_iter()
            .map(|s| s.id)
            .collect();
        let (snap, _) = store.remove_many(&ids)?;
        if let Some(session) = session {
            let remaining: HashSet<&str> = snap.sources.iter().map(|s| s.id.as_str()).collect();
            for id in &ids {
                if before_ids.remove(id) && !remaining.contains(id.as_str()) {
                    session.remove_source(id);
                }
            }
        }
        Ok(snap)
    })
    .await
    .map_err(|e| crate::i18n_err::fmt1("error.sourceStoreIoFailed", e))??;
    super::browser::close_for_removed_or_switched(&app, snap.active_source_id.as_deref());
    for removed_id in &removed_ids {
        super::browser_fetch::clear_for_source(Some(&app), removed_id);
    }
    sync_active_source_side_effects();
    Ok(snap)
}

#[tauri::command]
pub async fn source_set_allow_untrusted(allow: bool) -> Result<SourceStateSnapshot, String> {
    let store = store_arc();
    tokio::task::spawn_blocking(move || store.set_allow_untrusted(allow))
        .await
        .map_err(|e| crate::i18n_err::fmt1("error.sourceStoreIoFailed", e))?
}

#[tauri::command]
pub async fn source_create_share_link(
    app: tauri::AppHandle,
    ids: Vec<String>,
) -> Result<String, String> {
    let mut unique_ids = Vec::with_capacity(ids.len());
    let mut seen = HashSet::with_capacity(ids.len());
    for id in ids {
        let trimmed = id.trim();
        if !trimmed.is_empty() && seen.insert(trimmed.to_string()) {
            unique_ids.push(trimmed.to_string());
        }
    }
    if unique_ids.is_empty() {
        return Err(crate::i18n_err::key("error.sourceSelectAtLeastOne"));
    }
    if unique_ids.len() > MAX_SHARE_BUNDLE_SOURCES {
        return Err(crate::i18n_err::fmt1(
            "error.sourceShareLimitExceeded",
            MAX_SHARE_BUNDLE_SOURCES,
        ));
    }
    let store = store_arc();
    let total_sources = unique_ids.len();
    if total_sources == 1 {
        emit_transfer_progress(&app, "export", "packing", 0, 1, None);
        let payload = tokio::task::spawn_blocking(move || {
            let raw_list = store.read_package_json_bytes_for_share(&unique_ids, |_, _, _| {})?;
            encode_share_code_from_raw_json(&raw_list[0])
        })
        .await
        .map_err(|e| crate::i18n_err::fmt1("error.sourceCompressFailed", e))??;
        emit_transfer_progress(&app, "export", "uploading", 1, 1, None);
        let url = super::share_link::upload_share_link(&payload).await?;
        emit_transfer_progress(&app, "export", "uploading", 1, 1, Some(100));
        return Ok(url);
    }
    let pack_app = app.clone();
    let chunks = tokio::task::spawn_blocking(move || {
        let raw_list = store.read_package_json_bytes_for_share(&unique_ids, |current, total, pct| {
            emit_transfer_progress(&pack_app, "export", "packing", current, total, Some(pct));
        })?;
        encode_share_bundle_chunks_from_raw_with_progress(&raw_list, |current, total, pct| {
            emit_transfer_progress(&pack_app, "export", "packing", current, total, Some(pct));
        })
    })
    .await
    .map_err(|e| crate::i18n_err::fmt1("error.sourceCompressFailed", e))??;
    super::share_link::upload_share_chunks(&app, chunks, total_sources).await
}

#[tauri::command]
pub async fn source_check_update(id: String) -> Result<SourceUpdateOutcome, String> {
    let store = store_arc();
    let current = {
        let read_store = store.clone();
        let read_id = id.clone();
        tokio::task::spawn_blocking(move || read_store.get_package(&read_id))
            .await
            .map_err(|e| crate::i18n_err::fmt1("error.sourceStoreIoFailed", e))?
            .ok_or_else(|| crate::i18n_err::key("error.sourceNotFound"))?
    };
    if current.update_urls.is_empty() {
        return Err(crate::i18n_err::key("error.sourceNoUpdateUrls"));
    }
    let from_version = current.manifest.version.clone();
    let allow_untrusted = store.allow_untrusted();
    let mut last_err = crate::i18n_err::key("error.sourceAllUpdateUrlsUnavailable");
    for url in &current.update_urls {
        match resolve_raw_input(url).await {
            Ok(raw) => {
                let expected_id = id.clone();
                let parsed = tokio::task::spawn_blocking(move || {
                    let candidate = Arc::new(decode_package_input(&raw)?);
                    if candidate.manifest.id != expected_id {
                        return Err(crate::i18n_err::key("error.sourceUpdateIdMismatch"));
                    }
                    validate_package(&candidate)?;
                    let sig_info = verify_package(&candidate, allow_untrusted)?;
                    Ok((candidate, sig_info))
                })
                .await
                .map_err(|e| crate::i18n_err::fmt1("error.sourceStoreIoFailed", e))?;
                let (candidate, sig_info) = match parsed {
                    Ok(pair) => pair,
                    Err(e) => { last_err = e; continue; }
                };
                if !store.is_newer_than_installed(&id, &candidate.manifest.version) {
                    let snap = store.snapshot();
                    let summary = snap
                        .sources
                        .into_iter()
                        .find(|s| s.id == id)
                        .ok_or_else(|| crate::i18n_err::key("error.sourceNotFound"))?;
                    return Ok(SourceUpdateOutcome {
                        updated: false,
                        from_version: from_version.clone(),
                        to_version: from_version,
                        summary,
                    });
                }
                if let Err(e) = invoke_source(store.clone(), Arc::clone(&candidate), "init", json!({}), Some(6)).await {
                    last_err = crate::i18n_err::fmt1("error.sourceUpdateInitFailed", e);
                    continue;
                }
                let origins_changed = current.manifest.network.origins != candidate.manifest.network.origins;
                let to_version = candidate.manifest.version.clone();
                let install_store = store.clone();
                let summary = tokio::task::spawn_blocking(move || install_store.install(candidate, sig_info, false))
                    .await
                    .map_err(|e| crate::i18n_err::fmt1("error.sourceStoreIoFailed", e))??;
                if summary.active {
                    super::runtime::cancel_active_source_calls();
                    crate::media::clear_caches();
                    if origins_changed || crate::net::base().is_empty() {
                        crate::net::sync_base_for_source(&active_default_origin(), false);
                    }
                }
                return Ok(SourceUpdateOutcome {
                    updated: true,
                    from_version,
                    to_version,
                    summary,
                });
            }
            Err(e) => last_err = e,
        }
    }
    Err(last_err)
}

#[tauri::command]
pub async fn source_test(id: String, query: Option<String>) -> Result<SourceTestOutcome, String> {
    let store = store_arc();
    let pkg = {
        let read_store = store.clone();
        let read_id = id.clone();
        tokio::task::spawn_blocking(move || read_store.get_package(&read_id))
            .await
            .map_err(|e| crate::i18n_err::fmt1("error.sourceStoreIoFailed", e))?
            .ok_or_else(|| crate::i18n_err::key("error.sourceNotFound"))?
    };
    let started = Instant::now();
    let q = query.unwrap_or_default().trim().to_string();
    let (method, input) = if !q.is_empty() {
        ("search", json!({ "q": q, "page": 1, "size": 5, "kind": "video" }))
    } else if pkg.manifest.capabilities.home {
        ("home", json!({ "page": 1, "size": 5 }))
    } else if pkg.manifest.capabilities.posts {
        ("posts", json!({ "page": 1, "size": 5 }))
    } else if pkg.manifest.capabilities.catalog.tags {
        ("hotTags", json!({}))
    } else if pkg.manifest.capabilities.catalog.rankings {
        ("rank", json!({ "kind": "hot" }))
    } else {
        ("search", json!({ "q": "", "page": 1, "size": 5, "kind": "video" }))
    };
    let result = invoke_source_for_check(store, pkg, method, input).await.and_then(|val| {
        let items = val.get("items").and_then(Value::as_array)
            .ok_or_else(|| crate::i18n_err::key("error.sourceMissingItemsList"))?;
        if method != "search" && items.is_empty() {
            return Err(crate::i18n_err::key("error.sourceEmptyItemsList"));
        }
        let sample_title = items.first()
            .and_then(|v| v.get("title").or_else(|| v.get("name")))
            .and_then(Value::as_str)
            .map(str::to_string);
        Ok((items.len(), sample_title))
    });
    // Tear down any hidden browser_fetch WebView spun up while testing a non-active source so
    // testing inactive browser-mode sources never leaks idle renderer processes. Keep the active
    // source's session intact so solved challenge cookies (e.g. Turnstile) are not lost.
    if active_source_id_opt().as_deref() != Some(id.as_str()) {
        super::browser_fetch::clear_if_touched(None, &id);
    }
    let ok = result.is_ok();
    let (item_count, sample_title, error) = match result {
        Ok((count, title)) => (count, title, None),
        Err(e) => (0, None, Some(e)),
    };
    Ok(SourceTestOutcome {
        ok,
        ms: started.elapsed().as_millis() as u64,
        method: method.into(),
        item_count,
        sample_title,
        error,
    })
}

/* ───────────────────── Pure-shell active-source dispatch ───────────────────── */

pub(crate) fn active_origins() -> Vec<String> {
    store_arc()
        .active_package()
        .map(|p| {
            p.manifest
                .network
                .origins
                .iter()
                .filter(|o| !super::manifest::is_wildcard_origin(o))
                .cloned()
                .collect()
        })
        .unwrap_or_default()
}

pub(crate) fn installed_source_origins() -> Vec<(String, Vec<String>)> {
    store_arc()
        .snapshot()
        .sources
        .into_iter()
        .map(|s| {
            let origins = s
                .origins
                .into_iter()
                .filter(|o| !super::manifest::is_wildcard_origin(o))
                .collect();
            (s.id, origins)
        })
        .collect()
}

pub(crate) fn active_allowed_origins() -> Vec<String> {
    store_arc()
        .active_package()
        .map(|p| {
            let mut origins = p.manifest.network.origins.clone();
            origins.extend(p.manifest.network.publish_origins.iter().cloned());
            origins
        })
        .unwrap_or_default()
}

pub(crate) fn active_default_origin() -> String {
    active_origins().into_iter().next().unwrap_or_default()
}

pub(crate) fn active_source_id() -> String {
    store_arc()
        .active_package()
        .map(|p| p.manifest.id.clone())
        .unwrap_or_default()
}

pub(crate) fn active_source_id_opt() -> Option<String> {
    let id = active_source_id();
    (!id.is_empty()).then_some(id)
}

pub(crate) fn active_supports_account() -> bool {
    store_arc()
        .active_package()
        .map(|p| p.manifest.capabilities.account)
        .unwrap_or(true)
}

pub(crate) struct PersistedLineMatch<'a> {
    pub(crate) base: &'a str,
    pub(crate) custom: bool,
    pub(crate) saved_source_id: Option<&'a str>,
    pub(crate) active_source_id: &'a str,
    pub(crate) active_supports_lines: bool,
    pub(crate) active_origins: &'a [String],
    pub(crate) inactive_origins: &'a [String],
    pub(crate) trusted_mirror: bool,
    pub(crate) boot: bool,
}

pub(crate) fn persisted_line_matches_source(ctx: &PersistedLineMatch<'_>) -> bool {
    if ctx.base.is_empty() || ctx.active_source_id.is_empty() {
        return false;
    }
    if let Some(saved) = ctx.saved_source_id {
        if saved != ctx.active_source_id {
            return false;
        }
    }
    let is_active_fixed = ctx.active_origins.iter().any(|o| o.eq_ignore_ascii_case(ctx.base));
    if !ctx.boot {
        return is_active_fixed || ctx.trusted_mirror;
    }
    if ctx.saved_source_id.is_some() || is_active_fixed || ctx.trusted_mirror {
        return true;
    }
    if ctx.inactive_origins.iter().any(|o| o.eq_ignore_ascii_case(ctx.base)) {
        return false;
    }
    ctx.custom || ctx.active_supports_lines
}

pub(crate) fn accepts_persisted_line(
    base: &str,
    custom: bool,
    saved_source_id: Option<&str>,
    boot: bool,
) -> bool {
    let snap = store_arc().snapshot();
    let Some(active) = snap.sources.iter().find(|s| s.active) else {
        return false;
    };
    let normalize = |raw: &String| crate::net::normalize_base(raw).unwrap_or_else(|| raw.trim_end_matches('/').to_string());
    let active_origins: Vec<String> = active
        .origins
        .iter()
        .filter(|o| !super::manifest::is_wildcard_origin(o))
        .map(normalize)
        .collect();
    let inactive_origins: Vec<String> = if boot && saved_source_id.is_none() {
        snap.sources
            .iter()
            .filter(|s| s.id != active.id)
            .flat_map(|s| {
                s.origins
                    .iter()
                    .filter(|o| !super::manifest::is_wildcard_origin(o))
                    .map(normalize)
            })
            .collect()
    } else {
        Vec::new()
    };
    persisted_line_matches_source(&PersistedLineMatch {
        base,
        custom,
        saved_source_id,
        active_source_id: &active.id,
        active_supports_lines: active.capabilities.lines,
        active_origins: &active_origins,
        inactive_origins: &inactive_origins,
        trusted_mirror: crate::lines::is_trusted_mirror(base),
        boot,
    })
}

pub(crate) fn active_image_decrypt() -> Option<super::manifest::ImageDecryptSpec> {
    let pkg = store_arc().active_package()?;
    let cfg = pkg.manifest.media.as_ref()?.image_decrypt.as_ref()?;
    super::manifest::parse_image_decrypt(cfg).ok()
}

pub(crate) fn active_image_headers() -> Option<super::manifest::ImageHeadersPolicy> {
    let pkg = store_arc().active_package()?;
    let media = pkg.manifest.media.as_ref()?;
    super::manifest::parse_image_headers(media, &pkg.manifest.network).ok().flatten()
}

pub(crate) fn active_hls_unwrap() -> Option<super::manifest::HlsUnwrapSpec> {
    let pkg = store_arc().active_package()?;
    let cfg = pkg.manifest.media.as_ref()?.hls_unwrap.as_ref()?;
    super::manifest::parse_hls_unwrap(cfg).ok()
}

pub(crate) async fn invoke_active(
    method: &str,
    input: Value,
    auth_token: Option<String>,
    base_override: Option<String>,
) -> Result<Value, String> {
    let active_epoch = super::runtime::active_source_epoch();
    let store = store_arc();
    let pkg = store
        .active_package()
        .ok_or_else(|| crate::i18n_err::key("error.sourceNotImportedYet"))?;
    super::runtime::invoke_active_source_with_ctx(
        store,
        pkg,
        method,
        input,
        auth_token,
        base_override,
        None,
        active_epoch,
    )
    .await
}

pub(crate) async fn invoke_active_with_fallback(
    method: &str,
    input: Value,
    fallback_method: &str,
    fallback_input: Value,
    auth_token: Option<String>,
    base_override: Option<String>,
    timeout_secs: Option<u64>,
) -> Result<Value, String> {
    let active_epoch = super::runtime::active_source_epoch();
    let store = store_arc();
    let pkg = store
        .active_package()
        .ok_or_else(|| crate::i18n_err::key("error.sourceNotImportedYet"))?;
    super::runtime::invoke_source_with_fallback(
        store,
        pkg,
        method,
        input,
        fallback_method,
        fallback_input,
        auth_token,
        base_override,
        timeout_secs,
        Some(active_epoch),
    )
    .await
}

fn non_empty_str(v: Option<&Value>) -> Option<&Value> {
    v.filter(|x| !x.is_null() && x.as_str().is_some_and(|s| !s.trim().is_empty()))
}

/// Shared play-info normalizer used by plugin `playback`.
pub(crate) fn normalize_play_info(info: &mut Value) {
    let Some(obj) = info.as_object_mut() else { return };
    for (field, key) in [("video_url", "main"), ("video_url_hevc", "hevc")] {
        let url = obj
            .get("streams")
            .and_then(|st| st.get(key))
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .map(str::to_owned);
        if let Some(url) = url {
            if non_empty_str(obj.get(field)).is_none() {
                obj.insert(field.into(), json!(url));
            }
        }
    }
    if non_empty_str(obj.get("video_url")).is_none() {
        if let Some(hevc) = non_empty_str(obj.get("video_url_hevc")).cloned() {
            obj.insert("video_url".into(), hevc);
        }
    }
    if let Some(clean_headers) = obj
        .remove("headers")
        .and_then(|raw| crate::media_referer::sanitize_play_headers_json(&raw))
    {
        obj.insert("headers".into(), clean_headers);
    }
}

#[cfg(test)]
pub(crate) fn has_play_url(info: &Value) -> bool {
    non_empty_str(info.get("video_url")).is_some() || non_empty_str(info.get("video_url_hevc")).is_some()
}
