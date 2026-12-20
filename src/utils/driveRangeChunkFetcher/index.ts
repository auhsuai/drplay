// HTTP fetch machinery for the DriveRangeTokenizer (refactor: extracted
// verbatim from driveRangeTokenizer.ts — the app-wide CONCURRENCY semaphore,
// the per-tokenizer in-flight chunk dedup, and the retry/circuit-breaker
// state machine over the SW /drive-stream/ proxy). The log source stays
// "driveRangeTokenizer" so existing error-log entries and test assertions
// keep matching; driveRangeTokenizer re-exports the public constants so
// consumer imports keep resolving the exact same names as before.
//
// Phase A contract (pinned by driveRangeChunkFetcher.test.ts):
// - ONE logical range operation ? exactly ONE breaker outcome. The retry loop
//   below is internal: attempts are not charged, only the final outcome is.
// - Errors are classified through the discriminated taxonomy in
//   driveRangeErrors (timeout / network / rate_limited / http_error /
//   circuit_open / aborted). A circuit rejection is never reported as a
//   timeout, and a caller cancellation is never a failure at all.
// - Only 429 / confirmed Drive rate-limit 403 feed the breaker as "throttle".
//   Timeouts and network errors are "transient" — they never open it.
// - Half-open: the admission gate grants exactly one probe (see
//   driveRangeCircuitBreaker); this class asks once per logical operation.
//
// Timeout scope (explicit):
// - REQUEST_TIMEOUT_MS bounds ONE dispatched attempt (request + body read).
// - OP_DEADLINE_MS bounds ONE logical range operation from the moment it asks
//   for a semaphore slot: queue wait + every attempt + every backoff sleep.
//   Without it a 25-40 fetch mount queue could park an op for minutes before
//   its 45s attempt timeout even started.
//
// Priority (Phase B5): ops carry a queue priority (playback > viewport >
// background) that reorders DISPATCH only. Priority cannot starve a waiter
// forever because every op aborts at OP_DEADLINE_MS.
//
// Metadata purpose marker: every request carries `X-DrPlay-Purpose: metadata`
// so the service worker can bypass its audio byte cache (`drplay-bytes`).
import { createSemaphore } from "../asyncLimit";
import {
  extractGoogleApiReason,
  isRateLimitReason,
  RangeFetchNetworkError,
  RangeNotSupportedError,
} from "../driveRangeErrors";
import type { DriveFailureSignal } from "../driveRangeCircuitBreaker";
import {
  admitDriveCircuitOperation,
  recordDriveFailure,
  recordDriveSuccess,
  releaseDriveCircuitProbe,
} from "../driveRangeCircuitBreaker";
import { captureError } from "../errorLog";
import {
  backoffDelay,
  mergeAbortSignals,
  mergeWithTimeoutSignal,
  sleep,
} from "../retryDelay";
import { DRIVE_STREAM_PREFIX } from "../streamPrefetcher";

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
const TIMEOUT_RETRIES = 1; // extra attempt for timeouts (total 2 tries)
const TOKENIZER_MODULE = "driveRangeTokenizer";
/** Op deadline hit AFTER dispatch (request/body/backoff). */
const OP_DEADLINE_MESSAGE = "metadata range op deadline exceeded";
/** Op deadline hit while the op never got a semaphore slot (A4 queue wait). */
const OP_DEADLINE_QUEUE_MESSAGE =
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

// ---- App-wide fetch throttle: at most CONCURRENCY range fetches in flight.
const rangeFetchSemaphore = createSemaphore(CONCURRENCY);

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

export const driveRangeStats: DriveRangeStats = {
  operations: 0,
  requests: 0,
  retries: 0,
  bytes: 0,
  timeouts: 0,
  networkErrors: 0,
  rateLimited: 0,
  httpErrors: 0,
  aborted: 0,
  breakerRejected: 0,
  queueWaitMs: 0,
  ttfbMs: 0,
  transferMs: 0,
};

/** Test-only: zeroes the aggregate counters (module-level, like the breaker). */
export function resetDriveRangeStatsForTests(): void {
  for (const key of Object.keys(driveRangeStats) as Array<
    keyof DriveRangeStats
  >) {
    driveRangeStats[key] = 0;
  }
}

