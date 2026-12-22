//! Frontend-ordered mpv command admission (see `mpv_command`).

use std::sync::atomic::{AtomicU64, Ordering};
use tokio::sync::{Mutex, MutexGuard};

/// Serializes every `mpv_command` (one at a time, FIFO) and drops a stale
/// track-setup batch whose FFI task reached the backend after a newer batch.
pub(crate) struct CommandOrder {
    gate: Mutex<()>,
    last_seq: AtomicU64,
}

impl CommandOrder {
    pub(crate) const fn new() -> Self {
        Self {
            gate: Mutex::const_new(()),
            last_seq: AtomicU64::new(0),
        }
    }

    /// Wait for the command gate. `Some(seq)` below the highest admitted seq
    /// is a superseded track-setup batch: `None` drops it without running.
    /// Equal seq is the same batch (video + loadfile); `None` is unsequenced
    /// (seek/pause/...).
    pub(crate) async fn acquire(&self, seq: Option<u64>) -> Option<MutexGuard<'_, ()>> {
        let guard = self.gate.lock().await;
        if let Some(seq) = seq {
            if seq < self.last_seq.load(Ordering::SeqCst) {
                return None;
            }
            self.last_seq.store(seq, Ordering::SeqCst);
        }
        Some(guard)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;

    #[tokio::test]
    async fn stale_seq_is_rejected_but_same_batch_and_unsequenced_pass() {
        let order = CommandOrder::new();
        assert!(order.acquire(Some(10)).await.is_some());
        assert!(
            order.acquire(Some(10)).await.is_some(),
            "video + loadfile share one batch seq"
        );
        assert!(
            order.acquire(Some(9)).await.is_none(),
            "an older track-setup batch must be dropped"
        );
        assert!(order.acquire(Some(11)).await.is_some());
        assert!(
            order.acquire(None).await.is_some(),
            "unsequenced commands (seek/pause/etc.) always pass"
        );
    }

    #[tokio::test]
    async fn commands_wait_for_the_previous_guard() {
        let order = Arc::new(CommandOrder::new());
        let first = order.acquire(Some(1)).await.expect("first admits");
        let started = Arc::new(AtomicBool::new(false));
        let order_for_second = Arc::clone(&order);
        let started_for_second = Arc::clone(&started);
        let second = tokio::spawn(async move {
            let _guard = order_for_second
                .acquire(Some(2))
                .await
                .expect("second admits");
            started_for_second.store(true, Ordering::SeqCst);
        });
        for _ in 0..16 {
            tokio::task::yield_now().await;
        }
        assert!(
            !started.load(Ordering::SeqCst),
            "the second command must not execute while the first holds the gate"
        );
        drop(first);
        second.await.expect("join");
        assert!(started.load(Ordering::SeqCst));
    }
}
