import { useEffect, useRef } from "react";
import { formatTime } from "../utils/formatTime";
import type { PipPlayhead } from "./PipWindow/pipPlayhead";

const TIME_DISPLAY_CLASS =
  "shrink-0 whitespace-nowrap text-sm text-white/80 tabular-nums";

export interface PipTimeDisplayProps {
  /**
   * The playhead CHANNEL (see `PipPlayhead`), not a value.
   *
   * A `currentTime` prop made this leaf re-render four times a second along
   * with everything above it. It subscribes instead and writes the `<span>`'s
   * text directly — the same DOM-direct shape the main window's clocks use for
   * `timeupdate` (`SeekClock` + `SeekBar`).
   */
  playhead: PipPlayhead;
  duration: number;
  className?: string;
}

/**
 * The PiP window's ONE time read-out: `current / total`.
 *
 * The full-screen bar splits this job between `VideoTimeDisplay` (which owns a
 * 4/s engine subscription the PiP window cannot have) and the seek bar's two
 * flanking clocks. The PiP window's equivalent of that engine subscription is
 * the `pip-state` publish, and `playhead` is its extracted hot half — so this
 * leaf keeps exactly one place to read the time while staying out of the render
 * path.
 *
 * `duration` stays a prop: it changes on a load, not on every publish, so
 * rendering it is correct and costs nothing. The CURRENT half is rendered once
 * (the value at mount) and then only ever written by the subscription, which
 * also fires immediately — so the first paint is right even if no publish ever
 * follows this mount.
 */
export function PipTimeDisplay({
  playhead,
  duration,
  className = "",
}: PipTimeDisplayProps) {
  const currentRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    const paint = (time: number): void => {
      if (currentRef.current === null) return;
      currentRef.current.textContent = formatTime(time);
    };
    // `subscribe` calls the listener with the current value immediately, which
    // is what keeps a merged read-out correct between two publishes.
    return playhead.subscribe(paint);
  }, [playhead]);

  return (
    <span
      data-testid="pip-time-display"
      className={`${TIME_DISPLAY_CLASS} ${className}`.trim()}
    >
      <span data-testid="pip-time-current" ref={currentRef}>
        0:00
      </span>{" "}
      / {duration > 0 ? formatTime(duration) : "--:--"}
    </span>
  );
}
