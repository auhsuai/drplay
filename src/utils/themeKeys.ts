/**
 * The theme preference key and the same-window "theme changed" event.
 *
 * They live in a module of their OWN rather than in `hooks/useTheme` so the sync
 * layer (`utils/sync/syncSettings`) can write the key and dispatch the event
 * without a `utils → hooks` import edge (and without dragging React into a pure
 * util module). `useTheme` imports these, so the string exists exactly once.
 */

/** localStorage key holding "light" | "dark" | "system". */
export const THEME_STORAGE_KEY = "drplay_theme";

/**
 * Fired in THIS window when the stored theme is replaced from outside the hook
 * (today: a setting pulled from the cloud by `applySyncedSettings`).
 *
 * The DOM `storage` event cannot serve that purpose: it never fires in the
 * window that performed the write (MDN Window: storage event), so a synced
 * theme would only take effect after a reload.
 */
export const THEME_CHANGED_EVENT = "drplay-theme-changed";
