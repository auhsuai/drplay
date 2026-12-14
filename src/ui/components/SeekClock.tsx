import type { RefObject } from "react";
import { SEEK_TIME_LABEL_CLASSES } from "./seekTimeLabel";

export interface SeekClockProps {
  timeTextRef: RefObject<HTMLSpanElement | null>;
  /** Reserved label width, sized from the formatted total (seekTimeLabel) so a
   *  ticking digit cannot move the rail. */
  minWidth?: string | undefined;
  /** Paint the label? Default `true`. A bar that owns its own read-out (the
   *  video bar's `VideoTimeDisplay`, the PiP compact rows) turns it off — but
   *  the node STAYS MOUNTED: `timeTextRef` is written DOM-direct on the
   *  timeupdate/drag paths, so removing it would drop every tick. */
  hidden?: boolean;
}

/**
 * The elapsed read-out. It is always mounted — every bar that shows a rail also
 * has a current-time node behind it, whether or not it paints it — so there is
 * no per-variant visibility here: the caller states `hidden` explicitly.
 */
export function SeekClock({
  timeTextRef,
  minWidth,
  hidden = false,
}: SeekClockProps) {
  return (
    <span
      ref={timeTextRef}
      data-testid="seek-elapsed"
      style={{ minWidth }}
      className={`${SEEK_TIME_LABEL_CLASSES} text-xs text-left${
        hidden ? " hidden" : ""
      }`}
    >
      0:00
    </span>
  );
}
