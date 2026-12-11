import { useEffect, useRef } from "react";
import { applyPipAspect } from "./pipWindowSizing";

export interface PipAspectLockInput {
  hasTrack: boolean;
  isVideo: boolean;
  /** Media identity: stable track id + title + duration + the two gates. */
  aspectKey: string;
}

/**
 * Applies the video's aspect ratio to the window whenever the loaded media
 * changes.
 *
 * The deps are exactly the caller's three derived values (`aspectKey` already
 * folds in the title and duration), and the guard is a hook-local ref pair:
 * a burst of `pip-state` publishes must not interleave two setSize/setMinSize
 * pairs, and a change that lands mid-run is replayed ONCE afterwards instead of
 * being dropped. A failed apply must not leave the guard stuck on, hence the
 * `finally`.
 */
export function usePipAspectLock({
  hasTrack,
  isVideo,
  aspectKey,
}: PipAspectLockInput): void {
  // Guards the aspect apply sequence against overlapping runs. A burst of
  // `pip-state` events (or StrictMode mounting the effect twice) would
  // otherwise interleave two setSize/setMinSize pairs and let the loser win.
  // `pendingRef` is a queue of ONE: a media change that arrives mid-run is
  // replayed once afterwards instead of being dropped.
  const aspectRunningRef = useRef(false);
  const aspectPendingRef = useRef(false);

  useEffect(() => {
    if (!hasTrack || !isVideo) return;
    if (aspectRunningRef.current) {
      // A media switch arrived while a resize sequence was still in flight.
      // Replay it once after the current one settles instead of interleaving
      // two setSize/setMinSize pairs, where the slower write would win.
      aspectPendingRef.current = true;
      return;
    }
    aspectRunningRef.current = true;
    void (async () => {
      try {
        let replay = true;
        while (replay) {
          aspectPendingRef.current = false;
          await applyPipAspect();
          replay = aspectPendingRef.current;
        }
      } finally {
        aspectRunningRef.current = false;
      }
    })();
  }, [aspectKey, hasTrack, isVideo]);
}
