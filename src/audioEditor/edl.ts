import type { Frame } from "./timeline";
import { resolveClipColor, resolveTrackColor } from "./trackColors";

// Edit Decision List model: immutable state transformed by reversible
// commands. Audio engine work (phase 2+) reads this same model.

export interface AudioFormatInfo {
  format: string;
  channels: number;
  sampleRate: number;
  bitDepth: number | null;
  durationFrames: Frame;
  sizeBytes: number;
  md5: string;
}

export interface Track {
  id: string;
  name: string;
  volumeDb: number;
  muted: boolean;
  solo: boolean;
  /** Categorical track color (#rrggbb), persisted with the project. */
  color: string;
  /** Real source format, kept per track in the EDL once a file is loaded. */
  format?: AudioFormatInfo;
}

/** Track shape accepted by createEdl; color is optional and normalized there. */
export type TrackInput = Omit<Track, "color"> & { color?: string };

export interface Clip {
  id: string;
  name: string;
  sourceName: string;
  trackId: string;
  /** Source-track color (#rrggbb), kept when the clip moves to another track. */
  color: string;
  startFrame: Frame;
  durationFrames: Frame;
  offsetFrames: Frame;
  /** Backend source id for real episodes (absent on phase-1 sample data). */
  sourceId?: string;
  /** Timeline/source stretch ratio: timeline duration = source span * stretch. */
  stretch?: number;
  /** Pitch shift in semitones; duration is unaffected. */
  pitchSemitones?: number;
  /** Voice-optimised formant compensation for this clip (Optimize for voice). */
  formantCompensation?: boolean;
  /**
   * Source file format carried by the clip. Tracks carry the format of the
   * file loaded on them; a clip moved/pasted to another track keeps its own
   * source format so playback/export can convert to the target track format.
   */
  sourceFormat?: AudioFormatInfo;
}

/** Clip shape accepted by createEdl; color is normalized against its track. */
export type ClipInput = Omit<Clip, "color"> & { color?: string };

export interface Edl {
  sampleRate: number;
  tracks: Track[];
  clips: Clip[];
  selectedTrackId: string | null;
  selectedClipIds: string[];
}

export interface TrackMuteSolo {
  muted: boolean;
  solo: boolean;
}

/**
 * A track is muted or soloed, never both. Legacy data with both set keeps
 * mute (mute silently wins at playback/export).
 */
export function normalizeTrackMuteSolo<T extends TrackMuteSolo>(track: T): T {
  if (!track.muted || !track.solo) return track;
  return { ...track, solo: false };
}

export interface EdlCommand {
  id: string;
  label: string;
  apply(edl: Edl): Edl;
  revert(edl: Edl): Edl;
}

export const UNDO_STACK_CAPACITY = 200;

export function createEdl(input: {
  sampleRate: number;
  tracks: TrackInput[];
  clips?: ClipInput[];
}): Edl {
  const tracks: Track[] = input.tracks.map((track, index) => ({
    ...track,
    color: resolveTrackColor(track.color, index),
  }));
  const trackColors = new Map(tracks.map((track) => [track.id, track.color]));
  const clips: Clip[] = (input.clips ?? []).map((clip, index) => ({
    ...clip,
    color: resolveClipColor(clip.color, trackColors.get(clip.trackId), index),
  }));
  return {
    sampleRate: input.sampleRate,
    tracks,
    clips,
    selectedTrackId: null,
    selectedClipIds: [],
  };
}

function updateTrack(
  edl: Edl,
  trackId: string,
  patch: (track: Track) => Track,
): Edl {
  return {
    ...edl,
    tracks: edl.tracks.map((track) =>
      track.id === trackId ? patch(track) : track,
    ),
  };
}

