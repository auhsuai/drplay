//! Copy engine: validate source + target, stream Drive ranges into Telegram
//! upload parts, retry/flood-wait with pause/cancel, persist session state, send
//! the document into the target chat/topic and return the real message id.
//!
//! Files up to `MAX_PHASE1_FILE_BYTES` keep the phase 1 path: one document
//! named after the source, no hashing, no manifest. Larger files are split by
//! byte into ~1800 MiB parts (`<name>.001`, `.002`, ...), hashed in a bounded
//! memory pre-pass, uploaded as separate documents with a session checkpoint
//! after each part, and finished by uploading a manifest JSON document last.

use std::future::Future;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::{Duration, Instant};

use md5::Md5;
use rand::Rng;
use sha2::{Digest, Sha256};

use crate::file_upload::{release, try_register, UploadControl};

use super::drive::is_valid_drive_file_id;
use super::grammers_sender::parse_target_peer;
use super::manifest::{
    build_manifest, hex_encode, manifest_file_name, DriveTelegramCopyManifest, ManifestPart,
};
use super::session::{
    DriveTelegramSessionKey, DriveTelegramSessionStore, PersistedDriveTelegramCopyStatus,
    PersistedDriveTelegramPart, PersistedDriveTelegramSession,
};
use super::types::{
    backoff_delay_ms, flood_wait_duration, is_big_file, plan_parts, plan_split_parts_with_chunk,
    Clock, CopySleeper, DriveFileMetadata, DriveMediaSource, DriveTelegramCopyError,
    DriveTelegramCopyOutcome, DriveTelegramCopyProgress, DriveTelegramCopyRequest,
    DriveTelegramCopyTuning, SplitPartSpec, TelegramMediaSender, TelegramTarget, UploadedFileRef,
    MANIFEST_MIME_TYPE, MAX_PHASE1_FILE_BYTES, TELEGRAM_UPLOAD_PART_BYTES,
};

const PAUSE_POLL_INTERVAL: Duration = Duration::from_millis(250);
const PROGRESS_PERCENT_STEP: u8 = 1;
const SHA256_HEX_LEN: usize = 64;

struct RegistrationGuard {
    copy_id: String,
}

impl Drop for RegistrationGuard {
    fn drop(&mut self) {
        release(&self.copy_id);
    }
}

fn random_nonzero_i64() -> i64 {
    let mut rng = rand::thread_rng();
    loop {
        let value = rng.gen::<i64>();
        if value != 0 {
            return value;
        }
    }
}

fn percent_of(uploaded: u64, total: u64) -> u8 {
    if total == 0 {
        return 0;
    }
    ((uploaded as u128 * 100) / (total as u128)).min(100) as u8
}

fn check_cancelled(control: &Arc<UploadControl>) -> Result<(), DriveTelegramCopyError> {
    if control.cancelled.load(Ordering::SeqCst) {
        Err(DriveTelegramCopyError::Cancelled)
    } else {
        Ok(())
    }
}

/// Sleep for `duration`, waking early only on cancel (pause does not shorten a
/// flood wait; it only pauses between parts). The first sleep receives the
/// exact duration so a server-requested wait is never shortened.
async fn wait_with_cancel(
    control: &Arc<UploadControl>,
    sleeper: &dyn CopySleeper,
    duration: Duration,
) -> Result<(), DriveTelegramCopyError> {
    check_cancelled(control)?;
    if duration.is_zero() {
        return Ok(());
    }
    let start = Instant::now();
    let mut sleep_duration = duration;
    loop {
        check_cancelled(control)?;
        let notified = control.notify.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        tokio::select! {
            biased;
            _ = &mut notified => {
                check_cancelled(control)?;
                let elapsed = start.elapsed();
                if elapsed >= duration {
                    return Ok(());
                }
                sleep_duration = duration - elapsed;
            }
            _ = sleeper.sleep(sleep_duration) => return Ok(()),
        }
    }
}

