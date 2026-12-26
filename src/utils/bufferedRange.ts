/**
 * Minimal shape needed to compute buffered segments. `HTMLMediaElement`
 * satisfies it structurally; tests can pass a plain object.
 */
export interface BufferedSource {
  duration: number;
  currentTime: number;
  buffered: TimeRanges;
}

// Background classes already exist in the Tailwind build (used by the buffer
// bar in PlayerBar/NowPlaying), so referencing them here keeps dynamic
// segments styled without extra CSS. Positioning is done via inline styles to
// stay robust regardless of Tailwind purging.
/** Small tolerance for treating end == next start as contiguous ranges. */
const CONTIGUOUS_BUFFER_EPSILON = 1e-6;

export interface BufferedRun {
  start: number;
  end: number;
}

/**
 * Find the ONE contiguous buffered run that contains (or touches the start
 * at) the playhead. Overlapping and touching ranges (`end >= next.start`) are
 * merged first, so a chain like [0,30] + [30,60] becomes [0,60]; any range in
 * a different, disconnected part of the track (including stale ranges left in
 * memory after a seek) is NOT part of the run and must not be shown.
 *
 * Returns null when the playhead sits in an uncovered gap or after the loaded
 * end (nothing contiguous to display).
 */
export function findContiguousBufferedRun(
  buffered: TimeRanges,
  playhead: number,
): BufferedRun | null {
  if (!Number.isFinite(playhead) || buffered.length === 0) return null;
  const sorted: BufferedRun[] = [];
  for (let i = 0; i < buffered.length; i++) {
    const start = buffered.start(i);
    const end = buffered.end(i);
    if (Number.isFinite(start) && Number.isFinite(end) && end > start) {
      sorted.push({ start, end });
    }
  }
  const first = sorted[0];
  if (first === undefined) return null;
  sorted.sort((a, b) => a.start - b.start);

  let runStart = first.start;
  let runEnd = first.end;
  const matches = (start: number, end: number): boolean =>
    playhead >= start && playhead < end;
  for (let i = 1; i < sorted.length; i++) {
    const next = sorted[i];
    if (next === undefined) continue;
    if (next.start <= runEnd + CONTIGUOUS_BUFFER_EPSILON) {
      runEnd = Math.max(runEnd, next.end);
      continue;
    }
    if (matches(runStart, runEnd)) return { start: runStart, end: runEnd };
    runStart = next.start;
    runEnd = next.end;
  }
  return matches(runStart, runEnd) ? { start: runStart, end: runEnd } : null;
}

// Tone: the existing buffer gray — gray-400 in light / gray-500 in dark.
// Tail keeps the original HEAD `rounded-r-sm`; the left edge stays flat at the
// playhead so it meets the flat played seam flush (rounded left corners there
// would expose the dark track base in the two corner pockets).
const BUFFER_SEGMENT_BG = "bg-gray-400 dark:bg-gray-500 rounded-r-sm";

/**
 * Render the buffered ranges as individual absolutely-positioned segments
 * inside `container`.
 *
 * Every visible segment is painted ONLY AHEAD OF THE PLAYHEAD: its left edge
 * is `max(range.start, playhead)` and its right edge is `range.end`. Nothing
 * is ever drawn behind the playhead — not the already-played part of a
 * crossing range, and no negative-head pad. Earlier designs relied on the blue
 * fill (drawn above the buffer) to hide the pre-playhead portion, but the
 * seekbar's 2-layer design puts translucent chapter colours / the hover
 * preview ABOVE the played fill, so any buffer behind the playhead leaked
 * through (reported bug: buffer visible behind the played position, especially
 * through the category tokens' /85 /75 alpha). Clipping at the playhead fixes
 * the root cause once for every rail (audio, video, PiP, legacy and segmented).
 *
 * Visible-range policy (shared with every segmented/PiP rail):
 * - ONLY the single contiguous buffered run containing the playhead is shown
 *   (see findContiguousBufferedRun — overlapping/touching ranges are merged
 *   first, so contiguous chains render continuously without fake gaps).
 * - Every disconnected range elsewhere on the track is hidden: past ranges
 *   (already played), stale ranges left in memory by a seek, and separated
 *   future ranges that do not start at/contain the current playhead. Seeking
 *   away from a range immediately removes it and recalculates from the new
 *   playhead; a seek into an uncovered gap hides all buffer children.
 *
 * `playheadSeconds` overrides `source.currentTime` for ALL playhead math
 * (the run lookup and the left clip). Callers pass the UI playhead —
 * the position the blue fill is CURRENTLY showing — because the fill is drawn
 * from throttled `timeupdate` events (~200ms apart) while
 * `getBuffered().currentTime` is the raw, unthrottled media clock. When
 * omitted the raw clock is used (e.g. a native `progress` redraw with no UI
 * playhead context).
 *
 * Only touches the DOM when needed — child <div>s are created/removed to match
 * the number of VISIBLE segments and repositioned on each call. No React
 * re-render.
 */
