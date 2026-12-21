//! Matroska chapter extraction over a `RangeSource`.
//!
//! ## The read plan, and why
//!
//! A real episode from the user's library lays out as (measured on the 1.52 GB
//! MKV named in the task):
//!
//! ```text
//! 0        EBML          35 B
//! 40       Segment       1,671,739,604 B
//! 52         SeekHead    96 B      <- first child of Segment
//! 4151       Info        127 B
//! 4284       Tracks      25,214 B
//! 30854      Attachments 69,060,239 B   <- 69 MB of embedded art
//! 69091101   Chapters    382 B
//! 1671736598 Tags
//! ```
//!
//! The obvious implementation — walk top-level elements until `Chapters` —
//! has to step over the 69 MB `Attachments` element for a 382-byte answer. So:
//!
//! 1. One read of the head (`HEAD_PROBE_BYTES`, 4 KiB): EBML header, Segment
//!    header, and this file's whole `SeekHead` at 52..148. (Measured over 119
//!    of the user's files: the `SeekHead` always ends at 153 bytes, i.e. the
//!    index never leaves the first 4 KiB.)
//! 2. Parse `SeekHead` → `Seek`/`SeekID`/`SeekPosition`. If `Chapters` is
//!    indexed, ONE windowed read at `segment_data_start + SeekPosition` returns
//!    the header AND the body (see [`read_element_windowed`]).
//!
//! TWO reads for a normal file. `Attachments` is never requested;
//! `tests::seek_head_costs_exactly_two_reads` asserts the exact offsets and the
//! exact read count, so that property is pinned, not hoped for.
//!
//! ## The track duration is the CALLER's
//!
//! The last chapter's `end` needs the track's length. The player already knows
//! it (`AudioController.getDuration()` — the very number its own seek rail is
//! drawn from), so the command takes it as an argument and this module does not
//! read the file's `Info` element for it. That used to cost two more round trips
//! to Drive per play for a value the caller had in hand.
//!
//! The file's own `Duration` remains a FALLBACK for a caller that has nothing
//! usable yet (an invalid/absent value, e.g. a first load whose `duration`
//! property has not been pushed). Precedence, in order:
//!
//! 1. the caller's value, when it is finite and positive;
//! 2. `Info`/`Duration` from the file;
//! 3. neither — the last chapter's `end` equals its own `start`, which the
//!    frontend documents as "length unknown" (and the band is then clamped by
//!    the player's duration, so nothing is painted past the rail).
//!
//! The caller's value cannot disagree with what the user sees: it IS the value
//! the player uses for its own rail, so a chapter's end and the rail's length
//! are the same number by construction rather than by coincidence.
//!
//! ## Without a `SeekHead`
//!
//! `SeekHead` is only RECOMMENDED (RFC 9559 §6.3), so some writers omit it. The
//! fallback walks top-level headers with a bounded forward scan: each step
//! fetches at most `HEADER_PROBE_BYTES` (12) at the current element start and
//! jumps to the next sibling, so stepping over a 69 MB payload costs 12 bytes.
//! A total-bytes budget and an element-count cap bound the walk; past either,
//! the scan reports "no chapters" instead of turning into a file download.

use super::Chapter;

mod parse;
mod read;
#[allow(unused_imports)]
pub use read::{read_chapters, read_chapters_with_head};

/// Bytes fetched for the first read: header + Segment header + a `SeekHead`.
///
/// 4 KiB covers `EBML` (~40 B), the `Segment` header (~12 B) and a `SeekHead`
/// of ~8 entries (~200 B) with an order of magnitude to spare — measured on 119
/// of the user's files, the `SeekHead` always ends at 153 bytes, i.e. 2.7% of
/// this window, and not one file in the library indexes past 4 KiB. Larger
/// would only widen the window a corrupt size field could abuse; much smaller
/// (512 B) starts missing files that also index Cues, Tags, Attachments,
/// ChapterTrack entries and more.
pub const HEAD_PROBE_BYTES: u64 = 4096;

/// Bytes fetched for the `Chapters` element: header AND body in one request.
///
/// ## Why 16 KiB, measured against the real files
///
/// The 119 measured files carry a `Chapters` element of 323..396 bytes (median
/// 372 B) holding 6 chapters — about 62 bytes per chapter. At that density a
/// 16 KiB window covers ~264 chapters, i.e. every realistic chaptered release
/// (a DVD has < 32, a scene-chaptered film < 200) in ONE request, while staying
/// trivially cheap next to the stream it accompanies: 16 KiB against a video
/// that is hundreds of KB/s and a 1.5 GB file (1/100,000th of it).
///
/// It is deliberately NOT the whole ceiling (`MAX_ELEMENT_BYTES` = 1 MiB):
/// `MAX_CHAPTERS` (500) is a real possibility at ~62 B/chapter ≈ 31 KB, and
/// multi-language `ChapterDisplay` inflates that further, so a window that
/// tried to cover the worst case would multiply the common-case bytes by ~40
/// for a file that will never need them. The rare large element STITCHES: see
/// [`read_element_windowed`], which reads the remainder in one more request.
pub const CHAPTER_WINDOW_BYTES: u64 = 16 * 1024;

/// Read budget for the no-`SeekHead` fallback, cumulative over the scan.
///
/// A policy number, not a measurement. The fallback serves files whose index is
/// missing, and such a file's top-level header chain is tens of kilobytes;
/// 128 KiB is ~4x that. The point of a budget is the other bound: it is
/// ~1/500th of the 69 MB `Attachments` payload the scan may have to step over,
/// so even a pathological chain can never decay into "download the movie".
pub const FALLBACK_SCAN_BUDGET_BYTES: u64 = 128 * 1024;

/// Hard cap on top-level elements visited by the fallback scan. A well-formed
/// file has < 20 (SeekHead, Info, Tracks, Attachments, Chapters, Cues, Tags,
/// Cluster×n); 512 bounds the loop against a file of zero-length siblings.
pub const FALLBACK_SCAN_MAX_ELEMENTS: usize = 512;

/// Bytes fetched for one header in the fallback scan: a 4-byte ID plus an
/// 8-byte size is the widest legal EBML header (RFC 8794 §5, §6).
pub const HEADER_PROBE_BYTES: u64 = 12;

/// Longest `SeekHead` walked. One entry is ~20 B, so 64 entries is ~1.3 KiB; a
/// real file indexes 6-10 elements. Bounded so a hostile index cannot make us
/// parse forever.
pub const MAX_SEEK_ENTRIES: usize = 64;

/// Most chapters returned. A DVD has < 32, a scene-chaptered film < 200. Past
/// 500 the data is not a chapter list and the seek rail has no room for it.
pub const MAX_CHAPTERS: usize = 500;

/// Most `ChapterDisplay` language variants kept per chapter. Real files carry
/// 1-3; 16 stops one chapter from smuggling in a translation table.
pub const MAX_TITLES_PER_CHAPTER: usize = 16;


/// Chapters of a Matroska document plus the track duration when it was read.
#[derive(Debug)]
pub struct MatroskaChapters {
    pub chapters: Vec<Chapter>,
    /// `None` when `Info`/`Duration` was unavailable, so the last chapter's
    /// `end` fell back to its own start. See `chapters::mod` for the contract.
    pub duration_seconds: Option<f64>,
}
