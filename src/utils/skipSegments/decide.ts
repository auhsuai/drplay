import type {
  ActiveSkipSegment,
  SkipCategoryActions,
  SkipSegment,
} from "./types";
import {
  AUTO_SKIP_MAX_JUMP_SECONDS,
  END_GUARD_SECONDS,
  MIN_SEGMENT_SECONDS,
} from "./constants";
import { compareSegments, hasOverlap, sortSegments } from "./validate";

/**
 * Merge the segments of ONE file with the segments inherited from its folders
 * into the list the player and the UI should act on.
 *
 * Folder segments apply to the whole folder subtree and are resolved by the
 * caller: this function just receives the already-collected live folder rows
 * (direct parent plus ancestors) and the file's own rows. A file segment always
 * wins any overlap — the user who marked a range for this one track has stated
 * something more specific than whoever marked the folder, and honouring the
 * folder instead would make per-file editing appear to do nothing.
 *
 * A folder segment that overlaps any file segment is dropped WHOLE rather than
 * trimmed: a partially inherited range would silently change its start or end
 * and no longer match what the user drew on the folder.
 *
 * Output is in `sortSegments` order. Tombstoned rows are the caller's
 * responsibility — pass live rows.
 */
export function resolveActiveSegments(
  fileSegments: readonly SkipSegment[],
  folderSegments: readonly SkipSegment[],
): ActiveSkipSegment[] {
  const merged: ActiveSkipSegment[] = fileSegments.map((segment) => ({
    ...segment,
    source: "file",
  }));

  for (const segment of folderSegments) {
    if (hasOverlap(fileSegments, segment)) continue;
    merged.push({ ...segment, source: "folder" });
  }

  return merged.sort(compareSegments);
}

/**
 * Resolve file segments + a NEAREST-FIRST list of folder levels into the
 * segments active for one track.
 *
 * Precedence: a segment at a nearer level wins any overlap against a farther
 * level (file > direct parent > grandparent > ... > root).
 * A1: an overlap is decided on ALL rows including DISABLED ones — a disabled
 * segment still occupies its range and blocks its ancestors — while the output
 * contains only enabled rows.
 *
 * WHY disabled rows block: switching a segment off is the user stating "there is
 * nothing to skip here", which is different from never having marked the range.
 * If the disabled row did not block, a coarser segment authored on an ancestor
 * folder would silently take its place and start skipping content the user
 * explicitly turned off. The row therefore occupies its range but is not
 * emitted, so neither the seek rail nor the auto-skip sees it.
 *
 * Nesting order is the whole point of this function versus `resolveActiveSegments`:
 * a folder segment must lose to EVERY nearer level, not only to the file's own
 * rows, otherwise a broad rule on the library root would override a precise one
 * on the series folder.
 *
 * A segment that loses (overlaps a nearer range) is dropped WHOLE rather than
 * trimmed, for the same reason as in `resolveActiveSegments`: a partially
 * inherited range would no longer match what its author drew, and its remaining
 * edges would appear out of nowhere.
 *
 * Folders are walked nearest-first over `sortSegments`-ordered levels so the tie
 * between two segments of the SAME level is deterministic, and the output is
 * returned in `sortSegments` order. Tombstoned rows never block and never
 * render. Pure: no clock, no I/O.
 */
export function resolveLayeredSegments(
  fileSegments: readonly SkipSegment[],
  folderLevelsNearestFirst: readonly (readonly SkipSegment[])[],
): ActiveSkipSegment[] {
  // Live rows only: a tombstone must not keep claiming a range, otherwise a
  // deleted folder segment would permanently shadow the file's own one.
  const liveFileSegments = fileSegments.filter(
    (segment) => segment.deleted !== true,
  );

  // Ranges already claimed by something nearer. Seeded with the file's ranges
  // because the file outranks every folder level.
  const blockers: SkipSegment[] = [...liveFileSegments];
  const merged: ActiveSkipSegment[] = liveFileSegments
    .filter((segment) => segment.enabled)
    .map((segment) => ({ ...segment, source: "file" }));

  for (const level of folderLevelsNearestFirst) {
    for (const segment of sortSegments(level)) {
      if (segment.deleted === true) continue;
      if (hasOverlap(blockers, segment)) continue;
      blockers.push(segment);
      // A disabled nearer row just claimed the range (A1) and is not emitted.
      if (!segment.enabled) continue;
      merged.push({ ...segment, source: "folder" });
    }
  }

  return merged.sort(compareSegments);
}

/**
 * The segment covering `time`, or null.
 *
 * Half-open containment: `start <= time < end`. The instant a segment ends is
 * already outside it, which is what makes back-to-back segments resolve to
 * exactly one segment per instant.
 *
 * Returns the FIRST match in list order — callers pass a sorted list
 * (`resolveActiveSegments`), so an (invalid) overlapping pair still resolves
 * deterministically. Non-finite times return null: a media clock mid-load
 * reports NaN, and NaN must never be treated as "inside".
 */
