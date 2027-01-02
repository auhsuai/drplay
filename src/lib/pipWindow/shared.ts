import { captureError } from "../../utils/errorLog";

export const PIP_WINDOW_LABEL = "pip";

export const PIP_EVENTS = {
  ready: "pip-ready",
  requestReady: "pip-request-ready",
  state: "pip-state",
  action: "pip-action",
  owner: "pip-owner",
  ownerAck: "pip-owner-ack",
  release: "pip-release",
  releaseAck: "pip-release-ack",
  closeRequested: "pip-close-requested",
  refreshSurface: "pip-surface-refresh",
} as const;

const LOGGER_SOURCE = "pipWindow";
export const PIP_READY_TIMEOUT_MS = 6_000;
export const PIP_ACK_TIMEOUT_MS = 1_200;
export const PIP_CLOSE_VERIFY_MS = 250;
export const PIP_CLOSE_ATTEMPTS = 2;

export type PipOwner = "main" | "pip";

export type PipActionName =
  | "togglePlay"
  | "prev"
  | "next"
  | "seek"
  | "setVolume"
  | "toggleMute"
  | "retry"
  | "return"
  /** Hand the video back and disappear WITHOUT bringing the app forward. */
  | "closePip"
  /** Jump over the segment the manual-mode prompt is offering. */
  | "skipSegment"
  /** Dismiss the offered prompt without skipping. */
  | "dismissSkip"
  /** Leave PiP and jump to the match's source list (sports error screen). */
  | "changeSource";

export interface PipWindowOptions {
  width?: number;
  height?: number;
}

export interface PipActionEvent {
  action?: string;
  payload?: unknown;
}

/**
 * One buffered segment, as PLAIN data.
 *
 * Why not ship the engine's `TimeRanges` directly: `AudioController.getBuffered`
 * returns an object whose `start`/`end` are closures (see `toTimeRanges` in
 * mpvProtocol.ts). Closures are not structured-cloneable, so Tauri's IPC would
 * drop or corrupt them. The main window therefore flattens the ranges once and
 * the PiP window only ever sees `{start,end}` numbers.
 */
export interface BufferedRangePayload {
  start: number;
  end: number;
}

/**
 * A skip segment, flattened for IPC: no `scope`, no `createdAt`/`updatedAt`, no
 * tombstone — the PiP window only PAINTS a band and OFFERS a prompt, it never
 * resolves which segments apply to a track.
 *
 * Why flatten at all (same reason as `BufferedRangePayload` above): the store's
 * `ActiveSkipSegment` is a persistence row plus a `scope` discriminated union.
 * Shipping the row verbatim would put fields on the wire that the PiP document
 * has no way to interpret, and would tie the IPC contract to the storage shape —
 * a later schema change would then silently reshape every publish. The PiP
 * window needs four numbers/strings to draw, so that is what crosses.
 */
export interface PipSkipSegment {
  id: string;
  start: number;
  end: number;
  /** `SkipCategory`, kept as a plain string across the wire. */
  category: string;
}

/**
 * One CHAPTER of the playing file, flattened for IPC.
 *
 * Why this shape (and why `kind` is nullable):
 * - `start`/`end` are the band's geometry, `title` is the hover read-out's text,
 *   `kind` names the colour. Those are the only three facts the PiP rail uses.
 * - Classification evidence (`score`, `reason`) and the track `duration` stay in
 *   the main window: the PiP document has no classifier to re-run and nothing to
 *   compare a position against, so shipping them would be wire weight with no
 *   consumer (same reasoning as `PipSkipSegment`).
 * - `kind: null` is PUBLISHED, unlike the initial "classified-only" design. The
 *   tooltip is a positional read-out ("what is at 04:23"), not a skip
 *   affordance, so a main-content chapter must still be NAMED there — the same
 *   split the main window already makes (paint from `kind`, name from any
 *   chapter). Sending two arrays instead would let the painted bands and the
 *   named chapters drift apart at exactly the moment that matters (a hover over
 *   a band), which is why `ClassifiedChapter` is one list too.
 *
 * A `null` kind therefore means "name it, never paint it" — the PiP rail keeps
 * making that decision from the value, because it paints and reads out from the
 * SAME array.
 */
