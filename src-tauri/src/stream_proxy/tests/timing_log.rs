use super::common::*;
use super::super::*;
use std::time::{Duration, Instant};

// ---------------------------------------------------------------------------
// Timing instrumentation
//
// The harness drives the REAL proxy over TCP, so a test cannot reach the
// per-request record directly. `timing::test_log` (compiled out of production)
// collects the finished lines instead: no second sink threaded through
// `spawn_proxy`, and the assertions read exactly what an operator reads in the
// log file. Each test uses its own file id because the collector is global.
// ---------------------------------------------------------------------------

/// How often the poll below re-reads the collector.
const TIMING_WAIT_STEP: Duration = Duration::from_millis(20);
/// Budget for the summary line to appear (it is emitted once the first frame
/// is forwarded, which trails the client's `send()`).
const TIMING_WAIT_BUDGET: Duration = Duration::from_secs(5);
/// Same rule as `timing::short_file_id`: the log keeps the first 8 characters.
const TIMING_FILE_ID_PREFIX: usize = 8;

/// Poll the test log until `file_id` has a line.
async fn timing_line_for(file_id: &str) -> String {
    let prefix = &file_id[..file_id.len().min(TIMING_FILE_ID_PREFIX)];
    let started = Instant::now();
    loop {
        let mut lines = timing::test_log::lines_for(prefix);
        if let Some(line) = lines.pop() {
            return line;
        }
        assert!(
            started.elapsed() < TIMING_WAIT_BUDGET,
            "no [timing] line for file {file_id} within {TIMING_WAIT_BUDGET:?}"
        );
        tokio::time::sleep(TIMING_WAIT_STEP).await;
    }
}

fn timing_field<'a>(line: &'a str, key: &str) -> &'a str {
    timing::test_log::field(line, key)
        .unwrap_or_else(|| panic!("line is missing {key}= : {line}"))
}

/// A plain 200 request records hop count and a first-byte mark, with the
/// fields an operator parses (`hops=`, `status=`, `hdr_ms=`, `first_byte_ms=`),
/// and never logs the full file id.
#[tokio::test(flavor = "multi_thread")]
async fn timing_records_hops_and_first_byte_for_a_plain_request() {
    // 40-char file id (all characters allowed by the validator): the log must
    // keep only the 8-char prefix, so this also proves full ids never leak.
    let file_id = "timingdirectfile-id_0123456789abcdefghijkl";
    let (upstream_port, _recorded) = spawn_fixture(vec![respond(200, vec![], b"timing-body")]);
    let tokens = StubTokens::new("stale-token-a", &[]);
    let (port, _events) = start_proxy(
        format!("http://127.0.0.1:{upstream_port}"),
        tokens,
        TEST_IDLE_TIMEOUT,
        TEST_IDLE_TIMEOUT,
    )
    .await;

    let response = get(port, file_id, Some("bytes=0-99")).await;
    assert_eq!(response.status(), 200);
    let body = response.bytes().await.expect("body must stream");
    assert_eq!(body.as_ref(), b"timing-body", "timing must not touch the bytes");

    let line = timing_line_for(file_id).await;
    assert!(line.contains("file=timingdi "), "file id must be shortened: {line}");
    assert!(!line.contains(file_id), "the full file id must never be logged: {line}");
    assert_eq!(timing_field(&line, "range"), "bytes=0-99");
    assert_eq!(timing_field(&line, "hops"), "0", "a direct answer follows no redirect");
    assert_eq!(timing_field(&line, "status"), "200");
    let first_byte = timing_field(&line, "first_byte_ms");
    assert_ne!(first_byte, "n/a", "the first forwarded frame must be stamped: {line}");
    assert!(
        first_byte.parse::<u128>().is_ok(),
        "first_byte_ms must be a millisecond count, got {first_byte}"
    );
    assert!(
        timing_field(&line, "hdr_ms").parse::<u128>().is_ok(),
        "hdr_ms must be a millisecond count: {line}"
    );
    // hyper stops polling the body once the declared length is satisfied, so a
    // fully read response legitimately ends on `first-byte` (the Drop report)
    // instead of a terminal `None` frame. Both mean "a healthy body went out";
    // a failure reason here would be the regression.
    let end = timing_field(&line, "end");
    assert!(
        end == "completed" || end == "first-byte",
        "a healthy body must not report a failure reason, got end={end}: {line}"
    );
}

