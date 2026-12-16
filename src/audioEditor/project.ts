import type { Clip, Edl, Track, AudioFormatInfo } from "./edl";
import type { Frame } from "./timeline";
import type { OpenSourceInfo } from "./native";
import type { EpisodeFile } from "./episodeScan";

export interface EngineTrackConfig {
  id: string;
  volumeDb: number;
  muted: boolean;
  solo: boolean;
}

export interface EngineClipConfig {
  id: string;
  trackId: string;
  sourceId: string;
  startFrame: number;
  durationFrames: number;
  offsetFrames: number;
  stretch: number;
  sourceSampleRate: number;
}

export interface EngineConfig {
  sampleRate: number;
  tracks: EngineTrackConfig[];
  clips: EngineClipConfig[];
}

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
}

/** Real episode EDL: source on the TOP track, dub on the BOTTOM track. */
export function buildEpisodeEdl(input: BuildEpisodeEdlInput): Edl {
  const { sourceFile, dubFile, sourceInfo, dubInfo, projectSampleRate } = input;
  const sourceTrackId = `source-${sourceFile.id}`;
  const dubTrackId = `dub-${dubFile.id}`;
  const tracks: Track[] = [
    {
      id: sourceTrackId,
      name: baseName(sourceFile.name),
      volumeDb: 0,
      muted: false,
      solo: false,
      format: toFormatInfo(sourceInfo),
    },
    {
      id: dubTrackId,
      name: baseName(dubFile.name),
      volumeDb: 0,
      muted: false,
      solo: false,
      format: toFormatInfo(dubInfo),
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
      startFrame: 0n,
      durationFrames: sourceDuration,
      offsetFrames: 0n,
      sourceId: sourceFile.id,
      stretch: 1,
    },
    {
      id: `${dubTrackId}-clip`,
      name: baseName(dubFile.name),
      sourceName: dubFile.name,
      trackId: dubTrackId,
      startFrame: 0n,
      durationFrames: dubDuration,
      offsetFrames: 0n,
      sourceId: dubFile.id,
      stretch: 1,
    },
  ];
  return {
    sampleRate: projectSampleRate,
    tracks,
    clips,
    selectedTrackId: sourceTrackId,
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
    const sourceSampleRate =
      track?.format?.sampleRate && track.format.sampleRate > 0
        ? track.format.sampleRate
        : edl.sampleRate;
    clips.push({
      id: clip.id,
      trackId: clip.trackId,
      sourceId: clip.sourceId,
      startFrame: Number(clip.startFrame),
      durationFrames: Number(clip.durationFrames),
      offsetFrames: Number(clip.offsetFrames),
      stretch: clip.stretch && clip.stretch > 0 ? clip.stretch : 1,
      sourceSampleRate,
    });
  }
  return {
    sampleRate: edl.sampleRate,
    tracks: edl.tracks.map((track) => ({
      id: track.id,
      volumeDb: track.volumeDb,
      muted: track.muted,
      solo: track.solo,
    })),
    clips,
  };
}
