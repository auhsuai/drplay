import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { UndoStack, type Edl } from "../../../../audioEditor/edl";
import type {
  ClipPitchSpeedSettings,
  EdlClipboard,
} from "../../../../audioEditor/editing";
import {
  DEFAULT_PROJECT_SAMPLE_RATE,
  pixelsPerSecondToFramesPerPixel,
  secondsToFrames,
  type Frame,
  type FrameTimelineView,
} from "../../../../audioEditor/timeline";
import {
  loadDashboardSettings,
  loadEditorSettings,
  resolveWorkspaceRetentionSeconds,
  saveDashboardSettings,
  saveEditorSettings,
  type DashboardSettings,
  type EditorSettings,
} from "../../../../audioEditor/settings";
import {
  createSampleEdl,
  SAMPLE_PLAYHEAD_SECONDS,
} from "../../../../audioEditor/sampleProject";
import type { SourceDownloadSession } from "../../../../audioEditor/driveDownload";
import {
  disposeEditor,
  setWorkspaceRetention,
  type OpenSourceInfo,
  type SourceMeta,
} from "../../../../audioEditor/native";
import { getValidToken } from "../../../../utils/tokenRefresh";
import { captureError } from "../../../../utils/errorLog";
import type { WaveformSelection } from "../../WaveformLanes";
import { errorMessage, INITIAL_PIXELS_PER_SECOND } from "../editorModel";
import type { ReimportState } from "../projectModel";
import { sourceRefsForEdl, toSourceRuntime } from "../sourceModel";
import { useEditing } from "./useEditing";
import { EMPTY_TRACK_LEVELS, useEngine } from "./useEngine";
import { useExport } from "./useExport";
import { useKeyboard } from "./useKeyboard";
import { useOpenEpisode } from "./useOpenEpisode";
import { useProjectRestore } from "./useProjectRestore";
import { useSources } from "./useSources";
import type { ExportBaseline, LoadMetrics } from "./types";

export interface UseAudioEditorScreenInput {
  onExport: (() => void) | undefined;
  token: string | null | undefined;
}

