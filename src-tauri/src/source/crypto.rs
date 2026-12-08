//! Sandboxed cryptographic, hashing, KDF, compression, and binary-codec primitives
//! backing `host.crypto` in the QuickJS source-plugin runtime.
//!
//! All input/output sizes and iteration counts are strictly bounded, and error
//! messages never echo keys, plaintexts, passwords, or raw decoded payloads.

use aes::cipher::{BlockDecrypt, BlockEncrypt, KeyInit};
use aes::{Aes128, Aes192, Aes256};
use base64::engine::general_purpose::{
    STANDARD as B64_STD, STANDARD_NO_PAD as B64_STD_NO_PAD, URL_SAFE as B64_URL_PAD,
    URL_SAFE_NO_PAD as B64_URL,
};
use base64::Engine;
use flate2::read::{DeflateDecoder, MultiGzDecoder, ZlibDecoder};
use flate2::write::{DeflateEncoder, GzEncoder, ZlibEncoder};
use flate2::Compression;
use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_128_GCM, AES_256_GCM};
use ring::agreement::{self, EphemeralPrivateKey, UnparsedPublicKey, ECDH_P256};
use ring::digest;
use ring::hkdf::{self, HKDF_SHA256, HKDF_SHA384, HKDF_SHA512};
use ring::hmac;
use ring::pbkdf2;
use ring::rand::{SecureRandom, SystemRandom};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::num::NonZeroU32;
use std::sync::atomic::{AtomicU64, Ordering};

pub(super) const MAX_EPHEMERAL_KEYS: usize = 16;
pub(super) const MAX_CRYPTO_INPUT_BYTES: usize = 4 * 1024 * 1024;
pub(super) const MAX_DECOMPRESS_BYTES: usize = 8 * 1024 * 1024;
pub(super) const MAX_PBKDF2_ITERATIONS: u32 = 250_000;
pub(super) const MAX_PBKDF2_KEY_LEN: usize = 256;
pub(super) const MAX_KDF_INPUT_BYTES: usize = 64 * 1024;
pub(super) const MAX_HKDF_OUTPUT_BYTES: usize = 1024;
pub(super) const MAX_AAD_BYTES: usize = 64 * 1024;

static NEXT_CRYPTO_HANDLE: AtomicU64 = AtomicU64::new(1);

const HEX_LOWER: &[u8; 16] = b"0123456789abcdef";

pub(super) struct CryptoVault {
    keys: HashMap<u64, EphemeralPrivateKey>,
}

impl CryptoVault {
    pub(super) fn new() -> Self {
        Self {
            keys: HashMap::new(),
        }
    }
}

struct KeyLen(usize);
impl hkdf::KeyType for KeyLen {
    fn len(&self) -> usize {
        self.0
    }
}

pub(super) fn encode_hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX_LOWER[(b >> 4) as usize] as char);
        out.push(HEX_LOWER[(b & 0x0f) as usize] as char);
    }
    out
}

pub(super) fn decode_hex(raw: &str, max_bytes: usize) -> Result<Vec<u8>, String> {
    if !raw.len().is_multiple_of(2) {
        return Err("SRC_RUNTIME: invalid hex encoding".into());
    }
    let byte_len = raw.len() / 2;
    if byte_len > max_bytes {
        return Err(format_size_limit_err(max_bytes));
    }
    let mut out = Vec::with_capacity(byte_len);
    let bytes = raw.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let hi = hex_nibble(bytes[i]).ok_or_else(|| "SRC_RUNTIME: invalid hex encoding".to_string())?;
        let lo =
            hex_nibble(bytes[i + 1]).ok_or_else(|| "SRC_RUNTIME: invalid hex encoding".to_string())?;
        out.push((hi << 4) | lo);
        i += 2;
    }
    Ok(out)
}

#[inline]
fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

pub(super) fn decode_b64_flexible(raw: &str, max_bytes: usize) -> Result<Vec<u8>, String> {
    let max_encoded = max_bytes.saturating_mul(4) / 3 + 8;
    if raw.len() > max_encoded {
        return Err(format_size_limit_err(max_bytes));
    }
    let bytes = B64_STD
        .decode(raw.as_bytes())
        .or_else(|_| B64_URL.decode(raw.as_bytes()))
        .or_else(|_| B64_STD_NO_PAD.decode(raw.as_bytes()))
        .or_else(|_| B64_URL_PAD.decode(raw.as_bytes()))
        .map_err(|_| "SRC_RUNTIME: base64 decode failed".to_string())?;
    if bytes.len() > max_bytes {
        return Err(format_size_limit_err(max_bytes));
    }
    Ok(bytes)
}

fn format_size_limit_err(max_bytes: usize) -> String {
    if max_bytes >= 1024 {
        format!("SRC_RUNTIME: input exceeds {} KB limit", max_bytes / 1024)
    } else {
        format!("SRC_RUNTIME: input exceeds {max_bytes} byte limit")
    }
}

fn decode_b64_strict(
    engine: &impl Engine,
    raw: &str,
    max_bytes: usize,
    err_msg: &str,
) -> Result<Vec<u8>, String> {
    let max_encoded = max_bytes.saturating_mul(4) / 3 + 8;
    if raw.len() > max_encoded {
        return Err(format_size_limit_err(max_bytes));
    }
    let bytes = engine
        .decode(raw.as_bytes())
        .map_err(|_| err_msg.to_string())?;
    if bytes.len() > max_bytes {
        return Err(format_size_limit_err(max_bytes));
    }
    Ok(bytes)
}

pub(super) fn encode_b64_pair(bytes: &[u8]) -> (String, String) {
    (B64_STD.encode(bytes), B64_URL.encode(bytes))
}

fn read_opt_str_field<'a>(req: &'a Value, key: &str) -> Result<Option<&'a str>, String> {
    match req.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Ok(Some(s.as_str())),
        Some(_) => Err(format!("SRC_RUNTIME: invalid {key} encoding")),
    }
}

/// Decodes a binary field from `{prefix}B64Url`, `{prefix}B64`, `{prefix}Hex`, or `{prefix}Utf8`.
fn decode_bytes_field(
    req: &Value,
    prefix: &str,
    max_bytes: usize,
    required: bool,
) -> Result<Vec<u8>, String> {
    let k_b64url = format!("{prefix}B64Url");
    if let Some(raw) = read_opt_str_field(req, &k_b64url)? {
        return decode_b64_flexible(raw, max_bytes)
            .map_err(|_| format!("SRC_RUNTIME: invalid {prefix} base64url"));
    }
    let k_b64 = format!("{prefix}B64");
    if let Some(raw) = read_opt_str_field(req, &k_b64)? {
        return decode_b64_flexible(raw, max_bytes)
            .map_err(|_| format!("SRC_RUNTIME: invalid {prefix} base64"));
    }
    let k_hex = format!("{prefix}Hex");
    if let Some(raw) = read_opt_str_field(req, &k_hex)? {
        return decode_hex(raw, max_bytes)
            .map_err(|_| format!("SRC_RUNTIME: invalid {prefix} hex"));
    }
    let k_utf8 = format!("{prefix}Utf8");
    if let Some(raw) = read_opt_str_field(req, &k_utf8)? {
        if raw.len() > max_bytes {
            return Err(format!(
                "SRC_RUNTIME: {prefix} exceeds {} KB limit",
                max_bytes / 1024
            ));
        }
        return Ok(raw.as_bytes().to_vec());
    }
    if required {
        Err(format!("SRC_RUNTIME: missing {prefix}"))
    } else {
        Ok(Vec::new())
    }
}

fn decode_bytes_field_aliases(
    req: &Value,
    prefixes: &[&str],
    max_bytes: usize,
    required: bool,
) -> Result<Vec<u8>, String> {
    for &prefix in prefixes {
        let keys = [
            format!("{prefix}B64Url"),
            format!("{prefix}B64"),
            format!("{prefix}Hex"),
            format!("{prefix}Utf8"),
        ];
        if keys
            .iter()
            .any(|k| req.get(k).is_some_and(|v| !v.is_null()))
        {
            return decode_bytes_field(req, prefix, max_bytes, true);
        }
    }
    if required {
        Err(format!("SRC_RUNTIME: missing {}", prefixes[0]))
    } else {
        Ok(Vec::new())
    }
}