export function findSegmentAt(
  segments: readonly ActiveSkipSegment[],
  time: number,
): ActiveSkipSegment | null {
  if (!Number.isFinite(time)) return null;
  for (const segment of segments) {
    if (segment.start <= time && time < segment.end) return segment;
  }
  return null;
}

/**
 * Fit a segment into a (possibly newly known) track duration.
 *
 * Metadata can arrive late, change (a re-encode, a different stream), or be
 * missing on a folder segment authored against a longer file. Clamping keeps
 * the stored row usable without rewriting it: the markers stay inside the rail
 * instead of painting past the end.
 *
 * Returns the SAME object when there is nothing to do (unusable duration, or
 * clamping would empty the range) so callers can use identity to skip work; the
 * caller filters emptied ranges out.
 */
export function clampSegmentToDuration(
  segment: SkipSegment,
  duration: number,
): SkipSegment {
  if (!Number.isFinite(duration) || duration <= 0) return segment;

  const start = Math.min(Math.max(segment.start, 0), duration);
  const end = Math.min(Math.max(segment.end, 0), duration);
  if (end <= start) return segment;

  if (start === segment.start && end === segment.end) return segment;
  return { ...segment, start, end };
}

export type SkipCandidateInput = {
  /** Playhead this tick, in seconds. */
  time: number;
  /** Playhead at the previous tick, in seconds. */
  previousTime: number;
  /** Track duration, in seconds. */
  duration: number;
  /** Whether the player is actually advancing. */
  isPlaying: boolean;
  /** True for the first tick after a track load (see A3). */
  isFirstTick: boolean;
  /** Segments already auto-skipped since this track load. */
  skippedIds: readonly string[];
  /** Segments the user undid/dismissed. */
  suppressedIds: readonly string[];
  /** Per-category action; only `auto` may jump. */
  categoryActions: SkipCategoryActions;
};

export type SkipDecision = { segment: ActiveSkipSegment; target: number };

/**
 * Decide whether the playhead should be auto-skipped right now, and where to.
 *
 * The guards are cheap-to-expensive in the order the caller's state can
 * invalidate them, and every one of them is load-bearing:
 *
 * - Not playing → no jump. Seeking while paused (or while scrubbing) fights the
 *   user's own drag and can bounce the playhead out of the segment they are
 *   inspecting.
 * - Unknown duration → no jump. Provenance of "near the end" is meaningless.
 * - Already skipped this load → no jump. Auto-skip happens at most ONCE per
 *   track load, otherwise a user who deliberately seeks back into an intro has
 *   their seek undone forever.
 * - Suppressed → no jump. The user pressed Undo.
 * - The category is not on `auto` → no jump. `off` means "do not act", and
 *   `ask` means "offer it", which is the prompt path, not this one.
 *
 * A3 (never LAND on the very end): the destination is clamped to
 * `duration - END_GUARD_SECONDS`, because seeking to the very end races the
 * player's own `ended` transition and can leave the UI showing a finished track
 * as current. The clamp adjusts the DESTINATION only — it never cancels the
 * skip. Cancelling it used to be the behaviour, and it made a next-episode
 * preview (which ends at the end of the file, i.e. always inside the guard)
 * unskippable: the one chapter a user most wants skipped was the one chapter the
 * guard obeyed. Clamping is the better reading of the request, too: "skip the
 * preview" is satisfied by "stop just before the end"; leaving it playing is not
 * a smaller skip, it is a refusal.
 *
 * A4 (only skip a NATURAL entry): the skip fires on the tick where the playhead
 * has just crossed into the segment during normal playback. `isFirstTick`
 * covers the resume/start case — loading a track straight into an intro must
 * still skip, and there is no previous playhead to compare. Otherwise the
 * forward delta must be non-negative and at most
 * `AUTO_SKIP_MAX_JUMP_SECONDS`. A backward seek, a large forward seek, or an
 * unknown previous playhead all mean "the user chose to be here": they are
 * inspecting or resuming deliberately, so no jump. DO NOT "simplify" this to a
 * plain containment check — that version snatches the playhead away every time
 * someone scrubs into an intro to look at it.
 *
 * The remaining time (clamped target minus playhead) shorter than
 * `MIN_SEGMENT_SECONDS` is not worth a seek.
 *
 * Returns `{ segment, target }` where `target` is the clamped destination; the
 * caller performs the seek and records `segment.id` in `skippedIds`.
 */
