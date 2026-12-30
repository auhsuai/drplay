pub(super) use std::collections::{HashMap, VecDeque};
pub(super) use std::path::PathBuf;
pub(super) use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
pub(super) use std::sync::{Arc, Mutex, MutexGuard};
pub(super) use std::time::Duration;

pub(super) use aes::Aes256;
pub(super) use ctr::cipher::{KeyIvInit, StreamCipher};
pub(super) use ctr::Ctr128BE;
pub(super) use sha2::{Digest, Sha256};
pub(super) use uuid::Uuid;

pub(super) use super::super::super::config::TelegramConfig;
pub(super) use super::super::super::scheduler::{
    is_valid_file_request, BoxFut, CdnError, CdnFileHash, CdnFileResult, CdnRedirect, CdnTransport,
    CdnTransportError, DcOptionInfo, FarSeekOutcome, FileRefError, FileRefFetcher, FileRefKey,
    FileReference, PremiumLimitNotice, Priority, RequestKind, RuntimeLimits, TransferRequest,
    TransportError, UploadError, UploadFileRequest, UploadTransport, BULK_PART_SIZE_BYTES,
    SPARSE_CHUNK_SIZE_BYTES, STREAM_PART_SIZE_BYTES,
};
pub(super) use crate::file_download::{FileDownloadProgress, FileDownloadResult};
pub(super) use super::super::super::storage::FileSession;
pub(super) use super::super::super::transport::{
    cdn_redirect_from_tl, dc_options_json_from_tl, jsonvalue_to_json_string,
    map_cdn_invocation_error, map_upload_invocation_error, metadata_from_tl_document,
    parse_file_key, TransferDocumentMetadata, TransferTransport,
};
pub(super) use super::super::{
    parse_transfer_peer_id, transfer_file_key, TelegramDownloadRequest, TelegramTransferMetadata,
    TelegramTransferService, TransferError, TransferService,
};
pub(super) use grammers_client::tl;
pub(super) use grammers_client::InvocationError;

pub(super) const CHUNK: u64 = SPARSE_CHUNK_SIZE_BYTES;
pub(super) const PEER: i64 = 12345;
pub(super) const MSG: i32 = 77;
pub(super) const MB: u64 = 1024 * 1024;

pub(crate) fn temp_dir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "drplay_transfer_{}_{}_{}",
        std::process::id(),
        tag,
        Uuid::new_v4()
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("temp dir");
    dir
}

pub(crate) fn pattern_bytes(len: usize, seed: u8) -> Vec<u8> {
    (0..len)
        .map(|i| seed.wrapping_add((i % 251) as u8))
        .collect()
}

pub(crate) fn manual_clock(start: u64) -> (Arc<AtomicU64>, super::super::ClockFn) {
    let slot = Arc::new(AtomicU64::new(start));
    let clock_slot = Arc::clone(&slot);
    let clock: super::super::ClockFn = Arc::new(move || clock_slot.load(Ordering::SeqCst));
    (slot, clock)
}

pub(super) fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

pub(crate) fn dc_config_json() -> String {
    r#"{"dc_options":[
        {"id":2,"ip_address":"10.0.0.2","port":443,"media_only":false,"static":true},
        {"id":2,"ip_address":"10.0.0.12","port":443,"media_only":true,"static":false},
        {"id":4,"ip_address":"10.0.0.4","port":443,"media_only":false,"static":true},
        {"id":4,"ip_address":"10.0.0.14","port":443,"media_only":true,"static":false}
    ]}"#
    .to_string()
}

#[derive(Debug, Clone, Copy)]
pub(crate) enum FakeFailure {
    FloodWait(u64),
    PremiumFloodWait(u64),
    FileMigrate(i32),
    Fatal,
}

impl FakeFailure {
    fn to_upload_error(self) -> UploadError {
        match self {
            Self::FloodWait(s) => UploadError::FloodWait { seconds: s },
            Self::PremiumFloodWait(s) => UploadError::PremiumFloodWait { seconds: s },
            Self::FileMigrate(dc) => UploadError::FileMigrate { dc_id: dc },
            Self::Fatal => UploadError::Fatal,
        }
    }
}

#[derive(Clone)]
pub(crate) struct FakeCdn {
    pub(crate) token: Vec<u8>,
    pub(crate) key: [u8; 32],
    pub(crate) iv: [u8; 16],
    pub(crate) cdn_dc_id: i32,
    pub(crate) tamper: bool,
}

