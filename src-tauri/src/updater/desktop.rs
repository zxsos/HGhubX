//! Standard desktop updater: trust the installed format, official release,
//! and the authenticated version in Tauri's package signature, not IPC data.

mod installed;

use super::{encode_hex, github, is_newer, official_release_asset, parse_sha256_digest, stable_version, standard_release_version, ApkTransfer, DownloadControl};
use installed::Kind;
use once_cell::sync::Lazy;
use serde_json::{json, Value};
use std::{sync::Mutex, time::{Duration, Instant}};
use tauri_plugin_updater::UpdaterExt;
use url::Url;

const SOURCE: &str = "github.com";
const MANIFEST: &str = "latest.json";
const MAX_MANIFEST_BYTES: u64 = 128 * 1024;
const MAX_PACKAGE_BYTES: u64 = 128 * 1024 * 1024;
static DOWNLOAD: Lazy<DownloadControl> = Lazy::new(DownloadControl::new);
static SINGLE_UPDATE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
static INSTALLING: Mutex<bool> = Mutex::new(false);

pub(crate) fn public_key() -> Option<&'static str> {
    option_env!("TAURI_UPDATER_PUBLIC_KEY").map(str::trim).filter(|key| !key.is_empty())
}

async fn installed_kind(app: &tauri::AppHandle) -> Option<Kind> {
    if app.config().identifier != "com.hghubx.app" || public_key().is_none() {
        return None;
    }
    tauri::async_runtime::spawn_blocking(installed::detect).await.ok().flatten()
}

pub(super) async fn capability(app: tauri::AppHandle) -> Option<Value> {
    let kind = installed_kind(&app).await?;
    Some(json!({"kind": kind.name()}))
}

pub(super) fn cancel() -> bool {
    let Ok(installing) = INSTALLING.lock() else { return false };
    if *installing {
        return false;
    }
    DOWNLOAD.begin();
    true
}

struct ReleaseAsset {
    url: Url,
    size: u64,
    sha256: String,
}

impl ReleaseAsset {
    fn read(release: &Value, tag: &str, name: &str, max_bytes: u64) -> Result<Self, String> {
        let asset = official_release_asset(release, tag, name).ok_or("正式发布缺少当前安装方式的更新文件")?;
        let url = asset.get("browser_download_url").and_then(Value::as_str)
            .and_then(|raw| Url::parse(raw).ok()).ok_or("更新文件地址无效")?;
        let size = asset.get("size").and_then(Value::as_u64).filter(|size| (1..=max_bytes).contains(size))
            .ok_or("更新文件大小缺失或超出限制")?;
        let sha256 = asset.get("digest").and_then(Value::as_str).and_then(parse_sha256_digest)
            .ok_or("更新文件校验摘要缺失或无效")?;
        Ok(Self { url, size, sha256 })
    }

    async fn bytes(&self, progress: Option<&ApkTransfer<'_>>) -> Result<Vec<u8>, String> {
        let mut response = tokio::time::timeout(
            Duration::from_secs(15), github::asset(self.url.clone(), Duration::from_secs(240)),
        ).await.map_err(|_| "连接超时")??;
        if !response.status().is_success() {
            return Err(format!("GitHub 返回 HTTP {}", response.status().as_u16()));
        }
        if response.content_length().is_some_and(|length| length != self.size) {
            return Err("更新文件长度与正式发布记录不一致".into());
        }
        let mut bytes = Vec::new();
        let mut hasher = ring::digest::Context::new(&ring::digest::SHA256);
        let mut last_emit = Instant::now() - Duration::from_secs(1);
        loop {
            let chunk = tokio::time::timeout(Duration::from_secs(15), response.chunk()).await
                .map_err(|_| "下载读取超时")?.map_err(|err| crate::net::err_text(&err))?;
            let Some(chunk) = chunk else { break };
            if (bytes.len() as u64).saturating_add(chunk.len() as u64) > self.size {
                return Err("更新文件超出预期字节数".into());
            }
            hasher.update(&chunk);
            bytes.extend_from_slice(&chunk);
            if let Some(progress) = progress.filter(|_| last_emit.elapsed() >= Duration::from_millis(120)) {
                last_emit = Instant::now();
                let downloaded = bytes.len() as u64;
                progress.progress("downloading", downloaded, Some(self.size), Some((downloaded * 100 / self.size).min(99) as u8));
            }
        }
        if bytes.len() as u64 != self.size || encode_hex(hasher.finish().as_ref()) != self.sha256 {
            return Err("更新文件完整性校验未通过".into());
        }
        Ok(bytes)
    }
}

