import type { RefObject } from "react";
import { SEEK_TIME_LABEL_CLASSES } from "./seekTimeLabel";

export interface SeekClockProps {
  timeTextRef: RefObject<HTMLSpanElement | null>;
  /** "top" hides the span but keeps it mounted: currentTimeTextRef is written
   *  DOM-direct on the timeupdate/drag paths, so the node must exist. */
  variant?: "default" | "top";
  /** Reserved label width, sized from the formatted total (seekTimeLabel) so a
   *  ticking digit cannot move the rail. */
  minWidth?: string | undefined;
}

export function SeekClock({
  timeTextRef,
  variant = "default",
  minWidth,
}: SeekClockProps) {
  return (
    <span
      ref={timeTextRef}
      data-testid="seek-elapsed"
      style={{ minWidth }}
      className={`${SEEK_TIME_LABEL_CLASSES} text-xs text-left${
        variant === "top" ? " hidden" : ""
      }`}
    >
      0:00
    </span>
  );
}
