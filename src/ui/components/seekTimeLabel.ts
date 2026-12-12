/**
 * The player bars show the elapsed time at their LEFT edge and the total at
 * their RIGHT edge, each label reserving the width of the LONGEST string the
 * track can produce (the formatted total) — so ticking digits (9:59 -> 10:00)
 * and the appearance of an hour never move the rail or a control.
 *
 * `ch` pairs with `tabular-nums`: every digit is exactly one `ch`, so the box
 * scales with the font instead of a pixel guess. The 52px floor is the bar's
 * existing benchmark for `10:00`; past that the box grows with the total's own
 * format (`13:19:35` = 8ch).
 */
export const SEEK_TIME_LABEL_FLOOR_PX = 52;
export const SEEK_TIME_LABEL_FLOOR_CH = 5;

export function seekTimeLabelMinWidth(totalText: string): string {
  const chars = Math.max(SEEK_TIME_LABEL_FLOOR_CH, totalText.length);
  return `max(${String(SEEK_TIME_LABEL_FLOOR_PX)}px, ${String(chars)}ch)`;
}

/** Shared read-out typography: tabular figures so a tick cannot change a
 *  digit's advance; one line so a long value can never wrap. The FONT SIZE is
 *  deliberately NOT here — each surface owns it: the PlayerBar's strip is 12px
 *  (`text-xs`, via SeekClock/SeekBar) and the video bar keeps its own 14px
 *  (`text-[14px]`, via VideoTimeDisplay). */
export const SEEK_TIME_LABEL_CLASSES =
  "text-gray-500 tabular-nums whitespace-nowrap shrink-0";
