import type { Dispatch, SetStateAction } from "react";
import {
  AUDIO_DOWNLOAD_CHUNK_SIZE,
  SourceDownloadSession,
} from "../../../../audioEditor/driveDownload";
import type { Edl, UndoStack } from "../../../../audioEditor/edl";
import type { EdlClipboard } from "../../../../audioEditor/editing";
import { dispatchEpisodeStatus } from "../../../../audioEditor/episodeStatus";
import type {
  EpisodeDriveFile,
  EpisodeEntry,
} from "../../../../audioEditor/episodeScan";
import { proposeDashboardSettingsFromFormat } from "../../../../audioEditor/exportOptions";
import {
  decodeChunk,
  disposeEditor,
  engineConfigure,
  engineDeviceInfo,
  enterEditorWorkspace,
  openSource,
  type OpenSourceInfo,
  type SourceMeta,
} from "../../../../audioEditor/native";
import {
  buildEngineConfig,
  buildEpisodeEdl,
} from "../../../../audioEditor/project";
import {
  audioEditorWorkspaceId,
  resolveWorkspaceRetentionSeconds,
  saveDashboardSettings,
  type DashboardSettings,
  type EditorSettings,
} from "../../../../audioEditor/settings";
import {
  DEFAULT_PROJECT_SAMPLE_RATE,
  pixelsPerSecondToFramesPerPixel,
  type Frame,
  type FrameTimelineView,
} from "../../../../audioEditor/timeline";
import { captureError } from "../../../../utils/errorLog";
import { showErrorToast } from "../../../../utils/simpleToast";
import type { WaveformSelection } from "../../WaveformLanes";
import {
  editableContentSignature,
  errorMessage,
  errorText,
  INITIAL_PIXELS_PER_SECOND,
  type PitchSpeedTarget,
} from "../editorModel";
import { headerChunksFor, isSignalAborted, toSourceMeta } from "../sourceModel";
import type {
  EnginePollState,
  ExportBaseline,
  LoadMetrics,
  RenameTarget,
  ResampleTrackTarget,
  TrackRenameTarget,
} from "./types";

export interface UseOpenEpisodeInput {
  reimportBlockingRef: { current: boolean };
  loadAbortRef: { current: AbortController | null };
  sessionsRef: { current: SourceDownloadSession[] };
  buildQueueRef: { current: Map<string, number[]> };
  buildBusyRef: { current: Set<string> };
  waveformDoneRef: { current: Set<string> };
  restoringSourcesRef: { current: Set<string> };
  lastSourceRefsKeyRef: { current: string };
  enginePollRef: { current: EnginePollState | null };
  setIsPlaying: Dispatch<SetStateAction<boolean>>;
  setProjectReady: Dispatch<SetStateAction<boolean>>;
  projectReadyRef: { current: boolean };
  setCurrentEpisode: Dispatch<SetStateAction<number | null>>;
  editorSettingsRef: { current: EditorSettings };
  sourcesRef: { current: Record<string, OpenSourceInfo> };
  setSources: Dispatch<SetStateAction<Record<string, OpenSourceInfo>>>;
  setWaveformVersion: Dispatch<SetStateAction<number>>;
  loadedAtRef: { current: number };
  waveformStartAtRef: { current: number };
  audioReadyAtRef: { current: number | null };
  setLoadMetrics: Dispatch<SetStateAction<LoadMetrics>>;
  setIsDashboardOpen: Dispatch<SetStateAction<boolean>>;
  setProjectError: Dispatch<SetStateAction<string | null>>;
  setAutosaveReady: Dispatch<SetStateAction<boolean>>;
  autosaveReadyRef: { current: boolean };
  activeProjectRef: { current: boolean };
  setPitchSpeedTarget: Dispatch<SetStateAction<PitchSpeedTarget | null>>;
  setTrackRenameTarget: Dispatch<SetStateAction<TrackRenameTarget | null>>;
  setResampleTrackTarget: Dispatch<SetStateAction<ResampleTrackTarget | null>>;
  setRenameTarget: Dispatch<SetStateAction<RenameTarget | null>>;
  setLoadingStatus: Dispatch<SetStateAction<string | null>>;
  resolveAccessToken: (force: boolean) => Promise<string | null>;
  queueSourceRefsSync: (
    refs: readonly { sourceId: string; count: number }[],
    handleMissing: boolean,
  ) => Promise<void>;
  schedulePeakBuild: (sourceId: string) => void;
  sourceMetasRef: { current: Record<string, SourceMeta> };
  dashboardSettingsRef: { current: DashboardSettings };
  setDashboardSettings: Dispatch<SetStateAction<DashboardSettings>>;
  setEdl: Dispatch<SetStateAction<Edl>>;
  edlRef: { current: Edl };
  episodeNumberRef: { current: number | null };
  undoStack: UndoStack;
  clipboardRef: { current: EdlClipboard };
  setSplitToolActive: Dispatch<SetStateAction<boolean>>;
  selectionRef: { current: WaveformSelection | null };
  setSelection: Dispatch<SetStateAction<WaveformSelection | null>>;
  setView: Dispatch<SetStateAction<FrameTimelineView>>;
  playheadRef: { current: Frame };
  setPlayheadFrame: Dispatch<SetStateAction<Frame>>;
  exportBaselineRef: { current: ExportBaseline | null };
}

