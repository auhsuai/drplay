use std::collections::VecDeque;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use md5::{Digest, Md5};
use tokio::sync::Semaphore;

use super::super::*;
use crate::telegram::transfer::tests::{manual_clock, temp_dir};

pub(super) fn data_of(size: usize) -> Vec<u8> {
    (0..size)
        .map(|i| (0x11u8).wrapping_add((i % 251) as u8))
        .collect()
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

pub(super) fn metadata(size: u64) -> DriveFileMetadata {
    DriveFileMetadata {
        file_id: "drive-file".to_string(),
        name: "song.mp3".to_string(),
        size,
        mime_type: "audio/mpeg".to_string(),
    }
}

pub(super) fn request(copy_id: &str) -> DriveTelegramCopyRequest {
    DriveTelegramCopyRequest {
        copy_id: copy_id.to_string(),
        account_id: "User@Example.com".to_string(),
        file_id: "drive-file".to_string(),
        resource_key: Some("rk-1".to_string()),
        peer_id: "self".to_string(),
        topic_id: None,
        token: "tok-secret-not-a-real-credential".to_string(),
    }
}

pub(super) fn fast_tuning() -> DriveTelegramCopyTuning {
    DriveTelegramCopyTuning {
        max_attempts: 3,
        max_flood_waits: 2,
        backoff_base_ms: 0,
        backoff_max_ms: 0,
        progress_min_interval_ms: 0,
        ..DriveTelegramCopyTuning::default()
    }
}

pub(super) fn split_tuning(max_single: u64, chunk: u64) -> DriveTelegramCopyTuning {
    DriveTelegramCopyTuning {
        max_single_file_bytes: max_single,
        split_chunk_bytes: chunk,
        ..fast_tuning()
    }
}

pub(super) fn session_key(copy_id: &str) -> DriveTelegramSessionKey {
    DriveTelegramSessionKey::new("User@Example.com", copy_id)
}

pub(super) fn now_ms() -> u64 {
    50_000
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

#[derive(Default)]
pub(super) struct FakeSleeper {
    pub(super) sleeps: Mutex<Vec<Duration>>,
}

impl CopySleeper for FakeSleeper {
    fn sleep<'a>(&'a self, duration: Duration) -> BoxCopyFut<'a, ()> {
        self.sleeps.lock().unwrap().push(duration);
        Box::pin(async {})
    }
}

pub(super) struct FakeDrive {
    meta: DriveFileMetadata,
    data: Vec<u8>,
    pub(super) metadata_calls: AtomicUsize,
    pub(super) range_calls: Mutex<Vec<(u64, u32)>>,
    pub(super) metadata_errors: Mutex<VecDeque<DriveTelegramCopyError>>,
    pub(super) range_errors: Mutex<VecDeque<DriveTelegramCopyError>>,
    pub(super) resource_keys: Mutex<Vec<Option<String>>>,
}

impl FakeDrive {
    pub(super) fn new(data: Vec<u8>) -> Self {
        Self {
            meta: metadata(data.len() as u64),
            data,
            metadata_calls: AtomicUsize::new(0),
            range_calls: Mutex::new(Vec::new()),
            metadata_errors: Mutex::new(VecDeque::new()),
            range_errors: Mutex::new(VecDeque::new()),
            resource_keys: Mutex::new(Vec::new()),
        }
    }

    pub(super) fn with_metadata(mut self, meta: DriveFileMetadata) -> Self {
        self.meta = meta;
        self
    }
}

