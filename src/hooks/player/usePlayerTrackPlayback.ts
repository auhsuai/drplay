import { useEffect, useRef, useCallback } from "react";
import { useTranslation } from "react-i18next";
import { useShallow } from "zustand/react/shallow";
import type { Track } from "../../types";
import { recordPlay } from "../../utils/history";
import {
  manifestErrorKey,
  telegramManifestPlaybackTarget,
} from "../../utils/telegramManifest";
import { getTrackMetadata, metadataCache } from "../../utils/metadata";
import { identityFromFile } from "../../utils/metadata/identity";
import { getValidToken } from "../../utils/apiClient";
import {
  getPrefetchedStreamUrl,
  buildStreamUrl,
} from "../../utils/streamPrefetcher";
import { showErrorToast } from "../../utils/simpleToast";
import {
  bufferAheadSecs,
  buildTelegramStreamMarker,
  isTelegramTrack,
  parseTelegramTrackId,
  prefetchTelegramTrack,
  prepareTelegramTransfer,
  reportTelegramBuffer,
  setTelegramPlayback,
  type TelegramTransferMetadata,
} from "../../utils/telegram";
import { isAbortError, resolveNextTrack } from "./utils";
import { isHhpandaTrack } from "../../utils/hhpandaRoot";
import { isStpTrack } from "../../utils/sieutamphimRoot";
import { isSource3Track } from "../../utils/source3Root";
import { isSportsTrack } from "../../utils/sportsRoot";
import { isSportsRecordingTrack } from "../../utils/sportsRecordings";
import {
  notifySportsManualSwitch,
  resetSportsRecoveryState,
} from "../../utils/sportsRecovery";
import {
  resolveSportsPlaybackSource,
  sportsPlaybackErrorCode,
  sportsPlaybackMessageKey,
  type SportsPlaybackSource,
} from "../../utils/sportsPlayback";
import {
  releaseSource3Playback,
  resolveSource3PlaybackSource,
  source3PlaybackMessageKey,
  type Source3PlaybackSource,
} from "../../utils/source3Playback";
import {
  hhpandaPlaybackMessageKey,
  releaseHhpandaPlayback,
  resolveHhpandaPlaybackSource,
  type HhpandaPlaybackSource,
} from "../../utils/hhpandaPlayback";
import {
  releaseStpPlayback,
  resolveStpPlaybackSource,
  stpPlaybackMessageKey,
  type StpPlaybackSource,
} from "../../utils/sieutamphimPlayback";
import { onceAfterFirstAudio } from "./deferOnce";
import { METADATA_DEFER_FALLBACK_MS } from "./metadataDefer";
import {
  clearTelegramPlaybackIfTrack,
  errMsg,
  logUsePlayer,
  PLAYER_STOP_EVENT,
} from "./usePlayerLifecycle";
import type { QueueDriveItem } from "./usePlayerQueue";
import type { TabKey } from "../../utils/driveConstants";
import { usePlayerStore } from "../../store/playerStore";
import { commitIsPlaying } from "../../store/playbackCommit";
import { AudioController } from "../../lib/AudioController";
import {
  finishPlaybackTimeline,
  markPlayback,
  startPlaybackTimeline,
} from "../../lib/playbackTiming";
import { consumeRestoreResume } from "./restoreResume";
import { getWatchResumeStart } from "../../utils/watchResume";
import { isResumePlaybackEnabled } from "../../utils/displaySettings";
import {
  abortCurrentIntent,
  beginIntent,
  commitIfCurrent,
  getCurrentIntentSignal,
  type IntentHandle,
} from "./playbackIntent";

export interface TrackPlaybackDeps {
  updateQueueContext: (
    track: Track,
    contextQueue?: Track[],
    driveItems?: ReadonlyArray<QueueDriveItem>,
    activeTab?: TabKey,
  ) => Track;
}