struct FakeState {
    data: Arc<Vec<u8>>,
    /// Optional per-message data for multi-part manifest tests (`None` keeps
    /// the legacy single-file behavior for every key).
    messages: HashMap<i32, Vec<u8>>,
    message_failures: HashMap<(i32, u64), VecDeque<FakeFailure>>,
    file_name: String,
    mime_type: String,
    duration_secs: u32,
    references: Vec<FileReference>,
    fetch_calls: usize,
    metadata_calls: usize,
    upload_requests: Vec<UploadFileRequest>,
    failures: HashMap<u64, VecDeque<FakeFailure>>,
    required_reference: Option<Vec<u8>>,
    premium: bool,
    premium_calls: usize,
    supports_media_only: bool,
    app_config_json: String,
    dc_config_json: String,
    cdn: Option<FakeCdn>,
    cdn_get_calls: Vec<(i32, u64, u32)>,
    cdn_hash_calls: usize,
    cdn_reupload_calls: usize,
    upload_active: usize,
    upload_max_active: usize,
}

#[derive(Clone)]
pub(crate) struct FakeTransferTransport {
    state: Arc<Mutex<FakeState>>,
    gate_open: Arc<AtomicBool>,
    gate_notify: Arc<tokio::sync::Notify>,
}

impl FakeTransferTransport {
    pub(crate) fn new(data: Vec<u8>) -> Self {
        let reference = FileReference {
            document_id: 9001,
            access_hash: 12,
            file_reference: b"ref-1".to_vec(),
            dc_id: 2,
        };
        let state = FakeState {
            data: Arc::new(data),
            messages: HashMap::new(),
            message_failures: HashMap::new(),
            file_name: "song.mp3".to_string(),
            mime_type: "audio/mpeg".to_string(),
            duration_secs: 120,
            references: vec![reference],
            fetch_calls: 0,
            metadata_calls: 0,
            upload_requests: Vec::new(),
            failures: HashMap::new(),
            required_reference: None,
            premium: false,
            premium_calls: 0,
            supports_media_only: true,
            app_config_json: "{}".to_string(),
            dc_config_json: dc_config_json(),
            cdn: None,
            cdn_get_calls: Vec::new(),
            cdn_hash_calls: 0,
            cdn_reupload_calls: 0,
            upload_active: 0,
            upload_max_active: 0,
        };
        Self {
            state: Arc::new(Mutex::new(state)),
            gate_open: Arc::new(AtomicBool::new(true)),
            gate_notify: Arc::new(tokio::sync::Notify::new()),
        }
    }

    fn lock(&self) -> MutexGuard<'_, FakeState> {
        lock(&self.state)
    }

    pub(crate) fn set_app_config(&self, json: &str) {
        self.lock().app_config_json = json.to_string();
    }

    pub(crate) fn set_premium(&self, premium: bool) {
        self.lock().premium = premium;
    }

    pub(crate) fn set_supports_media_only(&self, supported: bool) {
        self.lock().supports_media_only = supported;
    }

    pub(crate) fn set_references(&self, references: Vec<FileReference>) {
        self.lock().references = references;
    }

    pub(crate) fn set_required_reference(&self, bytes: Option<&[u8]>) {
        self.lock().required_reference = bytes.map(|b| b.to_vec());
    }

    pub(crate) fn push_failure(&self, offset: u64, failure: FakeFailure) {
        self.lock()
            .failures
            .entry(offset)
            .or_default()
            .push_back(failure);
    }

    pub(crate) fn set_message_data(&self, message_id: i32, data: Vec<u8>) {
        self.lock().messages.insert(message_id, data);
    }

    pub(crate) fn push_message_failure(&self, message_id: i32, offset: u64, failure: FakeFailure) {
        self.lock()
            .message_failures
            .entry((message_id, offset))
            .or_default()
            .push_back(failure);
    }

    pub(crate) fn enable_cdn(&self, cdn: FakeCdn) {
        self.lock().cdn = Some(cdn);
    }

    pub(crate) fn close_gate(&self) {
        self.gate_open.store(false, Ordering::SeqCst);
    }

    pub(crate) fn open_gate(&self) {
        self.gate_open.store(true, Ordering::SeqCst);
        self.gate_notify.notify_waiters();
    }

    pub(crate) fn upload_requests(&self) -> Vec<UploadFileRequest> {
        self.lock().upload_requests.clone()
    }

    pub(crate) fn fetch_calls(&self) -> usize {
        self.lock().fetch_calls
    }

    pub(crate) fn metadata_calls(&self) -> usize {
        self.lock().metadata_calls
    }

    pub(crate) fn premium_calls(&self) -> usize {
        self.lock().premium_calls
    }

    pub(crate) fn cdn_get_calls(&self) -> Vec<(i32, u64, u32)> {
        self.lock().cdn_get_calls.clone()
    }

    pub(crate) fn cdn_hash_calls(&self) -> usize {
        self.lock().cdn_hash_calls
    }

    fn next_reference(&self, st: &mut FakeState) -> FileReference {
        let index = st.fetch_calls;
        st.fetch_calls += 1;
        let last = st.references.len().saturating_sub(1);
        st.references[index.min(last)].clone()
    }

    async fn wait_gate(&self) {
        loop {
            let notified = self.gate_notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if self.gate_open.load(Ordering::SeqCst) {
                return;
            }
            notified.await;
        }
    }
}