/// A redirect chain must be counted: the timing line is the only place the
/// hop count is visible, and a slow first byte is often a Drive 302 chain.
#[tokio::test(flavor = "multi_thread")]
async fn timing_counts_redirect_hops() {
    let (second_port, _second_recorded) = spawn_fixture(vec![respond(200, vec![], b"hop-body")]);
    let location = format!("http://127.0.0.1:{second_port}/drive/v3/files/redirected?alt=media");
    let (first_port, _first_recorded) =
        spawn_fixture(vec![respond(302, vec![("Location", location)], b"")]);
    let tokens = StubTokens::new("stale-token-a", &[]);
    let (port, _events) = start_proxy(
        format!("http://127.0.0.1:{first_port}"),
        tokens,
        TEST_IDLE_TIMEOUT,
        TEST_IDLE_TIMEOUT,
    )
    .await;

    let response = get(port, "timinghopfile", None).await;
    assert_eq!(response.status(), 200);
    let _body = response.bytes().await.expect("body must stream");

    let line = timing_line_for("timinghopfile").await;
    assert_eq!(timing_field(&line, "hops"), "1", "one 302 hop must be counted: {line}");
    assert_eq!(timing_field(&line, "status"), "200");
}

/// A non-2xx pass-through is accounted for by its status: its body must not
/// re-classify the end reason as a normal completion.
#[tokio::test(flavor = "multi_thread")]
async fn timing_reports_passthrough_for_non_2xx() {
    let (upstream_port, _recorded) = spawn_fixture(vec![respond(403, vec![], b"forbidden")]);
    let tokens = StubTokens::new("stale-token-a", &[]);
    let (port, _events) = start_proxy(
        format!("http://127.0.0.1:{upstream_port}"),
        tokens,
        TEST_IDLE_TIMEOUT,
        TEST_IDLE_TIMEOUT,
    )
    .await;

    let response = get(port, "timingforbidden", None).await;
    assert_eq!(response.status(), 403);
    let _body = response.bytes().await.expect("body must stream");

    let line = timing_line_for("timingforbidden").await;
    assert_eq!(timing_field(&line, "status"), "403");
    assert_eq!(
        timing_field(&line, "end"),
        "passthrough",
        "a mirrored non-2xx keeps its own end reason: {line}"
    );
}

/// A request whose upstream never answers still gets exactly one line, with
/// the failure as the end reason and `n/a` marks -- never a fabricated 0ms
/// first byte.
#[tokio::test(flavor = "multi_thread")]
async fn timing_reports_error_when_the_upstream_never_answers() {
    /// Short headers deadline so a silent unreachable port fails the test
    /// quickly instead of waiting out the production 15s.
    const FAILURE_DEADLINE: Duration = Duration::from_secs(2);
    let tokens = StubTokens::new("stale-token-a", &[]);
    // Port 1 on loopback: nothing listens. Which status surfaces depends on
    // how the OS reports the connect attempt (refused -> 502, silent -> the
    // headers deadline -> 504), so the test pins what actually matters.
    let (port, _events) = start_proxy(
        "http://127.0.0.1:1".to_string(),
        tokens,
        FAILURE_DEADLINE,
        TEST_IDLE_TIMEOUT,
    )
    .await;

    let response = get(port, "timingerrorfile", None).await;
    assert!(
        matches!(response.status().as_u16(), 502 | 504),
        "an unreachable upstream must answer 502/504, got {}",
        response.status()
    );
    let answered_status = response.status().as_u16().to_string();

    let line = timing_line_for("timingerrorfile").await;
    assert_eq!(timing_field(&line, "end"), "error");
    assert_eq!(timing_field(&line, "hdr_ms"), "n/a");
    assert_eq!(timing_field(&line, "first_byte_ms"), "n/a");
    assert_eq!(
        timing_field(&line, "status"),
        answered_status,
        "the line must carry the status that answered: {line}"
    );
}

/// The idle abort marks its own end reason, so a stalled stream is not
/// indistinguishable from a client hang-up in the timing line.
#[tokio::test(flavor = "multi_thread")]
async fn timing_reports_idle_abort() {
    let (upstream_port, _recorded) = spawn_fixture(vec![respond_stalling(
        206,
        &[0u8; STALLED_FIRST_BYTES],
        STALLED_TOTAL_LENGTH,
        Duration::from_secs(10),
    )]);
    let tokens = StubTokens::new("stale-token-a", &[]);
    let (port, _events) = start_proxy(
        format!("http://127.0.0.1:{upstream_port}"),
        tokens,
        TEST_IDLE_TIMEOUT,
        SHORT_IDLE_TIMEOUT,
    )
    .await;

    let response = reqwest::Client::new()
        .get(format!(
            "http://127.0.0.1:{port}/stream/{TEST_CAPABILITY}/timingidlefile"
        ))
        .send()
        .await
        .expect("stalled request must get a response");
    assert_eq!(response.status(), 206);
    let body = tokio::time::timeout(SHORT_IDLE_TIMEOUT + ABORT_MARGIN, response.bytes())
        .await
        .expect("client read must terminate after the idle deadline");
    assert!(body.is_err(), "aborted body must surface as a read error");

    let line = timing_line_for("timingidlefile").await;
    assert_eq!(timing_field(&line, "end"), "idle-abort");
    assert_ne!(
        timing_field(&line, "first_byte_ms"),
        "n/a",
        "the stall happened after a first byte: {line}"
    );
}

