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
  | "dismissSkip";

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
   * Segments of the current track, empty when none apply. Optional so every
   * partial publish stays valid under `exactOptionalPropertyTypes`; the PiP
   * view treats a missing field as "no bands", exactly like `[]`.
   */
  skipSegments?: PipSkipSegment[];
  /** The manual-mode prompt at the current position, or `null`. */
  skipPrompt?: PipSkipPrompt | null;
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
