import { LS_MINIMIZE_TO_TRAY } from "../../../appUiState";
import { SHORTCUT_OVERRIDES_KEY } from "../../../player/commands/shortcuts/storage";
import { SKIP_ACTIONS_STORAGE_KEY } from "../../../store/skipSegmentsStore";
import { DOWNLOAD_FAB_STORAGE_KEY } from "../../downloadFabPosition";
import { LIST_COLUMNS_CONFIG_KEY } from "../../listColumnsConfig";
import { METADATA_LRU_KEY } from "../../metadata/constants";
import { LS_SIDEBAR_OPEN } from "../../sidebarState";
import {
  ACCESS_TOKEN_KEY,
  CURRENT_FOLDER_ID_KEY,
  CURRENT_FOLDER_NAME_KEY,
  DB_NAV_STATE_KEY,
  FOLDER_HISTORY_KEY,
  HHPANDA_PREFERENCES_KEY,
  LANGUAGE_KEY,
  MEDIA_DOWNLOAD_COOLDOWN_KEY,
  REFRESH_TOKEN_KEY,
  REFRESH_TOKEN_NEWER_KEY,
  ROOT_FOLDER_KEY,
  ROOT_FOLDERS_KEY,
  ROOT_FOLDERS_UPDATED_KEY,
  SORT_OPTION_KEY,
  TOKEN_TIME_KEY,
  UPLOAD_CHUNK_MIB_KEY,
  UPLOAD_CONFLICT_MODE_KEY,
  UPLOAD_STREAMS_KEY,
  USER_EMAIL_KEY,
} from "../../storageKeys";
import {
  RESUME_PLAYBACK_KEY,
  WATCH_BAR_LOCATION_KEYS,
  WATCH_BAR_MEDIA_KEYS,
  type WatchBarLocation,
  type WatchBarMedia,
} from "../../displaySettings";
import { METADATA_FETCH_STORAGE_KEY } from "../../metadata/settings";
import { THEME_STORAGE_KEY } from "../../themeKeys";
import { KEYBOARD_CARD_NAVIGATION_KEY } from "../../keyboardCardNavigationSetting";
import { SYNC_STATE_KEYS } from "../syncState";

/** Error-log source; keeps every line of this feature greppable. */
export const LOG_SOURCE = "sync/settings";
export const READ_LABEL = "sync-settings-read";
export const WRITE_LABEL = "sync-settings-write";

// ─── The feature's OWN configuration (MACHINE-ONLY, never synced) ────────────
//
// Syncing this machine's sync configuration to another machine would make the
// two devices overwrite each other's switch on every merge ("sync is off on the
// laptop" would turn it off on the desktop), and a disabled device could
// re-enable itself from the cloud. The switch is a property of THIS
// installation, so it stays local — exactly like `drplay_sidebar_open`.

/** Master switch. Missing/garbage means OFF (sync is opt-in). */
export const SYNC_ENABLED_KEY = "drplay_sync_enabled";

/**
 * Fired in THIS window by `setSyncEnabled`.
 *
 * The DOM `storage` event never fires for a same-window write, and the running
 * session reads the master switch ONCE when it binds its schedule
 * (`useAccountSync`). Without this announcement, flipping the switch in Settings
 * would keep the old schedule alive until a relaunch: turning sync OFF would
 * leave the poll pushing, and turning it ON would leave the device without any
 * timer, so the very first "sync is on now" option did nothing.
 * Same pattern as `DISPLAY_SETTINGS_CHANGED_EVENT` in `../displaySettings`.
 */
export const SYNC_ENABLED_CHANGED_EVENT = "drplay-sync-enabled-changed";

/** "auto" (background) vs "manual" (button only). Missing/garbage = "auto". */
export const SYNC_MODE_KEY = "drplay_sync_mode";

/**
 * Fired in THIS window by `setSyncMode`.
 *
 * Same reasoning as `SYNC_ENABLED_CHANGED_EVENT`, one level down: the running
 * session binds its schedule from the mode it read last, so without this
 * announcement "manual" would leave the poll and the history/unload listeners
 * alive until the next launch — the one promise the Settings copy makes about
 * manual mode ("nothing runs behind your back") would be false for the rest of
 * the session.
 */
export const SYNC_MODE_CHANGED_EVENT = "drplay-sync-mode-changed";

