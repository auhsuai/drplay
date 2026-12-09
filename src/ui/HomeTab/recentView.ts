import type { Track } from "../../types";

/**
 * A Track as displayed by the Home full views (FullRecentView), optionally
 * carrying a real view date in epoch milliseconds:
 * - Recent Files source: the last-played timestamp (RecentTrackRow.createdAt).
 * - Recently Added source: the Drive file's modifiedTime.
 *
 * And, for Recent Files only, the last flushed playhead:
 * - `watchPosition` / `watchDuration`: seconds at the last save, used to draw
 *   the card's thin cyan top bar (`watchPosition / watchDuration`). Both are
 *   overwritten on every save, never accumulated.
 *
 * Narrowly scoped view model — deliberately NOT a field on core Track, which
 * is persisted verbatim in db.recentTracks/db.playCounts (adding a field there
 * would leak view concerns into every persisted session). Absent viewDate
 * means "no real date known" — sorting falls back to array order and the date
 * cell shows "—". Absent watch fields mean "no usable position" — no bar.
 */
export type RecentItem = Track & {
  viewDate?: number | undefined;
  watchPosition?: number | undefined;
  watchDuration?: number | undefined;
};

/**
 * Convert a view-layer RecentItem into a bare playback Track by stripping
 * ONLY the view-only fields — viewDate plus the two watch fields
 * (rest-destructure; every other field passes through untouched). This is the
 * playback boundary: FullRecentView hands the result to onPlay, so the
 * view-only timestamp/position can never reach the in-memory queue or the
 * verbatim-persisted history rows (recentTracks/playCounts). Returns a new
 * object; the input RecentItem is never mutated.
 */
export function toPlaybackTrack(item: RecentItem): Track {
  // The underscore-prefixed rest siblings ARE the strip; the bindings are
  // unused by design (rest-destructure removal, not a value read). One line on
  // purpose: the eslint-disable-next-line applies to the statement it precedes.
  // prettier-ignore
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { viewDate: _viewDate, watchPosition: _watchPosition, watchDuration: _watchDuration, ...track } = item;
  return track;
}

/**
 * The name Recent rows are searched and sorted by: the full Drive filename
 * (originalName, extension included) when present and non-empty, falling
 * back to the listing title otherwise. Must stay in sync with SongCard's
 * displayed name so what the user sees is what matches the query.
 */
export function recentDisplayName(item: RecentItem): string {
  return item.originalName !== undefined && item.originalName !== ""
    ? item.originalName
    : item.title;
}

/**
 * The card's watch-bar fill percentage, or undefined when there is nothing
 * meaningful to draw.
 *
 * Returns undefined (no bar) when either side is missing or invalid, and for a
 * position of 0 — an empty bar is visual noise, not information. A 100% value
 * requires a real duration: a missing/zero duration means "unknown", never
 * "finished". The result is clamped so a stale position longer than the
 * current duration cannot overflow the card.
 */
export function watchProgressPercent(
  watchPosition: number | undefined,
  watchDuration: number | undefined,
): number | undefined {
  if (watchPosition === undefined || watchDuration === undefined) {
    return undefined;
  }
  if (
    !Number.isFinite(watchPosition) ||
    !Number.isFinite(watchDuration) ||
    watchPosition <= 0 ||
    watchDuration <= 0
  ) {
    return undefined;
  }
  const percent = (watchPosition / watchDuration) * 100;
  return Math.min(100, Math.max(0, percent));
}
