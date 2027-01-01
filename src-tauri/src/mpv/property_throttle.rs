//! Coalescing throttle for high-frequency `mpv-property` pushes before they
//! reach `app.emit` (Tauri on Windows delivers every event via
//! `webview.eval(script)`, and WebView2 retains every distinct evaluated
//! script — tauri-apps/tauri#12724 → renderer OOM after long playback).
//!
//! Pure decision logic (`PropertyThrottle`) takes `now: Instant` so it is
//! unit-testable; `PropertyThrottleSink` wraps it with one flusher thread for
//! the trailing emit. No Tauri dependency in this module.

use std::collections::BTreeMap;
use std::sync::{Arc, Condvar, Mutex, PoisonError, Weak};
use std::time::{Duration, Instant};

use serde_json::Value;

/// `time-pos` max rate 10 Hz: progress bar stays smooth with ≤100ms extra
/// latency, while cutting WebView2 eval traffic ~6x versus per-frame pushes.
pub(crate) const TIME_POS_WINDOW: Duration = Duration::from_millis(100);
/// `demuxer-cache-state` max rate 2 Hz: large payload that churns hard during
/// demuxer read/failover; the buffering bar does not need frame-rate updates.
pub(crate) const DEMUXER_CACHE_STATE_WINDOW: Duration = Duration::from_millis(500);

/// Throttle window for a property name, `None` = pass through unthrottled.
pub(crate) fn throttle_window(property: &str) -> Option<Duration> {
    match property {
        "time-pos" => Some(TIME_POS_WINDOW),
        "demuxer-cache-state" => Some(DEMUXER_CACHE_STATE_WINDOW),
        _ => None,
    }
}

/// One property-change message in its exact wire shape.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct PendingProperty {
    pub(crate) name: String,
    pub(crate) data: Value,
    pub(crate) epoch: u64,
    pub(crate) conn: u64,
}

#[derive(Debug, PartialEq)]
pub(crate) enum ThrottleDecision {
    EmitNow(PendingProperty),
    Deferred,
}

#[derive(Default)]
struct WindowState {
    last_emit: Option<Instant>,
    pending: Option<PendingProperty>,
}

#[derive(Default)]
pub(crate) struct PropertyThrottle {
    /// Keyed by (property name, connection id): a respawned engine (new conn)
    /// emits its first value immediately instead of inheriting the previous
    /// connection's window, and a pending value of an old connection never
    /// blocks or overwrites a new one.
    windows: BTreeMap<(String, u64), WindowState>,
}

impl PropertyThrottle {
    pub(crate) fn new() -> Self {
        Self::default()
    }

    pub(crate) fn offer(&mut self, property: PendingProperty, now: Instant) -> ThrottleDecision {
        let Some(interval) = throttle_window(&property.name) else {
            return ThrottleDecision::EmitNow(property);
        };
        let key = (property.name.clone(), property.conn);
        let window = self.windows.entry(key).or_default();
        let due = match window.last_emit {
            None => true,
            Some(last) => now.saturating_duration_since(last) >= interval,
        };
        if due {
            window.last_emit = Some(now);
            window.pending = None;
            ThrottleDecision::EmitNow(property)
        } else {
            window.pending = Some(property);
            ThrottleDecision::Deferred
        }
    }

    /// Pop every pending value whose window has elapsed (trailing emit).
    pub(crate) fn flush_due(&mut self, now: Instant) -> Vec<PendingProperty> {
        let mut due = Vec::new();
        for ((name, _conn), window) in self.windows.iter_mut() {
            let Some(interval) = throttle_window(name) else { continue };
            if window.pending.is_none() {
                continue;
            }
            let ready = match window.last_emit {
                None => true,
                Some(last) => now.saturating_duration_since(last) >= interval,
            };
            if ready {
                if let Some(message) = window.pending.take() {
                    due.push(message);
                }
                window.last_emit = Some(now);
            }
        }
        due
    }

    /// Pop all pending values immediately (used before a non-property event so
    /// the latest property value is delivered in wire order, not after it).
    pub(crate) fn take_pending(&mut self, now: Instant) -> Vec<PendingProperty> {
        let mut pending = Vec::new();
        for window in self.windows.values_mut() {
            if let Some(message) = window.pending.take() {
                window.last_emit = Some(now);
                pending.push(message);
            }
        }
        pending
    }

    pub(crate) fn next_deadline(&self) -> Option<Instant> {
        self.windows
            .iter()
            .filter_map(|((name, _conn), window)| {
                let interval = throttle_window(name)?;
                window.pending.as_ref()?;
                let last = window.last_emit?;
                Some(last + interval)
            })
            .min()
    }

