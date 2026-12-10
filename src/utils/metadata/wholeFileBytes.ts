// Whole-file fallback for a server/proxy that IGNORES the Range header.
//
// A 200 answer to a `Range: bytes=…` request means the range was dropped: the
// body IS the whole file. RangeChunkFetcher reports that as
// RangeNotSupportedError(200) and the pipeline used to classify it as
// "unsupported" and PIN a v:9 placeholder for the session. For a SMALL file
// there is nothing to be unsupported about — the bytes are right there, so this
// module pulls them with ONE non-Range GET and the pipeline parses them from
// memory (music-metadata parseBuffer) instead of through a tokenizer.
//
// Boundaries (deliberate):
// - NO Range header is sent: this is a plain GET, not a range operation.
// - NO circuit-breaker evidence is charged. The breaker exists to gate RANGE
//   traffic against Drive throttling; this op is a plain document GET and the
//   throttle statuses it can see (429 / rate-limit 403 / 5xx) are already
//   classified as transient below, which is what the pipeline cooldown needs.
// - The byte cap (FULL_GET_MAX_BYTES) is the SAME cap the range layer budgets
//   (BUDGET_CAP): a file bigger than the metadata budget is not worth buffering
//   whole in RAM, so the caller keeps its "unsupported" outcome instead.
import {
  extractGoogleApiReason,
  isRateLimitReason,
  RangeFetchNetworkError,
  RangeNotSupportedError,
} from "../driveRangeErrors";
import {
  METADATA_PURPOSE_HEADER,
  METADATA_PURPOSE_VALUE,
  REQUEST_TIMEOUT_MS,
} from "../driveRangeChunkFetcher";
import { BUDGET_CAP } from "../driveRangeTokenizer";
import { captureError } from "../errorLog";
import { mergeWithTimeoutSignal } from "../retryDelay";
import { DRIVE_STREAM_PREFIX } from "../streamPrefetcher";
import { META_MODULE } from "./constants";

// Ceiling for the whole-file fallback, pinned to the metadata range budget so
// the fallback can never spend more memory than a normal parse is allowed to
// spend on the wire. A file above it keeps the "unsupported" outcome (see
// fetchPipeline) — buffering it in RAM would trade one server quirk for an
// out-of-memory risk on a low-end device.
export const FULL_GET_MAX_BYTES = BUDGET_CAP;

/**
 * Reads a Drive 403 body's `error.errors[].reason` via a clone so nothing the
 * caller owns is consumed. Unreadable/unparseable body → null: an unknown
 * reason is NEVER guessed into a throttle classification (same rule as the
 * range fetcher).
 */
async function readRateLimitReason(response: Response): Promise<string | null> {
  try {
    const cloned = response.clone();
    const body: unknown = await cloned.json();
    return extractGoogleApiReason(body);
  } catch {
    return null;
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isTimeoutLike(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err.name === "TimeoutError" || err.name === "AbortError")
  );
}

function logWholeGetFailure(
  fileId: string,
  classifiedAs: string,
  err: unknown,
) {
  // One line, no token/PII: the fileId is the only identifier a report needs.
  return captureError({
    level: "warn",
    source: META_MODULE,
    message: `metadata-whole-get-failed (fileId=${fileId}, classifiedAs=${classifiedAs}): ${errorMessage(err)}`,
    ...(err instanceof Error ? { kind: err.name } : {}),
  });
}

/** Logs ONE classified transient failure, then throws the SAME error. */
async function rejectTransient(
  fileId: string,
  err: RangeFetchNetworkError,
): Promise<never> {
  await logWholeGetFailure(fileId, err.kind, err);
  throw err;
}

/**
 * ONE plain (non-Range) GET of `fileId` through the service-worker proxy,
 * buffered into memory. Throws the SAME typed taxonomy the range layer uses so
 * the pipeline's outcome/cooldown rules apply unchanged:
 * - 401 → RangeNotSupportedError(401) ⇒ pipeline's auth cooldown + retry
 *   (the SW's token was stale, the file itself is fine).
 * - 429 / rate-limit 403 → RangeFetchNetworkError(rate_limited).
 * - 5xx → RangeFetchNetworkError(network) ⇒ transient, never pinned.
 * - any other non-2xx → RangeNotSupportedError(status) ⇒ deterministic.
 * - fetch/body/timeout failure → RangeFetchNetworkError(timeout | network), and
 *   a CALLER abort → RangeFetchNetworkError(aborted) (not a failure at all).
 * - a body larger than FULL_GET_MAX_BYTES → RangeFetchNetworkError(network):
 *   the declared size was wrong, which is a transient condition, NOT a reason
 *   to pin this file as unparseable.
 */
export async function fetchWholeFileBytes(
  fileId: string,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  let response: Response;
  let buffer: ArrayBuffer;
  try {
    response = await fetch(`${DRIVE_STREAM_PREFIX}${fileId}`, {
      // No Range header: asking for the whole document is the whole point.
      headers: { [METADATA_PURPOSE_HEADER]: METADATA_PURPOSE_VALUE },
      cache: "no-store",
      signal: mergeWithTimeoutSignal(signal, REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
      const status = response.status;
      if (status === 401) {
        // Let the pipeline run its auth cooldown + SW token settle: this is an
        // auth blip, not "this file cannot be read".
        throw new RangeNotSupportedError(status);
      }
      const reason =
        status === 403 ? await readRateLimitReason(response) : null;
      if (status === 429 || isRateLimitReason(reason)) {
        await rejectTransient(
          fileId,
          new RangeFetchNetworkError(
            "rate_limited",
            `Drive whole-file GET throttled (status ${String(status)}${reason ? `, reason ${reason}` : ""})`,
            status,
          ),
        );
      }
      if (status >= 500) {
        await rejectTransient(
          fileId,
          new RangeFetchNetworkError(
            "network",
            `Drive whole-file GET failed (status ${String(status)})`,
            status,
          ),
        );
      }
      throw new RangeNotSupportedError(status);
    }
    buffer = await response.arrayBuffer();
  } catch (err: unknown) {
    // A typed classification thrown above must reach the pipeline untouched.
    if (
      err instanceof RangeNotSupportedError ||
      err instanceof RangeFetchNetworkError
    ) {
      throw err;
    }
    if (signal?.aborted === true) {
      // Deliberate cancellation (unmount/navigation): never a failure, never
      // logged — the pipeline maps "aborted" to the quiet cancelled outcome.
      throw new RangeFetchNetworkError(
        "aborted",
        "Whole-file GET aborted by caller",
      );
    }
    const kind = isTimeoutLike(err) ? "timeout" : "network";
    await logWholeGetFailure(fileId, kind, err);
    throw new RangeFetchNetworkError(kind, errorMessage(err));
  }

  const bytes = new Uint8Array(buffer);
  if (bytes.byteLength > FULL_GET_MAX_BYTES) {
    // The declared size lied (or the proxy inflated the body): treat it as a
    // transient condition so a later attempt with a correct size can succeed.
    await rejectTransient(
      fileId,
      new RangeFetchNetworkError(
        "network",
        `whole-file GET body exceeded ${String(FULL_GET_MAX_BYTES)} bytes (got ${String(bytes.byteLength)})`,
      ),
    );
  }
  return bytes;
}
