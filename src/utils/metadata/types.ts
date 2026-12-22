/**
 * Explicit lifecycle of a metadata result (Phase A6). Before this, a resolved
 * value could only be told apart by the numeric `v` marker, so a transient
 * failure was indistinguishable from a successful load for every consumer.
 *
 * - "success":   full parse (or a cache hit of one).
 * - "partial":   parsed text metadata, cover degraded (budget salvage). Still
 *                real, usable metadata — rendered exactly like "success".
 * - "no_metadata": the file IS a valid audio file but carries no usable tags
 *                (title falls back to the filename).
 * - "unsupported": deterministic — the format/media kind cannot be parsed or
 *                the server refuses Range. Pinned; never retried.
 * - "parse_error": deterministic parse/budget failure for this file (e.g. its
 *                tag region cannot be read within the per-file range budget).
 *                Pinned, not retried — distinct from "unsupported", which
 *                blames the format/media kind rather than the read budget.
 * - "transient_failure": timeout/network/rate-limited. Provisional: retried
 *                after the per-file cooldown, never pinned.
 * - "circuit_open": rejected by the app-wide throttle breaker. Provisional
 *                and GLOBAL — never punished with a per-file cooldown.
 * - "cancelled": deliberate caller cancellation. Not a failure; retryable by
 *                the next mount with no cooldown.
 * - "disabled": the user turned metadata fetching OFF in settings. Final and
 *                NON-provisional: no fetch, no cache pin and no auto-retry is
 *                performed (the toggle gates the network, not the cache), so a
 *                mounted card must neither spin nor look broken. Distinct from
 *                "unsupported" — the file may well be parseable, the user just
 *                asked the app not to read it.
 */
export type MetadataOutcome =
  | "success"
  | "partial"
  | "no_metadata"
  | "unsupported"
  | "parse_error"
  | "transient_failure"
  | "circuit_open"
  | "cancelled"
  | "disabled";

/**
 * Queue priority of one metadata read (Phase B5). The range layer dispatches
 * at most CONCURRENCY (3) fetches app-wide, so the ORDER matters when a whole
 * grid mounts at once:
 * - "playback": the track the player is on (PlayerBar/TrackInfo, NowPlaying,
 *   the player's own duration prefetch) — dispatched first.
 * - "viewport": a visible card/rail (the default) — dispatched after playback.
 * - "background": stale-while-revalidate, i.e. work nobody is waiting on.
 * Priority only reorders dispatch; it never changes cache/cooldown/outcome
 * rules, and no waiter can be starved (every op has a 60s deadline).
 */
export type MetadataFetchPriority = "playback" | "viewport" | "background";

/** File identity used to validate a cached metadata row across re-uploads. */
export interface MetadataFileIdentity {
  size?: number | undefined;
  md5Checksum?: string | undefined;
  modifiedTime?: string | undefined;
}

export interface CachedMetadata {
  title: string;
  artist: string;
  album?: string;
  duration: number;
  durationEstimated: boolean;
  pictureData: Uint8Array | null;
  pictureDataFull: Uint8Array | null;
  /** Discriminated outcome (absent on legacy rows — treat as v-derived). */
  outcome?: MetadataOutcome;
  /**
   * True when the entry is a RETRYABLE placeholder (transient failure,
   * circuit rejection or cancellation): keep rendering it (filename, "–"), but
   * consumers must not treat it as a completed load — a later attempt can
   * still produce real metadata. Deterministic placeholders
   * (unsupported/no_metadata) are rendered the same way but leave this false,
   * because retrying cannot change the answer.
   */
  provisional?: boolean;
  pictureFormat?: string;
  // Format of `pictureDataFull` when it differs from the thumb's
  // pictureFormat: each cover variant is compressed independently, so a
  // >THUMB_MAX_SIZE PNG/WebP source yields a re-encoded JPEG thumb with the
  // ORIGINAL PNG/WebP kept for the full variant. The persist gate and the
  // consumer blob MIME must judge the full bytes by their own format.
  pictureFullFormat?: string;
  bitrate?: number;
  size?: number;
  v: number;
  // Extended fields from external scanners; displayed by the UI in a later
  // task — the metadata pipeline just carries them through.
  genre?: string;
  year?: number;
  trackNumber?: number;
  albumArtist?: string;
  sampleRate?: number;
  bitDepth?: number;
  channels?: number;
  /** Normalized codec token (e.g. mp3, aac, flac, h264, hevc). */
  codec?: string;
  /** Video track pixel dimensions when the container parser exposes them. */
  videoWidth?: number;
  videoHeight?: number;
  /** Present only when the container reliably exposes subtitle tracks. */
  hasSubtitle?: boolean;
  /** File identity the row was parsed against (size/md5/modified fallback). */
  md5Checksum?: string;
  modifiedTime?: string;
  /** Header-extraction schema version; old rows lack it and get re-enriched. */
  enrichmentVersion?: number;
  // Non-faststart m4a (moov after mdat): the file cannot be streamed
  // progressively. Set by fetchPipeline when the box walk detects the
  // layout; usePlayer gates the first user play attempt (the immediately
  // repeated click on the same track forces playback).
  streamUnplayable?: boolean;
}

export interface CacheEntry {
  version: number;
  data: CachedMetadata;
  ts: number;
}