/* ───────────────────────── RFC 1321 MD5 & RFC 2104 HMAC-MD5 ───────────────────────── */

const MD5_S: [u32; 64] = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
    5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
    4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
    6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];

const MD5_K: [u32; 64] = [
    0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee, 0xf57c0faf, 0x4787c62a, 0xa8304613, 0xfd469501,
    0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be, 0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821,
    0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa, 0xd62f105d, 0x02441453, 0xd8a1e681, 0xe7d3fbc8,
    0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed, 0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a,
    0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c, 0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70,
    0x289b7ec6, 0xeaa127fa, 0xd4ef3085, 0x04881d05, 0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665,
    0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039, 0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1,
    0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1, 0xf7537e82, 0xbd3af235, 0x2ad7d2bb, 0xeb86d391,
];

fn md5_digest(input: &[u8]) -> [u8; 16] {
    let mut a0: u32 = 0x6745_2301;
    let mut b0: u32 = 0xefcd_ab89;
    let mut c0: u32 = 0x98ba_dcfe;
    let mut d0: u32 = 0x1032_5476;

    let mut msg = Vec::with_capacity(input.len() + 72);
    msg.extend_from_slice(input);
    msg.push(0x80);
    while (msg.len() % 64) != 56 {
        msg.push(0);
    }
    let bit_len = (input.len() as u64).wrapping_mul(8);
    msg.extend_from_slice(&bit_len.to_le_bytes());

    let mut m = [0u32; 16];
    let (blocks, _) = msg.as_chunks::<64>();
    for chunk in blocks {
        let (words, _) = chunk.as_chunks::<4>();
        for (i, word) in words.iter().enumerate() {
            m[i] = u32::from_le_bytes(*word);
        }
        let mut a = a0;
        let mut b = b0;
        let mut c = c0;
        let mut d = d0;
        for i in 0..64 {
            let (f, g) = match i {
                0..=15 => ((b & c) | (!b & d), i),
                16..=31 => ((d & b) | (!d & c), (5 * i + 1) % 16),
                32..=47 => (b ^ c ^ d, (3 * i + 5) % 16),
                _ => (c ^ (b | !d), (7 * i) % 16),
            };
            let tmp = d;
            d = c;
            c = b;
            let sum = a
                .wrapping_add(f)
                .wrapping_add(MD5_K[i])
                .wrapping_add(m[g]);
            b = b.wrapping_add(sum.rotate_left(MD5_S[i]));
            a = tmp;
        }
        a0 = a0.wrapping_add(a);
        b0 = b0.wrapping_add(b);
        c0 = c0.wrapping_add(c);
        d0 = d0.wrapping_add(d);
    }

    let mut out = [0u8; 16];
    out[0..4].copy_from_slice(&a0.to_le_bytes());
    out[4..8].copy_from_slice(&b0.to_le_bytes());
    out[8..12].copy_from_slice(&c0.to_le_bytes());
    out[12..16].copy_from_slice(&d0.to_le_bytes());
    out
}

fn hmac_md5(key: &[u8], data: &[u8]) -> [u8; 16] {
    let mut k_block = [0u8; 64];
    if key.len() > 64 {
        let h = md5_digest(key);
        k_block[..16].copy_from_slice(&h);
    } else {
        k_block[..key.len()].copy_from_slice(key);
    }
    let mut inner_in = Vec::with_capacity(64 + data.len());
    for &b in &k_block {
        inner_in.push(b ^ 0x36);
    }
    inner_in.extend_from_slice(data);
    let inner = md5_digest(&inner_in);

    let mut outer_in = [0u8; 64 + 16];
    for (dst, &b) in outer_in[..64].iter_mut().zip(k_block.iter()) {
        *dst = b ^ 0x5c;
    }
    outer_in[64..].copy_from_slice(&inner);
    md5_digest(&outer_in)
}

#[derive(Clone, Copy)]
enum HashAlg {
    Md5,
    Sha1,
    Sha256,
    Sha384,
    Sha512,
}

fn parse_hash_alg(raw: &str) -> Result<HashAlg, String> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "md5" => Ok(HashAlg::Md5),
        "sha1" | "sha-1" => Ok(HashAlg::Sha1),
        "sha256" | "sha-256" => Ok(HashAlg::Sha256),
        "sha384" | "sha-384" => Ok(HashAlg::Sha384),
        "sha512" | "sha-512" => Ok(HashAlg::Sha512),
        _ => Err("SRC_RUNTIME: unsupported hash algorithm".into()),
    }
}

fn compute_hash(alg: HashAlg, data: &[u8]) -> Vec<u8> {
    match alg {
        HashAlg::Md5 => md5_digest(data).to_vec(),
        HashAlg::Sha1 => digest::digest(&digest::SHA1_FOR_LEGACY_USE_ONLY, data)
            .as_ref()
            .to_vec(),
        HashAlg::Sha256 => digest::digest(&digest::SHA256, data).as_ref().to_vec(),
        HashAlg::Sha384 => digest::digest(&digest::SHA384, data).as_ref().to_vec(),
        HashAlg::Sha512 => digest::digest(&digest::SHA512, data).as_ref().to_vec(),
    }
}

fn compute_hmac(alg: HashAlg, key: &[u8], data: &[u8]) -> Vec<u8> {
    match alg {
        HashAlg::Md5 => hmac_md5(key, data).to_vec(),
        HashAlg::Sha1 => {
            let k = hmac::Key::new(hmac::HMAC_SHA1_FOR_LEGACY_USE_ONLY, key);
            hmac::sign(&k, data).as_ref().to_vec()
        }
        HashAlg::Sha256 => {
            let k = hmac::Key::new(hmac::HMAC_SHA256, key);
            hmac::sign(&k, data).as_ref().to_vec()
        }
        HashAlg::Sha384 => {
            let k = hmac::Key::new(hmac::HMAC_SHA384, key);
            hmac::sign(&k, data).as_ref().to_vec()
        }
        HashAlg::Sha512 => {
            let k = hmac::Key::new(hmac::HMAC_SHA512, key);
            hmac::sign(&k, data).as_ref().to_vec()
        }
    }
}

/* ───────────────────────── AES-128 / 192 / 256 Modes ───────────────────────── */

enum AesCipher {
    K128(Aes128),
    K192(Aes192),
    K256(Aes256),
}

impl AesCipher {
    fn from_key(key: &[u8], expected_bits: Option<u64>) -> Result<Self, String> {
        if let Some(bits) = expected_bits {
            if !matches!(bits, 128 | 192 | 256) {
                return Err("SRC_RUNTIME: AES bits must be 128, 192, or 256".into());
            }
            if key.len() * 8 != bits as usize {
                return Err("SRC_RUNTIME: AES key length does not match bits".into());
            }
        }
        match key.len() {
            16 => Aes128::new_from_slice(key)
                .map(Self::K128)
                .map_err(|_| "SRC_RUNTIME: invalid AES key length".into()),
            24 => Aes192::new_from_slice(key)
                .map(Self::K192)
                .map_err(|_| "SRC_RUNTIME: invalid AES key length".into()),
            32 => Aes256::new_from_slice(key)
                .map(Self::K256)
                .map_err(|_| "SRC_RUNTIME: invalid AES key length".into()),
            _ => Err("SRC_RUNTIME: AES key must be 16, 24, or 32 bytes".into()),
        }
    }

    #[inline]
    fn encrypt_block(&self, block: &mut [u8; 16]) {
        match self {
            Self::K128(c) => c.encrypt_block(block.into()),
            Self::K192(c) => c.encrypt_block(block.into()),
            Self::K256(c) => c.encrypt_block(block.into()),
        }
    }

    #[inline]
    fn decrypt_block(&self, block: &mut [u8; 16]) {
        match self {
            Self::K128(c) => c.decrypt_block(block.into()),
            Self::K192(c) => c.decrypt_block(block.into()),
            Self::K256(c) => c.decrypt_block(block.into()),
        }
    }
}

