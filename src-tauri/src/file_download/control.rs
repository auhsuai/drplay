use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use tokio::sync::Notify;

// ---------------------------------------------------------------------------
// Pause / cancel registry
// ---------------------------------------------------------------------------

/// Shared control for one running download. `paused` is a level (not an
/// edge): the worker re-checks it after every chunk, and `notify` wakes it
/// the moment pause/cancel changes.
pub struct DownloadControl {
    pub cancelled: AtomicBool,
    pub paused: AtomicBool,
    pub notify: Notify,
}

impl DownloadControl {
    pub(super) fn new() -> Self {
        Self {
            cancelled: AtomicBool::new(false),
            paused: AtomicBool::new(false),
            notify: Notify::new(),
        }
    }
}

static REGISTRY: OnceLock<Mutex<HashMap<String, Arc<DownloadControl>>>> = OnceLock::new();

fn registry() -> &'static Mutex<HashMap<String, Arc<DownloadControl>>> {
    REGISTRY.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Try to claim `download_id` for a new download. Returns `None` when a
/// download with this id is already running — the start command turns that
/// into `already_in_progress` instead of racing the same `.part` file.
pub fn try_register(download_id: &str) -> Option<Arc<DownloadControl>> {
    let mut map = registry().lock().unwrap_or_else(|e| e.into_inner());
    if map.contains_key(download_id) {
        return None;
    }
    let control = Arc::new(DownloadControl::new());
    map.insert(download_id.to_string(), control.clone());
    Some(control)
}

/// Signal a running download. Returns `true` when a control existed.
/// `resume` clears `paused`; `pause` sets it; `cancel` sets `cancelled`
/// (and also wakes a paused worker so it can observe the cancel).
pub fn signal_download(download_id: &str, action: DownloadAction) -> bool {
    let control = {
        let map = registry().lock().unwrap_or_else(|e| e.into_inner());
        map.get(download_id).cloned()
    };
    let Some(control) = control else {
        return false;
    };
    match action {
        DownloadAction::Pause => control.paused.store(true, Ordering::SeqCst),
        DownloadAction::Resume => control.paused.store(false, Ordering::SeqCst),
        DownloadAction::Cancel => control.cancelled.store(true, Ordering::SeqCst),
    }
    control.notify.notify_waiters();
    true
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DownloadAction {
    Pause,
    Resume,
    Cancel,
}

pub(super) fn unregister(download_id: &str) {
    if let Ok(mut map) = registry().lock() {
        map.remove(download_id);
    }
}
