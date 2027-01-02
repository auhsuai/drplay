import { useEffect, useRef, useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import { useShallow } from "zustand/react/shallow";
import type { Track } from "../types";
import { getValidToken } from "../utils/apiClient";
import {
  getPrefetchedStreamUrl,
  buildStreamUrl,
} from "../utils/streamPrefetcher";
import {
  buildTelegramStreamMarker,
  isTelegramTrack,
  parseTelegramTrackId,
  prepareTelegramTransfer,
  setTelegramPlayback,
} from "../utils/telegram";
import { showErrorToast } from "../utils/simpleToast";
import { isAbortError } from "./player/utils";
import {
  usePlayerLifecycle,
  errMsg,
  logUsePlayer,
} from "./player/usePlayerLifecycle";
import { usePlayerTrackPlayback } from "./player/usePlayerTrackPlayback";
import { telegramManifestPlaybackTarget } from "../utils/telegramManifest";
import { isHhpandaTrack } from "../utils/hhpandaRoot";
import { isStpTrack } from "../utils/sieutamphimRoot";
import { isSource3Track } from "../utils/source3Root";
import { isSportsTrack } from "../utils/sportsRoot";
import {
  resolveSportsPlaybackSource,
  sportsPlaybackErrorCode,
  sportsPlaybackMessageKey,
  type SportsPlaybackSource,
} from "../utils/sportsPlayback";
import {
  releaseSource3Playback,
  resolveSource3PlaybackSource,
  source3PlaybackMessageKey,
  type Source3PlaybackSource,
} from "../utils/source3Playback";
import {
  hhpandaPlaybackMessageKey,
  resolveHhpandaPlaybackSource,
  type HhpandaPlaybackSource,
} from "../utils/hhpandaPlayback";
import {
  resolveStpPlaybackSource,
  stpPlaybackMessageKey,
  type StpPlaybackSource,
} from "../utils/sieutamphimPlayback";
import { usePlayerSession } from "./player/usePlayerSession";
import { usePlayerQueue } from "./player/usePlayerQueue";
import { usePlayerPlaybackPolicy } from "./player/usePlayerPlaybackPolicy";
import { usePlayerSkipSegments } from "./player/usePlayerSkipSegments";
import { useSportsRecovery } from "./player/useSportsRecovery";
import type { QueueDriveItem } from "./player/usePlayerQueue";
import type { TabKey } from "../utils/driveConstants";

import { usePlayerStore } from "../store/playerStore";
import { commitIsPlaying } from "../store/playbackCommit";
import { AudioController } from "../lib/AudioController";
import { useMediaControls } from "./useMediaControls";
import { resetAdvanceGuard } from "../utils/playerError";
import {
  abortCurrentIntent,
  beginIntent,
  commitIfCurrent,
  type IntentHandle,
} from "./player/playbackIntent";
import { consumeRestoreResume } from "./player/restoreResume";

export { PLAYER_STOP_EVENT } from "./player/usePlayerLifecycle";

function isSignalAborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

/** Best-effort scheduler priority sync for a resumed Telegram track. */
function syncTelegramPlayback(track: Track | null): void {
  if (track === null || !isTelegramTrack(track)) return;
  const target = parseTelegramTrackId(track.id);
  if (target === null) return;
  void setTelegramPlayback(target.peerId, target.messageId).catch(
    (e: unknown) => {
      void logUsePlayer("warn", `telegram-set-playback-fail: ${errMsg(e)}`);
    },
  );
}

export const usePlayer = (accessToken: string | null) => {
  const { t } = useTranslation();
  const audio = AudioController.getInstance();
  const {
    currentTrack,
    setCurrentTrack,
    loadNonce,
    triggerReload,
    isPlaying,
    setIsPlaying,
    isDownloading,
    setIsDownloading,
    playMode,
    setPlayMode,
    originalQueue,
    setOriginalQueue,
    playbackQueue,
    setPlaybackQueue,
    resetBrokenTracks,
  } = usePlayerStore(
    useShallow((state) => ({
      currentTrack: state.currentTrack,
      setCurrentTrack: state.setCurrentTrack,
      loadNonce: state.loadNonce,
      triggerReload: state.triggerReload,
      isPlaying: state.isPlaying,
      setIsPlaying: state.setIsPlaying,
      isDownloading: state.isDownloading,
      setIsDownloading: state.setIsDownloading,
      playMode: state.playMode,
      setPlayMode: state.setPlayMode,
      originalQueue: state.originalQueue,
      setOriginalQueue: state.setOriginalQueue,
      playbackQueue: state.playbackQueue,
      setPlaybackQueue: state.setPlaybackQueue,
      resetBrokenTracks: state.resetBrokenTracks,
    })),
  );

  // F7-1: playMode persist must wait until the session restore finished
  // reading drplay_playmode, or the mount-time default write clobbers it.
  const [sessionHydrated, setSessionHydrated] = useState(false);
  const handleSessionHydrated = useCallback(() => {
    setSessionHydrated(true);
  }, []);

  // Load session from IDB
  usePlayerSession(
    setCurrentTrack,
    setOriginalQueue,
    setPlaybackQueue,
    setPlayMode,
    triggerReload,
    handleSessionHydrated,
  );

  const handlePlayTrackRef = useRef<typeof handlePlayTrack>(undefined);
  // R5b/R3.1a: handle of the in-flight RESUME intent owned by
  // handleTogglePlay. Kept while its token fetch is pending, cleared when it
  // settles — the else-branch pause uses it to abort exactly that attempt
  // (never a play-attempt owned by handlePlayTrack: a newer intent already
  // made that handle non-current).
  const resumeIntentRef = useRef<IntentHandle | null>(null);
  const stableHandlePlayTrack = useCallback(
    (
      track: Track,
      contextQueue?: Track[],
      isNavigation?: boolean,
      driveItems?: ReadonlyArray<QueueDriveItem>,
      activeTab?: TabKey,
      resumeFromWatch?: boolean,
    ) => {
      void handlePlayTrackRef.current?.(
        track,
        contextQueue,
        isNavigation,
        driveItems,
        activeTab,
        resumeFromWatch,
      );
    },
    [],
  );

  // Initialize queue handlers
  const {
    handleNextTrack,
    handlePrevTrack,
    handleTogglePlayMode,
    handleSetPlayMode,
    updateQueueContext,
  } = usePlayerQueue(
    currentTrack,
    playbackQueue,
    originalQueue,
    playMode,
    setPlaybackQueue,
    setOriginalQueue,
    setPlayMode,
    stableHandlePlayTrack,
  );

  // R2.3 (RC-5): playback policy (error/ended/play handling, mark-broken,
  // storm guard + banner cooldown, repeat-one replay) lives in the hook layer
  // now. Mounted ONCE here at app level — PlayerBar no longer subscribes to
  // these engine events. Auto-advance calls the same handleNextTrack App wires
  // into the PlayerBar onNextTrack prop.
  usePlayerPlaybackPolicy({ onNextTrack: handleNextTrack });

  // Skip segments (intro/outro/sponsor/...): loading, the per-tick auto-skip
  // decision and the manual-mode prompt state. Mounted here, next to the
  // playback policy, so segments work with no player UI mounted at all —
  // PlayerBar, NowPlaying and PiP only READ the store this hook maintains.
  usePlayerSkipSegments();

  usePlayerLifecycle({
    isPlaying,
    playMode,
    hydrated: sessionHydrated,
    setCurrentTrack,
    setIsPlaying,
    setOriginalQueue,
    setPlaybackQueue,
    resetBrokenTracks,
  });

  const { handlePlayTrack } = usePlayerTrackPlayback(accessToken, {
    updateQueueContext,
  });

  // Live sports recovery (Slice C3): detection + bounded auto rescue.
  useSportsRecovery();

  useEffect(() => {
    handlePlayTrackRef.current = handlePlayTrack;
  }, [handlePlayTrack]);

  // Shared pause path for the PlayerBar toggle and tab-entry auto-pause.
  // Playing: abort a pending resume intent first (so a late token cannot flip
  // playback back on), commit isPlaying=false with source "intent", then pause
  // the engine. Already paused: only cancel a pending resume intent if one
  // exists; never call audio.pause()/playTrack() or commit.
  const pausePlaybackIfPlaying = useCallback(() => {
    const { isPlaying: currentIsPlaying } = usePlayerStore.getState();
    const resumeIntent = resumeIntentRef.current;
    const hasPendingResume = resumeIntent?.isCurrent() === true;
    if (!currentIsPlaying && !hasPendingResume) return;
    if (hasPendingResume) {
      abortCurrentIntent();
    }
    if (!currentIsPlaying) return;
    commitIsPlaying("intent", false);
    const committedTrack = usePlayerStore.getState().currentTrack;
    if (committedTrack) {
      audio.pause();
    }
  }, [audio]);

  const handleTogglePlay = useCallback(async () => {
    if (currentTrack) {
      if (!currentTrack.streamUrl && !isPlaying) {
        // R3.1a: the resume attempt is a USER intent — it supersedes any older
        // in-flight attempt and is itself superseded/aborted by a newer one or
        // by an epoch bump (delete/logout).
        const intent = beginIntent("resume");
        const signal = intent.abortSignal;
        const telegram = isTelegramTrack(currentTrack);
        const source3 = isSource3Track(currentTrack);
        const stp = !source3 && isStpTrack(currentTrack);
        const sports = !source3 && !stp && isSportsTrack(currentTrack);
        const hhpanda =
          !source3 && !stp && !sports && isHhpandaTrack(currentTrack);
        const telegramTarget = telegram
          ? parseTelegramTrackId(currentTrack.id)
          : null;
        const manifestTarget =
          telegram && telegramTarget === null
            ? telegramManifestPlaybackTarget(currentTrack)
            : null;
        if (telegram && telegramTarget === null && manifestTarget === null) {
          showErrorToast(t("player.playback_failed"));
          return;
        }
        const prefetchedUrl =
          telegram || hhpanda || stp || source3 || sports
            ? undefined
            : getPrefetchedStreamUrl(currentTrack.id);

        if (prefetchedUrl) {
          setCurrentTrack((prev) =>
            prev ? { ...prev, streamUrl: prefetchedUrl } : prev,
          );
          triggerReload();
          commitIsPlaying("intent", true);
          // R3.5: engine command at the resume intent's commit point (the
          // PlayerBar bridge is gone). Read the store for the committed track
          // so the engine gets the same object the UI renders.
          const resumed = usePlayerStore.getState().currentTrack;
          if (resumed) {
            void audio.playTrack(resumed, consumeRestoreResume(resumed.id));
          }
          intent.end();
          return;
        }

        setIsDownloading(true);
        resumeIntentRef.current = intent;
        let hhpandaSource: HhpandaPlaybackSource | null = null;
        let stpSource: StpPlaybackSource | null = null;
        let source3Source: Source3PlaybackSource | null = null;
        let sportsSource: SportsPlaybackSource | null = null;
        try {
          if (telegram && telegramTarget !== null) {
            await prepareTelegramTransfer(
              telegramTarget.peerId,
              telegramTarget.messageId,
            );
            if (signal.aborted) return;
            await setTelegramPlayback(
              telegramTarget.peerId,
              telegramTarget.messageId,
            );
          } else if (manifestTarget !== null) {
            // Virtual manifest playback needs no per-message prepare; the
            // stream proxy fetches each part on demand.
          } else if (sports) {
            usePlayerStore.getState().setErrorInfo(null);
            try {
              sportsSource = await resolveSportsPlaybackSource(currentTrack, {
                signal,
              });
            } catch (e: unknown) {
              if (isAbortError(e)) return;
              void logUsePlayer(
                "warn",
                `sports-resume-fail: ${sportsPlaybackErrorCode(e)}`,
              );
              const message = t(sportsPlaybackMessageKey(e));
              usePlayerStore.getState().setErrorInfo({
                code: "sports_stream_error",
                message,
                ...(currentTrack.sports?.matchId !== undefined
                  ? { sportsMatchId: currentTrack.sports.matchId }
                  : {}),
              });
              showErrorToast(message);
              return;
            }
            if (signal.aborted) return;
          } else if (source3) {
            try {
              source3Source = await resolveSource3PlaybackSource(currentTrack, {
                signal,
              });
            } catch (e: unknown) {
              if (isAbortError(e)) return;
              void logUsePlayer(
                "warn",
                `video-source-3-resume-fail: ${errMsg(e)}`,
              );
              showErrorToast(t(source3PlaybackMessageKey(e)));
              return;
            }
            if (signal.aborted) return;
          } else if (stp) {
            try {
              stpSource = await resolveStpPlaybackSource(currentTrack, {
                signal,
              });
            } catch (e: unknown) {
              if (isAbortError(e)) return;
              void logUsePlayer(
                "warn",
                `video-source-2-resume-fail: ${errMsg(e)}`,
              );
              showErrorToast(t(stpPlaybackMessageKey(e)));
              return;
            }
            if (signal.aborted) return;
          } else if (hhpanda) {
            try {
              hhpandaSource = await resolveHhpandaPlaybackSource(currentTrack, {
                signal,
              });
            } catch (e: unknown) {
              if (isAbortError(e)) return;
              void logUsePlayer("warn", `hhpanda-resume-fail: ${errMsg(e)}`);
              showErrorToast(t(hhpandaPlaybackMessageKey(e)));
              return;
            }
            if (signal.aborted) return;
          } else {
            const freshToken = await getValidToken(false, signal);

            // guard (UTP-1 parity): the LEAD token-refresh branch does not race
            // the signal, so an aborted attempt resumes here — never commit it.
            if (signal.aborted) return;

            if (!freshToken) {
              setIsDownloading(false);
              return;
            }
          }
          if (isSignalAborted(signal)) return;

          const url =
            sportsSource !== null
              ? sportsSource.url
              : source3Source !== null
                ? source3Source.url
                : stpSource !== null
                  ? stpSource.url
                  : hhpandaSource !== null
                    ? hhpandaSource.url
                    : telegram && telegramTarget !== null
                      ? (getPrefetchedStreamUrl(currentTrack.id) ??
                        buildTelegramStreamMarker(telegramTarget))
                      : manifestTarget !== null
                        ? (getPrefetchedStreamUrl(currentTrack.id) ??
                          buildTelegramStreamMarker({
                            peerId: manifestTarget.peerId,
                            messageId: manifestTarget.messageId,
                          }))
                        : currentTrack.resourceKey !== undefined
                          ? buildStreamUrl(
                              currentTrack.id,
                              currentTrack.originalName,
                              currentTrack.resourceKey,
                            )
                          : buildStreamUrl(
                              currentTrack.id,
                              currentTrack.originalName,
                            );

          commitIfCurrent(intent.id, () => {
            setCurrentTrack((prev) =>
              prev
                ? {
                    ...prev,
                    ...(telegram ? { source: "telegram" as const } : {}),
                    ...(source3 &&
                    source3Source?.subtitleUrl !== undefined &&
                    prev.source3 !== undefined
                      ? {
                          source3: {
                            ...prev.source3,
                            subtitle: source3Source.subtitleUrl,
                          },
                        }
                      : {}),
                    streamUrl: url,
                  }
                : prev,
            );
            if (!source3) releaseSource3Playback();
            triggerReload();
            commitIsPlaying("intent", true);
            // R3.5: engine command at commit, same as the prefetched path.
            const resumed = usePlayerStore.getState().currentTrack;
            if (resumed) {
              void audio.playTrack(resumed, consumeRestoreResume(resumed.id));
            }
          });
        } catch (e: unknown) {
          if (isAbortError(e)) return;
          void logUsePlayer("error", `stream-url-resume-fail: ${errMsg(e)}`);
          showErrorToast(
            sports
              ? t(sportsPlaybackMessageKey(e))
              : source3
                ? t(source3PlaybackMessageKey(e))
                : stp
                  ? t(stpPlaybackMessageKey(e))
                  : hhpanda
                    ? t(hhpandaPlaybackMessageKey(e))
                    : t("player.playback_failed"),
          );
        } finally {
          if (resumeIntentRef.current === intent)
            resumeIntentRef.current = null;
          // Owner-check, not `!signal.aborted`: a user-pause abort keeps this
          // attempt current (abortCurrentIntent does not retire the handle),
          // so the spinner it set must still be cleared; a superseded attempt
          // skips this and leaves the newer attempt's spinner alone.
          if (intent.isCurrent()) setIsDownloading(false);
          intent.end();
        }
      } else {
        const { isPlaying: currentIsPlaying } = usePlayerStore.getState();
        if (currentIsPlaying) {
          // R5b/RC-6 pause branch lives in the shared helper so playerbar
          // toggle and editor-entry auto-pause cannot drift.
          pausePlaybackIfPlaying();
        } else {
          commitIsPlaying("intent", true);
          // R3.5: engine command at the resume intent's commit point; resume
          // replays the committed store track and consumes the one-shot
          // restore hint exactly like the bridge did.
          const committedTrack = usePlayerStore.getState().currentTrack;
          if (committedTrack) {
            syncTelegramPlayback(committedTrack);
            void audio.playTrack(
              committedTrack,
              consumeRestoreResume(committedTrack.id),
            );
          }
        }
      }
    }
  }, [
    currentTrack,
    triggerReload,
    setIsDownloading,
    setCurrentTrack,
    isPlaying,
    audio,
    t,
    pausePlaybackIfPlaying,
  ]);

  // Bridge the OS media surface (Windows flyout / keyboard media keys) to the
  // existing player handlers. The native SMTC session lives in Rust
  // (src-tauri/src/media_controls.rs) — this hook only routes its events and
  // pushes state snapshots, so queue/playback logic stays single-sourced here.
  // F7-7 parity: media keys are manual transport entry points, same as the
  // PlayerBar buttons/keyboard — they must reset the storm guard before
  // delegating. Auto-advance calls handleNextTrack directly (never through
  // here), so it stays guarded. Do NOT move the reset into the raw handlers.
  useMediaControls({
    onTogglePlay: () => {
      resetAdvanceGuard();
      void handleTogglePlay();
    },
    onNext: () => {
      resetAdvanceGuard();
      handleNextTrack();
    },
    onPrev: () => {
      resetAdvanceGuard();
      handlePrevTrack();
    },
  });

  return {
    currentTrack,
    setCurrentTrack,
    loadNonce,
    triggerReload,
    isPlaying,
    setIsPlaying,
    isDownloading,
    playbackQueue,
    playMode,
    handlePlayTrack,
    handleNextTrack,
    handlePrevTrack,
    handleTogglePlay,
    pausePlaybackIfPlaying,
    handleTogglePlayMode,
    handleSetPlayMode,
  };
};
