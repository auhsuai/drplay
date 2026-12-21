//! Chapter reader service: stream URL, container sniffing, and the Tauri command.

use super::range::{HttpRangeSource, RangeSource};
use super::types::{Chapter, ChapterDto, ChapterError, ContainerKind, RANGE_TIMEOUT};
use super::{ebml, matroska, mp4};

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
