// Auth recovery for the metadata range pipeline (Slice A1).
//
// A 401 from /drive-stream/ is an AMBIGUOUS signal, not a deterministic
// protocol failure: the service worker holds its own copy of the access token,
// so a token that went stale mid-session answers 401 while Drive itself is
// perfectly healthy (public/sw.js waits up to SW_TOKEN_WAIT_TIMEOUT_MS = 10s
// for a refresh and retries ONCE before handing the original 401 back). The
// metadata pipeline used to classify that 401 as "unsupported" and PIN a v:9
// placeholder for the whole session — one token blip killed a track's
// title/cover until a cache clear or a restart.
//
// This module isolates the auth work so fetchPipeline never imports the token
// layer directly, and so tests can mock the whole thing with one vi.mock.
import { captureError } from "../errorLog";
import { sleep } from "../retryDelay";
import { getValidToken } from "../tokenRefresh";
import { META_MODULE } from "./constants";

// useServiceWorker pushes UPDATE_TOKEN to the SW from its 'token-updated'
// listener, which runs AFTER getValidToken resolves (the event is dispatched at
// the end of the refresh flight). This settle window keeps the page-level retry
// from racing that postMessage and hitting the SW's OLD token again. Small on
// purpose: it only delays a retry that already earned a fresh token.
export const AUTH_TOKEN_PUSH_SETTLE_MS = 250;

// Narrowing-safe abort probe: `signal?.aborted === true` inline would narrow
// the flag for the rest of the function, and TS cannot know an abort can land
// while the awaited refresh is in flight.
function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

/**
 * Forces ONE token refresh and returns the fresh token, or null when no usable
 * token is available. Never throws: a caller abort is a deliberate
 * cancellation (silent), and any other failure is logged (warn, no token/PII)
 * and degraded to null so the caller falls back to the normal 401
 * classification.
 */
export async function refreshAccessTokenOnce(
  signal?: AbortSignal,
): Promise<string | null> {
  if (isAborted(signal)) return null;
  try {
    const token = await getValidToken(true, signal);
    // getValidToken returns "" when the session changed mid-refresh (logout
    // raced it) and null when no token could be obtained; neither is a token
    // the caller may retry a range request with.
    return token !== null && token.length > 0 ? token : null;
  } catch (e: unknown) {
    // A caller abort surfaces as an AbortError rejection — cancellation, not a
    // failure, so it must not feed the error log.
    if (isAborted(signal)) return null;
    await captureError({
      level: "warn",
      source: META_MODULE,
      message: `metadata-auth-refresh-failed: ${e instanceof Error ? e.message : String(e)}`,
      kind: e instanceof Error ? e.name : undefined,
    });
    return null;
  }
}

/**
 * Waits AUTH_TOKEN_PUSH_SETTLE_MS so the SW's UPDATE_TOKEN postMessage lands
 * before the caller retries its range request. Rejects only when the caller
 * signal aborts (the sleep is signal-cancellable).
 */
export function waitForSwTokenPush(signal?: AbortSignal): Promise<void> {
  return sleep(AUTH_TOKEN_PUSH_SETTLE_MS, signal);
}