fn parse_expected_bits(req: &Value) -> Result<Option<u64>, String> {
    match req.get("bits") {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Number(n)) => n
            .as_u64()
            .filter(|&b| matches!(b, 128 | 192 | 256))
            .map(Some)
            .ok_or_else(|| "SRC_RUNTIME: AES bits must be 128, 192, or 256".into()),
        Some(_) => Err("SRC_RUNTIME: AES bits must be 128, 192, or 256".into()),
    }
}

fn parse_use_pkcs7_padding(req: &Value) -> Result<bool, String> {
    let no_pad_opt = match req.get("noPadding") {
        None | Some(Value::Null) => None,
        Some(Value::Bool(b)) => Some(*b),
        Some(_) => return Err("SRC_RUNTIME: noPadding must be a boolean".into()),
    };
    let padding_opt = match req.get("padding") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => match s.trim().to_ascii_lowercase().as_str() {
            "pkcs7" | "pkcs5" => Some(true),
            "none" | "nopadding" => Some(false),
            _ => return Err("SRC_RUNTIME: padding only supports pkcs7 or none".into()),
        },
        Some(_) => return Err("SRC_RUNTIME: padding only supports pkcs7 or none".into()),
    };
    match (no_pad_opt, padding_opt) {
        (Some(no_pad), Some(use_pkcs7)) if no_pad == use_pkcs7 => {
            Err("SRC_RUNTIME: conflicting noPadding and padding options".into())
        }
        (Some(no_pad), _) => Ok(!no_pad),
        (None, Some(use_pkcs7)) => Ok(use_pkcs7),
        (None, None) => Ok(true),
    }
}

fn pkcs7_pad(buf: &mut Vec<u8>) {
    let pad = 16 - (buf.len() % 16);
    buf.resize(buf.len() + pad, pad as u8);
}

fn pkcs7_unpad(buf: &mut Vec<u8>) -> Result<(), String> {
    if buf.is_empty() || !buf.len().is_multiple_of(16) {
        return Err("SRC_RUNTIME: AES decryption failed".into());
    }
    let pad = *buf.last().unwrap_or(&0) as usize;
    if pad == 0 || pad > 16 || buf.len() < pad {
        return Err("SRC_RUNTIME: AES decryption failed".into());
    }
    let start = buf.len() - pad;
    let mut diff = 0u8;
    for &b in &buf[start..] {
        diff |= b ^ (pad as u8);
    }
    if diff != 0 {
        return Err("SRC_RUNTIME: AES decryption failed".into());
    }
    buf.truncate(start);
    Ok(())
}

fn aes_cbc_encrypt_bytes(
    cipher: &AesCipher,
    iv: [u8; 16],
    mut data: Vec<u8>,
    use_pkcs7: bool,
) -> Result<Vec<u8>, String> {
    if use_pkcs7 {
        pkcs7_pad(&mut data);
    } else if !data.len().is_multiple_of(16) {
        return Err("SRC_RUNTIME: AES-CBC noPadding input must be a multiple of 16 bytes".into());
    }
    let mut prev = iv;
    let (blocks, _) = data.as_chunks_mut::<16>();
    for chunk in blocks {
        for i in 0..16 {
            chunk[i] ^= prev[i];
        }
        cipher.encrypt_block(chunk);
        prev = *chunk;
    }
    Ok(data)
}

fn aes_cbc_decrypt_bytes(
    cipher: &AesCipher,
    iv: [u8; 16],
    mut data: Vec<u8>,
    use_pkcs7: bool,
) -> Result<Vec<u8>, String> {
    if !data.len().is_multiple_of(16) || (use_pkcs7 && data.is_empty()) {
        return Err("SRC_RUNTIME: AES-CBC ciphertext length must be a multiple of 16 bytes".into());
    }
    let mut prev = iv;
    let (blocks, _) = data.as_chunks_mut::<16>();
    for chunk in blocks {
        let ct = *chunk;
        cipher.decrypt_block(chunk);
        for i in 0..16 {
            chunk[i] ^= prev[i];
        }
        prev = ct;
    }
    if use_pkcs7 {
        pkcs7_unpad(&mut data)?;
    }
    Ok(data)
}

fn aes_ecb_encrypt_bytes(
    cipher: &AesCipher,
    mut data: Vec<u8>,
    use_pkcs7: bool,
) -> Result<Vec<u8>, String> {
    if use_pkcs7 {
        pkcs7_pad(&mut data);
    } else if !data.len().is_multiple_of(16) {
        return Err("SRC_RUNTIME: AES-ECB noPadding input must be a multiple of 16 bytes".into());
    }
    let (blocks, _) = data.as_chunks_mut::<16>();
    for chunk in blocks {
        cipher.encrypt_block(chunk);
    }
    Ok(data)
}

fn aes_ecb_decrypt_bytes(
    cipher: &AesCipher,
    mut data: Vec<u8>,
    use_pkcs7: bool,
) -> Result<Vec<u8>, String> {
    if !data.len().is_multiple_of(16) || (use_pkcs7 && data.is_empty()) {
        return Err("SRC_RUNTIME: AES-ECB ciphertext length must be a multiple of 16 bytes".into());
    }
    let (blocks, _) = data.as_chunks_mut::<16>();
    for chunk in blocks {
        cipher.decrypt_block(chunk);
    }
    if use_pkcs7 {
        pkcs7_unpad(&mut data)?;
    }
    Ok(data)
}

#[inline]
fn increment_ctr_be(counter: &mut [u8; 16], counter_bits: u32) {
    let val = u128::from_be_bytes(*counter);
    let next = if counter_bits >= 128 {
        val.wrapping_add(1)
    } else {
        let mask = (1u128 << counter_bits) - 1;
        (val & !mask) | (val.wrapping_add(1) & mask)
    };
    *counter = next.to_be_bytes();
}

fn aes_ctr_xor_bytes(
    cipher: &AesCipher,
    mut counter: [u8; 16],
    counter_bits: u32,
    mut data: Vec<u8>,
) -> Vec<u8> {
    for chunk in data.chunks_mut(16) {
        let mut ks = counter;
        cipher.encrypt_block(&mut ks);
        for (b, &k) in chunk.iter_mut().zip(ks.iter()) {
            *b ^= k;
        }
        increment_ctr_be(&mut counter, counter_bits);
    }
    data
}

/* ───────────────────────── NIST SP 800-38D AES-192-GCM ───────────────────────── */

/// Branchless GF(2^128) multiplication per NIST SP 800-38D Algorithm 1.
fn ghash_mul(x: u128, y: u128) -> u128 {
    let mut z = 0u128;
    let mut v = y;
    for i in 0..128 {
        let bit = (x >> (127 - i)) & 1;
        let mask = 0u128.wrapping_sub(bit);
        z ^= v & mask;
        let lsb = v & 1;
        let red = 0u128.wrapping_sub(lsb) & (0xe1u128 << 120);
        v = (v >> 1) ^ red;
    }
    z
}

fn ghash_compute(h: u128, aad: &[u8], ciphertext: &[u8]) -> [u8; 16] {
    let mut y = 0u128;
    for chunk in aad.chunks(16) {
        let mut block = [0u8; 16];
        block[..chunk.len()].copy_from_slice(chunk);
        y = ghash_mul(y ^ u128::from_be_bytes(block), h);
    }
    for chunk in ciphertext.chunks(16) {
        let mut block = [0u8; 16];
        block[..chunk.len()].copy_from_slice(chunk);
        y = ghash_mul(y ^ u128::from_be_bytes(block), h);
    }
    let mut len_block = [0u8; 16];
    len_block[0..8].copy_from_slice(&((aad.len() as u64).wrapping_mul(8)).to_be_bytes());
    len_block[8..16].copy_from_slice(&((ciphertext.len() as u64).wrapping_mul(8)).to_be_bytes());
    y = ghash_mul(y ^ u128::from_be_bytes(len_block), h);
    y.to_be_bytes()
}

