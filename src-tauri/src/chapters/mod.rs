//! Embedded chapter metadata reader (Matroska `Chapters`, MP4 `chpl`).
//!
//! ## What this module is, and is not
//!
//! It reads the chapter LIST a container carries: titles plus start times. It
//! does NOT classify those titles (see `src/utils/chapters/classify.ts`), does
//! NOT paint anything, does NOT cache, and does NOT scan folders. Classification
//! is a pure frontend concern; caching is a frontend phase keyed on file size +
//! modified time.
//!
//! ## Why over the stream proxy and not the disk
//!
//! The player streams every file through the app's localhost proxy
//! (`src-tauri/src/stream_proxy`), so a chapter read must go through the SAME
//! URL the player uses: same Drive file id, same port, same token handling. A
//! disk read would only work for downloaded files and would read a different
//! copy of the file than the one playing. `stream_url` below is the single
//! source of truth for that URL, mirroring `buildProxyStreamUrl` in
//! `src/lib/mpvProtocol.ts:211`.
//!
//! ## The expensive mistake this design avoids
//!
//! Chapter data is a few hundred bytes, and in a real Matroska file it can sit
//! behind 69 MB of embedded cover art. See `matroska.rs` for the measured
//! layout and the `SeekHead`-first read plan: ~13 KB per file, and the big
//! element is never requested.

mod ebml;
mod matroska;
mod mp4;
mod range;

#[cfg(test)]
mod tests;


use range::{HttpRangeSource, RangeSource};

mod types;

pub use types::{
    Chapter, ChapterDto, ChapterError, ChapterTitle, ContainerKind, MAX_ELEMENT_BYTES,
    MAX_RESPONSE_BYTES, RANGE_TIMEOUT,
};

/// The player's stream URL for a track: the SAME construction as
/// `buildProxyStreamUrl` in `src/lib/mpvProtocol.ts`
/// (`PROXY_ORIGIN:port/stream/capability/trackId`, with
/// `PROXY_ORIGIN = http://127.0.0.1` and `STREAM_PATH = /stream/`).
///
/// Duplicated on purpose rather than shared: the frontend value arrives as a
/// Tauri command argument, and re-deriving it here from (track id, port,
/// capability) keeps the Rust side authoritative about what it reads — a caller
/// cannot point the reader at a different file than the player.
///
/// `capability` is the random per-process path segment `stream_proxy_start`
/// returns. Without it the proxy answers 404, so a reader that does not know it
/// cannot read the file even when it knows the port.
pub fn stream_url(track_id: &str, port: u16, capability: &str) -> Result<String, ChapterError> {
    // The proxy only accepts `[A-Za-z0-9_-]+` file ids (`is_valid_file_id`), so
    // an id that would need escaping is rejected here instead of being pasted
    // into a URL. This also keeps a hostile id out of the proxy's path.
    let valid = !track_id.is_empty()
        && track_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-');
    if !valid {
        return Err(ChapterError::UnsupportedContainer {
            detail: format!("track id {track_id:?} is not a Drive file id ([A-Za-z0-9_-]+)"),
        });
    }
    // The capability must satisfy the SAME rule as a file id (the proxy's
    // `stream_proxy_start` mints a 32-char lowercase UUID, well inside it).
    // Never include the value in the error: a mistake here must not leak it.
    let capability_valid = !capability.is_empty()
        && capability.len() <= 128
        && capability
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-');
    if !capability_valid {
        return Err(ChapterError::UnsupportedContainer {
            detail: "the stream proxy capability does not match [A-Za-z0-9_-]{1,128}".to_string(),
        });
    }
    Ok(format!(
        "http://127.0.0.1:{port}/stream/{capability}/{track_id}"
    ))
}