export function updateBufferBar(
  container: HTMLElement | null,
  source: BufferedSource,
  playheadSeconds?: number,
): void {
  if (!container) return;

  const dur = source.duration;
  const buffered = source.buffered;
  if (!Number.isFinite(dur) || dur <= 0 || buffered.length === 0) {
    clearRenderedBuffer(container);
    return;
  }

  // A non-finite playhead cannot locate the contiguous run or clip the head:
  // render no buffer rather than falling back to painting whole ranges.
  const playhead = playheadSeconds ?? source.currentTime;
  if (!Number.isFinite(playhead)) {
    clearRenderedBuffer(container);
    return;
  }
  const currentTime = playhead;

  // One continuous visible segment: the merged buffered run containing the
  // playhead, clipped to start exactly at the playhead. Disconnected ranges
  // (past, stale, or separated ahead) are never rendered.
  const visible: Array<[number, number]> = [];
  const run = findContiguousBufferedRun(buffered, playhead);
  if (run !== null) {
    visible.push([Math.max(run.start, playhead), run.end]);
  }

  // Reconcile in place: compute the target geometry first and skip ALL DOM
  // writes when the visible contiguous run geometry is unchanged (same run
  // bounds/intersection) — repeated ticks/progress/hover writes cannot clear,
  // recreate or churn buffer nodes. When only left/width change, update the
  // existing child node's style instead of replacing it.
  const specs: Array<{ left: string; width: string }> = [];
  for (const range of visible) {
    const [start, end] = range;
    // The visible run already starts at max(run.start, playhead) — never
    // paint any buffered part behind the playhead.
    const segStart = Math.max(start, currentTime);
    specs.push({
      left: `${String((segStart / dur) * 100)}%`,
      width: `${String(((end - segStart) / dur) * 100)}%`,
    });
  }
  const signature = specs.map((s) => `${s.left}/${s.width}`).join("|");
  if (container.dataset["bufferRenderSignature"] === signature) return;
  container.dataset["bufferRenderSignature"] = signature;

  // Sync the number of segment <div>s to the number of VISIBLE runs (0 or 1
  // with a playhead) so stale children disappear immediately after seeks.
  while (container.childElementCount < specs.length) {
    const seg = document.createElement("div");
    seg.className = BUFFER_SEGMENT_BG;
    seg.style.position = "absolute";
    seg.style.top = "0";
    seg.style.height = "100%";
    seg.style.pointerEvents = "none";
    container.appendChild(seg);
  }
  while (container.childElementCount > specs.length) {
    const last = container.lastElementChild;
    if (last) container.removeChild(last);
  }

  for (let i = 0; i < specs.length; i++) {
    const spec = specs[i];
    const seg = container.children[i] as HTMLElement | undefined;
    if (spec === undefined || seg === undefined) continue;
    if (seg.style.left !== spec.left) seg.style.left = spec.left;
    if (seg.style.width !== spec.width) seg.style.width = spec.width;
  }
}

function clearRenderedBuffer(container: HTMLElement): void {
  if (container.childElementCount > 0) container.innerHTML = "";
  if (container.dataset["bufferRenderSignature"] !== "empty") {
    container.dataset["bufferRenderSignature"] = "empty";
  }
}

/** Clear all buffer segments inside `container` (e.g. on track switch). */
export function clearBufferBar(container: HTMLElement | null): void {
  if (!container) return;
  if (container.childElementCount > 0) container.innerHTML = "";
  container.removeAttribute("data-buffer-render-signature");
}
