import type { AudioFormatInfo, Clip, Edl, EdlCommand, Track } from "./edl";
import { pickTrackColor } from "./trackColors";
import type { Frame } from "./timeline";
import {
  sourceFrameForTimelineFrame,
  timelineFramesForSourceSpan,
} from "./waveform";

export type EditTransform = (edl: Edl) => Edl;

export const MIN_CLIP_DURATION_FRAMES = 1n;
export const STRETCH_WARN_MIN = 0.5;
export const STRETCH_WARN_MAX = 2;
const STRETCH_EPSILON = 1e-6;
const PITCH_EPSILON = 1e-9;
const NEW_TRACK_VOLUME_DB = 0;

export interface TimeSelection {
  startFrame: Frame;
  endFrame: Frame;
  trackIds: string[];
}

export interface ClipboardItem {
  sourceName: string;
  sourceId?: string;
  sourceFormat?: AudioFormatInfo;
  name: string;
  /** Source-track color carried by the copied slice. */
  color: string;
  relativeStartFrame: Frame;
  durationFrames: Frame;
  offsetFrames: Frame;
  stretch: number;
  pitchSemitones: number;
  originTrackId: string;
}

/** Clipboard stores EDL slices only (no PCM). */
export interface EdlClipboard {
  items: ClipboardItem[];
}

export interface JoinCheckOk {
  ok: true;
  clip: Clip;
  removedIds: string[];
}

export interface JoinCheckFail {
  ok: false;
  reason: string;
}

export type JoinCheck = JoinCheckOk | JoinCheckFail;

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

