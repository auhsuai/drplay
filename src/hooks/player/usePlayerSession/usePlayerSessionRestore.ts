import { useEffect, useRef } from "react";
import type { Track, PlayMode } from "../../../types";
import { getActiveAccountId } from "../../../utils/activeAccount";
import { captureError } from "../../../utils/errorLog";
import {
  readAudioSettings,
  readPlayMode,
  readQueue,
  readSession,
  writeAudioSettings,
  writeSession,
  type StoredAudioSettings,
} from "../../../utils/playerPersistence";
import {
  classifyPlayerError,
  ensureQueueItemId,
  isAbortError,
  sameTrack,
} from "../utils";
import { PLAYER_STOP_EVENT } from "../usePlayerLifecycle";
import { usePlayerStore } from "../../../store/playerStore";
import { AudioController } from "../../../lib/AudioController";
import type { EngineBootSnapshot } from "../../../lib/mpvAudio";
import {
  isEngineSnapshotActive,
  trackIdFromEnginePath,
} from "../../../lib/mpvAudio/bootRehydrate";
import { shuffleQueueWithCurrent } from "../usePlayerQueue";
import { armRestoreResume, clearRestoreResume } from "../restoreResume";
import { DEFAULT_USER_EMAIL } from "../../../utils/storageKeys";
import { commitIsPlaying } from "../../../store/playbackCommit";
import { emitPlayerUi } from "../../../player/playerUiBus";
import { isTelegramTrack } from "../../../utils/telegram";
import { isHhpandaGateEnabled } from "../../../utils/hhpandaGate";
import { isHhpandaTrack } from "../../../utils/hhpandaRoot";
import { isSportsTrack } from "../../../utils/sportsRoot";
import { PLAYER_SESSION_MODULE } from "./constants";
import { resolveSessionStreamUrl } from "./resolveSessionStreamUrl";

function isTrackRestorable(track: Track): boolean {
  if (isSportsTrack(track)) return false;
  return !isHhpandaTrack(track) || isHhpandaGateEnabled();
}

