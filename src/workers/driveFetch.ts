import {
  classifyWorkerError,
  logWorkerError,
  WorkerAbortError,
} from "./workerError";
import { authHeaders } from "../utils/authHeaders";
import {
  DRIVE_RATE_LIMIT_REASONS,
  isTransientDriveStatus,
} from "../utils/driveTypes";
import {
  backoffDelay,
  mergeWithTimeoutSignal,
  sleep,
} from "../utils/retryDelay";

const SYNC_FETCH_TIMEOUT_MS = 30000;
// Transient HTTP errors (429 rate-limit, 5xx server errors, and 403 whose
// JSON error body reports a Drive rate-limit reason) are retried with bounded
// exponential backoff (base * 2^attempt + jitter), honoring the Retry-After
// header (capped at MAX_RETRY_DELAY_MS) — max 3 attempts, never retried
// forever (AGENTS.md Luật 4). The backoff math itself comes from the shared
// ./retryDelay module (backoffDelay), configured with the historical worker
// constants below.
const MAX_TRANSIENT_RETRIES = 2;
// Upper bound for a Retry-After-derived delay so a misbehaving server cannot
// stall a sync indefinitely.
const MAX_RETRY_DELAY_MS = 8000;
// Random extra delay (0..500ms) added to every retry so concurrent syncs do
// not retry in lockstep (thundering herd).
const RETRY_JITTER_MAX_MS = 500;

// Re-exported under the historical worker names so proSync.worker (and its
// tests) keep the exact same surface; the implementations live in the shared
// modules (sleep in ./retryDelay, isTransientDriveStatus in ../utils/driveTypes).
export { sleep as delay };
export { isTransientDriveStatus as isTransientStatus };

// True when a Drive error body reports a rate-limit reason (usage limits).
// Any parse failure means we cannot confirm a rate limit, so callers treat
// the response as non-transient (fail as before) instead of guessing.
function isDriveRateLimitBody(bodyText: string): boolean {
  try {
    // Drive's error body is untrusted JSON, so the array members are typed
    // with null/undefined explicitly — the defensive checks below are real.
    const parsed = JSON.parse(bodyText) as {
      error?: {
        errors?: Array<{ reason?: unknown } | null | undefined>;
      };
    };
    const errors = parsed.error?.errors;
    return (
      Array.isArray(errors) &&
      errors.some((e) => {
        if (e === undefined || e === null) return false;
        const reason = e.reason;
        return (
          typeof reason === "string" && DRIVE_RATE_LIMIT_REASONS.has(reason)
        );
      })
    );
  } catch {
    return false;
  }
}

// Decides whether a 403 is a retryable Drive rate limit. The body is read once
// via a clone so the response passed back to the call site keeps its body
// intact. Body/parse failures fall back to "not a rate limit": a 403 we cannot
// identify is returned as-is, matching the pre-upgrade behavior.
async function isDriveRateLimitResponse(
  ctx: string,
  res: Response,
): Promise<boolean> {
  try {
    const bodyText = await res.clone().text();
    return isDriveRateLimitBody(bodyText);
  } catch (err) {
    logWorkerError(
      "proSync/" + ctx,
      { status: res.status, kind: "rate-limit-body" },
      err,
      "warn",
    );
    return false;
  }
}

// True when the caller's pass signal is already aborted. A helper (not an
// inline `signal?.aborted === true`) on purpose: `aborted` is a live getter, and
// an inline check would let the type checker narrow it to `false` for the rest
// of the function after the first guard.
function isSignalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

