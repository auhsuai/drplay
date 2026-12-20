import type { Edl } from "../edl";
import { filterSelected } from "./clipModel";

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
