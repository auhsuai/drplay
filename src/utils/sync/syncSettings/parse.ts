import {
  HHPANDA_PREFERENCES_KEY,
  LANGUAGE_KEY,
  MEDIA_DOWNLOAD_COOLDOWN_KEY,
  ROOT_FOLDERS_KEY,
} from "../../storageKeys";
import { parseHhpandaPreferencesValue } from "../../hhpandaPreferences";
import { parseMediaDownloadCooldownValue } from "../../mediaDownloadCooldown";
import { RESUME_PLAYBACK_KEY } from "../../displaySettings";
import { METADATA_FETCH_STORAGE_KEY } from "../../metadata/settings";
import { THEME_STORAGE_KEY } from "../../themeKeys";
import { KEYBOARD_CARD_NAVIGATION_KEY } from "../../keyboardCardNavigationSetting";
import { parseRootFolders } from "../../rootFolders";
import {
  LIST_COLUMNS_CONFIG_KEY,
  parseListColumnsConfigForSync,
} from "../../listColumnsConfig";
import { SETTINGS_DOC_VERSION } from "../syncDocs";
import type { SettingEntry, SettingsDoc } from "../syncDocs";
import { EPOCH_ISO } from "../syncState";
import {
  DEFERRED_KEY_SET,
  SUPPORTED_LANGUAGES,
  SYNCABLE_SETTING_KEYS,
  THEME_VALUES,
  WATCH_BAR_LOCATION_ENTRIES,
  WATCH_BAR_MEDIA_ENTRIES,
  type SettingValueClass,
} from "./types";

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

function parseStoredBoolean(raw: string): boolean | null {
  if (raw === "true") return true;
  if (raw === "false") return false;
  return null;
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

  if (key === KEYBOARD_CARD_NAVIGATION_KEY) {
    return parseStoredBoolean(value) === null ? "invalid" : "live";
  }

  if (key === ROOT_FOLDERS_KEY) {
    try {
      return parseRootFolders(JSON.parse(value)) === null ? "invalid" : "live";
    } catch {
      return "invalid";
    }
  }

  if (key === LIST_COLUMNS_CONFIG_KEY) {
    return parseListColumnsConfigForSync(value) === null ? "invalid" : "live";
  }

  if (key === HHPANDA_PREFERENCES_KEY) {
    return parseHhpandaPreferencesValue(value) === null ? "invalid" : "live";
  }

  if (key === MEDIA_DOWNLOAD_COOLDOWN_KEY) {
    return parseMediaDownloadCooldownValue(value) === null ? "invalid" : "live";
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
