/**
 * Local configuration of the R2 sync feature + the SETTINGS ALLOWLIST.
 *
 * Two jobs live here on purpose, because they are the same decision seen from
 * two sides: which keys may travel (`SYNCABLE_SETTING_KEYS`) and which must
 * never travel (token / machine-only / dead keys). A module that could collect
 * settings without also stating the exclusions is how a credential ends up in a
 * cloud document, so both lists are kept side by side and are asserted by
 * `syncSettings.test.ts`.
 *
 * Nothing here does network or DB I/O: it reads/writes `localStorage` through
 * the SSOT helpers (`utils/storageKeys`) and calls the existing setters, so a
 * value applied from the cloud goes through exactly the same write path as a
 * user toggle.
 *
 * The four KEY LISTS come from `docs/sync-measurement.md` §4 (measured against
 * the real source tree, file:line cited there).
 */

import i18n from "../../../i18n";
import { captureError } from "../../errorLog";
import { getActiveAccountId } from "../../activeAccount";
import { isTelegramAccountId } from "../../accountIds";
import { readScopedValue } from "../../accountScopedStorage";
import {
  DEFAULT_USER_EMAIL,
  HHPANDA_PREFERENCES_KEY,
  LANGUAGE_KEY,
  MEDIA_DOWNLOAD_COOLDOWN_KEY,
  ROOT_FOLDER_KEY,
  ROOT_FOLDERS_KEY,
  ROOT_FOLDERS_UPDATED_KEY,
  SORT_OPTION_KEY,
  accountSortOptionKey,
  safeLocalStorageGet,
  safeLocalStorageSet,
} from "../../storageKeys";
import { ROOT_FOLDERS_SYNCED_EVENT, parseRootFolders } from "../../rootFolders";
import {
  LIST_COLUMNS_CONFIG_KEY,
  parseListColumnsConfigForSync,
  writeListColumnsConfig,
} from "../../listColumnsConfig";
import {
  RESUME_PLAYBACK_KEY,
  setResumePlaybackEnabled,
  setWatchBarLocationVisible,
  setWatchBarMediaVisible,
} from "../../displaySettings";
import {
  METADATA_FETCH_STORAGE_KEY,
  setMetadataFetchEnabled,
} from "../../metadata/settings";
import { THEME_CHANGED_EVENT, THEME_STORAGE_KEY } from "../../themeKeys";
import { applyHhpandaPreferencesValue } from "../../hhpandaPreferences";
import { applyMediaDownloadCooldownValue } from "../../mediaDownloadCooldown";
import {
  KEYBOARD_CARD_NAVIGATION_KEY,
  setKeyboardCardNavigationEnabled,
} from "../../keyboardCardNavigationSetting";
import type { SettingsDoc } from "../syncDocs";
import { readSettingsMeta, readSettingsSnapshot } from "../syncState";
import {
  ACCOUNT_SCOPED_KEYS,
  LOG_SOURCE,
  READ_LABEL,
  SYNC_CATEGORY_KEYS,
  SYNC_ENABLED_CHANGED_EVENT,
  SYNC_ENABLED_KEY,
  SYNC_MODE_CHANGED_EVENT,
  SYNC_MODE_KEY,
  SYNCABLE_KEY_SET,
  SYNCABLE_SETTING_KEYS,
  WATCH_BAR_LOCATION_ENTRIES,
  WATCH_BAR_MEDIA_ENTRIES,
  WRITE_LABEL,
  type ApplySyncedSettingsResult,
  type SettingValueClass,
  type SyncCategory,
} from "./types";
import {
  buildSettingsDoc,
  classifySettingValue,
  deriveSettingStamps,
} from "./parse";

export {
  MACHINE_KEYS,
  SKIP_KEYS,
  SYNC_CATEGORY_KEYS,
  SYNC_ENABLED_CHANGED_EVENT,
  SYNC_ENABLED_KEY,
  SYNC_MODE_CHANGED_EVENT,
  SYNC_MODE_KEY,
  SYNCABLE_SETTING_KEYS,
  TOKEN_KEYS,
  UPLOAD_SESSION_URI_FIELD,
} from "./types";
export type {
  ApplySyncedSettingsResult,
  SettingValueClass,
  SyncCategory,
} from "./types";
export {
  buildSettingsDoc,
  classifySettingValue,
  deriveSettingStamps,
} from "./parse";