export function useOpenEpisode({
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
}: UseOpenEpisodeInput) {
  const handleOpenEpisode = async (
    entry: EpisodeEntry,
    files: { source: EpisodeDriveFile; dub: EpisodeDriveFile },
  ): Promise<void> => {
    if (reimportBlockingRef.current) return;
    loadAbortRef.current?.abort();
    for (const session of sessionsRef.current) session.cancel();
    sessionsRef.current = [];
    buildQueueRef.current.clear();
    buildBusyRef.current.clear();
    waveformDoneRef.current.clear();
    restoringSourcesRef.current.clear();
    enginePollRef.current = null;
    setIsPlaying(false);
    setProjectReady(false);
    projectReadyRef.current = false;
    setCurrentEpisode(null);
    // Switch project: leave old workspace (TTL starts) and stop its engine.
    try {
      await disposeEditor(
        resolveWorkspaceRetentionSeconds(editorSettingsRef.current),
      );
    } catch {
      // First load has no engine/source state yet.
    }
    const workspaceId = audioEditorWorkspaceId(
      `episode-${String(entry.episode)}`,
    );
    try {
      await enterEditorWorkspace(
        workspaceId,
        resolveWorkspaceRetentionSeconds(editorSettingsRef.current),
      );
    } catch (err: unknown) {
      void captureError({
        level: "warn",
        source: "audioEditorCache",
        message: `workspace-enter-failed (${workspaceId}): ${errorMessage(err)}`,
      });
    }
    sourcesRef.current = {};
    setSources({});
    setWaveformVersion((v) => v + 1);

    const controller = new AbortController();
    loadAbortRef.current = controller;
    const startedAt = performance.now();
    loadedAtRef.current = startedAt;
    waveformStartAtRef.current = startedAt;
    audioReadyAtRef.current = null;
    setLoadMetrics({});
    setIsDashboardOpen(false);
    setProjectError(null);
    setAutosaveReady(false);
    autosaveReadyRef.current = false;
    activeProjectRef.current = false;
    setPitchSpeedTarget(null);
    setTrackRenameTarget(null);
    setResampleTrackTarget(null);
    setLoadingStatus(`Loading episode ${String(entry.episode)}…`);

    const resolveToken = async (force: boolean) => resolveAccessToken(force);

    try {
      const accessToken = await resolveToken(false);
      if (!accessToken) {
        throw new Error("Sign in to Google Drive to load episodes");
      }
      const sourceMeta = toSourceMeta(files.source);
      const dubMeta = toSourceMeta(files.dub);
      sourceMetasRef.current = {
        [sourceMeta.fileId]: sourceMeta,
        [dubMeta.fileId]: dubMeta,
      };
      // Register the clip reference count before downloading so the source
      // cache cannot LRU-evict files while they are being loaded.
      const earlyRefs = [
        { sourceId: sourceMeta.fileId, count: 1 },
        { sourceId: dubMeta.fileId, count: 1 },
      ].sort((a, b) => a.sourceId.localeCompare(b.sourceId));
      await queueSourceRefsSync(earlyRefs, false);
      if (isSignalAborted(controller.signal)) return;
      const onChunkDone = (sourceId: string) => (idx: number) => {
        const queue = buildQueueRef.current.get(sourceId) ?? [];
        queue.push(idx);
        buildQueueRef.current.set(sourceId, queue);
        setWaveformVersion((v) => v + 1);
        schedulePeakBuild(sourceId);
      };
      const sourceSession = new SourceDownloadSession(
        sourceMeta,
        {
          getToken: resolveToken,
          onChunkDone: onChunkDone(sourceMeta.fileId),
        },
        AUDIO_DOWNLOAD_CHUNK_SIZE,
      );
      const dubSession = new SourceDownloadSession(
        dubMeta,
        {
          getToken: resolveToken,
          onChunkDone: onChunkDone(dubMeta.fileId),
        },
        AUDIO_DOWNLOAD_CHUNK_SIZE,
      );
      sessionsRef.current = [sourceSession, dubSession];

      const [srcPrepared, dubPrepared] = await Promise.all([
        sourceSession.ensurePrepared(),
        dubSession.ensurePrepared(),
      ]);
      if (isSignalAborted(controller.signal)) return;
      const sourceRun = sourceSession.start();
      const dubRun = dubSession.start();
      await Promise.all([
        sourceSession.waitForChunks(
          headerChunksFor(files.source.name, srcPrepared.chunkCount),
        ),
        dubSession.waitForChunks(
          headerChunksFor(files.dub.name, dubPrepared.chunkCount),
        ),
      ]);
      if (isSignalAborted(controller.signal)) return;

      setLoadingStatus("Reading metadata…");
      let sourceInfo: OpenSourceInfo;
      let dubInfo: OpenSourceInfo;
      try {
        [sourceInfo, dubInfo] = await Promise.all([
          openSource(sourceMeta.fileId),
          openSource(dubMeta.fileId),
        ]);
      } catch (firstErr) {
        // Header chunk may not cover a trailing moov: fall back to waiting
        // for the rest of the file before retrying metadata once.
        await Promise.all([sourceRun, dubRun]);
        if (isSignalAborted(controller.signal)) return;
        if (sourceSession.getFailure() || dubSession.getFailure()) {
          throw (
            sourceSession.getFailure() ?? dubSession.getFailure() ?? firstErr
          );
        }
        [sourceInfo, dubInfo] = await Promise.all([
          openSource(sourceMeta.fileId),
          openSource(dubMeta.fileId),
        ]);
      }
      if (isSignalAborted(controller.signal)) return;

      const device = await engineDeviceInfo().catch(() => null);
      const projectSampleRate =
        device?.sampleRate || DEFAULT_PROJECT_SAMPLE_RATE;
      const nextEdl = buildEpisodeEdl({
        episode: entry.episode,
        sourceFile: files.source,
        dubFile: files.dub,
        sourceInfo,
        dubInfo,
        projectSampleRate,
        mismatchHandling: dashboardSettingsRef.current.mismatchHandling,
      });
      const dubFormat = {
        format: dubInfo.format,
        channels: dubInfo.channels,
        sampleRate: dubInfo.sampleRate,
        bitDepth: dubInfo.bitDepth,
        durationFrames: BigInt(dubInfo.durationFrames),
        sizeBytes: dubInfo.sizeBytes,
        md5: dubInfo.md5,
      };
      setDashboardSettings((prev) => {
        const next = proposeDashboardSettingsFromFormat(prev, dubFormat);
        dashboardSettingsRef.current = next;
        saveDashboardSettings(next);
        return next;
      });
      const nextSources: Record<string, OpenSourceInfo> = {
        [sourceInfo.sourceId]: sourceInfo,
        [dubInfo.sourceId]: dubInfo,
      };
      sourcesRef.current = nextSources;
      setSources(nextSources);
      lastSourceRefsKeyRef.current = "";
      setEdl(nextEdl);
      edlRef.current = nextEdl;
      episodeNumberRef.current = entry.episode;
      undoStack.clear();
      clipboardRef.current = { items: [] };
      setSplitToolActive(false);
      setRenameTarget(null);
      selectionRef.current = null;
      setSelection(null);
      setView({
        framesPerPixel: pixelsPerSecondToFramesPerPixel(
          INITIAL_PIXELS_PER_SECOND,
          projectSampleRate,
        ),
        viewStartFrame: 0n,
      });
      playheadRef.current = 0n;
      setPlayheadFrame(0n);

      if (sourceInfo.peaksCached)
        waveformDoneRef.current.add(sourceInfo.sourceId);
      if (dubInfo.peaksCached) waveformDoneRef.current.add(dubInfo.sourceId);

      setLoadingStatus("Preparing playback…");
      try {
        await engineConfigure(buildEngineConfig(nextEdl));
        if (!isSignalAborted(controller.signal)) {
          setProjectReady(true);
          projectReadyRef.current = true;
        }
      } catch (err) {
        void captureError({
          level: "warn",
          source: "audioEditorPlayback",
          message: `engine-configure-failed: ${errorMessage(err)}`,
        });
        showErrorToast("Audio output device unavailable");
      }

      const srcChunks = srcPrepared.doneChunks;
      const dubChunks = dubPrepared.doneChunks;
      const seedBuild = (sourceId: string, done: number[]) => {
        if (done.length === 0 && !sourceSession.isComplete()) return;
        const allDone =
          sourceSession.meta.fileId === sourceId
            ? sourceSession.getDoneChunks()
            : dubSession.getDoneChunks();
        const queue = buildQueueRef.current.get(sourceId) ?? [];
        for (const idx of allDone) if (!queue.includes(idx)) queue.push(idx);
        buildQueueRef.current.set(sourceId, queue);
        schedulePeakBuild(sourceId);
      };
      seedBuild(sourceInfo.sourceId, srcChunks);
      seedBuild(dubInfo.sourceId, dubChunks);

      await Promise.all([
        decodeChunk(sourceInfo.sourceId, 0).catch(() => false),
        decodeChunk(dubInfo.sourceId, 0).catch(() => false),
      ]);
      if (isSignalAborted(controller.signal)) return;
      audioReadyAtRef.current = performance.now();
      const audioMs = Math.round(audioReadyAtRef.current - loadedAtRef.current);
      setLoadMetrics((prev) => ({ ...prev, audioReadyMs: audioMs }));
      setLoadingStatus(null);
      activeProjectRef.current = true;
      autosaveReadyRef.current = true;
      setAutosaveReady(true);
      setCurrentEpisode(entry.episode);
      exportBaselineRef.current = {
        signature: editableContentSignature(nextEdl),
        clean: true,
      };
      // Defer past the dashboard unmount triggered when the episode opens.
      const openedEpisode = entry.episode;
      setTimeout(() => {
        dispatchEpisodeStatus(openedEpisode, "OPEN");
      }, 0);
    } catch (err) {
      if (isSignalAborted(controller.signal)) return;
      const message = errorText(err);
      void captureError({
        level: "warn",
        source: "audioEditorLoad",
        message: `episode-load-failed: ${message}`,
      });
      setLoadingStatus(null);
      showErrorToast(`Could not load episode: ${message}`);
      for (const session of sessionsRef.current) session.cancel();
    }
  };

  return { handleOpenEpisode };
}
