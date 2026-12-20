use std::collections::{HashMap, VecDeque};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use aes::Aes256;
use ctr::cipher::{KeyIvInit, StreamCipher};
use ctr::Ctr128BE;
use sha2::{Digest, Sha256};
use uuid::Uuid;

use super::super::config::TelegramConfig;
use super::super::scheduler::{
    BoxFut, CdnError, CdnFileHash, CdnFileResult, CdnRedirect, CdnTransport, CdnTransportError,
    DcOptionInfo, FileRefError, FileRefFetcher, FileRefKey, FileReference, Priority, RequestKind,
    RuntimeLimits, TransferRequest, TransportError, UploadError, UploadFileRequest,
    UploadTransport, BULK_PART_SIZE_BYTES, SPARSE_CHUNK_SIZE_BYTES, STREAM_PART_SIZE_BYTES,
};
use crate::file_download::{FileDownloadProgress, FileDownloadResult};
use super::super::storage::FileSession;
use super::super::transport::{
    cdn_redirect_from_tl, dc_options_json_from_tl, jsonvalue_to_json_string,
    map_cdn_invocation_error, map_upload_invocation_error, metadata_from_tl_document,
    TransferDocumentMetadata, TransferTransport,
};
use super::{
    parse_transfer_peer_id, transfer_file_key, TelegramDownloadRequest, TelegramTransferService,
    TransferError, TransferService,
};
use grammers_client::tl;
use grammers_client::InvocationError;

const CHUNK: u64 = SPARSE_CHUNK_SIZE_BYTES;
const PEER: i64 = 12345;
const MSG: i32 = 77;
const MB: u64 = 1024 * 1024;

fn temp_dir(tag: &str) -> PathBuf {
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

fn pattern_bytes(len: usize, seed: u8) -> Vec<u8> {
    (0..len)
        .map(|i| seed.wrapping_add((i % 251) as u8))
        .collect()
}

fn manual_clock(start: u64) -> (Arc<AtomicU64>, super::ClockFn) {
    let slot = Arc::new(AtomicU64::new(start));
    let clock_slot = Arc::clone(&slot);
    let clock: super::ClockFn = Arc::new(move || clock_slot.load(Ordering::SeqCst));
    (slot, clock)
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

fn dc_config_json() -> String {
    r#"{"dc_options":[
        {"id":2,"ip_address":"10.0.0.2","port":443,"media_only":false,"static":true},
        {"id":2,"ip_address":"10.0.0.12","port":443,"media_only":true,"static":false},
        {"id":4,"ip_address":"10.0.0.4","port":443,"media_only":false,"static":true},
        {"id":4,"ip_address":"10.0.0.14","port":443,"media_only":true,"static":false}
    ]}"#
    .to_string()
}

