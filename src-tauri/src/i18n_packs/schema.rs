//! Strict schema, BCP-47 locale, asset-name, and content validation for i18n packs & registry.

use super::{
    verify, RegistryDocument, MAX_PACK_BYTES, MAX_REGISTRY_BYTES, PACK_SCHEMA_VERSION,
    REGISTRY_SCHEMA_VERSION,
};
use serde::Deserialize;
use std::collections::{HashMap, HashSet};

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ParsedPack {
    pub schema_version: String,
    pub locale: String,
    pub name: String,
    pub native_name: String,
    pub html_lang: String,
    pub dir: String,
    pub pack_version: String,
    pub author: String,
    pub messages: HashMap<String, String>,
}

fn has_unsafe_control_or_bidi(text: &str) -> bool {
    text.chars().any(|c| {
        let code = c as u32;
        c.is_control()
            || matches!(
                code,
                0x200E..=0x200F | 0x202A..=0x202E | 0x2066..=0x2069 | 0x061C | 0xFEFF
            )
    })
}

fn is_valid_script(part: &str) -> bool {
    let bytes = part.as_bytes();
    bytes.len() == 4
        && bytes[0].is_ascii_uppercase()
        && bytes[1..].iter().all(u8::is_ascii_lowercase)
}

fn is_valid_region(part: &str) -> bool {
    let bytes = part.as_bytes();
    (bytes.len() == 2 && bytes.iter().all(u8::is_ascii_uppercase))
        || (bytes.len() == 3 && bytes.iter().all(u8::is_ascii_digit))
}

fn is_valid_bcp47(tag: &str) -> bool {
    if tag.is_empty() || tag.len() > 32 {
        return false;
    }
    let parts: Vec<&str> = tag.split('-').collect();
    if parts.is_empty() || parts.len() > 3 {
        return false;
    }
    let lang = parts[0].as_bytes();
    if !(2..=3).contains(&lang.len()) || !lang.iter().all(u8::is_ascii_lowercase) {
        return false;
    }
    match parts.len() {
        1 => true,
        2 => is_valid_script(parts[1]) || is_valid_region(parts[1]),
        3 => is_valid_script(parts[1]) && is_valid_region(parts[2]),
        _ => false,
    }
}

pub(crate) fn validate_locale(raw: &str) -> Result<String, String> {
    if raw != raw.trim() || !is_valid_bcp47(raw) {
        return Err("无效的语言标识".into());
    }
    if raw.eq_ignore_ascii_case("zh-cn") {
        return Err("简体中文为内置基准语言，无需下载或移除".into());
    }
    Ok(raw.to_string())
}

pub(crate) fn validate_semver(raw: &str) -> bool {
    let mut parts = raw.split('.');
    (0..3).all(|_| {
        parts.next().is_some_and(|part| {
            !part.is_empty()
                && (part == "0" || !part.starts_with('0'))
                && part.bytes().all(|b| b.is_ascii_digit())
                && part.parse::<u64>().is_ok()
        })
    }) && parts.next().is_none()
}

pub(crate) fn validate_sha256_hex(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.len() == 64 && trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
        Ok(trimmed.to_ascii_lowercase())
    } else {
        Err("语言包校验摘要格式无效".into())
    }
}

fn is_valid_semantic_key(key: &str) -> bool {
    if key.is_empty() || key.len() > 96 {
        return false;
    }
    let mut parts = key.split('.');
    let mut count = 0usize;
    for part in &mut parts {
        let bytes = part.as_bytes();
        if bytes.is_empty()
            || !bytes[0].is_ascii_lowercase()
            || !bytes[1..].iter().all(u8::is_ascii_alphanumeric)
        {
            return false;
        }
        count += 1;
    }
    count >= 2
}

pub(crate) fn validate_asset_name(asset: &str, locale: &str, sha256: &str) -> Result<(), String> {
    if sha256.len() < 8 {
        return Err("语言包校验摘要无效".into());
    }
    let expected = format!("{locale}.v2.{}.json", &sha256[..8]);
    if asset != expected
        || asset.contains('/')
        || asset.contains('\\')
        || asset.contains("..")
    {
        return Err("语言包资产文件名不受信任".into());
    }
    Ok(())
}