export function usePlayerTrackPlayback(
  accessToken: string | null,
  { updateQueueContext }: TrackPlaybackDeps,
) {
  const { t } = useTranslation();
  const { triggerReload, setIsDownloading, setCurrentTrack } = usePlayerStore(
    useShallow((state) => ({
      triggerReload: state.triggerReload,
      setIsDownloading: state.setIsDownloading,
      setCurrentTrack: state.setCurrentTrack,
    })),
  );

  // R3.1a: the play attempt's identity/abort lifecycle lives in the playback
  // intent controller now (supersede, epoch, abort). This ref only lets the
  // hook retire the attempt IT still owns on unmount — end() is a no-op for a
  // handle a newer intent already superseded.
  const intentRef = useRef<IntentHandle | null>(null);
  // P1 pre-play gate: fileId of the most recently BLOCKED track. A second
  // consecutive click on the same id forces playback; any other user click
  // (different track or unflagged) resets it.
  const blockedStreamRef = useRef<string | undefined>(undefined);

  const beginPlayIntent = (): IntentHandle => {
    const intent = beginIntent("play");
    intentRef.current = intent;
    return intent;
  };

  // Why: the controller grants a new play intent by superseding the previous
  // one (same swap the old AbortController ref did), so callers get the fresh
  // signal directly. Kept as the hook's public entry for attempt-supersede
  // tests and any resume-style caller that only needs the signal.
  const createAbortSignal = (): AbortSignal => beginPlayIntent().abortSignal;

  // Why: isDownloading is shared by every attempt; a superseded attempt must
  // only clear the spinner it still owns (same signal as the current intent) —
  // a later attempt has already set its own state on the same flag.
  const isCurrentAttempt = (signal: AbortSignal): boolean =>
    getCurrentIntentSignal() === signal;

  // Why a call and not an inline `signal.aborted`: TypeScript narrows a
  // previously-checked `signal.aborted` to false and never widens it across an
  // `await`, so a second inline check reads as dead code (lint) even though an
  // abort can land while the stored-playhead read is pending. Re-reading the
  // live flag through a call keeps that check honest — same pattern as
  // usePlayerSession's `isAborted`.
  const isAborted = (signal: AbortSignal): boolean => signal.aborted;

  useEffect(() => {
    const clearIfTelegram = () => {
      clearTelegramPlaybackIfTrack(usePlayerStore.getState().currentTrack);
    };
    const handleStop = () => {
      clearIfTelegram();
      releaseHhpandaPlayback();
      releaseStpPlayback();
      releaseSource3Playback();
      // Abort the active attempt (whatever owns it now) AND this hook's own
      // last signal even if that intent already ended: the deferred
      // metadata/SW continuations hang off it and must drop on stop.
      abortCurrentIntent();
      intentRef.current?.abort();
    };
    window.addEventListener(PLAYER_STOP_EVENT, handleStop);
    return () => {
      window.removeEventListener(PLAYER_STOP_EVENT, handleStop);
      clearIfTelegram();
      releaseHhpandaPlayback();
      releaseStpPlayback();
      releaseSource3Playback();
      abortCurrentIntent();
      intentRef.current?.abort();
      // Retire the attempt this hook still owns: a pending token await must
      // not leave a module-global user intent guarding system lanes after the
      // hook is gone (its commit is already blocked by the abort).
      intentRef.current?.end();
      // The spinner's owner is gone; a later attempt will set its own state.
      setIsDownloading(false);
    };
  }, [setIsDownloading]);

  // Buffer-ahead telemetry for the Telegram scheduler: mpv reports cached
  // seekable ranges via cacheState -> progress, and time-pos advances move the
  // playhead relative to those ranges. Only the active Telegram track reports.
  useEffect(() => {
    const audio = AudioController.getInstance();
    const report = () => {
      const { currentTrack: current, isPlaying } = usePlayerStore.getState();
      if (current === null || !isTelegramTrack(current)) return;
      if (!isPlaying) return;
      if (
        typeof audio.getCurrentTrackId === "function" &&
        audio.getCurrentTrackId() !== current.id
      ) {
        return;
      }
      if (typeof audio.getBuffered !== "function") return;
      const snapshot = audio.getBuffered();
      const ahead = bufferAheadSecs(snapshot);
      if (ahead === null) return;
      // At EOF there is nothing left to buffer; reporting 0 ahead would keep
      // the scheduler treating the finished track as starved.
      if (
        typeof snapshot.duration === "number" &&
        Number.isFinite(snapshot.duration) &&
        snapshot.duration > 0 &&
        snapshot.currentTime >= snapshot.duration
      ) {
        return;
      }
      void reportTelegramBuffer(ahead).catch((e: unknown) => {
        void logUsePlayer("warn", `telegram-report-buffer-fail: ${errMsg(e)}`);
      });
    };
    const offTime = audio.on("timeupdate", report);
    const offProgress = audio.on("progress", report);
    return () => {
      offTime();
      offProgress();
    };
  }, []);

  const handlePlayTrack = useCallback(
    async (
      track: Track,
      contextQueue?: Track[],
      isNavigation: boolean = false,
      driveItems?: ReadonlyArray<QueueDriveItem>,
      activeTab?: TabKey,
      resumeFromWatch: boolean = false,
    ) => {
      const isSource3 = isSource3Track(track);
      const isStp = !isSource3 && isStpTrack(track);
      const isSports = !isSource3 && !isStp && isSportsTrack(track);
      const isRecording = isSportsRecordingTrack(track);
      const isHhpanda =
        !isSource3 && !isStp && !isSports && isHhpandaTrack(track);
      const manifest = track.telegramManifest;
      const manifestTarget =
        manifest === undefined ? null : telegramManifestPlaybackTarget(track);
      if (manifest !== undefined && manifestTarget === null) {
        const reason =
          manifest.status === "incomplete"
            ? t("telegram.manifest.play_unavailable_incomplete", {
                missing: manifest.missingCount,
                corrupt: manifest.corruptCount,
              })
            : manifest.status === "invalid"
              ? `${t("telegram.manifest.play_unavailable_invalid")} ${t(
                  manifestErrorKey(manifest.errorCode),
                )}`
              : t("telegram.manifest.play_unavailable_ok");
        showErrorToast(reason);
        return;
      }
      const isTelegram = isTelegramTrack(track);
      const isTelegramManifest = manifestTarget !== null;
      const telegramTarget =
        isTelegram && !isTelegramManifest
          ? parseTelegramTrackId(track.id)
          : null;
      if (
        !accessToken &&
        !isTelegram &&
        !isHhpanda &&
        !isStp &&
        !isSource3 &&
        !isSports &&
        !isRecording
      ) {
        return;
      }
      if (isTelegram && !isTelegramManifest && telegramTarget === null) {
        showErrorToast(t("player.playback_failed"));
        return;
      }

      const { currentTrack } = usePlayerStore.getState();

      if (
        currentTrack?.id === track.id &&
        !isNavigation &&
        !(isHhpanda && currentTrack.streamUrl === "") &&
        !(isStp && currentTrack.streamUrl === "") &&
        !(isSource3 && currentTrack.streamUrl === "") &&
        !(isSports && currentTrack.streamUrl === "")
      ) {
        if (!usePlayerStore.getState().isPlaying) {
          commitIsPlaying("intent", true);
          // R3.5: the intent layer issues the engine command at commit time
          // (the PlayerBar bridge is gone). Same-track = the engine's resume
          // lane; the one-shot restore hint is still consumed here so a
          // click on the restored track resumes at the restored position.
          void AudioController.getInstance().playTrack(
            currentTrack,
            consumeRestoreResume(currentTrack.id),
          );
        }
        return;
      }

      // P1 pre-play gate — user-initiated clicks only (auto-advance enters
      // with isNavigation=true and must keep attempting flagged tracks: the
      // queue has no filter and its format_error guard still advances past a
      // failing file). The card metadata pipeline has normally already parsed
      // the entry into metadataCache by click time, so the flag read is
      // synchronous and a blocked click never delays or disturbs current
      // playback, any session state, or restoreDuration. First click on a
      // flagged track: toast + remember the id; an immediate second click on
      // the SAME id forces playback (user override — the browser may still
      // surface a real format error, which is their call).
      if (!isNavigation) {
        const cached = metadataCache.get(track.id);
        if (cached?.streamUnplayable === true) {
          if (blockedStreamRef.current === track.id) {
            blockedStreamRef.current = undefined;
          } else {
            blockedStreamRef.current = track.id;
            showErrorToast(
              t(
                "player.stream_unplayable",
                "This track can't be streamed (moov at file end). Press play again to try.",
              ),
            );
            return;
          }
        } else if (blockedStreamRef.current !== undefined) {
          blockedStreamRef.current = undefined;
        }
      }

      let targetTrack = track;
      if (!isNavigation) {
        targetTrack = updateQueueContext(
          track,
          contextQueue,
          driveItems,
          activeTab,
        );
      }

      // Resume-from-watch-position is a USER selection concern only: a direct
      // card/row click (isNavigation=false) or the queue panel's explicit
      // selection (isNavigation=true + resumeFromWatch=true) continues where
      // the user left off. Auto next/prev stays a plain advance (start at 0),
      // and the same-track branch above is the engine's own resume lane, so it
      // never reads or seeks a stored playhead.
      const wantsResume = !isSports && (!isNavigation || resumeFromWatch);

      const intent = beginPlayIntent();
      const signal = intent.abortSignal;
      // Started next to the token await (not before the pre-play gate) so a
      // blocked/overridden click costs no IDB read. The one-shot session
      // restore hint still wins at commit time — see consumeRestoreResume
      // below; this read is only the fallback for a normal click.
      const watchResumePromise =
        wantsResume && isResumePlaybackEnabled()
          ? getWatchResumeStart(track.id)
          : Promise.resolve<number | undefined>(undefined);
      // Timing: `startPlaybackTimeline` stamps the intent stage itself, so the
      // click lands here — the one place every user/auto play attempt passes.
      startPlaybackTimeline(targetTrack.id);

      commitIsPlaying("intent", false);
      setIsDownloading(true);

      // NOTE: no page-side prefetch fetch here. The old warm-up fetch was
      // dead weight: public/sw.js answers upstream Drive fetches with
      // `cache: 'no-store'`, so a page-side Range warm-up never lands in the
      // Chromium HTTP cache (and re-enabling that cache is not safe — see the
      // sw.js comment on Chromium bug #1026867 / PIPELINE_ERROR_READ).

      const prefetchedUrl =
        isTelegram || isHhpanda || isStp || isSource3 || isSports || isRecording
          ? undefined
          : getPrefetchedStreamUrl(targetTrack.id);

      try {
        let freshToken: string | null = null;
        let telegramMetadata: TelegramTransferMetadata | null = null;
        let hhpandaSource: HhpandaPlaybackSource | null = null;
        let stpSource: StpPlaybackSource | null = null;
        let source3Source: Source3PlaybackSource | null = null;
        let sportsSource: SportsPlaybackSource | null = null;
        if (isTelegram && telegramTarget !== null) {
          telegramMetadata = await prepareTelegramTransfer(
            telegramTarget.peerId,
            telegramTarget.messageId,
          );
          if (signal.aborted) {
            finishPlaybackTimeline("aborted");
            if (isCurrentAttempt(signal)) setIsDownloading(false);
            return;
          }
          await setTelegramPlayback(
            telegramTarget.peerId,
            telegramTarget.messageId,
          );
          if (isAborted(signal)) {
            finishPlaybackTimeline("aborted");
            if (isCurrentAttempt(signal)) setIsDownloading(false);
            return;
          }
          markPlayback("token", { trackId: targetTrack.id });
        } else if (isTelegramManifest) {
          markPlayback("token", { trackId: targetTrack.id });
        } else if (isSports) {
          resetSportsRecoveryState(targetTrack.sports?.matchId);
          notifySportsManualSwitch(targetTrack.sports?.matchId);
          usePlayerStore.getState().setErrorInfo(null);
          try {
            sportsSource = await resolveSportsPlaybackSource(targetTrack, {
              signal,
            });
          } catch (e: unknown) {
            if (isAbortError(e)) {
              finishPlaybackTimeline("aborted");
              if (isCurrentAttempt(signal)) setIsDownloading(false);
              return;
            }
            finishPlaybackTimeline("error");
            void logUsePlayer(
              "warn",
              `sports-play-fail: ${sportsPlaybackErrorCode(e)}`,
            );
            const message = t(sportsPlaybackMessageKey(e));
            usePlayerStore.getState().setErrorInfo({
              code: "sports_stream_error",
              message,
              ...(targetTrack.sports?.matchId !== undefined
                ? { sportsMatchId: targetTrack.sports.matchId }
                : {}),
            });
            showErrorToast(message);
            if (isCurrentAttempt(signal)) setIsDownloading(false);
            return;
          }
          if (isAborted(signal)) {
            finishPlaybackTimeline("aborted");
            if (isCurrentAttempt(signal)) setIsDownloading(false);
            return;
          }
          markPlayback("token", { trackId: targetTrack.id });
        } else if (isRecording) {
          // Local saved recording: no Drive token or stream resolution needed.
          markPlayback("token", { trackId: targetTrack.id });
        } else if (isSource3) {
          try {
            source3Source = await resolveSource3PlaybackSource(targetTrack, {
              signal,
            });
          } catch (e: unknown) {
            if (isAbortError(e)) {
              finishPlaybackTimeline("aborted");
              if (isCurrentAttempt(signal)) setIsDownloading(false);
              return;
            }
            finishPlaybackTimeline("error");
            void logUsePlayer("warn", `video-source-3-play-fail: ${errMsg(e)}`);
            showErrorToast(t(source3PlaybackMessageKey(e)));
            if (isCurrentAttempt(signal)) setIsDownloading(false);
            return;
          }
          if (isAborted(signal)) {
            finishPlaybackTimeline("aborted");
            if (isCurrentAttempt(signal)) setIsDownloading(false);
            return;
          }
          markPlayback("token", { trackId: targetTrack.id });
        } else if (isStp) {
          try {
            stpSource = await resolveStpPlaybackSource(targetTrack, {
              signal,
            });
          } catch (e: unknown) {
            if (isAbortError(e)) {
              finishPlaybackTimeline("aborted");
              if (isCurrentAttempt(signal)) setIsDownloading(false);
              return;
            }
            finishPlaybackTimeline("error");
            void logUsePlayer("warn", `video-source-2-play-fail: ${errMsg(e)}`);
            showErrorToast(t(stpPlaybackMessageKey(e)));
            if (isCurrentAttempt(signal)) setIsDownloading(false);
            return;
          }
          if (isAborted(signal)) {
            finishPlaybackTimeline("aborted");
            if (isCurrentAttempt(signal)) setIsDownloading(false);
            return;
          }
          markPlayback("token", { trackId: targetTrack.id });
        } else if (isHhpanda) {
          try {
            hhpandaSource = await resolveHhpandaPlaybackSource(targetTrack, {
              signal,
            });
          } catch (e: unknown) {
            if (isAbortError(e)) {
              finishPlaybackTimeline("aborted");
              if (isCurrentAttempt(signal)) setIsDownloading(false);
              return;
            }
            finishPlaybackTimeline("error");
            void logUsePlayer("warn", `hhpanda-play-fail: ${errMsg(e)}`);
            showErrorToast(t(hhpandaPlaybackMessageKey(e)));
            if (isCurrentAttempt(signal)) setIsDownloading(false);
            return;
          }
          if (isAborted(signal)) {
            finishPlaybackTimeline("aborted");
            if (isCurrentAttempt(signal)) setIsDownloading(false);
            return;
          }
          markPlayback("token", { trackId: targetTrack.id });
        } else {
          freshToken = await getValidToken(false, signal).catch(
            (e: unknown) => {
              if (isAbortError(e)) throw e;
              void logUsePlayer("warn", `token-refresh-fail: ${errMsg(e)}`);
              return null;
            },
          );

          // guard UTP-1: the LEAD token-refresh branch does not race the signal,
          // so an aborted attempt resumes here — never commit it. Clear the
          // spinner only while this attempt still owns it: on supersede the ref
          // already points at the newer controller, whose spinner must survive.
          if (signal.aborted) {
            // Timing: an aborted attempt is terminal — report it (one entry)
            // instead of leaving its marks to be mistaken for the next click.
            finishPlaybackTimeline("aborted");
            if (isCurrentAttempt(signal)) setIsDownloading(false);
            return;
          }

          if (!freshToken) {
            setIsDownloading(false);
            showErrorToast(t("player.playback_failed"));
            finishPlaybackTimeline("no-token");
            return;
          }

          // Timing: the access token is in hand, so the commit below is the next
          // controllable step.
          markPlayback("token", { trackId: targetTrack.id });
        }

        // The stored-playhead read runs alongside the token fetch, so it is
        // awaited here — after the token's own abort guard, before the commit.
        // A supersede/stop while it was pending must still drop the attempt.
        const watchResume = await watchResumePromise;
        if (isAborted(signal)) {
          finishPlaybackTimeline("aborted");
          if (isCurrentAttempt(signal)) setIsDownloading(false);
          return;
        }

        const streamUrl = isRecording
          ? targetTrack.streamUrl
          : sportsSource !== null
            ? sportsSource.url
            : source3Source !== null
              ? source3Source.url
              : stpSource !== null
                ? stpSource.url
                : hhpandaSource !== null
                  ? hhpandaSource.url
                  : manifestTarget !== null
                    ? (getPrefetchedStreamUrl(targetTrack.id) ??
                      buildTelegramStreamMarker({
                        peerId: manifestTarget.peerId,
                        messageId: manifestTarget.messageId,
                      }))
                    : isTelegram && telegramTarget !== null
                      ? (getPrefetchedStreamUrl(targetTrack.id) ??
                        buildTelegramStreamMarker(telegramTarget))
                      : prefetchedUrl ||
                        (targetTrack.resourceKey !== undefined
                          ? buildStreamUrl(
                              targetTrack.id,
                              targetTrack.originalName,
                              targetTrack.resourceKey,
                            )
                          : buildStreamUrl(
                              targetTrack.id,
                              targetTrack.originalName,
                            ));
        // R3.1a: this is the play intent's commit point — a superseded attempt
        // (newer user intent) or an epoch-invalidated one (delete/logout) must
        // not touch store/engine/recordPlay even if its token resolves late.
        // R3.5: the engine command belongs HERE now, at commit (audit RC-1) —
        // the PlayerBar bridge no longer turns the store commit into a
        // `playTrack` call, so a stale attempt can never reach the engine.
        const committedTrack: Track = {
          ...targetTrack,
          ...(isTelegram ? { source: "telegram" as const } : {}),
          ...(telegramMetadata !== null && telegramMetadata.durationSecs > 0
            ? { restoreDuration: telegramMetadata.durationSecs }
            : {}),
          ...(isSource3 &&
          source3Source?.subtitleUrl !== undefined &&
          targetTrack.source3 !== undefined
            ? {
                source3: {
                  ...targetTrack.source3,
                  subtitle: source3Source.subtitleUrl,
                },
              }
            : {}),
          streamUrl,
        };
        const committed = commitIfCurrent(intent.id, () => {
          if (!isTelegram) {
            clearTelegramPlaybackIfTrack(currentTrack);
          }
          if (!isHhpanda) {
            releaseHhpandaPlayback();
          }
          if (!isStp) {
            releaseStpPlayback();
          }
          if (!isSource3) {
            releaseSource3Playback();
          }
          // Timing: the commit point of the play intent (store + engine
          // command), i.e. the last thing between the token and loadfile.
          markPlayback("commit", { trackId: committedTrack.id });
          setCurrentTrack(committedTrack);
          triggerReload();
          commitIsPlaying("intent", true);
          // Session restore is a ONE-SHOT hint and stays the priority lane (a
          // restored session resumes exactly where it was parked); the stored
          // watch position is the fallback for every other user-initiated play.
          const startTime = isSports
            ? undefined
            : (consumeRestoreResume(committedTrack.id) ?? watchResume);
          void AudioController.getInstance().playTrack(
            committedTrack,
            startTime,
          );
        });
        if (!committed) return;

        if (!isSports) {
          recordPlay(targetTrack).catch((e: unknown) => {
            void logUsePlayer("warn", `recordPlay-fail: ${errMsg(e)}`);
          });
        }

        // Why: FLAC metadata (1.5MB head + 64KB chunks + next-track
        // prefetch) races mpv's first bytes for Drive quota right when its
        // cache is empty — defer this display-only fetch until audio
        // provably flows (first-audio) or the fallback fires, so the stream
        // TTFB never competes with metadata. mpv decodes from its own
        // stream header; restoreDuration only feeds SeekBar text + session.
        const metadataAudio = AudioController.getInstance();
        onceAfterFirstAudio(metadataAudio, signal, {
          trackId: targetTrack.id,
          fallbackMs: METADATA_DEFER_FALLBACK_MS,
          onFire: () => {
            // Why: first-audio (or the fallback timer) is the "playback
            // confirmed" exit — the optimistic loading state ends HERE, not at
            // URL-set time, so the spinner/disabled play button actually cover
            // the window where the new track has produced no audio yet.
            setIsDownloading(false);
            if (
              isTelegram ||
              isHhpanda ||
              isStp ||
              isSource3 ||
              isSports ||
              !freshToken
            ) {
              return;
            }
            void (async () => {
              try {
                const metadata = await getTrackMetadata(
                  targetTrack.id,
                  freshToken,
                  targetTrack.size,
                  targetTrack.originalName,
                  signal,
                  undefined,
                  // B5: the just-committed track is the playback path — its
                  // range ops must not queue behind grid cards.
                  "playback",
                  identityFromFile(targetTrack),
                );
                if (metadata.duration && !signal.aborted) {
                  setCurrentTrack((prev) =>
                    prev
                      ? { ...prev, restoreDuration: metadata.duration }
                      : prev,
                  );
                }
              } catch (e: unknown) {
                if (!isAbortError(e)) {
                  void logUsePlayer(
                    "warn",
                    `metadata-prefetch-fail: ${errMsg(e)}`,
                  );
                }
              }
            })();
          },
          // Why: a failed playback must not fetch display-only metadata for a
          // dead track — drop the pending fetch instead of wasting quota;
          // track change (a superseding intent aborts the previous signal) and
          // unmount (cleanup effect aborts) drop the stale track's fetch too.
          // Error/abort/track-change exit: the optimistic loading state must
          // not outlive the play attempt it belonged to.
          onDrop: () => {
            setIsDownloading(false);
          },
        });

        // Why: mpv reads the Rust localhost stream proxy (buildTrackProxyStreamUrl),
        // not a WebView fetch, so the SW byte-cache PREFETCH_TRACK can never be
        // consumed by playback — it only burned Drive bandwidth/quota. Removed
        // for Drive tracks (audit #10). Telegram keeps its Rust-side scheduler
        // prefetch, which the proxy's transfer service does consume; it waits
        // for first-audio so it never races loadfile + metadata for bandwidth.
        // The next track is resolved fresh at fire time because the queue may
        // change while waiting. No timeout fallback: nothing displayed or played
        // depends on the prefetch, so firing late into a dead/stuck session only
        // wastes quota.
        onceAfterFirstAudio(metadataAudio, signal, {
          trackId: targetTrack.id,
          onFire: () => {
            const { playbackQueue, playMode, brokenTrackIds } =
              usePlayerStore.getState();
            const freshNext = resolveNextTrack(
              playbackQueue,
              targetTrack,
              playMode,
              brokenTrackIds,
            );
            if (freshNext && isTelegramTrack(freshNext)) {
              const nextTarget = parseTelegramTrackId(freshNext.id);
              if (nextTarget !== null) {
                void prefetchTelegramTrack(
                  nextTarget.peerId,
                  nextTarget.messageId,
                ).catch((e: unknown) => {
                  void logUsePlayer(
                    "warn",
                    `telegram-prefetch-fail: ${errMsg(e)}`,
                  );
                });
              }
            }
          },
          // Why: a failed playback must not prefetch for a dead track — the
          // next track's own play handles its own prefetch; track change
          // (a superseding intent aborts the previous signal) and unmount
          // (cleanup effect aborts) both land here — the stale track never
          // prefetches and its listeners are freed.
          onDrop: () => {},
        });
      } catch (e: unknown) {
        if (isAbortError(e)) return;
        // Timing: the attempt ended in an exception — close it here, before
        // the catch path can be confused with a later attempt.
        finishPlaybackTimeline("error");
        void logUsePlayer("error", `network-playback-error: ${errMsg(e)}`);
        showErrorToast(
          isSports
            ? t(sportsPlaybackMessageKey(e))
            : isSource3
              ? t(source3PlaybackMessageKey(e))
              : isStp
                ? t(stpPlaybackMessageKey(e))
                : isHhpanda
                  ? t(hhpandaPlaybackMessageKey(e))
                  : isTelegram
                    ? t("player.playback_failed")
                    : t(
                        "player.exception_toast",
                        "An exception occurred! Open Developer Tools (Ctrl+Shift+I) for details.",
                      ),
        );
        setIsDownloading(false);
      } finally {
        // The intent's async work is over — the deferred metadata/SW
        // continuations keep using its signal, but a system lane may start
        // again (the user-intent guard only covers the in-flight window).
        intent.end();
      }
    },
    [
      accessToken,
      triggerReload,
      updateQueueContext,
      setIsDownloading,
      setCurrentTrack,
      t,
    ],
  );

  return {
    handlePlayTrack,
    createAbortSignal,
    isCurrentAttempt,
  };
}
