/**
 * End-file error classification: the local stream proxy's status is the
 * primary source; mpv's raw error string is a weak fallback only.
 */

export type EndFileErrorKind = "format" | "network";

/**
 * Retryable proxy statuses besides 5xx (R04): 408 request timeout,
 * 429 rate limit, 499 = proxy-synthesized idle-abort of a stalled body.
 */
const PROXY_RETRYABLE_STATUSES: readonly number[] = [408, 429, 499];

/**
 * Classify an end-file error (R05 — proxy status is the PRIMARY source).
 * Why: mpv's `file_error` is only mpv_error_string() output — short strings
 * like "loading failed" / "unrecognized file format" / "something happened"
 * that carry no HTTP detail (R04 audit proved the old regex premise wrong).
 * The local stream proxy reports the real status via `stream-proxy-error`.
 *
 * Priority:
 * - `proxyStatus` present (the current stream's proxy error event):
 *   - 5xx, 408/429/499 or 403 → "network" (retryable, never marks broken);
 *     Why (F3): Drive reports quota/rate-limit as 403, so it must retry
 *     instead of being marked broken and auto-advanced;
 *   - any other 4xx → "format" (not found/gone: storm-guard semantics);
 *   - values outside 4xx/5xx are not proxy error statuses → fall through.
 * - no usable proxy status → weak fallback on mpv's raw string:
 *   - null/empty → "format" (100% parity with the pre-existing behavior);
 *   - HTTP 403 → "network" (same Drive quota reason as above);
 *   - HTTP 4xx / forbidden / not found → "format";
 *   - transport keywords (connection/reset/timeout/network/...) → "network";
 *   - anything else → "format" (safe default).
 */
export function classifyEndFileError(
  raw: string | null | undefined,
  proxyStatus?: number | null,
): EndFileErrorKind {
  if (typeof proxyStatus === "number") {
    if (proxyStatus >= 500 && proxyStatus < 600) return "network";
    if (proxyStatus === 403) return "network";
    if (PROXY_RETRYABLE_STATUSES.includes(proxyStatus)) return "network";
    if (proxyStatus >= 400 && proxyStatus < 500) return "format";
  }
  if (raw === null || raw === undefined || raw.trim() === "") return "format";
  if (/\bhttp error 403\b/i.test(raw)) return "network";
  if (/(http error 4\d\d|forbidden|not found)/i.test(raw)) return "format";
  if (
    /(connection|refus|reset|timed? ?out|timeout|network|unreachable|no route|broken pipe|i\/o error)/i.test(
      raw,
    )
  ) {
    return "network";
  }
  return "format";
}
