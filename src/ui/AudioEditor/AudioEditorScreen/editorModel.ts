import type { Edl } from "../../../audioEditor/edl";
import {
  clipPitch,
  clipSpeedPercent,
  type ClipPitchSpeedSettings,
  type TrackSetup,
} from "../../../audioEditor/editing";
import { projectDurationFrames } from "../../../audioEditor/project";
import {
  normalizeDashboardSettings,
  type DashboardSettings,
} from "../../../audioEditor/settings";
import {
  frameToPixelInView,
  secondsToFrames,
  zoomFramesPerPixelByFactor,
  type Frame,
  type FrameTimelineView,
} from "../../../audioEditor/timeline";
import type { WaveformSelection } from "../WaveformLanes";

export const INITIAL_PIXELS_PER_SECOND = 80;
const ZOOM_IN_FACTOR = 1.25;
const ZOOM_OUT_FACTOR = 0.8;
const SAMPLE_PROJECT_CAP_SECONDS = 20;
const UNKNOWN_ERROR_MESSAGE = "unknown";

// Editable content fingerprint: volumeDb is monitoring-only, and selection /
// playhead / view live outside this projection.
export function editableContentSignature(edl: Edl): string {
  return JSON.stringify(
    {
      sampleRate: edl.sampleRate,
      tracks: edl.tracks.map((track) => ({ ...track, volumeDb: 0 })),
      clips: edl.clips,
    },
    (_key, value: unknown) =>
      typeof value === "bigint" ? value.toString() : value,
  );
}

export function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return (
    target.tagName === "INPUT" ||
    target.tagName === "TEXTAREA" ||
    target.tagName === "SELECT" ||
    target.isContentEditable
  );
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : UNKNOWN_ERROR_MESSAGE;
}

export function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function resolvePlaybackRange(
  edl: Edl,
  selection: WaveformSelection | null,
  playhead: Frame,
): { start: number; end: number } | null {
  const projectEnd = Number(projectDurationFrames(edl));
  // Space plays the selection when one exists, otherwise from playhead.
  const start = selection ? Number(selection.startFrame) : Number(playhead);
  const end = selection ? Number(selection.endFrame) : projectEnd;
  if (end <= start) return null;
  return { start, end };
}

export function clampSeekFrame(
  frame: Frame,
  edl: Edl,
  projectReady: boolean,
): Frame {
  const maxFrame = projectReady
    ? projectDurationFrames(edl)
    : secondsToFrames(SAMPLE_PROJECT_CAP_SECONDS, edl.sampleRate);
  return frame > maxFrame ? maxFrame : frame;
}

export function trackSetupFromSettings(
  settings: DashboardSettings,
): TrackSetup {
  const normalized = normalizeDashboardSettings(settings);
  const channels =
    normalized.channels === "mono"
      ? 1
      : normalized.channels === "stereo"
        ? 2
        : normalized.customChannelCount;
  const bitDepth =
    normalized.format === "mp3" || normalized.format === "m4a"
      ? null
      : normalized.bitDepth;
  return {
    format: normalized.format,
    channels,
    sampleRate: normalized.sampleRate,
    bitDepth,
  };
}

export interface PitchSpeedTarget {
  clipIds: string[];
  clipLabel: string;
  initial: ClipPitchSpeedSettings;
}

export function resolvePitchSpeedTarget(edl: Edl): PitchSpeedTarget | null {
  const ids = edl.selectedClipIds.filter((id) =>
    edl.clips.some((clip) => clip.id === id),
  );
  const clip = edl.clips.find((item) => item.id === ids[0]);
  if (ids.length === 0 || !clip) return null;
  const pitch = clipPitch(clip);
  const semitones = Math.trunc(pitch);
  const cents = Math.round((pitch - semitones) * 100);
  return {
    clipIds: ids,
    clipLabel: ids.length > 1 ? `${String(ids.length)} clips` : clip.name,
    initial: {
      semitones,
      cents,
      speedPercent: clipSpeedPercent(clip),
      formantCompensation: clip.formantCompensation === true,
    },
  };
}

export function resolveRenameClipTarget(
  edl: Edl,
): { clipId: string; value: string } | null {
  const selectedId = edl.selectedClipIds[0];
  const clip = selectedId
    ? edl.clips.find((item) => item.id === selectedId)
    : undefined;
  return clip ? { clipId: clip.id, value: clip.name } : null;
}

export function hasTimeRangeSelection(
  selection: WaveformSelection | null,
): boolean {
  return selection !== null && selection.endFrame > selection.startFrame;
}

export function hasSelectionForEdit(
  selection: WaveformSelection | null,
  clipIds: readonly string[],
): boolean {
  return hasTimeRangeSelection(selection) || clipIds.length > 0;
}

export function zoomViewForShortcut(
  shortcut: "zoom-in" | "zoom-out",
  prev: FrameTimelineView,
  sampleRate: number,
  playhead: Frame,
  viewportWidth: number,
): FrameTimelineView {
  const factor = shortcut === "zoom-in" ? ZOOM_IN_FACTOR : ZOOM_OUT_FACTOR;
  const playheadPx = frameToPixelInView(playhead, prev);
  const anchorPx = Math.max(0, Math.min(viewportWidth, playheadPx));
  return zoomFramesPerPixelByFactor(prev, sampleRate, factor, anchorPx);
}
