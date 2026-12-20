use std::fmt;

use aes::Aes256;
use ctr::cipher::{KeyIvInit, StreamCipher};
use ctr::Ctr128BE;
use sha2::{Digest, Sha256};

use super::cache::{CachedFile, SparseCacheError, SPARSE_CHUNK_SIZE_BYTES};
use super::transport::BoxFut;

pub const CDN_KEY_BYTES: usize = 32;
pub const CDN_IV_BYTES: usize = 16;
pub const CDN_HASH_BYTES: usize = 32;
/// Canonical CDN request size: 128 KiB is 4 KiB-aligned and divides 1 MiB.
pub const CDN_REQUEST_LIMIT_BYTES: u32 = SPARSE_CHUNK_SIZE_BYTES as u32;
/// `upload.cdnFileReuploadNeeded` is retried at most once after reupload.
pub const CDN_MAX_REUPLOAD_RETRIES: u32 = 1;
const CDN_AES_BLOCK_BYTES: u64 = 16;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CdnFileHash {
    pub offset: u64,
    pub limit: u32,
    pub hash: Vec<u8>,
}

#[derive(Clone, PartialEq, Eq)]
pub struct CdnRedirect {
    pub dc_id: i32,
    pub file_token: Vec<u8>,
    pub encryption_key: [u8; CDN_KEY_BYTES],
    pub encryption_iv: [u8; CDN_IV_BYTES],
    pub file_hashes: Vec<CdnFileHash>,
}

impl fmt::Debug for CdnRedirect {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CdnRedirect")
            .field("dc_id", &self.dc_id)
            .field("file_token_len", &self.file_token.len())
            .field("encryption_key_len", &self.encryption_key.len())
            .field("encryption_iv_len", &self.encryption_iv.len())
            .field("file_hashes", &self.file_hashes.len())
            .finish()
    }
}

impl CdnRedirect {
    pub fn new(
        dc_id: i32,
        file_token: Vec<u8>,
        encryption_key: &[u8],
        encryption_iv: &[u8],
        file_hashes: Vec<CdnFileHash>,
    ) -> Result<Self, CdnError> {
        let encryption_key: [u8; CDN_KEY_BYTES] = encryption_key
            .try_into()
            .map_err(|_| CdnError::InvalidKeyLength(encryption_key.len()))?;
        let encryption_iv: [u8; CDN_IV_BYTES] = encryption_iv
            .try_into()
            .map_err(|_| CdnError::InvalidIvLength(encryption_iv.len()))?;
        Ok(Self {
            dc_id,
            file_token,
            encryption_key,
            encryption_iv,
            file_hashes,
        })
    }
}

#[derive(Clone, PartialEq, Eq)]
pub enum CdnFileResult {
    Data(Vec<u8>),
    ReuploadNeeded { request_token: Vec<u8> },
}

impl fmt::Debug for CdnFileResult {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Data(bytes) => f.debug_tuple("Data").field(&bytes.len()).finish(),
            Self::ReuploadNeeded { request_token } => f
                .debug_struct("ReuploadNeeded")
                .field("request_token_len", &request_token.len())
                .finish(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CdnTransportError {
    FileTokenInvalid,
    RequestTokenInvalid,
    Retryable,
    Fatal,
    Protocol(String),
}

impl fmt::Display for CdnTransportError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::FileTokenInvalid => write!(f, "FILE_TOKEN_INVALID"),
            Self::RequestTokenInvalid => write!(f, "REQUEST_TOKEN_INVALID"),
            Self::Retryable => write!(f, "retryable cdn transport error"),
            Self::Fatal => write!(f, "fatal cdn transport error"),
            Self::Protocol(msg) => write!(f, "cdn protocol error: {msg}"),
        }
    }
}

