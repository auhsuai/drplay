import { memo, useCallback, useState, useEffect } from "react";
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
    <div className="h-[98px] bg-white dark:bg-[#202124] flex flex-col px-4 sm:px-6 shrink-0 z-10 transition-colors duration-300 relative border-t border-gray-200 dark:border-white/10">
      {/* Row 1: the bar's own read-out line — elapsed at the left, the shared
          rail, total at the right. It is a FLOW child now (default variant:
          `items-center`), so the bar's `px-4 sm:px-6` insets the line and the
          bar pays for the reserved height:
            98px = 1px border-top + 18px seek row + 79px content row
            18px = pt-1.5 (6px top pad) + `leading-none` labels (12px line box)
          The content row (the old bar's 80px - 1px border = 79px) therefore
          keeps the exact height it had, so the cover, title, transport,
          volume and More menu do not move.
          `pt-1.5` (not 0) is what keeps the line off the top edge — and it is
          also the smallest pad that keeps the rail's two-sided hit area
          (`before:-inset-y-[9px]`, in-flow rail) inside the bar: rail top =
          6 + (12 - 6)/2 = 9px, so the pad lands exactly on the bar's top edge
          instead of stealing a 2px strip of the content above it.
          `shrink-0`: the line never gets squashed by the content row's
          `flex-1` when the shell shrinks the bar.
          The labels are painted by the bar (`leading-none dark:text-white`):
          the bar is white in the light theme, so light-theme digits must stay
          gray — only the dark theme turns them white. */}
      <div data-testid="playerbar-seek-row" className="pt-1.5 shrink-0">
        <SeekBar
          currentTrack={currentTrack}
          audio={audio}
          clockClassName="leading-none dark:text-white"
        />
      </div>

      {/* Row 2: the existing three-column content row, unchanged inside. */}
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
              <PlayModeButton
                currentTrack={currentTrack}
                playMode={playMode}
                onTogglePlayMode={onTogglePlayMode}
              />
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

      {/* Error Toast */}
      <ErrorToast errorInfo={errorInfo} />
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
