import { memo, useCallback, useState, useEffect } from "react";
import { ChevronUp } from "lucide-react";
import { useTranslation } from "react-i18next";
import { AudioController } from "../../lib/AudioController";
import { isForeignTrackEvent } from "../../lib/audioNativeEvents";
import { usePlayerStore } from "../../store/playerStore";
import type { PlayerBarProps } from "./types";
import { TrackInfo } from "./TrackInfo";
import { TransportControls } from "./TransportControls";
import { LikeButton } from "./LikeButton";
import { PlayModeButton } from "./PlayModeButton";
import { SeekBar } from "../components/SeekBar";
import { VolumeSlider } from "./VolumeSlider";
import { MoreMenu } from "../components/MoreMenu";
import { ErrorToast } from "./ErrorToast";
import { VideoTimeDisplay } from "../NowPlaying/components/VideoTimeDisplay";
import { SportsLiveBadge } from "../components/SportsLiveBadge";
import { SportsRecordingControl } from "../components/SportsRecordingControl";
import { classifyMediaKind, MEDIA_KIND_VIDEO } from "../../utils/mediaKind";
import { isSportsTrack } from "../../utils/sportsRoot";
import { requestSportsChangeSource } from "../../utils/sportsPlayback";
import { DEBUG_EVENTS, onDebugEvent } from "../debug/debugEvents";
import { resetAdvanceGuard, retryCurrentTrack } from "../../utils/playerError";

