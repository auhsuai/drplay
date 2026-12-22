import { useEffect, useRef, useState } from "react";
import type { SearchMode } from "../../../../hooks/useDriveSearch";
import { prefersReducedMotion } from "../prefersReducedMotion";

const TEMP_MODE_HOLD_MS = 1400;
const TEMP_MODE_FADE_MS = 150;

export interface TempSearchMode {
  readonly mode: SearchMode;
  readonly phase: "visible" | "fading";
  readonly reducedMotion: boolean;
  readonly tick: number;
}

/**
 * Brief gear-button feedback for a search-mode change: show the new mode icon,
 * hold, then fade back. Rapid mode changes clear the old timers.
 */
export function useTempSearchMode(
  searchMode: SearchMode | undefined,
): TempSearchMode | null {
  const [tempMode, setTempMode] = useState<TempSearchMode | null>(null);
  const previousSearchModeRef = useRef<SearchMode | undefined>(searchMode);

  // Ctrl+D and the panel radios both change the searchMode prop. Mirror that
  // change as a short gear-button feedback: show the new mode icon at once,
  // hold ~1.4 s, then fade back over 150 ms. Re-running on the next mode change
  // clears the old timers, so rapid presses switch straight to the newest icon
  // with no flicker back to the gear and no queued animations.
  useEffect(() => {
    if (searchMode === undefined) {
      previousSearchModeRef.current = undefined;
      return;
    }
    const previous = previousSearchModeRef.current;
    previousSearchModeRef.current = searchMode;
    if (previous === undefined || previous === searchMode) return;

    const reducedMotion = prefersReducedMotion();
    setTempMode((prev) => ({
      mode: searchMode,
      phase: "visible",
      reducedMotion,
      tick: (prev?.tick ?? 0) + 1,
    }));

    let fadeTimer: ReturnType<typeof setTimeout> | null = null;
    const holdTimer = setTimeout(() => {
      setTempMode((prev) =>
        prev === null ? null : { ...prev, phase: "fading" },
      );
      fadeTimer = setTimeout(() => {
        setTempMode(null);
      }, TEMP_MODE_FADE_MS);
    }, TEMP_MODE_HOLD_MS);
    return () => {
      clearTimeout(holdTimer);
      if (fadeTimer !== null) clearTimeout(fadeTimer);
    };
  }, [searchMode]);

  return tempMode;
}