fn aes192_gcm_gctr(cipher: &Aes192, j0: [u8; 16], data: &mut [u8]) {
    let mut counter = j0;
    let mut ctr_u32 = u32::from_be_bytes([counter[12], counter[13], counter[14], counter[15]]);
    for chunk in data.chunks_mut(16) {
        ctr_u32 = ctr_u32.wrapping_add(1);
        counter[12..16].copy_from_slice(&ctr_u32.to_be_bytes());
        let mut ks = counter;
        cipher.encrypt_block((&mut ks).into());
        for (b, &k) in chunk.iter_mut().zip(ks.iter()) {
            *b ^= k;
        }
    }
}

fn aes192_gcm_encrypt(
    key: &[u8],
    nonce: [u8; 12],
    aad: &[u8],
    mut plaintext: Vec<u8>,
) -> Result<Vec<u8>, String> {
    let cipher = Aes192::new_from_slice(key)
        .map_err(|_| "SRC_RUNTIME: invalid AES-192 key length".to_string())?;
    let mut h_block = [0u8; 16];
    cipher.encrypt_block((&mut h_block).into());
    let h = u128::from_be_bytes(h_block);

    let mut j0 = [0u8; 16];
    j0[0..12].copy_from_slice(&nonce);
    j0[15] = 1;

    aes192_gcm_gctr(&cipher, j0, &mut plaintext);

    let s = ghash_compute(h, aad, &plaintext);
    let mut e_j0 = j0;
    cipher.encrypt_block((&mut e_j0).into());
    let mut tag = [0u8; 16];
    for i in 0..16 {
        tag[i] = s[i] ^ e_j0[i];
    }
    plaintext.extend_from_slice(&tag);
    Ok(plaintext)
}

fn aes192_gcm_decrypt(
    key: &[u8],
    nonce: [u8; 12],
    aad: &[u8],
    mut ciphertext_and_tag: Vec<u8>,
) -> Result<Vec<u8>, String> {
    if ciphertext_and_tag.len() < 16 {
        return Err("SRC_RUNTIME: AES-GCM decryption failed".into());
    }
    let cipher = Aes192::new_from_slice(key)
        .map_err(|_| "SRC_RUNTIME: invalid AES-192 key length".to_string())?;
    let mut h_block = [0u8; 16];
    cipher.encrypt_block((&mut h_block).into());
    let h = u128::from_be_bytes(h_block);

    let mut j0 = [0u8; 16];
    j0[0..12].copy_from_slice(&nonce);
    j0[15] = 1;

    let ct_len = ciphertext_and_tag.len() - 16;
    let s = ghash_compute(h, aad, &ciphertext_and_tag[..ct_len]);
    let mut e_j0 = j0;
    cipher.encrypt_block((&mut e_j0).into());
    let mut expected_tag = [0u8; 16];
    for i in 0..16 {
        expected_tag[i] = s[i] ^ e_j0[i];
    }
    let mut diff = 0u8;
    for (&a, &b) in expected_tag.iter().zip(ciphertext_and_tag[ct_len..].iter()) {
        diff |= a ^ b;
    }
    if diff != 0 {
        return Err("SRC_RUNTIME: AES-GCM decryption failed".to_string());
    }

    ciphertext_and_tag.truncate(ct_len);
    aes192_gcm_gctr(&cipher, j0, &mut ciphertext_and_tag);
    Ok(ciphertext_and_tag)
}

fn aes_gcm_encrypt_any(
    key: &[u8],
    expected_bits: Option<u64>,
    nonce: [u8; 12],
    aad: &[u8],
    mut plaintext: Vec<u8>,
) -> Result<Vec<u8>, String> {
    if let Some(bits) = expected_bits {
        if !matches!(bits, 128 | 192 | 256) {
            return Err("SRC_RUNTIME: AES bits must be 128, 192, or 256".into());
        }
        if key.len() * 8 != bits as usize {
            return Err("SRC_RUNTIME: AES key length does not match bits".into());
        }
    }
    match key.len() {
        16 => {
            let unbound = UnboundKey::new(&AES_128_GCM, key)
                .map_err(|_| "SRC_RUNTIME: invalid AES-128 key length")?;
            LessSafeKey::new(unbound)
                .seal_in_place_append_tag(
                    Nonce::assume_unique_for_key(nonce),
                    Aad::from(aad),
                    &mut plaintext,
                )
                .map_err(|_| "SRC_RUNTIME: AES-GCM encryption failed")?;
            Ok(plaintext)
        }
        24 => aes192_gcm_encrypt(key, nonce, aad, plaintext),
        32 => {
            let unbound = UnboundKey::new(&AES_256_GCM, key)
                .map_err(|_| "SRC_RUNTIME: invalid AES-256 key length")?;
            LessSafeKey::new(unbound)
                .seal_in_place_append_tag(
                    Nonce::assume_unique_for_key(nonce),
                    Aad::from(aad),
                    &mut plaintext,
                )
                .map_err(|_| "SRC_RUNTIME: AES-GCM encryption failed")?;
            Ok(plaintext)
        }
        _ => Err("SRC_RUNTIME: AES-GCM key must be 16, 24, or 32 bytes".into()),
    }
}

fn aes_gcm_decrypt_any(
    key: &[u8],
    expected_bits: Option<u64>,
    nonce: [u8; 12],
    aad: &[u8],
    mut ciphertext_and_tag: Vec<u8>,
) -> Result<Vec<u8>, String> {
    if let Some(bits) = expected_bits {
        if !matches!(bits, 128 | 192 | 256) {
            return Err("SRC_RUNTIME: AES bits must be 128, 192, or 256".into());
        }
        if key.len() * 8 != bits as usize {
            return Err("SRC_RUNTIME: AES key length does not match bits".into());
        }
    }
    match key.len() {
        16 => {
            let unbound = UnboundKey::new(&AES_128_GCM, key)
                .map_err(|_| "SRC_RUNTIME: invalid AES-128 key length")?;
            let plain_len = LessSafeKey::new(unbound)
                .open_in_place(
                    Nonce::assume_unique_for_key(nonce),
                    Aad::from(aad),
                    &mut ciphertext_and_tag,
                )
                .map_err(|_| "SRC_RUNTIME: AES-GCM decryption failed")?
                .len();
            ciphertext_and_tag.truncate(plain_len);
            Ok(ciphertext_and_tag)
        }
        24 => aes192_gcm_decrypt(key, nonce, aad, ciphertext_and_tag),
        32 => {
            let unbound = UnboundKey::new(&AES_256_GCM, key)
                .map_err(|_| "SRC_RUNTIME: invalid AES-256 key length")?;
            let plain_len = LessSafeKey::new(unbound)
                .open_in_place(
                    Nonce::assume_unique_for_key(nonce),
                    Aad::from(aad),
                    &mut ciphertext_and_tag,
                )
                .map_err(|_| "SRC_RUNTIME: AES-GCM decryption failed")?
                .len();
            ciphertext_and_tag.truncate(plain_len);
            Ok(ciphertext_and_tag)
        }
        _ => Err("SRC_RUNTIME: AES-GCM key must be 16, 24, or 32 bytes".into()),
    }
}

/* ───────────────────────── Bounded Compression ───────────────────────── */

#[derive(Clone, Copy)]
enum CompressKind {
    Gzip,
    Zlib,
    DeflateRaw,
}

fn read_bounded<R: Read>(mut reader: R, limit: usize) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    let mut chunk = [0u8; 16 * 1024];
    loop {
        let n = reader
            .read(&mut chunk)
            .map_err(|_| "SRC_RUNTIME: decompression failed".to_string())?;
        if n == 0 {
            break;
        }
        if out.len().saturating_add(n) > limit {
            return Err(format!(
                "SRC_RUNTIME: decompressed size exceeds {} KB limit",
                limit / 1024
            ));
        }
        out.extend_from_slice(&chunk[..n]);
    }
    Ok(out)
}