function PlayerBarImpl({
  currentTrack,
  isPlaying,
  onTogglePlay,
  onNextTrack,
  onPrevTrack,
  isDownloading,
  playMode,
  onTogglePlayMode,
  onExpandNowPlaying,
  isQueueOpen,
  onToggleQueue,
}: PlayerBarProps) {
  const audio = AudioController.getInstance();
  const { t } = useTranslation();

  // A video file uses the same bar layout as the Now Playing video surface
  // even while the video is hidden (overlay closed), instead of the audio bar.
  const liveMeta =
    currentTrack !== null &&
    isSportsTrack(currentTrack) &&
    currentTrack.sports !== undefined
      ? currentTrack.sports
      : null;
  const isLive = liveMeta !== null;
  const isVideoTrack =
    currentTrack !== null &&
    (isLive ||
      classifyMediaKind(currentTrack.originalName ?? currentTrack.title) ===
        MEDIA_KIND_VIDEO);
  // Local UI state (không gây ảnh hưởng global). Seek/volume/favorite state
  // is owned by SeekBar/VolumeSlider/TrackInfo — this composition layer only
  // keeps transport-level state (PLAN v2 — render-critical isolation).
  const [isBuffering, setIsBuffering] = useState(false);

  // The error surface is shared with the full-screen NowPlaying controls
  // (P2-12-6): PlayerBar only RENDERS it from the store (the engine error
  // policy writes it — usePlayerPlaybackPolicy, R2.3); the storm guard +
  // manual retry live in utils/playerError.
  const errorInfo = usePlayerStore((state) => state.errorInfo);
  const setErrorInfo = usePlayerStore((state) => state.setErrorInfo);
  const liveLatencyMs = usePlayerStore((state) => state.sportsLiveLatencyMs);
  const liveStatus = isLive
    ? errorInfo !== null
      ? null
      : isDownloading === true
        ? "connecting"
        : isBuffering
          ? "buffering"
          : null
    : null;
  const isSportsErrorContext =
    isLive ||
    errorInfo?.sportsMatchId !== undefined ||
    (currentTrack !== null && isSportsTrack(currentTrack));
  const handleChangeSportsSource = useCallback(() => {
    requestSportsChangeSource(liveMeta?.matchId ?? errorInfo?.sportsMatchId);
    setErrorInfo(null);
  }, [errorInfo?.sportsMatchId, liveMeta?.matchId, setErrorInfo]);

  // Fix I: manual transport actions (buttons + keyboard) reset the guard
  // before delegating to the App-level handlers. Auto-advance
  // (usePlayerPlaybackPolicy's ended handler) calls the RAW onNextTrack — it
  // is the behavior being guarded and must never reset the counter. Retrying
  // is a manual action too: utils/playerError.retryCurrentTrack resets the
  // guard it shares.
  const handleManualNext = useCallback(() => {
    resetAdvanceGuard();
    onNextTrack(false);
  }, [onNextTrack]);

  const handleManualPrev = useCallback(() => {
    resetAdvanceGuard();
    onPrevTrack();
  }, [onPrevTrack]);

  const handleManualTogglePlay = useCallback(() => {
    resetAdvanceGuard();
    onTogglePlay();
  }, [onTogglePlay]);

  // Subscribe to AudioController Events (transport-relevant only — seek /
  // buffer-bar subscriptions live in SeekBar next to the DOM they own).
  // R2.3: the error/ended/play policy handlers (mark-broken, storm guard,
  // advance decision, errorInfo writes, repeat-one replay) moved to
  // usePlayerPlaybackPolicy — mounted ONCE by usePlayer at app level. This
  // component keeps only its display subscriptions.
  // R3.5: the state→engine bridge effect is GONE — this surface is
  // observe-only. Every play/pause command is issued by the intent layer at
  // its commit point (usePlayerTrackPlayback / usePlayer), never by prop
  // changes here.
  // R2.1: the buffering handler reads the event's engine identity and drops
  // events of a DIFFERENT track than the store's current one — in the switch
  // window (store already on B, engine still emitting A's events) the old
  // track's buffering must not spin B's loader. Untagged events (no identity)
  // keep legacy behavior, as does a missing current track.
  useEffect(() => {
    const isForeign = (payload: { trackId?: string } | undefined) =>
      isForeignTrackEvent(payload, usePlayerStore.getState().currentTrack?.id);
    const unsubBuf = audio.on("buffering", ({ isBuffering, ...identity }) => {
      if (isForeign(identity)) return;
      setIsBuffering(isBuffering);
    });

    return () => {
      unsubBuf();
    };
  }, [audio]);

  // DEV-only debug trigger (Ctrl+Shift+D panel): renders the SAME error banner
  // as a real AudioController error via setErrorInfo only — it deliberately
  // does NOT touch the storm guard (no markTrackBroken, no noteFormatError)
  // so the debug channel can never fake a storm or mark tracks broken. The
  // helper no-ops in production builds.
  useEffect(() => {
    return onDebugEvent(DEBUG_EVENTS.PLAYER_ERROR, ({ code, message }) => {
      setErrorInfo({ code, message });
    });
  }, [setErrorInfo]);

  // Keyboard transport shortcuts (n/p/s/Space, Ctrl+Q, seek/volume keys) moved
  // to the single player command registry (src/player/usePlayerCommands,
  // mounted once by App) — this component no longer registers any keydown
  // listener.

  return (
    <div className="h-[98px] bg-white dark:bg-[#202124] flex flex-col px-4 sm:px-6 shrink-0 z-10 transition-colors duration-300 relative">
      {isVideoTrack ? (
        // Video file with the video hidden (Now Playing closed): the video
        // bar's layout — transport leading left, title centered, volume +
        // one slot + More right. The slot next to More is the fullscreen
        // toggle while the video is visible, and becomes "Show video" here.
        <div className="flex flex-nowrap items-center gap-2 flex-1 min-h-0">
          <TransportControls
            currentTrack={currentTrack}
            isPlaying={isPlaying}
            isBuffering={isBuffering}
            isDownloading={isDownloading ?? false}
            hasError={errorInfo !== null}
            onRetry={retryCurrentTrack}
            onTogglePlay={handleManualTogglePlay}
            onPrevTrack={handleManualPrev}
            onNextTrack={handleManualNext}
            showSkipControls={!isLive}
            leading={
              liveMeta !== null ? (
                <SportsLiveBadge
                  clock={liveMeta.clock}
                  matchStatus={liveMeta.status}
                  scoreHome={liveMeta.scoreHome}
                  scoreAway={liveMeta.scoreAway}
                  playbackStatus={liveStatus}
                  latencyMs={liveLatencyMs}
                />
              ) : (
                <VideoTimeDisplay
                  currentTrack={currentTrack}
                  audio={audio}
                  active
                />
              )
            }
          />

          <div className="flex-1 min-w-0 flex items-center justify-center">
            <span
              data-testid="playerbar-video-title"
              title={currentTrack.title}
              className="hidden md:block w-full min-w-0 max-w-[45vw] xl:max-w-[560px] truncate text-center text-sm font-medium text-gray-900 dark:text-white"
            >
              {currentTrack.title}
            </span>
          </div>

          <div className="shrink-0 flex items-center gap-1">
            <VolumeSlider audio={audio} />
            {liveMeta !== null ? (
              <SportsRecordingControl
                matchId={liveMeta.matchId}
                matchName={currentTrack.title}
                sourceId={liveMeta.sourceId}
              />
            ) : null}
            <button
              type="button"
              aria-label={t("player.show_video")}
              title={t("player.show_video")}
              onClick={onExpandNowPlaying}
              className="p-2 text-gray-500 hover:text-gray-900 dark:hover:text-white transition-colors active:scale-95"
            >
              <ChevronUp className="w-5 h-5" />
            </button>
            {!isLive ? (
              <div className="hidden lg:block shrink-0">
                <MoreMenu
                  track={currentTrack}
                  isPlayerBarMode={true}
                  isQueueOpen={isQueueOpen}
                  onToggleQueue={onToggleQueue}
                />
              </div>
            ) : null}
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-[1fr_auto_1fr] items-center flex-1 min-h-0">
          {/* Left: Track Info */}
          <TrackInfo
            currentTrack={currentTrack}
            onExpandNowPlaying={onExpandNowPlaying}
          />

          {/* Center: Controls (auto column — centered between the two equal 1fr sides) */}
          <div className="flex flex-col items-center justify-center">
            <TransportControls
              currentTrack={currentTrack}
              isPlaying={isPlaying}
              isBuffering={isBuffering}
              isDownloading={isDownloading ?? false}
              hasError={errorInfo !== null}
              onRetry={retryCurrentTrack}
              onTogglePlay={handleManualTogglePlay}
              onPrevTrack={handleManualPrev}
              onNextTrack={handleManualNext}
              leading={
                <>
                  {/* Below lg the heart is hidden; this 40px box keeps the left
                  cell the same width as the right one (mode button) so Play
                  stays centred. */}
                  <div
                    aria-hidden="true"
                    className="lg:hidden w-10 h-10 shrink-0"
                  />
                  <div className="hidden lg:flex w-10 h-10 items-center justify-center">
                    <LikeButton currentTrack={currentTrack} />
                  </div>
                </>
              }
              trailing={
                <>
                  <PlayModeButton
                    currentTrack={currentTrack}
                    playMode={playMode}
                    onTogglePlayMode={onTogglePlayMode}
                  />
                  {/* Same-right-cell sibling after the queue/mode button:
                      the cell's gap-3 sm:gap-6 gives the duration the exact
                      button-gap rhythm. Being in the right 1fr cell makes the
                      grid resolve BOTH 1fr side cells equally, so Play stays
                      dead centre; the left cell's extra space mirrors the
                      duration width. Hidden below md before crowding. */}
                  {currentTrack && (
                    <div
                      data-testid="playerbar-time-display"
                      className="hidden md:flex items-center shrink-0"
                    >
                      <VideoTimeDisplay
                        currentTrack={currentTrack}
                        audio={audio}
                        stableSlots
                        tone="primary"
                      />
                    </div>
                  )}
                </>
              }
            />
          </div>

          {/* Right: utilities — volume → more (queue toggle lives in the menu) */}
          <div className="flex items-center justify-end gap-2 min-w-0">
            <VolumeSlider audio={audio} />
            {currentTrack && (
              <div className="hidden lg:block shrink-0">
                <MoreMenu
                  track={currentTrack}
                  isPlayerBarMode={true}
                  isQueueOpen={isQueueOpen}
                  onToggleQueue={onToggleQueue}
                />
              </div>
            )}
          </div>
        </div>
      )}

      {/* Both layouts seek with the same top-edge rail pinned edge-to-edge at
          the bar's top; the read-out lives next to the transport
          (VideoTimeDisplay), so the rail's own labels stay hidden (the nodes
          remain mounted for SeekBar's DOM-direct writes). */}
      {!isLive ? (
        <SeekBar
          currentTrack={currentTrack}
          audio={audio}
          variant="top"
          showClocks={false}
        />
      ) : null}

      {/* Error Toast */}
      <ErrorToast
        errorInfo={errorInfo}
        onChangeSource={
          isSportsErrorContext ? handleChangeSportsSource : undefined
        }
      />
    </div>
  );
}

export const PlayerBar = memo(PlayerBarImpl, (prevProps, nextProps) => {
  return (
    prevProps.currentTrack?.id === nextProps.currentTrack?.id &&
    prevProps.isPlaying === nextProps.isPlaying &&
    prevProps.playMode === nextProps.playMode &&
    prevProps.isDownloading === nextProps.isDownloading &&
    // R3.5: loadNonce is no longer compared — its only consumer was the
    // removed bridge effect. The prop itself is still accepted (App passes
    // it) but intentionally ignored here until the dead wiring is removed.
    // The queue drawer lives in App/AppShell now; without this the memoized
    // bar would keep the stale Play Queue checked state in the MoreMenu.
    prevProps.isQueueOpen === nextProps.isQueueOpen
  );
});