function nowMs(): number {
  return typeof performance !== "undefined" &&
    typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

/**
 * Structured, one-line failure detail composed from the aggregate counters
 * (Phase C): kind, status, range, retries, bytes and timings. Never includes
 * a token, auth header or metadata content.
 */
function failureDetail(parts: {
  kind: string;
  status?: number;
  attempt: number;
  queueWaitMs: number;
  ttfbMs: number;
  transferMs: number;
  aborted: boolean;
}): string {
  const total = parts.queueWaitMs + parts.ttfbMs + parts.transferMs;
  return [
    `kind=${parts.kind}`,
    parts.status !== undefined ? `status=${String(parts.status)}` : null,
    `attempts=${String(parts.attempt + 1)}`,
    `queueWaitMs=${String(Math.round(parts.queueWaitMs))}`,
    `ttfbMs=${String(Math.round(parts.ttfbMs))}`,
    `transferMs=${String(Math.round(parts.transferMs))}`,
    `totalMs=${String(Math.round(total))}`,
    `aborted=${String(parts.aborted)}`,
  ]
    .filter((p): p is string => p !== null)
    .join(", ");
}

function isTimeoutLike(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err.name === "TimeoutError" || err.name === "AbortError")
  );
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Reads a Drive 403 body's `error.errors[].reason` via a clone so the
 * response handed back to the caller keeps its body intact. Any clone/parse
 * failure returns null — an unreadable body is NEVER guessed into a throttle
 * classification (it stays a deterministic http_error, as before).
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

/**
 * Owns one tokenizer's fetch plumbing: in-flight chunk fetches keyed by
 * aligned chunkStart — a read racing an already-running fetch of the same
 * chunk joins it instead of issuing a second request (which would
 * double-charge the per-file fetch budget) — and charges the budget via
 * onBytesFetched exactly once per real fetch.
 */
export class RangeChunkFetcher {
  private readonly fileId: string;
  private readonly callerSignal: AbortSignal | undefined;
  private readonly onBytesFetched: (byteCount: number) => void;
  /**
   * Auth recovery hook (Slice A1): returns true only when a DIFFERENT access
   * token is now in play, i.e. when retrying the range request can plausibly
   * succeed. Undefined means "no page-side auth retry".
   */
  private readonly authRefresh: (() => Promise<boolean>) | undefined;
  /** Queue priority for every op of this tokenizer (B5; dispatch order only). */
  private readonly priority: RangeFetchPriority;
  private readonly inflightChunks = new Map<number, Promise<Uint8Array>>();

  constructor(
    fileId: string,
    callerSignal: AbortSignal | undefined,
    onBytesFetched: (byteCount: number) => void,
    authRefresh?: () => Promise<boolean>,
    priority: RangeFetchPriority = RANGE_PRIORITY_VIEWPORT,
  ) {
    this.fileId = fileId;
    this.callerSignal = callerSignal;
    this.onBytesFetched = onBytesFetched;
    this.authRefresh = authRefresh;
    this.priority = priority;
  }

