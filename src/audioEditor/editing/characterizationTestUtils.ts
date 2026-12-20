import type { AudioFormatInfo, Clip, Edl, Track } from "../edl";
import { TRACK_COLOR_PALETTE } from "../trackColors";
import { type ClipboardItem } from "./index";

export const SR = 48000;

export const S = (seconds: number): bigint => BigInt(Math.round(seconds * SR));

export function format(overrides: Partial<AudioFormatInfo> = {}): AudioFormatInfo {
  return {
    format: "wav",
    channels: 2,
    sampleRate: SR,
    bitDepth: 16,
    durationFrames: S(10),
    sizeBytes: 1000,
    md5: "md5",
    ...overrides,
  };
}

export function track(
  id: string,
  fmt: AudioFormatInfo | null = format(),
  extra: Partial<Track> = {},
): Track {
  const base: Track = {
    id,
    name: id,
    volumeDb: 0,
    muted: false,
    solo: false,
    color: TRACK_COLOR_PALETTE[0],
    ...extra,
  };
  return fmt ? { ...base, format: fmt } : base;
}

export function makeClip(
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
    startFrame: S(startSeconds),
    durationFrames: S(durationSeconds),
    offsetFrames: 0n,
    stretch: 1,
    pitchSemitones: 0,
    ...extra,
    color: extra.color ?? TRACK_COLOR_PALETTE[0],
  };
}

export function clipNoSource(
  id: string,
  trackId: string,
  startSeconds: number,
  durationSeconds: number,
  extra: Partial<Clip> = {},
): Clip {
  const clip = makeClip(id, trackId, startSeconds, durationSeconds, extra);
  delete clip.sourceId;
  return clip;
}

export function edl(
  clips: Clip[],
  tracks: Track[] = [track("t1"), track("t2")],
  patch: Partial<Edl> = {},
): Edl {
  return {
    sampleRate: SR,
    tracks,
    clips,
    selectedTrackId: tracks[0]?.id ?? null,
    selectedClipIds: [],
    ...patch,
  };
}

export function item(overrides: Partial<ClipboardItem> = {}): ClipboardItem {
  return {
    sourceName: "src.wav",
    sourceId: "src",
    sourceFormat: format(),
    name: "item",
    color: TRACK_COLOR_PALETTE[2],
    relativeStartFrame: 0n,
    durationFrames: S(1),
    offsetFrames: 0n,
    stretch: 1,
    pitchSemitones: 0,
    originTrackId: "t1",
    ...overrides,
  };
}