/// Reads the chapter list of `track_id` through the local stream proxy.
///
/// `file_size` must be the size the player already knows (Drive metadata):
/// `RangeSource::len` needs it, and a HEAD request would cost another round
/// trip for a value the caller already has. A wrong size is not fatal — the
/// reads below are Range requests and a size beyond EOF surfaces as a typed
/// `ShortRead`/`Malformed`, never a panic.
///
/// `track_duration` is the length the PLAYER is using (its `duration` property,
/// i.e. the number its own seek rail is drawn from). It is used for the last
/// chapter's `end`, which removes the `Info` round trip from every play; the
/// file's own `Duration` is only read when this is absent or unusable. See
/// `matroska.rs`'s module comment for the precedence.
///
/// Blocking on purpose: the Tauri command wraps it in `spawn_blocking`, which
/// keeps the parser plain (no `async` in the recursive EBML walk) and makes the
/// whole read countable and testable against `MemorySource`.
pub fn read_chapters_blocking<S: RangeSource>(
    source: &mut S,
    container_hint: Option<ContainerKind>,
    track_duration: Option<f64>,
) -> Result<Vec<ChapterDto>, ChapterError> {
    let len = source.len();
    if len == 0 {
        return Err(ChapterError::NoChapters {
            detail: "the file is empty".to_string(),
        });
    }
    // ONE read from offset 0 does both jobs: the 16-byte sniff needs only the
    // magic bytes, and the container parser needs the head, so the largest head
    // is fetched once and reused. Fetching 16 bytes and then re-reading 4 KiB at
    // the same offset would charge every file a whole wasted round trip to
    // Drive — the exact cost this module exists to avoid.
    let head_len = match container_hint {
        Some(ContainerKind::Matroska) => matroska::HEAD_PROBE_BYTES,
        Some(ContainerKind::Mp4) => mp4::HEAD_PROBE_BYTES,
        // Unknown container: the Matroska probe is the smaller of the two and
        // MP4 re-reads its own (larger) head only when it really is an MP4.
        None => matroska::HEAD_PROBE_BYTES,
    }
    .min(len);
    let head = source.read_at(0, head_len)?;
    let kind = match container_hint {
        Some(kind) => kind,
        None => detect(&head)?,
    };
    log::debug!("[chapters] reading {len} bytes as {kind:?}");

    match kind {
        ContainerKind::Matroska => {
            let parsed = matroska::read_chapters_with_head(source, head, track_duration)?;
            Ok(to_dtos(parsed.chapters, parsed.duration_seconds))
        }
        ContainerKind::Mp4 => {
            // The MP4 head is 64 KiB; a sniffed MP4 needs one more read here.
            // That only happens for MP4 files (an MKV never pays it), and an
            // MP4 chapter read is 2 reads total, so it is not worth doubling
            // the sniff read for every MKV to avoid it.
            let head = if head.len() as u64 >= mp4::HEAD_PROBE_BYTES.min(len) {
                head
            } else {
                source.read_at(0, mp4::HEAD_PROBE_BYTES.min(len))?
            };
            let chapters = mp4::read_chapters_with_head(source, head)?;
            Ok(to_dtos(chapters, None))
        }
    }
}

/// Sniffs the container from the first bytes of the file.
fn detect(probe: &[u8]) -> Result<ContainerKind, ChapterError> {
    if ebml::looks_like_ebml(probe) {
        return Ok(ContainerKind::Matroska);
    }
    if mp4::looks_like_mp4(probe) {
        return Ok(ContainerKind::Mp4);
    }
    Err(ChapterError::UnsupportedContainer {
        detail: format!(
            "the first bytes are {:02X?}, neither EBML nor ftyp",
            &probe[..probe.len().min(8)]
        ),
    })
}

/// Maps parsed chapters to the wire shape, filling `duration` for all of them.
fn to_dtos(chapters: Vec<Chapter>, duration_seconds: Option<f64>) -> Vec<ChapterDto> {
    let duration = duration_seconds.unwrap_or(0.0);
    chapters
        .into_iter()
        .map(|chapter| ChapterDto {
            title: chapter.primary_title().to_string(),
            start: chapter.start,
            end: chapter.end,
            duration,
            titles: chapter.titles,
        })
        .collect()
}

