import {
  normalizeTrackMuteSolo,
  type Clip,
  type Edl,
  type Track,
  type AudioFormatInfo,
} from "./edl";
import type { Frame } from "./timeline";
import type { OpenSourceInfo } from "./native";
import type { EpisodeFile } from "./episodeScan";
import type { MismatchHandling } from "./settings";
import { TRACK_COLOR_PALETTE } from "./trackColors";

export interface EngineTrackConfig {
  id: string;
  volumeDb: number;
  muted: boolean;
  solo: boolean;
  channels: number;
}

export type StretchPreset = "default" | "speech";

export interface EngineClipConfig {
  id: string;
  trackId: string;
  sourceId: string;
  startFrame: number;
  durationFrames: number;
  offsetFrames: number;
  stretch: number;
  pitchSemitones: number;
  sourceSampleRate: number;
  /** Per-clip Optimize for voice; falls back to the global config flag. */
  formantCompensation?: boolean;
}

export interface EngineConfig {
  sampleRate: number;
  tracks: EngineTrackConfig[];
  clips: EngineClipConfig[];
  formantCompensation: boolean;
  stretchPreset: StretchPreset;
}

/** Podcast voice preset; detailed dialog/toggles arrive in phase 6. */
export const DEFAULT_FORMANT_COMPENSATION = false;
export const DEFAULT_STRETCH_PRESET: StretchPreset = "speech";

function baseName(fileName: string): string {
  const dot = fileName.lastIndexOf(".");
  return dot > 0 ? fileName.slice(0, dot) : fileName;
}

function sourceFramesToProjectFrames(
  sourceFrames: number,
  sourceRate: number,
  projectRate: number,
): Frame {
  if (sourceRate <= 0 || projectRate <= 0) return 0n;
  return BigInt(Math.round((sourceFrames * projectRate) / sourceRate));
}

function toFormatInfo(info: OpenSourceInfo): AudioFormatInfo {
  return {
    format: info.format,
    channels: info.channels,
    sampleRate: info.sampleRate,
    bitDepth: info.bitDepth,
    durationFrames: BigInt(info.durationFrames),
    sizeBytes: info.sizeBytes,
    md5: info.md5,
  };
}

export interface BuildEpisodeEdlInput {
  episode: number;
  sourceFile: EpisodeFile;
  dubFile: EpisodeFile;
  sourceInfo: OpenSourceInfo;
  dubInfo: OpenSourceInfo;
  projectSampleRate: number;
  mismatchHandling?: MismatchHandling;
}

/** Convert a track's one-time load format to the target file's format. */
function convertTrackFormat(
  own: AudioFormatInfo,
  target: AudioFormatInfo,
): AudioFormatInfo {
  const durationFrames =
    own.sampleRate > 0 && target.sampleRate > 0
      ? BigInt(
          Math.round(
            (Number(own.durationFrames) * target.sampleRate) / own.sampleRate,
          ),
        )
      : own.durationFrames;
  return {
    ...own,
    format: target.format,
    channels: target.channels,
    sampleRate: target.sampleRate,
    bitDepth: target.bitDepth,
    durationFrames,
  };
}