/// Transport seam for `upload.getCdnFile` (CDN DC) and
/// `upload.getCdnFileHashes` / `upload.reuploadCdnFile` (master DC).
/// Slice B wires the grammers implementation; tests use a fake.
pub trait CdnTransport: Send + Sync + 'static {
    fn get_cdn_file<'a>(
        &'a self,
        dc_id: i32,
        file_token: &'a [u8],
        offset: u64,
        limit: u32,
    ) -> BoxFut<'a, Result<CdnFileResult, CdnTransportError>>;

    fn get_cdn_file_hashes<'a>(
        &'a self,
        file_token: &'a [u8],
        offset: u64,
    ) -> BoxFut<'a, Result<Vec<CdnFileHash>, CdnTransportError>>;

    fn reupload_cdn_file<'a>(
        &'a self,
        file_token: &'a [u8],
        request_token: &'a [u8],
    ) -> BoxFut<'a, Result<Vec<CdnFileHash>, CdnTransportError>>;

    /// Master-DC variant of [`CdnTransport::get_cdn_file_hashes`]: per
    /// core.telegram.org/cdn the hash lookup belongs to the master DC that
    /// returned the redirect, not the CDN DC. Defaults to the legacy method.
    fn get_cdn_file_hashes_at<'a>(
        &'a self,
        _master_dc_id: Option<i32>,
        file_token: &'a [u8],
        offset: u64,
    ) -> BoxFut<'a, Result<Vec<CdnFileHash>, CdnTransportError>> {
        self.get_cdn_file_hashes(file_token, offset)
    }

    /// Master-DC variant of [`CdnTransport::reupload_cdn_file`].
    fn reupload_cdn_file_at<'a>(
        &'a self,
        _master_dc_id: Option<i32>,
        file_token: &'a [u8],
        request_token: &'a [u8],
    ) -> BoxFut<'a, Result<Vec<CdnFileHash>, CdnTransportError>> {
        self.reupload_cdn_file(file_token, request_token)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CdnError {
    InvalidKeyLength(usize),
    InvalidIvLength(usize),
    InvalidChunkIndex {
        index: u64,
        chunk_count: u64,
    },
    UnalignedOffset(u64),
    OffsetTooLarge(u64),
    Transport(CdnTransportError),
    HashNotFound {
        offset: u64,
    },
    InvalidHashLength {
        offset: u64,
        length: usize,
    },
    HashMismatch {
        offset: u64,
    },
    InvalidChunkLength {
        offset: u64,
        expected: usize,
        actual: usize,
    },
    ReuploadLimitExceeded {
        offset: u64,
    },
    Cache(SparseCacheError),
}

impl fmt::Display for CdnError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidKeyLength(len) => write!(f, "invalid CDN key length: {len}"),
            Self::InvalidIvLength(len) => write!(f, "invalid CDN iv length: {len}"),
            Self::InvalidChunkIndex { index, chunk_count } => {
                write!(
                    f,
                    "chunk index {index} out of range (chunk_count {chunk_count})"
                )
            }
            Self::UnalignedOffset(offset) => {
                write!(f, "CDN offset {offset} is not 16-byte aligned")
            }
            Self::OffsetTooLarge(offset) => {
                write!(f, "CDN offset {offset} too large for CTR counter")
            }
            Self::Transport(err) => write!(f, "CDN transport error: {err}"),
            Self::HashNotFound { offset } => write!(f, "CDN hash not found for offset {offset}"),
            Self::InvalidHashLength { offset, length } => {
                write!(f, "CDN hash at offset {offset} has invalid length {length}")
            }
            Self::HashMismatch { offset } => write!(f, "CDN hash mismatch at offset {offset}"),
            Self::InvalidChunkLength {
                offset,
                expected,
                actual,
            } => {
                write!(
                    f,
                    "CDN chunk length mismatch at offset {offset}: expected {expected}, got {actual}"
                )
            }
            Self::ReuploadLimitExceeded { offset } => {
                write!(f, "CDN reupload retry limit exceeded at offset {offset}")
            }
            Self::Cache(err) => write!(f, "CDN cache error: {err}"),
        }
    }
}

impl std::error::Error for CdnError {}

impl From<SparseCacheError> for CdnError {
    fn from(value: SparseCacheError) -> Self {
        Self::Cache(value)
    }
}

/// Decrypts a Telegram CDN chunk using AES-256-CTR.
///
/// Per https://core.telegram.org/cdn#decrypting-files the counter block is
/// `encryption_iv` with its last 4 bytes replaced by `offset / 16` in
/// big-endian; the remaining 96 bits of the IV form the counter prefix and
/// standard 128-bit BE CTR increments handle blocks within the chunk.
pub fn decrypt_cdn_chunk(
    encryption_key: &[u8; CDN_KEY_BYTES],
    encryption_iv: &[u8; CDN_IV_BYTES],
    offset: u64,
    ciphertext: &[u8],
) -> Result<Vec<u8>, CdnError> {
    if !offset.is_multiple_of(CDN_AES_BLOCK_BYTES) {
        return Err(CdnError::UnalignedOffset(offset));
    }
    let counter = u32::try_from(offset / CDN_AES_BLOCK_BYTES)
        .map_err(|_| CdnError::OffsetTooLarge(offset))?;
    let mut counter_block = *encryption_iv;
    counter_block[12..16].copy_from_slice(&counter.to_be_bytes());
    let key_array = *encryption_key;
    let iv_array = counter_block;
    let mut out = ciphertext.to_vec();
    let mut cipher = Ctr128BE::<Aes256>::new(&key_array.into(), &iv_array.into());
    cipher.apply_keystream(&mut out);
    Ok(out)
}

fn select_hash(hashes: &[CdnFileHash], offset: u64, expected_len: usize) -> Option<&CdnFileHash> {
    hashes.iter().find(|hash| {
        hash.offset == offset
            && hash.limit > 0
            && hash.limit as usize >= expected_len
            && hash.limit as u64 <= CDN_REQUEST_LIMIT_BYTES as u64
    })
}