/// Tauri command: chapters for the track the player is currently streaming.
///
/// `trackId` is the same Drive file id `buildProxyStreamUrl` puts in the URL, so
/// the file read here is exactly the file being played. `fileSize` is the size
/// the frontend already has from Drive metadata.
///
/// `capability` is the random per-process path segment `stream_proxy_start`
/// returned; `stream_url` refuses to build a URL without a well-shaped one, and
/// the proxy answers 404 if it does not match the started proxy's.
///
/// `trackDuration` is the length the PLAYER already knows (`getDuration()`), in
/// seconds. It is what the last chapter's `end` is computed from, and it is
/// authoritative because it is the same number the player's own rail uses — so a
/// chapter's end can never disagree with what the user sees. The file's own
/// `Info`/`Duration` is read ONLY as a fallback when this is absent or unusable,
/// which is what removes two Drive round trips from every play.
///
/// Deliberately does NOT cache: caching is a later frontend phase (Dexie, keyed
/// on file size + modified time), which also lets it cache the negative answers
/// without this command growing state.
#[tauri::command]
pub async fn read_chapters(
    track_id: String,
    port: u16,
    capability: String,
    file_size: u64,
    container_hint: Option<String>,
    track_duration: Option<f64>,
) -> Result<Vec<ChapterDto>, String> {
    let url = match stream_url(&track_id, port, &capability) {
        Ok(url) => url,
        Err(error) => {
            // Log the id (user file data, not a secret) with the reason, so a
            // rejected id is diagnosable without a debugger. The capability is
            // never part of this line: `stream_url`'s error names only its shape.
            log::warn!("[chapters] refusing track {track_id}: {error}");
            return Err(error.to_string());
        }
    };
    let hint = container_hint
        .as_deref()
        .and_then(ContainerKind::from_extension);

    let client = reqwest::Client::builder().build().map_err(|build_error| {
        format!("could not build the chapter reader client: {build_error}")
    })?;

    // The runtime handle is captured HERE, in the async command body, where a
    // runtime is unquestionably current. Passing it down is what lets the
    // blocking closure use exactly one `block_on`: the previous shape took the
    // handle at read time and ALSO wrapped the parse in `block_on`, so the inner
    // call met an already-entered runtime and panicked ("Cannot start a runtime
    // from within a runtime"). One entry, on a thread whose job is to block.
    let runtime_handle = tokio::runtime::Handle::current();

    // All the parsing is synchronous and CPU-trivial but the reads are not:
    // run the whole thing off the UI thread.
    tauri::async_runtime::spawn_blocking(move || {
        let mut source =
            HttpRangeSource::new(runtime_handle, client, url, file_size, RANGE_TIMEOUT);
        read_chapters_blocking(&mut source, hint, track_duration).map_err(|error| {
            log::info!("[chapters] track {track_id}: {} ({})", error.code(), error);
            error.code().to_string()
        })
    })
    .await
    .map_err(|join_error| format!("the chapter read task failed: {join_error}"))?
}

#[cfg(test)]
mod command_tests {
    /// REGRESSION for a panic that crashed the shipped app on the first real
    /// file it read: "Cannot start a runtime from within a runtime".
    ///
    /// The command used to wrap its synchronous parse in
    /// `tauri::async_runtime::block_on`, while `HttpRangeSource::read_at` made
    /// its own blocking entry on top. On a blocking-pool thread
    /// `Handle::try_current()` succeeds (the pool enters the runtime at thread
    /// start), so nothing warned; the second `enter_runtime` on an
    /// already-entered thread is what panicked.
    ///
    /// WHY the test drives the COMMAND and not `read_at`: a single blocking
    /// entry inside `spawn_blocking` is legal and does not panic - measured.
    /// The bug only exists as the PAIR, so only the caller can reproduce it. A
    /// test of the reader alone passed against the broken code.
    ///
    /// The runtime is installed under a `Once` because `tauri::async_runtime`
    /// initialises lazily and is shared with every other test in this binary: a
    /// handle captured from one runtime driving another's pool panics for an
    /// unrelated reason. Pinning it first makes this deterministic.
    ///
    /// Port 1 is reserved and closed, so the read fails fast with a typed code
    /// rather than reaching the network.
    #[test]
    fn the_command_does_not_panic_reading_a_dead_proxy() {
        static RUNTIME_INIT: std::sync::Once = std::sync::Once::new();
        RUNTIME_INIT.call_once(|| {
            let runtime = tokio::runtime::Builder::new_multi_thread()
                .enable_all()
                .build()
                .expect("build the test runtime");
            tauri::async_runtime::set(runtime.handle().clone());
            // Leak on purpose: the runtime must outlive every test in this
            // binary, and dropping it would shut down the pool the command uses.
            std::mem::forget(runtime);
        });

        let outcome = tauri::async_runtime::block_on(super::read_chapters(
            "deadPortTrack".to_string(),
            1,
            "test-capability".to_string(),
            1024,
            Some("mkv".to_string()),
            None,
        ));

        let code = outcome.expect_err("a dead proxy cannot serve chapters");
        assert!(
            code == "network" || code == "timeout",
            "expected a typed range error code, got {code:?}"
        );
    }
}

#[cfg(test)]
mod dto_tests {
    use super::*;