    #[cfg(test)]
    pub(crate) fn has_pending(&self) -> bool {
        self.windows.values().any(|window| window.pending.is_some())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::mpsc;
    use std::time::Duration;

    fn property(name: &str, data: Value, epoch: u64, conn: u64) -> PendingProperty {
        PendingProperty { name: name.to_string(), data, epoch, conn }
    }

    #[test]
    fn first_event_emits_immediately() {
        let mut throttle = PropertyThrottle::new();
        let t0 = Instant::now();
        let first = property("time-pos", json!(1.0), 1, 1);
        assert_eq!(throttle.offer(first.clone(), t0), ThrottleDecision::EmitNow(first));
        assert!(throttle.next_deadline().is_none());
        assert!(!throttle.has_pending());
    }

    #[test]
    fn events_inside_window_are_coalesced() {
        let mut throttle = PropertyThrottle::new();
        let t0 = Instant::now();
        let first = property("time-pos", json!(1.0), 1, 1);
        assert_eq!(throttle.offer(first.clone(), t0), ThrottleDecision::EmitNow(first));
        assert_eq!(
            throttle.offer(property("time-pos", json!(1.1), 1, 1), t0 + Duration::from_millis(20)),
            ThrottleDecision::Deferred
        );
        assert_eq!(
            throttle.offer(property("time-pos", json!(1.2), 1, 1), t0 + Duration::from_millis(90)),
            ThrottleDecision::Deferred
        );
        assert_eq!(throttle.flush_due(t0 + Duration::from_millis(99)), Vec::new());
    }

    #[test]
    fn trailing_emit_after_window_sends_latest_once() {
        let mut throttle = PropertyThrottle::new();
        let t0 = Instant::now();
        assert_eq!(
            throttle.offer(property("time-pos", json!(1.0), 1, 1), t0),
            ThrottleDecision::EmitNow(property("time-pos", json!(1.0), 1, 1))
        );
        throttle.offer(property("time-pos", json!(1.1), 1, 1), t0 + Duration::from_millis(30));
        throttle.offer(property("time-pos", json!(1.2), 1, 1), t0 + Duration::from_millis(60));
        assert_eq!(
            throttle.next_deadline(),
            Some(t0 + TIME_POS_WINDOW),
            "deadline is measured from the last emit"
        );

        let due = throttle.flush_due(t0 + TIME_POS_WINDOW);
        assert_eq!(due, vec![property("time-pos", json!(1.2), 1, 1)]);
        // The trailing emit resets the window: nothing else fires, no duplicate.
        assert_eq!(throttle.flush_due(t0 + TIME_POS_WINDOW + Duration::from_millis(1)), Vec::new());
        assert!(throttle.next_deadline().is_none());
        assert!(!throttle.has_pending());
    }

    #[test]
    fn unthrottled_property_passes_through_immediately() {
        let mut throttle = PropertyThrottle::new();
        let t0 = Instant::now();
        let pause = property("pause", json!(true), 3, 1);
        assert_eq!(throttle.offer(pause.clone(), t0), ThrottleDecision::EmitNow(pause));
        let seeking = property("seeking", json!(false), 3, 1);
        assert_eq!(
            throttle.offer(seeking.clone(), t0 + Duration::from_millis(1)),
            ThrottleDecision::EmitNow(seeking)
        );
        assert!(throttle.next_deadline().is_none());
    }

    #[test]
    fn properties_and_connections_are_independent() {
        let mut throttle = PropertyThrottle::new();
        let t0 = Instant::now();

        let first_pos = property("time-pos", json!(1.0), 1, 1);
        assert_eq!(throttle.offer(first_pos.clone(), t0), ThrottleDecision::EmitNow(first_pos));
        // Other property in the same window still emits its first value now.
        let first_cache = property("demuxer-cache-state", json!({"seekable-ranges": []}), 1, 1);
        assert_eq!(
            throttle.offer(first_cache.clone(), t0 + Duration::from_millis(10)),
            ThrottleDecision::EmitNow(first_cache)
        );
        // A new connection (respawn) emits its first time-pos immediately.
        let new_conn = property("time-pos", json!(0.0), 0, 2);
        assert_eq!(
            throttle.offer(new_conn.clone(), t0 + Duration::from_millis(20)),
            ThrottleDecision::EmitNow(new_conn)
        );
        // Each pending entry coalesces independently.
        throttle.offer(
            property("time-pos", json!(1.1), 1, 1),
            t0 + Duration::from_millis(50),
        );
        throttle.offer(
            property("time-pos", json!(0.1), 0, 2),
            t0 + Duration::from_millis(50),
        );
        let due = throttle.flush_due(t0 + DEMUXER_CACHE_STATE_WINDOW);
        assert_eq!(
            due,
            vec![
                property("time-pos", json!(1.1), 1, 1),
                property("time-pos", json!(0.1), 0, 2),
            ]
        );
    }

    #[test]
    fn flush_without_pending_emits_nothing() {
        let mut throttle = PropertyThrottle::new();
        let t0 = Instant::now();
        let first = property("demuxer-cache-state", json!({"a": 1}), 1, 1);
        assert_eq!(throttle.offer(first.clone(), t0), ThrottleDecision::EmitNow(first));
        assert_eq!(throttle.flush_due(t0 + Duration::from_secs(10)), Vec::new());
        assert_eq!(throttle.flush_due(t0 + Duration::from_secs(20)), Vec::new());
    }

    #[test]
    fn newer_epoch_replaces_pending_value_and_epoch() {
        let mut throttle = PropertyThrottle::new();
        let t0 = Instant::now();
        let first = property("time-pos", json!(10.0), 1, 1);
        assert_eq!(throttle.offer(first.clone(), t0), ThrottleDecision::EmitNow(first));
        // A loadfile bumps the epoch while the old window is open: the new
        // value (with its epoch) replaces the pending one instead of sticking.
        throttle.offer(property("time-pos", json!(0.0), 2, 1), t0 + Duration::from_millis(20));
        let due = throttle.flush_due(t0 + TIME_POS_WINDOW);
        assert_eq!(due, vec![property("time-pos", json!(0.0), 2, 1)]);
    }

    #[test]
    fn take_pending_flushes_everything_now_and_resets_windows() {
        let mut throttle = PropertyThrottle::new();
        let t0 = Instant::now();
        throttle.offer(property("time-pos", json!(1.0), 1, 1), t0);
        throttle.offer(property("demuxer-cache-state", json!({"a": 1}), 1, 1), t0);
        throttle.offer(property("time-pos", json!(1.5), 1, 1), t0 + Duration::from_millis(10));
        let flushed = throttle.take_pending(t0 + Duration::from_millis(20));
        assert_eq!(flushed, vec![property("time-pos", json!(1.5), 1, 1)]);
        assert!(!throttle.has_pending());
        // The window restarts at the early flush: a value offered right after
        // waits a full window instead of emitting immediately.
        assert_eq!(
            throttle.offer(property("time-pos", json!(1.6), 1, 1), t0 + Duration::from_millis(30)),
            ThrottleDecision::Deferred
        );
    }

    #[test]
    fn sink_delivers_trailing_emit_and_stops_when_dropped() {
        let (tx, rx) = mpsc::channel::<PendingProperty>();
        let mut sink = PropertyThrottleSink::new(Box::new(move |message| {
            let _ = tx.send(message);
        }));
        sink.submit(property("time-pos", json!(1.0), 1, 1));
        sink.submit(property("time-pos", json!(1.1), 1, 1));
        sink.submit(property("time-pos", json!(1.2), 1, 1));
        let first = rx.recv_timeout(Duration::from_secs(1)).expect("first emit");
        assert_eq!(first.data, json!(1.0));
        let trailing = rx.recv_timeout(Duration::from_secs(1)).expect("trailing emit");
        assert_eq!(trailing.data, json!(1.2));
        assert!(
            rx.recv_timeout(Duration::from_millis(150)).is_err(),
            "no extra emit after the trailing one"
        );
        // Unthrottled property passes straight through.
        sink.submit(property("pause", json!(true), 1, 1));
        let pause = rx.recv_timeout(Duration::from_secs(1)).expect("pause emit");
        assert_eq!(pause.name, "pause");

        // Dropping the sink stops the flusher thread: a deferred value must
        // not be delivered afterwards, and the thread exits (JoinHandle joins).
        sink.submit(property("time-pos", json!(2.0), 1, 1));
        assert_eq!(
            rx.recv_timeout(Duration::from_secs(1)).expect("window elapsed emit").data,
            json!(2.0)
        );
        sink.submit(property("time-pos", json!(2.1), 1, 1)); // deferred
        let thread = sink.flusher.take().expect("flusher handle");
        drop(sink);
        thread.join().expect("flusher thread must exit cleanly on drop");
        assert!(rx.try_recv().is_err(), "deferred value must not emit after drop");
    }

    #[test]
    fn sink_flush_pending_now_emits_before_returning() {
        let (tx, rx) = mpsc::channel::<PendingProperty>();
        let sink = PropertyThrottleSink::new(Box::new(move |message| {
            let _ = tx.send(message);
        }));
        sink.submit(property("time-pos", json!(1.0), 1, 1));
        sink.submit(property("time-pos", json!(1.1), 1, 1));
        sink.flush_pending_now();
        let first = rx.recv_timeout(Duration::from_secs(1)).expect("first emit");
        assert_eq!(first.data, json!(1.0));
        let flushed = rx.recv_timeout(Duration::from_secs(1)).expect("flushed pending");
        assert_eq!(flushed.data, json!(1.1));
    }
}

/// Shared state between the sink and its flusher thread. The flusher holds a
/// `Weak`, so dropping the sink runs `Drop` here: sets `closed` and wakes the
/// flusher to exit instead of leaking a thread per engine spawn.
struct Shared {
    state: Mutex<SharedState>,
    condvar: Condvar,
    emit: Box<dyn Fn(PendingProperty) + Send + Sync>,
}

struct SharedState {
    throttle: PropertyThrottle,
    closed: bool,
}

fn lock_state(shared: &Shared) -> std::sync::MutexGuard<'_, SharedState> {
    shared.state.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Runtime wrapper: serializes `PropertyThrottle` access, delivers due
/// emissions outside the lock, and owns the single flusher thread.
pub(crate) struct PropertyThrottleSink {
    shared: Arc<Shared>,
    /// Kept only so tests can join; production drops the sink when the engine
    /// connection goes away and the thread exits via `Drop`.
    flusher: Option<std::thread::JoinHandle<()>>,
}

impl Drop for PropertyThrottleSink {
    fn drop(&mut self) {
        // Signal closure while the mutex is held so the flusher cannot miss
        // the wake (it checks `closed` under the same lock before waiting).
        let mut state = lock_state(&self.shared);
        state.closed = true;
        drop(state);
        self.shared.condvar.notify_all();
    }
}

impl PropertyThrottleSink {
    pub(crate) fn new(emit: Box<dyn Fn(PendingProperty) + Send + Sync>) -> Self {
        let shared = Arc::new(Shared {
            state: Mutex::new(SharedState { throttle: PropertyThrottle::new(), closed: false }),
            condvar: Condvar::new(),
            emit,
        });
        let weak = Arc::downgrade(&shared);
        match std::thread::Builder::new()
            .name("mpv-property-throttle".to_string())
            .spawn(move || flusher_loop(weak))
        {
            Ok(handle) => Self { shared, flusher: Some(handle) },
            Err(spawn_error) => {
                // Degrade to unthrottled emission rather than losing events.
                log::error!(
                    "[mpv-throttle] failed to spawn flusher thread: {spawn_error}; \
                     throttled properties will emit unthrottled"
                );
                Self { shared, flusher: None }
            }
        }
    }

