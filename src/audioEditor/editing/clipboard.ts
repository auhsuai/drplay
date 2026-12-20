import type { AudioFormatInfo, Clip, Edl } from "../edl";
import type { Frame } from "../timeline";
import { sourceFrameForTimelineFrame } from "../waveform";
import {
  clipPitch,
  clipStretch,
  filterSelected,
  findTrack,
  overwriteWithClip,
  sourceRateFor,
  uniqueId,
} from "./clipModel";
import type { ClipboardItem, EdlClipboard, TimeSelection } from "./types";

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
