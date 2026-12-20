import type { BufferedSnapshot } from "./types";

/** Contiguous buffered seconds ahead of the playhead, clamped to duration when known. */
export function bufferAheadSecs(snapshot: BufferedSnapshot): number | null {
  const { currentTime, buffered } = snapshot;
  if (!Number.isFinite(currentTime) || currentTime < 0) return null;
  const ranges: Array<{ start: number; end: number }> = [];
  for (let i = 0; i < buffered.length; i++) {
    const start = buffered.start(i);
    const end = buffered.end(i);
    if (Number.isFinite(start) && Number.isFinite(end) && end > start) {
      ranges.push({ start, end });
    }
  }
  let position = currentTime;
  let progressed = true;
  while (progressed) {
    progressed = false;
    for (const range of ranges) {
      if (range.start <= position && range.end > position) {
        position = range.end;
        progressed = true;
      }
    }
  }
  let ahead = Math.max(0, position - currentTime);
  const duration = snapshot.duration;
  if (
    typeof duration === "number" &&
    Number.isFinite(duration) &&
    duration > 0
  ) {
    ahead = Math.min(ahead, Math.max(0, duration - currentTime));
  }
  return ahead;
}