fn verify_cdn_hash(plaintext: &[u8], expected: &CdnFileHash, offset: u64) -> Result<(), CdnError> {
    if expected.hash.len() != CDN_HASH_BYTES {
        return Err(CdnError::InvalidHashLength {
            offset,
            length: expected.hash.len(),
        });
    }
    let computed = Sha256::digest(plaintext);
    if computed.as_slice() != expected.hash.as_slice() {
        log::warn!("[telegram][cdn] SHA-256 mismatch at offset {offset}");
        return Err(CdnError::HashMismatch { offset });
    }
    Ok(())
}

pub struct CdnDownloader<T: CdnTransport> {
    transport: T,
    master_dc_id: Option<i32>,
}

impl<T: CdnTransport> CdnDownloader<T> {
    pub fn new(transport: T) -> Self {
        Self {
            transport,
            master_dc_id: None,
        }
    }

    pub fn with_master_dc(transport: T, master_dc_id: i32) -> Self {
        Self {
            transport,
            master_dc_id: Some(master_dc_id),
        }
    }

    pub fn transport(&self) -> &T {
        &self.transport
    }

    async fn fetch_chunk_with_reupload(
        &self,
        redirect: &CdnRedirect,
        offset: u64,
        limit: u32,
        extra_hashes: &mut Vec<CdnFileHash>,
    ) -> Result<Vec<u8>, CdnError> {
        let mut reuploads = 0u32;
        loop {
            let result = self
                .transport
                .get_cdn_file(redirect.dc_id, &redirect.file_token, offset, limit)
                .await
                .map_err(CdnError::Transport)?;
            match result {
                CdnFileResult::Data(bytes) => return Ok(bytes),
                CdnFileResult::ReuploadNeeded { request_token } => {
                    if reuploads >= CDN_MAX_REUPLOAD_RETRIES {
                        log::warn!("[telegram][cdn] reupload retry limit hit at offset {offset}");
                        return Err(CdnError::ReuploadLimitExceeded { offset });
                    }
                    reuploads += 1;
                    log::warn!("[telegram][cdn] reupload needed at offset {offset}; retrying once");
                    let hashes = self
                        .transport
                        .reupload_cdn_file_at(
                            self.master_dc_id,
                            &redirect.file_token,
                            &request_token,
                        )
                        .await
                        .map_err(CdnError::Transport)?;
                    extra_hashes.extend(hashes);
                }
            }
        }
    }

    async fn resolve_hash(
        &self,
        redirect: &CdnRedirect,
        offset: u64,
        expected_len: usize,
        extra_hashes: &[CdnFileHash],
    ) -> Result<CdnFileHash, CdnError> {
        if let Some(hash) = select_hash(extra_hashes, offset, expected_len) {
            return Ok(hash.clone());
        }
        if let Some(hash) = select_hash(&redirect.file_hashes, offset, expected_len) {
            return Ok(hash.clone());
        }
        let fetched = self
            .transport
            .get_cdn_file_hashes_at(self.master_dc_id, &redirect.file_token, offset)
            .await
            .map_err(CdnError::Transport)?;
        select_hash(&fetched, offset, expected_len)
            .cloned()
            .ok_or(CdnError::HashNotFound { offset })
    }

    /// Downloads one canonical cache chunk from the CDN, decrypts it, verifies
    /// its SHA-256 against the master-DC hash, then writes it to the cache.
    /// Cached chunks are returned without any transport call.
    pub async fn download_chunk(
        &self,
        redirect: &CdnRedirect,
        file: &CachedFile,
        chunk_index: u64,
    ) -> Result<Vec<u8>, CdnError> {
        let expected_len = file
            .chunk_len(chunk_index)
            .ok_or(CdnError::InvalidChunkIndex {
                index: chunk_index,
                chunk_count: file.chunk_count(),
            })?;
        if let Some(cached) = file.read_chunk(chunk_index)? {
            return Ok(cached);
        }
        let offset = chunk_index
            .checked_mul(SPARSE_CHUNK_SIZE_BYTES)
            .ok_or(CdnError::OffsetTooLarge(u64::MAX))?;
        let mut extra_hashes = Vec::new();
        let ciphertext = self
            .fetch_chunk_with_reupload(redirect, offset, CDN_REQUEST_LIMIT_BYTES, &mut extra_hashes)
            .await?;
        if ciphertext.len() != expected_len {
            return Err(CdnError::InvalidChunkLength {
                offset,
                expected: expected_len,
                actual: ciphertext.len(),
            });
        }
        let plaintext = decrypt_cdn_chunk(
            &redirect.encryption_key,
            &redirect.encryption_iv,
            offset,
            &ciphertext,
        )?;
        // Telegram FileHash is SHA-256 of the decrypted file part (official
        // clients decrypt the CDN bytes then hash before saving), so verify
        // plaintext integrity before touching the cache.
        let expected_hash = self
            .resolve_hash(redirect, offset, expected_len, &extra_hashes)
            .await?;
        verify_cdn_hash(&plaintext, &expected_hash, offset)?;
        file.write_chunk(chunk_index, &plaintext)?;
        Ok(plaintext)
    }
}