    #[test]
    fn codes_are_stable_snake_case_and_unique() {
        let all = [
            ChapterError::NoChapters {
                detail: String::new(),
            },
            ChapterError::UnsupportedContainer {
                detail: String::new(),
            },
            ChapterError::NotMatroska {
                detail: String::new(),
            },
            ChapterError::NotMp4 {
                detail: String::new(),
            },
            ChapterError::MissingElement {
                detail: String::new(),
            },
            ChapterError::Malformed {
                detail: String::new(),
            },
            ChapterError::OversizedValue {
                what: "body",
                bytes: 1,
            },
            ChapterError::Unauthorized { status: 401 },
            ChapterError::HttpStatus { status: 500 },
            ChapterError::Network {
                detail: String::new(),
            },
            ChapterError::Timeout { millis: 10 },
            ChapterError::ShortRead {
                offset: 0,
                wanted: 1,
                got: 0,
            },
            ChapterError::Mp4QuickTimeChapters,
        ];
        let mut seen = std::collections::HashSet::new();
        for error in &all {
            assert!(seen.insert(error.code()), "duplicate code {}", error.code());
            // snake_case with digits allowed: `not_mp4` is a legitimate slug.
            assert!(
                error
                    .code()
                    .chars()
                    .all(|c| c.is_ascii_lowercase() || c == '_' || c.is_ascii_digit()),
                "{} is not snake_case",
                error.code()
            );
            assert!(!error.to_string().is_empty());
        }
        assert_eq!(all.len(), seen.len());
    }

    #[test]
    fn no_chapters_is_not_retryable_but_a_network_blip_is() {
        assert!(!ChapterError::NoChapters {
            detail: String::new()
        }
        .is_retryable());
        assert!(!ChapterError::Malformed {
            detail: String::new()
        }
        .is_retryable());
        assert!(ChapterError::Network {
            detail: String::new()
        }
        .is_retryable());
        assert!(ChapterError::Timeout { millis: 1 }.is_retryable());
        assert!(ChapterError::Unauthorized { status: 401 }.is_retryable());
    }

    #[test]
    fn stream_url_matches_the_frontend_construction() {
        assert_eq!(
            stream_url("1AbC_d-Ef", 45678, "cap_1-Ab").expect("url"),
            "http://127.0.0.1:45678/stream/cap_1-Ab/1AbC_d-Ef"
        );
    }

    #[test]
    fn stream_url_rejects_ids_the_proxy_would_reject() {
        for bad in ["", "a/b", "a b", "../../etc/passwd", "a?x=1"] {
            assert!(
                stream_url(bad, 1, "test-capability").is_err(),
                "{bad:?} must be refused"
            );
        }
    }

    #[test]
    fn stream_url_rejects_capabilities_the_proxy_would_reject() {
        // The shape rule is `[A-Za-z0-9_-]{1,128}`; the id is valid here so the
        // only reason to fail is the capability. The error never carries the
        // value (checked by the message assertion).
        let too_long = "a".repeat(129);
        for bad in ["", "a/b", "a b", "a?x=1", too_long.as_str()] {
            let error = stream_url("1AbC_d-Ef", 1, bad).expect_err("capability must be refused");
            assert!(
                !error.to_string().contains(bad) || bad.is_empty(),
                "the error must not echo the capability value"
            );
        }
        assert!(stream_url("1AbC_d-Ef", 1, &"a".repeat(128)).is_ok());
    }

    #[test]
    fn extension_hints_cover_the_containers_this_reader_knows() {
        assert_eq!(
            ContainerKind::from_extension("MKV"),
            Some(ContainerKind::Matroska)
        );
        assert_eq!(
            ContainerKind::from_extension(".m4a"),
            Some(ContainerKind::Mp4)
        );
        assert_eq!(ContainerKind::from_extension("avi"), None);
    }

    #[test]
    fn chapter_dto_serialises_with_camel_case_fields() {
        let dto = ChapterDto {
            title: "Intro".to_string(),
            start: 1.5,
            end: 90.0,
            duration: 1400.0,
            titles: vec![ChapterTitle {
                title: "Intro".to_string(),
                language: Some("eng".to_string()),
            }],
        };
        let json = serde_json::to_string(&dto).expect("serialise");
        assert!(json.contains("\"title\":\"Intro\""), "{json}");
        assert!(json.contains("\"start\":1.5"), "{json}");
        assert!(json.contains("\"end\":90.0"), "{json}");
        assert!(json.contains("\"duration\":1400.0"), "{json}");
        assert!(json.contains("\"language\":\"eng\""), "{json}");
    }
}
