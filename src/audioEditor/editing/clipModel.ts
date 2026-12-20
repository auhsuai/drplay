import type { Clip, Edl, Track } from "../edl";
import type { Frame } from "../timeline";
import { sourceFrameForTimelineFrame } from "../waveform";

export function clipStretch(clip: Pick<Clip, "stretch">): number {
  return clip.stretch && clip.stretch > 0 && Number.isFinite(clip.stretch)
    ? clip.stretch
    : 1;
}

export function clipPitch(clip: Pick<Clip, "pitchSemitones">): number {
  return clip.pitchSemitones && Number.isFinite(clip.pitchSemitones)
    ? clip.pitchSemitones
    : 0;
}

export function findTrack(edl: Edl, trackId: string): Track | undefined {
  return edl.tracks.find((track) => track.id === trackId);
}

export function clipSourceSampleRate(clip: Clip, edl: Edl): number {
  const format = clip.sourceFormat ?? findTrack(edl, clip.trackId)?.format;
  return format && format.sampleRate > 0 ? format.sampleRate : edl.sampleRate;
}

export function clipSourceTotalFrames(clip: Clip, edl: Edl): Frame | null {
  const format = clip.sourceFormat ?? findTrack(edl, clip.trackId)?.format;
  return format ? format.durationFrames : null;
}

export function clipSourceEndFrame(clip: Clip, edl: Edl): Frame {
  return sourceFrameForTimelineFrame(
    clip,
    clip.startFrame + clip.durationFrames,
    edl.sampleRate,
    clipSourceSampleRate(clip, edl),
  );
}

export function uniqueId(base: string, used: Set<string>): string {
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  let suffix = 2;
  while (used.has(`${base}~${String(suffix)}`)) suffix++;
  const id = `${base}~${String(suffix)}`;
  used.add(id);
  return id;
}

export function filterSelected(edl: Edl, ids: readonly string[]): string[] {
  const existing = new Set(edl.clips.map((clip) => clip.id));
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of ids) {
    if (existing.has(id) && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

export function clampFrame(frame: Frame, min: Frame, max: Frame): Frame {
  if (frame < min) return min;
  if (frame > max) return max;
  return frame;
}

export function sourceRateFor(edl: Edl, clip: Clip): number {
  return clipSourceSampleRate(clip, edl);
}

/**
 * Subtract [newClip.start, newClip.end) from every other clip on the target
 * track, splitting/trimming the overlapped clips (auda-style overwrite).
 */
export function overwriteWithClip(
  edl: Edl,
  baseClips: Clip[],
  newClip: Clip,
  existingUsedIds?: Set<string>,
): Clip[] {
  const used = existingUsedIds ?? new Set<string>();
  if (!existingUsedIds) {
    for (const clip of edl.clips) used.add(clip.id);
  }
  for (const clip of baseClips) used.add(clip.id);
  used.add(newClip.id);
  const result: Clip[] = [];
  const nStart = newClip.startFrame;
  const nEnd = nStart + newClip.durationFrames;
  for (const other of baseClips) {
    if (other.id === newClip.id) continue;
    if (other.trackId !== newClip.trackId || other.durationFrames <= 0n) {
      result.push(other);
      continue;
    }
    const oStart = other.startFrame;
    const oEnd = oStart + other.durationFrames;
    if (nEnd <= oStart || nStart >= oEnd) {
      result.push(other);
      continue;
    }
    const overStart = nStart > oStart ? nStart : oStart;
    const overEnd = nEnd < oEnd ? nEnd : oEnd;
    const hasLeft = overStart > oStart;
    const hasRight = overEnd < oEnd;
    if (hasLeft) {
      result.push({ ...other, durationFrames: overStart - oStart });
    }
    if (hasRight) {
      const offsetFrames = sourceFrameForTimelineFrame(
        other,
        overEnd,
        edl.sampleRate,
        sourceRateFor(edl, other),
      );
      const id = hasLeft
        ? uniqueId(`${other.id}~s${String(overEnd)}`, used)
        : other.id;
      result.push({
        ...other,
        id,
        startFrame: overEnd,
        durationFrames: oEnd - overEnd,
        offsetFrames,
      });
    }
  }
  result.push(newClip);
  return result;
}

export function replaceClip(
  edl: Edl,
  clipId: string,
  transform: (clip: Clip) => Clip,
): Edl | null {
  const existing = edl.clips.find((clip) => clip.id === clipId);
  if (!existing) return null;
  const nextClip = transform(existing);
  const others = edl.clips.filter((clip) => clip.id !== clipId);
  const clips = overwriteWithClip(edl, others, nextClip);
  return { ...edl, clips };
}
