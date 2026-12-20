import type { Track } from "../../types";

export interface PlayCountEntry {
  track: Track;
  count: number;
}

export interface FolderVisitEntry {
  id: string;
  name: string;
  count: number;
  lastVisited: number;
}

/**
 * A recently-played track plus the timestamp of its last play (epoch ms).
 * `viewDate` feeds FullRecentView's real-date sorting/display; it is the
 * RecentTrackRow.createdAt that getRecentlyPlayed() discards when mapping
 * rows down to bare Tracks.
 */
export interface RecentPlayedEntry {
  track: Track;
  createdAt: number;
  /**
   * Last flushed playhead (seconds) for this file, and the duration at that
   * same flush — the Recent Files card draws its top watch bar from the ratio.
   * Absent until the tracker has written one (or for rows older than the
   * feature). View-only: `recentView.toPlaybackTrack` strips both before a
   * track reaches the queue.
   */
  watchPosition?: number | undefined;
  watchDuration?: number | undefined;
}

/**
 * The stored playhead of one file, as the library views feed into the card's
 * top watch bar: the position (seconds) at the last flush and the duration at
 * that same flush.
 */
export interface WatchPosition {
  watchPosition: number;
  watchDuration: number;
}