  async fetch(chunkStart: number, chunkEnd: number): Promise<Uint8Array> {
    const inFlight = this.inflightChunks.get(chunkStart);
    if (inFlight) {
      // A joiner inherits the OWNER's deadline: the owner op aborts at
      // OP_DEADLINE_MS, so the joined promise cannot outlive it either.
      const data = await inFlight;
      // Join only when the in-flight fetch covers this request. A prefetchRange
      // whose first chunk ends mid-chunk resolves short here — it has settled
      // and left the map, so fetch the full extent ourselves (never serve
      // short data for a chunk read).
      if (data.length >= chunkEnd - chunkStart + 1) return data;
      return this.fetch(chunkStart, chunkEnd);
    }
    // A4: ONE logical op owns a TOTAL deadline that starts HERE — before the
    // queue wait. REQUEST_TIMEOUT_MS only bounds a dispatched attempt, so an op
    // parked behind a 25-40 fetch mount queue could otherwise wait minutes and
    // still get its full 45s afterwards.
    const enqueuedAt = nowMs();
    const deadlineAt = enqueuedAt + OP_DEADLINE_MS;
    const deadlineController = new AbortController();
    const deadlineTimer = setTimeout(() => {
      deadlineController.abort(
        new RangeFetchNetworkError("timeout", OP_DEADLINE_MESSAGE),
      );
    }, OP_DEADLINE_MS);
    // Queue wait is cancelled by EITHER the caller (cancellation — a doomed
    // op must never drain a slot) or the op deadline (timeout); the semaphore
    // rejects with the reason of whichever fired and fetch() normalizes it
    // below.
    const opSignal: AbortSignal =
      mergeAbortSignals([this.callerSignal, deadlineController.signal]) ??
      deadlineController.signal;
    // Whether the queued task ever got dispatched (a deadline that fires while
    // still QUEUED means no request was issued and no outcome was charged).
    const opState = { taskStarted: false };
    // Queue wait is measured OUTSIDE the per-attempt timeout: it is reported in
    // diagnostics only, never charged to TTFB.
    const promise = rangeFetchSemaphore.run(
      async () => {
        opState.taskStarted = true;
        const queueWaitMs = nowMs() - enqueuedAt;
        driveRangeStats.queueWaitMs += queueWaitMs;
        const data = await this.fetchChunkWithRetry(
          chunkStart,
          chunkEnd,
          queueWaitMs,
          deadlineAt,
          opSignal,
          deadlineController.signal,
        );
        // Charge the budget exactly once per real fetch — joiners never reach
        // this line, so concurrent readers of one chunk cannot double-charge.
        this.onBytesFetched(data.length);
        driveRangeStats.bytes += data.length;
        return data;
      },
      opSignal,
      this.priority,
    );
    this.inflightChunks.set(chunkStart, promise);
    try {
      return await promise;
    } catch (err: unknown) {
      // The semaphore rejects with the RAW reason of whichever signal aborted
      // while queued. Normalize both shapes into the typed taxonomy so nothing
      // raw reaches fetchPipeline's classifier.
      if (this.isCallerAborted()) {
        driveRangeStats.aborted += 1;
        throw new RangeFetchNetworkError(
          "aborted",
          "Range fetch aborted by caller",
        );
      }
      if (!opState.taskStarted && deadlineController.signal.aborted) {
        // Deadline fired while the op was still QUEUED: no request was ever
        // dispatched and no breaker outcome was charged yet. Report ONE
        // transient timeout for the op — never "aborted" (the caller never
        // cancelled) and never a raw error the pipeline would pin. Checked
        // BEFORE the typed-error rethrow below: the deadline's own abort reason
        // IS a RangeFetchNetworkError, and it must still be counted here.
        driveRangeStats.queueWaitMs += nowMs() - enqueuedAt;
        this.throwOpDeadline(chunkStart, chunkEnd, 0, "queue-wait");
      }
      throw err;
    } finally {
      clearTimeout(deadlineTimer);
      // Remove only our own entry: a fallback re-registration may have
      // replaced it while this fetch was settling.
      if (this.inflightChunks.get(chunkStart) === promise) {
        this.inflightChunks.delete(chunkStart);
      }
    }
  }

  private throwCircuitOpen(chunkStart: number, chunkEnd: number): never {
    driveRangeStats.breakerRejected += 1;
    void captureError({
      level: "warn",
      source: TOKENIZER_MODULE,
      message: `range-fetch-circuit-open (fileId=${this.fileId}, bytes=${String(chunkStart)}-${String(chunkEnd)})`,
    });
    // Own kind — NEVER reported as a timeout: the caller must be able to tell
    // "Drive throttled the account" from "this file is slow".
    throw new RangeFetchNetworkError(
      "circuit_open",
      "drive-throttle-circuit-open",
    );
  }

  /**
   * Final breaker bookkeeping for one logical operation.
   * `signal === null` means "no breaker evidence" (cancellation, or a
   * deterministic 4xx): nothing is charged, and a half-open probe is handed
   * back so the next operation can claim it.
   */
  private chargeOutcome(signal: DriveFailureSignal | null): void {
    if (signal === null) {
      releaseDriveCircuitProbe();
      return;
    }
    recordDriveFailure(signal);
  }

  /**
   * True when THIS operation was cancelled by its caller (unmount/navigation).
   * A method (not an inline property read) so a preceding same-function check
   * cannot narrow `callerSignal.aborted` for later checks in the op.
   */
  private isCallerAborted(): boolean {
    return this.callerSignal?.aborted === true;
  }

  /**
   * True when this logical op has spent its A4 budget (deadline fired, or the
   * clock says the remaining time is gone).
   */
  private isOpDeadlineSpent(
    deadlineAt: number,
    deadlineSignal: AbortSignal,
  ): boolean {
    return deadlineSignal.aborted || nowMs() >= deadlineAt;
  }

