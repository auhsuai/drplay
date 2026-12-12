import { useEffect, useState } from "react";

import {
  isResumePlaybackEnabled,
  isWatchBarLocationVisible,
  isWatchBarMediaVisible,
  subscribeDisplaySettings,
} from "../utils/displaySettings";
import type { WatchBarLocation, WatchBarMedia } from "../utils/displaySettings";

/**
 * Live read of one display preference: the initial value comes straight from
 * localStorage, and every change (same window via the setters' custom event,
 * other windows via the `storage` event) re-reads it into React state. That is
 * what lets an already-mounted library view follow a toggle flipped in Settings
 * without a restart. No local copy is kept anywhere else — storage stays the
 * single source of truth.
 */
export function useWatchBarMediaVisible(media: WatchBarMedia): boolean {
  const [visible, setVisible] = useState(() => isWatchBarMediaVisible(media));

  useEffect(() => {
    // Re-read on mount and when `media` changes: the state initializer only
    // ran for the first render, so a switched media kind would otherwise keep
    // the previous value.
    const refresh = (): void => {
      setVisible(isWatchBarMediaVisible(media));
    };
    refresh();
    return subscribeDisplaySettings(refresh);
  }, [media]);

  return visible;
}

export function useWatchBarLocationVisible(
  location: WatchBarLocation,
): boolean {
  const [visible, setVisible] = useState(() =>
    isWatchBarLocationVisible(location),
  );

  useEffect(() => {
    // Same re-read contract as the media hook: a switched `location` must not
    // keep the previous view's value.
    const refresh = (): void => {
      setVisible(isWatchBarLocationVisible(location));
    };
    refresh();
    return subscribeDisplaySettings(refresh);
  }, [location]);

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
