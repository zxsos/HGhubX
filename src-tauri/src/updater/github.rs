//! Official updater transport. Every request and redirect uses the common
//! DNS-pinning/network policy; signed asset queries are never exposed or logged.

use super::REPO;
use std::time::Duration;
use url::Url;

async fn get_once(target: &Url, timeout: Duration, accept: &str, public_dns: bool) -> Result<reqwest::Response, String> {
    let (pinned, client) = crate::net::client_for_dns(target.as_str(), public_dns).await?;
    client.get(pinned).timeout(timeout).header("Accept", accept).send().await
        .map_err(|err| crate::net::err_text(&err))
}

async fn get(target: &Url, timeout: Duration, accept: &str) -> Result<reqwest::Response, String> {
    match get_once(target, timeout, accept, false).await {
        Err(error) if !crate::net::proxy_active(target) && crate::media_dns::eligible(target, &error) =>
            get_once(target, timeout, accept, true).await,
        result => result,
    }
}

pub(super) async fn latest() -> Result<reqwest::Response, String> {
    let url = Url::parse(&format!("https://api.github.com/repos/{REPO}/releases/latest"))
        .expect("official release API URL");
    // The catalogue endpoint is fixed and not allowed to redirect.
    get(&url, Duration::from_secs(12), "application/vnd.github+json").await
}

pub(super) async fn asset(url: Url, timeout: Duration) -> Result<reqwest::Response, String> {
    const REDIRECTS: usize = 5;
    let mut target = url;
    for hop in 0..=REDIRECTS {
        let response = get(&target, timeout, "application/octet-stream").await?;
        if !matches!(response.status().as_u16(), 301 | 302 | 303 | 307 | 308) {
            return Ok(response);
        }
        if hop == REDIRECTS {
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
