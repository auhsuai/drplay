import { safeLocalStorageGet, safeLocalStorageSet } from "../storageKeys";

/**
 * The metadata-fetch toggle key. Exported (instead of a module-private literal)
 * so the sync settings allowlist (`utils/sync/syncSettings`) names the exact
 * same string — one source instead of two copies.
 */
export const METADATA_FETCH_STORAGE_KEY = "drplay_metadata_fetch_enabled";
export const METADATA_FETCH_CHANGED_EVENT =
  "drplay-metadata-fetch-enabled-changed";

// Reader mirrors loadMinimizeToTrayState (appUiState): missing/blocked key
// (first launch) defaults to fetching ENABLED; only the literal 'true' means
// enabled, any other stored value ('false'/corrupt) means disabled. The read
// goes through safeLocalStorageGet (SSOT, same pattern as sidebarState): a
// blocked storage (SecurityError) is LOGGED instead of swallowed and returns
// null, which falls back to the first-launch default exactly like a missing
// key.
export function isMetadataFetchEnabled(): boolean {
  const saved = safeLocalStorageGet(
    METADATA_FETCH_STORAGE_KEY,
    "metadata-fetch-read",
    "metadataSettings",
  );
  return saved === null ? true : saved === "true";
}

export function setMetadataFetchEnabled(enabled: boolean): void {
  safeLocalStorageSet(
    METADATA_FETCH_STORAGE_KEY,
    String(enabled),
    "metadata-fetch-write",
    "metadataSettings",
  );
  // Same-window subscriber signal (the DOM storage event only fires in OTHER
  // windows). A missing window (SSR/tests) is simply a no-op.
  if (
    typeof window !== "undefined" &&
    typeof window.dispatchEvent === "function"
  ) {
    window.dispatchEvent(new Event(METADATA_FETCH_CHANGED_EVENT));
  }
}

/**
 * Subscribes to CROSS-WINDOW changes of the metadata-fetch toggle (C18).
 *
 * The value lives in localStorage and is read at fetch time, so a mounted card
 * only notices a new value when something re-runs its fetch. The DOM `storage`
 * event is that signal: it fires in every OTHER window/tab of the origin when
 * this key is written (a same-window write never fires it).
 *
 * Only `event.key === STORAGE_KEY` is forwarded — `localStorage.clear()` reports
 * `key === null` (a logout/reset path, not a toggle change) and is ignored.
 *
 * Returns the disposer, which callers MUST run (effect cleanup): the listener is
 * bound to `window` and would otherwise outlive the component. A window-less
 * runtime (SSR) yields a no-op disposer, like the safeLocalStorage* helpers.
 */
export function subscribeMetadataFetchEnabled(
  listener: () => void,
): () => void {
  if (
    typeof window === "undefined" ||
    typeof window.addEventListener !== "function"
  ) {
    return () => {
      // Nothing was bound: no disposer work to do.
    };
  }
  const handleStorage = (event: StorageEvent): void => {
    if (event.key !== METADATA_FETCH_STORAGE_KEY) return;
    listener();
  };
  const handleLocalChange = (): void => {
    listener();
  };
  window.addEventListener("storage", handleStorage);
  window.addEventListener(METADATA_FETCH_CHANGED_EVENT, handleLocalChange);
  return () => {
    window.removeEventListener("storage", handleStorage);
    window.removeEventListener(METADATA_FETCH_CHANGED_EVENT, handleLocalChange);
  };
}
