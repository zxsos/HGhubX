//! Source package manifest, share-code (`hghubx-src://`) codec, and schema validation.

use base64::engine::general_purpose::URL_SAFE_NO_PAD as B64_URL;
use base64::Engine;
use flate2::read::GzDecoder;
use flate2::write::GzEncoder;
use flate2::Compression;
use serde::{Deserialize, Serialize};
use std::io::{Read, Write};

pub const SHARE_CODE_PREFIX: &str = "hghubx-src://";
pub const CURRENT_SCHEMA_VERSION: u32 = 1;
pub const SUPPORTED_API_VERSION: &str = "1";
pub const MAX_SHARE_CODE_BYTES: usize = 512 * 1024;
pub const MAX_PACKAGE_JSON_BYTES: usize = 512 * 1024;
pub const MAX_CODE_BYTES: usize = 256 * 1024;
pub const MAX_ORIGINS: usize = 16;
pub const MAX_UPDATE_URLS: usize = 8;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SourceRuntime {
    pub kind: String,
    #[serde(default = "default_entry")]
    pub entry: String,
}

fn default_entry() -> String {
    "inline".into()
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SourceNetwork {
    #[serde(default)]
    pub origins: Vec<String>,
    #[serde(default)]
    pub media_origins: Vec<String>,
    #[serde(default)]
    pub publish_origins: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CatalogCapabilities {
    #[serde(default)]
    pub categories: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub topics: Option<bool>,
    #[serde(default)]
    pub tags: bool,
    #[serde(default)]
    pub rankings: bool,
    #[serde(default)]
    pub authors: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DetailCapabilities {
    #[serde(default)]
    pub episodes: bool,
    #[serde(default)]
    pub related: bool,
    #[serde(default)]
    pub comments: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PlaybackCapabilities {
    #[serde(default)]
    pub hls: bool,
    #[serde(default)]
    pub mp4: bool,
    #[serde(default)]
    pub subtitles: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SourceCapabilities {
    #[serde(default)]
    pub home: bool,
    #[serde(default)]
    pub search: bool,
    #[serde(default)]
    pub catalog: CatalogCapabilities,
    #[serde(default)]
    pub detail: DetailCapabilities,
    #[serde(default)]
    pub playback: PlaybackCapabilities,
    #[serde(default)]
    pub posts: bool,
    #[serde(default)]
    pub account: bool,
    #[serde(default)]
    pub lines: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ImageDecryptConfig {
    pub algorithm: String,
    pub key: String,
    pub iv: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SourceMediaConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image_decrypt: Option<ImageDecryptConfig>,
}

fn is_false(value: &bool) -> bool {
    !*value
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(untagged)]
pub enum CatalogSort {
    Key(String),
    Named {
        key: String,
        name: String,
        #[serde(default, skip_serializing_if = "is_false")]
        default: bool,
    },
}

impl CatalogSort {
    fn is_valid(&self) -> bool {
        match self {
            Self::Key(key) => !key.trim().is_empty() && key.chars().count() <= 32,
            Self::Named { key, name, .. } => {
                let key = key.trim();
                let name = name.trim();
                !key.is_empty()
                    && key.chars().count() <= 32
                    && !name.is_empty()
                    && name.chars().count() <= 32
            }
        }
    }

    fn is_default(&self) -> bool {
        matches!(self, Self::Named { default: true, .. })
    }
}

fn has_multiple_default_sorts(sorts: &[CatalogSort]) -> bool {
    sorts.iter().filter(|sort| sort.is_default()).count() > 1
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CatalogPreview {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cate: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub more_label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub more_cate: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub more_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub more_kind: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CatalogChannel {
    pub id: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub sorts: Vec<CatalogSort>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preview: Option<CatalogPreview>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CatalogShortcut {
    pub id: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub sorts: Vec<CatalogSort>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SourceCatalogConfig {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub shortcuts: Vec<CatalogShortcut>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub channels: Vec<CatalogChannel>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SourceLinksConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub video_id_path_pattern: Option<String>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum AuthFieldType {
    Text,
    Email,
    Tel,
    Password,
    Code,
    Captcha,
    Turnstile,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SourceAuthField {
    pub name: String,
    #[serde(rename = "type")]
    pub field_type: AuthFieldType,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub placeholder: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub required: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min_length: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_length: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_complete: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub confirm_of: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_field: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub purpose: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub send_label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cooldown_secs: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub site_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub action: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SourceAuthFormConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fields: Option<Vec<SourceAuthField>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub submit_label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notice: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SourceAccountFeatures {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub favorites: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub history: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub following: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profile: Option<bool>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SourceAccountConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub login: Option<SourceAuthFormConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub register: Option<SourceAuthFormConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub features: Option<SourceAccountFeatures>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SourceManifest {
    pub schema_version: u32,
    pub id: String,
    pub name: String,
    pub version: String,
    pub api_version: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub author: String,
    pub runtime: SourceRuntime,
    #[serde(default)]
    pub network: SourceNetwork,
    #[serde(default)]
    pub capabilities: SourceCapabilities,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub media: Option<SourceMediaConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub catalog: Option<SourceCatalogConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub links: Option<SourceLinksConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account: Option<SourceAccountConfig>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SourceSignature {
    pub algorithm: String,
    #[serde(default)]
    pub key_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub public_key: Option<String>,
    pub sig: String,
}

#[derive(Debug, Default)]
pub(crate) struct CachedCodeSha256(std::sync::OnceLock<String>);

impl Clone for CachedCodeSha256 {
    fn clone(&self) -> Self {
        // Start uninitialized on deep clone so mutating `code` afterwards never returns a stale digest;
        // `Arc<SourcePackage>` clones share the initialized cache in place.
        Self::default()
    }
}

impl PartialEq for CachedCodeSha256 {
    fn eq(&self, _other: &Self) -> bool {
        true
    }
}

impl Eq for CachedCodeSha256 {}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SourcePackage {
    pub schema_version: u32,
    pub manifest: SourceManifest,
    pub code: String,
    #[serde(default)]
    pub update_urls: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub signature: Option<SourceSignature>,
    #[serde(skip)]
    pub(crate) code_sha256: CachedCodeSha256,
}

impl SourcePackage {
    pub(crate) fn code_sha256(&self) -> &str {
        self.code_sha256.0.get_or_init(|| {
            let digest = ring::digest::digest(&ring::digest::SHA256, self.code.as_bytes());
            let mut hex = String::with_capacity(64);
            for b in digest.as_ref() {
                use std::fmt::Write;
                let _ = write!(&mut hex, "{b:02x}");
            }
            hex
        })
    }
}

/// Encode a `SourcePackage` as a Legado-style clipboard share code (`hghubx-src://<gzip+b64url>`).
pub fn encode_share_code(pkg: &SourcePackage) -> Result<String, String> {
    let raw = serde_json::to_vec(pkg).map_err(|e| format!("序列化视频源失败：{e}"))?;
    if raw.len() > MAX_PACKAGE_JSON_BYTES {
        return Err("视频源体积超出限制（最大 512 KB）".into());
    }
    let mut enc = GzEncoder::new(Vec::new(), Compression::best());
    enc.write_all(&raw)
        .map_err(|e| format!("压缩分享口令失败：{e}"))?;
    let gz = enc.finish().map_err(|e| format!("结束压缩失败：{e}"))?;
    Ok(format!("{SHARE_CODE_PREFIX}{}", B64_URL.encode(gz)))
}

/// Decode either a `hghubx-src://` share code or raw JSON text into a `SourcePackage`.
pub fn decode_package_input(raw: &str) -> Result<SourcePackage, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("请输入视频源口令、JSON 内容或 HTTPS 链接".into());
    }
    if trimmed.len() > MAX_SHARE_CODE_BYTES {
        return Err("视频源输入体积超出限制（最大 512 KB）".into());
    }
    if let Some(rest) = trimmed.strip_prefix(SHARE_CODE_PREFIX) {
        let compact: String = rest.chars().filter(|c| !c.is_whitespace()).collect();
        let gz = B64_URL
            .decode(compact.as_bytes())
            .map_err(|_| "分享口令编码无效（Base64URL 解码失败）")?;
        let decoder = GzDecoder::new(&gz[..]);
        let mut out = Vec::new();
        decoder
            .take(MAX_PACKAGE_JSON_BYTES as u64 + 1)
            .read_to_end(&mut out)
            .map_err(|_| "分享口令解压失败，请确认复制完整")?;
        if out.len() > MAX_PACKAGE_JSON_BYTES {
            return Err("分享口令解压后超出大小上限（最大 512 KB）".into());
        }
        return serde_json::from_slice::<SourcePackage>(&out)
            .map_err(|e| format!("分享口令内容格式无效：{e}"));
    }
    if trimmed.starts_with('{') {
        if trimmed.len() > MAX_PACKAGE_JSON_BYTES {
            return Err("视频源 JSON 超出大小上限（最大 512 KB）".into());
        }
        return serde_json::from_str::<SourcePackage>(trimmed)
            .map_err(|e| format!("视频源 JSON 格式无效：{e}"));
    }
    Err("无法识别的格式：请粘贴 hghubx-src:// 口令、JSON 文本或 https:// 链接".into())
}

pub fn parse_semver(version: &str) -> Option<(u32, u32, u32)> {
    let core = version.trim().split('-').next()?;
    let mut parts = core.split('.');
    let major = parts.next()?.parse::<u32>().ok()?;
    let minor = parts.next()?.parse::<u32>().ok()?;
    let patch = parts.next()?.parse::<u32>().ok()?;
    if parts.next().is_some() {
        return None;
    }
    Some((major, minor, patch))
}

pub fn semver_gt(candidate: &str, current: &str) -> bool {
    match (parse_semver(candidate), parse_semver(current)) {
        (Some(a), Some(b)) => a > b,
        _ => false,
    }
}

pub fn is_safe_id(id: &str) -> bool {
    (3..=96).contains(&id.len())
        && !id.contains("..")
        && id.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'.' | b'-' | b'_'))
        && id.as_bytes().first().is_some_and(|b| b.is_ascii_alphanumeric())
        && id.as_bytes().last().is_some_and(|b| b.is_ascii_alphanumeric())
}

pub fn is_reserved_auth_field_name(name: &str) -> bool {
    matches!(
        name,
        "__proto__"
            | "prototype"
            | "constructor"
            | "fields"
            | "challenges"
            | "expectedUserId"
            | "expectedOrigin"
            | "credentialOrigin"
    )
}

pub fn is_valid_auth_field_name(name: &str) -> bool {
    (1..=40).contains(&name.len())
        && !is_reserved_auth_field_name(name)
        && name.as_bytes().first().is_some_and(u8::is_ascii_alphabetic)
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

fn validate_safe_ui_text(raw: &str, field_path: &str, max_chars: usize) -> Result<(), String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.chars().count() > max_chars
        || trimmed.contains('<')
        || trimmed.contains('>')
        || trimmed.chars().any(char::is_control)
    {
        return Err(format!(
            "{field_path} 无效（不能为空、不超过 {max_chars} 字符且不含 HTML 标签或控制字符）"
        ));
    }
    Ok(())
}

fn is_valid_ascii_token(raw: &str, max_len: usize) -> bool {
    (1..=max_len).contains(&raw.len())
        && raw
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

fn is_allowed_auto_complete(raw: &str) -> bool {
    matches!(
        raw,
        "username"
            | "email"
            | "tel"
            | "current-password"
            | "new-password"
            | "one-time-code"
            | "nickname"
            | "off"
    )
}

fn validate_auth_form(
    form: &SourceAuthFormConfig,
    mode: &str,
    allow_disable: bool,
) -> Result<(), String> {
    if form.enabled == Some(false) && !allow_disable {
        return Err(format!("account.{mode}.enabled 不能设为 false"));
    }
    if let Some(submit_label) = form.submit_label.as_deref() {
        validate_safe_ui_text(submit_label, &format!("account.{mode}.submitLabel"), 32)?;
    }
    if let Some(notice) = form.notice.as_deref() {
        validate_safe_ui_text(notice, &format!("account.{mode}.notice"), 200)?;
    }
    let Some(fields) = form.fields.as_deref() else {
        return Ok(());
    };
    if form.enabled != Some(false) && fields.is_empty() {
        return Err(format!("account.{mode}.fields 至少需要 1 个字段"));
    }
    if fields.len() > 12 {
        return Err(format!("account.{mode}.fields 数量超出限制（最多 12 个）"));
    }

    let mut seen: std::collections::HashMap<&str, AuthFieldType> =
        std::collections::HashMap::with_capacity(fields.len());
    let mut code_count = 0usize;
    let mut captcha_count = 0usize;
    let mut turnstile_count = 0usize;

    for (idx, f) in fields.iter().enumerate() {
        let path = format!("account.{mode}.fields[{idx}]");
        if !is_valid_auth_field_name(&f.name) {
            return Err(format!(
                "{path}.name 无效（需为 1~40 位 ASCII 字母开头的标识符且不可使用保留字段名）"
            ));
        }
        if seen.insert(f.name.as_str(), f.field_type).is_some() {
            return Err(format!("{path}.name 存在重复字段名：{}", f.name));
        }
        validate_safe_ui_text(&f.label, &format!("{path}.label"), 40)?;
        if let Some(ph) = f.placeholder.as_deref() {
            validate_safe_ui_text(ph, &format!("{path}.placeholder"), 80)?;
        }
        if let Some(hint) = f.hint.as_deref() {
            validate_safe_ui_text(hint, &format!("{path}.hint"), 120)?;
        }
        if f.field_type == AuthFieldType::Turnstile {
            turnstile_count += 1;
            if f.min_length.is_some() || f.max_length.is_some() || f.auto_complete.is_some() {
                return Err(format!("{path}（turnstile）不支持 minLength/maxLength/autoComplete"));
            }
        } else {
            if let Some(min) = f.min_length {
                if min > 256 {
                    return Err(format!("{path}.minLength 不能超过 256"));
                }
            }
            if let Some(max) = f.max_length {
                if max > 256 {
                    return Err(format!("{path}.maxLength 不能超过 256"));
                }
            }
            if let (Some(min), Some(max)) = (f.min_length, f.max_length) {
                if min > max {
                    return Err(format!("{path}.minLength 不能大于 maxLength"));
                }
            }
            if let Some(ac) = f.auto_complete.as_deref() {
                if !is_allowed_auto_complete(ac) {
                    return Err(format!("{path}.autoComplete 不在允许白名单内"));
                }
            }
        }

        match f.field_type {
            AuthFieldType::Code => code_count += 1,
            AuthFieldType::Captcha => captcha_count += 1,
            _ => {}
        }

        if f.confirm_of.is_some() && f.field_type != AuthFieldType::Password {
            return Err(format!("{path}.confirmOf 仅允许用于 password 字段"));
        }
        if f.target_field.is_some() && f.field_type != AuthFieldType::Code {
            return Err(format!("{path}.targetField 仅允许用于 code 字段"));
        }
        if f.send_label.is_some() && f.field_type != AuthFieldType::Code {
            return Err(format!("{path}.sendLabel 仅允许用于 code 字段"));
        }
        if f.cooldown_secs.is_some() && f.field_type != AuthFieldType::Code {
            return Err(format!("{path}.cooldownSecs 仅允许用于 code 字段"));
        }
        if f.purpose.is_some()
            && !matches!(f.field_type, AuthFieldType::Code | AuthFieldType::Captcha)
        {
            return Err(format!("{path}.purpose 仅允许用于 code 或 captcha 字段"));
        }
        if (f.site_key.is_some() || f.action.is_some())
            && f.field_type != AuthFieldType::Turnstile
        {
            return Err(format!("{path}.siteKey/action 仅允许用于 turnstile 字段"));
        }

        if let Some(send_label) = f.send_label.as_deref() {
            validate_safe_ui_text(send_label, &format!("{path}.sendLabel"), 24)?;
        }
        if let Some(secs) = f.cooldown_secs {
            if !(10..=600).contains(&secs) {
                return Err(format!("{path}.cooldownSecs 需在 10~600 之间"));
            }
        }
        if let Some(purpose) = f.purpose.as_deref() {
            if !is_valid_ascii_token(purpose, 32) {
                return Err(format!("{path}.purpose 需为 1~32 位 ASCII 字母/数字/下划线/横杠"));
            }
        }
        if let Some(site_key) = f.site_key.as_deref() {
            if !(1..=128).contains(&site_key.len())
                || !site_key.bytes().all(|b| b.is_ascii_graphic() && b != b'<' && b != b'>')
            {
                return Err(format!("{path}.siteKey 无效（需为 1~128 位可见 ASCII 字符）"));
            }
        }
        if let Some(action) = f.action.as_deref() {
            if !is_valid_ascii_token(action, 64) {
                return Err(format!("{path}.action 需为 1~64 位 ASCII 字母/数字/下划线/横杠"));
            }
        }
    }

    if code_count > 2 {
        return Err(format!("account.{mode}.fields 中 code 字段最多 2 个"));
    }
    if captcha_count > 2 {
        return Err(format!("account.{mode}.fields 中 captcha 字段最多 2 个"));
    }
    if turnstile_count > 1 {
        return Err(format!("account.{mode}.fields 中 turnstile 字段最多 1 个"));
    }

    let confirm_map: std::collections::HashMap<&str, &str> = fields
        .iter()
        .filter_map(|f| f.confirm_of.as_deref().map(|target| (f.name.as_str(), target)))
        .collect();

    for (idx, f) in fields.iter().enumerate() {
        let path = format!("account.{mode}.fields[{idx}]");
        if f.field_type == AuthFieldType::Code {
            let Some(target) = f.target_field.as_deref() else {
                return Err(format!("{path}.targetField 为必填项"));
            };
            if target == f.name {
                return Err(format!("{path}.targetField 不能指向自身"));
            }
            match seen.get(target) {
                Some(AuthFieldType::Text | AuthFieldType::Email | AuthFieldType::Tel) => {}
                _ => {
                    return Err(format!(
                        "{path}.targetField 必须指向同表单内的 text/email/tel 字段"
                    ));
                }
            }
        }
        if let Some(target) = f.confirm_of.as_deref() {
            if target == f.name {
                return Err(format!("{path}.confirmOf 不能指向自身"));
            }
            if seen.get(target) != Some(&AuthFieldType::Password) {
                return Err(format!("{path}.confirmOf 必须指向同表单内另一 password 字段"));
            }
            // Detect cycles in confirmOf chains.
            let mut cur = target;
            let mut visited = std::collections::HashSet::from([f.name.as_str()]);
            while let Some(&next) = confirm_map.get(cur) {
                if !visited.insert(cur) || next == f.name {
                    return Err(format!("{path}.confirmOf 存在循环引用"));
                }
                cur = next;
            }
        }
    }

    Ok(())
}

pub fn validate_account_config(account: &SourceAccountConfig) -> Result<(), String> {
    if let Some(login) = account.login.as_ref() {
        validate_auth_form(login, "login", false)?;
    }
    if let Some(register) = account.register.as_ref() {
        validate_auth_form(register, "register", true)?;
    }
    Ok(())
}

fn validate_origin_list(label: &str, list: &[String], max: usize) -> Result<(), String> {
    if list.len() > max {
        return Err(format!("{label} 数量超出限制（最多 {max} 个）"));
    }
    for raw in list {
        let parsed = crate::network_policy::parse_target(raw)
            .map_err(|e| format!("{label} 包含非法地址（{raw}）：{e}"))?;
        if parsed.scheme() != "https" {
            return Err(format!("{label} 必须使用 https:// 地址：{raw}"));
        }
    }
    Ok(())
}

pub fn validate_package(pkg: &SourcePackage) -> Result<(), String> {
    if pkg.schema_version != CURRENT_SCHEMA_VERSION || pkg.manifest.schema_version != CURRENT_SCHEMA_VERSION {
        return Err(format!(
            "不支持的视频源格式版本（schemaVersion={}，当前支持 {}）",
            pkg.schema_version, CURRENT_SCHEMA_VERSION
        ));
    }
    if pkg.manifest.api_version.trim() != SUPPORTED_API_VERSION {
        return Err(format!(
            "不兼容的契约版本（apiVersion={}，当前客户端支持 {}）",
            pkg.manifest.api_version, SUPPORTED_API_VERSION
        ));
    }
    if !is_safe_id(&pkg.manifest.id) {
        return Err("视频源 id 无效：仅允许 3~96 位小写字母、数字、点、横杠或下划线".into());
    }
    if parse_semver(&pkg.manifest.version).is_none() || pkg.manifest.version.len() > 32 || pkg.manifest.version.contains("..") || pkg.manifest.version.contains('/') || pkg.manifest.version.contains('\\') {
        return Err("视频源版本号必须符合语义化版本（如 1.0.0）".into());
    }
    let name = pkg.manifest.name.trim();
    if name.is_empty() || name.chars().count() > 80 || name.contains('<') || name.contains('>') {
        return Err("视频源名称无效（不能为空、不超过 80 字符且不含 HTML 标签）".into());
    }
    if pkg.manifest.runtime.kind != "quickjs" {
        return Err(format!(
            "不支持的运行环境：{}（当前版本仅支持 quickjs）",
            pkg.manifest.runtime.kind
        ));
    }
    if pkg.manifest.runtime.entry.contains("..") || pkg.manifest.runtime.entry.starts_with('/') || pkg.manifest.runtime.entry.starts_with('\\') {
        return Err("runtime.entry 包含非法路径".into());
    }
    let caps = &pkg.manifest.capabilities;
    let has_playback = caps.playback.hls || caps.playback.mp4;
    let offline_demo = pkg.manifest.network.origins.is_empty()
        && pkg.manifest.network.media_origins.is_empty()
        && pkg.manifest.network.publish_origins.is_empty();
    if !caps.search || !caps.detail.episodes || (!has_playback && !offline_demo) {
        return Err("视频源缺少必选核心能力（需要 search、detail.episodes 与 playback）".into());
    }
    if pkg.code.trim().is_empty() {
        return Err("视频源脚本 code 不能为空".into());
    }
    if pkg.code.len() > MAX_CODE_BYTES {
        return Err("视频源脚本超出大小上限（最大 256 KB）".into());
    }
    validate_origin_list("network.origins", &pkg.manifest.network.origins, MAX_ORIGINS)?;
    validate_origin_list("network.mediaOrigins", &pkg.manifest.network.media_origins, MAX_ORIGINS)?;
    validate_origin_list("network.publishOrigins", &pkg.manifest.network.publish_origins, MAX_ORIGINS)?;
    validate_origin_list("updateUrls", &pkg.update_urls, MAX_UPDATE_URLS)?;
    if let Some(dec) = pkg.manifest.media.as_ref().and_then(|m| m.image_decrypt.as_ref()) {
        parse_image_decrypt_bytes(dec)?;
    }
    if let Some(cat) = pkg.manifest.catalog.as_ref() {
        if cat.shortcuts.len() > 8 {
            return Err("catalog.shortcuts 数量超出限制（最多 8 个）".into());
        }
        for sc in &cat.shortcuts {
            let sc_id = sc.id.trim();
            let sc_label = sc.label.trim();
            if sc_id.is_empty()
                || sc_id.chars().count() > 64
                || sc_label.is_empty()
                || sc_label.chars().count() > 64
                || sc_label.contains('<')
                || sc_label.contains('>')
            {
                return Err("catalog.shortcuts 条目无效（id 与 label 不能为空、不超过 64 字符且不含 HTML 标签）".into());
            }
            if let Some(icon) = sc.icon.as_deref() {
                let ic = icon.trim();
                if ic.is_empty() || ic.chars().count() > 24 || ic.contains('<') || ic.contains('>') {
                    return Err("catalog.shortcuts.icon 无效".into());
                }
            }
            if sc.sorts.len() > 16
                || sc.sorts.iter().any(|sort| !sort.is_valid())
                || has_multiple_default_sorts(&sc.sorts)
            {
                return Err("catalog.shortcuts.sorts 条目无效".into());
            }
        }
        if cat.channels.len() > 24 {
            return Err("catalog.channels 数量超出限制（最多 24 个）".into());
        }
        for ch in &cat.channels {
            let ch_id = ch.id.trim();
            let ch_label = ch.label.trim();
            if ch_id.is_empty()
                || ch_id.chars().count() > 64
                || ch_label.is_empty()
                || ch_label.chars().count() > 64
                || ch_label.contains('<')
                || ch_label.contains('>')
            {
                return Err("catalog.channels 条目无效（id 与 label 不能为空、不超过 64 字符且不含 HTML 标签）".into());
            }
            if let Some(icon) = ch.icon.as_deref() {
                let ic = icon.trim();
                if ic.is_empty() || ic.chars().count() > 24 || ic.contains('<') || ic.contains('>') {
                    return Err("catalog.channels.icon 无效".into());
                }
            }
            if ch.sorts.len() > 16
                || ch.sorts.iter().any(|sort| !sort.is_valid())
                || has_multiple_default_sorts(&ch.sorts)
            {
                return Err("catalog.channels.sorts 条目无效".into());
            }
            if let Some(preview) = &ch.preview {
                if preview.limit.is_some_and(|limit| !(1..=20).contains(&limit)) {
                    return Err("catalog.channels.preview.limit 需在 1~20 之间".into());
                }
                for (name, value) in [
                    ("cate", preview.cate.as_deref()),
                    ("moreLabel", preview.more_label.as_deref()),
                    ("moreCate", preview.more_cate.as_deref()),
                    ("moreName", preview.more_name.as_deref()),
                ] {
                    if let Some(text) = value {
                        let text = text.trim();
                        if text.is_empty() || text.chars().count() > 64 || text.contains('<') || text.contains('>') {
                            return Err(format!("catalog.channels.preview.{name} 无效"));
                        }
                    }
                }
                if preview.more_kind.as_deref().is_some_and(|kind| !matches!(kind, "channel" | "ranks")) {
                    return Err("catalog.channels.preview.moreKind 无效".into());
                }
            }
        }
    }
    if let Some(links) = pkg.manifest.links.as_ref() {
        if let Some(pat) = links.video_id_path_pattern.as_deref() {
            if pat.trim().is_empty() || pat.len() > 128 {
                return Err("links.videoIdPathPattern 长度无效（需为 1~128 字符）".into());
            }
        }
    }
    if let Some(account) = pkg.manifest.account.as_ref() {
        validate_account_config(account)?;
    }
    Ok(())
}

pub fn decode_16_bytes(raw: &str) -> Result<[u8; 16], String> {
    if raw.len() == 16 && raw.is_ascii() {
        let mut out = [0u8; 16];
        out.copy_from_slice(raw.as_bytes());
        return Ok(out);
    }
    use base64::engine::general_purpose::{STANDARD as B64_STD, URL_SAFE_NO_PAD as B64_URL};
    let bytes = B64_STD
        .decode(raw.trim().as_bytes())
        .or_else(|_| B64_URL.decode(raw.trim().as_bytes()))
        .map_err(|_| "media.imageDecrypt 密钥/IV 编码无效".to_string())?;
    bytes
        .try_into()
        .map_err(|_| "media.imageDecrypt 密钥与 IV 必须为 16 字节".to_string())
}

pub fn parse_image_decrypt_bytes(cfg: &ImageDecryptConfig) -> Result<([u8; 16], [u8; 16]), String> {
    if !cfg.algorithm.eq_ignore_ascii_case("aes-128-cbc") {
        return Err(format!("不支持的封面解密算法：{}", cfg.algorithm));
    }
    Ok((decode_16_bytes(&cfg.key)?, decode_16_bytes(&cfg.iv)?))
}

#[cfg(test)]
mod catalog_sort_tests {
    use super::{CatalogChannel, CatalogSort};
    use serde_json::json;

    #[test]
    fn catalog_sorts_accept_legacy_strings_and_named_entries() {
        let channel: CatalogChannel = serde_json::from_value(json!({
            "id": "featured",
            "label": "Featured",
            "sorts": [
                "latest",
                { "key": "hot_window", "name": "当前热播", "default": true }
            ]
        }))
        .expect("catalog channel should accept both sort shapes");

        assert_eq!(channel.sorts[0], CatalogSort::Key("latest".into()));
        assert_eq!(
            channel.sorts[1],
            CatalogSort::Named {
                key: "hot_window".into(),
                name: "当前热播".into(),
                default: true
            }
        );
    }

    fn base_account_pkg_json(account: serde_json::Value) -> serde_json::Value {
        json!({
            "schemaVersion": 1,
            "manifest": {
                "schemaVersion": 1,
                "id": "com.example.account-test",
                "name": "账号测试源",
                "version": "1.0.0",
                "apiVersion": "1",
                "runtime": { "kind": "quickjs", "entry": "inline" },
                "network": { "origins": ["https://example.com"] },
                "capabilities": {
                    "search": true,
                    "detail": { "episodes": true },
                    "playback": { "hls": true },
                    "account": true
                },
                "account": account
            },
            "code": "module.exports = { search() {}, detail() {}, playback() {} };"
        })
    }

    #[test]
    fn account_manifest_accepts_otp_captcha_and_reserved_turnstile() {
        let raw = base_account_pkg_json(json!({
            "login": {
                "fields": [
                    { "name": "email", "type": "email", "label": "邮箱", "autoComplete": "email" },
                    { "name": "password", "type": "password", "label": "密码", "minLength": 6, "maxLength": 64, "autoComplete": "current-password" },
                    { "name": "captcha", "type": "captcha", "label": "图形验证码", "purpose": "login" },
                    { "name": "cfToken", "type": "turnstile", "label": "安全验证", "required": false, "siteKey": "0x4AAAAAAA_demo", "action": "login" }
                ],
                "submitLabel": "立即登录",
                "notice": "请使用注册邮箱登录"
            },
            "register": {
                "enabled": true,
                "fields": [
                    { "name": "email", "type": "email", "label": "邮箱", "autoComplete": "email" },
                    { "name": "emailCode", "type": "code", "label": "邮箱验证码", "targetField": "email", "purpose": "register", "sendLabel": "发送验证码", "cooldownSecs": 60, "autoComplete": "one-time-code" },
                    { "name": "password", "type": "password", "label": "密码", "minLength": 8, "autoComplete": "new-password" },
                    { "name": "confirmPassword", "type": "password", "label": "确认密码", "confirmOf": "password", "autoComplete": "new-password" },
                    { "name": "inviteCode", "type": "text", "label": "邀请码", "required": false, "maxLength": 32 }
                ]
            },
            "features": {
                "favorites": false,
                "history": true,
                "following": false,
                "profile": false
            }
        }));
        let pkg: super::SourcePackage = serde_json::from_value(raw).expect("valid account manifest should deserialize");
        super::validate_package(&pkg).expect("valid account manifest should pass validation");
        let acc = pkg.manifest.account.as_ref().expect("account config should be present");
        assert_eq!(acc.features.as_ref().and_then(|f| f.favorites), Some(false));
        assert_eq!(acc.login.as_ref().and_then(|l| l.fields.as_ref()).map(Vec::len), Some(4));
        assert_eq!(acc.register.as_ref().and_then(|r| r.fields.as_ref()).map(Vec::len), Some(5));
    }

    #[test]
    fn account_manifest_rejects_reserved_names_invalid_refs_and_disabled_login() {
        let invalid_cases: Vec<(&str, serde_json::Value)> = vec![
            ("reserved __proto__", json!({
                "login": { "fields": [{ "name": "__proto__", "type": "text", "label": "坏键" }] }
            })),
            ("reserved fields", json!({
                "login": { "fields": [{ "name": "fields", "type": "text", "label": "坏键" }] }
            })),
            ("reserved challenges", json!({
                "login": { "fields": [{ "name": "challenges", "type": "text", "label": "坏键" }] }
            })),
            ("disabled login", json!({
                "login": { "enabled": false }
            })),
            ("code missing targetField", json!({
                "register": { "fields": [
                    { "name": "email", "type": "email", "label": "邮箱" },
                    { "name": "code", "type": "code", "label": "验证码" }
                ] }
            })),
            ("code targeting password", json!({
                "register": { "fields": [
                    { "name": "password", "type": "password", "label": "密码" },
                    { "name": "code", "type": "code", "label": "验证码", "targetField": "password" }
                ] }
            })),
            ("confirmOf self-ref", json!({
                "register": { "fields": [
                    { "name": "password", "type": "password", "label": "密码", "confirmOf": "password" }
                ] }
            })),
            ("confirmOf non-password", json!({
                "register": { "fields": [
                    { "name": "email", "type": "email", "label": "邮箱" },
                    { "name": "password", "type": "password", "label": "密码", "confirmOf": "email" }
                ] }
            })),
            ("non-turnstile siteKey", json!({
                "login": { "fields": [
                    { "name": "username", "type": "text", "label": "账号", "siteKey": "0x123" }
                ] }
            })),
            ("html tag in label", json!({
                "login": { "fields": [
                    { "name": "username", "type": "text", "label": "<script>alert(1)</script>" }
                ] }
            })),
            ("invalid autoComplete", json!({
                "login": { "fields": [
                    { "name": "username", "type": "text", "label": "账号", "autoComplete": "cc-number" }
                ] }
            })),
            ("too many fields", json!({
                "login": {
                    "fields": (0..13).map(|i| json!({
                        "name": format!("f{i}"),
                        "type": "text",
                        "label": format!("字段{i}")
                    })).collect::<Vec<_>>()
                }
            })),
            ("empty explicit fields when enabled", json!({
                "register": { "enabled": true, "fields": [] }
            })),
        ];

        for (case, account_json) in invalid_cases {
            let pkg: super::SourcePackage = serde_json::from_value(base_account_pkg_json(account_json))
                .unwrap_or_else(|e| panic!("case '{case}' should deserialize: {e}"));
            assert!(
                super::validate_package(&pkg).is_err(),
                "case '{case}' should fail validate_package"
            );
        }

        // register.enabled = false with omitted fields MUST be accepted.
        let disabled_reg: super::SourcePackage = serde_json::from_value(base_account_pkg_json(json!({
            "register": { "enabled": false }
        })))
        .expect("disabled register should deserialize");
        super::validate_package(&disabled_reg).expect("disabled register without fields should pass");
    }
}
