import {
  setVideoHostOwner,
  type VideoHostOwner,
  type VideoPresentationStatus,
} from "../lib/videoHost";
import type {
  BufferedRangePayload,
  PipChapter,
  PipHandoffResult,
  PipSkipPrompt,
  PipSkipSegment,
} from "../lib/pipWindow";
import type { AudioController } from "../lib/AudioController";
import { useSkipSegmentsStore } from "../store/skipSegmentsStore";
import { captureError } from "../utils/errorLog";
import { VIDEO_HOST_OWNER_CHANGED_EVENT } from "../ui/NowPlaying/components/VideoSurface";

import type { ClassifiedChapter } from "../utils/chapters/types";

/**
 * Upper bound on the segments carried by ONE `pip-state` publish.
 *
 * The publisher runs ~4/s, and each publish is a structured clone across the
 * IPC boundary. A real track has a handful of segments, but nothing in the
 * storage layer forbids a pathological library (an importer, a sync merge) from
 * attaching hundreds — every one of those would then be re-cloned four times a
 * second for a rail that is a few hundred pixels wide. The cap keeps the wire
 * cost bounded; a truncated list is reported once per track (see
 * `readPipSkipState`), because silently dropping bands would look like a
 * rendering bug.
 */
export const PIP_MAX_SKIP_SEGMENTS = 100;

/**
 * Upper bound on the CHAPTERS carried by ONE `pip-state` publish.
 *
 * Same reasoning as `PIP_MAX_SKIP_SEGMENTS`, with a much larger number because
 * chapters are metadata rather than user rows: a release with a handful of
 * `Parte A/B` markers is normal, a serialised OVA can carry a few hundred, and
 * a broken container can claim thousands. The wire cost is bounded here so the
 * ~4/s publish can never turn one bad file into a permanent stall; the cap is
 * generous enough that no realistic episode reaches it.
 *
 * WHAT IS KEPT: the PREFIX, in the file's own order. Chapters are contiguous
 * and chronological (`end` of one is the `start` of the next), so the prefix is
 * exactly "the start of the file plus everything after it, up to the cut" — and
 * the file's OPENING is where intros, recaps and a "previously on" live, i.e.
 * the bands a viewer must never lose. Dropping from the head instead would keep
 * the credits and hide the intro, which is the one outcome this feature exists
 * to prevent. The alternative "keep the classified ones only" was rejected:
 * truncating by KIND would silently re-order the list the tooltip walks, and it
 * would still have to cut something when every chapter is classified.
 *
 * A truncated list is reported once per track (see `readPipChapters`), because
 * silently missing bands read as a rendering bug.
 */
export const PIP_MAX_CHAPTERS = 500;

/**
 * Identity cache for the flattened chapter list, so the ~4/s publish does not
 * allocate (and therefore does not force the PiP view to re-render).
 *
 * `source` is the store's OWN array. The store replaces it only when the chapter
 * list actually changes (`setChapters`/`clear` assign a new array, and nothing
 * mutates an existing one), so array identity is a sound "unchanged?" test — no
 * deep compare per tick, and no `useMemo` tied to a render this callback
 * deliberately does not depend on. One cache per hook instance (a ref), never
 * module-level: two mounted publishers must not share a staleness slot.
 */
export interface PipChapterCache {
  source: readonly ClassifiedChapter[] | null;
  published: PipChapter[];
}

/**
 * Flatten the store's chapters for the IPC boundary, REUSING the previous array
 * when the store list is the same object.
 *
 * WHY the reuse matters: `publishPipState` rebuilds the payload ~4/s, and
 * `emitTo` structured-clones it across the IPC boundary. A fresh array each tick
 * would therefore be both an allocation here AND a brand-new array in the PiP
 * document (clone never preserves identity), handing `PipSeekBar` a new
 * `chapters` prop on every publish and re-running the rail's band build for
 * data that did not change. Reusing the array keeps the payload small and
 * stable; the receiving side memoises on the arrived array so unrelated local
 * re-renders (hover, drag, volume) do not rebuild the bands either.
 *
 * NOTE the honest limit: identity CANNOT survive structured clone, so this is
 * not by itself "the PiP view does not re-render". What it guarantees is that
 * the publisher allocates nothing per tick and that main's payload describes
 * the same chapters object-for-object between changes — which is what the
 * `pip-state` wire test asserts.
 *
 * WHY only classified-plus-main (i.e. ALL chapters) is published: see
 * `PipChapter`. The tooltip names main content, so the band filter lives in the
 * rail (which is where the paint decision already is), not on the wire.
 */
