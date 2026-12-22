/**
 * Display-only duration policy shared by every total-duration read-out
 * (PlayerBar/NowPlaying SeekBar, VideoTimeDisplay, PiP, SMTC).
 *
 * mpv's `duration` is an estimate that can move by 1-2s while the demuxer is
 * still settling. The engine keeps the raw value for seek/EOF/session; this
 * policy only decides what the UI shows: an anchor (restoreDuration/metadata)
 * wins until the engine either corrects it by a large delta or stays
 * consistent for a short stability window.
 */
export const DISPLAY_DURATION_LARGE_DELTA_SECONDS = 3;
export const DISPLAY_DURATION_STABILITY_MS = 1000;

export interface DisplayDurationState {
  trackId: string | null;
  /** Trusted total currently displayed (0 = unknown). */
  value: number;
  /** Engine reading waiting out the stability window (0 = none). */
  pending: number;
  pendingSinceMs: number;
}

function positiveOrZero(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

export function createDisplayDuration(
  trackId: string | null,
  anchorDuration: number,
): DisplayDurationState {
  return {
    trackId,
    value: positiveOrZero(anchorDuration),
    pending: 0,
    pendingSinceMs: 0,
  };
}

/**
 * Reset the policy when the UI moves to another track. Same-track calls return
 * the state untouched so a late metadata update cannot reset a settled total.
 */
export function syncDisplayDuration(
  state: DisplayDurationState,
  trackId: string | null,
  anchorDuration: number,
): DisplayDurationState {
  return state.trackId === trackId
    ? state
    : createDisplayDuration(trackId, anchorDuration);
}

/**
 * Feed one matching-track engine duration reading. 0 / non-finite readings are
 * ignored so they never erase the anchor or previous total (audit #9).
 */
export function applyEngineDuration(
  state: DisplayDurationState,
  engineDuration: number,
  nowMs: number,
): DisplayDurationState {
  if (!Number.isFinite(engineDuration) || engineDuration <= 0) return state;

  if (state.value <= 0) {
    // No trusted anchor yet: the first matching engine reading is the best
    // total we have and becomes the baseline for later smoothing.
    return { ...state, value: engineDuration, pending: 0, pendingSinceMs: 0 };
  }

  if (engineDuration === state.value) {
    return state.pending === 0
      ? state
      : { ...state, pending: 0, pendingSinceMs: 0 };
  }

  if (
    Math.abs(engineDuration - state.value) >=
    DISPLAY_DURATION_LARGE_DELTA_SECONDS
  ) {
    // A large delta is a genuine correction, not a transient estimate: accept
    // it immediately.
    return { ...state, value: engineDuration, pending: 0, pendingSinceMs: 0 };
  }

  // Small delta: hold the current total until the SAME reading has stayed
  // consistent for the stability window.
  const sinceMs =
    state.pending === engineDuration ? state.pendingSinceMs : nowMs;
  if (nowMs - sinceMs >= DISPLAY_DURATION_STABILITY_MS) {
    return { ...state, value: engineDuration, pending: 0, pendingSinceMs: 0 };
  }
  return { ...state, pending: engineDuration, pendingSinceMs: sinceMs };
}