/**
 * SSOT for "is this feature on?".
 *
 * Only the literal "true" enables it: a hand-edited or partially-written value
 * ("yes", "1", "") must never switch on a feature that uploads data.
 */
export function isSyncEnabled(): boolean {
  return (
    safeLocalStorageGet(SYNC_ENABLED_KEY, READ_LABEL, LOG_SOURCE) === "true"
  );
}

/**
 * Tell an already-running session that the master switch moved.
 *
 * Guarded like the sibling dispatchers so a window-less runtime (SSR, a test
 * that imports this module in node) simply skips it instead of throwing.
 */
function dispatchSyncEnabledChanged(): void {
  if (
    typeof window === "undefined" ||
    typeof window.dispatchEvent !== "function"
  ) {
    return;
  }
  window.dispatchEvent(new Event(SYNC_ENABLED_CHANGED_EVENT));
}

export function setSyncEnabled(enabled: boolean): void {
  safeLocalStorageSet(
    SYNC_ENABLED_KEY,
    String(enabled),
    WRITE_LABEL,
    LOG_SOURCE,
  );
  // Only AFTER the value is written: a listener re-reads through
  // `isSyncEnabled()`, so it must never see the old value.
  dispatchSyncEnabledChanged();
}

/**
 * Subscribe to the master switch, from BOTH directions:
 *
 * 1. this window's `setSyncEnabled` (via `SYNC_ENABLED_CHANGED_EVENT`), and
 * 2. the DOM `storage` event, which fires in every OTHER window of the origin.
 *
 * `key === null` (`localStorage.clear()` on logout/reset) is treated as "re-read"
 * rather than ignored: the switch is gone, and a listener that keeps the old
 * `true` would claim sync is on for a feature with no configuration left.
 *
 * Returns the disposer, which callers MUST run (effect cleanup). A window-less
 * runtime yields a no-op disposer.
 */
export function subscribeSyncEnabled(listener: () => void): () => void {
  if (
    typeof window === "undefined" ||
    typeof window.addEventListener !== "function"
  ) {
    return () => {
      // Nothing was bound: no disposer work to do.
    };
  }
  const handleStorage = (event: StorageEvent): void => {
    if (event.key !== null && event.key !== SYNC_ENABLED_KEY) return;
    listener();
  };
  window.addEventListener(SYNC_ENABLED_CHANGED_EVENT, listener);
  window.addEventListener("storage", handleStorage);
  return () => {
    window.removeEventListener(SYNC_ENABLED_CHANGED_EVENT, listener);
    window.removeEventListener("storage", handleStorage);
  };
}

export function getSyncMode(): "auto" | "manual" {
  return safeLocalStorageGet(SYNC_MODE_KEY, READ_LABEL, LOG_SOURCE) === "manual"
    ? "manual"
    : "auto";
}

/**
 * Tell an already-running session that the mode moved.
 *
 * Guarded like its siblings so a window-less runtime (SSR, a test that imports
 * this module in node) simply skips it instead of throwing.
 */
function dispatchSyncModeChanged(): void {
  if (
    typeof window === "undefined" ||
    typeof window.dispatchEvent !== "function"
  ) {
    return;
  }
  window.dispatchEvent(new Event(SYNC_MODE_CHANGED_EVENT));
}

export function setSyncMode(mode: "auto" | "manual"): void {
  safeLocalStorageSet(SYNC_MODE_KEY, mode, WRITE_LABEL, LOG_SOURCE);
  // Only AFTER the value is written: a listener re-reads through
  // `getSyncMode()`, so it must never see the old value.
  dispatchSyncModeChanged();
}