pub(crate) fn validate_pack_bytes(
    bytes: &[u8],
    expected_locale: &str,
    expected_sha256: Option<&str>,
) -> Result<(ParsedPack, String), String> {
    if bytes.is_empty() || bytes.len() > MAX_PACK_BYTES {
        return Err("语言包体积超出安全限制".into());
    }
    if bytes.starts_with(b"\xEF\xBB\xBF") {
        return Err("语言包不得包含 UTF-8 BOM".into());
    }
    let actual_sha = verify::sha256_hex(bytes);
    if let Some(expected) = expected_sha256 {
        let normalized = validate_sha256_hex(expected)?;
        if actual_sha != normalized {
            return Err("语言包完整性校验失败（SHA-256 不匹配）".into());
        }
    }
    let pack: ParsedPack =
        serde_json::from_slice(bytes).map_err(|_| "语言包 JSON 格式无效".to_string())?;
    if pack.schema_version != PACK_SCHEMA_VERSION {
        return Err("不支持的语言包格式版本".into());
    }
    if pack.locale != expected_locale {
        return Err("语言包标识与请求语言不一致".into());
    }
    if pack.dir != "ltr" {
        return Err("当前版本暂不支持该文字排版方向".into());
    }
    if !validate_semver(&pack.pack_version) {
        return Err("语言包版本号格式无效".into());
    }
    if !is_valid_bcp47(&pack.html_lang) {
        return Err("语言包 htmlLang 格式无效".into());
    }
    for (label, value) in [
        ("name", pack.name.as_str()),
        ("nativeName", pack.native_name.as_str()),
        ("author", pack.author.as_str()),
    ] {
        let trimmed = value.trim();
        if trimmed.is_empty() || trimmed.len() > 80 || has_unsafe_control_or_bidi(value) {
            return Err(format!("语言包元数据字段 {label} 无效"));
        }
    }
    if pack
        .messages
        .keys()
        .any(|k| !is_valid_semantic_key(k))
    {
        return Err("语言包包含无效的语义键名".into());
    }
    Ok((pack, actual_sha))
}

pub(crate) fn validate_registry_doc(doc: &mut RegistryDocument) -> Result<(), String> {
    if doc.schema_version != REGISTRY_SCHEMA_VERSION {
        return Err("不支持的语言目录版本".into());
    }
    if doc.revision == 0 {
        return Err("语言目录修订号无效".into());
    }
    doc.source_keys_sha256 = validate_sha256_hex(&doc.source_keys_sha256)?;
    let mut seen = HashSet::with_capacity(doc.packs.len());
    for entry in &mut doc.packs {
        let locale = validate_locale(&entry.locale)?;
        let lower = locale.to_ascii_lowercase();
        if !seen.insert(lower) {
            return Err("语言目录包含重复语言项".into());
        }
        let sha = validate_sha256_hex(&entry.file_sha256)?;
        validate_asset_name(&entry.asset, &locale, &sha)?;
        if entry.dir != "ltr"
            || !validate_semver(&entry.pack_version)
            || !is_valid_bcp47(&entry.html_lang)
            || entry.size_bytes == 0
            || entry.size_bytes > MAX_PACK_BYTES as u64
            || !matches!(entry.tier.as_str(), "official" | "community")
        {
            return Err("语言目录条目字段无效".into());
        }
        for value in [&entry.name, &entry.native_name, &entry.author] {
            let trimmed = value.trim();
            if trimmed.is_empty() || trimmed.len() > 80 || has_unsafe_control_or_bidi(value) {
                return Err("语言目录条目元数据无效".into());
            }
        }
        entry.file_sha256 = sha;
        entry.coverage = entry.coverage.min(100);
    }
    Ok(())
}

pub(crate) fn validate_registry_bytes(bytes: &[u8]) -> Result<RegistryDocument, String> {
    if bytes.is_empty() || bytes.len() > MAX_REGISTRY_BYTES {
        return Err("语言目录体积超出安全限制".into());
    }
    if bytes.starts_with(b"\xEF\xBB\xBF") {
        return Err("语言目录格式无效".into());
    }
    let mut doc: RegistryDocument =
        serde_json::from_slice(bytes).map_err(|_| "语言目录 JSON 格式无效".to_string())?;
    validate_registry_doc(&mut doc)?;
    Ok(doc)
}
