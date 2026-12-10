//! Pause / cancel registry for running uploads.
//!
//! One [`UploadControl`] per upload id, held in a process-wide map so the P2
//! commands can address a worker by the id the frontend generated. The flags
//! are *levels*, not edges: the worker re-checks them before every chunk, and
//! `notify` wakes it the moment one changes.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use tokio::sync::Notify;

use super::constants::PAUSE_POLL_INTERVAL;
use super::progress::uploading_event;
use super::types::{UploadError, UploadProgress};

/// Shared control for one running upload.
pub struct UploadControl {
    pub cancelled: AtomicBool,
    pub paused: AtomicBool,
    pub notify: Notify,
}

impl UploadControl {
    /// `pub(crate)` on purpose: the registry owns construction, so no caller
    /// can create a second control for an id that is already running.
    pub(crate) fn new() -> Self {
        Self {
            cancelled: AtomicBool::new(false),
            paused: AtomicBool::new(false),
            notify: Notify::new(),
        }
    }
}

/// What a control signal asks the worker to do.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UploadAction {
    Pause,
    Resume,
    Cancel,
}

static REGISTRY: OnceLock<Mutex<HashMap<String, Arc<UploadControl>>>> = OnceLock::new();

fn registry() -> &'static Mutex<HashMap<String, Arc<UploadControl>>> {
    REGISTRY.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Try to claim `upload_id` for a new upload. Returns `None` when an upload
/// with this id is already running, so the P2 command can answer
/// `already_in_progress` instead of racing the same file.
pub fn try_register(upload_id: &str) -> Option<Arc<UploadControl>> {
    let mut map = registry().lock().unwrap_or_else(|e| e.into_inner());
    if map.contains_key(upload_id) {
        return None;
    }
    let control = Arc::new(UploadControl::new());
    map.insert(upload_id.to_string(), control.clone());
    Some(control)
}

/// Give `upload_id` back once the worker is done (success, failure or
/// cancellation). Idempotent.
pub fn release(upload_id: &str) {
    if let Ok(mut map) = registry().lock() {
        map.remove(upload_id);
    }
}

/// Signal a running upload. `resume` clears `paused`, `pause` sets it, and
/// `cancel` sets `cancelled` (waking a paused worker so it can observe it).
/// Returns `true` when an upload with this id was registered.
pub fn signal_upload(upload_id: &str, action: UploadAction) -> bool {
    let control = {
        let map = registry().lock().unwrap_or_else(|e| e.into_inner());
        map.get(upload_id).cloned()
    };
    let Some(control) = control else {
        return false;
    };
    match action {
        UploadAction::Pause => control.paused.store(true, Ordering::SeqCst),
        UploadAction::Resume => control.paused.store(false, Ordering::SeqCst),
        UploadAction::Cancel => control.cancelled.store(true, Ordering::SeqCst),
    }
    control.notify.notify_waiters();
    true
}

/// Sleep for `ms`, waking early when the upload is cancelled: a cancel during
/// backoff must surface as [`UploadError::Cancelled`], not as one more retry.
pub(crate) async fn sleep_with_cancel(
    control: &Arc<UploadControl>,
    ms: u64,
) -> Result<(), UploadError> {
    let sleep = tokio::time::sleep(Duration::from_millis(ms));
    tokio::pin!(sleep);
    loop {
        if control.cancelled.load(Ordering::SeqCst) {
            return Err(UploadError::Cancelled);
        }
        tokio::select! {
            () = control.notify.notified() => {
                if control.cancelled.load(Ordering::SeqCst) {
                    return Err(UploadError::Cancelled);
                }
            }
            () = &mut sleep => return Ok(()),
        }
    }
}

/// Block before the next chunk while the upload is paused, keeping the session
/// URI and the offset untouched so a resume continues exactly there.
pub(crate) async fn wait_for_resume(
    control: &Arc<UploadControl>,
    upload_id: &str,
    uploaded: u64,
    total: u64,
    on_progress: &mut (dyn FnMut(UploadProgress) + Send),
) -> Result<(), UploadError> {
    let mut reported = false;
    while control.paused.load(Ordering::SeqCst) {
        if control.cancelled.load(Ordering::SeqCst) {
            return Err(UploadError::Cancelled);
        }
        if !reported {
            on_progress(uploading_event(upload_id, uploaded, total, None, true));
            reported = true;
        }
        tokio::select! {
            () = control.notify.notified() => {}
            () = tokio::time::sleep(PAUSE_POLL_INTERVAL) => {}
        }
    }
    if reported {
        on_progress(uploading_event(upload_id, uploaded, total, None, false));
    }
    Ok(())
}
