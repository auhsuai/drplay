import { getWatchPositions } from "./history";
import { captureError } from "./errorLog";

/**
 * How close to the end of a file counts as "finished". A stored playhead inside
 * this window is dropped instead of resumed: a track watched down to its last
 * seconds is over, and starting 2s before the end just replays the tail — the
 * user expects the file to start over. There is no shared constant for this
 * (the skip-segment and session-restore code use their own windows), so the
 * guard lives here as the single value for watch-position resume.
 */
export const WATCH_RESUME_END_GUARD_SEC = 5;

const LOG_SOURCE = "watchResume";

/**
 * Decide whether a stored playhead is usable as an engine start time.
 *
 * - A missing, non-finite or non-positive position is not a resume point.
 * - With a trusted duration, a position inside the last
 *   {@link WATCH_RESUME_END_GUARD_SEC} seconds is treated as "already finished"
 *   and dropped.
 * - A missing/non-finite/non-positive duration cannot prove the position is
 *   near the end, so the position is kept as-is (the engine clamps it).
 */
export function resolveWatchResumeStart(
  position?: number,
  duration?: number,
): number | undefined {
  if (position === undefined || !Number.isFinite(position) || position <= 0) {
    return undefined;
  }
  if (duration !== undefined && Number.isFinite(duration) && duration > 0) {
    if (position >= duration - WATCH_RESUME_END_GUARD_SEC) return undefined;
  }
  return position;
}

function classifyWatchResumeError(err: unknown): string {
  return err instanceof Error ? err.name : "unknown";
}

/**
 * The playhead to resume `trackId` from, or undefined to start at the beginning.
 *
 * Reads through the existing bulk `getWatchPositions` (one IDB round trip for a
 * single id) so the stored-playhead read path stays single-sourced. Never
 * throws: a failed read is logged and behaves like "no stored position", so a
 * resume preference can never block playback.
 */
export async function getWatchResumeStart(
  trackId: string,
): Promise<number | undefined> {
  if (trackId === "") return undefined;
  try {
    const positions = await getWatchPositions([trackId]);
    const entry = positions.get(trackId);
    if (entry === undefined) return undefined;
    return resolveWatchResumeStart(entry.watchPosition, entry.watchDuration);
  } catch (e: unknown) {
    // getWatchPositions already logs+swallows its own failures; this guards an
    // unexpected throw (broken mock/runtime) so playback still starts.
    await captureError({
      level: "warn",
      source: LOG_SOURCE,
      message: `watch-resume-read-failed:${classifyWatchResumeError(e)}`,
    });
    return undefined;
  }
}
