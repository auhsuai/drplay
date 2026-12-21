//! Process-wide single-install slot.

use std::sync::atomic::{AtomicBool, Ordering};

/// One install at a time, process-wide.
static INSTALL_IN_PROGRESS: AtomicBool = AtomicBool::new(false);

/// Releases [`INSTALL_IN_PROGRESS`] on drop, including on panic.
pub(crate) struct InstallSlotGuard;

impl Drop for InstallSlotGuard {
    fn drop(&mut self) {
        INSTALL_IN_PROGRESS.store(false, Ordering::SeqCst);
    }
}

/// Takes the single-install slot, or `None` when it is already held.
pub(crate) fn try_acquire_install_slot() -> Option<InstallSlotGuard> {
    INSTALL_IN_PROGRESS
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .ok()
        .map(|_| InstallSlotGuard)
}