/**
 * Subscribe to the mode, from BOTH directions: this window's `setSyncMode` (via
 * `SYNC_MODE_CHANGED_EVENT`) and the DOM `storage` event of another window.
 *
 * `key === null` (`localStorage.clear()` on logout/reset) is treated as
 * "re-read" rather than ignored, exactly like `subscribeSyncEnabled`: the mode
 * is gone, and a listener that kept the old `"manual"` would promise a schedule
 * the storage no longer describes.
 *
 * Returns the disposer, which callers MUST run (effect cleanup). A window-less
 * runtime yields a no-op disposer.
 */
export function subscribeSyncMode(listener: () => void): () => void {
  if (
    typeof window === "undefined" ||
    typeof window.addEventListener !== "function"
  ) {
    return () => {
      // Nothing was bound: no disposer work to do.
    };
  }
  const handleStorage = (event: StorageEvent): void => {
    if (event.key !== null && event.key !== SYNC_MODE_KEY) return;
    listener();
  };
  window.addEventListener(SYNC_MODE_CHANGED_EVENT, listener);
  window.addEventListener("storage", handleStorage);
  return () => {
    window.removeEventListener(SYNC_MODE_CHANGED_EVENT, listener);
    window.removeEventListener("storage", handleStorage);
  };
}

/**
 * A category switch defaults to ON when the key is MISSING (sync is opt-in once
 * at the master switch, so a fresh install ships every category enabled); any
 * other stored value must be the literal "true" to stay ON. A hand-edited or
 * partially-written value ("yes", "1", "") therefore reads as OFF, so garbage
 * can never switch a category back on by accident.
 */
export function isSyncCategoryEnabled(category: SyncCategory): boolean {
  const raw = safeLocalStorageGet(
    SYNC_CATEGORY_KEYS[category],
    READ_LABEL,
    LOG_SOURCE,
  );
  return raw === null ? true : raw === "true";
}

export function setSyncCategoryEnabled(
  category: SyncCategory,
  enabled: boolean,
): void {
  safeLocalStorageSet(
    SYNC_CATEGORY_KEYS[category],
    String(enabled),
    WRITE_LABEL,
    LOG_SOURCE,
  );
}

/**
 * The storage key a value must be written to: the account-scoped variant when
 * the owning module uses one (see `ACCOUNT_SCOPED_KEYS`), else the key itself.
 */
function storageKeyFor(key: string): string {
  if (key === SORT_OPTION_KEY) {
    return accountSortOptionKey(getActiveAccountId());
  }
  if (!ACCOUNT_SCOPED_KEYS.has(key)) return key;
  const accountId = getActiveAccountId();
  if (!accountId || accountId === DEFAULT_USER_EMAIL) return key;
  return `${key}::${accountId}`;
}

/**
 * Read one setting, RAW.
 *
 * The stored string is returned untouched (never `JSON.parse`d) on purpose:
 * these values are opaque bytes owned by their writer module, and a parse →
 * re-serialize round trip would change key order, drop quoting nuances and
 * break an equality check on the other side for no gain. A missing key yields
 * `null` and is SKIPPED by the collector — writing `null` into the document
 * would let this device erase a setting it simply never had.
 */
function readRawSetting(key: string): string | null {
  if (key === SORT_OPTION_KEY) {
    // Library sort is scoped to the active account (legacy migration for a
    // real Google account; never leaks Google's legacy value to Telegram).
    return readScopedValue(
      SORT_OPTION_KEY,
      getActiveAccountId(),
      READ_LABEL,
      LOG_SOURCE,
    );
  }
  if (!ACCOUNT_SCOPED_KEYS.has(key)) {
    return safeLocalStorageGet(key, READ_LABEL, LOG_SOURCE);
  }
  const scoped = storageKeyFor(key);
  const value = safeLocalStorageGet(scoped, READ_LABEL, LOG_SOURCE);
  if (value !== null) return value;
  // Legacy/unscoped slot, exactly like `scopedThenLegacy` in the owner module
  // (never for a Telegram account).
  if (scoped === key || isTelegramAccountId(getActiveAccountId())) return null;
  return safeLocalStorageGet(key, READ_LABEL, LOG_SOURCE);
}

