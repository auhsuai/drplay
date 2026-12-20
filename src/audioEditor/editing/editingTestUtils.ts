import type { AudioFormatInfo, Clip, Edl, Track } from "../edl";
import { TRACK_COLOR_PALETTE } from "../trackColors";

export function must<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) {
    throw new Error("expected value to be defined");
  }
  return value;
}

export const SR = 48000;

export function format(
  durationSeconds: number,
  sampleRate = SR,
  channels = 2,
  name = "wav",
): AudioFormatInfo {
  return {
    format: name,
    channels,
    sampleRate,
    bitDepth: 16,
    durationFrames: BigInt(Math.round(durationSeconds * sampleRate)),
    sizeBytes: 1000,
    md5: "md5",
  };
}

export function track(
  id: string,
  fmt: AudioFormatInfo = format(10),
  extra: Partial<Track> = {},
): Track {
  return {
    id,
    name: id,
    volumeDb: 0,
    muted: false,
    solo: false,
    format: fmt,
    ...extra,
    color: extra.color ?? TRACK_COLOR_PALETTE[0],
  };
}

export function clip(
  id: string,
  trackId: string,
  startSeconds: number,
  durationSeconds: number,
  extra: Partial<Clip> = {},
): Clip {
  return {
    id,
    name: id,
    sourceName: `${id}.wav`,
    sourceId: `src-${id}`,
    trackId,
    startFrame: BigInt(Math.round(startSeconds * SR)),
    durationFrames: BigInt(Math.round(durationSeconds * SR)),
    offsetFrames: 0n,
    stretch: 1,
    pitchSemitones: 0,
    ...extra,
    color: extra.color ?? TRACK_COLOR_PALETTE[0],
  };
}

export function edl(clips: Clip[], tracks?: Track[]): Edl {
  return {
    sampleRate: SR,
    tracks: tracks ?? [track("t1"), track("t2")],
    clips,
    selectedTrackId: "t1",
    selectedClipIds: [],
  };
}
