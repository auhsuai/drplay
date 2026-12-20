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
  LANGUAGE_KEY,
  SORT_OPTION_KEY,
  accountSortOptionKey,
  safeLocalStorageGet,
  safeLocalStorageSet,
} from "../../storageKeys";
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
import { SETTINGS_DOC_VERSION } from "../syncDocs";
import type { SettingEntry, SettingsDoc } from "../syncDocs";
import {
  EPOCH_ISO,
  readSettingsMeta,
  readSettingsSnapshot,
} from "../syncState";
import {
  ACCOUNT_SCOPED_KEYS,
  DEFERRED_KEY_SET,
  LOG_SOURCE,
  READ_LABEL,
  SUPPORTED_LANGUAGES,
  SYNC_CATEGORY_KEYS,
  SYNC_ENABLED_CHANGED_EVENT,
  SYNC_ENABLED_KEY,
  SYNC_MODE_CHANGED_EVENT,
  SYNC_MODE_KEY,
  SYNCABLE_KEY_SET,
  SYNCABLE_SETTING_KEYS,
  THEME_VALUES,
  WATCH_BAR_LOCATION_ENTRIES,
  WATCH_BAR_MEDIA_ENTRIES,
  WRITE_LABEL,
  type ApplySyncedSettingsResult,
  type SettingValueClass,
  type SyncCategory,
} from "./types";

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
 * Build the settings document from collected values.
 *
 * The ALLOWLIST IS APPLIED HERE TOO, not only in `collectSyncableSettings`:
 * this is the last function before the bytes become a cloud document, so a
 * caller that hands in a hand-built record (a test, a future "import settings"
 * path) still cannot publish a token. Anything not on the allowlist is dropped
 * without a log — an unknown key here is a programming mistake, not user input.
 */
export function buildSettingsDoc(
  values: Record<string, unknown>,
  stamps: Record<string, string>,
  nowIso: string,
): SettingsDoc {
  const settings: Record<string, SettingEntry> = {};
  for (const key of SYNCABLE_SETTING_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(values, key)) continue;
    const value = values[key];
    if (value === undefined) continue;
    settings[key] = { value, updatedAt: stamps[key] ?? nowIso };
  }
  return { v: SETTINGS_DOC_VERSION, updatedAt: nowIso, settings };
}

/**
 * Stamp every local setting.
 *
 * There is no setter hook, so the stamp is DERIVED: a key whose live value
 * differs from the last snapshot is "changed now", every other key keeps the
 * stamp this machine recorded earlier or falls back to `EPOCH_ISO` (meaning
 * "never stamped here", i.e. the cloud wins).
 *
 * A brand-new key (present locally, absent from the snapshot) is NOT treated as
 * an edit: on a first sync that would let a fresh install publish its defaults
 * over the account's real preferences. It only becomes an edit once the snapshot
 * holds a previous value to compare against.
 *
 * Lives next to `buildSettingsDoc` (and not in the engine, where it started)
 * because the local export/import path derives the SAME stamps: an exported
 * document must describe this machine exactly like a published one, otherwise
 * importing that file back would win or lose a comparison the cloud path would
 * decide differently.
 */
export function deriveSettingStamps(
  localValues: Record<string, unknown>,
  snapshot: Record<string, string>,
  meta: Record<string, string>,
  nowIso: string,
): Record<string, string> {
  const stamps: Record<string, string> = {};
  for (const key of Object.keys(localValues)) {
    const previous = snapshot[key];
    const changed = previous !== undefined && previous !== localValues[key];
    stamps[key] = (changed ? nowIso : meta[key]) ?? EPOCH_ISO;
  }
  return stamps;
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

function parseStoredBoolean(raw: string): boolean | null {
  if (raw === "true") return true;
  if (raw === "false") return false;
  return null;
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



/**
 * Classify ONE value for ONE allowlisted key. PURE: no writes, no side effects.
 *
 * This is the ONLY place that knows which values each key accepts. `applyOne`
 * writes through it and the settings IMPORT path (`./syncTransfer`) plans
 * through it, so a value a cloud document could apply is exactly a value a
 * local file could apply — one table, not two that can drift apart.
 *
 * A key outside the allowlist (or allowlisted with no handler) classifies as
 * `invalid`: callers must drop it, never write it blindly.
 */
export function classifySettingValue(
  key: string,
  value: string,
): SettingValueClass {
  if (key === THEME_STORAGE_KEY) {
    return THEME_VALUES.includes(value) ? "live" : "invalid";
  }

  if (key === LANGUAGE_KEY) {
    return SUPPORTED_LANGUAGES.includes(value) ? "live" : "invalid";
  }

  if (key === METADATA_FETCH_STORAGE_KEY) {
    return parseStoredBoolean(value) === null ? "invalid" : "live";
  }

  if (key === RESUME_PLAYBACK_KEY) {
    return parseStoredBoolean(value) === null ? "invalid" : "live";
  }

  for (const entry of WATCH_BAR_MEDIA_ENTRIES) {
    if (entry.key !== key) continue;
    return parseStoredBoolean(value) === null ? "invalid" : "live";
  }

  for (const entry of WATCH_BAR_LOCATION_ENTRIES) {
    if (entry.key !== key) continue;
    return parseStoredBoolean(value) === null ? "invalid" : "live";
  }

  if (DEFERRED_KEY_SET.has(key)) {
    // Deferred keys carry opaque module-owned payloads (a JSON chord table, the
    // sort choice, the skip map), so any string is acceptable here; the owning
    // module validates its own shape at startup.
    return "deferred";
  }

  // Allowlisted but with no handler: a programming mistake, treated like an
  // invalid value (dropped, counted) rather than written somewhere blindly.
  return "invalid";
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
function applyOne(key: string, value: string): SettingValueClass {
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
  // `{ value }`, but this function must stay TOTAL for a hand-edited document.
  entries: Record<string, { value?: unknown } | null | undefined>,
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
    const outcome = applyOne(key, value);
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