export function setTrackVolumeCommand(
  trackId: string,
  volumeDb: number,
): EdlCommand {
  let previous: number | null = null;
  return {
    id: `track-volume:${trackId}`,
    label: `Set ${trackId} volume`,
    apply(edl) {
      previous = edl.tracks.find((t) => t.id === trackId)?.volumeDb ?? null;
      return updateTrack(edl, trackId, (track) => ({ ...track, volumeDb }));
    },
    revert(edl) {
      if (previous === null) return edl;
      const restore = previous;
      return updateTrack(edl, trackId, (track) => ({
        ...track,
        volumeDb: restore,
      }));
    },
  };
}

export function setTrackMutedCommand(
  trackId: string,
  muted: boolean,
): EdlCommand {
  let previous: TrackMuteSolo | null = null;
  return {
    id: `track-muted:${trackId}`,
    label: `${muted ? "Mute" : "Unmute"} ${trackId}`,
    apply(edl) {
      const track = edl.tracks.find((t) => t.id === trackId);
      previous = track ? { muted: track.muted, solo: track.solo } : null;
      return updateTrack(edl, trackId, (track) =>
        normalizeTrackMuteSolo({
          ...track,
          muted,
          solo: muted ? false : track.solo,
        }),
      );
    },
    revert(edl) {
      if (previous === null) return edl;
      const restore = previous;
      return updateTrack(edl, trackId, (track) => ({
        ...track,
        muted: restore.muted,
        solo: restore.solo,
      }));
    },
  };
}

export function setTrackSoloCommand(
  trackId: string,
  solo: boolean,
): EdlCommand {
  let previous: TrackMuteSolo | null = null;
  return {
    id: `track-solo:${trackId}`,
    label: `${solo ? "Solo" : "Unsolo"} ${trackId}`,
    apply(edl) {
      const track = edl.tracks.find((t) => t.id === trackId);
      previous = track ? { muted: track.muted, solo: track.solo } : null;
      return updateTrack(edl, trackId, (track) =>
        normalizeTrackMuteSolo({
          ...track,
          solo,
          muted: solo ? false : track.muted,
        }),
      );
    },
    revert(edl) {
      if (previous === null) return edl;
      const restore = previous;
      return updateTrack(edl, trackId, (track) => ({
        ...track,
        muted: restore.muted,
        solo: restore.solo,
      }));
    },
  };
}

export function selectTrackCommand(trackId: string | null): EdlCommand {
  let previous: string | null = null;
  return {
    id: "select-track",
    label: "Select track",
    apply(edl) {
      previous = edl.selectedTrackId;
      return { ...edl, selectedTrackId: trackId };
    },
    revert(edl) {
      return { ...edl, selectedTrackId: previous };
    },
  };
}

interface StackEntry {
  command: EdlCommand;
}

export class UndoStack {
  private readonly undoEntries: StackEntry[] = [];
  private readonly redoEntries: StackEntry[] = [];
  private readonly capacity: number;

  constructor(capacity: number = UNDO_STACK_CAPACITY) {
    if (capacity < 1) throw new Error("UndoStack capacity must be >= 1");
    this.capacity = capacity;
  }

  get canUndo(): boolean {
    return this.undoEntries.length > 0;
  }

  get canRedo(): boolean {
    return this.redoEntries.length > 0;
  }

  clear(): void {
    this.undoEntries.length = 0;
    this.redoEntries.length = 0;
  }

  execute(edl: Edl, command: EdlCommand): Edl {
    const next = command.apply(edl);
    this.undoEntries.push({ command });
    if (this.undoEntries.length > this.capacity) {
      this.undoEntries.splice(0, this.undoEntries.length - this.capacity);
    }
    this.redoEntries.length = 0;
    return next;
  }

  undo(edl: Edl): Edl {
    const entry = this.undoEntries.pop();
    if (!entry) return edl;
    this.redoEntries.push(entry);
    return entry.command.revert(edl);
  }

  redo(edl: Edl): Edl {
    const entry = this.redoEntries.pop();
    if (!entry) return edl;
    this.undoEntries.push(entry);
    return entry.command.apply(edl);
  }
}