// fetch() wrapper that applies the shared timeout and classifies transport
// failures (network / timeout / abort). HTTP status is still the caller's job.
// An optional caller `signal` (the sync pass's abort signal) is merged with the
// per-call timeout, so logout can cancel an in-flight request while a stalled
// network still fails after SYNC_FETCH_TIMEOUT_MS. Transient statuses (429 /
// 5xx, plus 403 whose body reports a Drive rate limit) are retried with bounded
// exponential backoff + jitter, honoring the Retry-After header (capped at
// MAX_RETRY_DELAY_MS), max 3 attempts; 401 is returned untouched so the call
// site's token-refresh flow (refreshTokenAndRetry) keeps working, and
// aborted/timeout fetches are never retried.
export async function fetchDrive(
  ctx: string,
  token: string,
  url: URL,
  signal?: AbortSignal,
): Promise<Response> {
  let attempt = 0;
  for (;;) {
    // An aborted pass must reject at once, before the request is even built.
    if (isSignalAborted(signal)) {
      throw new WorkerAbortError(`aborted before ${ctx}`);
    }

    let res: Response;
    try {
      res = await fetch(url.toString(), {
        headers: authHeaders(token),
        signal: mergeWithTimeoutSignal(signal, SYNC_FETCH_TIMEOUT_MS),
      });
    } catch (err) {
      const kind = classifyWorkerError(err);
      // The caller's signal state is authoritative: an aborted pass can surface
      // as a runtime-specific error object (or as the merged timeout winning a
      // race), so check the flag before trusting the error's shape.
      if (kind === "abort" || isSignalAborted(signal)) {
        logWorkerError("proSync/" + ctx, { kind: "abort" }, err, "warn");
        throw new WorkerAbortError(`aborted during ${ctx}`);
      }
      if (kind === "timeout") {
        logWorkerError(
          "proSync/" + ctx,
          { kind, timeoutMs: SYNC_FETCH_TIMEOUT_MS },
          err,
          "error",
        );
      } else {
        logWorkerError("proSync/" + ctx, { kind }, err, "error");
      }
      throw err;
    }

    if (res.ok || attempt >= MAX_TRANSIENT_RETRIES) {
      return res;
    }

    // 429/5xx are transient by status alone; a 403 is transient only when its
    // JSON body identifies a Drive rate limit (rateLimitExceeded /
    // userRateLimitExceeded). Other 403s (permissions…) are not retried.
    const transient =
      isTransientDriveStatus(res.status) ||
      (res.status === 403 && (await isDriveRateLimitResponse(ctx, res)));
    if (!transient) {
      return res;
    }

    const retryAfterHeader = res.headers.get("Retry-After");
    const delayMs = backoffDelay(attempt, retryAfterHeader, {
      maxMs: MAX_RETRY_DELAY_MS,
      jitterMaxMs: RETRY_JITTER_MAX_MS,
    });
    logWorkerError(
      "proSync/" + ctx,
      {
        kind:
          res.status === 429 || res.status === 403 ? "rate-limit" : "server",
        status: res.status,
        attempt: attempt + 1,
        delayMs,
        ...(retryAfterHeader !== null && retryAfterHeader.trim() !== ""
          ? { retryAfter: retryAfterHeader }
          : {}),
      },
      new Error(
        `transient HTTP ${String(res.status)}, retrying in ${String(delayMs)}ms`,
      ),
      "warn",
    );
    // The backoff wait is cancellable too: a 8s Retry-After delay must not
    // keep a logout waiting, and an abort during the wait is the same abort.
    try {
      await sleep(delayMs, signal);
    } catch (err) {
      logWorkerError(
        "proSync/" + ctx,
        { kind: "abort", stage: "backoff" },
        err,
        "warn",
      );
      throw new WorkerAbortError(`aborted during ${ctx} backoff`);
    }
    attempt += 1;
  }
}

// Parse a Drive JSON response, surfacing malformed bodies as a logged failure
// instead of an unhandled rejection that aborts the whole sync.
export async function parseDriveJson<T = Record<string, unknown>>(
  ctx: string,
  res: Response,
): Promise<T> {
  try {
    const data: unknown = await res.json();
    return data as T;
  } catch (err) {
    logWorkerError(
      "proSync/" + ctx,
      { status: res.status, kind: "parse" },
      err,
      "error",
    );
    throw err;
  }
}