function readPipChapters(
  chapters: readonly ClassifiedChapter[],
  cache: PipChapterCache,
): PipChapter[] {
  if (cache.source === chapters) return cache.published;
  const kept =
    chapters.length > PIP_MAX_CHAPTERS
      ? chapters.slice(0, PIP_MAX_CHAPTERS)
      : chapters;
  const published: PipChapter[] = kept.map((chapter) => ({
    start: chapter.start,
    end: chapter.end,
    kind: chapter.kind,
    title: chapter.title,
  }));
  cache.source = chapters;
  cache.published = published;
  return published;
}

export function safePlaybackTime(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

export function safePlaybackVolume(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.min(1, Math.max(0, value));
}

export function logPipError(
  kind: string,
  error: unknown,
  level: "warn" | "error" = "error",
): void {
  void captureError({
    level,
    source: "App",
    message: `${kind}: ${error instanceof Error ? error.message : String(error)}`,
    kind,
  });
}

export function setPipHostOwner(owner: VideoHostOwner): void {
  setVideoHostOwner(owner);
  window.dispatchEvent(new Event(VIDEO_HOST_OWNER_CHANGED_EVENT));
}

/**
 * Presentation status implied by one hand-off, from the only question that
 * matters: is there a pipeline that currently presents?
 *
 * - `retargeted` → healthy (the requested window presents);
 * - `rolled_back` → healthy as well: the PREVIOUS target was recreated, so the
 *   pipeline the user was already watching still works. That is precisely why
 *   a failed Close/Return is not a picture-loss event;
 * - `detached` → detached, `unresolved` → unresolved.
 *
 * The ONE caller that must NOT use this is the external-close recovery
 * (`recoverFromExternalPipClose`): the window those outcomes refer to is the
 * one that just disappeared, so it maps explicitly and degrades `rolled_back`
 * to `unresolved` instead of `healthy`. Do not "simplify" that call site back
 * to this helper.
 */
export function statusForHandoff(
  result: PipHandoffResult,
): VideoPresentationStatus {
  if (result.kind === "detached") return "detached";
  if (result.kind === "unresolved") return "unresolved";
  return "healthy";
}

/**
 * Flatten the engine's buffered ranges into plain `{start,end}` numbers.
 *
 * The engine hand-off (`mpvAudio.getBuffered` -> `toTimeRanges`) is a closure
 * object satisfying `TimeRanges`, which is NOT structured-cloneable: sending it
 * over Tauri IPC yields a useless payload. Copying it here is the only way the
 * PiP window can draw a buffer fill.
 *
 * Degrades to `[]` — never throws — because a bad buffer reading must not take
 * the WHOLE state publish down (title/time/volume would go stale too). Ranges
 * that cannot be drawn (`NaN`, `end <= start`) are dropped for the same reason
 * the main-window buffer bar ignores them.
 */
export function readPipBuffered(
  audio: AudioController,
): BufferedRangePayload[] {
  try {
    // `getBuffered()` is typed, but the engine can be mid-release and hand
    // back something unexpected; treat it as unknown and validate before use.
    const source: unknown = audio.getBuffered();
    if (typeof source !== "object" || source === null) {
      logPipError("pip-state-buffered-failed", "no buffered source", "warn");
      return [];
    }
    const ranges: unknown = (source as { buffered?: unknown }).buffered;
    if (
      typeof ranges !== "object" ||
      ranges === null ||
      typeof (ranges as TimeRanges).length !== "number" ||
      typeof (ranges as TimeRanges).start !== "function" ||
      typeof (ranges as TimeRanges).end !== "function"
    ) {
      logPipError(
        "pip-state-buffered-failed",
        "unexpected TimeRanges shape",
        "warn",
      );
      return [];
    }
    const buffered = ranges as TimeRanges;
    const count = buffered.length;
    const flattened: BufferedRangePayload[] = [];
    for (let i = 0; i < count; i++) {
      const start = buffered.start(i);
      const end = buffered.end(i);
      if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
      if (end <= start) continue;
      flattened.push({ start, end });
    }
    return flattened;
  } catch (error) {
    logPipError("pip-state-buffered-failed", error, "warn");
    return [];
  }
}

/**
 * Flatten the skip store's current snapshot for the IPC boundary.
 *
 * WHY flattened (see `PipSkipSegment` / `PipChapter`): the PiP document cannot
 * read the store, cannot resolve `scope`, and has no use for sync timestamps or
 * classifier evidence — it paints bands, names a position and offers one prompt.
 * Only `{id,start,end,category}` (+ the optional label on the prompt) and
 * `{start,end,kind,title}` per chapter cross.
 *
 * Degrades to an empty shape — never throws — because a store read failure must
 * not take the WHOLE publish down: title/time/volume/seek would all go stale and
 * the PiP window would look frozen. `chapters: []` on that path is the honest
 * answer: "unknown" must not paint bands the classifier never approved.
 *
 * `truncatedTotal` / `truncatedChapters` are `null` unless the respective list
 * exceeded its cap, in which case they carry the ORIGINAL length so the caller
 * can report it once per load instead of ~4/s.
 */
export function readPipSkipState(chapterCache: PipChapterCache): {
  skipSegments: PipSkipSegment[];
  skipPrompt: PipSkipPrompt | null;
  canSkip: boolean;
  chapters: PipChapter[];
  /** Original chapter count when the cap bit, else `null`. */
  truncatedChapters: number | null;
  truncatedTotal: number | null;
} {
  const empty = {
    skipSegments: [] as PipSkipSegment[],
    skipPrompt: null as PipSkipPrompt | null,
    // A store read failure must not turn the pill ON: "unknown" degrades to the
    // same answer as "no real playback yet", which is the safe side.
    canSkip: false,
    chapters: [] as PipChapter[],
    truncatedChapters: null as number | null,
    truncatedTotal: null as number | null,
  };
  try {
    const snapshot = useSkipSegmentsStore.getState();
    const all = snapshot.segments;
    const truncated = all.length > PIP_MAX_SKIP_SEGMENTS;
    // `slice` on the untruncated path would still allocate a copy per publish
    // (~4/s); the map below already builds a new array, so only slice when the
    // cap actually bites.
    const kept = truncated ? all.slice(0, PIP_MAX_SKIP_SEGMENTS) : all;
    // Chapter-derived candidates are NOT published as skip segments. The PiP rail
    // draws a chapter's band from `chapters` (the only list that knows its title
    // and which chapters never paint), and it cannot tell a candidate from a
    // hand-drawn range once it is flattened — so shipping them here would paint
    // every metadata band twice in the PiP window. The prompt path is unaffected:
    // `skipPrompt` below carries whichever candidate is being offered, chapter or
    // not, because skipping it is the same action and the id already round-trips
    // to `dismissSkip`.
    const skipSegments: PipSkipSegment[] = kept
      .filter((segment) => segment.source !== "chapter")
      .map((segment) => ({
        id: segment.id,
        start: segment.start,
        end: segment.end,
        category: segment.category,
      }));
    const prompt = snapshot.activePrompt;
    const chapters = snapshot.chapters;
    return {
      skipSegments,
      skipPrompt:
        prompt === null
          ? null
          : {
              id: prompt.id,
              start: prompt.start,
              end: prompt.end,
              category: prompt.category,
              label: prompt.label,
            },
      // The pill is an affordance: withhold it until this load has real audio.
      canSkip: snapshot.hasRealPlayback,
      chapters: readPipChapters(chapters, chapterCache),
      truncatedChapters:
        chapters.length > PIP_MAX_CHAPTERS ? chapters.length : null,
      truncatedTotal: truncated ? all.length : null,
    };
  } catch (error) {
    logPipError("pip-state-skip-failed", error, "warn");
    return empty;
  }
}