fn run_compress(kind: CompressKind, data: &[u8], level: u32) -> Result<Vec<u8>, String> {
    let comp = Compression::new(level.min(9));
    match kind {
        CompressKind::Gzip => {
            let mut enc = GzEncoder::new(Vec::new(), comp);
            enc.write_all(data)
                .map_err(|_| "SRC_RUNTIME: gzip compression failed")?;
            enc.finish()
                .map_err(|_| "SRC_RUNTIME: gzip compression failed".into())
        }
        CompressKind::Zlib => {
            let mut enc = ZlibEncoder::new(Vec::new(), comp);
            enc.write_all(data)
                .map_err(|_| "SRC_RUNTIME: zlib compression failed")?;
            enc.finish()
                .map_err(|_| "SRC_RUNTIME: zlib compression failed".into())
        }
        CompressKind::DeflateRaw => {
            let mut enc = DeflateEncoder::new(Vec::new(), comp);
            enc.write_all(data)
                .map_err(|_| "SRC_RUNTIME: deflate compression failed")?;
            enc.finish()
                .map_err(|_| "SRC_RUNTIME: deflate compression failed".into())
        }
    }
}

fn run_decompress(kind: CompressKind, data: &[u8], limit: usize) -> Result<Vec<u8>, String> {
    match kind {
        CompressKind::Gzip => read_bounded(MultiGzDecoder::new(data), limit),
        CompressKind::Zlib => read_bounded(ZlibDecoder::new(data), limit),
        CompressKind::DeflateRaw => read_bounded(DeflateDecoder::new(data), limit),
    }
}

fn parse_compress_level(req: &Value) -> Result<u32, String> {
    match req.get("level") {
        None | Some(Value::Null) => Ok(6),
        Some(Value::Number(n)) => n
            .as_u64()
            .filter(|&v| v <= 9)
            .map(|v| v as u32)
            .ok_or_else(|| "SRC_RUNTIME: compression level must be 0..=9".into()),
        Some(_) => Err("SRC_RUNTIME: compression level must be 0..=9".into()),
    }
}

fn parse_decompress_limit(req: &Value) -> Result<usize, String> {
    match req.get("maxBytes") {
        None | Some(Value::Null) => Ok(MAX_DECOMPRESS_BYTES),
        Some(Value::Number(n)) => {
            let raw = n
                .as_u64()
                .ok_or_else(|| "SRC_RUNTIME: maxBytes must be a positive integer".to_string())?;
            if raw == 0 {
                return Err("SRC_RUNTIME: maxBytes must be >= 1".into());
            }
            Ok(raw.min(MAX_DECOMPRESS_BYTES as u64) as usize)
        }
        Some(_) => Err("SRC_RUNTIME: maxBytes must be a positive integer".into()),
    }
}

fn encrypt_result_json(ciphertext: &[u8]) -> Value {
    json!({
        "ciphertextB64": B64_STD.encode(ciphertext),
        "ciphertextB64Url": B64_URL.encode(ciphertext),
        "ciphertextHex": encode_hex(ciphertext),
    })
}

fn decrypt_result_json(plaintext: &[u8]) -> Value {
    json!({
        "plaintextB64": B64_STD.encode(plaintext),
        "plaintextHex": encode_hex(plaintext),
        "plaintextUtf8": String::from_utf8_lossy(plaintext),
    })
}

/* ───────────────────────── Unified Dispatcher ───────────────────────── */

