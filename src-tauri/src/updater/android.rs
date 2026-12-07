//! Trust boundary for the standard Android installer. The WebView only
//! supplies the tag it showed the user, never download or integrity metadata.

use super::{
    apk_cache_filename, is_newer, parse_sha256_digest, remove_stale_apks, stable_version,
    standard_release_version, standard_version, stream_apk, ApkTransfer, DownloadControl,
    MAX_APK_BYTES, REPO,
};
use once_cell::sync::Lazy;
use serde_json::{json, Value};
use std::{path::PathBuf, sync::Mutex, time::Duration};
use tauri::Manager;
use url::Url;

const APK_PREFIX: &str = "hghubx-android-update";
const APK_PART: &str = "hghubx-android-update.apk.part";
const CATALOG_HOST: &str = "api.github.com";
const RELEASE_HOST: &str = "github.com";
const STANDARD_ID: &str = "com.hghubx.app";

static DOWNLOAD: Lazy<DownloadControl> = Lazy::new(DownloadControl::new);
static SINGLE_DOWNLOAD: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
// Cancellation/cache cleanup and atomic promotion must not interleave.
static PUBLISH_LOCK: Mutex<()> = Mutex::new(());

struct OfficialAsset {
    version: String,
    url: Url,
    size: u64,
    sha256: String,
}

struct PartialApk(PathBuf);

impl Drop for PartialApk {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

fn abi() -> Option<&'static str> {
    match std::env::consts::ARCH {
        "arm" => Some("arm"),
        "aarch64" => Some("arm64"),
        "x86_64" => Some("x86_64"),
        _ => None,
    }
}

pub(super) fn asset_rank(name: &str) -> u8 {
    let parts = name.strip_prefix("HGhubX_").and_then(|name| name.strip_suffix(".apk"))
        .and_then(|name| name.split_once('_'));
    if parts.is_some_and(|(version, suffix)| standard_version(version) && abi() == Some(suffix)) {
        3
    } else {
        0
    }
}

async fn get_once(target: &Url, timeout: Duration, accept: &str, public_dns: bool) -> Result<reqwest::Response, String> {
    // The shared client resolves/pins each host and never follows redirects implicitly.
    let (pinned, client) = crate::net::client_for_dns(target.as_str(), public_dns).await?;
    client.get(pinned).timeout(timeout).header("Accept", accept).send().await
        .map_err(|err| crate::net::err_text(&err))
}

async fn get_official(target: &Url, timeout: Duration, accept: &str) -> Result<reqwest::Response, String> {
    match get_once(target, timeout, accept, false).await {
        Err(error) if !crate::net::proxy_active(target) && crate::media_dns::eligible(target, &error) =>
            get_once(target, timeout, accept, true).await,
        result => result,
    }
}

async fn latest_asset(expected_tag: &str) -> Result<OfficialAsset, String> {
    let arch = abi().ok_or_else(|| crate::i18n_err::key("error.updateArchUnsupported"))?;
    let metadata_url = Url::parse(&format!("https://{CATALOG_HOST}/repos/{REPO}/releases/latest"))
        .expect("official release API URL");
    let response = get_official(&metadata_url, Duration::from_secs(12), "application/vnd.github+json").await?;
    let release: Value = if super::is_github_rate_limited(response.status()) {
        super::fallback::fetch_standard_release_for_download(|version| {
            vec![format!("HGhubX_{version}_{arch}.apk")]
        })
        .await?
        .ok_or_else(|| crate::i18n_err::key("error.updateStableOnly"))?
    } else if !response.status().is_success() {
        return Err(crate::i18n_err::fmt1("error.updateGithubHttp", response.status().as_u16()));
    } else {
        response.json().await.map_err(|err| crate::net::err_text(&err))?
    };
    let version = standard_release_version(&release)
        .filter(|version| stable_version(version))
        .ok_or_else(|| crate::i18n_err::key("error.updateStableOnly"))?;
    let tag = release.get("tag_name").and_then(Value::as_str)
        .ok_or_else(|| crate::i18n_err::key("error.updateMissingTag"))?;
    if tag != expected_tag {
        return Err(crate::i18n_err::key("error.updateStaleRelease"));
    }
    if !is_newer(version, env!("CARGO_PKG_VERSION")) {
        return Err(crate::i18n_err::key("error.updateAlreadyLatest"));
    }

    let name = format!("HGhubX_{version}_{arch}.apk");
    let canonical = format!("https://{RELEASE_HOST}/{REPO}/releases/download/{tag}/{name}");
    let asset = release.get("assets").and_then(Value::as_array)
        .and_then(|assets| assets.iter().find(|asset| asset.get("name").and_then(Value::as_str) == Some(name.as_str())))
        .ok_or_else(|| crate::i18n_err::key("error.updateNoMatchingAsset"))?;
    if asset.get("browser_download_url").and_then(Value::as_str) != Some(canonical.as_str()) {
        return Err(crate::i18n_err::key("error.updateInvalidReleaseAssetUrl"));
    }
    let size = asset.get("size").and_then(Value::as_u64).filter(|size| (1..=MAX_APK_BYTES).contains(size))
        .ok_or_else(|| crate::i18n_err::key("error.updateInvalidAssetSize"))?;
    let sha256 = asset.get("digest").and_then(Value::as_str).and_then(parse_sha256_digest)
        .ok_or_else(|| crate::i18n_err::key("error.updateInvalidDigest"))?;
    let url = Url::parse(&canonical).map_err(|_| crate::i18n_err::key("error.updateInvalidAssetUrl"))?;
    Ok(OfficialAsset { version: version.to_string(), url, size, sha256 })
}

