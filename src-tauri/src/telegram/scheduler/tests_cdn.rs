use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{SystemTime, UNIX_EPOCH};

use aes::Aes256;
use ctr::cipher::{KeyIvInit, StreamCipher};
use ctr::Ctr128BE;
use sha2::{Digest, Sha256};

use super::cache::SparseChunkCache;
use super::cdn::{
    decrypt_cdn_chunk, CdnDownloader, CdnError, CdnFileHash, CdnFileResult, CdnRedirect,
    CdnTransport, CdnTransportError, CDN_IV_BYTES, CDN_KEY_BYTES, CDN_REQUEST_LIMIT_BYTES,
};
use super::plan::is_valid_file_request;
use super::transport::BoxFut;

const KIB: u64 = 1024;
const CHUNK: u64 = 128 * KIB;

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

fn temp_dir(name: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let mut dir = std::env::temp_dir();
    dir.push(format!(
        "drplay-tg-cdn-{name}-{}-{}-{}",
        std::process::id(),
        nanos,
        TEMP_COUNTER.fetch_add(1, Ordering::SeqCst)
    ));
    fs::create_dir_all(&dir).unwrap();
    dir
}

fn pattern_bytes(len: usize, seed: u8) -> Vec<u8> {
    (0..len)
        .map(|i| ((i as u64 * 31 + seed as u64 * 7) % 251) as u8)
        .collect()
}

fn decode_hex(input: &str) -> Vec<u8> {
    let clean: Vec<u8> = input.bytes().filter(|b| !b.is_ascii_whitespace()).collect();
    assert_eq!(clean.len() % 2, 0);
    clean
        .chunks(2)
        .map(|pair| {
            let hi = (pair[0] as char).to_digit(16).expect("hex") as u8;
            let lo = (pair[1] as char).to_digit(16).expect("hex") as u8;
            (hi << 4) | lo
        })
        .collect()
}

fn encrypt_ctr(
    key: &[u8; CDN_KEY_BYTES],
    iv: &[u8; CDN_IV_BYTES],
    offset: u64,
    data: &[u8],
) -> Vec<u8> {
    let mut counter = *iv;
    counter[12..16].copy_from_slice(&((offset / 16) as u32).to_be_bytes());
    let mut out = data.to_vec();
    let mut cipher = Ctr128BE::<Aes256>::new(key.into(), &counter.into());
    cipher.apply_keystream(&mut out);
    out
}

fn sha256(data: &[u8]) -> Vec<u8> {
    Sha256::digest(data).to_vec()
}