export function useAudioEditorScreen({
  onExport,
  token,
}: UseAudioEditorScreenInput) {
  const [edl, setEdl] = useState<Edl>(createSampleEdl);
  const [undoStack] = useState(() => new UndoStack());
  const [isDashboardOpen, setIsDashboardOpen] = useState(false);
  const [currentEpisode, setCurrentEpisode] = useState<number | null>(null);
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [isPlaying, setIsPlaying] = useState(false);
  const [trackLevelsDb, setTrackLevelsDb] =
    useState<Record<string, number>>(EMPTY_TRACK_LEVELS);
  const [view, setView] = useState<FrameTimelineView>(() => ({
    framesPerPixel: pixelsPerSecondToFramesPerPixel(
      INITIAL_PIXELS_PER_SECOND,
      DEFAULT_PROJECT_SAMPLE_RATE,
    ),
    viewStartFrame: 0n,
  }));
  const [selection, setSelection] = useState<WaveformSelection | null>(null);
  const [splitToolActive, setSplitToolActive] = useState(false);
  const [renameTarget, setRenameTarget] = useState<{
    clipId: string;
    value: string;
  } | null>(null);
  const [pitchSpeedTarget, setPitchSpeedTarget] = useState<{
    clipIds: string[];
    clipLabel: string;
    initial: ClipPitchSpeedSettings;
  } | null>(null);
  const [trackRenameTarget, setTrackRenameTarget] = useState<{
    trackId: string;
    value: string;
  } | null>(null);
  const [resampleTrackTarget, setResampleTrackTarget] = useState<{
    trackId: string;
    trackName: string;
    currentRate: number;
  } | null>(null);
  const [projectError, setProjectError] = useState<string | null>(null);
  const [reimportState, setReimportState] = useState<ReimportState | null>(
    null,
  );
  const [retentionNoticeOpen, setRetentionNoticeOpen] = useState(false);
  const [autosaveReady, setAutosaveReady] = useState(false);
  const [playheadFrame, setPlayheadFrame] = useState<Frame>(() =>
    secondsToFrames(SAMPLE_PLAYHEAD_SECONDS, DEFAULT_PROJECT_SAMPLE_RATE),
  );
  const [sources, setSources] = useState<Record<string, OpenSourceInfo>>({});
  const [waveformVersion, setWaveformVersion] = useState(0);
  const [loadingStatus, setLoadingStatus] = useState<string | null>(null);
  const [projectReady, setProjectReady] = useState(false);
  const [loadMetrics, setLoadMetrics] = useState<LoadMetrics>({});
  const [editorSettings, setEditorSettings] =
    useState<EditorSettings>(loadEditorSettings);
  const [dashboardSettings, setDashboardSettings] = useState<DashboardSettings>(
    loadDashboardSettings,
  );

  const editorSettingsRef = useRef(editorSettings);
  const edlRef = useRef(edl);
  const viewRef = useRef(view);
  const selectionRef = useRef(selection);
  const projectReadyRef = useRef(projectReady);
  const isPlayingRef = useRef(isPlaying);
  const playheadRef = useRef<Frame>(playheadFrame);
  const viewportWidthRef = useRef(900);
  const sourcesRef = useRef<Record<string, OpenSourceInfo>>({});
  const dashboardSettingsRef = useRef(dashboardSettings);
  useEffect(() => {
    edlRef.current = edl;
  }, [edl]);
  useEffect(() => {
    dashboardSettingsRef.current = dashboardSettings;
  }, [dashboardSettings]);
  useEffect(() => {
    viewRef.current = view;
  }, [view]);
  useEffect(() => {
    selectionRef.current = selection;
  }, [selection]);
  useEffect(() => {
    projectReadyRef.current = projectReady;
  }, [projectReady]);
  useEffect(() => {
    isPlayingRef.current = isPlaying;
  }, [isPlaying]);
  useEffect(() => {
    sourcesRef.current = sources;
  }, [sources]);
  const sessionsRef = useRef<SourceDownloadSession[]>([]);
  const episodeNumberRef = useRef<number | null>(null);
  const clipboardRef = useRef<EdlClipboard>({ items: [] });
  const loadAbortRef = useRef<AbortController | null>(null);
  const enginePollRef = useRef<{
    basePosition: number;
    at: number;
    playing: boolean;
    endFrame: number;
    sampleRate: number;
  } | null>(null);
  const loadedAtRef = useRef<number>(0);
  const audioReadyAtRef = useRef<number | null>(null);
  const waveformDoneRef = useRef<Set<string>>(new Set());
  const waveformStartAtRef = useRef<number>(0);
  const buildQueueRef = useRef<Map<string, number[]>>(new Map());
  const buildBusyRef = useRef<Set<string>>(new Set());
  const sourceMetasRef = useRef<Record<string, SourceMeta>>({});
  const lastSourceRefsKeyRef = useRef("");
  const restoringSourcesRef = useRef<Set<string>>(new Set());
  const sourceRefsChainRef = useRef<Promise<void>>(Promise.resolve());
  const restoringProjectRef = useRef(false);
  const restoreStartedRef = useRef(false);
  const activeProjectRef = useRef(false);
  const autosaveReadyRef = useRef(false);
  const autosaveChainRef = useRef<Promise<void>>(Promise.resolve());
  const exportBaselineRef = useRef<ExportBaseline | null>(null);
  const reimportBlockingRef = useRef(false);
  const reimportRunRef = useRef<(() => Promise<void>) | null>(null);

  const sourceRuntime = useMemo(() => toSourceRuntime(sources), [sources]);

  const resolveAccessToken = useCallback(
    async (force: boolean): Promise<string | null> => {
      try {
        const fresh = await getValidToken(force);
        if (fresh) return fresh;
      } catch {
        // fall through to prop token for non-refresh calls
      }
      if (!force && token) return token;
      return null;
    },
    [token],
  );

  useEffect(() => {
    autosaveReadyRef.current = autosaveReady;
  }, [autosaveReady]);

  useEffect(() => {
    editorSettingsRef.current = editorSettings;
  }, [editorSettings]);

  // Keep the backend TTL policy in sync with the persisted editor setting.
  useEffect(() => {
    void setWorkspaceRetention(
      resolveWorkspaceRetentionSeconds(editorSettingsRef.current),
    ).catch((err: unknown) => {
      void captureError({
        level: "warn",
        source: "audioEditorCache",
        message: `workspace-retention-sync-failed: ${errorMessage(err)}`,
      });
    });
  }, [
    editorSettings.workspaceRetention,
    editorSettings.workspaceRetentionCustomSeconds,
  ]);

  const updateEditorSettings = (next: EditorSettings) => {
    editorSettingsRef.current = next;
    setEditorSettings(next);
    saveEditorSettings(next);
  };

  const maybeShowRetentionNotice = useCallback(() => {
    const current = editorSettingsRef.current;
    if (
      !current.workspaceRetentionTouched &&
      !current.workspaceRetentionNoticeDismissed
    ) {
      setRetentionNoticeOpen(true);
    }
  }, []);

  const closeRetentionNotice = (dontShowAgain: boolean) => {
    setRetentionNoticeOpen(false);
    const current = editorSettingsRef.current;
    const next = {
      ...current,
      workspaceRetentionNoticeDismissed: dontShowAgain,
    };
    editorSettingsRef.current = next;
    setEditorSettings(next);
    saveEditorSettings(next);
  };

  const updateDashboardSettings = (patch: Partial<DashboardSettings>) => {
    const next = { ...dashboardSettings, ...patch };
    setDashboardSettings(next);
    saveDashboardSettings(next);
  };

  const {
    prioritizeDownloadsAt,
    schedulePeakBuild,
    restoreSource,
    queueSourceRefsSync,
  } = useSources({
    projectReadyRef,
    edlRef,
    sessionsRef,
    buildQueueRef,
    buildBusyRef,
    loadAbortRef,
    waveformDoneRef,
    waveformStartAtRef,
    sourcesRef,
    restoringSourcesRef,
    lastSourceRefsKeyRef,
    sourceRefsChainRef,
    sourceMetasRef,
    resolveAccessToken,
    setWaveformVersion,
    setSources,
    setLoadMetrics,
  });

  const { handleOpenEpisode } = useOpenEpisode({
    reimportBlockingRef,
    loadAbortRef,
    sessionsRef,
    buildQueueRef,
    buildBusyRef,
    waveformDoneRef,
    restoringSourcesRef,
    lastSourceRefsKeyRef,
    enginePollRef,
    setIsPlaying,
    setProjectReady,
    projectReadyRef,
    setCurrentEpisode,
    editorSettingsRef,
    sourcesRef,
    setSources,
    setWaveformVersion,
    loadedAtRef,
    waveformStartAtRef,
    audioReadyAtRef,
    setLoadMetrics,
    setIsDashboardOpen,
    setProjectError,
    setAutosaveReady,
    autosaveReadyRef,
    activeProjectRef,
    setPitchSpeedTarget,
    setTrackRenameTarget,
    setResampleTrackTarget,
    setRenameTarget,
    setLoadingStatus,
    resolveAccessToken,
    queueSourceRefsSync,
    schedulePeakBuild,
    sourceMetasRef,
    dashboardSettingsRef,
    setDashboardSettings,
    setEdl,
    edlRef,
    episodeNumberRef,
    undoStack,
    clipboardRef,
    setSplitToolActive,
    selectionRef,
    setSelection,
    setView,
    playheadRef,
    setPlayheadFrame,
    exportBaselineRef,
  });

  const { persistProject } = useProjectRestore({
    restoringProjectRef,
    restoreStartedRef,
    loadAbortRef,
    sessionsRef,
    buildQueueRef,
    buildBusyRef,
    waveformDoneRef,
    restoringSourcesRef,
    enginePollRef,
    projectReadyRef,
    editorSettingsRef,
    sourcesRef,
    waveformStartAtRef,
    autosaveReadyRef,
    activeProjectRef,
    edlRef,
    viewRef,
    playheadRef,
    selectionRef,
    episodeNumberRef,
    autosaveChainRef,
    exportBaselineRef,
    reimportBlockingRef,
    reimportRunRef,
    sourceMetasRef,
    lastSourceRefsKeyRef,
    setIsPlaying,
    setProjectReady,
    setCurrentEpisode,
    setSources,
    setWaveformVersion,
    setAutosaveReady,
    setEdl,
    setView,
    setSelection,
    setPlayheadFrame,
    setSplitToolActive,
    setRenameTarget,
    setPitchSpeedTarget,
    setTrackRenameTarget,
    setResampleTrackTarget,
    setLoadingStatus,
    setReimportState,
    setProjectError,
    autosaveReady,
    edl,
    view,
    playheadFrame,
    selection,
    undoStack,
    clipboardRef,
    resolveAccessToken,
    queueSourceRefsSync,
    restoreSource,
    schedulePeakBuild,
    maybeShowRetentionNotice,
  });

  const {
    getPlayheadFrame,
    pauseRealPlayback,
    startRealPlayback,
    togglePlayback,
    handleSeek,
  } = useEngine({
    edl,
    projectReady,
    isPlaying,
    edlRef,
    selectionRef,
    playheadRef,
    isPlayingRef,
    projectReadyRef,
    reimportBlockingRef,
    enginePollRef,
    sourcesRef,
    setPlayheadFrame,
    setTrackLevelsDb,
    setIsPlaying,
    prioritizeDownloadsAt,
  });

  const {
    syncEpisodeStatusForEdl,
    runCommand,
    applyEdit,
    handleSelectClips,
    handleSelectionChange,
    clearTimeSelection,
    handleRenameTrack,
    handleDuplicateTrack,
    handleDeleteTrack,
    handleTrackFormat,
    handleTrackRate,
    handleResampleTrack,
    handleApplySetup,
    applyPitchSpeed,
    commitResampleTrack,
  } = useEditing({
    edlRef,
    selectionRef,
    undoStack,
    reimportBlockingRef,
    isPlayingRef,
    episodeNumberRef,
    exportBaselineRef,
    dashboardSettingsRef,
    setEdl,
    setSelection,
    setTrackRenameTarget,
    setResampleTrackTarget,
    setPitchSpeedTarget,
    pauseRealPlayback,
    pitchSpeedTarget,
    resampleTrackTarget,
  });

  const { runExport } = useExport({
    onExport,
    reimportBlockingRef,
    edlRef,
    dashboardSettingsRef,
    episodeNumberRef,
    sessionsRef,
    exportBaselineRef,
  });

  // Keep backend source cache refcounts synced with the EDL clip references.
  useEffect(() => {
    if (restoringProjectRef.current) return;
    const refs = sourceRefsForEdl(edl);
    const key = JSON.stringify(refs);
    if (key === lastSourceRefsKeyRef.current) return;
    if (refs.length === 0 && lastSourceRefsKeyRef.current === "") return;
    lastSourceRefsKeyRef.current = key;
    void queueSourceRefsSync(refs, true);
  }, [edl, queueSourceRefsSync, sources]);

  // Stop audio and release engine/PCM/threads when leaving the editor.
  // Reads latest ref values at unmount time, so the cleanup stays a stable callback.
  const cleanupEditor = useCallback(() => {
    if (autosaveReadyRef.current && activeProjectRef.current) {
      void persistProject();
    }
    loadAbortRef.current?.abort();
    for (const session of sessionsRef.current) session.cancel();
    void disposeEditor(
      resolveWorkspaceRetentionSeconds(editorSettingsRef.current),
    ).catch(() => undefined);
  }, [persistProject]);

  useEffect(() => cleanupEditor, [cleanupEditor]);

  const {
    handleViewportWidthChange,
    renameInputRef,
    commitRename,
    trackRenameInputRef,
    commitTrackRename,
  } = useKeyboard({
    isDashboardOpen,
    isSettingsOpen,
    renameTarget,
    pitchSpeedTarget,
    trackRenameTarget,
    resampleTrackTarget,
    edlRef,
    selectionRef,
    clipboardRef,
    playheadRef,
    viewportWidthRef,
    isPlayingRef,
    reimportBlockingRef,
    undoStack,
    setIsDashboardOpen,
    setView,
    setEdl,
    setSelection,
    setSplitToolActive,
    setPitchSpeedTarget,
    setRenameTarget,
    setTrackRenameTarget,
    runExport,
    togglePlayback,
    pauseRealPlayback,
    startRealPlayback,
    syncEpisodeStatusForEdl,
    applyEdit,
    getPlayheadFrame,
    clearTimeSelection,
  });

  const resampleTarget = resampleTrackTarget;

  return {
    loadMetrics,
    isDashboardOpen,
    setIsDashboardOpen,
    reimportBlockingRef,
    runExport,
    dashboardSettings,
    updateDashboardSettings,
    currentEpisode,
    handleOpenEpisode,
    edl,
    isPlaying,
    trackLevelsDb,
    editorSettings,
    view,
    playheadFrame,
    getPlayheadFrame,
    selection,
    sourceRuntime,
    waveformVersion,
    loadingStatus,
    projectError,
    splitToolActive,
    setView,
    handleSelectionChange,
    handleSeek,
    edlRef,
    setEdl,
    handleSelectClips,
    applyEdit,
    runCommand,
    handleRenameTrack,
    handleDuplicateTrack,
    handleDeleteTrack,
    handleTrackFormat,
    handleTrackRate,
    handleResampleTrack,
    handleApplySetup,
    handleViewportWidthChange,
    isSettingsOpen,
    setIsSettingsOpen,
    updateEditorSettings,
    reimportState,
    reimportRunRef,
    retentionNoticeOpen,
    closeRetentionNotice,
    pitchSpeedTarget,
    applyPitchSpeed,
    setPitchSpeedTarget,
    resampleTarget,
    commitResampleTrack,
    setResampleTrackTarget,
    trackRenameTarget,
    setTrackRenameTarget,
    trackRenameInputRef,
    commitTrackRename,
    renameTarget,
    setRenameTarget,
    renameInputRef,
    commitRename,
  };
}