async fn fetch_apk(url: Url) -> Result<reqwest::Response, String> {
    let mut target = url;
    for hop in 0..=5 {
        let response = get_official(&target, Duration::from_secs(300), "application/octet-stream").await?;
        if !matches!(response.status().as_u16(), 301 | 302 | 303 | 307 | 308) {
            return Ok(response);
        }
        if hop == 5 {
            return Err(crate::i18n_err::key("error.downloadRedirectLimit"));
        }
        let location = response.headers().get(reqwest::header::LOCATION)
            .and_then(|value| value.to_str().ok())
            .ok_or_else(|| crate::i18n_err::key("error.downloadRedirectMissingLocation"))?;
        let next = crate::network_policy::redirect_target(&target, location)?;
        if next.scheme() != "https" || next.port().is_some() || next.fragment().is_some()
            || !matches!(next.host_str(), Some("release-assets.githubusercontent.com" | "objects.githubusercontent.com"))
        {
            return Err(crate::i18n_err::key("error.downloadOfficialRedirectOnly"));
        }
        target = next;
    }
    unreachable!("redirect loop returns after the final hop")
}

pub(super) fn cancel() {
    let _guard = PUBLISH_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    DOWNLOAD.begin();
}

pub(super) fn cleanup(cache_dir: &std::path::Path) {
    let _guard = PUBLISH_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    DOWNLOAD.begin();
    let _ = std::fs::remove_dir_all(cache_dir.join("updates"));
}

pub(super) async fn download(
    app: &tauri::AppHandle,
    expected_tag: &str,
    on_progress: tauri::ipc::Channel<Value>,
) -> Result<Value, String> {
    if app.config().identifier != STANDARD_ID {
        return Err(crate::i18n_err::key("error.updateAndroidStandardOnly"));
    }
    let _download = SINGLE_DOWNLOAD.try_lock()
        .map_err(|_| crate::i18n_err::key("error.updateAlreadyInProgress"))?;
    let seq = DOWNLOAD.begin();
    let pending = ApkTransfer {
        control: &DOWNLOAD, seq, source: RELEASE_HOST, attempt: 1, total_attempts: 1,
        expected_size: None, expected_sha256: None, on_progress: &on_progress,
    };
    pending.progress("connecting", 0, None, Some(0));
    let asset = tokio::select! {
        _ = DOWNLOAD.cancelled(seq) => return Err(crate::i18n_err::key("tv.downloadCanceled")),
        result = tokio::time::timeout(Duration::from_secs(20), latest_asset(expected_tag)) => {
            result.map_err(|_| crate::i18n_err::key("error.downloadConnectTimeout"))??
        }
    };
    let transfer = ApkTransfer { expected_size: Some(asset.size), expected_sha256: Some(&asset.sha256), ..pending };
    let cache = app.path().app_cache_dir()
        .map_err(|_| crate::i18n_err::key("error.updateCacheDirUnavailable"))?;
    let dir = cache.join("updates");
    {
        let _guard = PUBLISH_LOCK.lock()
            .map_err(|_| crate::i18n_err::key("error.updateCacheUnavailable"))?;
        DOWNLOAD.ensure_active(seq)?;
        std::fs::create_dir_all(&dir)
            .map_err(|_| crate::i18n_err::key("error.updateCacheDirUnavailable"))?;
    }
    let part = PartialApk(dir.join(APK_PART));
    let response = transfer.connect(fetch_apk(asset.url)).await?;
    let (bytes, sha256) = stream_apk(&transfer, response, &part.0, "error.updateWriteStorageFailed").await?;
    let final_name = apk_cache_filename(APK_PREFIX, &asset.version, &sha256);
    {
        let _guard = PUBLISH_LOCK.lock()
            .map_err(|_| crate::i18n_err::key("error.updateCacheUnavailable"))?;
        DOWNLOAD.ensure_active(seq)?;
        remove_stale_apks(&dir);
        std::fs::rename(&part.0, dir.join(&final_name))
            .map_err(|_| crate::i18n_err::key("error.updatePreparePackageFailed"))?;
    }
    transfer.progress("ready", bytes, Some(bytes), Some(100));
    Ok(json!({"ok": true, "size": bytes, "sha256": sha256, "source": RELEASE_HOST}))
}