/**
 * Every allowlisted setting this machine actually has, key → RAW stored string.
 *
 * Never returns a key outside `SYNCABLE_SETTING_KEYS`; never returns `null`
 * values (missing keys are omitted, see `readRawSetting`).
 */
export function collectSyncableSettings(): Record<string, unknown> {
  const values: Record<string, unknown> = {};
  for (const key of SYNCABLE_SETTING_KEYS) {
    const raw = readRawSetting(key);
    if (raw === null) continue;
    values[key] = raw;
  }
  return values;
}

/**
 * The settings document THIS machine would publish right now.
 *
 * The single "what do I have" entry point: the sync engine publishes it and a
 * local export writes it to a file, so a downloaded file is the same document
 * the cloud holds — collected once, stamped once, filtered by the allowlist
 * once. A caller that re-derived the document itself (values from here, stamps
 * from there) could publish a document a merge would read differently.
 */
export function buildLocalSettingsDoc(nowIso: string): SettingsDoc {
  const localValues = collectSyncableSettings();
  const stamps = deriveSettingStamps(
    localValues,
    readSettingsSnapshot(),
    readSettingsMeta(),
    nowIso,
  );
  return buildSettingsDoc(localValues, stamps, nowIso);
}

function dispatchThemeChanged(): void {
  if (
    typeof window === "undefined" ||
    typeof window.dispatchEvent !== "function"
  ) {
    return;
  }
  window.dispatchEvent(new Event(THEME_CHANGED_EVENT));
}

function dispatchRootFoldersSynced(): void {
  if (
    typeof window === "undefined" ||
    typeof window.dispatchEvent !== "function"
  ) {
    return;
  }
  window.dispatchEvent(new Event(ROOT_FOLDERS_SYNCED_EVENT));
}

/**
 * Apply ONE allowlisted setting.
 *
 * The VALUE TABLE is not repeated here: `classifySettingValue` decides whether
 * (and when) the value is acceptable, and this function only performs the write
 * for the class it returned. LIVE keys go through their owning module's setter,
 * so the usual side effects (the display-settings event, the same-window theme
 * announcement) happen exactly as if the user had flipped the toggle.
 */
