import type { Clip, Edl } from "../edl";
import {
  clipPitch,
  clipSourceEndFrame,
  clipStretch,
  filterSelected,
  replaceClip,
  sourceRateFor,
} from "./clipModel";
import { PITCH_EPSILON, STRETCH_EPSILON } from "./constants";
import type { ClipPitchSpeedSettings } from "./types";

export function changePitch(
  edl: Edl,
  clipIds: readonly string[],
  deltaSemitones: number,
): Edl {
  if (!Number.isFinite(deltaSemitones) || deltaSemitones === 0) return edl;
  const ids = new Set(clipIds);
  let changed = false;
  const clips: Clip[] = [];
  for (const clip of edl.clips) {
    if (ids.has(clip.id)) {
      const pitch = clipPitch(clip) + deltaSemitones;
      if (Number.isFinite(pitch)) {
        changed = true;
        clips.push({ ...clip, pitchSemitones: pitch });
        continue;
      }
    }
    clips.push(clip);
  }
  return changed ? { ...edl, clips } : edl;
}

export const MIN_CLIP_SPEED_PERCENT = 1;
export const MAX_CLIP_SPEED_PERCENT = 1000;

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/**
 * Return a copy of the clip at the new playback speed. The source span stays
 * the same, so speed 200% halves the timeline duration (auda semantics).
 */
function clipWithSpeedPercent(
  edl: Edl,
  clip: Clip,
  speedPercent: number,
): Clip | null {
  if (!isFiniteNumber(speedPercent) || speedPercent <= 0) return null;
  const newStretch = 100 / speedPercent;
  if (!Number.isFinite(newStretch) || newStretch <= 0) return null;
  const oldStretch = clipStretch(clip);
  if (Math.abs(newStretch - oldStretch) < STRETCH_EPSILON) {
    return { ...clip, stretch: newStretch };
  }
  const srcRate = sourceRateFor(edl, clip);
  const sourceEnd = clipSourceEndFrame(clip, edl);
  const sourceSpan = Number(sourceEnd - clip.offsetFrames);
  let nextDuration: number;
  if (sourceSpan > 0 && srcRate > 0) {
    // Floor keeps the mapped source end inside the original span (invariant).
    nextDuration = Math.floor(
      (sourceSpan * edl.sampleRate * newStretch) / srcRate,
    );
  } else {
    nextDuration = Math.round(
      (Number(clip.durationFrames) * newStretch) / oldStretch,
    );
  }
  if (!Number.isFinite(nextDuration) || nextDuration < 1) nextDuration = 1;
  return {
    ...clip,
    stretch: newStretch,
    durationFrames: BigInt(Math.round(nextDuration)),
  };
}

/** Set one clip's exact playback speed percentage as an undoable EDL edit. */
export function setClipSpeedPercent(
  edl: Edl,
  clipId: string,
  speedPercent: number,
): Edl {
  const clip = edl.clips.find((c) => c.id === clipId);
  if (!clip) return edl;
  const nextClip = clipWithSpeedPercent(edl, clip, speedPercent);
  if (!nextClip) return edl;
  if (
    nextClip.durationFrames === clip.durationFrames &&
    Math.abs(clipStretch(nextClip) - clipStretch(clip)) < STRETCH_EPSILON
  ) {
    return edl;
  }
  return replaceClip(edl, clipId, () => nextClip) ?? edl;
}

/**
 * Apply the Pitch and speed dialog values to every selected clip as one edit:
 * semitones + cents shift pitch (length unaffected), speed percent scales
 * timeline length keeping source span, and Optimize for voice sets formant
 * compensation per clip.
 */
export function applyPitchAndSpeed(
  edl: Edl,
  clipIds: readonly string[],
  settings: ClipPitchSpeedSettings,
): Edl {
  const { semitones, cents, speedPercent, formantCompensation } = settings;
  if (
    !isFiniteNumber(semitones) ||
    !isFiniteNumber(cents) ||
    !isFiniteNumber(speedPercent) ||
    speedPercent <= 0 ||
    !Number.isFinite(semitones + cents / 100)
  ) {
    return edl;
  }
  const wanted = new Set(clipIds);
  const ids = filterSelected(edl, clipIds).filter((id) => wanted.has(id));
  if (ids.length === 0) return edl;
  const pitch = semitones + cents / 100;
  let current = edl;
  for (const id of ids) {
    const clip = current.clips.find((c) => c.id === id);
    if (!clip) continue;
    const withSpeed = clipWithSpeedPercent(current, clip, speedPercent);
    if (!withSpeed) continue;
    const nextClip: Clip = {
      ...withSpeed,
      pitchSemitones: pitch,
      formantCompensation,
    };
    const unchanged =
      Math.abs(clipPitch(clip) - pitch) < PITCH_EPSILON &&
      (clip.formantCompensation ?? false) === formantCompensation &&
      nextClip.durationFrames === clip.durationFrames &&
      Math.abs(clipStretch(nextClip) - clipStretch(clip)) < STRETCH_EPSILON;
    if (unchanged) continue;
    const replaced = replaceClip(current, id, () => nextClip);
    if (replaced) current = replaced;
  }
  return current;
}
