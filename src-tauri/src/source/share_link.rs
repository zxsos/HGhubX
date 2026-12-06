//! Multi-provider anonymous short-link uploader for source share payloads.
//!
//! Order of preference:
//! 1. `shz.al` — primary (fastest, shortest link, explicit 24h TTL via `e=1d`).
//! 2. `pb.nichi.co` — fallback 1 (direct Caddy host, raw text POST).
//! 3. `bpa.st` — fallback 2 (Pinnwand JSON API, explicit `1day` TTL, `/raw/<slug>`).
//! 4. `nullpaste.org` — fallback 3 (raw text POST with `NP-Expiry: 1d`).
//!
//! Every provider call goes through `host_http_request` with strict origin pinning,
//! bounded timeout, and strict HTTPS + allowlisted host + safe path validation on
//! the returned URL. Never logs payload contents or provider deletion tokens.

use super::manifest::MAX_SHARE_LINK_PAYLOAD_BYTES;
use super::runtime::host_http_request_with_body_limit;
use serde_json::{json, Value};
use std::collections::HashMap;

const SHARE_LINK_TIMEOUT_SECS: u64 = 20;
const MAX_SHARE_RESPONSE_BYTES: usize = 16 * 1024;
const MULTIPART_BOUNDARY_BASE: &str = "----HGhubX.Share.Boundary.v1";

#[derive(Clone, Copy)]
enum ShareProvider {
    ShzAl,
    PbNichi,
    BpaSt,
    NullPaste,
}

const PROVIDERS: [ShareProvider; 4] = [
    ShareProvider::ShzAl,
    ShareProvider::PbNichi,
    ShareProvider::BpaSt,
    ShareProvider::NullPaste,
];

enum ProviderFailure {
    TooLarge,
    RateLimited,
    Http(u16),
    InvalidResponse,
    Transport(String),
}

fn safe_slug_segment(seg: &str) -> bool {
    !seg.is_empty()
        && seg != "."
        && seg != ".."
        && seg
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

fn validate_https_host_url(raw: &str, expected_host: &str) -> Result<url::Url, ProviderFailure> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err(ProviderFailure::InvalidResponse);
    }
    let parsed = url::Url::parse(trimmed).map_err(|_| ProviderFailure::InvalidResponse)?;
    let valid_host = parsed
        .host_str()
        .is_some_and(|h| h.eq_ignore_ascii_case(expected_host));
    if parsed.scheme() != "https"
        || !valid_host
        || parsed.port().is_some()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return Err(ProviderFailure::InvalidResponse);
    }
    Ok(parsed)
}

fn parse_single_segment_link(raw: &str, expected_host: &str) -> Result<String, ProviderFailure> {
    let parsed = validate_https_host_url(raw, expected_host)?;
    let path = parsed.path().trim_matches('/');
    if !safe_slug_segment(path) {
        return Err(ProviderFailure::InvalidResponse);
    }
    Ok(parsed.to_string())
}

fn parse_shz_al_response(text: &str) -> Result<String, ProviderFailure> {
    let json: Value = serde_json::from_str(text).map_err(|_| ProviderFailure::InvalidResponse)?;
    let raw_url = json
        .get("url")
        .and_then(Value::as_str)
        .ok_or(ProviderFailure::InvalidResponse)?;
    parse_single_segment_link(raw_url, "shz.al")
}

fn parse_pb_nichi_response(text: &str) -> Result<String, ProviderFailure> {
    parse_single_segment_link(text, "pb.nichi.co")
}

fn parse_bpa_st_response(text: &str) -> Result<String, ProviderFailure> {
    let json: Value = serde_json::from_str(text).map_err(|_| ProviderFailure::InvalidResponse)?;
    let raw_url = json
        .get("link")
        .and_then(Value::as_str)
        .ok_or(ProviderFailure::InvalidResponse)?;
    let parsed = validate_https_host_url(raw_url, "bpa.st")?;
    let slug = parsed.path().trim_matches('/');
    if !safe_slug_segment(slug) || slug.eq_ignore_ascii_case("raw") {
        return Err(ProviderFailure::InvalidResponse);
    }
    Ok(format!("https://bpa.st/raw/{slug}"))
}

fn parse_nullpaste_response(text: &str) -> Result<String, ProviderFailure> {
    let json: Value = serde_json::from_str(text).map_err(|_| ProviderFailure::InvalidResponse)?;
    if let Some(raw_url) = json.get("raw_url").and_then(Value::as_str) {
        let parsed = validate_https_host_url(raw_url, "nullpaste.org")?;
        let path = parsed.path().trim_matches('/');
        let rest = path
            .strip_prefix("raw/")
            .ok_or(ProviderFailure::InvalidResponse)?;
        if !safe_slug_segment(rest) {
            return Err(ProviderFailure::InvalidResponse);
        }
        return Ok(parsed.to_string());
    }
    let id = json
        .get("id")
        .and_then(Value::as_str)
        .ok_or(ProviderFailure::InvalidResponse)?;
    if !safe_slug_segment(id) {
        return Err(ProviderFailure::InvalidResponse);
    }
    Ok(format!("https://nullpaste.org/raw/{id}"))
}