impl DriveMediaSource for FakeDrive {
    fn fetch_metadata<'a>(
        &'a self,
        _file_id: &'a str,
        resource_key: Option<&'a str>,
    ) -> BoxCopyFut<'a, Result<DriveFileMetadata, DriveTelegramCopyError>> {
        self.metadata_calls.fetch_add(1, Ordering::SeqCst);
        self.resource_keys
            .lock()
            .unwrap()
            .push(resource_key.map(str::to_string));
        let scripted = self.metadata_errors.lock().unwrap().pop_front();
        Box::pin(async move {
            if let Some(error) = scripted {
                return Err(error);
            }
            Ok(self.meta.clone())
        })
    }

    fn read_range<'a>(
        &'a self,
        _file_id: &'a str,
        _resource_key: Option<&'a str>,
        offset: u64,
        len: u32,
    ) -> BoxCopyFut<'a, Result<Vec<u8>, DriveTelegramCopyError>> {
        self.range_calls.lock().unwrap().push((offset, len));
        let scripted = self.range_errors.lock().unwrap().pop_front();
        Box::pin(async move {
            if let Some(error) = scripted {
                return Err(error);
            }
            let start = usize::try_from(offset).expect("offset");
            let len_usize = usize::try_from(len).expect("len");
            let end = start.saturating_add(len_usize).min(self.data.len());
            if start >= self.data.len() {
                return Ok(Vec::new());
            }
            Ok(self.data[start..end].to_vec())
        })
    }
}

pub(super) type UploadedPart = (i64, i32, i32, bool, usize);

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct SendCall {
    pub(super) target: TelegramTarget,
    pub(super) file_name: String,
    pub(super) mime_type: String,
    pub(super) upload: UploadedFileRef,
    pub(super) random_id: i64,
}

pub(super) struct FakeSender {
    pub(super) check_calls: AtomicUsize,
    pub(super) check_errors: Mutex<VecDeque<DriveTelegramCopyError>>,
    pub(super) upload_attempts: AtomicUsize,
    pub(super) upload_errors: Mutex<VecDeque<DriveTelegramCopyError>>,
    pub(super) uploaded_parts: Mutex<Vec<UploadedPart>>,
    pub(super) send_attempts: AtomicUsize,
    pub(super) send_errors: Mutex<VecDeque<DriveTelegramCopyError>>,
    pub(super) send_calls: Mutex<Vec<SendCall>>,
    pub(super) message_id: i32,
    pub(super) message_id_sequence: Mutex<VecDeque<i32>>,
    pub(super) fail_send_file: Mutex<Option<String>>,
    pub(super) recorded_upload_bytes: Mutex<Vec<(i64, i32, Vec<u8>)>>,
    pub(super) gate: Mutex<Option<Arc<Semaphore>>>,
    pub(super) arrived: AtomicUsize,
}

impl FakeSender {
    pub(super) fn new() -> Self {
        Self {
            check_calls: AtomicUsize::new(0),
            check_errors: Mutex::new(VecDeque::new()),
            upload_attempts: AtomicUsize::new(0),
            upload_errors: Mutex::new(VecDeque::new()),
            uploaded_parts: Mutex::new(Vec::new()),
            send_attempts: AtomicUsize::new(0),
            send_errors: Mutex::new(VecDeque::new()),
            send_calls: Mutex::new(Vec::new()),
            message_id: 9001,
            message_id_sequence: Mutex::new(VecDeque::new()),
            fail_send_file: Mutex::new(None),
            recorded_upload_bytes: Mutex::new(Vec::new()),
            gate: Mutex::new(None),
            arrived: AtomicUsize::new(0),
        }
    }

    pub(super) fn hold_next_upload(&self, gate: Arc<Semaphore>) {
        *self.gate.lock().unwrap() = Some(gate);
    }

    pub(super) fn set_next_message_ids(&self, ids: &[i32]) {
        let mut queue = self.message_id_sequence.lock().unwrap();
        queue.clear();
        queue.extend(ids.iter().copied());
    }

    pub(super) fn fail_send_for_file(&self, file_name: &str) {
        *self.fail_send_file.lock().unwrap() = Some(file_name.to_string());
    }

    pub(super) fn clear_fail_send(&self) {
        *self.fail_send_file.lock().unwrap() = None;
    }

    /// Concatenated uploaded bytes for one Telegram upload file id.
    pub(super) fn uploaded_bytes_for(&self, file_id: i64) -> Option<Vec<u8>> {
        let recorded = self.recorded_upload_bytes.lock().unwrap();
        let mut parts: Vec<&(i64, i32, Vec<u8>)> = recorded
            .iter()
            .filter(|(id, _, _)| *id == file_id)
            .collect();
        if parts.is_empty() {
            return None;
        }
        parts.sort_by_key(|(_, part, _)| *part);
        let mut out = Vec::new();
        for (_, _, bytes) in parts {
            out.extend_from_slice(bytes);
        }
        Some(out)
    }
}

