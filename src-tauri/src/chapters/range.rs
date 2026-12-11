//! Bounded random-access reads of a remote file, and the error type the whole
//! chapter reader speaks.
//!
//! ## Why a trait and not "just reqwest"
//!
//! The parser is the interesting part and the network is not. `RangeSource` is
//! the seam that lets `matroska.rs`/`mp4.rs` be tested against a synthetic
//! byte array with byte-exact assertions on WHICH offsets were requested —
//! which is the only way to prove the 69 MB `Attachments` element of a real
//! file is never touched. `HttpRangeSource` is then a thin, boring impl.
//!
//! ## Why the retry policy is data
//!
//! `RetryPolicy` is a plain value rather than hardcoded calls to `sleep`, so
//! the policy (how many attempts, which statuses, whether a 4xx is retried)
//! can be asserted without a network and without waiting. A 6-minute test
//! suite that "proves" retry by sleeping proves nothing and is not run.

use std::time::Duration;

use super::ChapterError;

/// Random access over a file whose total length is known up front.
///
/// `read_at` must return exactly `length` bytes or an error: a short body is
/// reported as [`ChapterError::ShortRead`] by the implementations, never as a
/// silently truncated buffer (a parser that trusts a short buffer reports
/// "truncated element" for what was really a dropped connection).
pub trait RangeSource {
    /// Total size of the file in bytes.
    fn len(&self) -> u64;
    /// Reads `length` bytes starting at `offset`.
    fn read_at(&mut self, offset: u64, length: u64) -> Result<Vec<u8>, ChapterError>;
}

/// How many times a failed attempt is repeated, and how long to wait first.
///
/// `backoffs.len()` is the retry count (attempts = 1 + retries). The default
/// is two retries at 200 ms then 600 ms: the failure this exists for is a
/// transient 5xx/timeout from Drive over a ~12 KB read, where a sub-second
/// wait is enough for a blip and the whole call still finishes well inside the
/// command's own deadline.
#[derive(Debug, Clone)]
pub struct RetryPolicy {
    pub backoffs: Vec<Duration>,
    /// Largest body accepted for one read. A proxy that ignores `Range` and
    /// answers 200 with the whole file would otherwise pull 1.5 GB into
    /// memory for a 12 KB question.
    pub max_response_bytes: u64,
}

impl Default for RetryPolicy {
    fn default() -> Self {
        Self {
            backoffs: vec![Duration::from_millis(200), Duration::from_millis(600)],
            max_response_bytes: super::MAX_RESPONSE_BYTES,
        }
    }
}

impl RetryPolicy {
    /// Total attempts for one read (the initial one plus the retries).
    pub fn attempts(&self) -> usize {
        self.backoffs.len() + 1
    }

    /// Whether `status` is worth re-requesting.
    ///
    /// Only the retryable server-side failures: 5xx and 429. A 4xx is a
    /// verdict about THIS request (bad range, no permission, file gone) and
    /// repeating it would only multiply the latency before the same answer
    /// arrives — so `404`/`403`/`416` stop immediately. 408 is excluded on
    /// purpose: it is a server timeout, and we already bound our own wait
    /// with a request timeout, so a retry would mostly repeat our own give-up.
    ///
    /// Transport failures (timeout, reset) are always retryable: they say
    /// nothing about the file, and the attempt budget bounds them.
    pub fn should_retry_status(status: u16) -> bool {
        matches!(status, 429 | 500 | 502 | 503 | 504)
    }
}

/// In-memory source for tests: records every request so a test can assert the
/// exact read plan, not just the parsed output.
///
/// `failures` lets a test script a sequence of retryable/unretryable outcomes
/// without a socket, which is how the retry policy is pinned.
#[cfg(test)]
#[derive(Debug, Default)]
pub struct MemorySource {
    pub bytes: Vec<u8>,
    pub reads: Vec<(u64, u64)>,
    /// Scripted failures, consumed front to back: `Some(status)` answers that
    /// HTTP status, `None` answers a transport failure.
    pub scripted_failures: Vec<Option<u16>>,
}

#[cfg(test)]
impl MemorySource {
    pub fn new(bytes: Vec<u8>) -> Self {
        Self {
            bytes,
            reads: Vec::new(),
            scripted_failures: Vec::new(),
        }
    }

    pub fn total_requested(&self) -> u64 {
        self.reads.iter().map(|(_, length)| *length).sum()
    }
}

#[cfg(test)]
impl RangeSource for MemorySource {
    fn len(&self) -> u64 {
        self.bytes.len() as u64
    }

