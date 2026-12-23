import { invoke } from "@tauri-apps/api/core";
import { captureError } from "../utils/errorLog";

/** Window-only native background color (theme `--player-bg-solid`). */
export const SET_VIDEO_BACKDROP_COLOR_COMMAND = "set_video_backdrop_color";
const LOGGER_SOURCE = "windowBackdrop";
const THEME_BG_VAR = "--player-bg-solid";

/**
 * Read the computed theme background token from the body (`.dark body`
 * overrides `--player-bg-solid` there; the html element only has the light
 * value). Returns null outside a DOM / when the token is unset.
 */
export function readThemeBackdropColor(): string | null {
  if (typeof document === "undefined") return null;
  const body = document.body as HTMLElement | null;
  if (body === null) return null;
  const parsed = getComputedStyle(body)
    .getPropertyValue(THEME_BG_VAR)
    .trim();
  return parsed.length > 0 ? parsed : null;
}

/**
 * Push the current theme background to the native main window so the area
 * uncovered by the sliding Now Playing panel is opaque theme color instead of
 * the black window erase brush. Fire-and-forget: a failure must never block
 * the UI. Called on startup, theme change, system scheme change and when Now
 * Playing opens.
 */
export function syncWindowBackdropColor(): void {
  const color = readThemeBackdropColor();
  if (color === null) return;
  void invoke(SET_VIDEO_BACKDROP_COLOR_COMMAND, { color }).catch(
    (e: unknown) => {
      // Quiet outside Tauri (unit tests / plain browser); real app failures
      // are recorded with context.
      if (
        typeof window !== "undefined" &&
        "__TAURI_INTERNALS__" in window
      ) {
        void captureError({
          level: "warn",
          source: LOGGER_SOURCE,
          message: `backdrop-color-failed: ${color} / ${e instanceof Error ? e.message : String(e)}`,
          kind: "window-backdrop-color-failed",
        });
      }
    },
  );
}
