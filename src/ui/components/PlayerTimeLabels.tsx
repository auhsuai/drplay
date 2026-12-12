import { useEffect, useState } from "react";
import type { AudioController } from "../../lib/AudioController";
import { isForeignTrackEvent } from "../../lib/audioNativeEvents";
import type { Track } from "../../types";
import { formatTime } from "../../utils/formatTime";
import {
  SEEK_TIME_LABEL_CLASSES,
  seekTimeLabelMinWidth,
} from "./seekTimeLabel";

export interface PlayerTimeLabelsProps {
  currentTrack: Track;
  audio: AudioController;
  /** Gate the 4/s timeupdate subscription (same contract as SeekBar). */
  active?: boolean;
  /** Surface-owned font size: the collapsed bar reads at 12px
   *  (`text-xs`), the full-size video bar keeps its own 14px (`text-[14px]`). */
  sizeClassName: string;
  /** `data-testid` prefix: `${prefix}-elapsed` / `${prefix}-total`, so each
   *  bar's labels stay addressable on their own. */
  testIdPrefix: string;
}

interface ClockState {
  trackId: string;
  currentTime: number;
  duration: number;
}

/** Clamp anything the engine/restore data can hand us into a displayable
 *  non-negative finite number. */
function safeTime(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

function safeDuration(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

function initialClock(track: Track): ClockState {
  return {
    trackId: track.id,
    currentTime: safeTime(track.restoreTime ?? 0),
    duration: safeDuration(track.restoreDuration ?? 0),
  };
}

/**
 * The shared time read-out of BOTH player bars: the elapsed time in one span
 * and the total in another — never a combined `current / total` string.
 *
 * Layout contract: the two spans sit at the two ENDS of whatever row hosts
 * them (`order-first` / `order-last` pin them around the elements in between),
 * so a bar can drop them into a row it already has instead of reserving a new
 * vertical band.
 *
 * Leaf component: it owns its state + subscription so the 4/s timeupdate
 * re-renders these two spans only, never the bar around them. The engine is the
 * only clock — no setInterval, no artificial ticking. Both labels reserve the
 * total's own width (`seekTimeLabel`), so a tick ("9:59" -> "10:00") or an hour
 * appearing cannot move anything.
 *
 * `sizeClassName` is the surface's decision: one surface passes exactly ONE
 * font-size utility, never a duplicate (two competing sizes would be resolved
 * by stylesheet source order, not by the class string).
 */
export function PlayerTimeLabels({
  currentTrack,
  audio,
  active = true,
  sizeClassName,
  testIdPrefix,
}: PlayerTimeLabelsProps) {
  const [clock, setClock] = useState<ClockState>(() =>
    initialClock(currentTrack),
  );

  // Reset the clock when the track changes. Done during render (React
  // "adjusting state during render" pattern) so no setState happens
  // synchronously inside an effect (react-hooks/set-state-in-effect).
  const [lastTrackId, setLastTrackId] = useState(currentTrack.id);
  if (lastTrackId !== currentTrack.id) {
    setLastTrackId(currentTrack.id);
    setClock(initialClock(currentTrack));
  }

  useEffect(() => {
    const trackId = currentTrack.id;
    const isForeign = (payload: { trackId?: string } | undefined): boolean =>
      isForeignTrackEvent(payload, trackId);

    // One-shot resync from the engine (mount / view open / track switch).
    // Only when the engine really is on THIS track — never borrow another
    // track's time.
    const engineDuration = audio.getDuration();
    if (
      audio.getCurrentTrackId() === trackId &&
      Number.isFinite(engineDuration) &&
      engineDuration > 0
    ) {
      // One-shot seed from the external engine (an external store, not state
      // derived from props); without it a paused bar opened mid-track shows
      // 0:00 until the next event, which may never come.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setClock({
        trackId,
        currentTime: safeTime(audio.getCurrentTime()),
        duration: engineDuration,
      });
    }

    // The total must be right while paused too: durationchange is NOT gated
    // on `active`.
    const unsubDuration = audio.on("durationchange", (payload) => {
      if (isForeign(payload)) return;
      const { duration } = payload;
      if (!Number.isFinite(duration) || duration < 0) return;
      setClock((prev) =>
        prev.trackId === trackId ? { ...prev, duration } : prev,
      );
    });

    let unsubTime: (() => void) | undefined;
    if (active) {
      unsubTime = audio.on("timeupdate", (payload) => {
        if (isForeign(payload)) return;
        const { currentTime, duration } = payload;
        if (!Number.isFinite(currentTime)) return;
        setClock((prev) => {
          if (prev.trackId !== trackId) return prev;
          return {
            ...prev,
            currentTime: safeTime(currentTime),
            duration:
              Number.isFinite(duration) && duration > 0
                ? duration
                : prev.duration,
          };
        });
      });
    }

    return () => {
      unsubDuration();
      unsubTime?.();
    };
  }, [audio, active, currentTrack.id]);

  // The total is the longest string the bar can show, so BOTH labels reserve
  // its width — a ticking elapsed digit ("9:59" -> "10:00") cannot move the
  // row. An unknown duration keeps the placeholder, which shares the floor.
  const totalText = clock.duration > 0 ? formatTime(clock.duration) : "--:--";
  const labelMinWidth = seekTimeLabelMinWidth(totalText);

  return (
    <>
      <span
        data-testid={`${testIdPrefix}-elapsed`}
        style={{ minWidth: labelMinWidth }}
        className={`${SEEK_TIME_LABEL_CLASSES} ${sizeClassName} text-left order-first`}
      >
        {formatTime(clock.currentTime)}
      </span>
      <span
        data-testid={`${testIdPrefix}-total`}
        style={{ minWidth: labelMinWidth }}
        className={`${SEEK_TIME_LABEL_CLASSES} ${sizeClassName} text-right order-last`}
      >
        {totalText}
      </span>
    </>
  );
}