export interface PipChapter {
  /** Seconds from the start of the track. */
  start: number;
  /** Seconds; EXCLUSIVE upper bound. */
  end: number;
  /** `ChapterKind`, kept as a plain string across the wire; `null` = main
   *  content or unsure: named in the tooltip, never painted as a band. */
  kind: string | null;
  /** The title shown in the hover read-out. */
  title: string;
}

/**
 * The manual-mode prompt as the PiP window needs it.
 *
 * Same flattening as `PipSkipSegment`, plus `label` (the user's free-text
 * override of the category name, `undefined` when absent).
 */
export interface PipSkipPrompt {
  id: string;
  start: number;
  end: number;
  /** `SkipCategory`, kept as a plain string across the wire. */
  category: string;
  label?: string | undefined;
}

export interface PipStatePayload {
  title: string;
  isPlaying: boolean;
  currentTime: number;
  duration: number;
  volume: number;
  isMuted: boolean;
  hasTrack: boolean;
  isVideo: boolean;
  isBuffering: boolean;
  hasError: boolean;
  hasEnded: boolean;
  /** Buffered segments for the PiP seekbar's buffer fill. Empty when unknown. */
  buffered: BufferedRangePayload[];
  /** "Preparing to play" intent window — gates the PiP spinner exactly like
   *  the fullscreen transport surfaces (isDownloading || isBuffering). */
  isDownloading: boolean;
  /**
   * Stable identity of the current media (`Track.id`), `null` when no track is
   * selected. Optional so every partial publish stays type-safe under
   * `exactOptionalPropertyTypes`; the PiP view treats a missing field as
   * "no identity", exactly like `null`.
   *
   * WHY it is here at all: the PiP window keys its aspect-ratio re-apply on the
   * media identity, and title+duration cannot distinguish two different items
   * that happen to share both.
   */
  trackId?: string | null;
  /**
   * Engine load-attempt id for the current media load (paired with `trackId`),
   * published once that load's buffering event has reached main. The PiP
   * window keys its first-frame readiness on `trackId#loadAttempt` exactly like
   * the main window's `trackId#attempt`; `null`/absent until the current load
   * has reported its attempt, so the pull complement can never answer for the
   * previous load's frame. Optional so older/partial publishes stay valid.
   */
  loadAttempt?: number | null;
  /**
   * Segments of the current track, empty when none apply. Optional so every
   * partial publish stays valid under `exactOptionalPropertyTypes`; the PiP
   * view treats a missing field as "no bands", exactly like `[]`.
   */
  skipSegments?: PipSkipSegment[];
  /** The manual-mode prompt at the current position, or `null`. */
  skipPrompt?: PipSkipPrompt | null;
  /**
   * Chapters of the current track, in container order, empty when the file has
   * none. Optional so every partial publish stays valid under
   * `exactOptionalPropertyTypes`; the PiP view treats a missing field as "no
   * chapters", exactly like `[]`.
   *
   * WHY the payload carries them at all: the PiP document mounts no player, so
   * its skip store is permanently empty — chapter metadata exists ONLY in the
   * main window and has no other way into that window's rail.
   */
  chapters?: PipChapter[];
  /**
   * Whether the skip pill may be painted at all — the engine has produced real
   * audio for the current load (store: `hasRealPlayback`).
   *
   * WHY the payload carries it: the PiP document has no player store, so the
   * readiness fact exists ONLY in the main window. Without it the PiP rail
   * would keep offering a pressable skip over a track that has not started —
   * the same bug this gate fixes in the main window. Optional, and a missing
   * value means "allowed", so an older/partial publish stays paintable.
   */
  canSkip?: boolean;
  /** Live sports relay: hide seek/time/skip controls and show LIVE + clock. */
  isLive?: boolean;
  liveClock?: string | null;
  liveStatus?: string | null;
  liveLatencyMs?: number | null;
}

export function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function logPipFailure(
  level: "warn" | "error",
  kind: string,
  error: unknown,
): void {
  void captureError({
    level,
    source: LOGGER_SOURCE,
    message: `${kind}: ${describeError(error)}`,
    kind,
  });
}

export function delay(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    window.setTimeout(() => {
      resolve();
    }, ms);
  });
}