impl TelegramMediaSender for FakeSender {
    fn check_target<'a>(
        &'a self,
        _target: &'a TelegramTarget,
    ) -> BoxCopyFut<'a, Result<(), DriveTelegramCopyError>> {
        self.check_calls.fetch_add(1, Ordering::SeqCst);
        let scripted = self.check_errors.lock().unwrap().pop_front();
        Box::pin(async move {
            if let Some(error) = scripted {
                return Err(error);
            }
            Ok(())
        })
    }

    fn upload_part<'a>(
        &'a self,
        file_id: i64,
        part: i32,
        total_parts: i32,
        big_file: bool,
        bytes: Vec<u8>,
    ) -> BoxCopyFut<'a, Result<(), DriveTelegramCopyError>> {
        self.upload_attempts.fetch_add(1, Ordering::SeqCst);
        self.arrived.fetch_add(1, Ordering::SeqCst);
        let scripted = self.upload_errors.lock().unwrap().pop_front();
        let gate = self.gate.lock().unwrap().take();
        let len = bytes.len();
        Box::pin(async move {
            if let Some(gate) = gate {
                let _permit = gate.acquire().await.expect("gate");
            }
            if let Some(error) = scripted {
                return Err(error);
            }
            if len <= 64 * 1024 {
                self.recorded_upload_bytes
                    .lock()
                    .unwrap()
                    .push((file_id, part, bytes));
            }
            self.uploaded_parts
                .lock()
                .unwrap()
                .push((file_id, part, total_parts, big_file, len));
            Ok(())
        })
    }

    fn send_document<'a>(
        &'a self,
        target: &'a TelegramTarget,
        file_name: &'a str,
        mime_type: &'a str,
        upload: UploadedFileRef,
        random_id: i64,
    ) -> BoxCopyFut<'a, Result<i32, DriveTelegramCopyError>> {
        self.send_attempts.fetch_add(1, Ordering::SeqCst);
        let scripted = self.send_errors.lock().unwrap().pop_front();
        self.send_calls.lock().unwrap().push(SendCall {
            target: target.clone(),
            file_name: file_name.to_string(),
            mime_type: mime_type.to_string(),
            upload,
            random_id,
        });
        let message_id = self.message_id;
        let fail_file = self.fail_send_file.lock().unwrap().clone();
        let sent_name = file_name.to_string();
        Box::pin(async move {
            if fail_file.as_deref() == Some(sent_name.as_str()) {
                return Err(DriveTelegramCopyError::TelegramRpc {
                    name: "TEST_SEND_FAIL".to_string(),
                });
            }
            if let Some(error) = scripted {
                return Err(error);
            }
            if let Some(id) = self.message_id_sequence.lock().unwrap().pop_front() {
                return Ok(id);
            }
            Ok(message_id)
        })
    }
}

pub(super) struct Fixture {
    pub(super) drive: FakeDrive,
    pub(super) sender: FakeSender,
    pub(super) sleeper: FakeSleeper,
    pub(super) store: DriveTelegramSessionStore,
    pub(super) clock: crate::telegram::transfer::ClockFn,
}

impl Fixture {
    pub(super) fn new(data: Vec<u8>, tag: &str) -> Self {
        let store_root = temp_dir(&format!("drive_to_tg_{tag}"));
        let store = DriveTelegramSessionStore::new(store_root);
        let (_clock_slot, clock) = manual_clock(now_ms());
        Self {
            drive: FakeDrive::new(data),
            sender: FakeSender::new(),
            sleeper: FakeSleeper::default(),
            store,
            clock,
        }
    }

    pub(super) async fn run(
        &self,
        request: DriveTelegramCopyRequest,
        tuning: &DriveTelegramCopyTuning,
    ) -> (
        Result<DriveTelegramCopyOutcome, DriveTelegramCopyError>,
        Vec<DriveTelegramCopyProgress>,
    ) {
        let mut events = Vec::new();
        let result = run_drive_telegram_copy(
            &self.drive,
            &self.sender,
            &self.store,
            request,
            &mut |event| events.push(event),
            tuning,
            &self.sleeper,
            &self.clock,
        )
        .await;
        (result, events)
    }
}