function findTrack(edl: Edl, trackId: string): Track | undefined {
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

/** Playback speed percentage shown on a stretched clip badge. */
export function clipSpeedPercent(clip: Pick<Clip, "stretch">): number {
  return 100 / clipStretch(clip);
}

/** Exact speed value for inputs (up to 3 decimals, like auda clip speed). */
export function formatSpeedPercentValue(percent: number): string {
  if (!Number.isFinite(percent)) return "100";
  return String(Math.round(percent * 1000) / 1000);
}

export function isStretchOutOfQualityRange(
  clip: Pick<Clip, "stretch">,
): boolean {
  const stretch = clipStretch(clip);
  return stretch < STRETCH_WARN_MIN || stretch > STRETCH_WARN_MAX;
}

/** Run an edit as a reversible command and check EDL invariants after it. */
export function editCommand(
  id: string,
  label: string,
  transform: EditTransform,
): EdlCommand {
  let before: Edl | null = null;
  return {
    id,
    label,
    apply(edl) {
      const next = transform(edl);
      assertEdlInvariants(next);
      before = edl;
      return next;
    },
    revert(edl) {
      assertEdlInvariants(edl);
      return before ?? edl;
    },
  };
}

export function validateEdl(edl: Edl): string[] {
  const errors: string[] = [];
  const trackIds = new Set<string>();
  for (const track of edl.tracks) {
    if (trackIds.has(track.id)) errors.push(`duplicate track id ${track.id}`);
    trackIds.add(track.id);
  }
  const clipIds = new Set<string>();
  for (const clip of edl.clips) {
    if (clipIds.has(clip.id)) errors.push(`duplicate clip id ${clip.id}`);
    clipIds.add(clip.id);
    if (!trackIds.has(clip.trackId)) {
      errors.push(`clip ${clip.id} references unknown track ${clip.trackId}`);
    }
    if (clip.durationFrames < 0n) {
      errors.push(`clip ${clip.id} has negative duration`);
    }
    if (clip.startFrame < 0n) {
      errors.push(`clip ${clip.id} has negative start`);
    }
    if (clip.offsetFrames < 0n) {
      errors.push(`clip ${clip.id} has negative source offset`);
    }
    const stretch = clip.stretch ?? 1;
    if (!Number.isFinite(stretch) || stretch <= 0) {
      errors.push(`clip ${clip.id} has invalid stretch`);
    }
    if (
      clip.pitchSemitones !== undefined &&
      !Number.isFinite(clip.pitchSemitones)
    ) {
      errors.push(`clip ${clip.id} has invalid pitch`);
    }
    if (
      clip.formantCompensation !== undefined &&
      typeof clip.formantCompensation !== "boolean"
    ) {
      errors.push(`clip ${clip.id} has invalid formant compensation`);
    }
    const total = clipSourceTotalFrames(clip, edl);
    if (total !== null && Number.isFinite(stretch) && stretch > 0) {
      if (clip.offsetFrames > total) {
        errors.push(`clip ${clip.id} source offset exceeds source length`);
      } else {
        const endSource = sourceFrameForTimelineFrame(
          clip,
          clip.startFrame + clip.durationFrames,
          edl.sampleRate,
          clipSourceSampleRate(clip, edl),
        );
        if (endSource > total) {
          errors.push(`clip ${clip.id} source range exceeds source length`);
        }
      }
    }
  }
  for (const track of edl.tracks) {
    const clips = edl.clips
      .filter((clip) => clip.trackId === track.id && clip.durationFrames > 0n)
      .sort((a, b) =>
        a.startFrame < b.startFrame ? -1 : a.startFrame > b.startFrame ? 1 : 0,
      );
    for (let i = 1; i < clips.length; i++) {
      const prev = clips[i - 1];
      const cur = clips[i];
      if (prev && cur) {
        const prevEnd = prev.startFrame + prev.durationFrames;
        if (prevEnd > cur.startFrame) {
          errors.push(
            `clips ${prev.id} and ${cur.id} overlap on track ${track.id}`,
          );
        }
      }
    }
  }
  return errors;
}

export function assertEdlInvariants(edl: Edl): void {
  const errors = validateEdl(edl);
  if (errors.length > 0) {
    throw new Error(`EDL invariant violation: ${errors.join("; ")}`);
  }
}

function uniqueId(base: string, used: Set<string>): string {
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

function filterSelected(edl: Edl, ids: readonly string[]): string[] {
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

function clampFrame(frame: Frame, min: Frame, max: Frame): Frame {
  if (frame < min) return min;
  if (frame > max) return max;
  return frame;
}

function sourceRateFor(edl: Edl, clip: Clip): number {
  return clipSourceSampleRate(clip, edl);
}

/**
 * Subtract [newClip.start, newClip.end) from every other clip on the target
 * track, splitting/trimming the overlapped clips (auda-style overwrite).
 */
function overwriteWithClip(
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

function replaceClip(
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

export function setClipSelection(
  edl: Edl,
  ids: readonly string[],
  trackId?: string | null,
): Edl {
  const valid = filterSelected(edl, ids);
  let selectedTrackId = trackId === undefined ? edl.selectedTrackId : trackId;
  if (trackId === undefined && valid.length > 0) {
    const clip = edl.clips.find((c) => c.id === valid[0]);
    if (clip) selectedTrackId = clip.trackId;
  }
  return { ...edl, selectedTrackId, selectedClipIds: valid };
}

export function toggleClipSelection(edl: Edl, clipId: string): Edl {
  const clip = edl.clips.find((c) => c.id === clipId);
  if (!clip) return edl;
  const has = edl.selectedClipIds.includes(clipId);
  const next = has
    ? edl.selectedClipIds.filter((id) => id !== clipId)
    : [...edl.selectedClipIds, clipId];
  return {
    ...edl,
    selectedTrackId: has ? edl.selectedTrackId : clip.trackId,
    selectedClipIds: next,
  };
}

export function selectClipRange(
  edl: Edl,
  trackId: string,
  fromClipId: string,
  toClipId: string,
  existingSelected: readonly string[],
): string[] {
  const trackClips = edl.clips
    .filter((clip) => clip.trackId === trackId)
    .sort((a, b) =>
      a.startFrame < b.startFrame ? -1 : a.startFrame > b.startFrame ? 1 : 0,
    );
  const fromIndex = trackClips.findIndex((c) => c.id === fromClipId);
  const toIndex = trackClips.findIndex((c) => c.id === toClipId);
  if (fromIndex < 0 || toIndex < 0) return [...existingSelected];
  const lo = Math.min(fromIndex, toIndex);
  const hi = Math.max(fromIndex, toIndex);
  const result = [...existingSelected];
  for (let i = lo; i <= hi; i++) {
    const id = trackClips[i]?.id;
    if (id && !result.includes(id)) result.push(id);
  }
  return result;
}

export function selectAllClips(edl: Edl): { edl: Edl; ids: string[] } {
  const ids = edl.clips.map((clip) => clip.id);
  return { edl: { ...edl, selectedClipIds: ids }, ids };
}

/** Split every clip that strictly contains a frame; total timeline is kept. */
export function splitAtFrames(edl: Edl, cutFrames: readonly Frame[]): Edl {
  return splitClipsInternal(edl, cutFrames, null);
}

/** Split tool click: split only the clip under the pointer. */
export function splitClipAtFrame(edl: Edl, clipId: string, frame: Frame): Edl {
  return splitClipsInternal(edl, [frame], clipId);
}

function splitClipsInternal(
  edl: Edl,
  cutFrames: readonly Frame[],
  onlyClipId: string | null,
): Edl {
  const frames = [...new Set(cutFrames.map((f) => f.toString()))]
    .map((s) => BigInt(s))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (frames.length === 0) return edl;
  const used = new Set(edl.clips.map((clip) => clip.id));
  const selected = new Set(edl.selectedClipIds);
  const nextSelected: string[] = [];
  const nextClips: Clip[] = [];
  for (const clip of edl.clips) {
    const end = clip.startFrame + clip.durationFrames;
    const inside =
      onlyClipId !== null && clip.id !== onlyClipId
        ? []
        : frames.filter((frame) => frame > clip.startFrame && frame < end);
    if (inside.length === 0) {
      nextClips.push(clip);
      if (selected.has(clip.id)) nextSelected.push(clip.id);
      continue;
    }
    const srcRate = sourceRateFor(edl, clip);
    const boundaries = [clip.startFrame, ...inside, end];
    for (let i = 0; i < boundaries.length - 1; i++) {
      const pieceStart = boundaries[i] ?? clip.startFrame;
      const pieceEnd = boundaries[i + 1] ?? end;
      const isFirst = i === 0;
      const id = isFirst
        ? clip.id
        : uniqueId(`${clip.id}~s${String(pieceStart)}`, used);
      const offsetFrames = isFirst
        ? clip.offsetFrames
        : sourceFrameForTimelineFrame(
            clip,
            pieceStart,
            edl.sampleRate,
            srcRate,
          );
      nextClips.push({
        ...clip,
        id,
        startFrame: pieceStart,
        durationFrames: pieceEnd - pieceStart,
        offsetFrames,
      });
      if (selected.has(clip.id)) nextSelected.push(id);
    }
  }
  return {
    ...edl,
    clips: nextClips,
    selectedClipIds: filterSelected({ ...edl, clips: nextClips }, nextSelected),
  };
}

export function trimClipEdge(
  edl: Edl,
  clipId: string,
  edge: "left" | "right",
  targetFrame: Frame,
): Edl {
  const clip = edl.clips.find((c) => c.id === clipId);
  if (!clip) return edl;
  const srcRate = sourceRateFor(edl, clip);
  const rate = srcRate / edl.sampleRate;
  const stretch = clipStretch(clip);
  const start = clip.startFrame;
  const end = start + clip.durationFrames;
  const total = clipSourceTotalFrames(clip, edl);
  if (edge === "left") {
    const maxLeftTimeline =
      clip.offsetFrames > 0n
        ? Math.floor((Number(clip.offsetFrames) * stretch) / rate)
        : 0;
    const minStart =
      start > BigInt(maxLeftTimeline) ? start - BigInt(maxLeftTimeline) : 0n;
    const maxStart = end - MIN_CLIP_DURATION_FRAMES;
    if (maxStart < start && minStart > maxStart) return edl;
    const newStart = clampFrame(targetFrame, minStart, maxStart);
    if (newStart === start) return edl;
    const delta = newStart - start;
    let newOffset =
      clip.offsetFrames + BigInt(Math.round((Number(delta) * rate) / stretch));
    if (newOffset < 0n) newOffset = 0n;
    let newDuration = end - newStart;
    if (total !== null) {
      const endSource = sourceFrameForTimelineFrame(
        { ...clip, offsetFrames: newOffset },
        newStart + newDuration,
        edl.sampleRate,
        srcRate,
      );
      if (endSource > total) {
        const totalSpan = Number(total - newOffset);
        if (totalSpan <= 0) return edl;
        const maxDuration = BigInt(
          Math.floor(
            timelineFramesForSourceSpan(
              totalSpan,
              stretch,
              edl.sampleRate,
              srcRate,
            ),
          ),
        );
        if (maxDuration <= 0n) return edl;
        newDuration = newDuration < maxDuration ? newDuration : maxDuration;
      }
    }
    if (newDuration < MIN_CLIP_DURATION_FRAMES) return edl;
    const next = replaceClip(edl, clipId, (c) => ({
      ...c,
      startFrame: newStart,
      durationFrames: newDuration,
      offsetFrames: newOffset,
    }));
    return next ?? edl;
  }
  const minEnd = start + MIN_CLIP_DURATION_FRAMES;
  let maxEnd = targetFrame > minEnd ? targetFrame : minEnd;
  if (total !== null) {
    const remaining = total - clip.offsetFrames;
    if (remaining <= 0n) return edl;
    const maxDuration = BigInt(
      Math.floor(
        timelineFramesForSourceSpan(
          Number(remaining),
          stretch,
          edl.sampleRate,
          srcRate,
        ),
      ),
    );
    let sourceMaxEnd = start + (maxDuration > 0n ? maxDuration : 0n);
    if (sourceMaxEnd < minEnd) sourceMaxEnd = minEnd;
    while (sourceMaxEnd > minEnd) {
      const candidate = sourceFrameForTimelineFrame(
        clip,
        sourceMaxEnd,
        edl.sampleRate,
        srcRate,
      );
      if (candidate <= total) break;
      sourceMaxEnd -= 1n;
    }
    if (maxEnd > sourceMaxEnd) maxEnd = sourceMaxEnd;
  }
  const newEnd = clampFrame(targetFrame, minEnd, maxEnd);
  const newDuration = newEnd - start;
  if (newDuration === clip.durationFrames) return edl;
  const next = replaceClip(edl, clipId, (c) => ({
    ...c,
    durationFrames: newDuration,
  }));
  return next ?? edl;
}

export function stretchClipEdge(
  edl: Edl,
  clipId: string,
  edge: "left" | "right",
  targetFrame: Frame,
): Edl {
  const clip = edl.clips.find((c) => c.id === clipId);
  if (!clip) return edl;
  const srcRate = sourceRateFor(edl, clip);
  const start = clip.startFrame;
  const end = start + clip.durationFrames;
  if (clip.durationFrames < MIN_CLIP_DURATION_FRAMES) return edl;
  const sourceEnd = clipSourceEndFrame(clip, edl);
  const sourceSpan = Number(sourceEnd - clip.offsetFrames);
  const stretchForDuration = (duration: Frame): number => {
    if (sourceSpan <= 0) {
      return (
        (clipStretch(clip) * Number(duration)) / Number(clip.durationFrames)
      );
    }
    return (Number(duration) * srcRate) / (edl.sampleRate * sourceSpan);
  };
  const minEnd = start + MIN_CLIP_DURATION_FRAMES;
  const maxStart = end - MIN_CLIP_DURATION_FRAMES;
  let nextClip: Clip;
  if (edge === "right") {
    const newEnd = targetFrame < minEnd ? minEnd : targetFrame;
    const duration = newEnd - start;
    const stretch = stretchForDuration(duration);
    if (!Number.isFinite(stretch) || stretch <= 0) return edl;
    nextClip = { ...clip, durationFrames: duration, stretch };
  } else {
    let newStart = targetFrame > maxStart ? maxStart : targetFrame;
    if (newStart < 0n) newStart = 0n;
    const duration = end - newStart;
    const stretch = stretchForDuration(duration);
    if (!Number.isFinite(stretch) || stretch <= 0) return edl;
    nextClip = {
      ...clip,
      startFrame: newStart,
      durationFrames: duration,
      stretch,
    };
  }
  if (
    nextClip.startFrame === clip.startFrame &&
    nextClip.durationFrames === clip.durationFrames &&
    Math.abs(clipStretch(nextClip) - clipStretch(clip)) < STRETCH_EPSILON
  ) {
    return edl;
  }
  const next = replaceClip(edl, clipId, () => nextClip);
  return next ?? edl;
}

export function moveClip(
  edl: Edl,
  clipId: string,
  newStartFrame: Frame,
  targetTrackId: string | null,
): Edl {
  const clip = edl.clips.find((c) => c.id === clipId);
  if (!clip) return edl;
  let tracks = edl.tracks;
  let resolvedTrackId = targetTrackId;
  if (resolvedTrackId === null) {
    const usedTracks = new Set(tracks.map((t) => t.id));
    const number = tracks.length + 1;
    const id = uniqueId(`track-${String(number)}`, usedTracks);
    const sourceTrack = findTrack(edl, clip.trackId);
    const format = clip.sourceFormat ?? sourceTrack?.format;
    const newTrack: Track = {
      id,
      name: `Track ${String(number)}`,
      volumeDb: NEW_TRACK_VOLUME_DB,
      muted: false,
      solo: false,
      color: pickTrackColor(edl.tracks, edl.tracks.length),
      ...(format ? { format } : {}),
    };
    tracks = [...tracks, newTrack];
    resolvedTrackId = id;
  } else if (!tracks.some((t) => t.id === resolvedTrackId)) {
    return edl;
  }
  const start = newStartFrame < 0n ? 0n : newStartFrame;
  const movedClip: Clip = {
    ...clip,
    trackId: resolvedTrackId,
    startFrame: start,
  };
  const nextEdl: Edl = { ...edl, tracks };
  const others = edl.clips.filter((c) => c.id !== clipId);
  const clips = overwriteWithClip(nextEdl, others, movedClip);
  return {
    ...nextEdl,
    clips,
    selectedTrackId: resolvedTrackId,
    selectedClipIds: [clipId],
  };
}

export function joinCheck(edl: Edl, clipIds: readonly string[]): JoinCheck {
  const unique = [...new Set(clipIds)];
  if (unique.length < 2) {
    return { ok: false, reason: "Select at least two adjacent clips to join" };
  }
  const clips: Clip[] = [];
  for (const id of unique) {
    const clip = edl.clips.find((c) => c.id === id);
    if (!clip) return { ok: false, reason: "Selected clip was not found" };
    clips.push(clip);
  }
  clips.sort((a, b) =>
    a.startFrame < b.startFrame ? -1 : a.startFrame > b.startFrame ? 1 : 0,
  );
  const first = clips[0];
  if (!first) return { ok: false, reason: "No clips selected" };
  for (const clip of clips) {
    if (clip.trackId !== first.trackId) {
      return { ok: false, reason: "Clips must be on the same track to join" };
    }
  }
  for (let i = 1; i < clips.length; i++) {
    const prev = clips[i - 1];
    const cur = clips[i];
    if (!prev || !cur) continue;
    if (prev.startFrame + prev.durationFrames !== cur.startFrame) {
      return { ok: false, reason: "Clips must be adjacent to join" };
    }
    if (prev.sourceId !== cur.sourceId || prev.sourceName !== cur.sourceName) {
      return { ok: false, reason: "Clips must come from the same source" };
    }
    if (Math.abs(clipStretch(prev) - clipStretch(cur)) > STRETCH_EPSILON) {
      return { ok: false, reason: "Clips must have the same stretch to join" };
    }
    if (Math.abs(clipPitch(prev) - clipPitch(cur)) > PITCH_EPSILON) {
      return { ok: false, reason: "Clips must have the same pitch to join" };
    }
    const expectedOffset = sourceFrameForTimelineFrame(
      prev,
      prev.startFrame + prev.durationFrames,
      edl.sampleRate,
      sourceRateFor(edl, prev),
    );
    if (cur.offsetFrames !== expectedOffset) {
      return {
        ok: false,
        reason: "Clip source offsets are not continuous; cannot join",
      };
    }
    if (prev.color.toLowerCase() !== cur.color.toLowerCase()) {
      return {
        ok: false,
        reason: "Clips must have the same color to join",
      };
    }
  }
  let totalDuration = 0n;
  for (const clip of clips) totalDuration += clip.durationFrames;
  return {
    ok: true,
    clip: { ...first, durationFrames: totalDuration },
    removedIds: clips.slice(1).map((c) => c.id),
  };
}

export function joinClips(edl: Edl, clipIds: readonly string[]): Edl {
  const check = joinCheck(edl, clipIds);
  if (!check.ok) return edl;
  const removed = new Set(check.removedIds);
  const selected = new Set(edl.selectedClipIds);
  const nextSelected: string[] = [];
  let mergedAdded = false;
  for (const id of edl.selectedClipIds) {
    if (removed.has(id)) {
      if (!mergedAdded) {
        nextSelected.push(check.clip.id);
        mergedAdded = true;
      }
    } else if (selected.has(id) && !nextSelected.includes(id)) {
      nextSelected.push(id);
    }
  }
  if (!nextSelected.includes(check.clip.id)) nextSelected.push(check.clip.id);
  const clips = edl.clips
    .filter((clip) => !removed.has(clip.id))
    .map((clip) => (clip.id === check.clip.id ? check.clip : clip));
  return {
    ...edl,
    clips,
    selectedTrackId: check.clip.trackId,
    selectedClipIds: filterSelected({ ...edl, clips }, nextSelected),
  };
}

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

export interface ClipPitchSpeedSettings {
  semitones: number;
  cents: number;
  /** Playback speed percentage (100 = original). */
  speedPercent: number;
  formantCompensation: boolean;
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

export interface TrackSetup {
  format: string;
  channels: number;
  sampleRate: number;
  bitDepth: number | null;
}

const VALID_TRACK_BIT_DEPTHS = new Set([16, 24, 32]);
const DEFAULT_TRACK_CHANNELS = 2;
const DEFAULT_TRACK_BIT_DEPTH = 24;
const MIN_TRACK_SAMPLE_RATE = 1000;
const MAX_TRACK_SAMPLE_RATE = 384000;
const MAX_TRACK_CHANNELS = 8;

function trackClipsEndFrame(edl: Edl, trackId: string): Frame {
  let max: Frame = 0n;
  for (const clip of edl.clips) {
    if (clip.trackId !== trackId) continue;
    const end = clip.startFrame + clip.durationFrames;
    if (end > max) max = end;
  }
  return max;
}

function resolvedTrackFormat(edl: Edl, track: Track): AudioFormatInfo {
  if (track.format) return track.format;
  return {
    format: "wav",
    channels: DEFAULT_TRACK_CHANNELS,
    sampleRate: edl.sampleRate,
    bitDepth: DEFAULT_TRACK_BIT_DEPTH,
    durationFrames: trackClipsEndFrame(edl, track.id),
    sizeBytes: 0,
    md5: "",
  };
}

function replaceTrackFormat(
  edl: Edl,
  trackId: string,
  nextFormat: AudioFormatInfo,
): Edl {
  return {
    ...edl,
    tracks: edl.tracks.map((track) =>
      track.id === trackId ? { ...track, format: nextFormat } : track,
    ),
  };
}

function scaledFormatDuration(
  format: AudioFormatInfo,
  newSampleRate: number,
): Frame {
  if (format.sampleRate <= 0 || format.sampleRate === newSampleRate) {
    return format.durationFrames;
  }
  return BigInt(
    Math.round(
      (Number(format.durationFrames) * newSampleRate) / format.sampleRate,
    ),
  );
}

export function renameTrack(edl: Edl, trackId: string, name: string): Edl {
  const trimmed = name.trim();
  if (!trimmed) return edl;
  const track = findTrack(edl, trackId);
  if (!track || track.name === trimmed) return edl;
  return {
    ...edl,
    tracks: edl.tracks.map((t) =>
      t.id === trackId ? { ...t, name: trimmed } : t,
    ),
  };
}

function uniqueTrackName(edl: Edl, base: string): string {
  const names = new Set(edl.tracks.map((t) => t.name));
  if (!names.has(base)) return base;
  let suffix = 2;
  while (names.has(`${base} ${String(suffix)}`)) suffix++;
  return `${base} ${String(suffix)}`;
}

export function duplicateTrack(edl: Edl, trackId: string): Edl {
  const track = findTrack(edl, trackId);
  if (!track) return edl;
  const index = edl.tracks.findIndex((t) => t.id === trackId);
  const usedTracks = new Set(edl.tracks.map((t) => t.id));
  const newTrackId = uniqueId(`${trackId}~copy`, usedTracks);
  const newTrack: Track = {
    ...track,
    id: newTrackId,
    name: uniqueTrackName(edl, `${track.name} copy`),
    color: pickTrackColor(edl.tracks, index + 1),
    ...(track.format ? { format: { ...track.format } } : {}),
  };
  const usedClips = new Set(edl.clips.map((c) => c.id));
  const clonedClips: Clip[] = edl.clips
    .filter((clip) => clip.trackId === trackId)
    .map((clip) => ({
      ...clip,
      id: uniqueId(`${clip.id}~copy`, usedClips),
      trackId: newTrackId,
      ...(clip.sourceFormat ? { sourceFormat: { ...clip.sourceFormat } } : {}),
    }));
  const tracks = [...edl.tracks];
  tracks.splice(index + 1, 0, newTrack);
  return {
    ...edl,
    tracks,
    clips: [...edl.clips, ...clonedClips],
  };
}

export function deleteTrack(edl: Edl, trackId: string): Edl {
  const index = edl.tracks.findIndex((t) => t.id === trackId);
  if (index < 0) return edl;
  const tracks = edl.tracks.filter((t) => t.id !== trackId);
  const clips = edl.clips.filter((clip) => clip.trackId !== trackId);
  let selectedTrackId = edl.selectedTrackId;
  if (selectedTrackId === trackId) {
    selectedTrackId =
      tracks[index]?.id ?? tracks[index - 1]?.id ?? tracks[0]?.id ?? null;
  }
  return {
    ...edl,
    tracks,
    clips,
    selectedTrackId,
    selectedClipIds: filterSelected({ ...edl, clips }, edl.selectedClipIds),
  };
}

/** Track menu Format: 16/24-bit PCM or 32-bit Float (auda sample format). */
export function setTrackSampleFormat(
  edl: Edl,
  trackId: string,
  bitDepth: number,
): Edl {
  const track = findTrack(edl, trackId);
  if (!track || !VALID_TRACK_BIT_DEPTHS.has(bitDepth)) return edl;
  const base = resolvedTrackFormat(edl, track);
  const nextFormatName =
    (base.format === "wav" || base.format === "flac") &&
    !(base.format === "flac" && bitDepth === 32)
      ? base.format
      : "wav";
  if (base.format === nextFormatName && base.bitDepth === bitDepth) return edl;
  return replaceTrackFormat(edl, trackId, {
    ...base,
    format: nextFormatName,
    bitDepth,
  });
}

/** Track menu Rate / Resample track: change the track's project sample rate. */
export function setTrackSampleRate(
  edl: Edl,
  trackId: string,
  sampleRate: number,
): Edl {
  if (
    !Number.isInteger(sampleRate) ||
    sampleRate < MIN_TRACK_SAMPLE_RATE ||
    sampleRate > MAX_TRACK_SAMPLE_RATE
  ) {
    return edl;
  }
  const track = findTrack(edl, trackId);
  if (!track) return edl;
  const base = resolvedTrackFormat(edl, track);
  if (base.sampleRate === sampleRate) return edl;
  return replaceTrackFormat(edl, trackId, {
    ...base,
    sampleRate,
    durationFrames: scaledFormatDuration(base, sampleRate),
  });
}

/**
 * Apply the dashboard audio setup (format/channels/rate/bit depth) to one
 * track. Only the project EDL changes; source files on Drive are untouched.
 * Playback and export convert every clip on the track to the track format via
 * the existing engine resampler/channel mixer.
 */
export function applyTrackSetup(
  edl: Edl,
  trackId: string,
  setup: TrackSetup,
): Edl {
  if (
    !setup.format.trim() ||
    !Number.isInteger(setup.channels) ||
    setup.channels < 1 ||
    setup.channels > MAX_TRACK_CHANNELS ||
    !Number.isInteger(setup.sampleRate) ||
    setup.sampleRate < MIN_TRACK_SAMPLE_RATE ||
    setup.sampleRate > MAX_TRACK_SAMPLE_RATE ||
    (setup.bitDepth !== null && !VALID_TRACK_BIT_DEPTHS.has(setup.bitDepth))
  ) {
    return edl;
  }
  const track = findTrack(edl, trackId);
  if (!track) return edl;
  const base = resolvedTrackFormat(edl, track);
  const next: AudioFormatInfo = {
    ...base,
    format: setup.format.trim().toLowerCase(),
    channels: setup.channels,
    sampleRate: setup.sampleRate,
    bitDepth: setup.bitDepth,
    durationFrames: scaledFormatDuration(base, setup.sampleRate),
  };
  const unchanged =
    base.format === next.format &&
    base.channels === next.channels &&
    base.sampleRate === next.sampleRate &&
    base.bitDepth === next.bitDepth;
  if (unchanged) return edl;
  return replaceTrackFormat(edl, trackId, next);
}

export function renameClip(edl: Edl, clipId: string, name: string): Edl {
  const trimmed = name.trim();
  if (!trimmed) return edl;
  const existing = edl.clips.find((clip) => clip.id === clipId);
  if (!existing || existing.name === trimmed) return edl;
  return {
    ...edl,
    clips: edl.clips.map((clip) =>
      clip.id === clipId ? { ...clip, name: trimmed } : clip,
    ),
  };
}

function clipSourceFormatFor(
  edl: Edl,
  clip: Clip,
): AudioFormatInfo | undefined {
  return clip.sourceFormat ?? findTrack(edl, clip.trackId)?.format;
}

function itemFromClip(
  edl: Edl,
  clip: Clip,
  relativeStartFrame: Frame,
  offsetFrames: Frame,
  durationFrames: Frame,
): ClipboardItem {
  const format = clipSourceFormatFor(edl, clip);
  return {
    sourceName: clip.sourceName,
    ...(clip.sourceId !== undefined ? { sourceId: clip.sourceId } : {}),
    ...(format ? { sourceFormat: { ...format } } : {}),
    name: clip.name,
    color: clip.color,
    relativeStartFrame,
    durationFrames,
    offsetFrames,
    stretch: clipStretch(clip),
    pitchSemitones: clipPitch(clip),
    originTrackId: clip.trackId,
  };
}

function affectedTrackIds(edl: Edl, selection: TimeSelection): string[] {
  if (selection.trackIds.length > 0) {
    const known = new Set(edl.tracks.map((t) => t.id));
    return selection.trackIds.filter((id) => known.has(id));
  }
  return edl.tracks.map((t) => t.id);
}

export function copySelection(
  edl: Edl,
  selection: TimeSelection | null,
  selectedClipIds: readonly string[],
): EdlClipboard {
  if (selection && selection.endFrame > selection.startFrame) {
    const start = selection.startFrame;
    const end = selection.endFrame;
    const tracks = new Set(affectedTrackIds(edl, selection));
    const items: ClipboardItem[] = [];
    for (const track of edl.tracks) {
      if (!tracks.has(track.id)) continue;
      const clips = edl.clips
        .filter((clip) => clip.trackId === track.id)
        .sort((a, b) =>
          a.startFrame < b.startFrame
            ? -1
            : a.startFrame > b.startFrame
              ? 1
              : 0,
        );
      for (const clip of clips) {
        const clipEnd = clip.startFrame + clip.durationFrames;
        const overlapStart = clip.startFrame > start ? clip.startFrame : start;
        const overlapEnd = clipEnd < end ? clipEnd : end;
        if (overlapEnd <= overlapStart) continue;
        const offsetFrames = sourceFrameForTimelineFrame(
          clip,
          overlapStart,
          edl.sampleRate,
          sourceRateFor(edl, clip),
        );
        items.push(
          itemFromClip(
            edl,
            clip,
            overlapStart - start,
            offsetFrames,
            overlapEnd - overlapStart,
          ),
        );
      }
    }
    return { items };
  }
  if (selectedClipIds.length > 0) {
    const wanted = new Set(selectedClipIds);
    const clips = edl.clips.filter((clip) => wanted.has(clip.id));
    if (clips.length === 0) return { items: [] };
    let minStart: Frame | null = null;
    for (const clip of clips) {
      if (minStart === null || clip.startFrame < minStart) {
        minStart = clip.startFrame;
      }
    }
    const base = minStart ?? 0n;
    return {
      items: clips.map((clip) =>
        itemFromClip(
          edl,
          clip,
          clip.startFrame - base,
          clip.offsetFrames,
          clip.durationFrames,
        ),
      ),
    };
  }
  return { items: [] };
}

export function pasteClipboard(
  edl: Edl,
  clipboard: EdlClipboard,
  playheadFrame: Frame,
  targetTrackId: string | null,
): Edl {
  if (clipboard.items.length === 0) return edl;
  const target =
    (targetTrackId
      ? edl.tracks.find((track) => track.id === targetTrackId)
      : undefined) ??
    edl.tracks.find((track) => track.id === edl.selectedTrackId) ??
    edl.tracks[0];
  if (!target) return edl;
  const used = new Set(edl.clips.map((clip) => clip.id));
  const sorted = clipboard.items
    .map((item, index) => ({ item, index }))
    .sort((a, b) => {
      const da =
        Number(a.item.relativeStartFrame) - Number(b.item.relativeStartFrame);
      return da !== 0 ? da : a.index - b.index;
    });
  let clips = [...edl.clips];
  const newIds: string[] = [];
  for (const { item } of sorted) {
    let start = playheadFrame + item.relativeStartFrame;
    if (start < 0n) start = 0n;
    const id = uniqueId(`paste-${String(start)}`, used);
    const newClip: Clip = {
      id,
      name: item.name,
      sourceName: item.sourceName,
      color: item.color,
      ...(item.sourceId !== undefined ? { sourceId: item.sourceId } : {}),
      ...(item.sourceFormat ? { sourceFormat: { ...item.sourceFormat } } : {}),
      trackId: target.id,
      startFrame: start,
      durationFrames: item.durationFrames,
      offsetFrames: item.offsetFrames,
      stretch: item.stretch,
      pitchSemitones: item.pitchSemitones,
    };
    clips = overwriteWithClip(edl, clips, newClip, used);
    newIds.push(id);
  }
  return {
    ...edl,
    clips,
    selectedTrackId: target.id,
    selectedClipIds: filterSelected({ ...edl, clips }, newIds),
  };
}

function removeClipsByIds(edl: Edl, ids: readonly string[]): Edl {
  if (ids.length === 0) return edl;
  const remove = new Set(ids);
  const clips = edl.clips.filter((clip) => !remove.has(clip.id));
  if (clips.length === edl.clips.length) return edl;
  return {
    ...edl,
    clips,
    selectedClipIds: filterSelected({ ...edl, clips }, edl.selectedClipIds),
  };
}

function removeRangeEdl(
  edl: Edl,
  start: Frame,
  end: Frame,
  trackIds: readonly string[],
  ripple: boolean,
): Edl {
  if (end <= start) return edl;
  const affected = new Set(trackIds);
  const length = end - start;
  const used = new Set(edl.clips.map((clip) => clip.id));
  const result: Clip[] = [];
  for (const clip of edl.clips) {
    if (!affected.has(clip.trackId)) {
      result.push(clip);
      continue;
    }
    const clipStart = clip.startFrame;
    const clipEnd = clipStart + clip.durationFrames;
    if (clipEnd <= start) {
      result.push(clip);
      continue;
    }
    if (clipStart >= end) {
      result.push(ripple ? { ...clip, startFrame: clipStart - length } : clip);
      continue;
    }
    const overStart = clipStart > start ? clipStart : start;
    const overEnd = clipEnd < end ? clipEnd : end;
    const hasLeft = clipStart < overStart;
    const hasRight = overEnd < clipEnd;
    if (hasLeft) {
      result.push({ ...clip, durationFrames: overStart - clipStart });
    }
    if (hasRight) {
      const offsetFrames = sourceFrameForTimelineFrame(
        clip,
        overEnd,
        edl.sampleRate,
        sourceRateFor(edl, clip),
      );
      const id = hasLeft
        ? uniqueId(`${clip.id}~s${String(overEnd)}`, used)
        : clip.id;
      result.push({
        ...clip,
        id,
        startFrame: ripple ? start : overEnd,
        durationFrames: clipEnd - overEnd,
        offsetFrames,
      });
    }
  }
  if (
    result.length === edl.clips.length &&
    result.every((c, i) => c === edl.clips[i])
  ) {
    return edl;
  }
  return {
    ...edl,
    clips: result,
    selectedClipIds: filterSelected(
      { ...edl, clips: result },
      edl.selectedClipIds,
    ),
  };
}

export function cutSelection(
  edl: Edl,
  selection: TimeSelection | null,
  selectedClipIds: readonly string[],
): { clipboard: EdlClipboard; edl: Edl } {
  if (selection && selection.endFrame > selection.startFrame) {
    const clipboard = copySelection(edl, selection, []);
    const tracks = affectedTrackIds(edl, selection);
    const next = removeRangeEdl(
      edl,
      selection.startFrame,
      selection.endFrame,
      tracks,
      false,
    );
    return { clipboard, edl: next };
  }
  if (selectedClipIds.length > 0) {
    const clipboard = copySelection(edl, null, selectedClipIds);
    const next = removeClipsByIds(edl, selectedClipIds);
    return { clipboard, edl: next };
  }
  return { clipboard: { items: [] }, edl };
}

export function deleteSelection(
  edl: Edl,
  selection: TimeSelection | null,
  selectedClipIds: readonly string[],
): Edl {
  if (selection && selection.endFrame > selection.startFrame) {
    return removeRangeEdl(
      edl,
      selection.startFrame,
      selection.endFrame,
      affectedTrackIds(edl, selection),
      false,
    );
  }
  if (selectedClipIds.length > 0) {
    return removeClipsByIds(edl, selectedClipIds);
  }
  return edl;
}

export function rippleDeleteSelection(
  edl: Edl,
  selection: TimeSelection | null,
  selectedClipIds: readonly string[],
): Edl {
  if (selection && selection.endFrame > selection.startFrame) {
    return removeRangeEdl(
      edl,
      selection.startFrame,
      selection.endFrame,
      affectedTrackIds(edl, selection),
      true,
    );
  }
  if (selectedClipIds.length === 0) return edl;
  const wanted = new Set(selectedClipIds);
  let clips = [...edl.clips];
  const targets = edl.clips
    .filter((clip) => wanted.has(clip.id))
    .sort((a, b) =>
      a.startFrame > b.startFrame ? -1 : a.startFrame < b.startFrame ? 1 : 0,
    );
  for (const target of targets) {
    const end = target.startFrame + target.durationFrames;
    clips = clips
      .filter((clip) => clip.id !== target.id)
      .map((clip) =>
        clip.trackId === target.trackId && clip.startFrame >= end
          ? { ...clip, startFrame: clip.startFrame - target.durationFrames }
          : clip,
      );
  }
  return {
    ...edl,
    clips,
    selectedClipIds: filterSelected({ ...edl, clips }, edl.selectedClipIds),
  };
}

export function silenceSelection(
  edl: Edl,
  selection: TimeSelection | null,
  selectedClipIds: readonly string[],
): Edl {
  if (selection && selection.endFrame > selection.startFrame) {
    return removeRangeEdl(
      edl,
      selection.startFrame,
      selection.endFrame,
      affectedTrackIds(edl, selection),
      false,
    );
  }
  if (selectedClipIds.length > 0) {
    return removeClipsByIds(edl, selectedClipIds);
  }
  return edl;
}

function trimEdlToRange(
  edl: Edl,
  start: Frame,
  end: Frame,
  affected: readonly string[],
): Edl {
  if (end <= start) return edl;
  const affectedSet = new Set(affected);
  const result: Clip[] = [];
  for (const clip of edl.clips) {
    if (!affectedSet.has(clip.trackId)) {
      result.push(clip);
      continue;
    }
    const clipStart = clip.startFrame;
    const clipEnd = clipStart + clip.durationFrames;
    const keepStart = clipStart > start ? clipStart : start;
    const keepEnd = clipEnd < end ? clipEnd : end;
    if (keepEnd <= keepStart) continue;
    if (keepStart === clipStart && keepEnd === clipEnd) {
      result.push(clip);
      continue;
    }
    const offsetFrames =
      keepStart === clipStart
        ? clip.offsetFrames
        : sourceFrameForTimelineFrame(
            clip,
            keepStart,
            edl.sampleRate,
            sourceRateFor(edl, clip),
          );
    result.push({
      ...clip,
      startFrame: keepStart,
      durationFrames: keepEnd - keepStart,
      offsetFrames,
    });
  }
  return {
    ...edl,
    clips: result,
    selectedClipIds: filterSelected(
      { ...edl, clips: result },
      edl.selectedClipIds,
    ),
  };
}

export function trimToSelection(
  edl: Edl,
  selection: TimeSelection | null,
  selectedClipIds: readonly string[],
): Edl {
  if (selection && selection.endFrame > selection.startFrame) {
    return trimEdlToRange(
      edl,
      selection.startFrame,
      selection.endFrame,
      affectedTrackIds(edl, selection),
    );
  }
  if (selectedClipIds.length === 0) return edl;
  const wanted = new Set(selectedClipIds);
  const selectedClips = edl.clips.filter((clip) => wanted.has(clip.id));
  if (selectedClips.length === 0) return edl;
  let minStart: Frame | null = null;
  let maxEnd: Frame | null = null;
  const tracks = new Set<string>();
  for (const clip of selectedClips) {
    const end = clip.startFrame + clip.durationFrames;
    if (minStart === null || clip.startFrame < minStart)
      minStart = clip.startFrame;
    if (maxEnd === null || end > maxEnd) maxEnd = end;
    tracks.add(clip.trackId);
  }
  if (minStart === null || maxEnd === null) return edl;
  return trimEdlToRange(edl, minStart, maxEnd, [...tracks]);
}

/**
 * Open [insertAt, insertAt + length) on affected tracks: clips crossing the
 * insert point are split; everything after it shifts right.
 */
function insertSpaceAt(
  edl: Edl,
  insertAt: Frame,
  length: Frame,
  affected: readonly string[],
  used: Set<string>,
): Clip[] {
  const affectedSet = new Set(affected);
  const result: Clip[] = [];
  for (const clip of edl.clips) {
    if (!affectedSet.has(clip.trackId)) {
      result.push(clip);
      continue;
    }
    const clipStart = clip.startFrame;
    const clipEnd = clipStart + clip.durationFrames;
    if (clipEnd <= insertAt) {
      result.push(clip);
      continue;
    }
    if (clipStart >= insertAt) {
      result.push({ ...clip, startFrame: clipStart + length });
      continue;
    }
    // clipStart < insertAt < clipEnd: split at insertAt.
    result.push({ ...clip, durationFrames: insertAt - clipStart });
    const offsetFrames = sourceFrameForTimelineFrame(
      clip,
      insertAt,
      edl.sampleRate,
      sourceRateFor(edl, clip),
    );
    const rightId = uniqueId(`${clip.id}~i${String(insertAt)}`, used);
    result.push({
      ...clip,
      id: rightId,
      startFrame: insertAt + length,
      durationFrames: clipEnd - insertAt,
      offsetFrames,
    });
  }
  return result;
}

export function duplicateSelection(
  edl: Edl,
  selection: TimeSelection | null,
  selectedClipIds: readonly string[],
): Edl {
  const used = new Set(edl.clips.map((clip) => clip.id));
  if (selection && selection.endFrame > selection.startFrame) {
    const start = selection.startFrame;
    const end = selection.endFrame;
    const length = end - start;
    const tracks = affectedTrackIds(edl, selection);
    const clipboard = copySelection(edl, selection, []);
    if (clipboard.items.length === 0) return edl;
    const opened = insertSpaceAt(edl, end, length, tracks, used);
    let nextEdl: Edl = { ...edl, clips: opened };
    const newIds: string[] = [];
    let clips = [...opened];
    const sorted = clipboard.items
      .map((item, index) => ({ item, index }))
      .sort((a, b) => {
        const da =
          Number(a.item.relativeStartFrame) - Number(b.item.relativeStartFrame);
        return da !== 0 ? da : a.index - b.index;
      });
    for (const { item } of sorted) {
      const targetId = tracks.includes(item.originTrackId)
        ? item.originTrackId
        : edl.selectedTrackId && tracks.includes(edl.selectedTrackId)
          ? edl.selectedTrackId
          : tracks[0];
      if (!targetId) continue;
      const id = uniqueId(`dup-${String(end + item.relativeStartFrame)}`, used);
      const newClip: Clip = {
        id,
        name: item.name,
        sourceName: item.sourceName,
        color: item.color,
        ...(item.sourceId !== undefined ? { sourceId: item.sourceId } : {}),
        ...(item.sourceFormat
          ? { sourceFormat: { ...item.sourceFormat } }
          : {}),
        trackId: targetId,
        startFrame: end + item.relativeStartFrame,
        durationFrames: item.durationFrames,
        offsetFrames: item.offsetFrames,
        stretch: item.stretch,
        pitchSemitones: item.pitchSemitones,
      };
      clips = overwriteWithClip(nextEdl, clips, newClip, used);
      nextEdl = { ...nextEdl, clips };
      newIds.push(id);
    }
    return {
      ...nextEdl,
      clips,
      selectedClipIds: filterSelected({ ...nextEdl, clips }, newIds),
    };
  }
  if (selectedClipIds.length === 0) return edl;
  const wanted = new Set(selectedClipIds);
  const selected = edl.clips.filter((clip) => wanted.has(clip.id));
  if (selected.length === 0) return edl;
  let minStart: Frame | null = null;
  let maxEnd: Frame | null = null;
  const tracks: string[] = [];
  for (const clip of selected) {
    const end = clip.startFrame + clip.durationFrames;
    if (minStart === null || clip.startFrame < minStart)
      minStart = clip.startFrame;
    if (maxEnd === null || end > maxEnd) maxEnd = end;
    if (!tracks.includes(clip.trackId)) tracks.push(clip.trackId);
  }
  if (minStart === null || maxEnd === null) return edl;
  const length = maxEnd - minStart;
  const opened = insertSpaceAt(edl, maxEnd, length, tracks, used);
  const nextEdl: Edl = { ...edl, clips: opened };
  let clips = [...opened];
  const newIds: string[] = [];
  for (const clip of selected) {
    const newStart = clip.startFrame + length;
    const id = uniqueId(`dup-${clip.id}-${String(newStart)}`, used);
    const clone: Clip = {
      ...clip,
      id,
      startFrame: newStart,
      ...(clip.sourceFormat ? { sourceFormat: { ...clip.sourceFormat } } : {}),
    };
    clips = overwriteWithClip(nextEdl, clips, clone, used);
    newIds.push(id);
  }
  return {
    ...nextEdl,
    clips,
    selectedClipIds: filterSelected({ ...nextEdl, clips }, newIds),
  };
}
