export const META_MODULE = "metadata";
export const JPEG_MIME = "image/jpeg";
export const METADATA_LRU_KEY = "__drplay_metadata_lru";
export const METADATA_KEY_PREFIX = "metadata_";
export const UNKNOWN_ARTIST = "Unknown Artist";
export const FALLBACK_AUDIO_FILENAME = "audio.mp3";
export const V_PLACEHOLDER = 9;
// Real parsed entries carry v=8: searchEngine.isRealCacheEntry accepts any
// data.v < V_PLACEHOLDER, so real metadata becomes searchable while v:9
// placeholders stay invisible. Keep V_PLACEHOLDER untouched (tests depend on
// the exact 9).
export const REAL_METADATA_VERSION = 8;
// Header-extraction schema for CachedMetadata. Old rows (no value) still serve
// their title/cover from cache, and the background scheduler re-enriches them.
export const METADATA_ENRICHMENT_VERSION = 1;
export const FRESH_WRITE_WINDOW_MS = 5_000;
// ID3v2 tag budget (Task B): MP3s carry their cover inside the ID3v2 tag and
// music-metadata reads the WHOLE tag body up-front (one readToken) — a tag
// larger than the default 20MB fetch budget nuked the entire entry (v:9
// placeholder). These constants bound the raised per-file budget.
export const TAG_BUDGET_MAX = 32 * 1024 * 1024; // hard cap for the raised budget
// Widens the raised-BUDGET threshold ONLY (tag body + header + this slack), so
// a tag ending just past the 20MB default still gets a raised budget covering
// 64KB chunk alignment + frame overhead. Since C12 it no longer widens the
// prefetch RANGE: that one stops at the real tag end, so a 600KB tag inside an
// 8MB file no longer pays a range request for ~1MB of bytes nobody reads.
export const COVER_SLACK_BYTES = 1 * 1024 * 1024;
// Blind head fetch (slice 2): ONE request covers format detection, the m4a
// box walk AND a typical ID3v2 tag body — the old 128KB head forced a byte-0
// refetch whenever the tag spilled past it (the tag prefetch started at 0).
// 24 x 64KB chunks, and 64KB-aligned so the tag-remainder prefetch starts
// exactly at this boundary without re-fetching a byte of the head.
export const HEAD_TAG_FETCH_BYTES = 1_572_864; // 1.5MB
// Fix E: files at/above this size get a HEAD-CLAMPED parse (see
// getTrackMetadataImpl). Evidence: every range-fetch timeout observed in
// production was on 152-297MB files; nothing below 101MB ever timed out.
export const LARGE_FILE_THRESHOLD = 100 * 1024 * 1024;
// Window (bytes) after the first MPEG frame sync where an embedded duration
// tag (Xing/Info) must sit. Xing lives at frame+4+sideInfo (~25-40 bytes);
// 256 covers side info + Xing + LAME extension with margin.
export const DURATION_TAG_SCAN_BYTES = 256;

export const MAX_LRU_CACHE = 100;

// v3: full picture persistence no longer format-gated (PNG/WebP + up to 4MiB);
// v2 rows re-parse once on the next mount.
export const CACHE_VERSION = 3;
export const INFLIGHT_TIMEOUT = 30_000;

// How long a persisted metadata row is trusted as-is before the pipeline
// revalidates it in the background (stale-while-revalidate, B8/C16).
// Without a TTL a file whose Drive content was replaced under the SAME fileId
// (re-tag / re-upload) never refetches: the old cache is served forever
// because the fileId — the only cache identity — did not change.
export const METADATA_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

// After one network/timeout failure for a fileId, re-mounts of that card
// (scroll/filter) are served a placeholder without touching the network for
// this long. Drive's first-byte delay is 30±5s, so the cooldown outlasts a
// single retry window and stops the re-hang loop while Drive is slow.
export const METADATA_NETWORK_COOLDOWN_MS = 60_000;

// A 401 from /drive-stream/ means the SERVICE WORKER's access token went stale
// (Drive is healthy, the SW already waits up to 10s for a refresh and retries
// once — public/sw.js). It is a transient auth blip, not a deterministic
// failure: the file gets a short cooldown instead of a session-long pinned
// placeholder. 15s covers the SW's own 10s wait plus the UPDATE_TOKEN push, so
// a genuinely broken token stops re-hanging every re-mount without punishing a
// file that recovers on the next refresh.
export const METADATA_AUTH_COOLDOWN_MS = 15_000;

export const MAX_MEM_CACHE = 1000; // 1000 entries cap; entries may carry pictureData (thumb) so real usage can reach tens of MB - bounded by count, not bytes.

// Full-picture (≤2000px) memory LRU + IDB persistence gate. Thumbnails persist
// in IDB via cacheTrackMetadata; full pictures live in the LRU and are
// evicted oldest-first until BOTH caps hold. Small fulls (any format, ≤4MiB)
// additionally persist to IDB (cacheTrackMetadata) so a restart can re-seed the
// LRU.
export const FULL_PICTURE_MEM_ENTRIES_MAX = 64;
export const FULL_PICTURE_MEM_BYTES_MAX = 16 * 1024 * 1024;
// Byte cap for persisting the full variant to IDB (4MiB): a 2000px JPEG q0.8 is
// typically 0.3–1.5MiB and a ≤2000px PNG original 2–5MiB, so the old 1MiB cap
// dropped too many full covers after restart. Larger fulls stay memory-only and
// are refetched on demand by full-display surfaces.
export const FULL_PERSIST_MAX_BYTES = 4 * 1024 * 1024;