fn make_hashes(plaintext: &[u8]) -> Vec<CdnFileHash> {
    let mut hashes = Vec::new();
    let mut offset = 0u64;
    while offset < plaintext.len() as u64 {
        let start = offset as usize;
        let end = ((offset + CHUNK) as usize).min(plaintext.len());
        hashes.push(CdnFileHash {
            offset,
            limit: CHUNK as u32,
            hash: sha256(&plaintext[start..end]),
        });
        offset += CHUNK;
    }
    hashes
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct RecordedCall {
    kind: &'static str,
    dc_id: i32,
    offset: u64,
    limit: u32,
    token_len: usize,
}

struct FakeCdnState {
    file_token: Vec<u8>,
    key: [u8; CDN_KEY_BYTES],
    iv: [u8; CDN_IV_BYTES],
    plaintext: Vec<u8>,
    hashes: Vec<CdnFileHash>,
    reupload_hashes: Vec<CdnFileHash>,
    reupload_needed_responses: u32,
    tamper_ciphertext: bool,
    fail_get: Option<CdnTransportError>,
    calls: Vec<RecordedCall>,
    request_tokens: Vec<Vec<u8>>,
}

#[derive(Clone)]
struct FakeCdnClient {
    state: Arc<Mutex<FakeCdnState>>,
}

impl FakeCdnClient {
    fn new(
        file_token: Vec<u8>,
        key: [u8; CDN_KEY_BYTES],
        iv: [u8; CDN_IV_BYTES],
        plaintext: Vec<u8>,
    ) -> Self {
        Self {
            state: Arc::new(Mutex::new(FakeCdnState {
                file_token,
                key,
                iv,
                plaintext,
                hashes: Vec::new(),
                reupload_hashes: Vec::new(),
                reupload_needed_responses: 0,
                tamper_ciphertext: false,
                fail_get: None,
                calls: Vec::new(),
                request_tokens: Vec::new(),
            })),
        }
    }

    fn lock(&self) -> MutexGuard<'_, FakeCdnState> {
        self.state.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn set_hashes(&self, hashes: Vec<CdnFileHash>) {
        self.lock().hashes = hashes;
    }

    fn set_reupload_hashes(&self, hashes: Vec<CdnFileHash>) {
        self.lock().reupload_hashes = hashes;
    }

    fn set_reupload_needed(&self, count: u32) {
        self.lock().reupload_needed_responses = count;
    }

    fn set_tamper(&self, tamper: bool) {
        self.lock().tamper_ciphertext = tamper;
    }

    fn set_fail_get(&self, err: Option<CdnTransportError>) {
        self.lock().fail_get = err;
    }

    fn calls(&self) -> Vec<RecordedCall> {
        self.lock().calls.clone()
    }

    fn request_tokens(&self) -> Vec<Vec<u8>> {
        self.lock().request_tokens.clone()
    }

    fn count_kind(&self, kind: &str) -> usize {
        self.lock()
            .calls
            .iter()
            .filter(|call| call.kind == kind)
            .count()
    }
}

impl CdnTransport for FakeCdnClient {
    fn get_cdn_file<'a>(
        &'a self,
        dc_id: i32,
        file_token: &'a [u8],
        offset: u64,
        limit: u32,
    ) -> BoxFut<'a, Result<CdnFileResult, CdnTransportError>> {
        let state = Arc::clone(&self.state);
        Box::pin(async move {
            let mut st = state.lock().unwrap_or_else(|p| p.into_inner());
            st.calls.push(RecordedCall {
                kind: "get_cdn_file",
                dc_id,
                offset,
                limit,
                token_len: file_token.len(),
            });
            if st.file_token.as_slice() != file_token {
                return Err(CdnTransportError::FileTokenInvalid);
            }
            if let Some(err) = st.fail_get.clone() {
                return Err(err);
            }
            if st.reupload_needed_responses > 0 {
                st.reupload_needed_responses -= 1;
                return Ok(CdnFileResult::ReuploadNeeded {
                    request_token: format!("req-token-{}", st.calls.len()).into_bytes(),
                });
            }
            let start = offset as usize;
            if start >= st.plaintext.len() {
                return Ok(CdnFileResult::Data(Vec::new()));
            }
            let end = (start + limit as usize).min(st.plaintext.len());
            let part = &st.plaintext[start..end];
            let mut encrypted = encrypt_ctr(&st.key, &st.iv, offset, part);
            if st.tamper_ciphertext && !encrypted.is_empty() {
                encrypted[0] ^= 0x01;
            }
            Ok(CdnFileResult::Data(encrypted))
        })
    }

    fn get_cdn_file_hashes<'a>(
        &'a self,
        file_token: &'a [u8],
        offset: u64,
    ) -> BoxFut<'a, Result<Vec<CdnFileHash>, CdnTransportError>> {
        let state = Arc::clone(&self.state);
        Box::pin(async move {
            let mut st = state.lock().unwrap_or_else(|p| p.into_inner());
            st.calls.push(RecordedCall {
                kind: "get_cdn_file_hashes",
                dc_id: 0,
                offset,
                limit: 0,
                token_len: file_token.len(),
            });
            if st.file_token.as_slice() != file_token {
                return Err(CdnTransportError::FileTokenInvalid);
            }
            Ok(st.hashes.clone())
        })
    }

    fn reupload_cdn_file<'a>(
        &'a self,
        file_token: &'a [u8],
        request_token: &'a [u8],
    ) -> BoxFut<'a, Result<Vec<CdnFileHash>, CdnTransportError>> {
        let state = Arc::clone(&self.state);
        let request_token = request_token.to_vec();
        Box::pin(async move {
            let mut st = state.lock().unwrap_or_else(|p| p.into_inner());
            st.calls.push(RecordedCall {
                kind: "reupload_cdn_file",
                dc_id: 0,
                offset: 0,
                limit: 0,
                token_len: file_token.len(),
            });
            if st.file_token.as_slice() != file_token {
                return Err(CdnTransportError::FileTokenInvalid);
            }
            st.request_tokens.push(request_token);
            Ok(st.reupload_hashes.clone())
        })
    }
}

