// Shared retry primitives, dependency-free (built-ins only) so ANY module can
// reuse them — including credential-isolated ones like driveRangeTokenizer
// that must NOT import the Drive API client layer. Home of the exponential
// backoff + jitter math previously local to driveHttp.

const BASE_DELAY_MS = 1000;
const MAX_DELAY_MS = 32000;

/**
 * Delay helper (exported for tests). Resolves after `ms` milliseconds via
 * setTimeout; the retry backoff this module exposes lives in backoffDelay.
 * An optional caller `signal` makes a long sleep (Retry-After up to 32s)
 * cancellable mid-wait: an already-aborted signal rejects at once, otherwise
 * the abort event clears the timer and rejects with `signal.reason`.
 * Omitting it keeps the historical resolve-after-ms behavior.
 */
export const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise<void>((resolve, reject) => {
    const rejectWithReason = (): void => {
      // AbortSignal.reason is intentionally `any` per DOM (MDN): the contract
      // is to reject with the caller's own reason verbatim, so the rule's
      // Error-only preference is waived here on purpose.
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
      reject(signal?.reason);
    };
    if (signal?.aborted === true) {
      rejectWithReason();
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      rejectWithReason();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });

// Merge a caller-supplied abort signal with a fresh timeout signal so a
// stalled network still fails after timeoutMs. A caller signal must NOT
// disable the timeout (same pattern as apiClient.fetchWithAuth); on runtimes
// lacking AbortSignal.any the timeout alone is used.
export function mergeWithTimeoutSignal(
  callerSignal: AbortSignal | null | undefined,
  timeoutMs: number,
): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return callerSignal && typeof AbortSignal.any === "function"
    ? AbortSignal.any([callerSignal, timeoutSignal])
    : timeoutSignal;
}

/**
 * Merges any number of OPTIONAL abort signals into one signal that aborts as
 * soon as the first of them does, carrying that input's `reason`. Returns
 * `undefined` when no signal is supplied, so a call site can keep passing
 * "never abort" through to fetch.
 *
 * Used by the metadata range layer (Phase A4) to bound ONE logical operation:
 * the op signal is (caller signal + op-deadline signal), and each attempt
 * adds its own per-attempt timeout on top. Without `AbortSignal.any` the merge
 * is wired by hand — degrading to a single signal would silently drop either
 * the caller's cancellation or the deadline.
 */
export function mergeAbortSignals(
  signals: ReadonlyArray<AbortSignal | null | undefined>,
): AbortSignal | undefined {
  const present = signals.filter(
    (signal): signal is AbortSignal => signal !== null && signal !== undefined,
  );
  if (present.length === 0) return undefined;
  const [first] = present;
  if (present.length === 1) return first;
  if (typeof AbortSignal.any === "function") return AbortSignal.any(present);
  const merged = new AbortController();
  for (const signal of present) {
    if (signal.aborted) {
      merged.abort(signal.reason as unknown);
      return merged.signal;
    }
    signal.addEventListener(
      "abort",
      () => {
        merged.abort(signal.reason as unknown);
      },
      { once: true },
    );
  }
  return merged.signal;
}

/**
 * Retry backoff for the Drive resilience layer: honors a Retry-After header
 * (RFC 9110) when present and parseable — numeric seconds or HTTP-date —
 * capped at MAX_DELAY_MS; otherwise exponential backoff from BASE_DELAY_MS
 * with up to 50% jitter, capped at MAX_DELAY_MS (jitter spreads retries so a
 * burst of 429s does not thunder-herd Drive).
 *
 * `opts` customizes the policy for a call site (the proSync worker passes
 * maxMs 8000 + jitterMaxMs 500 to reproduce its historical constants):
 * - `baseMs` replaces the exponential base (default 1000).
 * - `maxMs` replaces the cap for Retry-After-derived and exponential delays
 *   (default 32000).
 * - `jitterMaxMs`, when provided, switches jitter to the worker formula —
 *   a fixed integer window 0..jitterMaxMs via floor(random * (jitterMaxMs+1)),
 *   applied to the Retry-After-derived delay too (the worker always added
 *   jitter on top of a Retry-After delay). Without it the default
 *   multiplicative jitter (up to 50% of the exponential base) is kept, and
 *   a Retry-After-derived delay is returned un-jittered, as before.
 */
export function backoffDelay(
  attempt: number,
  retryAfter?: string | null,
  opts?: { baseMs?: number; maxMs?: number; jitterMaxMs?: number },
): number {
  const baseMs = opts?.baseMs ?? BASE_DELAY_MS;
  const maxMs = opts?.maxMs ?? MAX_DELAY_MS;
  const jitterMaxMs = opts?.jitterMaxMs;

  if (retryAfter) {
    const secs = Number(retryAfter);
    if (Number.isFinite(secs) && secs >= 0) {
      const ms = Math.min(secs * 1000, maxMs);
      return jitterMaxMs === undefined
        ? ms
        : ms + Math.floor(Math.random() * (jitterMaxMs + 1));
    }
    const dateMs = Date.parse(retryAfter);
    if (Number.isFinite(dateMs)) {
      const diff = dateMs - Date.now();
      if (diff > 0) {
        const ms = Math.min(diff, maxMs);
        return jitterMaxMs === undefined
          ? ms
          : ms + Math.floor(Math.random() * (jitterMaxMs + 1));
      }
    }
  }
  const exp = Math.min(baseMs * 2 ** attempt, maxMs);
  if (jitterMaxMs !== undefined) {
    return exp + Math.floor(Math.random() * (jitterMaxMs + 1));
  }
  const jitter = Math.random() * exp * 0.5;
  return Math.min(exp + jitter, maxMs);
}
