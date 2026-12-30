use std::sync::Arc;
use std::time::Duration;

use md5::{Digest, Md5};

use super::super::*;
use crate::file_upload::tests::{fast_tuning, FakeTransport};
use crate::file_upload::MIN_CHUNK_SIZE;
use crate::telegram::transfer::tests::{
    manual_clock, pattern_bytes, temp_dir, FakeTransferTransport,
};

pub(super) const PEER: i64 = 12345;
pub(super) const MSG: i32 = 77;

pub(super) fn data_of(size: usize) -> Vec<u8> {
    pattern_bytes(size, 0)
}

pub(super) fn md5_hex(data: &[u8]) -> String {
    let digest = Md5::digest(data);
    let mut out = String::with_capacity(32);
    for byte in digest {
        use std::fmt::Write as _;
        let _ = write!(out, "{byte:02x}");
    }
    out
}

pub(super) fn copy_request(copy_id: &str) -> TelegramCopyRequest {
    TelegramCopyRequest {
        copy_id: copy_id.to_string(),
        account_id: "user@example.com".to_string(),
        peer_id: PEER.to_string(),
        message_id: MSG,
        manifest_message_id: None,
        parent_id: "folder-1".to_string(),
        token: "tok".to_string(),
        conflict_action: TelegramCopyConflictAction::Ask,
        replace_file_id: None,
        effective_file_name: None,
        chunk_size: MIN_CHUNK_SIZE,
    }
}

pub(super) fn song_key() -> CopySessionKey {
    CopySessionKey::new("user@example.com", PEER, MSG, "folder-1", "song.mp3", None)
}

pub(super) struct Fixture {
    pub(super) fake: FakeTransferTransport,
    pub(super) service: Arc<TransferService<FakeTransferTransport>>,
    pub(super) clock: ClockFn,
    pub(super) clock_slot: Arc<std::sync::atomic::AtomicU64>,
    pub(super) cache_root: std::path::PathBuf,
}

impl Fixture {
    pub(super) async fn new(data: &[u8], tag: &str) -> Self {
        let cache_root = temp_dir(tag);
        let fake = FakeTransferTransport::new(data.to_vec());
        let (clock_slot, clock) = manual_clock(100_000);
        let service = Self::service_for(&fake, &cache_root, &clock).await;
        Self {
            fake,
            service,
            clock,
            clock_slot,
            cache_root,
        }
    }

    pub(super) async fn service_for(
        fake: &FakeTransferTransport,
        cache_root: &std::path::Path,
        clock: &ClockFn,
    ) -> Arc<TransferService<FakeTransferTransport>> {
        // Start directly (not through `make_service`) so a restarted fixture
        // can reopen the same sparse cache directory.
        let service = TransferService::start(
            Arc::new(fake.clone()),
            cache_root.to_path_buf(),
            Arc::clone(clock),
        )
        .await
        .expect("transfer service start");
        let service = Arc::new(service);
        service.start_worker();
        service
    }

    pub(super) fn shutdown(self) {
        self.service.shutdown();
    }
}

pub(super) fn disk_copy_tuning() -> CopyTuning {
    CopyTuning {
        ram_threshold_bytes: 0,
    }
}

pub(super) async fn run_copy(
    service: Arc<TransferService<FakeTransferTransport>>,
    drive: &FakeTransport,
    store: &CopySessionStore,
    clock: &ClockFn,
    request: TelegramCopyRequest,
) -> (
    Result<TelegramCopyOutcome, TelegramCopyError>,
    Vec<UploadProgress>,
) {
    let mut events = Vec::new();
    let result = run_copy_with_tuning(
        service,
        drive,
        None,
        store,
        request,
        &mut |event| events.push(event),
        &fast_tuning(),
        clock,
    )
    .await;
    (result, events)
}

/// Forces the persistent disk sparse-cache path (used by the pre-existing
/// cache-reuse tests; the production threshold is always 2 GiB per file).
pub(super) async fn run_copy_disk(
    service: Arc<TransferService<FakeTransferTransport>>,
    drive: &FakeTransport,
    store: &CopySessionStore,
    clock: &ClockFn,
    request: TelegramCopyRequest,
) -> (
    Result<TelegramCopyOutcome, TelegramCopyError>,
    Vec<UploadProgress>,
) {
    let mut events = Vec::new();
    let result = run_copy_with_tunings(
        service,
        drive,
        None,
        store,
        request,
        &mut |event| events.push(event),
        &fast_tuning(),
        &disk_copy_tuning(),
        clock,
    )
    .await;
    (result, events)
}

pub(super) async fn inspect_copy_disk(
    service: &TransferService<FakeTransferTransport>,
    drive: &FakeTransport,
    request: &TelegramCopyInspectRequest,
) -> Result<TelegramCopyConflictInfo, TelegramCopyError> {
    super::super::source::inspect_copy_with_tuning(
        service,
        drive,
        request,
        &disk_copy_tuning(),
    )
    .await
}

pub(super) async fn wait_for<F: FnMut() -> bool>(mut condition: F) {
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            if condition() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("condition not reached in time");
}

pub(super) fn child(
    id: &str,
    name: &str,
    mime: &str,
    size: Option<u64>,
    md5: Option<&str>,
    modified: Option<&str>,
) -> DriveChildEntry {
    DriveChildEntry {
        id: id.to_string(),
        name: name.to_string(),
        mime_type: mime.to_string(),
        size,
        md5_checksum: md5.map(str::to_string),
        modified_time: modified.map(str::to_string),
    }
}