#[test]
fn cdn_decrypt_matches_nist_aes256_ctr_vector() {
    let key_bytes = decode_hex(
        "603deb1015ca71be2b73aef0857d7781\
         1f352c073b6108d72d9810a30914dff4",
    );
    let mut key = [0u8; CDN_KEY_BYTES];
    key.copy_from_slice(&key_bytes);

    // Telegram replaces the last 4 IV bytes with offset/16 big-endian.
    // Pick base IV so offset 0xfcfdfeff*16 yields the NIST counter block.
    let mut iv = [0u8; CDN_IV_BYTES];
    iv[..12].copy_from_slice(&decode_hex("f0f1f2f3f4f5f6f7f8f9fafb"));
    let offset = 0xfcfdfeffu64 * 16;

    let ciphertext = decode_hex(
        "601ec313775789a5b7a7f504bbf3d228\
         f443e3ca4d62b59aca84e990cacaf5c5\
         2b0930daa23de94ce87017ba2d84988d\
         dfc9c58db67aada613c2dd08457941a6",
    );
    let expected = decode_hex(
        "6bc1bee22e409f96e93d7e117393172a\
         ae2d8a571e03ac9c9eb76fac45af8e51\
         30c81c46a35ce411e5fbc1191a0a52ef\
         f69f2445df4f9b17ad2b417be66c3710",
    );

    let decrypted = decrypt_cdn_chunk(&key, &iv, offset, &ciphertext).unwrap();
    assert_eq!(decrypted, expected);

    assert_eq!(
        decrypt_cdn_chunk(&key, &iv, 1, &ciphertext),
        Err(CdnError::UnalignedOffset(1))
    );

    // Random-access round-trip at a real chunk offset.
    let data = pattern_bytes(4096, 3);
    let encrypted = encrypt_ctr(&key, &iv, CHUNK, &data);
    assert_ne!(encrypted, data);
    assert_eq!(
        decrypt_cdn_chunk(&key, &iv, CHUNK, &encrypted).unwrap(),
        data
    );
}

#[test]
fn cdn_redirect_validates_key_iv_and_redacts_secrets_in_debug() {
    let key = [0xab; CDN_KEY_BYTES];
    let iv = [0xcd; CDN_IV_BYTES];
    let token = b"super-secret-token".to_vec();

    assert_eq!(
        CdnRedirect::new(203, token.clone(), &[0u8; 31], &iv, Vec::new()).unwrap_err(),
        CdnError::InvalidKeyLength(31)
    );
    assert_eq!(
        CdnRedirect::new(203, token.clone(), &key, &[0u8; 15], Vec::new()).unwrap_err(),
        CdnError::InvalidIvLength(15)
    );

    let redirect = CdnRedirect::new(203, token.clone(), &key, &iv, Vec::new()).unwrap();
    let debug = format!("{redirect:?}");
    assert!(debug.contains("203"));
    assert!(!debug.contains("super-secret-token"));
    assert!(!debug.contains("secret"));
    assert!(!debug.contains(&format!("{:?}", key)));
    assert!(!debug.contains(&format!("{:?}", iv)));
    assert!(!debug.contains(&format!("{:?}", token)));
}