/** Per-category sub-switches (one key each, per docs/sync-measurement.md style). */
export const SYNC_CATEGORY_KEYS = {
  settings: "drplay_sync_category_settings",
  history: "drplay_sync_category_history",
  collections: "drplay_sync_category_collections",
} as const;

export type SyncCategory = keyof typeof SYNC_CATEGORY_KEYS;

// ─── Key inventory (docs/sync-measurement.md §4) ────────────────────────────

/** The IndexedDB column name of the resumable-upload session URI (SECRET). */
export const UPLOAD_SESSION_URI_FIELD = "sessionUri";

/**
 * §4.3 SECRET — never leaves the machine, never logged, never synced.
 *
 * `UPLOAD_SESSION_URI_FIELD` is not a localStorage key: it is the
 * `uploadSessions.sessionUri` COLUMN (db.ts), a signed write credential for one
 * file. It is listed with the tokens because it belongs to the same denial
 * class, and a future collector that starts walking IndexedDB must skip it.
 */
export const TOKEN_KEYS: readonly string[] = [
  ACCESS_TOKEN_KEY,
  REFRESH_TOKEN_KEY,
  TOKEN_TIME_KEY,
  REFRESH_TOKEN_NEWER_KEY,
  UPLOAD_SESSION_URI_FIELD,
];

/**
 * §4.2 MACHINE-ONLY — 24 measured keys + the upload conflict preference + this
 * feature's 5 configuration keys + the 7 bookkeeping keys of `./syncState`
 * (stamps, snapshot, dirty flags, status, ETag cache) — 37 in total.
 *
 * This list is DOCUMENTATION + a test oracle, not the security boundary (the
 * boundary is `SYNCABLE_SETTING_KEYS`: a key that is not on the allowlist can
 * never be collected or applied). That is why the few keys whose owner module
 * exports no constant are spelled literally here: a typo could only weaken the
 * deny-list, never widen the allowlist.
 */
export const MACHINE_KEYS: readonly string[] = [
  // §4.2 — 23 measured keys (ROOT_FOLDERS_KEY is synced via the settings doc;
  // the primary scalar and local commit marker stay machine-only).
  USER_EMAIL_KEY,
  ROOT_FOLDER_KEY,
  ROOT_FOLDERS_UPDATED_KEY,
  CURRENT_FOLDER_ID_KEY,
  CURRENT_FOLDER_NAME_KEY,
  FOLDER_HISTORY_KEY,
  DB_NAV_STATE_KEY,
  LS_SIDEBAR_OPEN,
  "drplay_download_path",
  UPLOAD_STREAMS_KEY,
  UPLOAD_CHUNK_MIB_KEY,
  UPLOAD_CONFLICT_MODE_KEY,
  "drplay_last_session",
  "drplay_queue",
  "drplay_playmode",
  "drplay_home_visit",
  DOWNLOAD_FAB_STORAGE_KEY,
  "drplay_chapter_scope_v1",
  METADATA_LRU_KEY,
  "drplay_chapters_scan_v1",
  "upload_folder_map",
  "startPageToken",
  "fullSyncCheckpoint",
  "fullSyncChain",
  // This feature's own configuration (see the comment block above).
  SYNC_ENABLED_KEY,
  SYNC_MODE_KEY,
  ...Object.values(SYNC_CATEGORY_KEYS),
  // This feature's bookkeeping (see `./syncState`): stamps, last-seen snapshot,
  // dirty flags, last status and the per-document ETag cache. Syncing any of
  // them would let one device's "nothing is dirty" flag drop the other's
  // pending edits.
  ...SYNC_STATE_KEYS,
];

/**
 * §4.4 SKIP — dead/legacy keys with no production writer.
 * Syncing them would carry a dead value to a clean machine.
 */
export const SKIP_KEYS: readonly string[] = [
  "drplay_skip_mode_v1",
  "drplay_skip_categories_v1",
  "drplay_show_date_recent_files",
  "drplay_buffer_seconds",
];

/**
 * §4.1 SYNCABLE — the ONLY settings that cross the wire (19).
 *
 * All of them are portable user PREFERENCES: the same meaning on every machine
 * and no dependency on local hardware. Everything that looks like a preference
 * but is device-bound (upload knobs, download path, sidebar/session state) is in
 * `MACHINE_KEYS` instead.
 */
