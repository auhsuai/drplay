//! Secure Player handshake crypto (pure ring, no browser).
//!
//! Protocol (verified against streamfree.vip, see docs hhpanda.md):
//! 1. client generates a temporary ECDH P-256 keypair;
//! 2. `shared = ECDH(client_priv, server_pub)`;
//! 3. `HKDF-SHA256(shared, salt = client_pub_raw(65) || server_pub_raw(65))`
//!    with info `sp-playback report` / `sp-playback answer`;
//! 4. report plaintext `[1,1,1,[0,0,0],1,1]` is sealed with AES-256-GCM using
//!    `iv(12) || ct+tag` and **AAD = video_id bytes**;
//! 5. server response is opened with the answer key (same AAD), then gunzipped
//!    when the plaintext starts with `1f 8b`.

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use ring::aead;
use ring::agreement;
use ring::hkdf;
use ring::rand::{SecureRandom, SystemRandom};

use super::error::{ErrorCode, HhpandaError};

/// Capabilities report accepted by the live site (`mse=1`, `native=1`, gzip=1,
/// parts=1). AAD is the video id, NOT this report string.
pub(crate) const PLAYBACK_REPORT: &[u8] = br#"[1,1,1,[0,0,0],1,1]"#;

pub(crate) const P256_UNCOMPRESSED_LEN: usize = 65;
pub(crate) const P256_UNCOMPRESSED_PREFIX: u8 = 0x04;

const INFO_REPORT: &[u8] = b"sp-playback report";
const INFO_ANSWER: &[u8] = b"sp-playback answer";
const KEY_LEN: usize = 32;
const NONCE_LEN: usize = 12;
const GZIP_MAGIC: [u8; 2] = [0x1f, 0x8b];
const MAX_DECOMPRESSED_BYTES: u64 = 8 * 1024 * 1024;

fn crypto_error(stage: &'static str, detail: impl Into<String>) -> HhpandaError {
    HhpandaError::new(ErrorCode::Internal, stage, detail)
}

fn decrypt_error(stage: &'static str, detail: impl Into<String>) -> HhpandaError {
    HhpandaError::new(ErrorCode::DecryptFailed, stage, detail)
}

pub(crate) struct ClientKey {
    private: agreement::EphemeralPrivateKey,
    public_raw: Vec<u8>,
}

impl ClientKey {
    pub(crate) fn generate() -> Result<Self, HhpandaError> {
        let rng = SystemRandom::new();
        let private = agreement::EphemeralPrivateKey::generate(&agreement::ECDH_P256, &rng)
            .map_err(|_| crypto_error("keygen", "failed to generate ephemeral P-256 key"))?;
        let public = private
            .compute_public_key()
            .map_err(|_| crypto_error("keygen", "failed to compute P-256 public key"))?;
        let public_raw = public.as_ref().to_vec();
        if public_raw.len() != P256_UNCOMPRESSED_LEN
            || public_raw.first() != Some(&P256_UNCOMPRESSED_PREFIX)
        {
            return Err(crypto_error(
                "keygen",
                "unexpected P-256 public key encoding",
            ));
        }
        Ok(Self {
            private,
            public_raw,
        })
    }

    pub(crate) fn public_raw(&self) -> &[u8] {
        &self.public_raw
    }

    pub(crate) fn derive_shared(
        self,
        server_public_raw: &[u8],
    ) -> Result<[u8; KEY_LEN], HhpandaError> {
        if server_public_raw.len() != P256_UNCOMPRESSED_LEN
            || server_public_raw.first() != Some(&P256_UNCOMPRESSED_PREFIX)
        {
            return Err(crypto_error(
                "ecdh",
                "server public key is not an uncompressed P-256 point",
            ));
        }
        let peer = agreement::UnparsedPublicKey::new(&agreement::ECDH_P256, server_public_raw);
        let outcome = agreement::agree_ephemeral(self.private, &peer, |shared| {
            <[u8; KEY_LEN]>::try_from(shared)
                .map_err(|_| crypto_error("ecdh", "unexpected shared secret length"))
        });
        match outcome {
            Ok(inner) => inner,
            Err(_) => Err(crypto_error("ecdh", "ECDH key agreement failed")),
        }
    }
}

pub(crate) struct SessionKeys {
    pub report: [u8; KEY_LEN],
    pub answer: [u8; KEY_LEN],
}

struct FixedKeyLen(usize);

impl hkdf::KeyType for FixedKeyLen {
    fn len(&self) -> usize {
        self.0
    }
}

pub(crate) fn derive_session_keys(
    shared: &[u8; KEY_LEN],
    client_pub_raw: &[u8],
    server_pub_raw: &[u8],
) -> Result<SessionKeys, HhpandaError> {
    let mut salt = Vec::with_capacity(client_pub_raw.len() + server_pub_raw.len());
    salt.extend_from_slice(client_pub_raw);
    salt.extend_from_slice(server_pub_raw);
    let prk = hkdf::Salt::new(hkdf::HKDF_SHA256, &salt).extract(shared);
    let report = expand_key(&prk, INFO_REPORT)?;
    let answer = expand_key(&prk, INFO_ANSWER)?;
    Ok(SessionKeys { report, answer })
}

