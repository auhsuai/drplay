import { useEffect, useState, useLayoutEffect } from "react";
import { captureError } from "../utils/errorLog";
import { syncWindowBackdropColor } from "../lib/windowBackdrop";
import { THEME_CHANGED_EVENT, THEME_STORAGE_KEY } from "../utils/themeKeys";

export type ThemeType = "light" | "dark" | "system";

function isThemeType(value: unknown): value is ThemeType {
  return value === "light" || value === "dark" || value === "system";
}

function readStoredTheme(): ThemeType {
  try {
    const v = localStorage.getItem(THEME_STORAGE_KEY);
    return isThemeType(v) ? v : "system";
  } catch {
    return "system";
  }
}

function resolveThemeClass(theme: ThemeType): "light" | "dark" {
  if (theme === "dark") return "dark";
  if (theme === "light") return "light";
  return window.matchMedia("(prefers-color-scheme: dark)").matches
    ? "dark"
    : "light";
}

function applyThemeClass(theme: ThemeType): void {
  const root = window.document.documentElement;
  root.classList.remove("light", "dark");
  root.classList.add(resolveThemeClass(theme));
}

// Pre-mount bootstrap for main.tsx: apply the persisted theme class BEFORE
// createRoot's first commit. The hook below applies it in useLayoutEffect,
// which only runs AFTER the first commit — and lazy chunks/Suspense postpone
// that commit, leaving the light App.css background painted in the meantime.
// Shares read/resolve logic with the hook (single source, no duplication).
export function applyStoredTheme(): ThemeType {
  const theme = readStoredTheme();
  applyThemeClass(theme);
  return theme;
}

/**
 * Subscribes to BOTH ways the stored theme can change behind the hook's back:
 *
 * 1. the same-window `THEME_CHANGED_EVENT`, dispatched by
 *    `utils/sync/syncSettings#applySyncedSettings` after it writes a theme that
 *    came from the cloud, and
 * 2. the DOM `storage` event, which fires in every OTHER window/tab of the
 *    origin (same contract as `subscribeDisplaySettings`).
 *
 * Only `THEME_STORAGE_KEY` is forwarded — `localStorage.clear()` reports
 * `key === null` (a logout/reset path) and is ignored.
 *
 * Returns the disposer, which callers MUST run (effect cleanup). A window-less
 * runtime (SSR) yields a no-op disposer.
 */
function subscribeThemeChanges(listener: () => void): () => void {
  if (
    typeof window === "undefined" ||
    typeof window.addEventListener !== "function"
  ) {
    return () => {
      // Nothing was bound: no disposer work to do.
    };
  }
  const handleStorage = (event: StorageEvent): void => {
    if (event.key !== THEME_STORAGE_KEY) return;
    listener();
  };
  window.addEventListener(THEME_CHANGED_EVENT, listener);
  window.addEventListener("storage", handleStorage);
  return () => {
    window.removeEventListener(THEME_CHANGED_EVENT, listener);
    window.removeEventListener("storage", handleStorage);
  };
}

export const useTheme = () => {
  // Lazy initializer: read the stored theme on first render so the apply
  // effect below already sees the right value (no FOUC after first paint).
  const [theme, setTheme] = useState<ThemeType>(readStoredTheme);

  // Apply Theme. useLayoutEffect (not useEffect): the class must land before
  // the first paint or dark-mode users see a white flash (App.css defaults to
  // #ffffff until .dark is set). React docs: useLayoutEffect "fires before the
  // browser repaints"; useEffect "can result in visual flickering".
  useLayoutEffect(() => {
    applyThemeClass(theme);
    syncWindowBackdropColor();

    const mediaQuery = window.matchMedia("(prefers-color-scheme: dark)");
    const handleChange = () => {
      if (theme === "system") {
        applyThemeClass(theme);
        syncWindowBackdropColor();
      }
    };
    mediaQuery.addEventListener("change", handleChange);
    return () => {
      mediaQuery.removeEventListener("change", handleChange);
    };
  }, [theme]);

  // External writes (a synced theme, another window): re-read the stored value
  // and let the effect above apply it. Without this a theme pulled from the
  // cloud would only take effect after a reload.
  useEffect(
    () =>
      subscribeThemeChanges(() => {
        setTheme(readStoredTheme());
      }),
    [],
  );

  const changeTheme = (newTheme: ThemeType) => {
    setTheme(newTheme);
    try {
      localStorage.setItem(THEME_STORAGE_KEY, newTheme);
    } catch {
      void captureError({
        level: "warn",
        source: "useTheme",
        message: "theme-write-failed",
      });
    }
  };

  return { theme, setTheme: changeTheme };
};