  /**
   * Single exit shape for an op that ran out of its TOTAL budget: ONE transient
   * breaker outcome, the timeout counter, one diagnostic line and the typed
   * `timeout` error. Deliberately NOT "aborted" — the caller never cancelled —
   * and never a deterministic error the pipeline would pin per file.
   */
  private throwOpDeadline(
    chunkStart: number,
    chunkEnd: number,
    attempt: number,
    stage: "queue-wait" | "dispatched",
  ): never {
    driveRangeStats.timeouts += 1;
    void captureError({
      level: "warn",
      source: TOKENIZER_MODULE,
      message: `range-fetch-op-deadline (fileId=${this.fileId}, bytes=${String(chunkStart)}-${String(chunkEnd)}, stage=${stage}, deadlineMs=${String(OP_DEADLINE_MS)}, attempt=${String(attempt + 1)})`,
    });
    this.chargeOutcome("transient");
    throw new RangeFetchNetworkError(
      "timeout",
      stage === "queue-wait" ? OP_DEADLINE_QUEUE_MESSAGE : OP_DEADLINE_MESSAGE,
    );
  }

  private async fetchChunkWithRetry(
    chunkStart: number,
    chunkEnd: number,
    queueWaitMs: number,
    deadlineAt: number,
    opSignal: AbortSignal,
    deadlineSignal: AbortSignal,
  ): Promise<Uint8Array> {
    driveRangeStats.operations += 1;
    // ONE admission check per logical operation (see the breaker contract).
    const admission = admitDriveCircuitOperation();
    if (admission === "rejected") {
      this.throwCircuitOpen(chunkStart, chunkEnd);
    }
    let requestsThisOp = 0;
    // One auth retry per LOGICAL operation (never per attempt): a second 401
    // after a confirmed fresh token is final.
    let authRetried = false;
    const bytesLabel = `${String(chunkStart)}-${String(chunkEnd)}`;
    for (let attempt = 0; ; attempt += 1) {
      // A4: never START an attempt the op has no budget left for (a retry after
      // a slow first attempt must not open a fresh 45s window past the
      // deadline).
      if (this.isOpDeadlineSpent(deadlineAt, deadlineSignal)) {
        this.throwOpDeadline(chunkStart, chunkEnd, attempt, "dispatched");
      }
      requestsThisOp += 1;
      driveRangeStats.requests += 1;
      if (requestsThisOp > 1) driveRangeStats.retries += 1;
      const dispatchedAt = nowMs();
      let response: Response;
      try {
        // Attempt scope = op signal (caller cancel + op deadline) + a timeout
        // CLAMPED to the remaining op budget, so one attempt can never outlive
        // the op deadline.
        const attemptTimeoutMs = Math.min(
          REQUEST_TIMEOUT_MS,
          deadlineAt - nowMs(),
        );
        response = await fetch(`${DRIVE_STREAM_PREFIX}${this.fileId}`, {
          headers: {
            Range: `bytes=${bytesLabel}`,
            [METADATA_PURPOSE_HEADER]: METADATA_PURPOSE_VALUE,
          },
          cache: "no-store",
          signal: mergeWithTimeoutSignal(opSignal, attemptTimeoutMs),
        });
      } catch (err: unknown) {
        const ttfbMs = nowMs() - dispatchedAt;
        driveRangeStats.ttfbMs += ttfbMs;
        // Caller-abort (unmount/navigation) is deliberate cancellation, not
        // a transient Drive failure: it must not feed the app-wide circuit
        // breaker and it is not a timeout either. Only the internal
        // timeout/deadline signals fire AbortError with the caller signal still
        // un-aborted — those are real timeouts (handled below).
        if (this.isCallerAborted()) {
          driveRangeStats.aborted += 1;
          this.chargeOutcome(null);
          throw new RangeFetchNetworkError(
            "aborted",
            "Range fetch aborted by caller",
          );
        }
        if (isTimeoutLike(err)) {
          // A4: when the aborted attempt was the OP DEADLINE (not the 45s
          // attempt timeout), the op exit is the deadline one — reported once,
          // without a retry and without a misleading 45s message.
          if (this.isOpDeadlineSpent(deadlineAt, deadlineSignal)) {
            this.throwOpDeadline(chunkStart, chunkEnd, attempt, "dispatched");
          }
          driveRangeStats.timeouts += 1;
          void captureError({
            level: "warn",
            source: TOKENIZER_MODULE,
            message: `range-fetch-timeout (fileId=${this.fileId}, bytes=${bytesLabel}, ${failureDetail({ kind: "timeout", attempt, queueWaitMs, ttfbMs, transferMs: 0, aborted: false })})`,
          });
          // Timeouts are usually first-byte latency spikes on large Drive
          // files, so a bounded retry can rescue them.
          if (attempt < TIMEOUT_RETRIES) {
            // The sleep is signal-cancellable: an abort mid-backoff rejects
            // at once and is then reported as a cancellation, not a timeout.
            try {
              await sleep(backoffDelay(attempt), opSignal);
            } catch {
              if (this.isCallerAborted()) {
                driveRangeStats.aborted += 1;
                this.chargeOutcome(null);
                throw new RangeFetchNetworkError(
                  "aborted",
                  "Range fetch aborted by caller",
                );
              }
              // The op deadline cut the backoff: same typed timeout exit (the
              // attempt's own timeout was already counted above).
              this.throwOpDeadline(chunkStart, chunkEnd, attempt, "dispatched");
            }
            continue;
          }
          // ONE outcome for the whole logical op (both attempts included).
          this.chargeOutcome("transient");
          throw new RangeFetchNetworkError(
            "timeout",
            `Range fetch timed out after ${String(REQUEST_TIMEOUT_MS)}ms`,
          );
        }
        driveRangeStats.networkErrors += 1;
        void captureError({
          level: "warn",
          source: TOKENIZER_MODULE,
          message: `range-fetch-network-failed (fileId=${this.fileId}, bytes=${bytesLabel}, ${failureDetail({ kind: "network", attempt, queueWaitMs, ttfbMs, transferMs: 0, aborted: false })}): ${errorMessage(err)}`,
        });
        this.chargeOutcome("transient");
        throw new RangeFetchNetworkError("network", errorMessage(err));
      }
      const ttfbMs = nowMs() - dispatchedAt;
      driveRangeStats.ttfbMs += ttfbMs;
      if (response.status === 206) {
        let body: ArrayBuffer;
        const bodyStartedAt = nowMs();
        try {
          body = await response.arrayBuffer();
        } catch (err: unknown) {
          const transferMs = nowMs() - bodyStartedAt;
          driveRangeStats.transferMs += transferMs;
          // Body-stream read failure after the headers arrived (connection
          // reset mid-body on a weak link) is a transient network failure.
          // A CALLER abort mid-body is deliberate cancellation: no breaker
          // evidence, same "aborted" exit shape as every other cancel path.
          if (this.isCallerAborted()) {
            driveRangeStats.aborted += 1;
            this.chargeOutcome(null);
            throw new RangeFetchNetworkError(
              "aborted",
              "Range fetch aborted by caller",
            );
          }
          // A body read cut by the OP DEADLINE is the deadline's timeout, not a
          // mid-body connection reset.
          if (this.isOpDeadlineSpent(deadlineAt, deadlineSignal)) {
            this.throwOpDeadline(chunkStart, chunkEnd, attempt, "dispatched");
          }
          driveRangeStats.networkErrors += 1;
          void captureError({
            level: "warn",
            source: TOKENIZER_MODULE,
            message: `range-fetch-body-failed (fileId=${this.fileId}, bytes=${bytesLabel}, ${failureDetail({ kind: "network", status: response.status, attempt, queueWaitMs, ttfbMs, transferMs, aborted: false })}): ${errorMessage(err)}`,
          });
          this.chargeOutcome("transient");
          throw new RangeFetchNetworkError("network", errorMessage(err));
        }
        driveRangeStats.transferMs += nowMs() - bodyStartedAt;
        // Success AFTER the body landed: one outcome per logical operation.
        recordDriveSuccess();
        return new Uint8Array(body);
      }
      // A 401 from /drive-stream/ is AMBIGUOUS, not a deterministic protocol
      // failure: the SW holds its own token copy, so a token that went stale
      // mid-session answers 401 while Drive is healthy (the SW itself already
      // waits up to 10s for a refresh and retries once — public/sw.js).
      // ONE page-side retry, and only when the callback confirms a DIFFERENT
      // token is now in play: retrying a token the SW just rejected would only
      // multiply the upstream GETs. Not charged to the breaker, not counted as
      // an http error and not logged as a failure — this logical operation is
      // still unresolved.
      if (
        response.status === 401 &&
        !authRetried &&
        this.authRefresh !== undefined
      ) {
        authRetried = true;
        let refreshed = false;
        try {
          refreshed = await this.authRefresh();
        } catch (err: unknown) {
          // Contract is "never throw", but a future token-layer change must
          // not turn a stale token into a pin-forever failure: degrade to "no
          // new token" and let the deterministic classification below run.
          // Never logs a token/PII — only the message.
          void captureError({
            level: "warn",
            source: TOKENIZER_MODULE,
            message: `range-fetch-auth-refresh-failed (fileId=${this.fileId}, bytes=${bytesLabel}): ${errorMessage(err)}`,
          });
        }
        if (refreshed) continue;
      }
      // Google handle-errors: a 403 whose body reports a Drive usage-limit
      // reason (userRateLimitExceeded / rateLimitExceeded / quotaExceeded) is
      // the same throttle condition as a 429. Any other 403 (permissions…) is
      // NOT throttling and keeps falling through to the deterministic
      // RangeNotSupportedError below: no retry, no breaker feed.
      const rateLimitReason =
        response.status === 403 ? await readRateLimitReason(response) : null;
      const throttled =
        response.status === 429 || isRateLimitReason(rateLimitReason);
      if (throttled || response.status >= 500) {
        if (throttled) driveRangeStats.rateLimited += 1;
        else driveRangeStats.networkErrors += 1;
        if (attempt < MAX_RETRIES) {
          // Mirror the timeout branch's caller-abort handling: the backoff
          // sleep is signal-cancellable (a Retry-After can park this loop for
          // up to 32s), so an abort mid-sleep exits immediately as a cancel.
          try {
            await sleep(
              backoffDelay(attempt, response.headers.get("Retry-After")),
              opSignal,
            );
          } catch {
            if (this.isCallerAborted()) {
              driveRangeStats.aborted += 1;
              this.chargeOutcome(null);
              throw new RangeFetchNetworkError(
                "aborted",
                "Range fetch aborted by caller",
              );
            }
            // Deadline cut the throttle backoff: a Retry-After can park this
            // loop for up to 32s, i.e. right past the op budget.
            this.throwOpDeadline(chunkStart, chunkEnd, attempt, "dispatched");
          }
          continue;
        }
        // Retry budget exhausted: ONE diagnostic line + ONE breaker outcome
        // for the logical op (never one log per internal attempt).
        if (throttled) {
          void captureError({
            level: "warn",
            source: TOKENIZER_MODULE,
            message: `range-fetch-throttled (fileId=${this.fileId}, bytes=${bytesLabel}, ${failureDetail({ kind: "rate_limited", status: response.status, attempt, queueWaitMs, ttfbMs, transferMs: 0, aborted: false })}${rateLimitReason ? `, reason=${rateLimitReason}` : ""})`,
          });
          this.chargeOutcome("throttle");
          throw new RangeFetchNetworkError(
            "rate_limited",
            `Drive range fetch throttled (status ${String(response.status)}${rateLimitReason ? `, reason ${rateLimitReason}` : ""}) after ${String(MAX_RETRIES)} retries`,
            response.status,
          );
        }
        this.chargeOutcome("transient");
        throw new RangeFetchNetworkError(
          "network",
          `Drive range fetch failed (status ${String(response.status)}) after ${String(MAX_RETRIES)} retries`,
          response.status,
        );
      }
      driveRangeStats.httpErrors += 1;
      // 200 = the server/proxy IGNORED the Range header and started streaming
      // the WHOLE file into this response. Nothing below reads this body (the
      // pipeline decides whether to re-fetch the file whole), so drop it now —
      // an unconsumed body keeps downloading in the background and would eat
      // the user's bandwidth twice. Only 200 carries a full-file body; a 4xx/416
      // body is small and left untouched. `cancel()` can reject on an
      // already-locked/errored stream, and that rejection is not actionable —
      // the classification below is what the caller needs.
      if (response.status === 200) {
        void response.body?.cancel().catch(() => undefined);
      }
      void captureError({
        level: "warn",
        source: TOKENIZER_MODULE,
        message: `range-fetch-http-error (fileId=${this.fileId}, bytes=${bytesLabel}, ${failureDetail({ kind: "http_error", status: response.status, attempt, queueWaitMs, ttfbMs, transferMs: 0, aborted: false })})`,
      });
      // A deterministic 4xx is NOT throttle evidence, but it IS the end of
      // this logical operation: release a half-open probe so the next op can
      // probe (otherwise the probe flag would stay set forever and the
      // circuit would reject traffic after a successful recovery).
      this.chargeOutcome(null);
      throw new RangeNotSupportedError(response.status);
    }
  }
}
