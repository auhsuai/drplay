import { captureError } from "./errorLog";

// Single source of truth for localStorage keys shared across modules.
export const USER_EMAIL_KEY = "drplay_current_user_email";
export const DEFAULT_USER_EMAIL = "default";
export const LANGUAGE_KEY = "drplay_language";
export const ROOT_FOLDER_KEY = "drplay_root_folder";
// JSON RootFolder[] ordered, primary = index 0.
export const ROOT_FOLDERS_KEY = "drplay_root_folders";
// Epoch-ms of the last LOCAL commit of ROOT_FOLDERS_KEY. Init compares it with
// the remote config's updatedAt so a commit whose cloud save is still in flight
// (or failed) is not overwritten by an older remote list on the next boot.
export const ROOT_FOLDERS_UPDATED_KEY = "drplay_root_folders_updated_at";
export const CURRENT_FOLDER_ID_KEY = "drplay_current_folder_id";
export const CURRENT_FOLDER_NAME_KEY = "drplay_current_folder_name";
export const FOLDER_HISTORY_KEY = "drplay_folder_history";
export const SORT_OPTION_KEY = "drplay_sort_option";
// Sports root sort choice ("time" | "league" | "name"); independent from the
// Drive/Telegram sort key above.
export const SPORTS_SORT_KEY = "drplay_sports_sort";
export const DB_NAV_STATE_KEY = "drplay_nav_state";
export const ACCESS_TOKEN_KEY = "drplay_access_token";
export const REFRESH_TOKEN_KEY = "drplay_refresh_token";
export const TOKEN_TIME_KEY = "drplay_token_time";
// First-connected provider ("google" | "telegram") that owns display name/avatar.
export const PRIMARY_PROVIDER_KEY = "drplay_primary_provider";
// Account id whose library/root data is currently active.
export const ACTIVE_ACCOUNT_KEY = "drplay_active_account_id";
// Marker: "1" while the localStorage refresh-token copy is NEWER than the
// keyring copy (set when a keyring write fails after a rotation). A restart
// must serve the fallback before consulting the stale vault value — see
// refreshTokenStore.readRefreshToken.
export const REFRESH_TOKEN_NEWER_KEY = "drplay_refresh_token_newer";
// Upload queue settings (P4): how many files upload at once, and the size of
// one resumable-upload chunk in MiB. Both are plain numbers in storage and are
// clamped on read — a hand-edited or stale value must never break an upload.
export const UPLOAD_STREAMS_KEY = "drplay_upload_streams";
export const UPLOAD_CHUNK_MIB_KEY = "drplay_upload_chunk_mib";
// What to do when an uploaded file collides with a name already in the folder:
// "ask" (default, one dialog per batch) | "skip" | "replace" | "keepBoth".
// Device-local like the queue knobs above — never synced.
export const UPLOAD_CONFLICT_MODE_KEY = "drplay_upload_conflict_mode";
// Hidden HHPanda feature gate: device-local, whole-machine ("true" only).
export const HHPANDA_GATE_ENABLED_KEY = "drplay_hhpanda_gate_enabled";
// Per-show HHPanda playback preference ({ sv, quality }); synced as a settings value.
export const HHPANDA_PREFERENCES_KEY = "drplay_hhpanda_preferences_v1";
// Download speed for HHPanda/SieuTamPhim/Rophim episode downloads; synced as a
// settings value. The legacy `drplay_media_download_cooldown_v1` key is
// intentionally ignored (old values fall back to the medium default).
export const MEDIA_DOWNLOAD_SPEED_KEY = "drplay_media_download_speed_v1";

// Account-scoped localStorage keys: `<base>::<accountId>` (Google email or
// `telegram:<id>`). The "default" sentinel (no real account yet) keeps the
// legacy bare key so pre-login/tests keep their single-account behavior.
export function scopedAccountKey(base: string, accountId: string): string {
  return `${base}::${accountId}`;
}

function accountScopedKey(base: string, accountId: string): string {
  return accountId === DEFAULT_USER_EMAIL
    ? base
    : scopedAccountKey(base, accountId);
}

export function accountRootFolderKey(accountId: string): string {
  return accountScopedKey(ROOT_FOLDER_KEY, accountId);
}
export function accountRootFoldersKey(accountId: string): string {
  return accountScopedKey(ROOT_FOLDERS_KEY, accountId);
}
export function accountRootFoldersUpdatedKey(accountId: string): string {
  return accountScopedKey(ROOT_FOLDERS_UPDATED_KEY, accountId);
}
export function accountCurrentFolderIdKey(accountId: string): string {
  return accountScopedKey(CURRENT_FOLDER_ID_KEY, accountId);
}
export function accountCurrentFolderNameKey(accountId: string): string {
  return accountScopedKey(CURRENT_FOLDER_NAME_KEY, accountId);
}
export function accountFolderHistoryKey(accountId: string): string {
  return accountScopedKey(FOLDER_HISTORY_KEY, accountId);
}
export function accountSortOptionKey(accountId: string): string {
  return accountScopedKey(SORT_OPTION_KEY, accountId);
}
export function accountDbNavStateKey(accountId: string): string {
  return accountScopedKey(DB_NAV_STATE_KEY, accountId);
}

export function getCurrentUserEmail(): string {
  try {
    return localStorage.getItem(USER_EMAIL_KEY) || DEFAULT_USER_EMAIL;
  } catch {
    return DEFAULT_USER_EMAIL;
  }
}

// Error message contract: `<label>-failed:<err.name|unknown>`, level warn.
// Default source is "useDrive" — the useDriveInit call sites pin these exact
// strings. Other modules pass their own source as the last argument so the
// log attributes failures correctly instead of masquerading as useDrive.
function localStorageFailureMessage(label: string, err: unknown): string {
  return `${label}-failed:${
    err instanceof Error || err instanceof DOMException ? err.name : "unknown"
  }`;
}

export function safeLocalStorageGet(
  key: string,
  label: string,
  source: string = "useDrive",
): string | null {
  try {
    return localStorage.getItem(key);
  } catch (err) {
    void captureError({
      level: "warn",
      source,
      message: localStorageFailureMessage(label, err),
    });
    return null;
  }
}

export function safeLocalStorageSet(
  key: string,
  value: string,
  label: string,
  source: string = "useDrive",
): void {
  try {
    localStorage.setItem(key, value);
  } catch (err) {
    void captureError({
      level: "warn",
      source,
      message: localStorageFailureMessage(label, err),
    });
  }
}

export function safeLocalStorageRemove(
  key: string,
  label: string,
  source: string = "useDrive",
): void {
  try {
    localStorage.removeItem(key);
  } catch (err) {
    void captureError({
      level: "warn",
      source,
      message: localStorageFailureMessage(label, err),
    });
  }
}
