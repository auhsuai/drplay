//! Public chapter types, limits, and error codes for the embedded reader.

use serde::Serialize;

/// Hard ceiling for ONE range response body.
///
/// The biggest legitimately-read element here is an MP4 `moov` (capped at
/// `mp4::MAX_MOOV_BYTES` = 32 MiB); every Matroska element this module reads is
/// under `MAX_ELEMENT_BYTES` (1 MiB). 34 MiB is the larger of the two plus
/// headroom, and it also catches a proxy that ignored `Range` and answered with
/// the whole file: refusing a 1.5 GB body on its declared length is the
/// difference between a 12 KB read and an out-of-memory kill.
pub const MAX_RESPONSE_BYTES: u64 = 34 * 1024 * 1024;

/// Hard ceiling for one Matroska element body this module will hold.
///
/// `Chapters` is hundreds of bytes (measured: 323..396 B across 119 real files)
/// and `Info` is tens; 1 MiB is ~1000x the largest observed and still a bounded
/// allocation. It is also the STITCH ceiling for `Chapters`: the measured
/// density is ~62 B per chapter, so even `MAX_CHAPTERS` (500) — and the same 500
/// inflated by multi-language `ChapterDisplay` variants — lands far below it. A
/// corrupt size field claiming gigabytes is refused with `OversizedValue` BEFORE
/// it is requested, so the windowed read can never grow into a large allocation.
pub const MAX_ELEMENT_BYTES: u64 = 1024 * 1024;

/// Deadline for ONE range request (headers + body).
///
/// A ~12 KB read from Drive through the local proxy answers in well under a
/// second; 10 s tolerates a slow uplink and stays below the frontend's own
/// patience for opening a track. It also bounds the whole read: the plan is a
/// handful of reads, and a hostile server that dribbles bytes cannot extend
/// each one past this.
pub const RANGE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

/// One chapter title in one language.
///
/// A Matroska `ChapterAtom` may carry several `ChapterDisplay` children, one per
/// language (RFC 9559 §5.1.7.1.4.9). All of them are returned, in the order the
/// file wrote them, so the frontend can pick by its own locale. Returning only
/// the first would show a Japanese title to a Spanish user on a release that
/// ships both.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChapterTitle {
    /// The title exactly as the container carries it (never re-cased/trimmed
    /// beyond NUL padding).
    pub title: String,
    /// Language tag of this title (`ChapLanguageBCP47`, else `ChapLanguage`).
    /// `None` when the file named the title without a language.
    pub language: Option<String>,
}

/// One chapter, in the shape the parser produces.
#[derive(Debug, Clone, PartialEq)]
pub struct Chapter {
    /// Seconds from the start of the track.
    pub start: f64,
    /// Seconds; EXCLUSIVE upper bound. Equals `start` for the last chapter when
    /// the container carried no duration — the frontend documents that as
    /// "length unknown", not "zero-length".
    pub end: f64,
    /// Every language variant the container stored, file order.
    pub titles: Vec<ChapterTitle>,
}

impl Chapter {
    /// The title a caller gets when it does not pick by language: the first one
    /// the file wrote. Kept explicit so "first" is a decision at the call site
    /// rather than an accident of indexing.
    pub fn primary_title(&self) -> &str {
        self.titles
            .first()
            .map(|title| title.title.as_str())
            .unwrap_or("")
    }
}

/// The wire shape the frontend receives: `ChapterInput` plus the language
/// variants and the discovered track duration.
///
/// `title`/`start`/`end`/`duration` are exactly `ChapterInput` in
/// `src/utils/chapters/types.ts`, so a caller can hand the object straight to
/// `classifyChapter`. The two additions are additive: existing consumers ignore
/// unknown fields.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChapterDto {
    /// PRIMARY title (first in file order). See `titles` to pick by language.
    pub title: String,
    pub start: f64,
    pub end: f64,
    /// Track duration in seconds; `0.0` means unknown, matching `ChapterInput`.
    pub duration: f64,
    /// Every language variant of this chapter's title, file order.
    pub titles: Vec<ChapterTitle>,
}