function applyOne(
  key: string,
  value: string,
  updatedAt?: string,
): SettingValueClass {
  const outcome = classifySettingValue(key, value);
  if (outcome === "invalid") return "invalid";

  if (outcome === "deferred") {
    // Storage only: the owning module reads it at startup.
    safeLocalStorageSet(storageKeyFor(key), value, WRITE_LABEL, LOG_SOURCE);
    return "deferred";
  }

  // `live`: the value is already known acceptable for this key, so the branches
  // below only pick the writer. `parseStoredBoolean` cannot fail here, which is
  // why the setter takes the literal comparison instead of a nullable.
  if (key === THEME_STORAGE_KEY) {
    safeLocalStorageSet(THEME_STORAGE_KEY, value, WRITE_LABEL, LOG_SOURCE);
    // The hook owns the class on <html>; tell it (a same-window write never
    // fires the DOM `storage` event).
    dispatchThemeChanged();
    return "live";
  }

  if (key === LANGUAGE_KEY) {
    safeLocalStorageSet(LANGUAGE_KEY, value, WRITE_LABEL, LOG_SOURCE);
    // Fire-and-forget: i18next resolves the switch on a promise and a failed
    // language load must not fail the whole apply pass.
    void i18n.changeLanguage(value);
    return "live";
  }

  if (key === METADATA_FETCH_STORAGE_KEY) {
    setMetadataFetchEnabled(value === "true");
    return "live";
  }

  if (key === RESUME_PLAYBACK_KEY) {
    setResumePlaybackEnabled(value === "true");
    return "live";
  }

  if (key === KEYBOARD_CARD_NAVIGATION_KEY) {
    setKeyboardCardNavigationEnabled(value === "true");
    return "live";
  }

  if (key === ROOT_FOLDERS_KEY) {
    let roots: ReturnType<typeof parseRootFolders> = null;
    try {
      roots = parseRootFolders(JSON.parse(value));
    } catch {
      roots = null;
    }
    const primary = roots?.[0];
    if (roots === null || primary === undefined) return "invalid";
    safeLocalStorageSet(
      storageKeyFor(ROOT_FOLDERS_KEY),
      value,
      WRITE_LABEL,
      LOG_SOURCE,
    );
    safeLocalStorageSet(
      storageKeyFor(ROOT_FOLDER_KEY),
      primary.id,
      WRITE_LABEL,
      LOG_SOURCE,
    );
    // The Drive config reconciler compares its own updatedAt with this local
    // marker; adopting the synced stamp keeps a newer R2 list from being
    // overwritten by an older Drive config (and vice versa).
    const stampMs = typeof updatedAt === "string" ? Date.parse(updatedAt) : NaN;
    safeLocalStorageSet(
      storageKeyFor(ROOT_FOLDERS_UPDATED_KEY),
      String(Number.isFinite(stampMs) && stampMs > 0 ? stampMs : 0),
      WRITE_LABEL,
      LOG_SOURCE,
    );
    dispatchRootFoldersSynced();
    return "live";
  }

  if (key === LIST_COLUMNS_CONFIG_KEY) {
    const config = parseListColumnsConfigForSync(value);
    if (config === null) return "invalid";
    writeListColumnsConfig(config);
    return "live";
  }

  if (key === HHPANDA_PREFERENCES_KEY) {
    return applyHhpandaPreferencesValue(value) ? "live" : "invalid";
  }

  if (key === MEDIA_DOWNLOAD_COOLDOWN_KEY) {
    return applyMediaDownloadCooldownValue(value) ? "live" : "invalid";
  }

  for (const entry of WATCH_BAR_MEDIA_ENTRIES) {
    if (entry.key !== key) continue;
    setWatchBarMediaVisible(entry.media, value === "true");
    return "live";
  }

  for (const entry of WATCH_BAR_LOCATION_ENTRIES) {
    if (entry.key !== key) continue;
    setWatchBarLocationVisible(entry.location, value === "true");
    return "live";
  }

  // Classified `live` but with no writer: unreachable while the two tables
  // above agree, and returning `invalid` keeps that honest if they ever drift.
  return "invalid";
}

/**
 * Apply the settings a merge decided this device must adopt.
 *
 * Three rules, each of them a failure mode this function exists to prevent:
 * - a key OUTSIDE the allowlist is dropped and LOGGED (with its NAME: these are
 *   app constants, never user data) — a corrupted or hostile document must not
 *   be able to write an arbitrary storage key;
 * - a value that is not a string, or not one of the accepted values for that
 *   key, is dropped and COUNTED (one aggregate line, so a broken document
 *   cannot flood the error log);
 * - nothing throws: this runs on the boot path.
 */
export function applySyncedSettings(
  // Widened to accept a `null`/missing entry: the documented shape is
  // `{ value, updatedAt? }`, but this function must stay TOTAL for a
  // hand-edited document.
  entries: Record<
    string,
    { value?: unknown; updatedAt?: unknown } | null | undefined
  >,
): ApplySyncedSettingsResult {
  const applied: string[] = [];
  const deferred: string[] = [];
  let invalid = 0;

  for (const [key, entry] of Object.entries(entries)) {
    if (!SYNCABLE_KEY_SET.has(key)) {
      // The key NAME is an app constant (not PII, not a value), so naming it is
      // allowed and is what makes a bad document diagnosable.
      void captureError({
        level: "warn",
        source: LOG_SOURCE,
        message: `apply-skipped-unknown-key key=${key}`,
      });
      continue;
    }
    const value: unknown = entry?.value;
    if (typeof value !== "string") {
      invalid += 1;
      continue;
    }
    const updatedAt =
      typeof entry?.updatedAt === "string" ? entry.updatedAt : undefined;
    const outcome = applyOne(key, value, updatedAt);
    if (outcome === "live") applied.push(key);
    else if (outcome === "deferred") deferred.push(key);
    else invalid += 1;
  }

  if (invalid > 0) {
    void captureError({
      level: "warn",
      source: LOG_SOURCE,
      message: `apply-skipped-invalid-value count=${String(invalid)}`,
    });
  }

  return { applied, deferred };
}