    fn read_at(&mut self, offset: u64, length: u64) -> Result<Vec<u8>, ChapterError> {
        self.reads.push((offset, length));
        if !self.scripted_failures.is_empty() {
            let scripted = self.scripted_failures.remove(0);
            return Err(match scripted {
                Some(status) => ChapterError::HttpStatus { status },
                None => ChapterError::Network {
                    detail: "scripted transport failure".to_string(),
                },
            });
        }
        let start = usize::try_from(offset).map_err(|_| ChapterError::ShortRead {
            offset,
            wanted: length,
            got: 0,
        })?;
        let wanted = usize::try_from(length).map_err(|_| ChapterError::ShortRead {
            offset,
            wanted: length,
            got: 0,
        })?;
        let available = self.bytes.len().saturating_sub(start);
        let take = available.min(wanted);
        if take < wanted {
            return Err(ChapterError::ShortRead {
                offset,
                wanted: length,
                got: take as u64,
            });
        }
        Ok(self.bytes[start..start + take].to_vec())
    }
}

/// Applies `policy` to one `read` call, retrying only what the policy allows.
///
/// Written as a loop over an explicit attempt counter so a future edit cannot
/// accidentally retry forever: the loop is bounded by `policy.attempts()`.
///
/// `sleep` is passed in so the tests can record the waits instead of enduring
/// them, and so production keeps using the real clock.
pub fn read_with_retry<F, Sleep>(
    policy: &RetryPolicy,
    attempts: usize,
    mut read: F,
    mut sleep: Sleep,
) -> Result<Vec<u8>, ChapterError>
where
    F: FnMut() -> Result<Vec<u8>, ChapterError>,
    Sleep: FnMut(Duration),
{
    let mut attempt = 0usize;
    loop {
        match read() {
            Ok(bytes) => return Ok(bytes),
            Err(error) => {
                let retryable = match &error {
                    ChapterError::HttpStatus { status } => {
                        RetryPolicy::should_retry_status(*status)
                    }
                    ChapterError::Network { .. } | ChapterError::Timeout { .. } => true,
                    // Everything else is a verdict about the file or the
                    // request and cannot change by asking again.
                    _ => false,
                };
                if !retryable || attempt + 1 >= attempts {
                    return Err(error);
                }
                if let Some(delay) = policy.backoffs.get(attempt) {
                    sleep(*delay);
                }
                attempt += 1;
            }
        }
    }
}

/// HTTP implementation over the app's localhost stream proxy.
///
/// The URL is built by the SAME function the player uses
/// (`crate::stream_proxy::stream_url`), so the file being read is exactly the
/// file being played: same Drive id, same proxy port, same Bearer token
/// handling. No credential ever appears in this module — the proxy attaches it
/// upstream, which is also why nothing here logs a header.
pub struct HttpRangeSource {
    client: reqwest::Client,
    url: String,
    len: u64,
    policy: RetryPolicy,
    timeout: Duration,
    /// The runtime that drives `attempt`, supplied by the caller.
    ///
    /// WHY it is a field instead of `Handle::try_current()` at read time: asking
    /// "is there a runtime?" at call time answers a different question than "am
    /// I allowed to block here?". A blocking-pool thread IS inside a runtime, so
    /// `try_current()` succeeds there — and then `block_on` panics with "Cannot
    /// start a runtime from within a runtime" if anything already entered the
    /// runtime on that thread. Holding the handle makes the caller prove the
    /// runtime exists up front, so this module never has to guess, and keeps the
    /// count of blocking entries on the thread at exactly one.
    handle: tokio::runtime::Handle,
}

impl HttpRangeSource {
    /// `url` is the proxy stream URL, `len` the file size reported by Drive.
    pub fn new(
        handle: tokio::runtime::Handle,
        client: reqwest::Client,
        url: String,
        len: u64,
        timeout: Duration,
    ) -> Self {
        Self {
            client,
            url,
            len,
            policy: RetryPolicy::default(),
            timeout,
            handle,
        }
    }

