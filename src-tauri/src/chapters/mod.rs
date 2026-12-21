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
mod service;
mod types;

#[cfg(test)]
mod tests;

#[allow(unused_imports)]
pub use service::{read_chapters, read_chapters_blocking, stream_url};
#[allow(unused_imports)]
pub use types::{
    Chapter, ChapterDto, ChapterError, ChapterTitle, ContainerKind, MAX_ELEMENT_BYTES,
    MAX_RESPONSE_BYTES, RANGE_TIMEOUT,
};

// `#[tauri::command]` generates wrapper/name macros in `service`; re-export
// them here so `generate_handler![chapters::read_chapters]` resolves the path.
pub(crate) use service::{__cmd__read_chapters, __tauri_command_name_read_chapters};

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
