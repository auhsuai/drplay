import { useEffect, useState } from "react";

import {
  isDateColumnVisible,
  isResumePlaybackEnabled,
  subscribeDisplaySettings,
} from "../utils/displaySettings";
import type { DateColumnPosition } from "../utils/displaySettings";

/**
 * Live read of one display preference: the initial value comes straight from
 * localStorage, and every change (same window via the setters' custom event,
 * other windows via the `storage` event) re-reads it into React state. That is
 * what lets an already-mounted library view follow a toggle flipped in Settings
 * without a restart. No local copy is kept anywhere else — storage stays the
 * single source of truth.
 */
export function useDateColumnVisible(position: DateColumnPosition): boolean {
  const [visible, setVisible] = useState(() => isDateColumnVisible(position));

  useEffect(() => {
    // Re-read on mount and when `position` changes: the state initializer only
    // ran for the first render, so a switched position would otherwise keep the
    // previous column's value.
    const refresh = (): void => {
      setVisible(isDateColumnVisible(position));
    };
    refresh();
    return subscribeDisplaySettings(refresh);
  }, [position]);

  return visible;
}

export function useResumePlaybackEnabled(): boolean {
  const [enabled, setEnabled] = useState(isResumePlaybackEnabled);

  useEffect(() => {
    const refresh = (): void => {
      setEnabled(isResumePlaybackEnabled());
    };
    refresh();
    return subscribeDisplaySettings(refresh);
  }, []);

  return enabled;
}
