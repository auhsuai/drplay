import type { DeferAudioSource } from "./deferOnce";
import { onceAfterFirstAudio } from "./deferOnce";

/**
 * Fallback window for every metadata fetch that is deferred off the first-byte
 * path (playback metadata in usePlayerTrackPlayback, and the display metadata
 * of the player surfaces via useTrackMetadata).
 *
 * Why 9s: >> typical first-audio (<2s on a healthy network) so it never fires
 * early on a normal play, << user patience and the ~30s Drive throttle/
 * first-byte spike so duration/cover still arrive when the signal is missed
 * (staged-preload pattern: display-only data loads only after playback is
 * confirmed).
 */
export const METADATA_DEFER_FALLBACK_MS = 9_000;

/**
 * Engine surface the defer needs: the shared `onceAfterFirstAudio` contract
 * plus the two RE-ENTRY probes. Both are optional so the defer still works
 * against a minimal event-only source (tests, older facades): a missing probe
 * simply means "not provably flowing", i.e. wait for the event/fallback.
 */
export interface MetadataDeferAudio extends DeferAudioSource {
  /** Engine track the engine is actually on (null before load/release). */
  getCurrentTrackId?: () => string | null;
  /** Engine playhead; > 0 only after a REAL time-pos push for this load. */
  getCurrentTime?: () => number;
}

/**
 * True when the engine has ALREADY proven audio flows for `trackId`.
 *
 * Why a probe on top of the event: `first-audio` is emitted once per engine
 * load, so a consumer that mounts (or re-runs its effect: retry, streamUrl
 * refresh, NowPlaying opened mid-track) AFTER the event would otherwise wait
 * the whole fallback window for an event that will never be re-emitted. The
 * truth lives in the engine and is already public: getCurrentTrackId() ties
 * the probe to THIS load, and getCurrentTime() > 0 is only reachable from the
 * real time-pos push (mpvAudio resets it to 0 at beginTrack, and the
 * interpolator only extrapolates from a real push). A same-track replay
 * therefore resets the proof instead of inheriting the previous load's.
 */
export function isPlaybackFlowingFor(
  audio: MetadataDeferAudio,
  trackId: string,
): boolean {
  const currentId = audio.getCurrentTrackId?.();
  if (currentId === undefined || currentId === null) return false;
  if (currentId !== trackId) return false;
  const time = audio.getCurrentTime?.();
  return typeof time === "number" && Number.isFinite(time) && time > 0;
}

export interface MetadataDeferOptions {
  /** Track the defer belongs to; its own first-audio/error settles it. */
  trackId: string;
  /** Window after which the fetch runs even without any engine proof. */
  fallbackMs: number;
  /** Run the deferred fetch (at most once per defer). */
  onFire: () => void;
  /** Playback failed (or the caller aborted) — drop the pending fetch. */
  onDrop: () => void;
}

/**
 * Route a display-only metadata fetch through "playback is confirmed".
 *
 * Order of the three exits:
 * 1. Already proven flowing (engine probe) -> fire immediately. Not a
 *    deferral at all, so a late-mounted consumer pays nothing.
 * 2. `first-audio` for THIS track, or the fallback timer -> fire.
 * 3. `error` / abort -> drop (a dead track must not spend Drive quota on
 *    display-only metadata).
 *
 * Returns the silent disposer of `onceAfterFirstAudio` (free the listeners and
 * the timer without firing or dropping) — the owning effect calls it on
 * cleanup; the controller abort it already passes is the drop path.
 */
export function deferMetadataFetch(
  audio: MetadataDeferAudio,
  signal: AbortSignal,
  { trackId, fallbackMs, onFire, onDrop }: MetadataDeferOptions,
): () => void {
  let fired = false;
  let dropped = false;

  const fire = (): void => {
    if (fired || dropped || signal.aborted) return;
    fired = true;
    onFire();
  };

  if (!signal.aborted && isPlaybackFlowingFor(audio, trackId)) {
    fire();
    return () => {};
  }

  return onceAfterFirstAudio(audio, signal, {
    trackId,
    fallbackMs,
    onFire: fire,
    onDrop: () => {
      // A late error/abort after the work already ran belongs to the operation
      // that replaced this one, not to this defer.
      if (fired || dropped) return;
      dropped = true;
      onDrop();
    },
  });
}