    pub(crate) fn submit(&self, message: PendingProperty) {
        if self.flusher.is_none() {
            (self.shared.emit)(message);
            return;
        }
        let decision = {
            let mut state = lock_state(&self.shared);
            state.throttle.offer(message, Instant::now())
        };
        match decision {
            ThrottleDecision::EmitNow(message) => (self.shared.emit)(message),
            ThrottleDecision::Deferred => {}
        }
        self.shared.condvar.notify_all();
    }

    /// Emit every pending value immediately (called before `mpv-event` so a
    /// throttled trailing value never arrives after the event that ends it).
    pub(crate) fn flush_pending_now(&self) {
        let due = {
            let mut state = lock_state(&self.shared);
            state.throttle.take_pending(Instant::now())
        };
        for message in due {
            (self.shared.emit)(message);
        }
        self.shared.condvar.notify_all();
    }
}

fn flusher_loop(weak: Weak<Shared>) {
    loop {
        let Some(shared) = weak.upgrade() else { return };
        let due = {
            let mut state = lock_state(&shared);
            if state.closed {
                return;
            }
            state.throttle.flush_due(Instant::now())
        };
        for message in due {
            (shared.emit)(message);
        }
        let mut state = lock_state(&shared);
        loop {
            if state.closed {
                return;
            }
            match state.throttle.next_deadline() {
                Some(deadline) => {
                    let now = Instant::now();
                    if now >= deadline {
                        break;
                    }
                    let wait = deadline.saturating_duration_since(now);
                    state = match shared.condvar.wait_timeout(state, wait) {
                        Ok((guard, _timeout)) => guard,
                        Err(poisoned) => poisoned.into_inner().0,
                    };
                }
                None => {
                    state = shared.condvar.wait(state).unwrap_or_else(PoisonError::into_inner);
                }
            }
        }
    }
}
