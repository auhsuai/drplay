import { useEffect, useRef } from "react";
import type { Track, PlayMode } from "../../types";
import {
  getActiveAccountId,
  useActiveAccountId,
} from "../../utils/activeAccount";
import { getValidToken } from "../../utils/apiClient";
import {
  getPrefetchedStreamUrl,
  buildStreamUrl,
} from "../../utils/streamPrefetcher";
import { captureError } from "../../utils/errorLog";
import {
  readPlayMode,
  readQueue,
  readSession,
  writeSession,
} from "../../utils/playerPersistence";
import {
  classifyPlayerError,
  ensureQueueItemId,
  isAbortError,
  sameTrack,
} from "./utils";
import { PLAYER_STOP_EVENT } from "./usePlayerLifecycle";
import { usePlayerStore } from "../../store/playerStore";
import { AudioController } from "../../lib/AudioController";
import { isForeignTrackEvent } from "../../lib/audioNativeEvents";
import { shuffleQueueWithCurrent } from "./usePlayerQueue";
import { armRestoreResume } from "./restoreResume";
import { recordWatchPosition } from "../../utils/history";
import { DEFAULT_USER_EMAIL } from "../../utils/storageKeys";
import {
  buildTelegramStreamMarker,
  isTelegramTrack,
  parseTelegramTrackId,
} from "../../utils/telegram";

const PLAYER_SESSION_MODULE = "usePlayerSession";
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

