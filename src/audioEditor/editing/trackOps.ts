import type { AudioFormatInfo, Clip, Edl, Track } from "../edl";
import type { Frame } from "../timeline";
import { pickTrackColor } from "../trackColors";
import { filterSelected, findTrack, uniqueId } from "./clipModel";
import type { TrackSetup } from "./types";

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