fn encrypt_ctr(key: &[u8; 32], iv: &[u8; 16], offset: u64, plaintext: &[u8]) -> Vec<u8> {
    let counter = (offset / 16) as u32;
    let mut counter_block = *iv;
    counter_block[12..16].copy_from_slice(&counter.to_be_bytes());
    let mut out = plaintext.to_vec();
    let key_array = *key;
    let iv_array = counter_block;
    let mut cipher = Ctr128BE::<Aes256>::new(&key_array.into(), &iv_array.into());
    cipher.apply_keystream(&mut out);
    out
}

fn cdn_hashes(plaintext: &[u8]) -> Vec<CdnFileHash> {
    let mut hashes = Vec::new();
    let mut offset = 0u64;
    while offset < plaintext.len() as u64 {
        let end = (offset + CHUNK).min(plaintext.len() as u64);
        let hash = Sha256::digest(&plaintext[offset as usize..end as usize]).to_vec();
        hashes.push(CdnFileHash {
            offset,
            limit: (end - offset) as u32,
            hash,
        });
        offset = end;
    }
    hashes
}

impl UploadTransport for FakeTransferTransport {
    fn supports_media_only(&self) -> bool {
        self.lock().supports_media_only
    }

    fn upload_get_file<'a>(
        &'a self,
        request: UploadFileRequest,
    ) -> BoxFut<'a, Result<Vec<u8>, UploadError>> {
        let fake = self.clone();
        Box::pin(async move {
            {
                let mut st = fake.lock();
                st.upload_requests.push(request.clone());
                st.upload_active += 1;
                st.upload_max_active = st.upload_max_active.max(st.upload_active);
            }
            fake.wait_gate().await;
            tokio::task::yield_now().await;
            let result = {
                let mut st = fake.lock();
                st.upload_active -= 1;
                let message_id = request
                    .file_key
                    .rsplit(':')
                    .next()
                    .and_then(|raw| raw.parse::<i32>().ok());
                let message_failure = message_id.and_then(|id| {
                    st.message_failures
                        .get_mut(&(id, request.offset))
                        .and_then(|queue| queue.pop_front())
                });
                let failure = message_failure.or_else(|| {
                    st.failures
                        .get_mut(&request.offset)
                        .and_then(|queue| queue.pop_front())
                });
                if let Some(failure) = failure {
                    Err(failure.to_upload_error())
                } else {
                    let stale = st.required_reference.as_ref().is_some_and(|required| {
                        request
                            .file_reference
                            .as_ref()
                            .map(|r| r.file_reference.as_slice())
                            != Some(required.as_slice())
                    });
                    if stale {
                        Err(UploadError::FileReferenceExpired)
                    } else if let Some(cdn) = st.cdn.clone() {
                        let data = Arc::clone(&st.data);
                        let redirect = CdnRedirect::new(
                            cdn.cdn_dc_id,
                            cdn.token.clone(),
                            &cdn.key,
                            &cdn.iv,
                            cdn_hashes(&data),
                        )
                        .map_err(|_| UploadError::Fatal)?;
                        Err(UploadError::CdnRedirectWithMetadata(Box::new(redirect)))
                    } else if let Some(data) = message_id.and_then(|id| st.messages.get(&id).cloned()) {
                        let start = request.offset as usize;
                        if start >= data.len() {
                            Ok(Vec::new())
                        } else {
                            let end = (start + request.limit as usize).min(data.len());
                            Ok(data[start..end].to_vec())
                        }
                    } else {
                        let start = request.offset as usize;
                        if start >= st.data.len() {
                            Ok(Vec::new())
                        } else {
                            let end = (start + request.limit as usize).min(st.data.len());
                            Ok(st.data[start..end].to_vec())
                        }
                    }
                }
            };
            result
        })
    }

    fn fetch_runtime_limits(&self) -> BoxFut<'_, Result<RuntimeLimits, TransportError>> {
        let fake = self.clone();
        Box::pin(async move {
            let st = fake.lock();
            Ok(RuntimeLimits::from_app_config_json(&st.app_config_json))
        })
    }

    fn fetch_dc_options(&self) -> BoxFut<'_, Result<Vec<DcOptionInfo>, TransportError>> {
        let fake = self.clone();
        Box::pin(async move {
            let st = fake.lock();
            Ok(super::super::super::scheduler::parse_dc_options_json(
                &st.dc_config_json,
            ))
        })
    }
}

