import { useEffect } from "react";
import { getActiveAccountId } from "../../../utils/activeAccount";
import { captureError } from "../../../utils/errorLog";
import { writeSession } from "../../../utils/playerPersistence";
import { recordWatchPosition } from "../../../utils/history";
import { isForeignTrackEvent } from "../../../lib/audioNativeEvents";
import { AudioController } from "../../../lib/AudioController";
import { usePlayerStore } from "../../../store/playerStore";
import { isSportsTrack } from "../../../utils/sportsRoot";
import { classifyPlayerError } from "../utils";
import { PLAYER_SESSION_MODULE } from "./constants";

const SAVE_THROTTLE_MS = 5000;

/** Bridge to the mounted session effect, so the reload flow can force-save the
 *  freshest position without duplicating the persistence logic. */
let forceSave: (() => void) | null = null;

/**
 * Persist the current track/position now (bypassing the 5s throttle) — used by
 * the F5 reload BEFORE the engine is released. No-op while the session
 * effect is unmounted.
 */
export function savePlayerSessionNow(): void {
  forceSave?.();
}

export function usePlayerSessionSave(
  sessionAccountRef: { current: string },
  saveSessionRef: { current: (() => void) | null },
) {
  // Save session event-driven (Industry Standard)
  useEffect(() => {
    let lastSaveTime = 0;
    let lastSavedTrackId: string | null = null;

    const saveSession = (force: boolean = false) => {
      const now = performance.now();
      const { currentTrack } = usePlayerStore.getState();
      if (!currentTrack) return;
      // Live sports streams are ephemeral (session URLs die with the process),
      // so they are never persisted as a restorable player session or watch
      // position.
      if (isSportsTrack(currentTrack)) return;
      // A track change bypasses the 5s throttle: the previous track's save
      // must never suppress the newly playing track's first write.
      const trackChanged = currentTrack.id !== lastSavedTrackId;
      if (!force && !trackChanged && now - lastSaveTime < SAVE_THROTTLE_MS) {
        return;
      }

      const audio = AudioController.getInstance();
      // SC6: only persist when the engine is actually on the store's track.
      // A switch in flight (store already committed B, engine still on A)
      // would otherwise write {track B, time A}; the next save after the
      // engine begins the new track writes the matching pair.
      if (audio.getCurrentTrackId() !== currentTrack.id) return;
      const time = audio.getCurrentTime();
      // Engine duration 0 during the load window keeps the restored metadata
      // duration instead of erasing it.
      const duration = audio.getDuration() || currentTrack.restoreDuration || 0;
      // A matching 0/0 (engine just began the track) is a valid save: F5 right
      // after clicking B must restore B@0, not the previous track.
      const hasPlayablePosition = time > 0 || duration > 0;

      const accountId = sessionAccountRef.current;
      try {
        writeSession({ track: currentTrack, time, duration }, accountId);
        lastSaveTime = now;
        lastSavedTrackId = currentTrack.id;
        // Fan the SAME (time, duration) pair out to the per-file record so the
        // Recent list can draw each file's own last position. This is the one
        // measurement path (this save), not a second listener on `timeupdate`:
        // the watch bar and the resume point can therefore never disagree.
        //
        // Fire-and-forget: saveSession is sync and runs on a hot-ish path, so
        // the IDB write must not be awaited. recordWatchPosition owns its own
        // try/catch + captureError and never throws (and silently no-ops when
        // the recent row does not exist yet, which is legal: the row is created
        // by the play intent, not by the first position write).
        // Skip the fan-out after an account switch (active !== session owner)
        // so the old account's track never lands in the new account's Recent.
        if (hasPlayablePosition && getActiveAccountId() === accountId) {
          if (currentTrack.source !== undefined) {
            void recordWatchPosition(
              currentTrack.id,
              time,
              duration,
              currentTrack.source,
            );
          } else {
            void recordWatchPosition(currentTrack.id, time, duration);
          }
        }
      } catch (e: unknown) {
        void captureError({
          level: "warn",
          source: PLAYER_SESSION_MODULE,
          message: `session-save-fail: ${classifyPlayerError(e).message}`,
        });
      }
    };

    const handleBeforeUnload = () => {
      saveSession(true);
    };
    const handleVisibilityChange = () => {
      if (document.visibilityState === "hidden") saveSession(true);
    };
    window.addEventListener("beforeunload", handleBeforeUnload);
    window.addEventListener("pagehide", handleBeforeUnload);
    document.addEventListener("visibilitychange", handleVisibilityChange);

    const saveNow = () => {
      saveSession(true);
    };
    saveSessionRef.current = saveNow;
    forceSave = saveNow;

    const audio = AudioController.getInstance();
    // R2.1: the session pairs the store's track with the engine clock, so an
    // event tagged with ANOTHER track means the engine is still on the old
    // track — saving now would persist {track B, time A}. Skip it; the new
    // track's own events save normally. Untagged events keep legacy behavior.
    const isForeign = (payload: { trackId?: string } | undefined) =>
      isForeignTrackEvent(payload, usePlayerStore.getState().currentTrack?.id);
    const unsubTime = audio.on("timeupdate", (payload) => {
      if (isForeign(payload)) return;
      saveSession(false);
    });
    const unsubPause = audio.on("pause", (payload) => {
      if (isForeign(payload)) return;
      saveSession(true);
    });
    const unsubEnded = audio.on("ended", (payload) => {
      if (isForeign(payload)) return;
      saveSession(true);
    });
    // first-audio is the first real engine tick of a newly loaded track:
    // force-save B right away instead of waiting for the old track's throttle.
    const unsubFirstAudio = audio.on("first-audio", (payload) => {
      if (isForeign(payload)) return;
      saveSession(true);
    });
    // Track changes via the store (commit points) also trigger an immediate
    // save; when the engine has not switched yet the SC6 guard skips and the
    // new track's first-audio/timeupdate saves the matching pair.
    const unsubStore =
      typeof usePlayerStore.subscribe === "function"
        ? usePlayerStore.subscribe((state, prev) => {
            if (state.currentTrack?.id === prev.currentTrack?.id) return;
            if (state.currentTrack === null) return;
            saveSession(true);
          })
        : () => {};

    return () => {
      // Identity check: a newer mount owns the bridge, never clear its handle.
      if (forceSave === saveNow) forceSave = null;
      if (saveSessionRef.current === saveNow) saveSessionRef.current = null;
      window.removeEventListener("beforeunload", handleBeforeUnload);
      window.removeEventListener("pagehide", handleBeforeUnload);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      unsubTime();
      unsubPause();
      unsubEnded();
      unsubFirstAudio();
      unsubStore();
    };
    // refs from the caller are stable for the lifetime of the hook
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
}
