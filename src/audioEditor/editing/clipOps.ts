import type { Clip, Edl, Track } from "../edl";
import type { Frame } from "../timeline";
import { pickTrackColor } from "../trackColors";
import {
  sourceFrameForTimelineFrame,
  timelineFramesForSourceSpan,
} from "../waveform";
import {
  clampFrame,
  clipPitch,
  clipSourceEndFrame,
  clipSourceTotalFrames,
  clipStretch,
  filterSelected,
  findTrack,
  overwriteWithClip,
  replaceClip,
  sourceRateFor,
  uniqueId,
} from "./clipModel";
import { PITCH_EPSILON, STRETCH_EPSILON } from "./constants";
import type { JoinCheck } from "./types";

export const MIN_CLIP_DURATION_FRAMES = 1n;
const NEW_TRACK_VOLUME_DB = 0;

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
  }
  let totalDuration = 0n;
  for (const clip of clips) totalDuration += clip.durationFrames;
  const ownerTrack = findTrack(edl, first.trackId);
  return {
    ok: true,
    clip: {
      ...first,
      color: ownerTrack?.color ?? first.color,
      durationFrames: totalDuration,
    },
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