    /// One attempt: one ranged GET, with the size ceiling enforced.
    async fn attempt(&self, offset: u64, length: u64) -> Result<Vec<u8>, ChapterError> {
        // A zero-length read is legal and must not become "bytes=5-4", which
        // RFC 9110 §14.1.2 defines as an unsatisfiable range (416).
        if length == 0 {
            return Ok(Vec::new());
        }
        let end_inclusive = offset.saturating_add(length).saturating_sub(1);
        let response = self
            .client
            .get(&self.url)
            .header(
                reqwest::header::RANGE,
                format!("bytes={offset}-{end_inclusive}"),
            )
            .timeout(self.timeout)
            .send()
            .await
            .map_err(|send_error| {
                // The URL carries the Drive file id, never a token (the proxy
                // adds the Bearer header upstream), so it is safe to log; the
                // id is redacted anyway because it is user file data.
                log::debug!("[chapters] range read failed: {}", send_error.is_timeout());
                if send_error.is_timeout() {
                    ChapterError::Timeout {
                        millis: self.timeout.as_millis() as u64,
                    }
                } else {
                    ChapterError::Network {
                        detail: format!("range request failed: {send_error}"),
                    }
                }
            })?;

        let status = response.status();
        if status == reqwest::StatusCode::UNAUTHORIZED || status == reqwest::StatusCode::FORBIDDEN {
            // The proxy answers 401/403 when the Drive token is unusable; the
            // frontend can recover by re-authenticating, so this is its own
            // variant rather than a generic status.
            return Err(ChapterError::Unauthorized {
                status: status.as_u16(),
            });
        }
        if !status.is_success() {
            return Err(ChapterError::HttpStatus {
                status: status.as_u16(),
            });
        }
        // A proxy that ignored Range answers 200 with the entire body. Refuse
        // it on the declared length before downloading, so a misbehaving hop
        // cannot turn a 12 KB read into a 1.5 GB allocation.
        if status == reqwest::StatusCode::OK {
            if let Some(declared) = response.content_length() {
                if declared > self.policy.max_response_bytes {
                    return Err(ChapterError::OversizedValue {
                        what: "proxy ignored Range and returned the whole file",
                        bytes: usize::try_from(declared).unwrap_or(usize::MAX),
                    });
                }
            }
        }
        let body = response.bytes().await.map_err(|body_error| {
            if body_error.is_timeout() {
                ChapterError::Timeout {
                    millis: self.timeout.as_millis() as u64,
                }
            } else {
                ChapterError::Network {
                    detail: format!("range body failed: {body_error}"),
                }
            }
        })?;
        if body.len() as u64 > self.policy.max_response_bytes {
            return Err(ChapterError::OversizedValue {
                what: "range response body",
                bytes: body.len(),
            });
        }
        if (body.len() as u64) < length {
            return Err(ChapterError::ShortRead {
                offset,
                wanted: length,
                got: body.len() as u64,
            });
        }
        Ok(body.to_vec())
    }
}

impl RangeSource for HttpRangeSource {
    fn len(&self) -> u64 {
        self.len
    }

