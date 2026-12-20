import type { Edl } from "../edl";
import type { Frame, FrameTimelineView } from "../timeline";

// Local project persistence: the Rust side writes the primary document with
// temp-file + fsync + rename and keeps one rotating backup. Drive source files
// are never modified by saving/restoring a project.

export const PROJECT_SCHEMA_VERSION = 1;
export const PROJECT_SAVE_COMMAND = "audio_editor_save_project";
export const PROJECT_LOAD_COMMAND = "audio_editor_load_project";

export class ProjectStoreError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "ProjectStoreError";
    this.code = code;
  }
}

export interface SerializedFormatInfo {
  format: string;
  channels: number;
  sampleRate: number;
  bitDepth: number | null;
  durationFrames: string;
  sizeBytes: number;
  md5: string;
}

export interface SerializedTrack {
  id: string;
  name: string;
  volumeDb: number;
  muted: boolean;
  solo: boolean;
  color?: string;
  format?: SerializedFormatInfo;
}

export interface SerializedClip {
  id: string;
  name: string;
  sourceName: string;
  trackId: string;
  /** Source-track color (#rrggbb); optional for legacy schema-1 documents. */
  color?: string;
  startFrame: string;
  durationFrames: string;
  offsetFrames: string;
  sourceId?: string;
  stretch?: number;
  pitchSemitones?: number;
  formantCompensation?: boolean;
  sourceFormat?: SerializedFormatInfo;
}

export interface SerializedEdl {
  sampleRate: number;
  tracks: SerializedTrack[];
  clips: SerializedClip[];
  selectedTrackId: string | null;
  selectedClipIds: string[];
}

export interface ProjectSourceMeta {
  id: string;
  name: string;
  sizeBytes: number;
  md5: string;
}

export interface ProjectSelection {
  startFrame: string;
  endFrame: string;
  trackIds: string[];
}

export interface ProjectViewState {
  framesPerPixel: number;
  viewStartFrame: string;
  playheadFrame: string;
  selection: ProjectSelection | null;
}

export interface ProjectDocument {
  schemaVersion: number;
  savedAt: number;
  episode: number | null;
  edl: SerializedEdl;
  sources: ProjectSourceMeta[];
  view: ProjectViewState;
}

export interface ProjectState {
  edl: Edl;
  view: FrameTimelineView;
  playheadFrame: Frame;
  selection: {
    startFrame: Frame;
    endFrame: Frame;
    trackIds: string[];
  } | null;
}

export interface CreateProjectDocumentInput {
  episode: number | null;
  edl: Edl;
  view: FrameTimelineView;
  playheadFrame: Frame;
  selection: {
    startFrame: Frame;
    endFrame: Frame;
    trackIds: string[];
  } | null;
  savedAt?: number;
}

export type ProjectLoadOutcome =
  | { status: "none" }
  | {
      status: "loaded";
      doc: ProjectDocument;
      recoveredFromBackup: boolean;
      mainCorrupted: boolean;
    };

export type SourceDriveCheck =
  | { status: "ok" }
  | { status: "missing" }
  | {
      status: "changed";
      currentMd5: string | null;
      currentSize: number | null;
    }
  | {
      status: "unverified";
      reason: "no-token" | "auth" | "network" | "error";
      message: string;
    };
