//! Image cache and optional plugin-declared AES-128-CBC cover decryption.
//!
//! No site-specific decryption key is embedded in the shell; when an imported
//! source declares `manifest.media.imageDecrypt`, `/img` uses that source's
//! parameters to decrypt encrypted covers. Plain JPEG/PNG/GIF/WebP pass through.

use crate::net::fetch_bytes;
use aes::cipher::{BlockDecrypt, KeyInit};
use aes::Aes128;
use once_cell::sync::Lazy;
use std::collections::HashMap;
use std::sync::{atomic::{AtomicU64, Ordering}, Arc, Mutex, Weak};

static IMG_CACHE: Lazy<Mutex<crate::cache::LruCache<Arc<Vec<u8>>>>> =
    Lazy::new(|| Mutex::new(crate::cache::LruCache::new(IMG_CACHE_MAX, IMG_CACHE_MAX_BYTES)));
type ImageResult = Result<(String, Arc<Vec<u8>>), String>;
type ImageLoad = tokio::sync::OnceCell<ImageResult>;
// 背景、视频 poster 和详情可能同时请求同一张图，共享下载和解密。
// 弱引用不保留已完成任务/错误；图片重试仍可发起新的请求。
type ImageFlights = HashMap<(u64, String), Weak<ImageLoad>>;
static IMG_LOADING: Lazy<Mutex<ImageFlights>> = Lazy::new(|| Mutex::new(HashMap::new()));
static IMG_GENERATION: AtomicU64 = AtomicU64::new(0);
static IMG_FETCH_SEM: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(6);
const IMG_CACHE_MAX: usize = 240;
const IMG_CACHE_MAX_BYTES: usize = 48 * 1024 * 1024;

/* ───────────────────────── AES ───────────────────────── */

fn aes_cbc_decrypt(mut data: Vec<u8>, key: &[u8; 16], iv: &[u8; 16]) -> Option<Vec<u8>> {
    if data.is_empty() || !data.len().is_multiple_of(16) {
        return None;
    }
    let cipher = Aes128::new_from_slice(key).ok()?;
    let mut prev = *iv;
    let mut blocks = [aes::Block::default(); 16];
    for group in data.chunks_mut(16 * 16) {
        let (chunks, _) = group.as_chunks_mut::<16>();
        let count = chunks.len();
        for (i, chunk) in chunks.iter().enumerate() {
            blocks[i].copy_from_slice(chunk);
        }
        cipher.decrypt_blocks(&mut blocks[..count]);
        for (i, chunk) in chunks.iter_mut().enumerate() {
            let ct = *chunk;
            for j in 0..16 {
                chunk[j] = blocks[i][j] ^ prev[j];
            }
            prev = ct;
        }
    }
    Some(data)
}

fn strip_padding(mut buf: Vec<u8>) -> Vec<u8> {
    let pad = *buf.last().unwrap_or(&0) as usize;
    if pad > 0 && pad <= 16 && buf.len() >= pad
        && buf[buf.len() - pad..].iter().all(|b| *b as usize == pad)
    {
        buf.truncate(buf.len() - pad);
    }
    buf
}

fn image_kind(buf: &[u8]) -> Option<&'static str> {
    if buf.len() < 12 {
        return None;
    }
    if buf[0] == 0xFF && buf[1] == 0xD8 {
        return Some("image/jpeg");
    }
    if buf.starts_with(&[0x89, 0x50, 0x4E, 0x47]) {
        return Some("image/png");
    }
    if buf.starts_with(b"GIF8") {
        return Some("image/gif");
    }
    if buf.starts_with(b"RIFF") && &buf[8..12] == b"WEBP" {
        return Some("image/webp");
    }
    None
}

/// 取封面：命中缓存直接返回；同地址的进行中请求共享下载和解密结果。
pub async fn load_image(url: &str) -> ImageResult {
    let req_scope = crate::net::request_scope();
    let generation = IMG_GENERATION.load(Ordering::Acquire);
    let cache_key = format!("{}:{}:{generation}:{url}", u8::from(req_scope.strict), req_scope.generation);
    if let Some(hit) = super::lock(&IMG_CACHE).get(&cache_key) {
        let kind = image_kind(&hit).unwrap_or("image/jpeg");
        return Ok((kind.to_string(), hit));
    }
    let loading = {
        let mut requests = super::lock(&IMG_LOADING);
        requests.retain(|_, request| request.strong_count() > 0);
        let key = (generation, cache_key.clone());
        if let Some(request) = requests.get(&key).and_then(Weak::upgrade) {
            request
        } else {
            let request = Arc::new(ImageLoad::new());
            requests.insert(key, Arc::downgrade(&request));
            request
        }
    };
    loading.get_or_init(|| download_image(url, &cache_key, req_scope, generation)).await.clone()
}