pub(super) fn run_crypto_op(vault: &mut CryptoVault, req: &Value) -> Result<Value, String> {
    let op = req
        .get("op")
        .and_then(Value::as_str)
        .ok_or_else(|| "SRC_RUNTIME: crypto missing op".to_string())?;
    let rng = SystemRandom::new();
    match op {
        "sha256Hex" => {
            let text = req.get("text").and_then(Value::as_str).unwrap_or("");
            if text.len() > MAX_CRYPTO_INPUT_BYTES {
                return Err("SRC_RUNTIME: hash input exceeds limit".into());
            }
            let out = compute_hash(HashAlg::Sha256, text.as_bytes());
            Ok(json!({ "hex": encode_hex(&out) }))
        }
        "md5Hex" => {
            let text = req.get("text").and_then(Value::as_str).unwrap_or("");
            if text.len() > MAX_CRYPTO_INPUT_BYTES {
                return Err("SRC_RUNTIME: hash input exceeds limit".into());
            }
            Ok(json!({ "hex": encode_hex(&md5_digest(text.as_bytes())) }))
        }
        "sha1Hex" => {
            let text = req.get("text").and_then(Value::as_str).unwrap_or("");
            if text.len() > MAX_CRYPTO_INPUT_BYTES {
                return Err("SRC_RUNTIME: hash input exceeds limit".into());
            }
            let out = compute_hash(HashAlg::Sha1, text.as_bytes());
            Ok(json!({ "hex": encode_hex(&out) }))
        }
        "sha384Hex" => {
            let text = req.get("text").and_then(Value::as_str).unwrap_or("");
            if text.len() > MAX_CRYPTO_INPUT_BYTES {
                return Err("SRC_RUNTIME: hash input exceeds limit".into());
            }
            let out = compute_hash(HashAlg::Sha384, text.as_bytes());
            Ok(json!({ "hex": encode_hex(&out) }))
        }
        "sha512Hex" => {
            let text = req.get("text").and_then(Value::as_str).unwrap_or("");
            if text.len() > MAX_CRYPTO_INPUT_BYTES {
                return Err("SRC_RUNTIME: hash input exceeds limit".into());
            }
            let out = compute_hash(HashAlg::Sha512, text.as_bytes());
            Ok(json!({ "hex": encode_hex(&out) }))
        }
        "hash" => {
            let alg = parse_hash_alg(
                req.get("alg")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "SRC_RUNTIME: missing hash alg".to_string())?,
            )?;
            let data = if let Some(text) = read_opt_str_field(req, "text")? {
                if text.len() > MAX_CRYPTO_INPUT_BYTES {
                    return Err("SRC_RUNTIME: hash input exceeds limit".into());
                }
                text.as_bytes().to_vec()
            } else {
                decode_bytes_field(req, "data", MAX_CRYPTO_INPUT_BYTES, false)?
            };
            let out = compute_hash(alg, &data);
            Ok(json!({
                "hex": encode_hex(&out),
                "b64": B64_STD.encode(&out),
                "b64url": B64_URL.encode(&out),
            }))
        }
        "randomBytes" => {
            let len = req
                .get("len")
                .and_then(Value::as_u64)
                .unwrap_or(16)
                .clamp(1, 256) as usize;
            let mut buf = vec![0u8; len];
            rng.fill(&mut buf)
                .map_err(|_| "SRC_RUNTIME: failed to generate random bytes")?;
            Ok(json!({
                "b64": B64_STD.encode(&buf),
                "b64url": B64_URL.encode(&buf),
                "hex": encode_hex(&buf),
            }))
        }
        "base64Encode" => {
            let text = req.get("text").and_then(Value::as_str).unwrap_or("");
            if text.len() > MAX_CRYPTO_INPUT_BYTES {
                return Err("SRC_RUNTIME: base64 input exceeds limit".into());
            }
            Ok(json!({
                "b64": B64_STD.encode(text.as_bytes()),
                "b64url": B64_URL.encode(text.as_bytes()),
            }))
        }
        "base64Decode" => {
            let raw = req.get("b64").and_then(Value::as_str).unwrap_or("");
            let bytes = decode_b64_flexible(raw, MAX_CRYPTO_INPUT_BYTES)?;
            Ok(json!({ "text": String::from_utf8_lossy(&bytes) }))
        }
        "base64ToHex" => {
            let raw = req.get("b64").and_then(Value::as_str).unwrap_or("");
            let bytes = decode_b64_flexible(raw, MAX_CRYPTO_INPUT_BYTES)?;
            Ok(json!({ "hex": encode_hex(&bytes) }))
        }
        "hexToBase64" => {
            let raw = req.get("hex").and_then(Value::as_str).unwrap_or("");
            let bytes = decode_hex(raw, MAX_CRYPTO_INPUT_BYTES)?;
            Ok(json!({
                "b64": B64_STD.encode(&bytes),
                "b64url": B64_URL.encode(&bytes),
            }))
        }
        "utf8ToHex" => {
            let text = req.get("text").and_then(Value::as_str).unwrap_or("");
            if text.len() > MAX_CRYPTO_INPUT_BYTES {
                return Err("SRC_RUNTIME: input exceeds limit".into());
            }
            Ok(json!({ "hex": encode_hex(text.as_bytes()) }))
        }
        "hexToUtf8" => {
            let raw = req.get("hex").and_then(Value::as_str).unwrap_or("");
            let bytes = decode_hex(raw, MAX_CRYPTO_INPUT_BYTES)?;
            Ok(json!({ "text": String::from_utf8_lossy(&bytes) }))
        }
        "ecdhP256Create" => {
            if vault.keys.len() >= MAX_EPHEMERAL_KEYS {
                return Err("SRC_RUNTIME: ephemeral key limit exceeded".into());
            }
            let priv_key = EphemeralPrivateKey::generate(&ECDH_P256, &rng)
                .map_err(|_| "SRC_RUNTIME: failed to generate ECDH P-256 key")?;
            let pub_key = priv_key
                .compute_public_key()
                .map_err(|_| "SRC_RUNTIME: failed to export ECDH public key")?;
            let handle = NEXT_CRYPTO_HANDLE.fetch_add(1, Ordering::Relaxed);
            vault.keys.insert(handle, priv_key);
            Ok(json!({
                "handle": handle,
                "publicKeyB64Url": B64_URL.encode(pub_key.as_ref()),
                "publicKeyB64": B64_STD.encode(pub_key.as_ref()),
            }))
        }
        "ecdhP256Derive" => {
            let handle = req
                .get("handle")
                .and_then(Value::as_u64)
                .ok_or_else(|| "SRC_RUNTIME: missing handle".to_string())?;
            let peer_raw = req
                .get("peerPubB64Url")
                .and_then(Value::as_str)
                .ok_or_else(|| "SRC_RUNTIME: missing peerPubB64Url".to_string())?;
            let salt_raw = req
                .get("saltB64Url")
                .and_then(Value::as_str)
                .ok_or_else(|| "SRC_RUNTIME: missing saltB64Url".to_string())?;
            let infos: Vec<String> = req
                .get("infos")
                .and_then(Value::as_array)
                .ok_or_else(|| "SRC_RUNTIME: missing infos array".to_string())?
                .iter()
                .filter_map(|v| v.as_str().map(str::to_string))
                .collect();
            if infos.is_empty() || infos.len() > 8 {
                return Err("SRC_RUNTIME: invalid infos length (expected 1..=8)".into());
            }
            let priv_key = vault
                .keys
                .remove(&handle)
                .ok_or_else(|| "SRC_RUNTIME: invalid or consumed ECDH handle".to_string())?;
            let peer_bytes = decode_b64_flexible(peer_raw, 256)
                .map_err(|_| "SRC_RUNTIME: invalid peer public key encoding")?;
            let salt_bytes = decode_b64_flexible(salt_raw, MAX_KDF_INPUT_BYTES)
                .map_err(|_| "SRC_RUNTIME: invalid salt encoding")?;
            let peer = UnparsedPublicKey::new(&ECDH_P256, &peer_bytes);
            let derived = agreement::agree_ephemeral(priv_key, &peer, |shared| {
                let prk = hkdf::Salt::new(HKDF_SHA256, &salt_bytes).extract(shared);
                let mut out = Vec::with_capacity(infos.len());
                for info in &infos {
                    let slices = [info.as_bytes()];
                    let okm = prk
                        .expand(&slices, KeyLen(32))
                        .map_err(|_| "SRC_RUNTIME: HKDF expand failed")?;
                    let mut raw = [0u8; 32];
                    okm.fill(&mut raw)
                        .map_err(|_| "SRC_RUNTIME: HKDF key read failed")?;
                    out.push(B64_STD.encode(raw));
                }
                Ok::<Vec<String>, String>(out)
            })
            .map_err(|_| "SRC_RUNTIME: ECDH agreement failed")??;
            Ok(json!({ "keysB64": derived }))
        }
        "aes256GcmEncrypt" => {
            let key_bytes = decode_b64_strict(
                &B64_STD,
                req.get("keyB64").and_then(Value::as_str).unwrap_or(""),
                64,
                "SRC_RUNTIME: invalid AES key encoding",
            )?;
            let nonce_bytes = decode_b64_strict(
                &B64_STD,
                req.get("nonceB64").and_then(Value::as_str).unwrap_or(""),
                32,
                "SRC_RUNTIME: invalid nonce encoding",
            )?;
            let nonce_arr: [u8; 12] = nonce_bytes
                .try_into()
                .map_err(|_| "SRC_RUNTIME: AES-GCM nonce must be 12 bytes")?;
            let buf = decode_bytes_field(req, "plaintext", MAX_CRYPTO_INPUT_BYTES, false)?;
            let aad = decode_bytes_field(req, "aad", MAX_AAD_BYTES, false)?;
            let ct = aes_gcm_encrypt_any(&key_bytes, Some(256), nonce_arr, &aad, buf)
                .map_err(|e| {
                    if e.contains("key length") {
                        "SRC_RUNTIME: invalid AES-256 key length".to_string()
                    } else {
                        "SRC_RUNTIME: AES-256-GCM encryption failed".to_string()
                    }
                })?;
            Ok(json!({
                "ciphertextB64": B64_STD.encode(&ct),
                "ciphertextB64Url": B64_URL.encode(&ct),
            }))
        }
        "aes256GcmDecrypt" => {
            let key_bytes = decode_b64_strict(
                &B64_STD,
                req.get("keyB64").and_then(Value::as_str).unwrap_or(""),
                64,
                "SRC_RUNTIME: invalid AES key encoding",
            )?;
            let nonce_bytes = decode_b64_strict(
                &B64_STD,
                req.get("nonceB64").and_then(Value::as_str).unwrap_or(""),
                32,
                "SRC_RUNTIME: invalid nonce encoding",
            )?;
            let nonce_arr: [u8; 12] = nonce_bytes
                .try_into()
                .map_err(|_| "SRC_RUNTIME: AES-GCM nonce must be 12 bytes")?;
            let mut buf = if let Some(b64u) = req.get("ciphertextB64Url").and_then(Value::as_str) {
                decode_b64_strict(
                    &B64_URL,
                    b64u,
                    MAX_CRYPTO_INPUT_BYTES + 16,
                    "SRC_RUNTIME: invalid ciphertext base64url",
                )?
            } else {
                decode_b64_strict(
                    &B64_STD,
                    req.get("ciphertextB64").and_then(Value::as_str).unwrap_or(""),
                    MAX_CRYPTO_INPUT_BYTES + 16,
                    "SRC_RUNTIME: invalid ciphertext base64",
                )?
            };
            if req.get("tagB64").is_some_and(|v| !v.is_null())
                || req.get("tagB64Url").is_some_and(|v| !v.is_null())
                || req.get("tagHex").is_some_and(|v| !v.is_null())
            {
                let tag = decode_bytes_field(req, "tag", 16, true)?;
                if tag.len() != 16 {
                    return Err("SRC_RUNTIME: AES-GCM tag must be 16 bytes".into());
                }
                buf.extend_from_slice(&tag);
            }
            let aad = decode_bytes_field(req, "aad", MAX_AAD_BYTES, false)?;
            let plain = aes_gcm_decrypt_any(&key_bytes, Some(256), nonce_arr, &aad, buf)
                .map_err(|e| {
                    if e.contains("key length") {
                        "SRC_RUNTIME: invalid AES-256 key length".to_string()
                    } else {
                        "SRC_RUNTIME: AES-256-GCM decryption failed".to_string()
                    }
                })?;
            Ok(json!({
                "plaintextB64": B64_STD.encode(&plain),
                "plaintextUtf8": String::from_utf8_lossy(&plain),
            }))
        }
        "aesGcmEncrypt" => {
            let expected_bits = parse_expected_bits(req)?;
            let key = decode_bytes_field(req, "key", 32, true)?;
            let nonce_vec = decode_bytes_field_aliases(req, &["nonce", "iv"], 12, true)?;
            let nonce: [u8; 12] = nonce_vec
                .try_into()
                .map_err(|_| "SRC_RUNTIME: AES-GCM nonce must be 12 bytes")?;
            let plain = decode_bytes_field(req, "plaintext", MAX_CRYPTO_INPUT_BYTES, false)?;
            let aad = decode_bytes_field(req, "aad", MAX_AAD_BYTES, false)?;
            let ct = aes_gcm_encrypt_any(&key, expected_bits, nonce, &aad, plain)?;
            Ok(encrypt_result_json(&ct))
        }
        "aesGcmDecrypt" => {
            let expected_bits = parse_expected_bits(req)?;
            let key = decode_bytes_field(req, "key", 32, true)?;
            let nonce_vec = decode_bytes_field_aliases(req, &["nonce", "iv"], 12, true)?;
            let nonce: [u8; 12] = nonce_vec
                .try_into()
                .map_err(|_| "SRC_RUNTIME: AES-GCM nonce must be 12 bytes")?;
            let mut ct = decode_bytes_field(req, "ciphertext", MAX_CRYPTO_INPUT_BYTES + 16, true)?;
            if req.get("tagB64").is_some_and(|v| !v.is_null())
                || req.get("tagB64Url").is_some_and(|v| !v.is_null())
                || req.get("tagHex").is_some_and(|v| !v.is_null())
            {
                let tag = decode_bytes_field(req, "tag", 16, true)?;
                if tag.len() != 16 {
                    return Err("SRC_RUNTIME: AES-GCM tag must be 16 bytes".into());
                }
                ct.extend_from_slice(&tag);
            }
            let aad = decode_bytes_field(req, "aad", MAX_AAD_BYTES, false)?;
            let plain = aes_gcm_decrypt_any(&key, expected_bits, nonce, &aad, ct)?;
            Ok(decrypt_result_json(&plain))
        }
        "aesCbcEncrypt" => {
            let expected_bits = parse_expected_bits(req)?;
            let key = decode_bytes_field(req, "key", 32, true)?;
            let cipher = AesCipher::from_key(&key, expected_bits)?;
            let iv_vec = decode_bytes_field(req, "iv", 16, true)?;
            let iv: [u8; 16] = iv_vec
                .try_into()
                .map_err(|_| "SRC_RUNTIME: AES-CBC iv must be 16 bytes")?;
            let use_pkcs7 = parse_use_pkcs7_padding(req)?;
            let plain = decode_bytes_field(req, "plaintext", MAX_CRYPTO_INPUT_BYTES, false)?;
            let ct = aes_cbc_encrypt_bytes(&cipher, iv, plain, use_pkcs7)?;
            Ok(encrypt_result_json(&ct))
        }
        "aesCbcDecrypt" => {
            let expected_bits = parse_expected_bits(req)?;
            let key = decode_bytes_field(req, "key", 32, true)?;
            let cipher = AesCipher::from_key(&key, expected_bits)?;
            let iv_vec = decode_bytes_field(req, "iv", 16, true)?;
            let iv: [u8; 16] = iv_vec
                .try_into()
                .map_err(|_| "SRC_RUNTIME: AES-CBC iv must be 16 bytes")?;
            let use_pkcs7 = parse_use_pkcs7_padding(req)?;
            let ct = decode_bytes_field(req, "ciphertext", MAX_CRYPTO_INPUT_BYTES + 16, true)?;
            let plain = aes_cbc_decrypt_bytes(&cipher, iv, ct, use_pkcs7)?;
            Ok(decrypt_result_json(&plain))
        }
        "aesEcbEncrypt" => {
            let expected_bits = parse_expected_bits(req)?;
            let key = decode_bytes_field(req, "key", 32, true)?;
            let cipher = AesCipher::from_key(&key, expected_bits)?;
            let use_pkcs7 = parse_use_pkcs7_padding(req)?;
            let plain = decode_bytes_field(req, "plaintext", MAX_CRYPTO_INPUT_BYTES, false)?;
            let ct = aes_ecb_encrypt_bytes(&cipher, plain, use_pkcs7)?;
            Ok(encrypt_result_json(&ct))
        }
        "aesEcbDecrypt" => {
            let expected_bits = parse_expected_bits(req)?;
            let key = decode_bytes_field(req, "key", 32, true)?;
            let cipher = AesCipher::from_key(&key, expected_bits)?;
            let use_pkcs7 = parse_use_pkcs7_padding(req)?;
            let ct = decode_bytes_field(req, "ciphertext", MAX_CRYPTO_INPUT_BYTES + 16, true)?;
            let plain = aes_ecb_decrypt_bytes(&cipher, ct, use_pkcs7)?;
            Ok(decrypt_result_json(&plain))
        }
        "aesCtrEncrypt" => {
            let expected_bits = parse_expected_bits(req)?;
            let key = decode_bytes_field(req, "key", 32, true)?;
            let cipher = AesCipher::from_key(&key, expected_bits)?;
            let iv_vec = decode_bytes_field_aliases(req, &["iv", "counter", "nonce"], 16, true)?;
            let iv: [u8; 16] = iv_vec
                .try_into()
                .map_err(|_| "SRC_RUNTIME: AES-CTR iv must be 16 bytes")?;
            let counter_bits = match req.get("counterBits") {
                None | Some(Value::Null) => 128u32,
                Some(Value::Number(n)) => n
                    .as_u64()
                    .filter(|&v| (32..=128).contains(&v))
                    .map(|v| v as u32)
                    .ok_or_else(|| "SRC_RUNTIME: AES-CTR counterBits must be 32..=128".to_string())?,
                Some(_) => return Err("SRC_RUNTIME: AES-CTR counterBits must be 32..=128".into()),
            };
            let plain = decode_bytes_field(req, "plaintext", MAX_CRYPTO_INPUT_BYTES, false)?;
            let ct = aes_ctr_xor_bytes(&cipher, iv, counter_bits, plain);
            Ok(encrypt_result_json(&ct))
        }
        "aesCtrDecrypt" => {
            let expected_bits = parse_expected_bits(req)?;
            let key = decode_bytes_field(req, "key", 32, true)?;
            let cipher = AesCipher::from_key(&key, expected_bits)?;
            let iv_vec = decode_bytes_field_aliases(req, &["iv", "counter", "nonce"], 16, true)?;
            let iv: [u8; 16] = iv_vec
                .try_into()
                .map_err(|_| "SRC_RUNTIME: AES-CTR iv must be 16 bytes")?;
            let counter_bits = match req.get("counterBits") {
                None | Some(Value::Null) => 128u32,
                Some(Value::Number(n)) => n
                    .as_u64()
                    .filter(|&v| (32..=128).contains(&v))
                    .map(|v| v as u32)
                    .ok_or_else(|| "SRC_RUNTIME: AES-CTR counterBits must be 32..=128".to_string())?,
                Some(_) => return Err("SRC_RUNTIME: AES-CTR counterBits must be 32..=128".into()),
            };
            let ct = decode_bytes_field(req, "ciphertext", MAX_CRYPTO_INPUT_BYTES, false)?;
            let plain = aes_ctr_xor_bytes(&cipher, iv, counter_bits, ct);
            Ok(decrypt_result_json(&plain))
        }
        "hmacSha256" => {
            let key_bytes = decode_bytes_field(req, "key", MAX_KDF_INPUT_BYTES, false)?;
            let data = decode_bytes_field(req, "data", MAX_CRYPTO_INPUT_BYTES, false)?;
            let tag = compute_hmac(HashAlg::Sha256, &key_bytes, &data);
            Ok(json!({ "b64": B64_STD.encode(&tag), "hex": encode_hex(&tag) }))
        }
        "hmacMd5" => {
            let key_bytes = decode_bytes_field(req, "key", MAX_KDF_INPUT_BYTES, false)?;
            let data = decode_bytes_field(req, "data", MAX_CRYPTO_INPUT_BYTES, false)?;
            let tag = compute_hmac(HashAlg::Md5, &key_bytes, &data);
            Ok(json!({ "b64": B64_STD.encode(&tag), "hex": encode_hex(&tag) }))
        }
        "hmacSha1" => {
            let key_bytes = decode_bytes_field(req, "key", MAX_KDF_INPUT_BYTES, false)?;
            let data = decode_bytes_field(req, "data", MAX_CRYPTO_INPUT_BYTES, false)?;
            let tag = compute_hmac(HashAlg::Sha1, &key_bytes, &data);
            Ok(json!({ "b64": B64_STD.encode(&tag), "hex": encode_hex(&tag) }))
        }
        "hmacSha512" => {
            let key_bytes = decode_bytes_field(req, "key", MAX_KDF_INPUT_BYTES, false)?;
            let data = decode_bytes_field(req, "data", MAX_CRYPTO_INPUT_BYTES, false)?;
            let tag = compute_hmac(HashAlg::Sha512, &key_bytes, &data);
            Ok(json!({ "b64": B64_STD.encode(&tag), "hex": encode_hex(&tag) }))
        }
        "hmac" => {
            let alg = parse_hash_alg(
                req.get("alg")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "SRC_RUNTIME: missing hmac alg".to_string())?,
            )?;
            let key_bytes = decode_bytes_field(req, "key", MAX_KDF_INPUT_BYTES, false)?;
            let data = decode_bytes_field(req, "data", MAX_CRYPTO_INPUT_BYTES, false)?;
            let tag = compute_hmac(alg, &key_bytes, &data);
            Ok(json!({
                "b64": B64_STD.encode(&tag),
                "b64url": B64_URL.encode(&tag),
                "hex": encode_hex(&tag),
            }))
        }
        "pbkdf2" => {
            let alg_str = req.get("alg").and_then(Value::as_str).unwrap_or("sha256");
            let alg = match alg_str.trim().to_ascii_lowercase().as_str() {
                "sha1" | "sha-1" => pbkdf2::PBKDF2_HMAC_SHA1,
                "sha256" | "sha-256" => pbkdf2::PBKDF2_HMAC_SHA256,
                "sha384" | "sha-384" => pbkdf2::PBKDF2_HMAC_SHA384,
                "sha512" | "sha-512" => pbkdf2::PBKDF2_HMAC_SHA512,
                _ => return Err("SRC_RUNTIME: unsupported pbkdf2 algorithm".into()),
            };
            let iters_raw = match req.get("iterations") {
                None | Some(Value::Null) => {
                    return Err("SRC_RUNTIME: missing pbkdf2 iterations".to_string());
                }
                Some(Value::Number(n)) => n.as_u64().ok_or_else(|| {
                    format!(
                        "SRC_RUNTIME: pbkdf2 iterations out of range (1..={MAX_PBKDF2_ITERATIONS})"
                    )
                })?,
                Some(_) => {
                    return Err(format!(
                        "SRC_RUNTIME: pbkdf2 iterations out of range (1..={MAX_PBKDF2_ITERATIONS})"
                    ));
                }
            };
            if iters_raw == 0 || iters_raw > u64::from(MAX_PBKDF2_ITERATIONS) {
                return Err(format!(
                    "SRC_RUNTIME: pbkdf2 iterations out of range (1..={MAX_PBKDF2_ITERATIONS})"
                ));
            }
            let iterations = NonZeroU32::new(iters_raw as u32)
                .ok_or_else(|| "SRC_RUNTIME: invalid pbkdf2 iterations".to_string())?;
            let key_len = match req.get("keyLen").or_else(|| req.get("len")) {
                None | Some(Value::Null) => 32usize,
                Some(Value::Number(n)) => {
                    let v = n
                        .as_u64()
                        .ok_or_else(|| "SRC_RUNTIME: invalid pbkdf2 keyLen".to_string())?;
                    if v == 0 || v > MAX_PBKDF2_KEY_LEN as u64 {
                        return Err(format!(
                            "SRC_RUNTIME: pbkdf2 keyLen out of range (1..={MAX_PBKDF2_KEY_LEN})"
                        ));
                    }
                    v as usize
                }
                Some(_) => return Err("SRC_RUNTIME: invalid pbkdf2 keyLen".into()),
            };
            let password = decode_bytes_field(req, "password", MAX_KDF_INPUT_BYTES, false)?;
            let salt = decode_bytes_field(req, "salt", MAX_KDF_INPUT_BYTES, false)?;
            let mut out = vec![0u8; key_len];
            pbkdf2::derive(alg, iterations, &salt, &password, &mut out);
            Ok(json!({
                "b64": B64_STD.encode(&out),
                "b64url": B64_URL.encode(&out),
                "hex": encode_hex(&out),
            }))
        }
        "hkdf" => {
            let alg_str = req.get("alg").and_then(Value::as_str).unwrap_or("sha256");
            let alg = match alg_str.trim().to_ascii_lowercase().as_str() {
                "sha256" | "sha-256" => HKDF_SHA256,
                "sha384" | "sha-384" => HKDF_SHA384,
                "sha512" | "sha-512" => HKDF_SHA512,
                _ => return Err("SRC_RUNTIME: unsupported hkdf algorithm".into()),
            };
            let out_len = match req.get("len").or_else(|| req.get("keyLen")) {
                None | Some(Value::Null) => 32usize,
                Some(Value::Number(n)) => {
                    let v = n
                        .as_u64()
                        .ok_or_else(|| "SRC_RUNTIME: invalid hkdf len".to_string())?;
                    if v == 0 || v > MAX_HKDF_OUTPUT_BYTES as u64 {
                        return Err(format!(
                            "SRC_RUNTIME: hkdf len out of range (1..={MAX_HKDF_OUTPUT_BYTES})"
                        ));
                    }
                    v as usize
                }
                Some(_) => return Err("SRC_RUNTIME: invalid hkdf len".into()),
            };
            let ikm = decode_bytes_field_aliases(req, &["ikm", "key"], MAX_KDF_INPUT_BYTES, true)?;
            let salt = decode_bytes_field(req, "salt", MAX_KDF_INPUT_BYTES, false)?;
            let info = decode_bytes_field(req, "info", MAX_KDF_INPUT_BYTES, false)?;
            let prk = hkdf::Salt::new(alg, &salt).extract(&ikm);
            let slices = [info.as_slice()];
            let okm = prk
                .expand(&slices, KeyLen(out_len))
                .map_err(|_| "SRC_RUNTIME: HKDF expand failed")?;
            let mut out = vec![0u8; out_len];
            okm.fill(&mut out)
                .map_err(|_| "SRC_RUNTIME: HKDF key read failed")?;
            Ok(json!({
                "b64": B64_STD.encode(&out),
                "b64url": B64_URL.encode(&out),
                "hex": encode_hex(&out),
            }))
        }
        "gzipCompress" | "zlibDeflate" | "deflateRaw" => {
            let kind = match op {
                "gzipCompress" => CompressKind::Gzip,
                "zlibDeflate" => CompressKind::Zlib,
                _ => CompressKind::DeflateRaw,
            };
            let level = parse_compress_level(req)?;
            let data = if let Some(text) = read_opt_str_field(req, "text")? {
                if text.len() > MAX_CRYPTO_INPUT_BYTES {
                    return Err("SRC_RUNTIME: compression input exceeds limit".into());
                }
                text.as_bytes().to_vec()
            } else {
                decode_bytes_field(req, "data", MAX_CRYPTO_INPUT_BYTES, false)?
            };
            let compressed = run_compress(kind, &data, level)?;
            Ok(json!({
                "b64": B64_STD.encode(&compressed),
                "b64url": B64_URL.encode(&compressed),
                "hex": encode_hex(&compressed),
            }))
        }
        "gzipDecompress" | "zlibInflate" | "inflateRaw" => {
            let kind = match op {
                "gzipDecompress" => CompressKind::Gzip,
                "zlibInflate" => CompressKind::Zlib,
                _ => CompressKind::DeflateRaw,
            };
            let limit = parse_decompress_limit(req)?;
            let data = if let Some(b64) = read_opt_str_field(req, "b64")? {
                decode_b64_flexible(b64, MAX_CRYPTO_INPUT_BYTES)?
            } else {
                decode_bytes_field(req, "data", MAX_CRYPTO_INPUT_BYTES, true)?
            };
            let plain = run_decompress(kind, &data, limit)?;
            Ok(json!({
                "b64": B64_STD.encode(&plain),
                "text": String::from_utf8_lossy(&plain),
            }))
        }
        other => Err(format!("SRC_RUNTIME: unsupported crypto op: {other}")),
    }
}