export function usePlayerSession(
  setCurrentTrack: (
    track: Track | null | ((prev: Track | null) => Track | null),
  ) => void,
  setOriginalQueue: (queue: Track[]) => void,
  setPlaybackQueue: (queue: Track[] | ((prev: Track[]) => Track[])) => void,
  setPlayMode: (mode: PlayMode | ((prev: PlayMode) => PlayMode)) => void,
  triggerReload: () => void,
  onHydrated: () => void,
) {
  const activeAccountId = useActiveAccountId();
  const sessionAccountRef = useRef(activeAccountId);
  const previousAccountRef = useRef(activeAccountId);
  const firstRestoreRef = useRef(true);
  const saveSessionRef = useRef<(() => void) | null>(null);

  // Account switch: flush the old account's session under its own key, stop the
  // old player, then let the re-run restore effect below load the new account.
  // Declared BEFORE the restore effect so the sweep runs before the new restore.
  useEffect(() => {
    const previous = previousAccountRef.current;
    if (previous === activeAccountId) return;
    previousAccountRef.current = activeAccountId;
    saveSessionRef.current?.();
    window.dispatchEvent(new CustomEvent(PLAYER_STOP_EVENT));
    sessionAccountRef.current = activeAccountId;
  }, [activeAccountId]);

  useEffect(() => {
    const accountId = activeAccountId;
    const isInitialRestore = firstRestoreRef.current;
    firstRestoreRef.current = false;
    const controller = new AbortController();
    // A post-mount switch to the logged-out sentinel (logout) must not restore
    // a legacy/other-account session; teardown clears the player instead.
    if (!isInitialRestore && accountId === DEFAULT_USER_EMAIL) {
      onHydrated();
      return () => {
        controller.abort();
      };
    }
    const isAborted = () =>
      controller.signal.aborted || getActiveAccountId() !== accountId;
    // SC1: teardown (logout/player-stop) clears the store, which defeats the
    // "store still empty" commit guard — an in-flight restore would resurrect
    // the previous account's track/queue. Abort the restore controller on the
    // stop event so every post-await re-check (and the final commit) bails.
    const handleStop = () => {
      controller.abort();
    };
    window.addEventListener(PLAYER_STOP_EVENT, handleStop);
    const loadSession = async (signal: AbortSignal) => {
      try {
        // Scoped-key read with a one-time legacy fallback; corrupt payloads
        // are logged and skipped inside the persistence module. The account is
        // pinned for the whole restore so a mid-await switch cannot mix scopes.
        const lastSession = await readSession(accountId);

        if (lastSession && lastSession.track) {
          if (isAborted()) {
            return;
          }
          let streamUrl = "";
          const telegram = isTelegramTrack(lastSession.track);
          const telegramTarget = telegram
            ? parseTelegramTrackId(lastSession.track.id)
            : null;
          if (telegram) {
            if (telegramTarget !== null) {
              streamUrl =
                getPrefetchedStreamUrl(lastSession.track.id) ||
                buildTelegramStreamMarker(telegramTarget);
            }
          } else {
            const freshToken = await getValidToken(false, signal);
            if (isAborted()) return;

            if (freshToken) {
              try {
                streamUrl = getPrefetchedStreamUrl(lastSession.track.id) || "";
                if (!streamUrl) {
                  streamUrl =
                    lastSession.track.resourceKey !== undefined
                      ? buildStreamUrl(
                          lastSession.track.id,
                          lastSession.track.originalName,
                          lastSession.track.resourceKey,
                        )
                      : buildStreamUrl(
                          lastSession.track.id,
                          lastSession.track.originalName,
                        );
                }
              } catch (e: unknown) {
                void captureError({
                  level: "warn",
                  source: PLAYER_SESSION_MODULE,
                  message: `session-restore-stream-fail: ${classifyPlayerError(e).message}`,
                });
              }
            }
          }
          if (isAborted()) return;

          const savedQueue = await readQueue(accountId);
          const savedPlayMode = await readPlayMode(accountId);
          if (isAborted()) return;

          // User đã hành động trong lúc restore await (click bài / bắt đầu load):
          // bỏ toàn bộ restore commit để không đè lên intent của user.
          const s = usePlayerStore.getState();
          if (s.currentTrack !== null || s.isDownloading) return;

          const restoredTrack: Track = {
            ...lastSession.track,
            ...(telegram ? { source: "telegram" as const } : {}),
            streamUrl,
            ...(lastSession.time !== undefined
              ? { restoreTime: lastSession.time }
              : undefined),
            ...(lastSession.duration !== undefined
              ? { restoreDuration: lastSession.duration }
              : undefined),
          };

          // F7-6/F8-8: the resume position is armed as a ONE-SHOT engine hint
          // (consumed by the first play of this track in the intent layer's
          // engine command — R3.5; the former PlayerBar bridge is gone).
          // Track.restoreTime above only feeds SeekBar's initial fill — the
          // track object survives in the queues, so reading the position off
          // it at play time would leak it into every replay/retry.
          if (lastSession.time !== undefined) {
            armRestoreResume(restoredTrack.id, lastSession.time);
          }

          // readQueue decoded the payload and dropped invalid entries
          // (null/number/{} would throw inside shuffleQueueWithCurrent or crash
          // QueuePanel) — the dropped count was logged by the module.
          const validQueue: Track[] = savedQueue ?? [];
          let restoredQueue = validQueue;
          let restoredCurrent = restoredTrack;
          if (validQueue.length > 0) {
            // Legacy/solo persisted queues may be missing the restored track;
            // prepend it (keeping its stored queueItemId) so next/prev/EOF and
            // shuffle identity all see the current entry.
            if (!validQueue.some((t) => sameTrack(t, restoredTrack))) {
              restoredCurrent = ensureQueueItemId(restoredTrack);
              restoredQueue = [restoredCurrent, ...validQueue];
            }
            setOriginalQueue(restoredQueue);
            if (savedPlayMode === "shuffle") {
              setPlaybackQueue(
                shuffleQueueWithCurrent(
                  restoredQueue,
                  restoredCurrent,
                  restoredCurrent,
                ),
              );
            } else {
              setPlaybackQueue([...restoredQueue]);
            }
          } else {
            setPlaybackQueue([restoredTrack]);
          }
          // readPlayMode already whitelists the value (unknown versions and
          // junk are logged and skipped inside the persistence module).
          if (savedPlayMode !== undefined) setPlayMode(savedPlayMode);
          setCurrentTrack(restoredCurrent);
          triggerReload();
        }
      } catch (e: unknown) {
        if (isAbortError(e)) return;
        void captureError({
          level: "error",
          source: PLAYER_SESSION_MODULE,
          message: `session-load-failed: ${classifyPlayerError(e).message}`,
        });
      } finally {
        // Signal the hydration gate on every settled read path (empty session,
        // corrupt payload, user-intent guard, read error) so playMode persist
        // can resume — F7-1.
        if (!isAborted()) onHydrated();
      }
    };
    void loadSession(controller.signal);
    return () => {
      window.removeEventListener(PLAYER_STOP_EVENT, handleStop);
      controller.abort();
    };
  }, [
    activeAccountId,
    setCurrentTrack,
    setOriginalQueue,
    setPlaybackQueue,
    setPlayMode,
    triggerReload,
    onHydrated,
  ]);

  // Save session event-driven (Industry Standard)
  useEffect(() => {
    let lastSaveTime = 0;
    let lastSavedTrackId: string | null = null;

    const saveSession = (force: boolean = false) => {
      const now = performance.now();
      const { currentTrack } = usePlayerStore.getState();
      if (!currentTrack) return;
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
  }, []);
}
