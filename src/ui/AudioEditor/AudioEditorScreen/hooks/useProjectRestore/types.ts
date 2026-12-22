import type { Dispatch, SetStateAction } from "react";
import type { SourceDownloadSession } from "../../../../../audioEditor/driveDownload";
import type { Edl, UndoStack } from "../../../../../audioEditor/edl";
import type { EdlClipboard } from "../../../../../audioEditor/editing";
import type {
  OpenSourceInfo,
  SourceMeta,
} from "../../../../../audioEditor/native";
import type { EditorSettings } from "../../../../../audioEditor/settings";
import type {
  Frame,
  FrameTimelineView,
} from "../../../../../audioEditor/timeline";
import type { WaveformSelection } from "../../../WaveformLanes";
import type { PitchSpeedTarget } from "../../editorModel";
import type { ReimportState } from "../../projectModel";
import type {
  EnginePollState,
  ExportBaseline,
  RenameTarget,
  ResampleTrackTarget,
  TrackRenameTarget,
} from "../types";
import type { RestoreSourceOptions, RestoreSourceOutcome } from "../useSources";

export interface UseProjectRestoreInput {
  restoringProjectRef: { current: boolean };
  restoreStartedRef: { current: boolean };
  loadAbortRef: { current: AbortController | null };
  sessionsRef: { current: SourceDownloadSession[] };
  buildQueueRef: { current: Map<string, number[]> };
  buildBusyRef: { current: Set<string> };
  waveformDoneRef: { current: Set<string> };
  restoringSourcesRef: { current: Set<string> };
  enginePollRef: { current: EnginePollState | null };
  projectReadyRef: { current: boolean };
  editorSettingsRef: { current: EditorSettings };
  sourcesRef: { current: Record<string, OpenSourceInfo> };
  waveformStartAtRef: { current: number };
  autosaveReadyRef: { current: boolean };
  activeProjectRef: { current: boolean };
  edlRef: { current: Edl };
  viewRef: { current: FrameTimelineView };
  playheadRef: { current: Frame };
  selectionRef: { current: WaveformSelection | null };
  episodeNumberRef: { current: number | null };
  autosaveChainRef: { current: Promise<void> };
  exportBaselineRef: { current: ExportBaseline | null };
  reimportBlockingRef: { current: boolean };
  reimportRunRef: { current: (() => Promise<void>) | null };
  sourceMetasRef: { current: Record<string, SourceMeta> };
  lastSourceRefsKeyRef: { current: string };
  setIsPlaying: Dispatch<SetStateAction<boolean>>;
  setProjectReady: Dispatch<SetStateAction<boolean>>;
  setCurrentEpisode: Dispatch<SetStateAction<number | null>>;
  setSources: Dispatch<SetStateAction<Record<string, OpenSourceInfo>>>;
  setWaveformVersion: Dispatch<SetStateAction<number>>;
  setAutosaveReady: Dispatch<SetStateAction<boolean>>;
  setEdl: Dispatch<SetStateAction<Edl>>;
  setView: Dispatch<SetStateAction<FrameTimelineView>>;
  setSelection: Dispatch<SetStateAction<WaveformSelection | null>>;
  setPlayheadFrame: Dispatch<SetStateAction<Frame>>;
  setSplitToolActive: Dispatch<SetStateAction<boolean>>;
  setRenameTarget: Dispatch<SetStateAction<RenameTarget | null>>;
  setPitchSpeedTarget: Dispatch<SetStateAction<PitchSpeedTarget | null>>;
  setTrackRenameTarget: Dispatch<SetStateAction<TrackRenameTarget | null>>;
  setResampleTrackTarget: Dispatch<SetStateAction<ResampleTrackTarget | null>>;
  setLoadingStatus: Dispatch<SetStateAction<string | null>>;
  setReimportState: Dispatch<SetStateAction<ReimportState | null>>;
  setProjectError: Dispatch<SetStateAction<string | null>>;
  autosaveReady: boolean;
  edl: Edl;
  view: FrameTimelineView;
  playheadFrame: Frame;
  selection: WaveformSelection | null;
  undoStack: UndoStack;
  clipboardRef: { current: EdlClipboard };
  resolveAccessToken: (force: boolean) => Promise<string | null>;
  queueSourceRefsSync: (
    refs: readonly { sourceId: string; count: number }[],
    handleMissing: boolean,
  ) => Promise<void>;
  restoreSource: (
    meta: SourceMeta,
    options?: RestoreSourceOptions,
  ) => Promise<RestoreSourceOutcome>;
  schedulePeakBuild: (sourceId: string) => void;
  maybeShowRetentionNotice: () => void;
}