async fn prepare(
    app: &tauri::AppHandle,
    kind: Kind,
    expected_tag: &str,
    progress: &ApkTransfer<'_>,
) -> Result<(tauri_plugin_updater::Update, Vec<u8>), String> {
    let response = tokio::time::timeout(Duration::from_secs(12), github::latest())
        .await.map_err(|_| "连接超时")??;
    if !response.status().is_success() {
        return Err(format!("GitHub 返回 HTTP {}", response.status().as_u16()));
    }
    let release: Value = response.json().await.map_err(|err| crate::net::err_text(&err))?;
    let version = standard_release_version(&release).filter(|v| stable_version(v))
        .ok_or("仅支持下载安装正式版")?;
    let tag = format!("v{version}");
    if tag != expected_tag {
        return Err("最新版本已变化，请重新检查更新".into());
    }
    if !is_newer(version, env!("CARGO_PKG_VERSION")) {
        return Err("当前已是最新版本".into());
    }

    let manifest = ReleaseAsset::read(&release, &tag, MANIFEST, MAX_MANIFEST_BYTES)?;
    let package = ReleaseAsset::read(&release, &tag, &kind.filename(version), MAX_PACKAGE_BYTES)?;
    let manifest_bytes = manifest.bytes(None).await?;
    let metadata: Value = serde_json::from_slice(&manifest_bytes).map_err(|_| "桌面更新清单无效")?;
    if metadata["version"].as_str() != Some(version) && metadata["version"].as_str() != Some(tag.as_str()) {
        return Err("桌面更新清单的版本与正式发布不一致".into());
    }
    let platform = &metadata["platforms"][kind.platform()];
    if platform["url"].as_str() != Some(package.url.as_str())
        || !platform["signature"].as_str().is_some_and(|sig| !sig.is_empty() && sig.len() <= 4096)
    {
        return Err("桌面更新清单未指向当前安装方式的官方文件".into());
    }
    let updater = app.updater_builder().target(kind.platform()).endpoints(vec![manifest.url])
        .and_then(|builder| builder.build()).map_err(|_| "无法准备桌面更新")?;
    // No updater-plugin network request. restore_update requires the version
    // in the authenticated signature comment, independent of remote JSON.
    let update = updater.restore_update(metadata).map_err(|_| "桌面更新清单无效")?
        .ok_or("当前已是最新版本")?;
    if update.version != version || update.download_url != package.url {
        return Err("桌面更新清单与正式发布不一致".into());
    }
    progress.progress("connecting", 0, Some(package.size), Some(0));
    let bytes = package.bytes(Some(progress)).await?;
    progress.progress("verifying", package.size, Some(package.size), Some(100));
    update.verify(&bytes).map_err(|_| "桌面更新签名或签名版本校验未通过")?;
    Ok((update, bytes))
}

pub(super) async fn install(
    app: tauri::AppHandle,
    expected_tag: String,
    on_progress: tauri::ipc::Channel<Value>,
) -> Result<Value, String> {
    if !expected_tag.strip_prefix('v').is_some_and(stable_version) {
        return Err("仅支持下载安装正式版".into());
    }
    let kind = installed_kind(&app).await.ok_or("当前安装方式不支持应用内更新")?;
    let _update = SINGLE_UPDATE.try_lock().map_err(|_| "已有更新正在进行")?;
    let seq = {
        let installing = INSTALLING.lock().map_err(|_| "更新状态不可用")?;
        if *installing {
            return Err("更新已完成，请重启应用".into());
        }
        DOWNLOAD.begin()
    };
    let progress = ApkTransfer {
        control: &DOWNLOAD, seq, source: SOURCE, attempt: 1, total_attempts: 1,
        expected_size: None, expected_sha256: None, on_progress: &on_progress,
    };
    progress.progress("connecting", 0, None, Some(0));
    let (update, bytes) = tokio::select! {
        _ = DOWNLOAD.cancelled(seq) => return Err("下载已取消".into()),
        result = tokio::time::timeout(Duration::from_secs(260), prepare(&app, kind, &expected_tag, &progress)) => {
            result.map_err(|_| "更新下载超时")??
        }
    };
    // Recheck provenance immediately before handoff, e.g. after local removal.
    if installed_kind(&app).await != Some(kind) {
        return Err("应用安装方式已变化，请重新检查更新".into());
    }
    {
        let mut installing = INSTALLING.lock().map_err(|_| "更新状态不可用")?;
        DOWNLOAD.ensure_active(seq)?;
        *installing = true;
    }
    let size = bytes.len() as u64;
    progress.progress("installing", size, Some(size), Some(100));
    let result = tauri::async_runtime::spawn_blocking(move || installed::install(kind, update, bytes)).await;
    match result {
        Ok(Ok(())) => {
            progress.progress("ready", size, Some(size), Some(100));
            Ok(json!({"ok": true, "restartRequired": kind.name() != "nsis"}))
        }
        outcome => {
            if let Ok(mut installing) = INSTALLING.lock() { *installing = false; }
            Err(match outcome {
                Ok(Err(error)) => error,
                _ => "系统安装未完成".into(),
            })
        }
    }
}
