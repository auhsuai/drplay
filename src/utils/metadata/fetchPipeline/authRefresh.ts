import { refreshAccessTokenOnce, waitForSwTokenPush } from "../authRecovery";

/**
 * One auth retry is allowed per logical range op (see RangeChunkFetcher), and
 * it only fires when the refresh hands back a DIFFERENT token: the service
 * worker already waited up to 10s for a refresh and retried the 401 once
 * (public/sw.js), so retrying the SAME token here would only double the
 * upstream GETs. The settle wait covers useServiceWorker's UPDATE_TOKEN
 * postMessage, which runs on the 'token-updated' event AFTER getValidToken
 * resolves — once a truly fresh token exists, retrying is worth it.
 */
export function createAuthRefresh(
  token: string | undefined,
  signal: AbortSignal | undefined,
): () => Promise<boolean> {
  return async (): Promise<boolean> => {
    const refreshed = await refreshAccessTokenOnce(signal);
    if (!refreshed || refreshed.length === 0 || refreshed === (token ?? null)) {
      return false;
    }
    try {
      await waitForSwTokenPush(signal);
    } catch {
      // Only the caller signal can reject this sleep: a deliberate
      // cancellation, not a failure — skip the retry (and the failure log).
      return false;
    }
    return true;
  };
}