#[tokio::test]
async fn cdn_download_verifies_decrypts_caches_and_reuses_chunk() {
    let dir = temp_dir("download");
    let cache = SparseChunkCache::new(&dir);
    let file_size = 2 * CHUNK + 1000;
    let plaintext = pattern_bytes(file_size as usize, 1);
    let key = [0x11; CDN_KEY_BYTES];
    let iv = [0x22; CDN_IV_BYTES];
    let hashes = make_hashes(&plaintext);

    let fake = FakeCdnClient::new(b"tok-abc".to_vec(), key, iv, plaintext.clone());
    fake.set_hashes(hashes.clone());
    let redirect = CdnRedirect::new(203, b"tok-abc".to_vec(), &key, &iv, hashes).unwrap();
    let downloader = CdnDownloader::new(fake.clone());
    let file = cache.open_file("track-cdn", file_size).unwrap();

    let got0 = downloader
        .download_chunk(&redirect, &file, 0)
        .await
        .unwrap();
    assert_eq!(got0.as_slice(), &plaintext[..CHUNK as usize]);
    assert_eq!(
        file.read_chunk(0).unwrap(),
        Some(plaintext[..CHUNK as usize].to_vec())
    );
    assert!(file.is_chunk_cached(0));

    let calls = fake.calls();
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0].kind, "get_cdn_file");
    assert_eq!(calls[0].dc_id, 203);
    assert_eq!(calls[0].offset, 0);
    assert_eq!(calls[0].limit, CDN_REQUEST_LIMIT_BYTES);
    assert_eq!(calls[0].limit, CHUNK as u32);
    assert!(is_valid_file_request(calls[0].offset, calls[0].limit));
    assert_eq!(calls[0].token_len, b"tok-abc".len());

    let got0_again = downloader
        .download_chunk(&redirect, &file, 0)
        .await
        .unwrap();
    assert_eq!(got0_again, got0);
    assert_eq!(fake.calls().len(), 1, "cached chunk must not be refetched");

    // Last short chunk: request stays 128 KiB aligned, hash limit is nominal
    // 128 KiB while SHA-256 covers the actual remaining tail bytes.
    let tail = downloader
        .download_chunk(&redirect, &file, 2)
        .await
        .unwrap();
    assert_eq!(tail.as_slice(), &plaintext[2 * CHUNK as usize..]);
    let calls = fake.calls();
    assert_eq!(calls.len(), 2);
    assert_eq!(calls[1].offset, 2 * CHUNK);
    assert_eq!(calls[1].limit, CHUNK as u32);
    assert!(is_valid_file_request(calls[1].offset, calls[1].limit));
    assert_eq!(file.read_chunk(2).unwrap().unwrap(), tail);
    assert_eq!(file.bitmap(), vec![true, false, true]);

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn cdn_fetches_missing_hash_and_rejects_tampered_data_without_caching() {
    let dir = temp_dir("tamper");
    let cache = SparseChunkCache::new(&dir);
    let file_size = CHUNK;
    let plaintext = pattern_bytes(file_size as usize, 2);
    let key = [0x33; CDN_KEY_BYTES];
    let iv = [0x44; CDN_IV_BYTES];
    let hashes = make_hashes(&plaintext);

    let fake = FakeCdnClient::new(b"tok-tamper".to_vec(), key, iv, plaintext.clone());
    fake.set_hashes(hashes);
    fake.set_tamper(true);
    let redirect = CdnRedirect::new(203, b"tok-tamper".to_vec(), &key, &iv, Vec::new()).unwrap();
    let downloader = CdnDownloader::new(fake.clone());
    let file = cache.open_file("tampered", file_size).unwrap();

    let err = downloader
        .download_chunk(&redirect, &file, 0)
        .await
        .unwrap_err();
    assert_eq!(err, CdnError::HashMismatch { offset: 0 });
    assert_eq!(file.read_chunk(0).unwrap(), None);
    assert!(!file.is_chunk_cached(0));
    assert_eq!(file.bitmap(), vec![false]);

    let calls = fake.calls();
    assert_eq!(
        calls.iter().map(|call| call.kind).collect::<Vec<_>>(),
        vec!["get_cdn_file", "get_cdn_file_hashes"]
    );
    assert_eq!(calls[1].offset, 0);

    fake.set_tamper(false);
    let ok = downloader
        .download_chunk(&redirect, &file, 0)
        .await
        .unwrap();
    assert_eq!(ok, plaintext);
    assert!(file.is_chunk_cached(0));
    assert_eq!(file.read_chunk(0).unwrap(), Some(plaintext));

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn cdn_invalid_hash_length_and_missing_hash_are_rejected_without_caching() {
    let dir = temp_dir("hash-errors");
    let cache = SparseChunkCache::new(&dir);
    let file_size = CHUNK;
    let plaintext = pattern_bytes(file_size as usize, 5);
    let key = [0x55; CDN_KEY_BYTES];
    let iv = [0x66; CDN_IV_BYTES];

    let fake = FakeCdnClient::new(b"tok-hash".to_vec(), key, iv, plaintext.clone());
    let downloader = CdnDownloader::new(fake.clone());

    let bad_redirect = CdnRedirect::new(
        203,
        b"tok-hash".to_vec(),
        &key,
        &iv,
        vec![CdnFileHash {
            offset: 0,
            limit: CHUNK as u32,
            hash: vec![0u8; 31],
        }],
    )
    .unwrap();
    let file_a = cache.open_file("bad-hash", file_size).unwrap();
    assert_eq!(
        downloader
            .download_chunk(&bad_redirect, &file_a, 0)
            .await
            .unwrap_err(),
        CdnError::InvalidHashLength {
            offset: 0,
            length: 31
        }
    );
    assert!(!file_a.is_chunk_cached(0));
    assert_eq!(fake.count_kind("get_cdn_file_hashes"), 0);

    let empty_redirect =
        CdnRedirect::new(203, b"tok-hash".to_vec(), &key, &iv, Vec::new()).unwrap();
    let file_b = cache.open_file("missing-hash", file_size).unwrap();
    assert_eq!(
        downloader
            .download_chunk(&empty_redirect, &file_b, 0)
            .await
            .unwrap_err(),
        CdnError::HashNotFound { offset: 0 }
    );
    assert!(!file_b.is_chunk_cached(0));
    assert_eq!(fake.count_kind("get_cdn_file_hashes"), 1);

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn cdn_reupload_needed_retries_once_and_is_bounded() {
    let dir = temp_dir("reupload");
    let cache = SparseChunkCache::new(&dir);
    let file_size = CHUNK;
    let plaintext = pattern_bytes(file_size as usize, 7);
    let key = [0x77; CDN_KEY_BYTES];
    let iv = [0x88; CDN_IV_BYTES];

    // One reupload then success; hashes come from reuploadCdnFile response.
    let fake = FakeCdnClient::new(b"tok-reup".to_vec(), key, iv, plaintext.clone());
    fake.set_reupload_hashes(make_hashes(&plaintext));
    fake.set_reupload_needed(1);
    let redirect = CdnRedirect::new(203, b"tok-reup".to_vec(), &key, &iv, Vec::new()).unwrap();
    let downloader = CdnDownloader::new(fake.clone());
    let file = cache.open_file("reupload-ok", file_size).unwrap();

    let ok = downloader
        .download_chunk(&redirect, &file, 0)
        .await
        .unwrap();
    assert_eq!(ok, plaintext);
    assert!(file.is_chunk_cached(0));
    assert_eq!(fake.count_kind("reupload_cdn_file"), 1);
    assert_eq!(fake.count_kind("get_cdn_file"), 2);
    assert_eq!(fake.count_kind("get_cdn_file_hashes"), 0);
    assert_eq!(fake.request_tokens(), vec![b"req-token-1".to_vec()]);
    assert_eq!(
        fake.calls()
            .iter()
            .map(|call| call.kind)
            .collect::<Vec<_>>(),
        vec!["get_cdn_file", "reupload_cdn_file", "get_cdn_file"]
    );

    // Reupload still requested after the single retry -> bounded error.
    let fake_limit = FakeCdnClient::new(b"tok-reup2".to_vec(), key, iv, plaintext.clone());
    fake_limit.set_reupload_needed(5);
    let redirect_limit =
        CdnRedirect::new(203, b"tok-reup2".to_vec(), &key, &iv, Vec::new()).unwrap();
    let downloader_limit = CdnDownloader::new(fake_limit.clone());
    let file_limit = cache.open_file("reupload-limit", file_size).unwrap();
    assert_eq!(
        downloader_limit
            .download_chunk(&redirect_limit, &file_limit, 0)
            .await
            .unwrap_err(),
        CdnError::ReuploadLimitExceeded { offset: 0 }
    );
    assert_eq!(fake_limit.count_kind("reupload_cdn_file"), 1);
    assert_eq!(fake_limit.count_kind("get_cdn_file"), 2);
    assert!(!file_limit.is_chunk_cached(0));

    // FILE_TOKEN_INVALID is surfaced without retry or reupload.
    let fake_invalid = FakeCdnClient::new(b"tok-invalid".to_vec(), key, iv, plaintext.clone());
    fake_invalid.set_fail_get(Some(CdnTransportError::FileTokenInvalid));
    let redirect_invalid =
        CdnRedirect::new(203, b"tok-invalid".to_vec(), &key, &iv, Vec::new()).unwrap();
    let downloader_invalid = CdnDownloader::new(fake_invalid.clone());
    let file_invalid = cache.open_file("token-invalid", file_size).unwrap();
    assert_eq!(
        downloader_invalid
            .download_chunk(&redirect_invalid, &file_invalid, 0)
            .await
            .unwrap_err(),
        CdnError::Transport(CdnTransportError::FileTokenInvalid)
    );
    assert_eq!(fake_invalid.count_kind("reupload_cdn_file"), 0);
    assert_eq!(fake_invalid.count_kind("get_cdn_file"), 1);
    assert!(!file_invalid.is_chunk_cached(0));

    let _ = fs::remove_dir_all(&dir);
}