fn expand_key(prk: &hkdf::Prk, info: &[u8]) -> Result<[u8; KEY_LEN], HhpandaError> {
    let infos = [info];
    let okm = prk
        .expand(&infos, FixedKeyLen(KEY_LEN))
        .map_err(|_| crypto_error("hkdf", "HKDF expand failed"))?;
    let mut out = [0u8; KEY_LEN];
    okm.fill(&mut out)
        .map_err(|_| crypto_error("hkdf", "HKDF fill failed"))?;
    Ok(out)
}

fn aead_key(key: &[u8; KEY_LEN]) -> Result<aead::LessSafeKey, HhpandaError> {
    let unbound = aead::UnboundKey::new(&aead::AES_256_GCM, key)
        .map_err(|_| crypto_error("aead", "invalid AES-256-GCM key"))?;
    Ok(aead::LessSafeKey::new(unbound))
}

pub(crate) fn seal_with_key(
    key: &[u8; KEY_LEN],
    iv: &[u8; NONCE_LEN],
    plaintext: &[u8],
    aad: &[u8],
) -> Result<Vec<u8>, HhpandaError> {
    let sealing_key = aead_key(key)?;
    let nonce = aead::Nonce::assume_unique_for_key(*iv);
    let mut in_out = plaintext.to_vec();
    sealing_key
        .seal_in_place_append_tag(nonce, aead::Aad::from(aad), &mut in_out)
        .map_err(|_| crypto_error("aead_seal", "AES-256-GCM seal failed"))?;
    let mut sealed = Vec::with_capacity(NONCE_LEN + in_out.len());
    sealed.extend_from_slice(iv);
    sealed.extend_from_slice(&in_out);
    Ok(sealed)
}

pub(crate) fn seal_report(
    keys: &SessionKeys,
    iv: &[u8; NONCE_LEN],
    report: &[u8],
    aad: &[u8],
) -> Result<Vec<u8>, HhpandaError> {
    seal_with_key(&keys.report, iv, report, aad)
}

/// Opens `iv(12) || ciphertext+tag` with AES-256-GCM. No decompression.
pub(crate) fn open_with_key(
    key: &[u8; KEY_LEN],
    sealed: &[u8],
    aad: &[u8],
) -> Result<Vec<u8>, HhpandaError> {
    if sealed.len() < NONCE_LEN + aead::MAX_TAG_LEN {
        return Err(decrypt_error("aead_open", "sealed payload is too short"));
    }
    let (iv, ciphertext) = sealed.split_at(NONCE_LEN);
    let iv: [u8; NONCE_LEN] = iv
        .try_into()
        .map_err(|_| decrypt_error("aead_open", "invalid nonce length"))?;
    let opening_key = aead_key(key).map_err(|error| decrypt_error("aead_open", error.detail))?;
    let mut in_out = ciphertext.to_vec();
    let plaintext = opening_key
        .open_in_place(
            aead::Nonce::assume_unique_for_key(iv),
            aead::Aad::from(aad),
            &mut in_out,
        )
        .map_err(|_| decrypt_error("aead_open", "AES-256-GCM authentication failed"))?;
    Ok(plaintext.to_vec())
}

/// Decrypts a playback response with the answer key, then gunzips it when the
/// plaintext starts with the gzip magic bytes.
pub(crate) fn open_playback(
    keys: &SessionKeys,
    sealed: &[u8],
    aad: &[u8],
) -> Result<Vec<u8>, HhpandaError> {
    let plaintext = open_with_key(&keys.answer, sealed, aad)?;
    if plaintext.len() >= 2 && plaintext[..2] == GZIP_MAGIC {
        gunzip(&plaintext)
    } else {
        Ok(plaintext)
    }
}

fn gunzip(data: &[u8]) -> Result<Vec<u8>, HhpandaError> {
    use flate2::read::GzDecoder;
    use std::io::Read;

    let decoder = GzDecoder::new(data);
    let mut limited = decoder.take(MAX_DECOMPRESSED_BYTES + 1);
    let mut out = Vec::new();
    limited
        .read_to_end(&mut out)
        .map_err(|error| decrypt_error("gunzip", format!("gzip decompression failed: {error}")))?;
    if out.len() as u64 > MAX_DECOMPRESSED_BYTES {
        return Err(decrypt_error("gunzip", "gzip payload exceeds size limit"));
    }
    Ok(out)
}

pub(crate) fn random_iv() -> Result<[u8; NONCE_LEN], HhpandaError> {
    let rng = SystemRandom::new();
    let mut iv = [0u8; NONCE_LEN];
    rng.fill(&mut iv)
        .map_err(|_| crypto_error("random", "failed to generate random IV"))?;
    Ok(iv)
}

pub(crate) fn b64url_encode(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

pub(crate) fn b64url_decode(text: &str) -> Result<Vec<u8>, HhpandaError> {
    URL_SAFE_NO_PAD.decode(text.trim()).map_err(|_| {
        HhpandaError::new(
            ErrorCode::ParseFailed,
            "base64url",
            "invalid base64url value",
        )
    })
}