fn build_shz_multipart(payload: &str) -> (String, String) {
    let mut boundary = MULTIPART_BOUNDARY_BASE.to_string();
    while payload.contains(&boundary) {
        boundary.push_str(".x");
    }
    let body = format!(
        "--{boundary}\r\nContent-Disposition: form-data; name=\"c\"\r\n\r\n{payload}\r\n--{boundary}\r\nContent-Disposition: form-data; name=\"e\"\r\n\r\n1d\r\n--{boundary}--\r\n"
    );
    let content_type = format!("multipart/form-data; boundary={boundary}");
    (content_type, body)
}

async fn upload_via(provider: ShareProvider, payload: &str) -> Result<String, ProviderFailure> {
    let mut headers = HashMap::with_capacity(3);
    let (endpoint, origin, body_owned): (&str, &str, Option<String>) = match provider {
        ShareProvider::ShzAl => {
            let (content_type, body) = build_shz_multipart(payload);
            headers.insert("Content-Type".to_string(), content_type);
            headers.insert("Accept".to_string(), "application/json".to_string());
            ("https://shz.al/", "https://shz.al", Some(body))
        }
        ShareProvider::PbNichi => {
            headers.insert(
                "Content-Type".to_string(),
                "text/plain; charset=utf-8".to_string(),
            );
            ("https://pb.nichi.co/", "https://pb.nichi.co", None)
        }
        ShareProvider::BpaSt => {
            let body = json!({
                "expiry": "1day",
                "files": [{ "lexer": "text", "content": payload }],
            })
            .to_string();
            headers.insert("Content-Type".to_string(), "application/json".to_string());
            headers.insert("Accept".to_string(), "application/json".to_string());
            ("https://bpa.st/api/v1/paste", "https://bpa.st", Some(body))
        }
        ShareProvider::NullPaste => {
            headers.insert(
                "Content-Type".to_string(),
                "text/plain; charset=utf-8".to_string(),
            );
            headers.insert("NP-Expiry".to_string(), "1d".to_string());
            headers.insert("Accept".to_string(), "application/json".to_string());
            (
                "https://nullpaste.org/api/v1/pastes",
                "https://nullpaste.org",
                None,
            )
        }
    };

    let allowed = [origin.to_string()];
    let body_ref = body_owned.as_deref().unwrap_or(payload);
    let resp = host_http_request_with_body_limit(
        "POST",
        endpoint,
        &headers,
        Some(body_ref),
        Some(&allowed),
        MAX_SHARE_LINK_PAYLOAD_BYTES + 4096,
        MAX_SHARE_RESPONSE_BYTES,
        SHARE_LINK_TIMEOUT_SECS,
    )
    .await
    .map_err(ProviderFailure::Transport)?;

    let status = resp.get("status").and_then(Value::as_u64).unwrap_or(0) as u16;
    if status == 206 || status == 413 {
        return Err(ProviderFailure::TooLarge);
    }
    if status == 429 {
        return Err(ProviderFailure::RateLimited);
    }
    if status != 200 && status != 201 {
        return Err(ProviderFailure::Http(status));
    }
    let text = resp.get("text").and_then(Value::as_str).unwrap_or("");
    match provider {
        ShareProvider::ShzAl => parse_shz_al_response(text),
        ShareProvider::PbNichi => parse_pb_nichi_response(text),
        ShareProvider::BpaSt => parse_bpa_st_response(text),
        ShareProvider::NullPaste => parse_nullpaste_response(text),
    }
}

fn failure_to_user_error(failure: ProviderFailure) -> String {
    match failure {
        ProviderFailure::TooLarge => crate::i18n_err::key("error.sourceSharePayloadTooLarge"),
        ProviderFailure::RateLimited => crate::i18n_err::key("error.sourceShareRateLimited"),
        ProviderFailure::Http(status) => {
            crate::i18n_err::fmt1("error.sourceShareUploadHttp", status)
        }
        ProviderFailure::InvalidResponse => {
            crate::i18n_err::key("error.sourceShareInvalidResponse")
        }
        ProviderFailure::Transport(err) => err,
    }
}

pub(crate) async fn upload_share_link(payload: &str) -> Result<String, String> {
    let mut failures = Vec::with_capacity(PROVIDERS.len());
    for provider in PROVIDERS {
        match upload_via(provider, payload).await {
            Ok(url) => return Ok(url),
            Err(failure) => failures.push(failure),
        }
    }
    if failures.iter().all(|f| matches!(f, ProviderFailure::RateLimited)) {
        return Err(crate::i18n_err::key("error.sourceShareRateLimited"));
    }
    if failures.iter().all(|f| matches!(f, ProviderFailure::TooLarge)) {
        return Err(crate::i18n_err::key("error.sourceSharePayloadTooLarge"));
    }
    let primary = failures
        .into_iter()
        .next()
        .unwrap_or(ProviderFailure::InvalidResponse);
    Err(failure_to_user_error(primary))
}
