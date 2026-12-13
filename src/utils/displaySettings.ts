import { safeLocalStorageGet, safeLocalStorageSet } from "./storageKeys";

/**
 * User preferences that decide HOW the library views render:
 *
 * - whether the "already watched" progress bar is shown on a card, split by
 *   media kind (audio/video) and by view (each list has its own key), and
 * - whether playback continues from the last position.
 *
 * All six watch-bar preferences plus the resume preference are WHOLE-MACHINE
 * preferences, not per-account data: logout cleanup
 * (hooks/auth/credentialStorage.ts) removes credentials only, exactly like the
 * metadata-fetch toggle / minimize-to-tray / skip-segments settings that already
 * survive logout. Do not add these keys to logoutCleanup.
 *
 * Read/write mirror utils/metadata/settings.ts: every value is a plain
 * "true"/"false" string behind one key, missing/blocked storage falls back to
 * ON (first launch), and only the literal "true" means ON.
 */

export type WatchBarMedia = "audio" | "video";
export type WatchBarLocation =
  "recentFiles" | "recentlyAdded" | "myDrive" | "liked";

// One key per preference on purpose: a single JSON blob would have to be parsed
// on every read, and one corrupt field would reset every toggle.
// Exported for the sync settings allowlist (utils/sync/syncSettings), which must
// name the exact same strings — one source instead of two copies.
export const WATCH_BAR_MEDIA_KEYS: Record<WatchBarMedia, string> = {
  audio: "drplay_watch_bar_audio",
  video: "drplay_watch_bar_video",
};

export const WATCH_BAR_LOCATION_KEYS: Record<WatchBarLocation, string> = {
  recentFiles: "drplay_watch_bar_recent_files",
  recentlyAdded: "drplay_watch_bar_recently_added",
  myDrive: "drplay_watch_bar_my_drive",
  liked: "drplay_watch_bar_liked",
};

export const RESUME_PLAYBACK_KEY = "drplay_resume_from_last_position";

// Forwarded by the `storage` listener below: a change to any of OUR keys is a
// reason to re-render a view, every other key is not.
const DISPLAY_SETTINGS_KEYS: readonly string[] = [
  ...Object.values(WATCH_BAR_MEDIA_KEYS),
  ...Object.values(WATCH_BAR_LOCATION_KEYS),
  RESUME_PLAYBACK_KEY,
];

/**
 * Fired in THIS window by every setter. The DOM `storage` event never fires for
 * a same-window write, so without it a toggle flipped in Settings would keep the
 * already-mounted library view showing the old value until a reload.
 */
export const DISPLAY_SETTINGS_CHANGED_EVENT = "display-settings-changed";

const LOG_SOURCE = "displaySettings";

// Reader mirrors isMetadataFetchEnabled (metadata/settings.ts): missing/blocked
// key (first launch) defaults to ON; only the literal 'true' means ON, any other
// stored value ('false'/corrupt 'yes') means OFF. The read goes through
// safeLocalStorageGet (SSOT): a blocked storage (SecurityError) is LOGGED
// instead of swallowed and returns null, which falls back to the first-launch
// default exactly like a missing key.
function readToggle(key: string, label: string): boolean {
  const saved = safeLocalStorageGet(key, label, LOG_SOURCE);
  return saved === null ? true : saved === "true";
}

// Same-window notification for an OPEN view. Guarded like the subscribe helpers
// below so a window-less runtime (SSR) simply skips it instead of throwing.
function dispatchDisplaySettingsChanged(): void {
  if (
    typeof window === "undefined" ||
    typeof window.dispatchEvent !== "function"
  ) {
    return;
  }
  window.dispatchEvent(new Event(DISPLAY_SETTINGS_CHANGED_EVENT));
}

function writeToggle(key: string, value: boolean, label: string): void {
  safeLocalStorageSet(key, String(value), label, LOG_SOURCE);
  dispatchDisplaySettingsChanged();
}

export function isWatchBarMediaVisible(media: WatchBarMedia): boolean {
  return readToggle(WATCH_BAR_MEDIA_KEYS[media], "watch-bar-media-read");
}

export function setWatchBarMediaVisible(
  media: WatchBarMedia,
  visible: boolean,
): void {
  writeToggle(WATCH_BAR_MEDIA_KEYS[media], visible, "watch-bar-media-write");
}

export function isWatchBarLocationVisible(location: WatchBarLocation): boolean {
  return readToggle(
    WATCH_BAR_LOCATION_KEYS[location],
    "watch-bar-location-read",
  );
}

export function setWatchBarLocationVisible(
  location: WatchBarLocation,
  visible: boolean,
): void {
  writeToggle(
    WATCH_BAR_LOCATION_KEYS[location],
    visible,
    "watch-bar-location-write",
  );
}

export function isResumePlaybackEnabled(): boolean {
  return readToggle(RESUME_PLAYBACK_KEY, "resume-playback-read");
}

export function setResumePlaybackEnabled(enabled: boolean): void {
  writeToggle(RESUME_PLAYBACK_KEY, enabled, "resume-playback-write");
}

/**
 * Subscribes a view to BOTH ways a display setting can change:
 *
 * 1. the same-window `DISPLAY_SETTINGS_CHANGED_EVENT` dispatched by the setters
 *    (this window wrote it), and
 * 2. the DOM `storage` event, which fires in every OTHER window/tab of the
 *    origin when one of these keys is written.
 *
 * Only OUR seven keys (six watch-bar + resume) are forwarded —
 * `localStorage.clear()` reports `key === null` (a logout/reset path, not a
 * toggle change) and is ignored, exactly like subscribeMetadataFetchEnabled.
 *
 * Returns the disposer, which callers MUST run (effect cleanup): both listeners
 * are bound to `window` and would otherwise outlive the component. A window-less
 * runtime (SSR) yields a no-op disposer.
 */
export function subscribeDisplaySettings(listener: () => void): () => void {
  if (
    typeof window === "undefined" ||
    typeof window.addEventListener !== "function"
  ) {
    return () => {
      // Nothing was bound: no disposer work to do.
    };
  }
  const handleStorage = (event: StorageEvent): void => {
    if (event.key === null || !DISPLAY_SETTINGS_KEYS.includes(event.key)) {
      return;
    }
    listener();
  };
  window.addEventListener(DISPLAY_SETTINGS_CHANGED_EVENT, listener);
  window.addEventListener("storage", handleStorage);
  return () => {
    window.removeEventListener(DISPLAY_SETTINGS_CHANGED_EVENT, listener);
    window.removeEventListener("storage", handleStorage);
  };
}
