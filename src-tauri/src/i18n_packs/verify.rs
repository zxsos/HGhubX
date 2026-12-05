//! Ed25519 signature verification and SHA-256 helpers for official i18n packs.
//!
//! To enable mirror-accelerated `registry.v2.json` fetching with Ed25519 trust anchor:
//!   1. Run `node scripts/build-i18n-registry.mjs --keygen`
//!   2. Add `("k1", "<base64url-32-byte-public-key>")` into `TRUSTED_KEYS` below
//!   3. Store the generated PKCS#8 private key PEM in GitHub Environment `i18n-packs-publish`
//!      secret `I18N_PACKS_SIGNING_PRIVATE_KEY`
//!
//! While `TRUSTED_KEYS` is empty, `net.rs` enforces strict dual-track mode:
//! `registry.v2.json` is fetched exclusively via direct GitHub Release (with redirect whitelist),
//! while mirrors are only used to accelerate pack JSON downloads locked by `fileSha256`.

use base64::engine::general_purpose::URL_SAFE_NO_PAD as B64_URL;
use base64::Engine;
use ring::signature::{UnparsedPublicKey, ED25519};
use serde::Deserialize;

pub(crate) const TRUSTED_KEYS: &[(&str, &str)] = &[];

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RegistrySignatureDoc {
    key_id: String,
    algorithm: String,
    signature: String,
}

#[allow(clippy::const_is_empty)]
pub(crate) fn has_trusted_keys() -> bool {
    !TRUSTED_KEYS.is_empty()
}

pub(crate) fn sha256_hex(data: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let digest = ring::digest::digest(&ring::digest::SHA256, data);
    let mut out = String::with_capacity(64);
    for &b in digest.as_ref() {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

pub(crate) fn verify_registry_signature(
    registry_bytes: &[u8],
    sig_bytes: &[u8],
) -> Result<(), String> {
    let sig_doc: RegistrySignatureDoc =
        serde_json::from_slice(sig_bytes).map_err(|_| "语言目录签名格式无效".to_string())?;
    if !sig_doc.algorithm.eq_ignore_ascii_case("ed25519") {
        return Err("不支持的语言目录签名算法".into());
    }
    let Some((_, pub_b64)) = TRUSTED_KEYS
        .iter()
        .find(|(id, _)| *id == sig_doc.key_id.trim())
    else {
        return Err("语言目录签名密钥不受信任".into());
    };
    let raw_pub = B64_URL
        .decode(pub_b64.trim().as_bytes())
        .map_err(|_| "内置语言包公钥配置无效".to_string())?;
    if raw_pub.len() != 32 {
        return Err("内置语言包公钥长度无效".into());
    }
    let sig_raw = B64_URL
        .decode(sig_doc.signature.trim().as_bytes())
        .map_err(|_| "语言目录签名编码无效".to_string())?;
    if sig_raw.len() != 64 {
        return Err("语言目录签名长度无效".into());
    }
    UnparsedPublicKey::new(&ED25519, &raw_pub)
        .verify(registry_bytes, &sig_raw)
        .map_err(|_| "语言目录签名校验失败：内容可能已被篡改".into())
}

pub(crate) fn check_revision_monotonic(
    prev_revision: Option<u64>,
    next_revision: u64,
) -> Result<(), String> {
    if prev_revision.is_some_and(|prev| next_revision < prev) {
        return Err("检测到语言目录版本回退，已拒绝更新".into());
    }
    Ok(())
}