#[derive(Debug, Clone, Copy)]
enum FakeFailure {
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
struct FakeCdn {
    token: Vec<u8>,
    key: [u8; 32],
    iv: [u8; 16],
    cdn_dc_id: i32,
    tamper: bool,
}

struct FakeState {
    data: Arc<Vec<u8>>,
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
struct FakeTransferTransport {
    state: Arc<Mutex<FakeState>>,
    gate_open: Arc<AtomicBool>,
    gate_notify: Arc<tokio::sync::Notify>,
}

impl FakeTransferTransport {
    fn new(data: Vec<u8>) -> Self {
        let reference = FileReference {
            document_id: 9001,
            access_hash: 12,
            file_reference: b"ref-1".to_vec(),
            dc_id: 2,
        };
        let state = FakeState {
            data: Arc::new(data),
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

    fn set_app_config(&self, json: &str) {
        self.lock().app_config_json = json.to_string();
    }

    fn set_premium(&self, premium: bool) {
        self.lock().premium = premium;
    }

    fn set_references(&self, references: Vec<FileReference>) {
        self.lock().references = references;
    }

    fn set_required_reference(&self, bytes: Option<&[u8]>) {
        self.lock().required_reference = bytes.map(|b| b.to_vec());
    }

    fn push_failure(&self, offset: u64, failure: FakeFailure) {
        self.lock()
            .failures
            .entry(offset)
            .or_default()
            .push_back(failure);
    }

    fn enable_cdn(&self, cdn: FakeCdn) {
        self.lock().cdn = Some(cdn);
    }

    fn close_gate(&self) {
        self.gate_open.store(false, Ordering::SeqCst);
    }

    fn open_gate(&self) {
        self.gate_open.store(true, Ordering::SeqCst);
        self.gate_notify.notify_waiters();
    }

    fn upload_requests(&self) -> Vec<UploadFileRequest> {
        self.lock().upload_requests.clone()
    }

    fn fetch_calls(&self) -> usize {
        self.lock().fetch_calls
    }

    fn metadata_calls(&self) -> usize {
        self.lock().metadata_calls
    }

    fn premium_calls(&self) -> usize {
        self.lock().premium_calls
    }

    fn cdn_get_calls(&self) -> Vec<(i32, u64, u32)> {
        self.lock().cdn_get_calls.clone()
    }

    fn cdn_hash_calls(&self) -> usize {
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
                let failure = st
                    .failures
                    .get_mut(&request.offset)
                    .and_then(|queue| queue.pop_front());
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
            Ok(super::super::scheduler::parse_dc_options_json(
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
        _key: FileRefKey,
    ) -> BoxFut<'a, Result<TransferDocumentMetadata, FileRefError>> {
        let fake = self.clone();
        Box::pin(async move {
            let mut st = fake.lock();
            st.metadata_calls += 1;
            let reference = fake.next_reference(&mut st);
            let size = st.data.len() as u64;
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

async fn make_service(
    fake: &FakeTransferTransport,
    clock: super::ClockFn,
) -> (TransferService<FakeTransferTransport>, PathBuf) {
    let cache_root = temp_dir("cache");
    let service = TransferService::start(Arc::new(fake.clone()), cache_root.clone(), clock)
        .await
        .expect("service start");
    (service, cache_root)
}

async fn wait_until<F: FnMut() -> bool>(mut cond: F) {
    for _ in 0..20_000 {
        if cond() {
            return;
        }
        tokio::task::yield_now().await;
    }
    panic!("condition not reached within bounded yields");
}

#[tokio::test]
async fn transfer_stream_range_reads_exact_bytes_and_reuses_cache() {
    let data = pattern_bytes(300_000, 7);
    let fake = FakeTransferTransport::new(data.clone());
    fake.set_app_config(
        r#"{"appConfig":{
            "small_queue_max_active_operations_count":7,
            "large_queue_max_active_operations_count":3,
            "upload_premium_speedup_notify_period":111
        }}"#,
    );
    let (_clock_slot, clock) = manual_clock(1000);
    let (service, _cache) = make_service(&fake, clock).await;

    let limits = service.runtime_limits();
    assert_eq!(limits.small_queue_max_active, 7);
    assert_eq!(limits.large_queue_max_active, 3);
    assert_eq!(limits.premium_speedup_notify_period_secs, 111);

    let meta = service.prepare_transfer(PEER, MSG).await.unwrap();
    assert_eq!(meta.peer_id, PEER);
    assert_eq!(meta.message_id, MSG);
    assert_eq!(meta.size, 300_000);
    assert_eq!(meta.file_name, "song.mp3");
    assert_eq!(meta.mime_type, "audio/mpeg");
    assert_eq!(meta.duration_secs, 120);
    assert_eq!(meta.bitrate_bps, 300_000 * 8 / 120);
    assert_eq!(fake.metadata_calls(), 1);
    assert_eq!(fake.fetch_calls(), 1);

    let read = service.stream_range(PEER, MSG, 0, 300_000).await.unwrap();
    assert_eq!(read, data);
    let requests = fake.upload_requests();
    assert_eq!(requests.len(), 3);
    assert_eq!(requests[0].offset, 0);
    assert_eq!(requests[1].offset, CHUNK);
    assert_eq!(requests[2].offset, 2 * CHUNK);
    assert!(requests
        .iter()
        .all(|r| r.limit == STREAM_PART_SIZE_BYTES as u32));
    assert!(requests
        .iter()
        .all(|r| r.kind == RequestKind::Stream && r.dc_id == 2));
    assert!(requests.iter().all(|r| r.file_reference.is_some()));

    // Second read and a range crossing a chunk boundary must not refetch.
    assert_eq!(
        service.stream_range(PEER, MSG, 0, 300_000).await.unwrap(),
        data
    );
    let cross = service
        .stream_range(PEER, MSG, CHUNK - 5, 10)
        .await
        .unwrap();
    assert_eq!(cross, data[(CHUNK - 5) as usize..(CHUNK + 5) as usize]);
    assert_eq!(fake.upload_requests().len(), 3);
    assert_eq!(
        fake.metadata_calls(),
        1,
        "prepared metadata is cached per file"
    );
}

#[tokio::test]
async fn transfer_seek_cancels_stale_chunks_and_prioritizes_seek() {
    let data = pattern_bytes(MB as usize, 11);
    let fake = FakeTransferTransport::new(data.clone());
    let (_clock_slot, clock) = manual_clock(1000);
    let (service, _cache) = make_service(&fake, clock).await;

    assert_eq!(parse_transfer_peer_id(&PEER.to_string()), Some(PEER));

    // Queue bulk prefetch for all 8 chunks, then request the first two as P0.
    let prefetched = service.prefetch_track(PEER, MSG).await.unwrap();
    assert_eq!(prefetched, 8);
    service
        .set_playback(PEER, MSG)
        .await
        .expect("set playback");
    service.report_buffer_ahead_secs(40.0);
    service.request_stream_range(PEER, MSG, 0, 2 * CHUNK).await.unwrap();

    // Far seek (>= 512 KiB) to 600_000 (inside chunk 4) cancels the two
    // queued P0 stream chunks and upgrades chunk 4 to P1.
    let outcome = service.far_seek(PEER, MSG, 600_000).await.unwrap();
    assert!(outcome.is_far);
    assert_eq!(outcome.cancelled.len(), 2);

    service.pump().await.unwrap();
    let requests = fake.upload_requests();
    assert_eq!(requests.len(), 6, "2 stale + 1 seek upgrade removed");
    assert!(
        requests.iter().all(|r| r.offset != 0 && r.offset != CHUNK),
        "stale stream chunks must be cancelled"
    );
    assert_eq!(requests[0].offset, 4 * CHUNK, "P1 seek chunk first");
    assert_eq!(requests[0].kind, RequestKind::Stream);
    assert!(service.chunk_cached(&transfer_file_key(PEER, MSG), 4));
}

#[tokio::test]
async fn transfer_flood_and_premium_wait_drive_scheduler_accounting() {
    let data = pattern_bytes(CHUNK as usize, 3);
    let fake = FakeTransferTransport::new(data.clone());
    fake.push_failure(0, FakeFailure::FloodWait(5));
    let (clock_slot, clock) = manual_clock(1_000);
    let (service, _cache) = make_service(&fake, clock).await;

    service.request_stream_range(PEER, MSG, 0, CHUNK).await.unwrap();
    service.pump().await.unwrap();
    let until = service.flood_until_ms(2).expect("flood deadline");
    assert!(until >= 1_000 + 5_000 && until <= 1_000 + 5_000 + 250);
    assert!(!service.chunk_cached(&transfer_file_key(PEER, MSG), 0));

    // While blocked, another pump must not call the transport.
    let before = fake.upload_requests().len();
    service.pump().await.unwrap();
    assert_eq!(fake.upload_requests().len(), before);

    clock_slot.store(until, Ordering::SeqCst);
    let read = service.stream_range(PEER, MSG, 0, CHUNK).await.unwrap();
    assert_eq!(read, data);
    assert_eq!(fake.upload_requests().len(), 2);

    // Premium flood wait restricts free playback until upgraded.
    let fake2 = FakeTransferTransport::new(pattern_bytes(CHUNK as usize, 4));
    fake2.push_failure(0, FakeFailure::PremiumFloodWait(7));
    let (clock_slot2, clock2) = manual_clock(5_000);
    let (service2, _cache2) = make_service(&fake2, clock2).await;
    service2
        .request_stream_range(PEER, MSG, 0, CHUNK)
        .await
        .unwrap();
    service2.pump().await.unwrap();
    let prem_until = service2
        .premium_wait_until_ms(2)
        .expect("premium wait deadline");
    assert!(prem_until >= 5_000 + 7_000);
    assert!(service2.premium_restricted(2));
    service2.set_premium(true);
    assert!(service2.is_premium());
    assert!(!service2.premium_restricted(2));
    assert!(service2.premium_wait_until_ms(2).is_none());
    clock_slot2.store(prem_until, Ordering::SeqCst);
    service2.stream_range(PEER, MSG, 0, CHUNK).await.unwrap();
}

#[tokio::test]
async fn transfer_file_migrate_requeues_to_target_dc() {
    let data = pattern_bytes(CHUNK as usize, 5);
    let fake = FakeTransferTransport::new(data.clone());
    fake.push_failure(0, FakeFailure::FileMigrate(4));
    let (_clock_slot, clock) = manual_clock(1_000);
    let (service, _cache) = make_service(&fake, clock).await;

    let read = service.stream_range(PEER, MSG, 0, CHUNK).await.unwrap();
    assert_eq!(read, data);
    let requests = fake.upload_requests();
    assert_eq!(requests.len(), 2);
    assert_eq!(requests[0].dc_id, 2);
    assert_eq!(requests[1].dc_id, 4, "migrated request targets DC 4");
    assert_eq!(
        service.file_dc_override(&transfer_file_key(PEER, MSG)),
        Some(4)
    );
}

#[tokio::test]
async fn transfer_file_reference_expired_refreshes_single_flight_once() {
    let data = pattern_bytes((2 * CHUNK) as usize, 9);
    let fake = FakeTransferTransport::new(data.clone());
    let v1 = FileReference {
        document_id: 9001,
        access_hash: 12,
        file_reference: b"ref-1".to_vec(),
        dc_id: 2,
    };
    let v2 = FileReference {
        document_id: 9001,
        access_hash: 12,
        file_reference: b"ref-2".to_vec(),
        dc_id: 2,
    };
    fake.set_references(vec![v1.clone(), v2.clone()]);
    fake.set_required_reference(Some(b"ref-2"));
    let (_clock_slot, clock) = manual_clock(1_000);
    let (service, _cache) = make_service(&fake, clock).await;

    let meta = service.prepare_transfer(PEER, MSG).await.unwrap();
    assert_eq!(meta.peer_id, PEER);
    assert_eq!(fake.metadata_calls(), 1);
    assert_eq!(fake.fetch_calls(), 1);

    let read = service
        .stream_range(PEER, MSG, 0, 2 * CHUNK)
        .await
        .unwrap();
    assert_eq!(read, data);
    assert_eq!(
        fake.fetch_calls(),
        2,
        "two concurrent expiries share one refresh fetch"
    );
    assert_eq!(fake.metadata_calls(), 1);
    let requests = fake.upload_requests();
    assert_eq!(requests.len(), 4);
    assert_eq!(
        requests[0].file_reference.as_ref().unwrap().file_reference,
        b"ref-1"
    );
    assert_eq!(
        requests[2].file_reference.as_ref().unwrap().file_reference,
        b"ref-2"
    );
}

#[tokio::test]
async fn transfer_cdn_redirect_decrypts_verifies_caches_and_reuses_redirect() {
    let data = pattern_bytes(300_000, 13);
    let fake = FakeTransferTransport::new(data.clone());
    fake.enable_cdn(FakeCdn {
        token: b"cdn-token".to_vec(),
        key: [0x42; 32],
        iv: [0x24; 16],
        cdn_dc_id: 203,
        tamper: false,
    });
    let (_clock_slot, clock) = manual_clock(1_000);
    let (service, _cache) = make_service(&fake, clock).await;

    // First chunk: regular upload returns fileCdnRedirect, then CDN serves it.
    let first = service.stream_range(PEER, MSG, 0, CHUNK).await.unwrap();
    assert_eq!(first, data[..CHUNK as usize]);
    assert_eq!(fake.upload_requests().len(), 1);
    assert_eq!(fake.cdn_get_calls().len(), 1);
    assert_eq!(fake.cdn_get_calls()[0].0, 203, "CDN dc from redirect");

    // Remaining chunks reuse the cached redirect without another uplink.
    let rest = service
        .stream_range(PEER, MSG, CHUNK, 300_000 - CHUNK)
        .await
        .unwrap();
    assert_eq!(rest, data[CHUNK as usize..]);
    assert_eq!(fake.upload_requests().len(), 1);
    assert_eq!(fake.cdn_get_calls().len(), 3);
    assert_eq!(fake.cdn_hash_calls(), 0);
    assert_eq!(
        service.stream_range(PEER, MSG, 0, 300_000).await.unwrap(),
        data
    );
    assert_eq!(fake.cdn_get_calls().len(), 3);

    // Tampered CDN data fails verification and is never cached.
    let bad_data = pattern_bytes(CHUNK as usize, 17);
    let bad = FakeTransferTransport::new(bad_data);
    bad.enable_cdn(FakeCdn {
        token: b"bad-token".to_vec(),
        key: [0x11; 32],
        iv: [0x22; 16],
        cdn_dc_id: 203,
        tamper: true,
    });
    let (_clock_slot2, clock2) = manual_clock(1_000);
    let (bad_service, _bad_cache) = make_service(&bad, clock2).await;
    let err = bad_service
        .stream_range(PEER, MSG, 0, CHUNK)
        .await
        .unwrap_err();
    assert_eq!(err.code(), "cdn_verify_failed");
    assert!(matches!(err, TransferError::Cdn(CdnError::HashMismatch { .. })));
    assert!(!bad_service.chunk_cached(&transfer_file_key(PEER, MSG), 0));
}

#[tokio::test]
async fn transfer_premium_detected_at_start_and_set_changes_budget() {
    let fake = FakeTransferTransport::new(pattern_bytes(1024, 1));
    fake.set_premium(true);
    let (_clock_slot, clock) = manual_clock(1_000);
    let (service, _cache) = make_service(&fake, clock).await;

    assert_eq!(fake.premium_calls(), 1);
    assert!(service.is_premium());
    assert_eq!(service.effective_byte_cap(2), 16 * MB);

    service.set_premium(false);
    assert!(!service.is_premium());
    assert_eq!(service.effective_byte_cap(2), 2 * MB);
}

#[tokio::test]
async fn transfer_download_writes_verified_file_and_emits_progress() {
    let data = pattern_bytes(300_000, 21);
    let fake = FakeTransferTransport::new(data.clone());
    let (_clock_slot, clock) = manual_clock(1_000);
    let (service, _cache) = make_service(&fake, clock).await;
    let root = temp_dir("download");
    let dest = root.join("track.mp3");
    let progress = Arc::new(Mutex::new(Vec::<FileDownloadProgress>::new()));
    let sink = Arc::clone(&progress);

    let request = TelegramDownloadRequest {
        download_id: "dl-1".to_string(),
        peer_id: PEER.to_string(),
        message_id: MSG,
        dest_path: dest.to_string_lossy().into_owned(),
        expected_size: Some(300_000),
    };
    let result = service
        .run_download(request, move |item| lock(&sink).push(item))
        .await
        .unwrap();
    assert_eq!(PathBuf::from(&result.path), std::fs::canonicalize(&dest).unwrap());
    assert_eq!(result.size, 300_000);
    assert!(!result.resumed);
    assert_eq!(std::fs::read(&dest).unwrap(), data);
    assert!(!crate::file_download::part_path_for(&dest).exists());

    let events = lock(&progress).clone();
    assert!(!events.is_empty());
    assert!(events.iter().any(|event| matches!(
        event,
        FileDownloadProgress::Downloading {
            download_id,
            total: Some(300_000),
            ..
        } if download_id == "dl-1"
    )));
    let last = events.last().unwrap();
    assert_eq!(
        last,
        &FileDownloadProgress::Verifying {
            download_id: "dl-1".to_string(),
            downloaded: 300_000,
            total: Some(300_000),
        }
    );

    // Validation reuses file_download barriers: traversal, size mismatch and
    // existing destination are rejected before writing.
    let traversal = TelegramDownloadRequest {
        download_id: "dl-bad".to_string(),
        peer_id: PEER.to_string(),
        message_id: MSG,
        dest_path: root.join("..").join("escape.mp3").to_string_lossy().into_owned(),
        expected_size: None,
    };
    let err = service.run_download(traversal, |_| {}).await.unwrap_err();
    assert_eq!(err.code(), "invalid_path");

    let mismatch = TelegramDownloadRequest {
        download_id: "dl-size".to_string(),
        peer_id: PEER.to_string(),
        message_id: MSG,
        dest_path: root.join("mismatch.mp3").to_string_lossy().into_owned(),
        expected_size: Some(123),
    };
    let err = service.run_download(mismatch, |_| {}).await.unwrap_err();
    assert_eq!(err.code(), "size_mismatch");

    std::fs::write(&dest, b"existing").unwrap();
    let exists = TelegramDownloadRequest {
        download_id: "dl-exists".to_string(),
        peer_id: PEER.to_string(),
        message_id: MSG,
        dest_path: dest.to_string_lossy().into_owned(),
        expected_size: None,
    };
    let err = service.run_download(exists, |_| {}).await.unwrap_err();
    assert_eq!(err.code(), "already_exists");
    let _ = root;
}

#[tokio::test]
async fn transfer_download_resumes_from_persisted_cache_after_restart() {
    let data = pattern_bytes(300_000, 23);
    let fake1 = FakeTransferTransport::new(data.clone());
    fake1.push_failure(2 * CHUNK, FakeFailure::Fatal);
    let (_clock_slot, clock) = manual_clock(1_000);
    let cache_root = temp_dir("resume_cache");
    let service1 = TransferService::start(Arc::new(fake1.clone()), cache_root.clone(), clock.clone())
        .await
        .unwrap();
    let root = temp_dir("resume_dest");
    let dest = root.join("resume.mp3");
    let request = TelegramDownloadRequest {
        download_id: "dl-resume".to_string(),
        peer_id: PEER.to_string(),
        message_id: MSG,
        dest_path: dest.to_string_lossy().into_owned(),
        expected_size: Some(300_000),
    };
    let err = service1.run_download(request.clone(), |_| {}).await.unwrap_err();
    assert_eq!(err.code(), "transfer_failed");
    assert!(!dest.exists());
    let key = transfer_file_key(PEER, MSG);
    assert!(service1.chunk_cached(&key, 0));
    assert!(service1.chunk_cached(&key, 1));
    assert!(!service1.chunk_cached(&key, 2));
    assert_eq!(fake1.upload_requests().len(), 3);
    drop(service1);

    let fake2 = FakeTransferTransport::new(data.clone());
    let service2 = TransferService::start(Arc::new(fake2.clone()), cache_root, clock)
        .await
        .unwrap();
    let result = service2.run_download(request, |_| {}).await.unwrap();
    assert!(result.resumed);
    assert_eq!(std::fs::read(&dest).unwrap(), data);
    let requests = fake2.upload_requests();
    assert_eq!(requests.len(), 1, "only the missing chunk is fetched");
    assert_eq!(requests[0].offset, 2 * CHUNK);
    let _ = root;
}

#[tokio::test]
async fn transfer_download_pause_resume_and_cancel_are_controlled_by_id() {
    // 8 chunks = 1 MiB -> free media-only DC allows 4 connections per batch.
    let data = pattern_bytes(MB as usize, 29);
    let fake = FakeTransferTransport::new(data.clone());
    fake.close_gate();
    let (_clock_slot, clock) = manual_clock(1_000);
    let (service, _cache) = make_service(&fake, clock).await;
    let root = temp_dir("pause");
    let dest = root.join("paused.mp3");
    let progress = Arc::new(Mutex::new(Vec::<FileDownloadProgress>::new()));
    let sink = Arc::clone(&progress);
    let svc = Arc::new(service);
    let request = TelegramDownloadRequest {
        download_id: "dl-pause".to_string(),
        peer_id: PEER.to_string(),
        message_id: MSG,
        dest_path: dest.to_string_lossy().into_owned(),
        expected_size: None,
    };
    let run = {
        let svc = Arc::clone(&svc);
        tokio::spawn(async move {
            svc.run_download(request, move |item| lock(&sink).push(item))
                .await
        })
    };
    // AIMD starts at 2 connections, so the first batch is 2 chunks.
    wait_until(|| fake.upload_requests().len() == 2).await;
    svc.pause_download("dl-pause").unwrap();
    fake.open_gate();
    wait_until(|| {
        lock(&progress)
            .iter()
            .any(|p| matches!(p, FileDownloadProgress::Downloading { paused: true, .. }))
    })
    .await;
    assert_eq!(fake.upload_requests().len(), 2, "paused before next batch");
    assert!(!run.is_finished());
    svc.resume_download("dl-pause").unwrap();
    let result = run.await.unwrap().unwrap();
    assert_eq!(result.size, MB);
    assert_eq!(std::fs::read(&dest).unwrap(), data);
    assert_eq!(fake.upload_requests().len(), 8, "all chunks fetched once");

    // Cancel while the first batch is in flight: no final file is published.
    let fake_cancel = FakeTransferTransport::new(pattern_bytes(MB as usize, 31));
    fake_cancel.close_gate();
    let (_clock2, clock2) = manual_clock(1_000);
    let (cancel_service, _cache2) = make_service(&fake_cancel, clock2).await;
    let cancel_service = Arc::new(cancel_service);
    let cancel_dest = root.join("cancelled.mp3");
    let request = TelegramDownloadRequest {
        download_id: "dl-cancel".to_string(),
        peer_id: PEER.to_string(),
        message_id: MSG,
        dest_path: cancel_dest.to_string_lossy().into_owned(),
        expected_size: None,
    };
    let run = {
        let svc = Arc::clone(&cancel_service);
        tokio::spawn(async move { svc.run_download(request, |_| {}).await })
    };
    wait_until(|| fake_cancel.upload_requests().len() == 2).await;
    cancel_service.cancel_download("dl-cancel").unwrap();
    fake_cancel.open_gate();
    let err = run.await.unwrap().unwrap_err();
    assert_eq!(err.code(), "cancelled");
    assert!(!cancel_dest.exists());
    assert_eq!(
        cancel_service
            .pause_download("missing")
            .unwrap_err()
            .code(),
        "unknown_download"
    );
}

#[tokio::test]
async fn transfer_manager_is_lazy_reuses_transport_and_resets() {
    let fake = FakeTransferTransport::new(pattern_bytes(1024, 41));
    let calls = Arc::new(AtomicUsize::new(0));
    let cache_root = temp_dir("manager_cache");
    let (_clock_slot, clock) = manual_clock(1_000);
    let factory_fake = fake.clone();
    let factory_calls = Arc::clone(&calls);
    let manager = TelegramTransferService::<FakeTransferTransport>::new(
        cache_root,
        move |_config, _session| {
            factory_calls.fetch_add(1, Ordering::SeqCst);
            Ok(factory_fake.clone())
        },
        clock,
    );
    assert!(manager.current().await.is_none());
    let config = TelegramConfig::test_enabled();
    let session = Arc::new(FileSession::fresh(temp_dir("manager_session").join("session.json")));

    let first = manager.ensure(&config, session.clone()).await.unwrap();
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    assert_eq!(fake.premium_calls(), 1);
    let meta = first.prepare_transfer(PEER, MSG).await.unwrap();
    assert_eq!(meta.size, 1024);
    let second = manager.ensure(&config, session.clone()).await.unwrap();
    assert!(Arc::ptr_eq(&first, &second));
    assert_eq!(calls.load(Ordering::SeqCst), 1);

    manager.reset().await;
    assert!(manager.current().await.is_none());
    let third = manager.ensure(&config, session).await.unwrap();
    assert_eq!(calls.load(Ordering::SeqCst), 2);
    assert!(!Arc::ptr_eq(&first, &third));
}

// --- Real grammers transport helpers (pure, no network) ---

fn json_string(value: &str) -> tl::enums::Jsonvalue {
    tl::enums::Jsonvalue::JsonString(tl::types::JsonString {
        value: value.to_string(),
    })
}

fn json_object(entries: Vec<(&str, tl::enums::Jsonvalue)>) -> tl::enums::Jsonvalue {
    tl::enums::Jsonvalue::JsonObject(tl::types::JsonObject {
        value: entries
            .into_iter()
            .map(|(key, value)| {
                tl::enums::JsonobjectValue::JsonObjectValue(tl::types::JsonObjectValue {
                    key: key.to_string(),
                    value,
                })
            })
            .collect(),
    })
}

fn json_number(value: f64) -> tl::enums::Jsonvalue {
    tl::enums::Jsonvalue::JsonNumber(tl::types::JsonNumber { value })
}

fn json_bool(value: bool) -> tl::enums::Jsonvalue {
    tl::enums::Jsonvalue::JsonBool(tl::types::JsonBool { value })
}

#[test]
fn jsonvalue_conversion_feeds_runtime_limits_parser() {
    let app_config = json_object(vec![(
        "appConfig",
        json_object(vec![
            (
                "small_queue_max_active_operations_count",
                json_number(7.0),
            ),
            (
                "large_queue_max_active_operations_count",
                json_number(3.0),
            ),
            (
                "upload_premium_speedup_notify_period",
                json_string("111"),
            ),
            ("flag", json_bool(true)),
            (
                "list",
                tl::enums::Jsonvalue::JsonArray(tl::types::JsonArray {
                    value: vec![tl::enums::Jsonvalue::JsonNull],
                }),
            ),
        ]),
    )]);
    let json = jsonvalue_to_json_string(&app_config).expect("conversion");
    let parsed: serde_json::Value = serde_json::from_str(&json).unwrap();
    assert_eq!(parsed["appConfig"]["small_queue_max_active_operations_count"], 7);
    assert_eq!(parsed["appConfig"]["flag"], true);
    assert!(parsed["appConfig"]["list"][0].is_null());
    assert!(parsed["appConfig"]["list"].is_array());

    let limits = RuntimeLimits::from_app_config_json(&json);
    assert_eq!(limits.small_queue_max_active, 7);
    assert_eq!(limits.large_queue_max_active, 3);
    assert_eq!(limits.premium_speedup_notify_period_secs, 111);

    let missing = jsonvalue_to_json_string(&tl::enums::Jsonvalue::JsonNull).unwrap();
    assert_eq!(missing, "null");
    assert_eq!(
        RuntimeLimits::from_app_config_json(&missing),
        RuntimeLimits::default()
    );
}

#[test]
fn dc_options_map_from_tl_and_filter_cdn_and_tcpo() {
    let opt = |id: i32, addr: &str, port: i32, media_only: bool, cdn: bool, tcpo_only: bool| {
        tl::enums::DcOption::Option(tl::types::DcOption {
            ipv6: false,
            media_only,
            tcpo_only,
            cdn,
            r#static: true,
            this_port_only: false,
            id,
            ip_address: addr.to_string(),
            port,
            secret: None,
        })
    };
    let options = vec![
        opt(2, "149.154.167.50", 443, false, false, false),
        opt(2, "149.154.167.51", 443, true, false, false),
        opt(203, "91.105.192.100", 443, false, true, false),
        opt(4, "149.154.167.91", 443, false, false, true),
    ];
    let json = dc_options_json_from_tl(&options);
    let parsed = super::super::scheduler::parse_dc_options_json(&json);
    assert_eq!(parsed.len(), 2);
    let media = parsed.iter().find(|d| d.id == 2 && d.media_only).unwrap();
    assert_eq!(media.address, "149.154.167.51");
    assert_eq!(media.port, 443);
    assert!(media.is_static);
    assert_eq!(parsed.iter().find(|d| d.id == 2 && !d.media_only).unwrap().address, "149.154.167.50");
    assert!(parsed.iter().all(|d| d.id != 203 && d.id != 4));
}

fn rpc_err(code: i32, name: &str, value: Option<u32>) -> InvocationError {
    InvocationError::Rpc(grammers_client::sender::RpcError {
        code,
        name: name.to_string(),
        value,
        caused_by: None,
    })
}

#[test]
fn upload_and_cdn_rpc_errors_map_to_scheduler_variants() {
    assert_eq!(
        map_upload_invocation_error(rpc_err(420, "FLOOD_WAIT", Some(12))),
        UploadError::FloodWait { seconds: 12 }
    );
    assert_eq!(
        map_upload_invocation_error(rpc_err(420, "FLOOD_PREMIUM_WAIT", Some(30))),
        UploadError::PremiumFloodWait { seconds: 30 }
    );
    assert_eq!(
        map_upload_invocation_error(rpc_err(303, "FILE_MIGRATE", Some(4))),
        UploadError::FileMigrate { dc_id: 4 }
    );
    assert_eq!(
        map_upload_invocation_error(rpc_err(400, "FILE_REFERENCE_EXPIRED", None)),
        UploadError::FileReferenceExpired
    );
    assert_eq!(
        map_upload_invocation_error(rpc_err(400, "FILE_REFERENCE_INVALID", None)),
        UploadError::FileReferenceInvalid
    );
    assert_eq!(
        map_upload_invocation_error(rpc_err(500, "INTERNAL", None)),
        UploadError::Retryable
    );
    assert_eq!(
        map_upload_invocation_error(rpc_err(400, "LIMIT_INVALID", None)),
        UploadError::Fatal
    );
    assert_eq!(
        map_upload_invocation_error(InvocationError::Dropped("network")),
        UploadError::Retryable
    );

    assert_eq!(
        map_cdn_invocation_error(rpc_err(400, "FILE_TOKEN_INVALID", None)),
        CdnTransportError::FileTokenInvalid
    );
    assert_eq!(
        map_cdn_invocation_error(rpc_err(400, "REQUEST_TOKEN_INVALID", None)),
        CdnTransportError::RequestTokenInvalid
    );
    assert_eq!(
        map_cdn_invocation_error(rpc_err(420, "FLOOD_WAIT", Some(5))),
        CdnTransportError::Retryable
    );
    assert_eq!(
        map_cdn_invocation_error(InvocationError::Dropped("x")),
        CdnTransportError::Retryable
    );
    assert_eq!(
        map_cdn_invocation_error(rpc_err(400, "OTHER", None)),
        CdnTransportError::Fatal
    );
}

#[test]
fn cdn_redirect_tl_mapping_validates_key_and_iv() {
    let redirect = tl::types::upload::FileCdnRedirect {
        dc_id: 203,
        file_token: vec![1, 2, 3],
        encryption_key: vec![0x11; 32],
        encryption_iv: vec![0x22; 16],
        file_hashes: vec![tl::enums::FileHash::Hash(tl::types::FileHash {
            offset: 0,
            limit: 131072,
            hash: vec![0x33; 32],
        })],
    };
    let mapped = cdn_redirect_from_tl(redirect).expect("valid redirect");
    assert_eq!(mapped.dc_id, 203);
    assert_eq!(mapped.file_token, vec![1, 2, 3]);
    assert_eq!(mapped.encryption_key, [0x11; 32]);
    assert_eq!(mapped.encryption_iv, [0x22; 16]);
    assert_eq!(mapped.file_hashes.len(), 1);
    assert_eq!(mapped.file_hashes[0].offset, 0);
    assert_eq!(mapped.file_hashes[0].limit, 131072);
    assert_eq!(mapped.file_hashes[0].hash, vec![0x33; 32]);

    let bad = tl::types::upload::FileCdnRedirect {
        dc_id: 203,
        file_token: Vec::new(),
        encryption_key: vec![0u8; 31],
        encryption_iv: vec![0u8; 16],
        file_hashes: Vec::new(),
    };
    assert!(cdn_redirect_from_tl(bad).is_err());
}

#[test]
fn document_metadata_extracts_audio_fields_and_bitrate() {
    let attributes = vec![
        tl::enums::DocumentAttribute::Audio(tl::types::DocumentAttributeAudio {
            voice: false,
            duration: 200,
            title: Some("Song".to_string()),
            performer: Some("Artist".to_string()),
            waveform: None,
        }),
        tl::enums::DocumentAttribute::Filename(tl::types::DocumentAttributeFilename {
            file_name: "song.mp3".to_string(),
        }),
    ];
    let document = tl::types::Document {
        id: 55,
        access_hash: 66,
        file_reference: vec![7, 8],
        date: 0,
        mime_type: "audio/mpeg".to_string(),
        size: 4_000_000,
        thumbs: None,
        video_thumbs: None,
        dc_id: 2,
        attributes,
    };
    let meta = metadata_from_tl_document(&document).expect("document metadata");
    assert_eq!(
        meta.reference,
        FileReference {
            document_id: 55,
            access_hash: 66,
            file_reference: vec![7, 8],
            dc_id: 2,
        }
    );
    assert_eq!(meta.file_name, "song.mp3");
    assert_eq!(meta.mime_type, "audio/mpeg");
    assert_eq!(meta.size, 4_000_000);
    assert_eq!(meta.duration_secs, 200);
    assert_eq!(meta.bitrate_bps, 4_000_000 * 8 / 200);
    let _ = (BULK_PART_SIZE_BYTES, TransferRequest {
        file_key: String::new(),
        dc_id: 0,
        offset: 0,
        limit: 0,
        priority: Priority::P0,
        kind: RequestKind::Stream,
        file_bitrate_bps: 0,
        file_size: 0,
    });
    let _ = FileDownloadResult {
        path: String::new(),
        size: 0,
        resumed: false,
    };
    let _ = Duration::from_millis(1);
}