export const SYNCABLE_SETTING_KEYS: readonly string[] = [
  THEME_STORAGE_KEY,
  LANGUAGE_KEY,
  WATCH_BAR_MEDIA_KEYS.audio,
  WATCH_BAR_MEDIA_KEYS.video,
  WATCH_BAR_LOCATION_KEYS.recentFiles,
  WATCH_BAR_LOCATION_KEYS.recentlyAdded,
  WATCH_BAR_LOCATION_KEYS.myDrive,
  WATCH_BAR_LOCATION_KEYS.liked,
  RESUME_PLAYBACK_KEY,
  METADATA_FETCH_STORAGE_KEY,
  LS_MINIMIZE_TO_TRAY,
  SORT_OPTION_KEY,
  SKIP_ACTIONS_STORAGE_KEY,
  SHORTCUT_OVERRIDES_KEY,
  KEYBOARD_CARD_NAVIGATION_KEY,
  ROOT_FOLDERS_KEY,
  LIST_COLUMNS_CONFIG_KEY,
  HHPANDA_PREFERENCES_KEY,
  MEDIA_DOWNLOAD_COOLDOWN_KEY,
];

/** The allowlist as a lookup. Derived, never re-typed: one source of truth. */
export const SYNCABLE_KEY_SET: ReadonlySet<string> = new Set(
  SYNCABLE_SETTING_KEYS,
);

/**
 * Keys that are written to MORE than one storage key depending on whether an
 * account is signed in — mirroring `player/commands/shortcuts/storage.ts:63-67`,
 * whose `scopedKey()` is the writer for `SHORTCUT_OVERRIDES_KEY`:
 * `drplay_shortcut_overrides_v1::<email>` with a real account, the bare base key
 * for the "default" sentinel.
 *
 * Without this split, collection would always read the bare key — which a
 * signed-in user never writes — so custom shortcuts would silently never sync,
 * and a synced value would never be readable by the shortcut module.
 */
export const ACCOUNT_SCOPED_KEYS: ReadonlySet<string> = new Set([
  SHORTCUT_OVERRIDES_KEY,
  // Root-folder keys are written under `<base>::<accountId>` by
  // accountScopedStorage (writeScopedValue / rootCache / rootSelector).
  ROOT_FOLDERS_KEY,
  ROOT_FOLDER_KEY,
  ROOT_FOLDERS_UPDATED_KEY,
]);

/**
 * Values applied on the NEXT LAUNCH only.
 *
 * Each one is read once at startup and kept in memory / wired into a native
 * window option (tray behaviour, the sort option the list is built with, the
 * shortcut chord table, the skip-action map). Writing them mid-session would
 * change nothing until a reload anyway, and pretending otherwise would let the
 * UI report a state the running app does not have.
 */
export const DEFERRED_KEYS: readonly string[] = [
  LS_MINIMIZE_TO_TRAY,
  SORT_OPTION_KEY,
  SHORTCUT_OVERRIDES_KEY,
  SKIP_ACTIONS_STORAGE_KEY,
];

export const DEFERRED_KEY_SET: ReadonlySet<string> = new Set(DEFERRED_KEYS);

/** UI languages the app actually ships (i18n.ts `supportedLngs`). */
export const SUPPORTED_LANGUAGES: readonly string[] = ["en", "vi"];

/** Theme values `useTheme.readStoredTheme` understands. */
export const THEME_VALUES: readonly string[] = ["light", "dark", "system"];

/** Media-key → setter pair, so the six watch-bar keys are one table. */
export const WATCH_BAR_MEDIA_ENTRIES: readonly {
  key: string;
  media: WatchBarMedia;
}[] = [
  { key: WATCH_BAR_MEDIA_KEYS.audio, media: "audio" },
  { key: WATCH_BAR_MEDIA_KEYS.video, media: "video" },
];

export const WATCH_BAR_LOCATION_ENTRIES: readonly {
  key: string;
  location: WatchBarLocation;
}[] = [
  { key: WATCH_BAR_LOCATION_KEYS.recentFiles, location: "recentFiles" },
  { key: WATCH_BAR_LOCATION_KEYS.recentlyAdded, location: "recentlyAdded" },
  { key: WATCH_BAR_LOCATION_KEYS.myDrive, location: "myDrive" },
  { key: WATCH_BAR_LOCATION_KEYS.liked, location: "liked" },
];

/** What ONE allowlisted value would do: change now, change next launch, or nothing. */
export type SettingValueClass = "live" | "deferred" | "invalid";

export interface ApplySyncedSettingsResult {
  /** Keys whose value is in effect now (a live setter ran). */
  applied: string[];
  /** Keys written to storage that take effect on the next launch. */
  deferred: string[];
}
