import {
  BudgetExceededError,
  RANGE_PRIORITY_BACKGROUND,
  RANGE_PRIORITY_PLAYBACK,
  RANGE_PRIORITY_VIEWPORT,
  RangeFetchNetworkError,
  RangeNotSupportedError,
  type RangeFetchPriority,
} from "../../driveRangeTokenizer";
import {
  METADATA_AUTH_COOLDOWN_MS,
  METADATA_NETWORK_COOLDOWN_MS,
} from "../constants";
import type { MetadataFetchPriority, MetadataOutcome } from "../types";

/**
 * Maps a thrown pipeline error to the explicit lifecycle outcome.
 * - A breaker rejection is GLOBAL: provisional, and NEVER a per-file cooldown.
 * - A cancellation is not a failure: provisional, retry immediately.
 * - Transient network/throttle failures are provisional + cooldown-gated.
 * - A 401 is an AUTH blip (the service worker's token went stale), not a
 *   deterministic failure: provisional + short auth cooldown.
 * - Everything else deterministic (unsupported/http_error/parse_error — a
 *   parse failure or budget exhaustion) is final/pinned.
 * Exception to "final" for `unsupported`: a Range request answered with 200
 * (server/proxy dropped the Range header) still LABELS the outcome
 * "unsupported", but it is the SERVER's behavior, not this file's — the catch in
 * getTrackMetadataImpl gives it a cooldown instead of a pin.
 */
export function outcomeForError(err: unknown): MetadataOutcome {
  // A budget-exceeded read is a DETERMINISTIC parse failure for THIS file (the
  // tag/box region cannot be read within the per-file range budget), so it is
  // labelled explicitly instead of falling into "unsupported" — same pin
  // policy either way, but the label no longer claims the format is unparseable.
  if (err instanceof BudgetExceededError) {
    return "parse_error";
  }
  if (err instanceof RangeFetchNetworkError) {
    switch (err.kind) {
      case "circuit_open":
        return "circuit_open";
      case "aborted":
        return "cancelled";
      case "timeout":
      case "network":
      case "rate_limited":
        return "transient_failure";
      default:
        return "transient_failure";
    }
  }
  // 401: the SW's access token was stale while Drive itself is healthy (the SW
  // already waited up to 10s for a refresh and retried once). Classifying it as
  // "unsupported" used to PIN a v:9 placeholder for the whole session, so one
  // token blip stripped a track's title/cover until a cache clear/restart.
  if (isAuthError(err)) {
    return "transient_failure";
  }
  return "unsupported";
}

/**
 * True only for the 401 auth-blip case: the proxy refused the request because
 * the service worker's token was stale, not because this file is unfetchable
 * (403/404/416 stay deterministic).
 */
export function isAuthError(err: unknown): boolean {
  return err instanceof RangeNotSupportedError && err.status === 401;
}

/**
 * True when the server/proxy answered a Range request with 200, i.e. it DROPPED
 * the Range header and started sending the whole file. That is a statement about
 * the SERVER, not about this file: for a small file the bytes are still there
 * (see wholeFileBytes), and even above the buffer cap the result must not be
 * pinned forever — the server/proxy config can change under a stable fileId.
 */
export function isRangeIgnored(err: unknown): boolean {
  return err instanceof RangeNotSupportedError && err.status === 200;
}

/**
 * Per-file cooldown window for a failure, or null when the error must be PINNED
 * instead (deterministic) or punished globally only (circuit_open).
 * - 401 → short METADATA_AUTH_COOLDOWN_MS (covers the SW's own 10s refresh
 *   wait + UPDATE_TOKEN push; never a session-long pin).
 * - timeout / network / rate_limited → METADATA_NETWORK_COOLDOWN_MS (unchanged).
 * - everything else (circuit_open, aborted, deterministic 4xx, parse) → null.
 */
export function cooldownMsFor(err: unknown): number | null {
  if (isAuthError(err)) return METADATA_AUTH_COOLDOWN_MS;
  if (
    err instanceof RangeFetchNetworkError &&
    (err.kind === "timeout" ||
      err.kind === "network" ||
      err.kind === "rate_limited")
  ) {
    return METADATA_NETWORK_COOLDOWN_MS;
  }
  return null;
}

/**
 * Maps the caller-facing metadata priority (B5) onto the range-fetch queue
 * priority. Kept here — the only module that builds tokenizers — so neither
 * types.ts nor the range layer has to know about the other's vocabulary.
 */
export function toRangePriority(
  priority: MetadataFetchPriority,
): RangeFetchPriority {
  switch (priority) {
    case "playback":
      return RANGE_PRIORITY_PLAYBACK;
    case "background":
      return RANGE_PRIORITY_BACKGROUND;
    case "viewport":
      return RANGE_PRIORITY_VIEWPORT;
  }
}