export function usePlayerSessionRestore({
  activeAccountId,
  sessionAccountRef,
  saveSessionRef,
  setCurrentTrack,
  setOriginalQueue,
  setPlaybackQueue,
  setPlayMode,
  triggerReload,
  onHydrated,
}: {
  activeAccountId: string;
  sessionAccountRef: { current: string };
  saveSessionRef: { current: (() => void) | null };
  setCurrentTrack: (
    track: Track | null | ((prev: Track | null) => Track | null),
  ) => void;
  setOriginalQueue: (queue: Track[]) => void;
  setPlaybackQueue: (queue: Track[] | ((prev: Track[]) => Track[])) => void;
  setPlayMode: (mode: PlayMode | ((prev: PlayMode) => PlayMode)) => void;
  triggerReload: () => void;
  onHydrated: () => void;
}) {
  const previousAccountRef = useRef(activeAccountId);
  const firstRestoreRef = useRef(true);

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
    // refs from the caller are stable for the lifetime of the hook
    // eslint-disable-next-line react-hooks/exhaustive-deps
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
      const audio = AudioController.getInstance();
      let bootSnapshot: EngineBootSnapshot | null = null;
      let bootSettled = false;
      let liveAdopted = false;
      const emitBootVolume = () => {
        emitPlayerUi("volume-changed", {
          volume: audio.getVolume(),
          muted: audio.isMuted(),
        });
      };
      const settleColdBoot = () => {
        if (bootSettled || bootSnapshot === null || isAborted()) return;
        bootSettled = true;
        audio.discardBootSnapshot(bootSnapshot);
        emitBootVolume();
      };
      const markPausedInStore = () => {
        const state = usePlayerStore.getState() as unknown as {
          setIsPlaying?: (playing: boolean) => void;
        };
        if (typeof state.setIsPlaying === "function") {
          commitIsPlaying("engine", false);
        }
      };
      const persistPausedSession = (
        track: Track,
        time: number,
        duration: number,
      ) => {
        try {
          writeSession({ track, time, duration }, accountId);
        } catch (e: unknown) {
          void captureError({
            level: "warn",
            source: PLAYER_SESSION_MODULE,
            message: `boot-session-save-fail: ${classifyPlayerError(e).message}`,
          });
        }
      };
      try {
        // Owner contract (hot-reload): stop the surviving engine FIRST (prompt
        // pause + read-only snapshot, before any slow boot work). Null means no
        // running engine → the cold-start restore path below is unchanged.
        try {
          bootSnapshot = await audio.probeAndSuspendEngineForBoot();
        } catch (e: unknown) {
          void captureError({
            level: "warn",
            source: PLAYER_SESSION_MODULE,
            message: `boot-engine-probe-failed: ${classifyPlayerError(e).message}`,
          });
          bootSnapshot = null;
        }
        if (isAborted()) return;

        // Persisted volume/mute/device: on a cold start they seed the engine
        // facade so the first spawn applies them. When a live engine snapshot
        // exists (hot reload, #1) engine truth wins for volume/mute and the
        // persisted copy is refreshed from the engine/current state.
        let savedAudio: StoredAudioSettings | undefined;
        try {
          savedAudio = await readAudioSettings(accountId);
        } catch (e: unknown) {
          void captureError({
            level: "warn",
            source: PLAYER_SESSION_MODULE,
            message: `audio-settings-read-fail: ${classifyPlayerError(e).message}`,
          });
        }
        if (isAborted()) return;
        const persistedAudio: StoredAudioSettings = savedAudio ?? {
          volume: 1,
          muted: false,
          audioDevice: "auto",
        };
        const bootAudioDevice =
          bootSnapshot?.audioDevice ?? persistedAudio.audioDevice;
        // Optional on the narrow type: some test mocks omit this facade method.
        const hydrate = (
          audio as {
            hydrateAudioSettings?: (
              settings: StoredAudioSettings,
              engineTruth: boolean,
            ) => void;
          }
        ).hydrateAudioSettings;
        hydrate?.call(
          audio,
          {
            volume: persistedAudio.volume,
            muted: persistedAudio.muted,
            audioDevice: bootAudioDevice,
          },
          bootSnapshot !== null,
        );
        if (bootSnapshot !== null) {
          void writeAudioSettings(
            {
              volume: audio.getVolume(),
              muted: audio.isMuted(),
              audioDevice: bootAudioDevice,
            },
            accountId,
          ).catch((e: unknown) => {
            void captureError({
              level: "warn",
              source: PLAYER_SESSION_MODULE,
              message: `boot-audio-settings-save-fail: ${classifyPlayerError(e).message}`,
            });
          });
        }

        // Scoped-key read with a one-time legacy fallback; corrupt payloads
        // are logged and skipped inside the persistence module. The account is
        // pinned for the whole restore so a mid-await switch cannot mix scopes.
        const rawLastSession = await readSession(accountId);
        if (isAborted()) return;
        // Gate off: never restore an HHPanda session or leave HHPanda tracks in
        // the restored queue (hidden feature must not resurface on restart).
        const lastSession =
          rawLastSession !== undefined &&
          rawLastSession.track !== undefined &&
          !isTrackRestorable(rawLastSession.track)
            ? undefined
            : rawLastSession;

        const engineTrackId =
          bootSnapshot !== null && isEngineSnapshotActive(bootSnapshot)
            ? trackIdFromEnginePath(bootSnapshot.path)
            : null;
        const mayHaveLive = engineTrackId !== null;
        let savedQueue: Track[] | undefined;
        let savedPlayMode: PlayMode | undefined;
        if ((lastSession && lastSession.track) || mayHaveLive) {
          const rawQueue = await readQueue(accountId);
          savedQueue = rawQueue?.filter(isTrackRestorable);
          savedPlayMode = await readPlayMode(accountId);
          if (isAborted()) return;
        }

        // Live engine priority: the engine path maps to a persisted track
        // (current session or queue). Adopt it PAUSED at the stop position;
        // never auto-resume, never keep playing.
        if (mayHaveLive && bootSnapshot !== null) {
          const snapshot = bootSnapshot;
          const savedTrack = lastSession?.track;
          const liveTrack =
            savedTrack && savedTrack.id === engineTrackId
              ? savedTrack
              : ((savedQueue ?? []).find((t) => t.id === engineTrackId) ??
                null);
          if (liveTrack !== null) {
            // User acted during the boot awaits: leave their intent alone and
            // fall through to the cold path's guard (which also bails).
            const s = usePlayerStore.getState();
            if (s.currentTrack === null && !s.isDownloading) {
              const telegram = isTelegramTrack(liveTrack);
              const streamUrl = await resolveSessionStreamUrl(
                liveTrack,
                signal,
                isAborted,
              );
              if (isAborted()) return;
              // Abort if the user clicked while the token/build URL awaited.
              const sAfterFetch = usePlayerStore.getState();
              if (
                sAfterFetch.currentTrack !== null ||
                sAfterFetch.isDownloading
              ) {
                settleColdBoot();
                return;
              }
              const sameSession = savedTrack?.id === liveTrack.id;
              // Stop position = engine time-pos; if unavailable, fallback to
              // the persisted saved position (only meaningful for same track).
              const stopTime =
                snapshot.timePos ??
                (sameSession ? lastSession?.time : undefined) ??
                0;
              const duration =
                snapshot.duration ??
                (sameSession ? lastSession?.duration : undefined) ??
                liveTrack.restoreDuration ??
                0;
              const restoredLiveTrack: Track = {
                ...liveTrack,
                ...(telegram ? { source: "telegram" as const } : {}),
                streamUrl,
                restoreTime: stopTime,
                ...(duration > 0 ? { restoreDuration: duration } : {}),
              };
              const validQueue: Track[] = savedQueue ?? [];
              let restoredQueue = validQueue;
              let restoredCurrent = restoredLiveTrack;
              if (validQueue.length > 0) {
                if (!validQueue.some((t) => sameTrack(t, restoredLiveTrack))) {
                  restoredCurrent = ensureQueueItemId(restoredLiveTrack);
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
                setPlaybackQueue([restoredLiveTrack]);
              }
              if (savedPlayMode !== undefined) setPlayMode(savedPlayMode);

              clearRestoreResume();
              const adopted = await audio.adoptBootSnapshot(
                snapshot,
                restoredCurrent,
                stopTime,
                duration,
              );
              if (isAborted()) return;
              if (adopted) {
                liveAdopted = true;
                bootSettled = true;
                markPausedInStore();
                persistPausedSession(restoredCurrent, stopTime, duration);
                emitBootVolume();
                setCurrentTrack(restoredCurrent);
                triggerReload();
                return;
              }
              // Adoption lost a lifecycle race but the engine was still paused:
              // keep the UI paused at the same stop position and let the first
              // Play load/seek there through the one-shot restore hint.
              settleColdBoot();
              armRestoreResume(restoredCurrent.id, stopTime);
              markPausedInStore();
              persistPausedSession(restoredCurrent, stopTime, duration);
              setCurrentTrack(restoredCurrent);
              triggerReload();
              return;
            }
          }
        }

        // Idle/EOF, unmappable path, or no live track: stop/pause already
        // happened in the probe; discard the boot listeners (seeding volume)
        // and use the unchanged cold restore below.
        settleColdBoot();

        if (lastSession && lastSession.track) {
          if (isAborted()) {
            return;
          }
          const streamUrl = await resolveSessionStreamUrl(
            lastSession.track,
            signal,
            isAborted,
          );
          if (isAborted()) return;

          // User đã hành động trong lúc restore await (click bài / bắt đầu load):
          // bỏ toàn bộ restore commit để không đè lên intent của user.
          const s = usePlayerStore.getState();
          if (s.currentTrack !== null || s.isDownloading) return;

          const telegram = isTelegramTrack(lastSession.track);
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
        // Any boot snapshot not adopted is released on every settled cold/error
        // path. Aborted effects leave the shared probe for the next mount
        // (StrictMode double-invoke reuses it); player-stop release cleans it.
        if (!liveAdopted) settleColdBoot();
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
}
