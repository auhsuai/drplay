import { useCallback } from "react";
import type { Track, PlayMode } from "../../types";
import { captureError } from "../../utils/errorLog";
import { MY_DRIVE_TAB, type TabKey } from "../../utils/driveConstants";
import { ensureQueueItemId, resolveNextTrack, sameTrack } from "./utils";
import { usePlayerStore } from "../../store/playerStore";
import { commitIsPlaying } from "../../store/playbackCommit";
import { persistQueue } from "../../store/queueOps";
import { beginIntent } from "./playbackIntent";
import { clearTelegramPlaybackIfTrack } from "./usePlayerLifecycle";

export interface QueueDriveItem {
  isFolder?: boolean;
  trackInfo?: Track;
}

const NEXT_MODE: Record<PlayMode, PlayMode> = {
  normal: "shuffle",
  shuffle: "repeat-all",
  "repeat-all": "repeat-one",
  "repeat-one": "normal",
};

export { ensureQueueItemId, sameTrack };

export function shuffleQueueWithCurrent(
  queue: Track[],
  current: Track,
  fallbackHead: Track,
): Track[] {
  if (queue.length === 0) return [];
  const shuffled = [...queue];
  const trackIndex = shuffled.findIndex((t) => sameTrack(t, current));
  let currentTrackInQueue: Track;
  if (trackIndex !== -1) {
    currentTrackInQueue = shuffled[trackIndex] ?? fallbackHead;
    shuffled.splice(trackIndex, 1);
  } else {
    currentTrackInQueue = fallbackHead;
  }
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const a = shuffled[i];
    const b = shuffled[j];
    if (a === undefined || b === undefined) continue;
    [shuffled[i], shuffled[j]] = [b, a];
  }
  shuffled.unshift(currentTrackInQueue);
  return shuffled;
}

