import { useMemo } from "react";
import {
  useWatchBarLocationVisible,
  useWatchBarMediaVisible,
} from "../../../hooks/useDisplaySettings";
import { useWatchPositions } from "../../../hooks/useWatchPositions";
import type { WatchBarLocation } from "../../../utils/displaySettings";
import type { WatchPosition } from "../../../utils/history";
import { classifyMediaKind, MEDIA_KIND_VIDEO } from "../../../utils/mediaKind";
import { watchProgressPercent } from "../../HomeTab/recentView";

/** One visible row: its id (the history key) and the name the bar classifies. */
export interface WatchBarEntry {
  id: string;
  name: string;
}

/**
 * The three independent gates the bar sits behind:
 * - `locationVisible`: this view's own "show the watched bar here" toggle,
 * - `audioVisible` / `videoVisible`: the per-media-kind toggles.
 */
export type WatchBarGates = {
  audioVisible: boolean;
  videoVisible: boolean;
  locationVisible: boolean;
};

/**
 * Pure gate + ratio math: id → fill percentage for the rows that may show a
 * bar. Kept pure so the decision table is testable without IDB or React.
 *
 * A row is skipped when this view is off, when its media kind's toggle is off,
 * when it has no stored position, or when the position is not drawable. Media
 * kind reuses `classifyMediaKind` (the same allowlist the player uses) — no
 * second, drifting definition. The percentage itself is ALWAYS
 * `watchProgressPercent` (single formula, including its clamp/invalid rules).
 */
export function buildWatchBarProgress(
  entries: readonly WatchBarEntry[],
  positions: ReadonlyMap<string, WatchPosition>,
  gates: WatchBarGates,
): ReadonlyMap<string, number> {
  const progress = new Map<string, number>();
  if (!gates.locationVisible) return progress;

  for (const entry of entries) {
    const position = positions.get(entry.id);
    if (position === undefined) continue;

    const isVideo = classifyMediaKind(entry.name) === MEDIA_KIND_VIDEO;
    if (isVideo ? !gates.videoVisible : !gates.audioVisible) continue;

    const percent = watchProgressPercent(
      position.watchPosition,
      position.watchDuration,
    );
    if (percent === undefined) continue;

    progress.set(entry.id, percent);
  }
  return progress;
}

/**
 * Per-row watch-bar percentages for one library view: one bulk position read
 * for the whole list, gated by the live display settings.
 *
 * The view only supplies its location and its entries; it never reads
 * localStorage, never classifies media and never computes a percentage itself.
 */
export function useWatchBarProgress(
  location: WatchBarLocation,
  entries: readonly WatchBarEntry[],
): ReadonlyMap<string, number> {
  // Stable id list for the hook's signature: `entries` may be a new array each
  // render while describing the same rows.
  const ids = useMemo(() => entries.map((entry) => entry.id), [entries]);
  const positions = useWatchPositions(ids);
  const audioVisible = useWatchBarMediaVisible("audio");
  const videoVisible = useWatchBarMediaVisible("video");
  const locationVisible = useWatchBarLocationVisible(location);

  return useMemo(
    () =>
      buildWatchBarProgress(entries, positions, {
        audioVisible,
        videoVisible,
        locationVisible,
      }),
    [entries, positions, audioVisible, videoVisible, locationVisible],
  );
}