/** Real episode EDL: source on the TOP track, dub on the BOTTOM track. */
export function buildEpisodeEdl(input: BuildEpisodeEdlInput): Edl {
  const {
    sourceFile,
    dubFile,
    sourceInfo,
    dubInfo,
    projectSampleRate,
    mismatchHandling = "off",
  } = input;
  const sourceTrackId = `source-${sourceFile.id}`;
  const dubTrackId = `dub-${dubFile.id}`;
  const sourceFormat = toFormatInfo(sourceInfo);
  const dubFormat = toFormatInfo(dubInfo);
  // Mismatch mode 1 (source matches dub): source track takes the dub format.
  // Mismatch mode 2 (dub matches source): dub track takes the source format.
  // Clips keep the real source format; conversion happens in playback/export.
  const sourceTrackFormat =
    mismatchHandling === "matchSource"
      ? convertTrackFormat(sourceFormat, dubFormat)
      : sourceFormat;
  const dubTrackFormat =
    mismatchHandling === "matchDub"
      ? convertTrackFormat(dubFormat, sourceFormat)
      : dubFormat;
  const tracks: Track[] = [
    {
      id: sourceTrackId,
      name: baseName(sourceFile.name),
      volumeDb: 0,
      muted: false,
      solo: false,
      color: TRACK_COLOR_PALETTE[0],
      format: sourceTrackFormat,
    },
    {
      id: dubTrackId,
      name: baseName(dubFile.name),
      volumeDb: 0,
      muted: false,
      solo: false,
      color: TRACK_COLOR_PALETTE[1],
      format: dubTrackFormat,
    },
  ];
  const sourceDuration = sourceFramesToProjectFrames(
    sourceInfo.durationFrames,
    sourceInfo.sampleRate,
    projectSampleRate,
  );
  const dubDuration = sourceFramesToProjectFrames(
    dubInfo.durationFrames,
    dubInfo.sampleRate,
    projectSampleRate,
  );
  const clips: Clip[] = [
    {
      id: `${sourceTrackId}-clip`,
      name: baseName(sourceFile.name),
      sourceName: sourceFile.name,
      trackId: sourceTrackId,
      color: TRACK_COLOR_PALETTE[0],
      startFrame: 0n,
      durationFrames: sourceDuration,
      offsetFrames: 0n,
      sourceId: sourceFile.id,
      stretch: 1,
      pitchSemitones: 0,
      sourceFormat: sourceFormat,
    },
    {
      id: `${dubTrackId}-clip`,
      name: baseName(dubFile.name),
      sourceName: dubFile.name,
      trackId: dubTrackId,
      color: TRACK_COLOR_PALETTE[1],
      startFrame: 0n,
      durationFrames: dubDuration,
      offsetFrames: 0n,
      sourceId: dubFile.id,
      stretch: 1,
      pitchSemitones: 0,
      sourceFormat: dubFormat,
    },
  ];
  return {
    sampleRate: projectSampleRate,
    tracks,
    clips,
    selectedTrackId: sourceTrackId,
    selectedClipIds: [],
  };
}

export function projectDurationFrames(edl: Edl): Frame {
  let max = 0n;
  for (const clip of edl.clips) {
    const end = clip.startFrame + clip.durationFrames;
    if (end > max) max = end;
  }
  return max;
}

export function buildEngineConfig(edl: Edl): EngineConfig {
  const clips: EngineClipConfig[] = [];
  for (const clip of edl.clips) {
    if (!clip.sourceId) continue;
    const track = edl.tracks.find((t) => t.id === clip.trackId);
    const sourceFormat = clip.sourceFormat ?? track?.format;
    const sourceSampleRate =
      sourceFormat?.sampleRate && sourceFormat.sampleRate > 0
        ? sourceFormat.sampleRate
        : edl.sampleRate;
    clips.push({
      id: clip.id,
      trackId: clip.trackId,
      sourceId: clip.sourceId,
      startFrame: Number(clip.startFrame),
      durationFrames: Number(clip.durationFrames),
      offsetFrames: Number(clip.offsetFrames),
      stretch: clip.stretch && clip.stretch > 0 ? clip.stretch : 1,
      pitchSemitones:
        clip.pitchSemitones && Number.isFinite(clip.pitchSemitones)
          ? clip.pitchSemitones
          : 0,
      sourceSampleRate,
      ...(typeof clip.formantCompensation === "boolean"
        ? { formantCompensation: clip.formantCompensation }
        : {}),
    });
  }
  return {
    sampleRate: edl.sampleRate,
    tracks: edl.tracks.map((track) => {
      const muteSolo = normalizeTrackMuteSolo(track);
      return {
        id: track.id,
        volumeDb: track.volumeDb,
        muted: muteSolo.muted,
        solo: muteSolo.solo,
        channels:
          track.format?.channels && track.format.channels > 0
            ? track.format.channels
            : 0,
      };
    }),
    clips,
    formantCompensation: DEFAULT_FORMANT_COMPENSATION,
    stretchPreset: DEFAULT_STRETCH_PRESET,
  };
}
