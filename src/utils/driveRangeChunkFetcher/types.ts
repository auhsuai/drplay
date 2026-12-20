export const CONCURRENCY = 3; // max app-wide concurrent range fetches
// Per-request timeout. Google Drive media endpoints show a known 30±5s
// first-byte delay under load (rclone forum threads 22681/8320) — the old
// 30s timeout aborted requests exactly AT that boundary, failing when Drive
// was about to deliver. 45s clears the delay range with margin: a slow
// success beats a fast timeout + placeholder (metadata fetch storm fix).
// Scope: ONE attempt, request + body (see the header comment).
export const REQUEST_TIMEOUT_MS = 45_000;
// Total budget for ONE logical range operation — queue wait + request + body,
// retries and backoff sleeps included. REQUEST_TIMEOUT_MS stays the bound of a
// single attempt; this is the bound of the whole op, so a queued op can never
// wait for a slot longer than this (the metadata layer reports it as a
// transient timeout instead of parking a card for minutes).
export const OP_DEADLINE_MS = 60_000;
export const MAX_RETRIES = 2; // extra attempts for 5xx/429 (total 3 tries)
export const TIMEOUT_RETRIES = 1; // extra attempt for timeouts (total 2 tries)
export const TOKENIZER_MODULE = "driveRangeTokenizer";
/** Op deadline hit AFTER dispatch (request/body/backoff). */
export const OP_DEADLINE_MESSAGE = "metadata range op deadline exceeded";
/** Op deadline hit while the op never got a semaphore slot (A4 queue wait). */
export const OP_DEADLINE_QUEUE_MESSAGE =
  "metadata range op deadline exceeded while waiting for a slot";
/** Marks metadata ranges for the service worker (bypasses drplay-bytes). */
export const METADATA_PURPOSE_HEADER = "X-DrPlay-Purpose";
export const METADATA_PURPOSE_VALUE = "metadata";

// ---- Phase B5: queue priority. Higher wins; equal priorities stay FIFO.
// A background op (stale-while-revalidate) must never overtake a playback read;
// a viewport (grid/rail) read must never overtake the track being played.
export const RANGE_PRIORITY_BACKGROUND = 0;
export const RANGE_PRIORITY_VIEWPORT = 1;
export const RANGE_PRIORITY_PLAYBACK = 2;
export type RangeFetchPriority = 0 | 1 | 2;

// ---- Phase C diagnostics: aggregate counters only (no per-request logging).
// Holds no ids, no tokens and no metadata content, so it is safe to surface
// in an error report. Includes timing TOTALS (queue wait / TTFB / transfer) so
// a report can show WHERE the time went without a log line per request.
export interface DriveRangeStats {
  /** Logical range operations started (one outcome each). */
  operations: number;
  /** Upstream HTTP requests actually issued (attempts, retries included). */
  requests: number;
  /** Retries performed (requests - operations). */
  retries: number;
  /** Bytes successfully delivered. */
  bytes: number;
  timeouts: number;
  networkErrors: number;
  rateLimited: number;
  httpErrors: number;
  aborted: number;
  /** Operations rejected by the breaker without touching the network. */
  breakerRejected: number;
  /** Cumulative ms spent waiting for a semaphore slot. */
  queueWaitMs: number;
  /** Cumulative ms from request dispatch to response headers. */
  ttfbMs: number;
  /** Cumulative ms from response headers to the body being fully read. */
  transferMs: number;
}
