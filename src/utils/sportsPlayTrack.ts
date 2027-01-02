import type { Track } from "../types";

/** App-level bridge event: play this track through the normal player path. */
export const SPORTS_PLAY_TRACK_EVENT = "drplay:sports-play-track";

export interface SportsPlayTrackDetail {
  track: Track;
}

export function requestSportsPlayTrack(track: Track): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<SportsPlayTrackDetail>(SPORTS_PLAY_TRACK_EVENT, {
      detail: { track },
    }),
  );
}