export function usePlayerQueue(
  currentTrack: Track | null,
  playbackQueue: Track[],
  originalQueue: Track[],
  playMode: PlayMode,
  setPlaybackQueue: (queue: Track[] | ((prev: Track[]) => Track[])) => void,
  setOriginalQueue: (queue: Track[]) => void,
  setPlayMode: (mode: PlayMode | ((prev: PlayMode) => PlayMode)) => void,
  handlePlayTrack: (
    track: Track,
    contextQueue?: Track[],
    isNavigation?: boolean,
    driveItems?: ReadonlyArray<QueueDriveItem>,
    activeTab?: TabKey,
  ) => void,
) {
  const handleNextTrack = useCallback(() => {
    if (!currentTrack || playbackQueue.length === 0) return;

    const currentIndex = playbackQueue.findIndex((item) =>
      sameTrack(item, currentTrack),
    );
    if (currentIndex === -1) {
      void captureError({
        level: "warn",
        source: "usePlayerQueue",
        message: "handleNextTrack: current track not found in playbackQueue",
      });
      return;
    }

    // Task D (repeat-all loop guard): a track marked broken (format_error —
    // unrecoverable decode/format or retry give-up) must not be re-selected
    // by auto-advance: error → ended → next → error would loop it forever.
    // Scan forward for the first track NOT marked broken. The scan is bounded
    // by the queue length (wrapping once for repeat-all/shuffle), so a
    // fully-broken queue resolves to null instead of looping. Tracks are
    // un-marked by updateQueueContext when the user explicitly plays one.
    //
    // R3.1a: a manual next is a USER intent — beginning it supersedes any
    // in-flight user intent, so a stale play/resume token continuation can no
    // longer commit after the user changed tracks (audit B5-4, "user wins").
    // The play intent raised by handlePlayTrack then supersedes this one.
    const intent = beginIntent("next");
    try {
      const { brokenTrackIds } = usePlayerStore.getState();
      const target = resolveNextTrack(
        playbackQueue,
        currentTrack,
        playMode,
        brokenTrackIds,
      );

      if (target) {
        handlePlayTrack(target, undefined, true);
      } else {
        // Nothing playable left in the queue (end of queue, or every candidate
        // broken) — deterministic terminal state: always park the store at
        // isPlaying=false instead of leaving it stuck true. Repeat-one never
        // reaches this branch: usePlayerPlaybackPolicy replays the track
        // directly on `ended` (engine-direct, unchanged by R3.5).
        clearTelegramPlaybackIfTrack(currentTrack);
        commitIsPlaying("policy", false);
      }
    } finally {
      intent.end();
    }
  }, [currentTrack, playbackQueue, playMode, handlePlayTrack]);

  const handlePrevTrack = useCallback(() => {
    if (!currentTrack || playbackQueue.length === 0) return;

    const currentIndex = playbackQueue.findIndex((item) =>
      sameTrack(item, currentTrack),
    );
    if (currentIndex === -1) {
      void captureError({
        level: "warn",
        source: "usePlayerQueue",
        message: "handlePrevTrack: current track not found in playbackQueue",
      });
      return;
    }

    // B16-5: mirror handleNextTrack's Task D guard — a broken track must not
    // be re-selected by prev either, or a manual prev onto a known-broken
    // track feeds the error storm window and blocks auto-advance. Scan
    // backward for the first track NOT marked broken (wrapping once for
    // repeat-all/shuffle, bounded by the queue length). No candidate → silent
    // no-op, preserving the old end-of-queue parity.
    //
    // R3.1a: same user-intent ownership as handleNextTrack — a manual prev
    // supersedes any in-flight user intent.
    const intent = beginIntent("prev");
    try {
      const wraps = playMode === "repeat-all" || playMode === "shuffle";
      const { brokenTrackIds } = usePlayerStore.getState();
      for (let step = 1; step <= playbackQueue.length; step++) {
        let index = currentIndex - step;
        if (index < 0) {
          if (!wraps) break;
          index += playbackQueue.length;
        }
        const candidate = playbackQueue[index];
        if (candidate !== undefined && !brokenTrackIds.includes(candidate.id)) {
          handlePlayTrack(candidate, undefined, true);
          return;
        }
      }
    } finally {
      intent.end();
    }
  }, [currentTrack, playbackQueue, playMode, handlePlayTrack]);

  const handleSetPlayMode = useCallback(
    (mode: PlayMode): void => {
      if (mode === playMode) return;

      const queue = originalQueue;
      const track = currentTrack;

      if (mode === "shuffle") {
        // Entering shuffle: rebuild the play order with the current track at
        // the head so playback continues seamlessly.
        if (queue.length > 0 && track) {
          setPlaybackQueue(
            shuffleQueueWithCurrent(queue, track, ensureQueueItemId(track)),
          );
        }
      } else if (playMode === "shuffle" && queue.length > 0) {
        // Leaving shuffle: restore the user's original order. Without a
        // non-empty original queue there is nothing to restore — rebuilding
        // from [] would wipe the playback queue (e.g. a solo-play queue in
        // shuffle mode), killing auto-advance when the current track ends.
        setPlaybackQueue([...queue]);
      }

      setPlayMode(mode);
    },
    [playMode, originalQueue, currentTrack, setPlayMode, setPlaybackQueue],
  );

  const handleTogglePlayMode = useCallback(() => {
    handleSetPlayMode(NEXT_MODE[playMode]);
  }, [handleSetPlayMode, playMode]);

  const updateQueueContext = useCallback(
    (
      track: Track,
      contextQueue?: Track[],
      driveItems?: ReadonlyArray<QueueDriveItem>,
      activeTab?: TabKey,
    ): Track => {
      // Task D: an explicit user play of a previously-broken track is a fresh
      // attempt — drop its failure mark so the auto-advance guard lets it
      // through (a broken file re-fails and gets re-marked).
      usePlayerStore.getState().clearTrackBroken(track.id);
      let targetTrack = { ...track };
      let newOriginalQueue: Track[] = [];

      if (contextQueue && contextQueue.length > 0) {
        newOriginalQueue = contextQueue.map((t) => ensureQueueItemId(t));
      } else if (activeTab === MY_DRIVE_TAB && driveItems) {
        newOriginalQueue = driveItems.flatMap((item) =>
          item.isFolder || !item.trackInfo
            ? []
            : [ensureQueueItemId(item.trackInfo)],
        );
      }

      if (newOriginalQueue.length > 0) {
        setOriginalQueue(newOriginalQueue);
        persistQueue(newOriginalQueue);
        if (playMode === "shuffle") {
          const shuffled = shuffleQueueWithCurrent(
            newOriginalQueue,
            track,
            ensureQueueItemId(track),
          );
          setPlaybackQueue(shuffled);
          targetTrack = shuffled[0] ?? ensureQueueItemId(track);
        } else {
          setPlaybackQueue(newOriginalQueue);
          const trackIndex = newOriginalQueue.findIndex((t) =>
            sameTrack(t, track),
          );
          if (trackIndex !== -1) {
            targetTrack =
              newOriginalQueue[trackIndex] ?? ensureQueueItemId(track);
          } else {
            targetTrack = ensureQueueItemId(track);
          }
        }
      } else {
        targetTrack = ensureQueueItemId(targetTrack);
        // No context to rebuild from: the in-memory original queue must be
        // cleared too, or a later shuffle toggle / queue edit would resurrect
        // the previous queue (memory ≠ the just-persisted empty queue).
        setOriginalQueue([]);
        setPlaybackQueue([targetTrack]);
        persistQueue([]);
      }
      return targetTrack;
    },
    [playMode, setOriginalQueue, setPlaybackQueue],
  );

  return {
    handleNextTrack,
    handlePrevTrack,
    handleTogglePlayMode,
    handleSetPlayMode,
    updateQueueContext,
  };
}