impl FileRefFetcher for FakeTransferTransport {
    fn fetch_document<'a>(
        &'a self,
        _key: FileRefKey,
    ) -> BoxFut<'a, Result<FileReference, FileRefError>> {
        let fake = self.clone();
        Box::pin(async move {
            let mut st = fake.lock();
            Ok(fake.next_reference(&mut st))
        })
    }
}

impl CdnTransport for FakeTransferTransport {
    fn get_cdn_file<'a>(
        &'a self,
        dc_id: i32,
        file_token: &'a [u8],
        offset: u64,
        limit: u32,
    ) -> BoxFut<'a, Result<CdnFileResult, CdnTransportError>> {
        let fake = self.clone();
        let token = file_token.to_vec();
        Box::pin(async move {
            let mut st = fake.lock();
            let Some(cdn) = st.cdn.clone() else {
                return Err(CdnTransportError::Fatal);
            };
            if token != cdn.token {
                return Err(CdnTransportError::FileTokenInvalid);
            }
            st.cdn_get_calls.push((dc_id, offset, limit));
            let data = Arc::clone(&st.data);
            let start = offset as usize;
            if start >= data.len() {
                return Ok(CdnFileResult::Data(Vec::new()));
            }
            let end = (start + limit as usize).min(data.len());
            let mut encrypted = encrypt_ctr(&cdn.key, &cdn.iv, offset, &data[start..end]);
            if cdn.tamper && !encrypted.is_empty() {
                encrypted[0] ^= 0xff;
            }
            Ok(CdnFileResult::Data(encrypted))
        })
    }

    fn get_cdn_file_hashes<'a>(
        &'a self,
        _file_token: &'a [u8],
        _offset: u64,
    ) -> BoxFut<'a, Result<Vec<CdnFileHash>, CdnTransportError>> {
        let fake = self.clone();
        Box::pin(async move {
            let mut st = fake.lock();
            st.cdn_hash_calls += 1;
            let data = Arc::clone(&st.data);
            Ok(cdn_hashes(&data))
        })
    }

    fn reupload_cdn_file<'a>(
        &'a self,
        _file_token: &'a [u8],
        _request_token: &'a [u8],
    ) -> BoxFut<'a, Result<Vec<CdnFileHash>, CdnTransportError>> {
        let fake = self.clone();
        Box::pin(async move {
            let mut st = fake.lock();
            st.cdn_reupload_calls += 1;
            let data = Arc::clone(&st.data);
            Ok(cdn_hashes(&data))
        })
    }
}

impl TransferTransport for FakeTransferTransport {
    fn fetch_premium(&self) -> BoxFut<'_, Result<bool, TransportError>> {
        let fake = self.clone();
        Box::pin(async move {
            let mut st = fake.lock();
            st.premium_calls += 1;
            Ok(st.premium)
        })
    }

    fn fetch_document_metadata<'a>(
        &'a self,
        key: FileRefKey,
    ) -> BoxFut<'a, Result<TransferDocumentMetadata, FileRefError>> {
        let fake = self.clone();
        Box::pin(async move {
            let mut st = fake.lock();
            st.metadata_calls += 1;
            let reference = fake.next_reference(&mut st);
            let size = st
                .messages
                .get(&key.message_id)
                .map(|data| data.len() as u64)
                .unwrap_or_else(|| st.data.len() as u64);
            let duration_secs = st.duration_secs;
            let bitrate_bps = if duration_secs > 0 {
                size.saturating_mul(8) / duration_secs as u64
            } else {
                0
            };
            Ok(TransferDocumentMetadata {
                reference,
                file_name: st.file_name.clone(),
                mime_type: st.mime_type.clone(),
                size,
                duration_secs,
                bitrate_bps,
            })
        })
    }
}

pub(crate) async fn make_service(
    fake: &FakeTransferTransport,
    clock: super::super::ClockFn,
) -> (TransferService<FakeTransferTransport>, PathBuf) {
    let cache_root = temp_dir("cache");
    let service = TransferService::start(Arc::new(fake.clone()), cache_root.clone(), clock)
        .await
        .expect("service start");
    (service, cache_root)
}

pub(crate) async fn wait_until<F: FnMut() -> bool>(mut cond: F) {
    for _ in 0..20_000 {
        if cond() {
            return;
        }
        tokio::task::yield_now().await;
    }
    panic!("condition not reached within bounded yields");
}

