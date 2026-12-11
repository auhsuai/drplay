import {
  ACCESS_TOKEN_KEY,
  REFRESH_TOKEN_KEY,
  TOKEN_TIME_KEY,
  USER_EMAIL_KEY,
  safeLocalStorageRemove,
} from "../../utils/storageKeys";

export interface ClearedCredentials {
  token: string | null;
  readFailed: boolean;
}

// Label contract of safeLocalStorageRemove: `<label>-failed:<err.name|unknown>`
// at level warn. "auth-storage-clear" keeps the historical
// "auth-storage-clear-failed" message the logout path already logged.
const CLEAR_FAILED_LABEL = "auth-storage-clear";

/**
 * Removes every stored credential and hands back the access token so the caller
 * can still revoke it server-side. Never throws.
 *
 * The read and the removals are deliberately NOT in one try block: a throwing
 * `localStorage.getItem` (SecurityError) used to skip all four `removeItem`
 * calls, which left the access token in storage — the next start then restored
 * the session from it (useAuth hydration) and logout silently resumed. So the
 * read is guarded on its own and each key is removed independently via
 * safeLocalStorageRemove (per-key try/catch), whatever the read outcome was.
 */
export function clearStoredCredentials(): ClearedCredentials {
  let token: string | null = null;
  let readFailed = false;
  try {
    token = localStorage.getItem(ACCESS_TOKEN_KEY);
  } catch {
    readFailed = true;
    token = null;
  }

  safeLocalStorageRemove(ACCESS_TOKEN_KEY, CLEAR_FAILED_LABEL, "logoutCleanup");
  safeLocalStorageRemove(
    REFRESH_TOKEN_KEY,
    CLEAR_FAILED_LABEL,
    "logoutCleanup",
  );
  safeLocalStorageRemove(TOKEN_TIME_KEY, CLEAR_FAILED_LABEL, "logoutCleanup");
  safeLocalStorageRemove(USER_EMAIL_KEY, CLEAR_FAILED_LABEL, "logoutCleanup");

  return { token, readFailed };
}