export function decideAutoSkip(
  segments: readonly ActiveSkipSegment[],
  input: SkipCandidateInput,
): SkipDecision | null {
  // Boolean-typed, so a negated check is equivalent to `!== true` and is what
  // the repo's lint config requires.
  if (!input.isPlaying) return null;
  if (!Number.isFinite(input.duration) || input.duration <= 0) return null;
  if (!Number.isFinite(input.time)) return null;

  const segment = findSegmentAt(segments, input.time);
  if (segment === null) return null;

  if (input.skippedIds.includes(segment.id)) return null;
  if (input.suppressedIds.includes(segment.id)) return null;
  // Only `auto` acts on its own. Read per category, not globally: the whole
  // point of the tri-state is that a user can auto-skip sponsors while being
  // asked about intros (and have `other` off entirely).
  if (input.categoryActions[segment.category] !== "auto") return null;

  // A3: never LAND on the last moments of the track, but never refuse the skip
  // just because its destination is there.
  //
  // The guard used to `return null` whenever `segment.end >= duration -
  // END_GUARD_SECONDS`, which silently made the most common closing chapter —
  // a next-episode preview, which ends at the end of the file — impossible to
  // skip. The arithmetic on a real file: a preview ending at 1418.016 with a
  // 1418.048s duration is 0.032s from the end, i.e. inside the 0.05s window, so
  // the whole feature stood down exactly where the user had asked it to act.
  //
  // Only the DESTINATION is a problem, so only the destination is adjusted: the
  // target is clamped to `duration - END_GUARD_SECONDS` (strictly short of the
  // end, so the player's own `ended` transition is never raced) while the skip
  // itself still happens. That is also the honest reading of the user's intent:
  // they asked to skip the preview, and "stop just before the end" is precisely
  // that outcome — refusing leaves the content playing, which is what they
  // complained about. Nothing is skipped "less", either: the remaining
  // 0.032s is not content anyone can watch.
  const target = Math.min(segment.end, input.duration - END_GUARD_SECONDS);

  // A4: a jump must still be worth making.
  //
  // Measured on the CLAMPED target, and in this order — the two rules compose:
  // a segment whose declared end looks far away but whose clamped destination
  // is under `MIN_SEGMENT_SECONDS` ahead of the playhead is still not worth a
  // seek (and a playhead already past the clamp is refused for the same reason,
  // since the remainder is negative). Checking the unclamped `segment.end` here
  // would let a pointless sub-0.5s hop through.
  if (target - input.time < MIN_SEGMENT_SECONDS) return null;

  const delta = input.time - input.previousTime;
  const enteredNaturally =
    Number.isFinite(delta) && delta >= 0 && delta <= AUTO_SKIP_MAX_JUMP_SECONDS;
  // `isFirstTick` bypasses the natural-entry test entirely: after a track load
  // there is no meaningful previous playhead, and resuming INSIDE an intro must
  // still skip.
  if (!input.isFirstTick && !enteredNaturally) return null;

  return { segment, target };
}

/**
 * Manual mode's prompt selector: the segment the user should be offered right
 * now, or null.
 *
 * "Manual mode" is now per category (`ask`); a segment whose category is `auto`
 * never reaches here (the caller branches on the action first), and one whose
 * category is `off` must never be offered — offering a skip the user switched
 * off is exactly the noise `off` exists to prevent. Checking `!== "ask"` here
 * rather than at the call site keeps the rule with the function that depends on
 * it, so a second caller cannot get it wrong.
 *
 * Same half-open containment and same suppression list as auto mode, plus the
 * same "playback is real" gate.
 *
 * WHY `isPlayable` exists: auto mode has always refused to act unless the
 * player is advancing (rule A1 in `decideAutoSkip`). Manual mode had no such
 * guard, so it offered a skip on the strength of a playhead that may only be a
 * synthetic interpolation of a load that never produced audio. That asymmetry
 * is what let the pill appear — and be clicked — with nothing playing.
 *
 * Why the flag is "playable" and not "playing": manual mode must keep offering
 * its prompt while PAUSED (M4: Enter works while paused). "Playing right now"
 * would erase that contract, so callers pass "this load has real audio" — once
 * true it stays true for the load, and pause no longer matters.
 *
 * `options.isFirstTick` is accepted and deliberately UNUSED for now: the caller
 * already gates edge detection on its own first-tick flag before asking for a
 * prompt, so this function only needs "is there a segment here". It stays in the
 * signature because a later phase adds prompt edge-detection (show the prompt
 * once per entry instead of on every tick), and changing the parameter list then
 * would ripple through every caller for no behavioural reason today.
 */
export function resolvePromptSegment(
  segments: readonly ActiveSkipSegment[],
  time: number,
  options: {
    suppressedIds: readonly string[];
    isFirstTick: boolean;
    /** Playback is running. Manual mode may still offer a prompt while paused
     *  (M4), so callers pass "has real playback started" here rather than
     *  "is playing right now" — see the doc comment. */
    isPlayable: boolean;
    /** Per-category action; only `ask` produces a prompt. */
    categoryActions: SkipCategoryActions;
  },
): ActiveSkipSegment | null {
  if (!options.isPlayable) return null;
  const segment = findSegmentAt(segments, time);
  if (segment === null) return null;
  if (options.suppressedIds.includes(segment.id)) return null;
  if (options.categoryActions[segment.category] !== "ask") return null;
  return segment;
}
