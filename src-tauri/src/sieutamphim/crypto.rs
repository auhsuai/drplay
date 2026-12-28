//! Abyss v5 token + media crypto helpers (AES-256-CTR, MD5 key derivation).
//!
//! Verified against the Python PoC (2026-12-28):
//! - token key = ASCII hex of MD5( digit bytes of `size`, 0..=9 NOT ASCII );
//! - counter = first 16 ASCII bytes of the key, AES-256-CTR (Ctr128BE);
//! - token = base64( strip_pad( base64( ciphertext ) ) ) with all `=` removed;
//! - media key = ASCII hex of MD5( "<user_id>:<slug>:<md5_id>" ), same CTR.

// Token helpers are consumed by the S2 relay slice (and tests) rather than
// the S1 resolver itself.
#![allow(dead_code)]

use aes::Aes256;
use base64::engine::general_purpose::{STANDARD, STANDARD_NO_PAD};
use base64::Engine as _;
use ctr::cipher::{KeyIvInit, StreamCipher};
use ctr::Ctr128BE;
use md5::{Digest, Md5};

pub(crate) const CHUNK_SIZE: u64 = 16 * 1024 * 1024;
const HEX_LOWER: &[u8; 16] = b"0123456789abcdef";

pub(crate) fn md5_hex_ascii(data: &[u8]) -> [u8; 32] {
    let digest = Md5::digest(data);
    let mut out = [0u8; 32];
    for (index, byte) in digest.iter().enumerate() {
        out[index * 2] = HEX_LOWER[(byte >> 4) as usize];
        out[index * 2 + 1] = HEX_LOWER[(byte & 0x0f) as usize];
    }
    out
}

/// JS `Uint8Array.from(String(number), ch => Number(ch))`: one byte per digit
/// value 0..=9, not the ASCII codes.
pub(crate) fn digit_bytes(size: u64) -> Vec<u8> {
    size.to_string().bytes().map(|byte| byte - b'0').collect()
}

pub(crate) fn aes_ctr_xor(key: &[u8; 32], data: &mut [u8]) {
    let key_array = *key;
    let iv_array: [u8; 16] = match key[..16].try_into() {
        Ok(iv) => iv,
        Err(_) => return,
    };
    let mut cipher = Ctr128BE::<Aes256>::new(&key_array.into(), &iv_array.into());
    cipher.apply_keystream(data);
}

fn token_for_plaintext(plain: &str, size: u64) -> String {
    let key = md5_hex_ascii(&digit_bytes(size));
    let mut buffer = plain.as_bytes().to_vec();
    aes_ctr_xor(&key, &mut buffer);
    let inner = STANDARD.encode(&buffer);
    let inner = inner.trim_end_matches('=');
    let outer = STANDARD.encode(inner.as_bytes());
    outer.trim_end_matches('=').to_string()
}

pub(crate) fn chunk_token(
    md5_id: u64,
    res_id: u64,
    size: u64,
    chunk_size: u64,
    idx: u64,
) -> String {
    let plain = format!("/mp4/{md5_id}/{res_id}/{size}/{chunk_size}/{idx}");
    token_for_plaintext(&plain, size)
}

pub(crate) fn full_file_token(md5_id: u64, res_id: u64, size: u64, abyss_slug: &str) -> String {
    let plain = format!("/mp4/{md5_id}/{res_id}/{size}?v={abyss_slug}");
    token_for_plaintext(&plain, size)
}

pub(crate) fn decrypt_media(key_material: &str, cipher: &[u8]) -> Vec<u8> {
    let key = md5_hex_ascii(key_material.as_bytes());
    let mut buffer = cipher.to_vec();
    aes_ctr_xor(&key, &mut buffer);
    buffer
}

pub(crate) fn b64_decode_loose(raw: &str) -> Option<Vec<u8>> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Ok(bytes) = STANDARD.decode(trimmed) {
        return Some(bytes);
    }
    let without_padding = trimmed.trim_end_matches('=');
    STANDARD_NO_PAD.decode(without_padding).ok()
}

pub(crate) fn sora_chunk_url(host: &str, size: u64, token: &str) -> String {
    format!("https://{host}/sora/{size}/{token}")
}
