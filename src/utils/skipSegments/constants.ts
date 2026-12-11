/**
 * Shortest segment worth storing or auto-skipping. Below this, the seek itself
 * (and the audible glitch around it) costs more than the content it skips.
 */
export const MIN_SEGMENT_SECONDS = 0.5;

/**
 * Largest forward playhead delta that still counts as NATURAL playback
 * progression between two ticks. A `timeupdate` tick is ~250ms, so 2s leaves
 * ample slack for a stalled event loop or a throttled background tab, while
 * still being far shorter than a purposeful seek.
 */
export const AUTO_SKIP_MAX_JUMP_SECONDS = 2;

/** Milliseconds in a second: the precision every boundary value is snapped to. */
export const MILLISECONDS_PER_SECOND = 1000;

/**
 * Float tolerance for "the end is at the duration". Media durations arrive with
 * accumulated float error, so an exact `<=` comparison rejects ranges that are
 * legitimately at the end of the track.
 */
export const DURATION_TOLERANCE_SECONDS = 0.001;

/**
 * Never auto-seek to a point this close to the track end. Seeking there would
 * race the player's own `ended` transition and can leave the UI on a track that
 * already finished; letting `ended` handle it is both simpler and correct.
 */
export const END_GUARD_SECONDS = 0.05;