    fn read_at(&mut self, offset: u64, length: u64) -> Result<Vec<u8>, ChapterError> {
        // The ONE blocking entry on this thread. The caller runs us on a
        // blocking-pool thread, whose whole purpose is to block, so a single
        // `block_on` there is the documented bridge between the synchronous
        // parser and the async client. Two entries on one thread cannot
        // compose: the second `enter_runtime` panics, which is exactly the bug
        // the old `try_current()` + outer `block_on` pair produced.
        let policy = self.policy.clone();
        let attempts = policy.attempts();
        read_with_retry(
            &policy,
            attempts,
            || self.handle.block_on(self.attempt(offset, length)),
            std::thread::sleep,
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn attempts_of(policy: &RetryPolicy) -> usize {
        policy.attempts()
    }

    /// Guards the shape that broke in production: ONE blocking entry, on a
    /// blocking-pool thread.
    ///
    /// This test cannot reproduce the shipped panic on its own, and pretending
    /// otherwise would be worse than not having it. The panic needed TWO
    /// entries on one thread - the command's outer `block_on` plus the reader's -
    /// and a test that supplies only the reader's entry cannot recreate that.
    /// What it does assert is the property the fix establishes: a `read_at` on
    /// this thread shape returns a TYPED error instead of unwinding, which is
    /// what the app needs from a dead proxy.
    ///
    /// The genuine regression guard for the nesting lives in
    /// `mod.rs::command_tests::the_command_does_not_panic_reading_a_dead_proxy`,
    /// which drives the command itself. Kept separate on purpose: this one pins
    /// the reader's contract, that one pins the caller's.
    ///
    /// Port 1 is reserved and closed, so the read fails fast with no network.
    #[test]
    fn a_range_read_on_a_blocking_pool_thread_returns_a_typed_error() {
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .expect("build the test runtime");

        let outcome = runtime.block_on(async {
            let handle = tokio::runtime::Handle::current();
            tauri::async_runtime::spawn_blocking(move || {
                let mut source = HttpRangeSource::new(
                    handle,
                    reqwest::Client::new(),
                    super::super::stream_url("deadPortTrack", 1, "test-capability")
                        .expect("the id satisfies the proxy's rule"),
                    1024,
                    Duration::from_millis(50),
                );
                source.read_at(0, 16)
            })
            .await
        });

        let joined = outcome.expect("the blocking task must not panic");
        let error = joined.expect_err("a dead proxy cannot serve a range");
        assert!(
            matches!(
                error,
                ChapterError::Network { .. } | ChapterError::Timeout { .. }
            ),
            "expected a typed network/timeout error, got {error:?}"
        );
    }

    #[test]
    fn default_policy_is_two_retries() {
        let policy = RetryPolicy::default();
        assert_eq!(
            attempts_of(&policy),
            3,
            "one initial attempt plus two retries"
        );
        assert_eq!(policy.max_response_bytes, super::super::MAX_RESPONSE_BYTES);
    }

    #[test]
    fn five_hundred_family_is_retried_but_four_xx_is_not() {
        assert!(RetryPolicy::should_retry_status(500));
        assert!(RetryPolicy::should_retry_status(503));
        assert!(
            RetryPolicy::should_retry_status(429),
            "Drive rate-limits with 429"
        );
        for verdict in [400u16, 403, 404, 416] {
            assert!(
                !RetryPolicy::should_retry_status(verdict),
                "{verdict} is a verdict about the request, not a transient failure"
            );
        }
    }

    #[test]
    fn a_retryable_status_is_retried_then_succeeds() {
        let policy = RetryPolicy::default();
        let mut calls = 0usize;
        let mut waits: Vec<Duration> = Vec::new();
        let result = read_with_retry(
            &policy,
            policy.attempts(),
            || {
                calls += 1;
                if calls == 1 {
                    Err(ChapterError::HttpStatus { status: 503 })
                } else {
                    Ok(vec![1u8, 2, 3])
                }
            },
            |delay| waits.push(delay),
        );
        assert_eq!(result.expect("retry succeeds"), vec![1, 2, 3]);
        assert_eq!(calls, 2, "exactly one retry");
        assert_eq!(waits, vec![policy.backoffs[0]]);
    }

    #[test]
    fn a_404_is_never_retried() {
        let policy = RetryPolicy::default();
        let mut calls = 0usize;
        let result = read_with_retry(
            &policy,
            policy.attempts(),
            || {
                calls += 1;
                Err(ChapterError::HttpStatus { status: 404 })
            },
            |_| panic!("a 4xx must not wait for a retry"),
        );
        assert!(matches!(
            result,
            Err(ChapterError::HttpStatus { status: 404 })
        ));
        assert_eq!(calls, 1, "a 4xx is asked exactly once");
    }

    #[test]
    fn retries_stop_at_the_attempt_budget() {
        let policy = RetryPolicy::default();
        let mut calls = 0usize;
        let mut waits = 0usize;
        let result = read_with_retry(
            &policy,
            policy.attempts(),
            || {
                calls += 1;
                Err(ChapterError::Network {
                    detail: "reset".to_string(),
                })
            },
            |_| waits += 1,
        );
        assert!(result.is_err());
        assert_eq!(
            calls, 3,
            "one initial attempt plus the two retries, then stop"
        );
        assert_eq!(waits, 2, "no wait is scheduled after the final attempt");
    }

    #[test]
    fn malformed_answers_are_not_retried() {
        let policy = RetryPolicy::default();
        let mut calls = 0usize;
        let result = read_with_retry(
            &policy,
            policy.attempts(),
            || {
                calls += 1;
                Err(ChapterError::Malformed {
                    detail: "bad".to_string(),
                })
            },
            |_| {},
        );
        assert!(result.is_err());
        assert_eq!(
            calls, 1,
            "a parse verdict never benefits from a second read"
        );
    }

    #[test]
    fn memory_source_records_the_read_plan() {
        let mut source = MemorySource::new(vec![0u8; 100]);
        source.read_at(10, 5).expect("read");
        source.read_at(90, 10).expect("read");
        assert_eq!(source.reads, vec![(10, 5), (90, 10)]);
        assert_eq!(source.total_requested(), 15);
    }

    #[test]
    fn memory_source_reports_a_short_read_instead_of_truncating() {
        let mut source = MemorySource::new(vec![0u8; 10]);
        let err = source.read_at(5, 10).expect_err("past EOF");
        assert!(
            matches!(
                err,
                ChapterError::ShortRead {
                    wanted: 10,
                    got: 5,
                    ..
                }
            ),
            "{err:?}"
        );
    }
}