/// Why a chapter read failed.
///
/// The frontend MUST be able to separate "this file has no chapters" (a normal
/// answer: the feature simply does nothing) from "we could not read this file"
/// (a diagnostic worth surfacing once, and retrying later). Hence distinct
/// variants rather than one string. `code()` is the stable slug for the UI;
/// `Display` is prose.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ChapterError {
    /// The file is reachable but carries no chapter list. The normal answer for
    /// most files: do nothing, never retry.
    NoChapters { detail: String },
    /// The bytes are neither Matroska nor MP4. Cached as "none" by the caller.
    UnsupportedContainer { detail: String },
    /// An `EBML` header was expected but not found.
    NotMatroska { detail: String },
    /// An `ftyp` box was expected but not found.
    NotMp4 { detail: String },
    /// A container element the parser needs is absent (no `moov`, a `SeekHead`
    /// pointing past EOF).
    MissingElement { detail: String },
    /// The bytes do not parse: truncated VINT, size past the parent, ...
    Malformed { detail: String },
    /// A value is larger than this module will hold (a 9-byte uint, a body
    /// claiming gigabytes).
    OversizedValue { what: &'static str, bytes: usize },
    /// The proxy answered 401/403: the Drive token is unusable. Re-authenticate
    /// and retry once.
    Unauthorized { status: u16 },
    /// The proxy answered a non-2xx status that is not an auth verdict.
    HttpStatus { status: u16 },
    /// Transport failure (connect, reset, DNS, mid-body drop).
    Network { detail: String },
    /// One range request exceeded `RANGE_TIMEOUT`.
    Timeout { millis: u64 },
    /// A response was shorter than requested — a truncated body, not a verdict
    /// about the file.
    ShortRead { offset: u64, wanted: u64, got: u64 },
    /// The file uses QuickTime chapters (a text track), which needs a demuxer
    /// rather than a metadata read. Reported instead of an empty list so the
    /// caller knows the difference. See `mp4.rs`.
    Mp4QuickTimeChapters,
}

impl ChapterError {
    /// Stable snake_case slug for the frontend. Changing one is a breaking
    /// change for the UI, exactly like `FallbackError::code`.
    pub fn code(&self) -> &'static str {
        match self {
            Self::NoChapters { .. } => "no_chapters",
            Self::UnsupportedContainer { .. } => "unsupported_container",
            Self::NotMatroska { .. } => "not_matroska",
            Self::NotMp4 { .. } => "not_mp4",
            Self::MissingElement { .. } => "missing_element",
            Self::Malformed { .. } => "malformed",
            Self::OversizedValue { .. } => "oversized_value",
            Self::Unauthorized { .. } => "unauthorized",
            Self::HttpStatus { .. } => "http_status",
            Self::Network { .. } => "network",
            Self::Timeout { .. } => "timeout",
            Self::ShortRead { .. } => "short_read",
            Self::Mp4QuickTimeChapters => "mp4_quicktime_chapters",
        }
    }

    /// Whether asking again could produce a different answer.
    ///
    /// `NoChapters`/`Malformed`/`UnsupportedContainer` are verdicts about the
    /// FILE and repeat identically forever; a network blip or an expired token
    /// is not. The frontend uses this to decide between "hide the rail" and
    /// "retry later".
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn is_retryable(&self) -> bool {
        matches!(
            self,
            Self::Unauthorized { .. }
                | Self::HttpStatus { .. }
                | Self::Network { .. }
                | Self::Timeout { .. }
                | Self::ShortRead { .. }
        )
    }
}

impl std::fmt::Display for ChapterError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NoChapters { detail } => write!(f, "this file carries no chapters: {detail}"),
            Self::UnsupportedContainer { detail } => {
                write!(
                    f,
                    "not a chapter-capable container (Matroska or MP4): {detail}"
                )
            }
            Self::NotMatroska { detail } => write!(f, "not a Matroska file: {detail}"),
            Self::NotMp4 { detail } => write!(f, "not an MP4 file: {detail}"),
            Self::MissingElement { detail } => {
                write!(f, "a required container element is missing: {detail}")
            }
            Self::Malformed { detail } => write!(f, "the container is malformed: {detail}"),
            Self::OversizedValue { what, bytes } => {
                write!(
                    f,
                    "{what} is implausibly large ({bytes} bytes); refusing to read it"
                )
            }
            Self::Unauthorized { status } => {
                write!(
                    f,
                    "the stream proxy refused the read with HTTP {status}; sign in again"
                )
            }
            Self::HttpStatus { status } => {
                write!(f, "the stream proxy answered with HTTP {status}")
            }
            Self::Network { detail } => write!(f, "could not read the file: {detail}"),
            Self::Timeout { millis } => write!(f, "the range read timed out after {millis} ms"),
            Self::ShortRead {
                offset,
                wanted,
                got,
            } => write!(
                f,
                "a range read was truncated: wanted {wanted} bytes at {offset}, got {got}"
            ),
            Self::Mp4QuickTimeChapters => write!(
                f,
                "this MP4 stores chapters in a text track (QuickTime chapters), \
                 which this reader does not decode"
            ),
        }
    }
}

impl std::error::Error for ChapterError {}

/// Container families this reader understands.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ContainerKind {
    Matroska,
    Mp4,
}

impl ContainerKind {
    /// Picks the parser from the file's magic bytes.
    pub fn from_extension(extension: &str) -> Option<Self> {
        match extension
            .trim_start_matches('.')
            .to_ascii_lowercase()
            .as_str()
        {
            "mkv" | "mka" | "webm" | "mks" => Some(Self::Matroska),
            "mp4" | "m4v" | "m4a" | "mov" => Some(Self::Mp4),
            _ => None,
        }
    }
}