async fn download_image(url: &str, cache_key: &str, req_scope: crate::net::RequestScope, generation: u64) -> ImageResult {
    // 缓存检查与领取任务之间，另一请求可能已完成。
    if let Some(hit) = super::lock(&IMG_CACHE).get(cache_key) {
        let kind = image_kind(&hit).unwrap_or("image/jpeg");
        return Ok((kind.to_string(), hit));
    }
    let _permit = IMG_FETCH_SEM.acquire().await.map_err(|_| "image fetch semaphore closed".to_string())?;
    let (_, bytes) = fetch_bytes(url).await?;
    let plain = if bytes.is_empty() { return Err("empty cover image body".into()); } else if image_kind(&bytes).is_some() {
        bytes
    } else if let Some((key, iv)) = crate::source::active_image_decrypt() {
        let decrypted = if bytes.len() <= 64 * 1024 {
            aes_cbc_decrypt(bytes, &key, &iv).map(strip_padding)
        } else {
            tokio::task::spawn_blocking(move || aes_cbc_decrypt(bytes, &key, &iv).map(strip_padding)).await.ok().flatten()
        };
        decrypted.ok_or_else(|| "cover image decryption failed".to_string())?
    } else {
        return Err("invalid cover image format (active source declares no imageDecrypt config)".into());
    };
    let kind = image_kind(&plain).ok_or_else(|| "invalid cover image format".to_string())?.to_string();
    let arc = Arc::new(plain);
    let mut cache = super::lock(&IMG_CACHE);
    // 清缓存或切换配置代次后，旧下载可完成当前显示，但不再把结果写回新一代缓存。
    if IMG_GENERATION.load(Ordering::Acquire) == generation && crate::net::request_scope() == req_scope {
        cache.insert(cache_key.to_string(), arc.clone(), arc.len());
    }
    Ok((kind, arc))
}

pub(super) fn clear_cache() {
    if let Ok(mut g) = IMG_CACHE.lock() { IMG_GENERATION.fetch_add(1, Ordering::AcqRel); g.clear(); }
}

pub(super) fn stats() -> (usize, usize, usize) {
    IMG_CACHE.lock().map(|g| g.stats()).unwrap_or((0, 0, IMG_CACHE_MAX_BYTES))
}

pub(super) fn set_limits(items: Option<usize>, bytes: Option<usize>) {
    if let Ok(mut g) = IMG_CACHE.lock() { g.set_limits(items, bytes); }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 离线回归：用已知明文 + 项目内置 key/IV 构造密文，验证解密、去填充与类型识别。
    /// 真实封面抓取那条仍保留为 `#[ignore]` 联网测试。
    #[test]
    fn cover_decrypt_roundtrip() {
        use aes::cipher::BlockEncrypt;

        let plain = b"\xFF\xD8\xFF\xE0cover-payload-for-test".to_vec();
        let mut buf = plain.clone();
        let pad = 16 - plain.len() % 16;
        buf.extend(std::iter::repeat_n(pad as u8, pad));

        let test_key: [u8; 16] = *b"0123456789abcdef";
        let test_iv: [u8; 16] = *b"fedcba9876543210";
        let cipher = Aes128::new_from_slice(&test_key).expect("key");
        let mut prev = test_iv;
        let mut encrypted = Vec::with_capacity(buf.len());
        for chunk in buf.chunks(16) {
            let mut block = [0u8; 16];
            block.copy_from_slice(chunk);
            for i in 0..16 {
                block[i] ^= prev[i];
            }
            let mut out_block = block;
            cipher.encrypt_block((&mut out_block).into());
            encrypted.extend_from_slice(&out_block);
            prev = out_block;
        }

        let decrypted = aes_cbc_decrypt(encrypted, &test_key, &test_iv).expect("decrypt");
        let stripped = strip_padding(decrypted);
        assert_eq!(stripped, plain);
        assert_eq!(image_kind(&stripped), Some("image/jpeg"));
    }

    /// 联网测试：默认跳过。封面地址带时效签名，不能硬编码进仓库，
    /// 需要用当次上游返回的地址显式传入：
    /// `HGHUBX_TEST_COVER_URL='https://…?auth_key=…' cargo test --lib -- --ignored`
    #[tokio::test]
    #[ignore = "联网测试：需要 HGHUBX_TEST_COVER_URL，手动用 --ignored 运行"]
    async fn cover_decrypt_works() {
        let url = crate::env::var("TEST_COVER_URL")
            .expect("需要设置 HGHUBX_TEST_COVER_URL 为当前有效的封面地址");
        match load_image(&url).await {
            Ok((kind, bytes)) => {
                println!("kind={kind} len={}", bytes.len());
                assert!(kind.starts_with("image/"));
            }
            Err(e) => panic!("image failed: {e}"),
        }
    }
}