/// Runs one retryable operation:
/// * `FLOOD_WAIT` / `FLOOD_PREMIUM_WAIT`: wait exactly the server's seconds and
///   retry, bounded by `max_flood_waits`.
/// * retryable errors: exponential backoff with jitter, bounded by
///   `max_attempts`, honoring `Retry-After` when present.
/// * everything else returns immediately.
async fn retry_operation<F, Fut, T>(
    mut call: F,
    label: &str,
    control: &Arc<UploadControl>,
    tuning: &DriveTelegramCopyTuning,
    sleeper: &dyn CopySleeper,
) -> Result<T, DriveTelegramCopyError>
where
    F: FnMut() -> Fut,
    Fut: Future<Output = Result<T, DriveTelegramCopyError>>,
{
    let max_attempts = tuning.max_attempts.max(1);
    let mut attempts = 0u32;
    let mut flood_waits = 0u32;
    loop {
        check_cancelled(control)?;
        match call().await {
            Ok(value) => return Ok(value),
            Err(error) => match &error {
                DriveTelegramCopyError::TelegramFloodWait { seconds }
                | DriveTelegramCopyError::TelegramPremiumFloodWait { seconds } => {
                    if flood_waits >= tuning.max_flood_waits {
                        log::warn!(
                            "[telegram][send] {label} flood wait limit reached ({}); failing",
                            tuning.max_flood_waits
                        );
                        return Err(error);
                    }
                    flood_waits += 1;
                    let wait = flood_wait_duration(*seconds);
                    log::warn!(
                        "[telegram][send] {label} flood wait {}s ({flood_waits}/{})",
                        seconds,
                        tuning.max_flood_waits
                    );
                    wait_with_cancel(control, sleeper, wait).await?;
                }
                _ if error.is_retryable() => {
                    attempts += 1;
                    if attempts >= max_attempts {
                        log::warn!(
                            "[telegram][send] {label} failed after {attempts} attempt(s): {}",
                            error.code()
                        );
                        return Err(error);
                    }
                    let delay_ms =
                        backoff_delay_ms(attempts - 1, error.retry_after_secs(), tuning);
                    log::warn!(
                        "[telegram][send] {label} retryable error code={} retry {attempts}/{} in {delay_ms}ms",
                        error.code(),
                        max_attempts - 1
                    );
                    wait_with_cancel(control, sleeper, Duration::from_millis(delay_ms)).await?;
                }
                _ => return Err(error),
            },
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn wait_while_paused(
    control: &Arc<UploadControl>,
    copy_id: &str,
    uploaded: u64,
    total: u64,
    part_index: Option<u32>,
    part_count: Option<u32>,
    on_event: &mut (dyn FnMut(DriveTelegramCopyProgress) + Send),
) -> Result<(), DriveTelegramCopyError> {
    let mut reported = false;
    while control.paused.load(Ordering::SeqCst) {
        check_cancelled(control)?;
        if !reported {
            on_event(DriveTelegramCopyProgress::Uploading {
                copy_id: copy_id.to_string(),
                uploaded,
                total,
                percent: Some(percent_of(uploaded, total)),
                speed_bytes_per_sec: None,
                paused: true,
                part_index,
                part_count,
            });
            reported = true;
        }
        tokio::select! {
            _ = control.notify.notified() => {}
            _ = tokio::time::sleep(PAUSE_POLL_INTERVAL) => {}
        }
    }
    if reported {
        check_cancelled(control)?;
        on_event(DriveTelegramCopyProgress::Uploading {
            copy_id: copy_id.to_string(),
            uploaded,
            total,
            percent: Some(percent_of(uploaded, total)),
            speed_bytes_per_sec: None,
            paused: false,
            part_index,
            part_count,
        });
    }
    Ok(())
}

struct CopyProgressTracker {
    total: u64,
    min_interval: Duration,
    last_emit: Option<Instant>,
    last_percent: Option<u8>,
    last_uploaded: u64,
    last_speed_at: Instant,
    speed_ewma: Option<f64>,
    part_index: Option<u32>,
    part_count: Option<u32>,
}

impl CopyProgressTracker {
    fn new(total: u64, min_interval: Duration) -> Self {
        Self {
            total,
            min_interval,
            last_emit: None,
            last_percent: None,
            last_uploaded: 0,
            last_speed_at: Instant::now(),
            speed_ewma: None,
            part_index: None,
            part_count: None,
        }
    }

    fn set_part(&mut self, part_index: Option<u32>, part_count: Option<u32>) {
        self.part_index = part_index;
        self.part_count = part_count;
    }

    fn speed(&mut self, uploaded: u64) -> Option<u64> {
        let now = Instant::now();
        let elapsed = now.duration_since(self.last_speed_at).as_secs_f64();
        if elapsed <= 0.0 {
            return self.speed_ewma.map(|speed| speed as u64);
        }
        let delta = uploaded.saturating_sub(self.last_uploaded);
        let instant = delta as f64 / elapsed;
        self.last_speed_at = now;
        self.last_uploaded = uploaded;
        let speed = match self.speed_ewma {
            Some(previous) => 0.7 * previous + 0.3 * instant,
            None => instant,
        };
        self.speed_ewma = Some(speed);
        Some(speed as u64)
    }

    fn force(
        &mut self,
        copy_id: &str,
        uploaded: u64,
        paused: bool,
    ) -> DriveTelegramCopyProgress {
        let percent = percent_of(uploaded, self.total);
        self.last_emit = Some(Instant::now());
        self.last_percent = Some(percent);
        let speed = if paused { None } else { self.speed(uploaded) };
        DriveTelegramCopyProgress::Uploading {
            copy_id: copy_id.to_string(),
            uploaded,
            total: self.total,
            percent: Some(percent),
            speed_bytes_per_sec: speed,
            paused,
            part_index: self.part_index,
            part_count: self.part_count,
        }
    }

    fn should_emit(
        &mut self,
        copy_id: &str,
        uploaded: u64,
    ) -> Option<DriveTelegramCopyProgress> {
        let percent = percent_of(uploaded, self.total);
        let crossed = match self.last_percent {
            Some(previous) => percent >= previous.saturating_add(PROGRESS_PERCENT_STEP),
            None => true,
        };
        let elapsed = self
            .last_emit
            .map(|at| at.elapsed() >= self.min_interval)
            .unwrap_or(true);
        if !crossed && !elapsed {
            return None;
        }
        Some(self.force(copy_id, uploaded, false))
    }
}

fn md5_hex(digest: impl AsRef<[u8]>) -> String {
    let mut out = String::with_capacity(32);
    for &byte in digest.as_ref() {
        use std::fmt::Write as _;
        let _ = write!(out, "{byte:02x}");
    }
    out
}

fn uploaded_ref(file_id: i64, parts: i32, md5: Option<Md5>) -> UploadedFileRef {
    match md5 {
        Some(hasher) => UploadedFileRef::Small {
            id: file_id,
            parts,
            md5_checksum: md5_hex(hasher.finalize()),
        },
        None => UploadedFileRef::Big {
            id: file_id,
            parts,
        },
    }
}

async fn read_source_chunk<S: DriveMediaSource>(
    source: &S,
    file_id: &str,
    resource_key: Option<&str>,
    offset: u64,
    len: u32,
    control: &Arc<UploadControl>,
    tuning: &DriveTelegramCopyTuning,
    sleeper: &dyn CopySleeper,
) -> Result<Vec<u8>, DriveTelegramCopyError> {
    retry_operation(
        || async {
            let bytes = source.read_range(file_id, resource_key, offset, len).await?;
            if bytes.len() != len as usize {
                return Err(DriveTelegramCopyError::DriveInvalidResponse {
                    detail: format!(
                        "Drive returned {} bytes for a {len} byte range at offset {offset}",
                        bytes.len()
                    ),
                });
            }
            Ok(bytes)
        },
        "drive range",
        control,
        tuning,
        sleeper,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
fn build_session_entry(
    copy_id: &str,
    source_file_id: &str,
    metadata: &DriveFileMetadata,
    mime_type: &str,
    resource_key: Option<&str>,
    target: &TelegramTarget,
    status: PersistedDriveTelegramCopyStatus,
    uploaded_bytes: u64,
    message_id: Option<i32>,
    last_error: Option<String>,
) -> PersistedDriveTelegramSession {
    PersistedDriveTelegramSession {
        copy_id: copy_id.to_string(),
        account_id: String::new(),
        source_file_id: source_file_id.to_string(),
        source_name: metadata.name.clone(),
        source_size: metadata.size,
        source_mime_type: mime_type.to_string(),
        source_resource_key: resource_key.map(str::to_string),
        target_peer_id: target.peer_id.clone(),
        target_topic_id: target.topic_id,
        status,
        uploaded_bytes,
        message_id,
        last_error,
        created_at_ms: 0,
        updated_at_ms: 0,
        whole_sha256: None,
        parts: Vec::new(),
        manifest_message_id: None,
    }
}

fn save_best_effort(
    sessions: &DriveTelegramSessionStore,
    key: &DriveTelegramSessionKey,
    state: &PersistedDriveTelegramSession,
    clock: &Clock,
    label: &str,
) {
    if let Err(err) = sessions.save(key, state, (clock)()) {
        log::warn!(
            "[telegram][send] {label} session save failed copy_id={}: {err}",
            state.copy_id
        );
    }
}

#[allow(clippy::too_many_arguments, clippy::too_many_lines)]
pub async fn run_drive_telegram_copy<S: DriveMediaSource, T: TelegramMediaSender>(
    source: &S,
    sender: &T,
    sessions: &DriveTelegramSessionStore,
    request: DriveTelegramCopyRequest,
    on_event: &mut (dyn FnMut(DriveTelegramCopyProgress) + Send),
    tuning: &DriveTelegramCopyTuning,
    sleeper: &dyn CopySleeper,
    clock: &Clock,
) -> Result<DriveTelegramCopyOutcome, DriveTelegramCopyError> {
    let copy_id = request.copy_id.trim().to_string();
    if copy_id.is_empty() {
        return Err(DriveTelegramCopyError::InvalidRequest(
            "empty copy id".to_string(),
        ));
    }
    if !is_valid_drive_file_id(&request.file_id) {
        return Err(DriveTelegramCopyError::InvalidRequest(
            "invalid Drive file id".to_string(),
        ));
    }
    let resource_key = request
        .resource_key
        .as_deref()
        .map(str::trim)
        .filter(|key| !key.is_empty());
    if let Some(key) = resource_key {
        if !crate::drive_resource_key::is_valid_resource_key(key) {
            return Err(DriveTelegramCopyError::InvalidRequest(
                "invalid Drive resource key".to_string(),
            ));
        }
    }
    let peer = parse_target_peer(&request.peer_id).ok_or_else(|| {
        DriveTelegramCopyError::InvalidRequest("invalid peer id".to_string())
    })?;
    if let Some(topic_id) = request.topic_id {
        if topic_id <= 0 {
            return Err(DriveTelegramCopyError::InvalidRequest(
                "invalid topic id".to_string(),
            ));
        }
    }
    let canonical_peer = peer
        .bot_api_dialog_id()
        .map(|id| id.to_string())
        .unwrap_or_else(|| "self".to_string());
    let target = TelegramTarget {
        peer_id: canonical_peer,
        topic_id: request.topic_id,
    };

    // Claim the id before the first await; released on every exit path.
    let Some(control) = try_register(&copy_id) else {
        return Err(DriveTelegramCopyError::AlreadyInProgress);
    };
    let _registration = RegistrationGuard {
        copy_id: copy_id.clone(),
    };

    let key = DriveTelegramSessionKey::new(&request.account_id, &copy_id);
    let now_ms = (clock)();
    let mut existing = sessions.load_resume(&key, now_ms);
    if let Some(entry) = &existing {
        if entry.matches_completed_request(&request.file_id, &target.peer_id, target.topic_id) {
            let message_id = entry.message_id.expect("completed session has message id");
            log::info!(
                "[telegram][send] reusing completed session copy_id={copy_id} message_id={message_id}"
            );
            on_event(DriveTelegramCopyProgress::Completed {
                copy_id: copy_id.clone(),
                message_id,
            });
            return Ok(entry.to_completed_outcome(&copy_id));
        }
        if entry.status == PersistedDriveTelegramCopyStatus::Completed {
            log::info!("[telegram][send] discarding stale or mismatched session copy_id={copy_id}");
            sessions.remove(&key, now_ms);
            existing = None;
        }
    }

    let metadata = retry_operation(
        || source.fetch_metadata(&request.file_id, resource_key),
        "drive metadata",
        &control,
        tuning,
        sleeper,
    )
    .await?;
    if metadata.size == 0 {
        return Err(DriveTelegramCopyError::EmptyFile);
    }
    if metadata.name.trim().is_empty() {
        return Err(DriveTelegramCopyError::DriveInvalidResponse {
            detail: "Drive returned an empty file name".to_string(),
        });
    }
    let mime_type = if metadata.mime_type.trim().is_empty() {
        "application/octet-stream".to_string()
    } else {
        metadata.mime_type.clone()
    };

    // An unfinished session is only reusable for the same source + target;
    // a changed file (size/name/mime) starts a fresh copy.
    if let Some(entry) = &existing {
        if !entry.matches_source_target(
            &request.file_id,
            &metadata.name,
            metadata.size,
            &mime_type,
            &target.peer_id,
            target.topic_id,
        ) {
            log::warn!(
                "[telegram][send] source or target changed, discarding session copy_id={copy_id}"
            );
            sessions.remove(&key, now_ms);
            existing = None;
        }
    }

    // Duplicate guard within the local session store: the same source file
    // already completed for another copy id into the same target is reused
    // instead of uploading it again.
    if let Some(dup) = sessions.find_completed_duplicate(
        &request.account_id,
        &request.file_id,
        &metadata.name,
        metadata.size,
        &target.peer_id,
        target.topic_id,
        &copy_id,
        (clock)(),
    ) {
        let message_id = dup.message_id.expect("completed session has message id");
        log::info!(
            "[telegram][send] reusing duplicate completed copy copy_id={copy_id} message_id={message_id}"
        );
        on_event(DriveTelegramCopyProgress::Completed {
            copy_id: copy_id.clone(),
            message_id,
        });
        return Ok(dup.to_completed_outcome(&copy_id));
    }

    // Validate target peer + topic and posting permission before uploading.
    retry_operation(
        || sender.check_target(&target),
        "telegram target check",
        &control,
        tuning,
        sleeper,
    )
    .await?;

    if metadata.size > tuning.max_single_file_bytes {
        run_split_file_copy(
            source,
            sender,
            sessions,
            &key,
            &copy_id,
            &request.file_id,
            resource_key,
            &metadata,
            &mime_type,
            &target,
            existing.as_ref(),
            &control,
            tuning,
            sleeper,
            clock,
            on_event,
        )
        .await
    } else {
        run_single_file_copy(
            source,
            sender,
            sessions,
            &key,
            &copy_id,
            &request.file_id,
            resource_key,
            &metadata,
            &mime_type,
            &target,
            existing.as_ref().map(|entry| entry.created_at_ms),
            &control,
            tuning,
            sleeper,
            clock,
            on_event,
        )
        .await
    }
}

#[allow(clippy::too_many_arguments)]
async fn run_single_file_copy<S: DriveMediaSource, T: TelegramMediaSender>(
    source: &S,
    sender: &T,
    sessions: &DriveTelegramSessionStore,
    key: &DriveTelegramSessionKey,
    copy_id: &str,
    file_id: &str,
    resource_key: Option<&str>,
    metadata: &DriveFileMetadata,
    mime_type: &str,
    target: &TelegramTarget,
    existing_created_at_ms: Option<u64>,
    control: &Arc<UploadControl>,
    tuning: &DriveTelegramCopyTuning,
    sleeper: &dyn CopySleeper,
    clock: &Clock,
    on_event: &mut (dyn FnMut(DriveTelegramCopyProgress) + Send),
) -> Result<DriveTelegramCopyOutcome, DriveTelegramCopyError> {
    let mut initial = build_session_entry(
        copy_id,
        file_id,
        metadata,
        mime_type,
        resource_key,
        target,
        PersistedDriveTelegramCopyStatus::Uploading,
        0,
        None,
        None,
    );
    initial.created_at_ms = existing_created_at_ms
        .filter(|created| *created > 0)
        .unwrap_or_else(|| (clock)());
    sessions
        .save(key, &initial, (clock)())
        .map_err(DriveTelegramCopyError::SessionStore)?;
    let mut state = initial;
    let mut uploaded = 0u64;

    let result: Result<DriveTelegramCopyOutcome, DriveTelegramCopyError> = async {
        let plans = plan_parts(metadata.size);
        let total_parts = i32::try_from(plans.len()).map_err(|_| {
            DriveTelegramCopyError::SourceTooLarge {
                size: metadata.size,
                max: MAX_PHASE1_FILE_BYTES,
            }
        })?;
        let big_file = is_big_file(metadata.size);
        let upload_file_id = random_nonzero_i64();
        let mut md5 = if big_file { None } else { Some(Md5::new()) };
        let mut tracker = CopyProgressTracker::new(
            metadata.size,
            Duration::from_millis(tuning.progress_min_interval_ms),
        );

        on_event(tracker.force(copy_id, 0, false));

        for plan in plans {
            wait_while_paused(
                control,
                copy_id,
                uploaded,
                metadata.size,
                None,
                None,
                on_event,
            )
            .await?;
            check_cancelled(control)?;
            let offset = plan.offset;
            let len = plan.len;
            let bytes = read_source_chunk(
                source,
                file_id,
                resource_key,
                offset,
                len,
                control,
                tuning,
                sleeper,
            )
            .await?;
            if let Some(hasher) = md5.as_mut() {
                hasher.update(&bytes);
            }
            let chunk = bytes;
            retry_operation(
                || {
                    sender.upload_part(
                        upload_file_id,
                        plan.part,
                        total_parts,
                        big_file,
                        chunk.clone(),
                    )
                },
                "telegram part upload",
                control,
                tuning,
                sleeper,
            )
            .await?;
            check_cancelled(control)?;
            uploaded += u64::from(len);
            if let Some(event) = tracker.should_emit(copy_id, uploaded) {
                on_event(event);
                state.uploaded_bytes = uploaded;
                save_best_effort(sessions, key, &state, clock, "progress");
            }
        }

        on_event(tracker.force(copy_id, uploaded, false));
        on_event(DriveTelegramCopyProgress::Sending {
            copy_id: copy_id.to_string(),
            total: metadata.size,
        });
        state.status = PersistedDriveTelegramCopyStatus::Sending;
        state.uploaded_bytes = uploaded;
        save_best_effort(sessions, key, &state, clock, "sending");

        let upload_ref = uploaded_ref(upload_file_id, total_parts, md5);
        let random_id = random_nonzero_i64();
        let message_id = retry_operation(
            || {
                sender.send_document(
                    target,
                    &metadata.name,
                    mime_type,
                    upload_ref.clone(),
                    random_id,
                )
            },
            "telegram send document",
            control,
            tuning,
            sleeper,
        )
        .await?;
        if message_id <= 0 {
            return Err(DriveTelegramCopyError::MessageIdUnavailable);
        }
        state.status = PersistedDriveTelegramCopyStatus::Completed;
        state.uploaded_bytes = metadata.size;
        state.message_id = Some(message_id);
        state.last_error = None;
        save_best_effort(sessions, key, &state, clock, "completed");
        on_event(DriveTelegramCopyProgress::Completed {
            copy_id: copy_id.to_string(),
            message_id,
        });
        Ok(DriveTelegramCopyOutcome::Completed {
            copy_id: copy_id.to_string(),
            message_id,
            file_name: metadata.name.clone(),
            size: metadata.size,
            peer_id: target.peer_id.clone(),
            topic_id: target.topic_id,
            manifest_message_id: None,
            part_message_ids: Vec::new(),
        })
    }
    .await;

    match &result {
        Ok(_) => result,
        Err(DriveTelegramCopyError::Cancelled) => {
            log::info!("[telegram][send] copy cancelled copy_id={copy_id}");
            sessions.remove(key, (clock)());
            result
        }
        Err(error) => {
            state.status = PersistedDriveTelegramCopyStatus::Failed;
            state.uploaded_bytes = uploaded;
            state.last_error = Some(format!("{}: {error}", error.code()));
            save_best_effort(sessions, key, &state, clock, "failed");
            log::warn!(
                "[telegram][send] copy failed copy_id={copy_id} code={} uploaded={uploaded}",
                error.code()
            );
            result
        }
    }
}

fn valid_hex_sha256(value: &str) -> bool {
    value.len() == SHA256_HEX_LEN && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn session_has_valid_split_hashes(
    state: &PersistedDriveTelegramSession,
    specs: &[SplitPartSpec],
) -> bool {
    state
        .whole_sha256
        .as_deref()
        .is_some_and(valid_hex_sha256)
        && state.parts.len() == specs.len()
        && state.parts.iter().zip(specs).all(|(part, spec)| {
            part.index == spec.index
                && part.offset == spec.offset
                && part.size == spec.size
                && part.file_name == spec.file_name
                && valid_hex_sha256(&part.sha256)
        })
}

struct FileHashes {
    whole_sha256: String,
    part_hashes: Vec<String>,
}

#[allow(clippy::too_many_arguments)]
async fn hash_source_file<S: DriveMediaSource>(
    source: &S,
    file_id: &str,
    resource_key: Option<&str>,
    specs: &[SplitPartSpec],
    total_size: u64,
    control: &Arc<UploadControl>,
    tuning: &DriveTelegramCopyTuning,
    sleeper: &dyn CopySleeper,
    copy_id: &str,
    on_event: &mut (dyn FnMut(DriveTelegramCopyProgress) + Send),
) -> Result<FileHashes, DriveTelegramCopyError> {
    let part_count = u32::try_from(specs.len()).ok();
    let mut whole = Sha256::new();
    let mut part_hashes = Vec::with_capacity(specs.len());
    for spec in specs {
        wait_while_paused(
            control,
            copy_id,
            0,
            total_size,
            Some(spec.index),
            part_count,
            on_event,
        )
        .await?;
        check_cancelled(control)?;
        let mut part_hasher = Sha256::new();
        let mut local = 0u64;
        while local < spec.size {
            let len = (spec.size - local).min(u64::from(TELEGRAM_UPLOAD_PART_BYTES)) as u32;
            let bytes = read_source_chunk(
                source,
                file_id,
                resource_key,
                spec.offset + local,
                len,
                control,
                tuning,
                sleeper,
            )
            .await?;
            part_hasher.update(&bytes);
            whole.update(&bytes);
            local += u64::from(len);
        }
        part_hashes.push(hex_encode(part_hasher.finalize()));
    }
    Ok(FileHashes {
        whole_sha256: hex_encode(whole.finalize()),
        part_hashes,
    })
}

#[allow(clippy::too_many_arguments)]
async fn upload_split_part<S: DriveMediaSource, T: TelegramMediaSender>(
    source: &S,
    sender: &T,
    file_id: &str,
    resource_key: Option<&str>,
    spec: &SplitPartSpec,
    expected_sha256: &str,
    mime_type: &str,
    target: &TelegramTarget,
    control: &Arc<UploadControl>,
    tuning: &DriveTelegramCopyTuning,
    sleeper: &dyn CopySleeper,
    uploaded_before: u64,
    total_size: u64,
    part_count: u32,
    tracker: &mut CopyProgressTracker,
    copy_id: &str,
    on_event: &mut (dyn FnMut(DriveTelegramCopyProgress) + Send),
) -> Result<i32, DriveTelegramCopyError> {
    let plans = plan_parts(spec.size);
    let total_parts = i32::try_from(plans.len()).map_err(|_| {
        DriveTelegramCopyError::SourceTooLarge {
            size: spec.size,
            max: MAX_PHASE1_FILE_BYTES,
        }
    })?;
    let big_file = is_big_file(spec.size);
    let upload_file_id = random_nonzero_i64();
    let mut md5 = if big_file { None } else { Some(Md5::new()) };
    let mut sha = Sha256::new();
    let mut local_uploaded = 0u64;

    for plan in plans {
        wait_while_paused(
            control,
            copy_id,
            uploaded_before + local_uploaded,
            total_size,
            Some(spec.index),
            Some(part_count),
            on_event,
        )
        .await?;
        check_cancelled(control)?;
        let offset = spec.offset + plan.offset;
        let len = plan.len;
        let bytes = read_source_chunk(
            source,
            file_id,
            resource_key,
            offset,
            len,
            control,
            tuning,
            sleeper,
        )
        .await?;
        sha.update(&bytes);
        if let Some(hasher) = md5.as_mut() {
            hasher.update(&bytes);
        }
        let chunk = bytes;
        retry_operation(
            || {
                sender.upload_part(
                    upload_file_id,
                    plan.part,
                    total_parts,
                    big_file,
                    chunk.clone(),
                )
            },
            "telegram part upload",
            control,
            tuning,
            sleeper,
        )
        .await?;
        check_cancelled(control)?;
        local_uploaded += u64::from(len);
        if let Some(event) = tracker.should_emit(copy_id, uploaded_before + local_uploaded) {
            on_event(event);
        }
    }

    if hex_encode(sha.finalize()) != expected_sha256 {
        log::warn!(
            "[telegram][send] source changed: split part hash mismatch part={} copy_id={copy_id}",
            spec.index
        );
        return Err(DriveTelegramCopyError::SourceChanged);
    }

    let upload_ref = uploaded_ref(upload_file_id, total_parts, md5);
    let random_id = random_nonzero_i64();
    let message_id = retry_operation(
        || {
            sender.send_document(
                target,
                &spec.file_name,
                mime_type,
                upload_ref.clone(),
                random_id,
            )
        },
        "telegram send document part",
        control,
        tuning,
        sleeper,
    )
    .await?;
    if message_id <= 0 {
        return Err(DriveTelegramCopyError::MessageIdUnavailable);
    }
    Ok(message_id)
}

async fn upload_manifest_bytes<T: TelegramMediaSender>(
    sender: &T,
    target: &TelegramTarget,
    file_name: &str,
    bytes: &[u8],
    control: &Arc<UploadControl>,
    tuning: &DriveTelegramCopyTuning,
    sleeper: &dyn CopySleeper,
) -> Result<i32, DriveTelegramCopyError> {
    let size = bytes.len() as u64;
    if size == 0 {
        return Err(DriveTelegramCopyError::DriveInvalidResponse {
            detail: "manifest JSON is empty".to_string(),
        });
    }
    let plans = plan_parts(size);
    let total_parts = i32::try_from(plans.len()).map_err(|_| {
        DriveTelegramCopyError::SourceTooLarge {
            size,
            max: MAX_PHASE1_FILE_BYTES,
        }
    })?;
    let big_file = is_big_file(size);
    let upload_file_id = random_nonzero_i64();
    let mut md5 = if big_file { None } else { Some(Md5::new()) };
    for plan in plans {
        check_cancelled(control)?;
        let start = plan.offset as usize;
        let end = start + plan.len as usize;
        let chunk = bytes[start..end].to_vec();
        if let Some(hasher) = md5.as_mut() {
            hasher.update(&chunk);
        }
        retry_operation(
            || {
                sender.upload_part(
                    upload_file_id,
                    plan.part,
                    total_parts,
                    big_file,
                    chunk.clone(),
                )
            },
            "telegram manifest upload",
            control,
            tuning,
            sleeper,
        )
        .await?;
    }
    let upload_ref = uploaded_ref(upload_file_id, total_parts, md5);
    let random_id = random_nonzero_i64();
    let message_id = retry_operation(
        || {
            sender.send_document(
                target,
                file_name,
                MANIFEST_MIME_TYPE,
                upload_ref.clone(),
                random_id,
            )
        },
        "telegram send manifest",
        control,
        tuning,
        sleeper,
    )
    .await?;
    if message_id <= 0 {
        return Err(DriveTelegramCopyError::MessageIdUnavailable);
    }
    Ok(message_id)
}

fn build_manifest_from_state(
    state: &PersistedDriveTelegramSession,
    metadata: &DriveFileMetadata,
    mime_type: &str,
    target: &TelegramTarget,
    clock: &Clock,
) -> Result<DriveTelegramCopyManifest, DriveTelegramCopyError> {
    let whole_sha256 = state
        .whole_sha256
        .clone()
        .filter(|hash| valid_hex_sha256(hash))
        .ok_or_else(|| {
            DriveTelegramCopyError::SessionStore(
                "session is missing the whole-file SHA-256".to_string(),
            )
        })?;
    let mut parts = Vec::with_capacity(state.parts.len());
    for part in &state.parts {
        let message_id = part
            .message_id
            .filter(|id| *id > 0)
            .ok_or(DriveTelegramCopyError::MessageIdUnavailable)?;
        parts.push(ManifestPart {
            index: part.index,
            file_name: part.file_name.clone(),
            size: part.size,
            sha256: part.sha256.clone(),
            message_id,
        });
    }
    let created_at_ms = if state.created_at_ms > 0 {
        state.created_at_ms
    } else {
        (clock)()
    };
    Ok(build_manifest(
        &metadata.name,
        metadata.size,
        mime_type,
        &whole_sha256,
        &target.peer_id,
        target.topic_id,
        created_at_ms,
        parts,
    ))
}

#[allow(clippy::too_many_arguments, clippy::too_many_lines)]
async fn run_split_file_copy<S: DriveMediaSource, T: TelegramMediaSender>(
    source: &S,
    sender: &T,
    sessions: &DriveTelegramSessionStore,
    key: &DriveTelegramSessionKey,
    copy_id: &str,
    file_id: &str,
    resource_key: Option<&str>,
    metadata: &DriveFileMetadata,
    mime_type: &str,
    target: &TelegramTarget,
    existing: Option<&PersistedDriveTelegramSession>,
    control: &Arc<UploadControl>,
    tuning: &DriveTelegramCopyTuning,
    sleeper: &dyn CopySleeper,
    clock: &Clock,
    on_event: &mut (dyn FnMut(DriveTelegramCopyProgress) + Send),
) -> Result<DriveTelegramCopyOutcome, DriveTelegramCopyError> {
    let specs = plan_split_parts_with_chunk(
        &metadata.name,
        metadata.size,
        tuning.split_chunk_bytes,
    );
    let resume_hashes = existing.is_some_and(|entry| session_has_valid_split_hashes(entry, &specs));
    let mut state = if resume_hashes {
        let mut resumed = existing.expect("checked above").clone();
        resumed.status = PersistedDriveTelegramCopyStatus::Uploading;
        resumed.last_error = None;
        resumed.message_id = None;
        resumed
    } else {
        let mut fresh = build_session_entry(
            copy_id,
            file_id,
            metadata,
            mime_type,
            resource_key,
            target,
            PersistedDriveTelegramCopyStatus::Uploading,
            0,
            None,
            None,
        );
        fresh.created_at_ms = existing
            .map(|entry| entry.created_at_ms)
            .filter(|created| *created > 0)
            .unwrap_or_else(|| (clock)());
        sessions
            .save(key, &fresh, (clock)())
            .map_err(DriveTelegramCopyError::SessionStore)?;
        fresh
    };
    let mut uploaded = 0u64;

    let result: Result<DriveTelegramCopyOutcome, DriveTelegramCopyError> = async {
        if !resume_hashes {
            let hashes = hash_source_file(
                source,
                file_id,
                resource_key,
                &specs,
                metadata.size,
                control,
                tuning,
                sleeper,
                copy_id,
                on_event,
            )
            .await?;
            state.parts = specs
                .iter()
                .zip(hashes.part_hashes)
                .map(|(spec, sha256)| PersistedDriveTelegramPart {
                    index: spec.index,
                    file_name: spec.file_name.clone(),
                    offset: spec.offset,
                    size: spec.size,
                    sha256,
                    message_id: None,
                })
                .collect();
            state.whole_sha256 = Some(hashes.whole_sha256);
            state.status = PersistedDriveTelegramCopyStatus::Uploading;
            state.uploaded_bytes = 0;
            sessions
                .save(key, &state, (clock)())
                .map_err(DriveTelegramCopyError::SessionStore)?;
            log::info!(
                "[telegram][send] hashed split source copy_id={copy_id} parts={} size={}",
                state.parts.len(),
                metadata.size
            );
        }

        let part_count = u32::try_from(state.parts.len()).map_err(|_| {
            DriveTelegramCopyError::SourceTooLarge {
                size: metadata.size,
                max: MAX_PHASE1_FILE_BYTES,
            }
        })?;
        uploaded = state
            .parts
            .iter()
            .filter(|part| part.message_id.is_some_and(|id| id > 0))
            .map(|part| part.size)
            .sum();
        state.uploaded_bytes = uploaded;
        let mut tracker = CopyProgressTracker::new(
            metadata.size,
            Duration::from_millis(tuning.progress_min_interval_ms),
        );
        let first_pending = state
            .parts
            .iter()
            .find(|part| !part.message_id.is_some_and(|id| id > 0))
            .map(|part| part.index)
            .unwrap_or(part_count);
        tracker.set_part(Some(first_pending), Some(part_count));
        on_event(tracker.force(copy_id, uploaded, false));

        for index in 0..state.parts.len() {
            let part = state.parts[index].clone();
            if part.message_id.is_some_and(|id| id > 0) {
                continue;
            }
            let spec = SplitPartSpec {
                index: part.index,
                offset: part.offset,
                size: part.size,
                file_name: part.file_name.clone(),
            };
            tracker.set_part(Some(spec.index), Some(part_count));
            check_cancelled(control)?;
            let message_id = upload_split_part(
                source,
                sender,
                file_id,
                resource_key,
                &spec,
                &part.sha256,
                mime_type,
                target,
                control,
                tuning,
                sleeper,
                uploaded,
                metadata.size,
                part_count,
                &mut tracker,
                copy_id,
                on_event,
            )
            .await?;
            state.parts[index].message_id = Some(message_id);
            uploaded += spec.size;
            state.uploaded_bytes = uploaded;
            state.status = PersistedDriveTelegramCopyStatus::Uploading;
            state.last_error = None;
            // Checkpoint right after each sent part message so a crash or
            // restart never re-uploads a part that already has a message id.
            sessions
                .save(key, &state, (clock)())
                .map_err(DriveTelegramCopyError::SessionStore)?;
            if let Some(event) = tracker.should_emit(copy_id, uploaded) {
                on_event(event);
            }
        }

        on_event(tracker.force(copy_id, uploaded, false));
        on_event(DriveTelegramCopyProgress::Sending {
            copy_id: copy_id.to_string(),
            total: metadata.size,
        });
        state.status = PersistedDriveTelegramCopyStatus::Sending;
        state.uploaded_bytes = metadata.size;
        save_best_effort(sessions, key, &state, clock, "sending");

        if !state.manifest_message_id.is_some_and(|id| id > 0) {
            wait_while_paused(
                control,
                copy_id,
                metadata.size,
                metadata.size,
                None,
                None,
                on_event,
            )
            .await?;
            check_cancelled(control)?;
            let manifest = build_manifest_from_state(&state, metadata, mime_type, target, clock)?;
            let manifest_bytes = serde_json::to_vec(&manifest).map_err(|err| {
                DriveTelegramCopyError::SessionStore(format!("serialize manifest: {err}"))
            })?;
            let manifest_message_id = upload_manifest_bytes(
                sender,
                target,
                &manifest_file_name(&metadata.name),
                &manifest_bytes,
                control,
                tuning,
                sleeper,
            )
            .await?;
            state.manifest_message_id = Some(manifest_message_id);
            state.message_id = Some(manifest_message_id);
            // Checkpoint the manifest id before declaring Completed so a
            // resume never uploads a second manifest document.
            sessions
                .save(key, &state, (clock)())
                .map_err(DriveTelegramCopyError::SessionStore)?;
        }

        let message_id = state
            .manifest_message_id
            .filter(|id| *id > 0)
            .ok_or(DriveTelegramCopyError::MessageIdUnavailable)?;
        state.status = PersistedDriveTelegramCopyStatus::Completed;
        state.message_id = Some(message_id);
        state.uploaded_bytes = metadata.size;
        state.last_error = None;
        save_best_effort(sessions, key, &state, clock, "completed");
        on_event(DriveTelegramCopyProgress::Completed {
            copy_id: copy_id.to_string(),
            message_id,
        });
        Ok(DriveTelegramCopyOutcome::Completed {
            copy_id: copy_id.to_string(),
            message_id,
            file_name: metadata.name.clone(),
            size: metadata.size,
            peer_id: target.peer_id.clone(),
            topic_id: target.topic_id,
            manifest_message_id: Some(message_id),
            part_message_ids: state
                .parts
                .iter()
                .filter_map(|part| part.message_id.filter(|id| *id > 0))
                .collect(),
        })
    }
    .await;

    match &result {
        Ok(_) => result,
        Err(DriveTelegramCopyError::Cancelled) => {
            log::info!("[telegram][send] copy cancelled copy_id={copy_id}");
            sessions.remove(key, (clock)());
            result
        }
        Err(DriveTelegramCopyError::SourceChanged) => {
            log::warn!(
                "[telegram][send] source changed during split copy, clearing session copy_id={copy_id}"
            );
            sessions.remove(key, (clock)());
            result
        }
        Err(error) => {
            state.status = PersistedDriveTelegramCopyStatus::Failed;
            state.uploaded_bytes = uploaded;
            state.last_error = Some(format!("{}: {error}", error.code()));
            save_best_effort(sessions, key, &state, clock, "failed");
            log::warn!(
                "[telegram][send] copy failed copy_id={copy_id} code={} uploaded={uploaded}",
                error.code()
            );
            result
        }
    }
}
