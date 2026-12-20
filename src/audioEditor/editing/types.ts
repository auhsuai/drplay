import type { AudioFormatInfo, Clip, Edl } from "../edl";
import type { Frame } from "../timeline";

export type EditTransform = (edl: Edl) => Edl;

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

export interface ClipPitchSpeedSettings {
  semitones: number;
  cents: number;
  /** Playback speed percentage (100 = original). */
  speedPercent: number;
  formantCompensation: boolean;
}

export interface TrackSetup {
  format: string;
  channels: number;
  sampleRate: number;
  bitDepth: number | null;
}
